//! Thin wrapper around the `p4` command line.
//!
//! Everything goes through `p4 -ztag -Mj <cmd>`, which emits one JSON object
//! per output record (field-per-key). We parse each stdout line with serde and
//! split data records from error records (which carry a numeric `severity`).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Instant;
use tauri::{AppHandle, Emitter};

/// App handle for emitting the p4-command log events (set once at startup).
static APP: OnceLock<AppHandle> = OnceLock::new();
pub fn set_app_handle(app: AppHandle) {
    let _ = APP.set(app);
}

/// The session's command-log file, and its path for the UI to show.
static LOG: OnceLock<std::sync::Mutex<std::fs::File>> = OnceLock::new();
static LOG_PATH: OnceLock<std::path::PathBuf> = OnceLock::new();
/// Session start, so each line can carry a time relative to the app opening.
static STARTED: OnceLock<Instant> = OnceLock::new();

/// Seconds since the epoch as `YYYY-MM-DD HH:MM:SS` (UTC). Days-to-civil by the
/// usual algorithm — a date needs no dependency.
fn utc_stamp(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let tod = secs % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}",
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60
    )
}

fn epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Open this session's log in `dir`, keeping only the newest `keep` files, and
/// write a header naming the build and the machine. Called once at startup;
/// failures are silent — logging must never stop the app from running.
pub fn init_session_log(dir: std::path::PathBuf, version: &str, keep: usize) {
    use std::io::Write;
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    // Prune first, so a long-lived install does not accumulate sessions.
    if let Ok(rd) = std::fs::read_dir(&dir) {
        let mut old: Vec<(std::time::SystemTime, std::path::PathBuf)> = rd
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("session-"))
            .filter_map(|e| {
                let m = e.metadata().ok()?;
                Some((m.modified().ok()?, e.path()))
            })
            .collect();
        old.sort_by(|a, b| b.0.cmp(&a.0));
        for (_, path) in old.into_iter().skip(keep.saturating_sub(1)) {
            let _ = std::fs::remove_file(path);
        }
    }
    let secs = epoch_secs();
    let stamp = utc_stamp(secs).replace(['-', ':'], "").replace(' ', "-");
    let path = dir.join(format!("session-{stamp}-{}.log", std::process::id()));
    let Ok(mut file) = std::fs::File::create(&path) else {
        return;
    };
    let _ = writeln!(
        file,
        "# Auger {version} — session started {} UTC (pid {})",
        utc_stamp(secs),
        std::process::id()
    );
    let _ = writeln!(
        file,
        "# every p4 command of this session, in order: [+seconds] ok|ERR duration command"
    );
    let _ = file.flush();
    let _ = LOG_PATH.set(path);
    let _ = LOG.set(std::sync::Mutex::new(file));
    let _ = STARTED.set(Instant::now());
}

/// Where this session is logging ("" when the log could not be opened).
pub fn session_log_path() -> String {
    LOG_PATH
        .get()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// Write a note into the session log. The command log records what p4 was asked;
/// this records what the APP decided — a layout measurement, a branch taken —
/// which is otherwise invisible outside a devtools console we cannot reach.
pub fn log_note(line: &str) {
    use std::io::Write;
    let Some(lock) = LOG.get() else { return };
    let Ok(mut file) = lock.lock() else { return };
    let at = STARTED.get().map(|s| s.elapsed().as_secs_f64()).unwrap_or(0.0);
    let _ = writeln!(file, "[{at:8.2}] ##           {line}");
    let _ = file.flush();
}

/// Note a command starting, so a hang is visible in the file afterwards.
fn log_begin_to_file(line: &str) {
    use std::io::Write;
    let Some(lock) = LOG.get() else { return };
    let Ok(mut file) = lock.lock() else { return };
    let at = STARTED.get().map(|s| s.elapsed().as_secs_f64()).unwrap_or(0.0);
    let _ = writeln!(file, "[{at:8.2}] >>>          {line}");
    let _ = file.flush();
}

/// Append one command to the session log. Flushed every time: a log that only
/// reaches disk on a clean exit is no use for the crash or hang you are chasing.
fn log_to_file(line: &str, ms: u128, ok: bool, err: &str) {
    use std::io::Write;
    let Some(lock) = LOG.get() else { return };
    let Ok(mut file) = lock.lock() else { return };
    let at = STARTED.get().map(|s| s.elapsed().as_secs_f64()).unwrap_or(0.0);
    let _ = writeln!(
        file,
        "[{at:8.2}] {} {ms:>6}ms  {line}",
        if ok { "ok " } else { "ERR" }
    );
    if !err.is_empty() {
        for l in err.lines() {
            let _ = writeln!(file, "               !! {l}");
        }
    }
    let _ = file.flush();
}

/// Emit a `p4-command` event describing a command the app just ran, for the
/// Commands log view. `args` is the subcommand + args (connection globals and
/// `-ztag -Mj` are omitted for readability; stdin, e.g. a password, is never
/// included).
/// `err` carries the failure text so the Commands view can SHOW why a command
/// failed instead of just flagging it red (capped for the UI; "" when ok).
/// Ids for pairing a command's start with its finish. A stalled command must not
/// be cleared from the view by a DIFFERENT command with the same text finishing,
/// which is what matching on the text alone would do.
static NEXT_CMD_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Announce a command that is about to run, returning the id to report it with.
///
/// The app spawns p4 commands immediately — there is no queue — so "in flight"
/// means "a p4 process is running right now".
pub fn log_command_begin(args: &[&str]) -> u64 {
    log_line_begin(&format!("p4 {}", args.join(" ")))
}

/// Same as `log_command_begin`, for a request that is not a p4 command (Swarm).
pub fn log_line_begin(line: &str) -> u64 {
    let id = NEXT_CMD_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    // The file gets a start line too: a command that never finishes leaves
    // nothing else behind, which is exactly the case the log is for.
    log_begin_to_file(line);
    if let Some(app) = APP.get() {
        let _ = app.emit("p4-command-begin", serde_json::json!({ "id": id, "line": line }));
    }
    id
}

pub fn log_command_err(id: u64, args: &[&str], ms: u128, ok: bool, err: &str) {
    log_line_end(id, &format!("p4 {}", args.join(" ")), ms, ok, err)
}

pub fn log_line_end(id: u64, line: &str, ms: u128, ok: bool, err: &str) {
    let err: String = err.trim().chars().take(500).collect();
    // The file gets everything, whether or not a window is listening.
    log_to_file(line, ms, ok, &err);
    if let Some(app) = APP.get() {
        let _ = app.emit(
            "p4-command",
            serde_json::json!({ "id": id, "line": line, "ms": ms, "ok": ok, "err": err }),
        );
    }
}

/// p4 output as text. Server data is UTF-8, but messages p4 relays from Windows
/// (a failed connect's "Hôte inconnu") are in the ANSI code page: decoding those
/// as UTF-8 gave "H\u{FFFD}te". Line by line, so one such message never garbles
/// the UTF-8 paths around it.
pub fn p4_text(bytes: &[u8]) -> std::borrow::Cow<'_, str> {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return std::borrow::Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(bytes.len());
    for line in bytes.split_inclusive(|&b| b == b'\n') {
        match std::str::from_utf8(line) {
            Ok(s) => out.push_str(s),
            Err(_) => out.push_str(&ansi(line)),
        }
    }
    std::borrow::Cow::Owned(out)
}

#[cfg(windows)]
fn ansi(bytes: &[u8]) -> String {
    #[link(name = "kernel32")]
    extern "system" {
        fn MultiByteToWideChar(page: u32, flags: u32, src: *const u8, len: i32, dst: *mut u16, cap: i32) -> i32;
    }
    const CP_ACP: u32 = 0;
    let len = bytes.len() as i32;
    unsafe {
        let n = MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), len, std::ptr::null_mut(), 0);
        if n <= 0 {
            return String::from_utf8_lossy(bytes).into_owned();
        }
        let mut wide = vec![0u16; n as usize];
        MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), len, wide.as_mut_ptr(), n);
        String::from_utf16_lossy(&wide)
    }
}

#[cfg(not(windows))]
fn ansi(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// The human-readable error of a failed p4 run: stderr if present, else the
/// `data` of error-severity records on stdout (`-ztag -Mj` reports errors there).
pub fn extract_error(stdout: &[u8], stderr: &[u8]) -> String {
    let se = p4_text(stderr);
    let se = se.trim();
    if !se.is_empty() {
        return se.to_string();
    }
    let mut msgs: Vec<String> = Vec::new();
    for line in p4_text(stdout).lines() {
        if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(line.trim()) {
            let sev = obj.get("severity").and_then(value_as_i64).unwrap_or(0);
            if sev >= E_FAILED {
                if let Some(d) = obj.get("data").and_then(|d| d.as_str()) {
                    msgs.push(d.trim().to_string());
                }
            }
        }
    }
    msgs.join("\n")
}

/// A single tagged output record: a JSON object of field -> value.
pub type Record = Map<String, Value>;

/// Connection context supplied by the front-end. Empty fields fall back to the
/// ambient p4 environment (P4PORT/P4USER/P4CLIENT, .p4config, tickets).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct P4Conn {
    #[serde(default)]
    pub port: String,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub client: String,
    /// Working directory used for client resolution (`p4 -d`). Handy for the
    /// hybrid git+p4 layouts where the shell cwd is outside the client root.
    #[serde(default)]
    pub cwd: String,
    /// Per-server character set. "" = ambient (P4CHARSET as-is); "none" = force a
    /// non-unicode client (clear P4CHARSET); any other value → `-C <charset>`
    /// (unicode). Lets one server be unicode and another not.
    #[serde(default)]
    pub charset: String,
    /// Explicit auth ticket passed as `-P`. Normally empty (p4 looks tickets up
    /// itself); set when the automatic lookup fails even though a valid ticket
    /// exists — e.g. multi-edge servers whose auth.id keying doesn't match the
    /// edge a connection lands on (seen on Epic's licensee cluster).
    #[serde(default)]
    pub ticket: String,
}

impl P4Conn {
    fn global_args(&self) -> Vec<String> {
        let mut a = Vec::new();
        if !self.port.is_empty() {
            a.push("-p".into());
            a.push(self.port.clone());
        }
        if !self.user.is_empty() {
            a.push("-u".into());
            a.push(self.user.clone());
        }
        if !self.client.is_empty() {
            a.push("-c".into());
            a.push(self.client.clone());
        }
        if !self.cwd.is_empty() {
            a.push("-d".into());
            a.push(self.cwd.clone());
        }
        if !self.ticket.is_empty() {
            a.push("-P".into());
            a.push(self.ticket.clone());
        }
        a
    }
}

/// p4 message severity levels (from the C++ API `Error::Severity`).
const E_WARN: i64 = 2;
const E_FAILED: i64 = 3;

/// Apply the connection's charset choice to a p4 command via `-C <charset>`
/// AND the P4CHARSET environment variable. "" means leave the ambient P4CHARSET
/// alone; any explicit value ("none" for a non-unicode client, "utf8" for a
/// unicode one, …) overrides it — including a P4CHARSET set via `p4 set`
/// (registry), which clearing the env would NOT. The env var matters for
/// `sync --parallel`: the parallel transfer threads open their own connections
/// and re-read P4CHARSET from env/registry, IGNORING `-C` — with a registry
/// utf8 against a non-unicode server every thread fails "Unicode clients
/// require a unicode enabled server" and the sync transfers nothing.
fn apply_charset(cmd: &mut Command, conn: &P4Conn) {
    if !conn.charset.is_empty() {
        cmd.arg("-C").arg(&conn.charset);
        cmd.env("P4CHARSET", &conn.charset);
    }
}

pub fn base_command(conn: &P4Conn) -> Command {
    let mut cmd = Command::new("p4");
    for g in conn.global_args() {
        cmd.arg(g);
    }
    apply_charset(&mut cmd, conn);
    // Also hand the ticket to the child through the environment: `sync --parallel`
    // transfer threads open their own connections and re-authenticate from
    // env/tickets, IGNORING `-P` (same blind spot as `-C`). Servers whose ticket
    // lookup is unreliable per-connection (multi-edge auth.id keying) otherwise
    // fail those threads with "P4PASSWD invalid or unset".
    if !conn.ticket.is_empty() {
        cmd.env("P4PASSWD", &conn.ticket);
    }
    // Don't flash a console window when spawning p4 from the GUI process.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// How many times to attempt a command that fails authentication. Auth failures
/// here are TRANSIENT and random, not command-specific: every p4 invocation is a
/// fresh connection, and on a clustered server (e.g. Epic's licensee cluster,
/// whose ticket is keyed by auth.id) an individual connection can fail to
/// validate the session while the next one succeeds — the identical command
/// alternates between working and "P4PASSWD invalid or unset" minutes apart.
const AUTH_ATTEMPTS: usize = 3;
const AUTH_RETRY_PAUSE_MS: u64 = 200;

/// Run a p4 command (built by `build`, so each attempt gets a fresh Command) and
/// retry it on an authentication failure, up to `AUTH_ATTEMPTS`. Retries pass the
/// cached ticket explicitly, and each attempt is logged with a `(auth retry N)`
/// marker so the Commands view shows what happened rather than mystery
/// duplicates. Every p4 entry point funnels through here.
fn run_output(
    conn: &P4Conn,
    args: &[&str],
    build: impl Fn(&P4Conn) -> std::io::Result<std::process::Output>,
) -> Result<std::process::Output, String> {
    let mut c = conn.clone();
    let mut attempt = 0usize;
    loop {
        let start = Instant::now();
        let id = log_command_begin(args);
        let out = build(&c).map_err(|e| format!("failed to launch p4: {e} (is p4 on PATH?)"))?;
        let ok = out.status.success();
        let err = if ok { String::new() } else { extract_error(&out.stdout, &out.stderr) };
        let mut logged: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        if attempt > 0 {
            logged.push(format!("(auth retry {attempt})"));
        }
        let refs: Vec<&str> = logged.iter().map(String::as_str).collect();
        log_command_err(id, &refs, start.elapsed().as_millis(), ok, &err);

        attempt += 1;
        // Only retry when the command produced NOTHING: an auth failure after
        // partial output means it did some work, and re-running could apply a
        // mutation twice.
        let produced_output = !out.stdout.is_empty() && has_data_line(&out.stdout);
        if ok || !is_auth_error(&err) || produced_output || attempt >= AUTH_ATTEMPTS {
            if !ok && is_auth_error(&err) && !matches!(args.first(), Some(&"login") | Some(&"tickets")) {
                // Still refused after the retries: the session is dead, and the
                // window asks for a login (the login checks themselves don't count).
                if let Some(app) = APP.get() {
                    let _ = app.emit("p4-session-expired", serde_json::json!({ "port": conn.port }));
                }
            }
            return Ok(out);
        }
        // Pass the cached ticket explicitly from here on (the automatic lookup is
        // what's flaky), and give the cluster a moment before trying again.
        if c.ticket.is_empty() {
            if let Some(t) = ticket_no_retry(conn) {
                c.ticket = t;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(AUTH_RETRY_PAUSE_MS));
    }
}

/// Run `p4 <global> <args>` WITHOUT `-ztag -Mj` and return raw stdout. For
/// commands whose output is plain text (diff2, print, set), not tagged records.
pub fn run_raw(conn: &P4Conn, args: &[&str]) -> Result<String, String> {
    let out = run_output(conn, args, |c| {
        let mut cmd = base_command(c);
        for a in args {
            cmd.arg(a);
        }
        cmd.output()
    })?;
    Ok(p4_text(&out.stdout).into_owned())
}

/// Did the command emit any NON-error output? For tagged output that means a
/// record without an error severity; for plain output, any non-empty line. Used
/// to keep the auth retry from re-running something that already did work.
fn has_data_line(stdout: &[u8]) -> bool {
    for line in p4_text(stdout).lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(Value::Object(obj)) => {
                let sev = obj.get("severity").and_then(value_as_i64).unwrap_or(0);
                if sev < E_FAILED {
                    return true; // a data (or warning) record
                }
            }
            _ => return true, // plain text output
        }
    }
    false
}

/// Run a plain (untagged) command for its EXIT STATUS, with the shared auth
/// retry: returns (succeeded, error text). For checks like `login -s` / `trust`
/// where the output doesn't matter but a transient auth failure must not be
/// mistaken for a real answer.
pub fn run_status(conn: &P4Conn, args: &[&str]) -> Result<(bool, String), String> {
    let out = run_output(conn, args, |c| {
        let mut cmd = base_command(c);
        for a in args {
            cmd.arg(a);
        }
        cmd.output()
    })?;
    let ok = out.status.success();
    let err = if ok { String::new() } else { extract_error(&out.stdout, &out.stderr) };
    Ok((ok, err))
}

/// `p4 tickets` without the retry wrapper — the retry path calls this to resolve
/// a ticket, so it must not recurse (it's a local file read; it can't auth-fail).
fn ticket_no_retry(conn: &P4Conn) -> Option<String> {
    let mut cmd = base_command(conn);
    cmd.arg("tickets");
    let out = cmd.output().ok()?;
    parse_ticket(&p4_text(&out.stdout), conn)
}

/// Run `p4 <global> <args>` feeding `input` on stdin (for `... -i` spec forms).
/// Returns stdout; errors with stderr on failure.
pub fn run_raw_stdin(conn: &P4Conn, args: &[&str], input: &str) -> Result<String, String> {
    use std::io::Write;
    use std::process::Stdio;
    let mut cmd = base_command(conn);
    for a in args {
        cmd.arg(a);
    }
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let id = log_command_begin(args);
    let mut child = cmd.spawn().map_err(|e| format!("failed to launch p4: {e}"))?;
    if let Some(mut si) = child.stdin.take() {
        si.write_all(input.as_bytes()).map_err(|e| e.to_string())?;
    }
    let start = Instant::now();
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    log_command_err(id, args, start.elapsed().as_millis(), out.status.success(), &if out.status.success() { String::new() } else { extract_error(&out.stdout, &out.stderr) });
    if !out.status.success() {
        let err = p4_text(&out.stderr);
        if !err.trim().is_empty() {
            return Err(err.trim().to_string());
        }
    }
    Ok(p4_text(&out.stdout).into_owned())
}

/// The cached P4 ticket for this connection's user (`p4 tickets`), if any.
/// Used as the password for Swarm REST Basic auth (`user:ticket`). Returns None
/// when not logged in. Output lines look like: `<address> (<user>) <ticket>`.
pub fn ticket(conn: &P4Conn) -> Option<String> {
    parse_ticket(&run_raw(conn, &["tickets"]).ok()?, conn)
}

/// Pick this connection's ticket out of `p4 tickets` output: prefer the entry
/// whose address matches the port, else the first one for `conn.user`.
fn parse_ticket(out: &str, conn: &P4Conn) -> Option<String> {
    let want_user = conn.user.trim();
    let port_tail = conn.port.trim().trim_start_matches("ssl:");
    let mut fallback: Option<String> = None;
    for line in out.lines() {
        let line = line.trim();
        let Some((addr, after)) = line.split_once(" (") else { continue };
        let Some((user, tick)) = after.split_once(") ") else { continue };
        let tick = tick.trim();
        if tick.is_empty() {
            continue;
        }
        if !want_user.is_empty() && user.trim() != want_user {
            continue;
        }
        // User matches (or no filter). Prefer the ticket whose address matches
        // the connection's port; otherwise keep the first as a fallback.
        if !port_tail.is_empty() && addr.trim().contains(port_tail) {
            return Some(tick.to_string());
        }
        if fallback.is_none() {
            fallback = Some(tick.to_string());
        }
    }
    fallback
}

/// Like `run_raw`, but with P4DIFF cleared so `p4 diff` writes the unified diff
/// to stdout instead of launching the external GUI diff tool.
pub fn run_raw_stdout_diff(conn: &P4Conn, args: &[&str]) -> Result<String, String> {
    let mut cmd = base_command(conn);
    cmd.env("P4DIFF", "");
    for a in args {
        cmd.arg(a);
    }
    let start = Instant::now();
    let id = log_command_begin(args);
    let out = cmd
        .output()
        .map_err(|e| format!("failed to launch p4: {e} (is p4 on PATH?)"))?;
    log_command_err(id, args, start.elapsed().as_millis(), out.status.success(), &if out.status.success() { String::new() } else { extract_error(&out.stdout, &out.stderr) });
    Ok(p4_text(&out.stdout).into_owned())
}

/// Run `p4 -ztag -Mj <global> <args>` and return the data records.
///
/// Error records (severity >= E_FAILED) are collected; if there are no data
/// records we return them (joined) as an `Err`. Warnings are dropped silently.
/// Parse `-ztag -Mj` stdout into records AND the error strings that data records
/// would otherwise mask — for batch mutations (e.g. a multi-file sync) where a
/// partial failure must not disappear behind the successes.
fn parse_records_full(
    stdout: &[u8],
    success: bool,
    stderr: &[u8],
) -> Result<(Vec<Record>, Vec<String>), String> {
    parse_tagged(stdout, success, stderr, false)
}

/// The tagged-output parser. `keep_warnings` decides whether severity-2 messages
/// join the returned message list or are dropped as noise.
fn parse_tagged(
    stdout: &[u8],
    success: bool,
    stderr: &[u8],
    keep_warnings: bool,
) -> Result<(Vec<Record>, Vec<String>), String> {
    let stdout = p4_text(stdout);
    let mut records: Vec<Record> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for line in stdout.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let val: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue, // non-JSON noise; ignore
        };
        let Some(obj) = val.as_object() else { continue };

        if let Some(sev) = obj.get("severity").and_then(value_as_i64) {
            if sev >= E_FAILED {
                if let Some(d) = obj.get("data").and_then(|d| d.as_str()) {
                    errors.push(d.trim().to_string());
                }
                continue;
            }
            if sev >= E_WARN {
                if keep_warnings {
                    if let Some(d) = obj.get("data").and_then(|d| d.as_str()) {
                        errors.push(d.trim().to_string());
                    }
                }
                continue; // warning, not fatal, not data
            }
        }
        records.push(obj.clone());
    }
    // Refusals the p4 CLIENT raises while writing files ("Can't clobber writable
    // file <path>") are plain text on stderr, never in the tagged output: without
    // them an unshelve that skipped a file read as complete (measured).
    if keep_warnings {
        errors.extend(p4_text(stderr).lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from));
    }

    if records.is_empty() {
        if !errors.is_empty() {
            return Err(errors.join("\n"));
        }
        if !success {
            let stderr = p4_text(stderr);
            let stderr = stderr.trim();
            if !stderr.is_empty() {
                return Err(stderr.to_string());
            }
        }
    }
    Ok((records, errors))
}

pub fn run(conn: &P4Conn, args: &[&str]) -> Result<Vec<Record>, String> {
    run_full(conn, args).map(|(records, _errors)| records)
}

/// True for the "not authenticated" family — the failure that appears at random
/// on servers whose per-connection ticket lookup is unreliable (multi-edge
/// auth.id keying), where an immediate retry usually lands on a good connection.
pub fn is_auth_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("p4passwd") || m.contains("your session has expired")
}

/// As `run`, but also surfaces the per-record errors a batch's data records
/// would mask (for multi-file mutations — partial failures must be reported).
/// Retries ONCE on an authentication error: each p4 invocation is a fresh
/// connection, and on multi-edge servers the ticket lookup fails at random —
/// one retry turns a red line + stale pane into an invisible hiccup.
pub fn run_full(conn: &P4Conn, args: &[&str]) -> Result<(Vec<Record>, Vec<String>), String> {
    let out = tagged_output(conn, args)?;
    parse_records_full(&out.stdout, out.status.success(), &out.stderr)
}

/// As `run_full`, but the returned messages ALSO include p4's warnings.
///
/// A per-file refusal is a warning, not a failure: `undo -n //nope@=123` prints
/// "no such file(s)." with severity 2 and exit status 0. `run_full` drops those,
/// which is right for a command read for its data and wrong for one whose
/// per-file outcome IS the answer — there, a dropped warning turns "p4 refused
/// this file" into a silent success.
pub fn run_notes(conn: &P4Conn, args: &[&str]) -> Result<(Vec<Record>, Vec<String>), String> {
    let out = tagged_output(conn, args)?;
    parse_tagged(&out.stdout, out.status.success(), &out.stderr, true)
}

/// `p4 -ztag -Mj <args>` with the shared auth retry. The retry lives in
/// `run_output`; tagged commands are idempotent reads or single-shot mutations
/// that fail closed on an auth error, so re-running them is safe.
fn tagged_output(conn: &P4Conn, args: &[&str]) -> Result<std::process::Output, String> {
    run_output(conn, args, |c| {
        let mut cmd = Command::new("p4");
        cmd.arg("-ztag").arg("-Mj");
        for g in c.global_args() {
            cmd.arg(g);
        }
        apply_charset(&mut cmd, c);
        if !c.ticket.is_empty() {
            cmd.env("P4PASSWD", &c.ticket); // see base_command
        }
        for a in args {
            cmd.arg(a);
        }
        // Don't flash a console window when spawning p4 from the GUI process.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd.output()
    })
}

/// Like `run`, but spawns the child and records its PID in `pid_slot` so a long
/// command (the offline-changes scan) can be killed mid-flight to release its
/// server locks — otherwise it blocks interactive writes (submit, reopen).
/// Returns the warnings as well as the records: p4 refuses some files with a
/// warning and NO data record (a `+l` file another client holds), and a scan
/// that keeps only records drops the one sentence explaining the absence.
///
/// `held`, when given, is the count of writes the scan must not run under. It is
/// re-read under the pid lock once the pid is published, which is the lock the
/// write's kill reads the pid under: a write that came in between the caller's
/// own check and the spawn either finds this pid or is seen here.
pub fn run_killable(
    conn: &P4Conn,
    args: &[&str],
    pid_slot: &std::sync::Arc<std::sync::Mutex<Option<u32>>>,
    held: Option<&std::sync::atomic::AtomicUsize>,
) -> Result<(Vec<Record>, Vec<String>), String> {
    let deferred = std::cell::Cell::new(false);
    // Shares the auth retry (run_output) while still publishing the child PID so
    // the scan can be killed mid-flight.
    let out = run_output(conn, args, |c| {
        let mut cmd = Command::new("p4");
        cmd.arg("-ztag").arg("-Mj");
        for g in c.global_args() {
            cmd.arg(g);
        }
        apply_charset(&mut cmd, c);
        if !c.ticket.is_empty() {
            cmd.env("P4PASSWD", &c.ticket); // see base_command
        }
        for a in args {
            cmd.arg(a);
        }
        cmd.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn()?;
        let id = child.id();
        {
            let mut slot = pid_slot.lock().unwrap();
            *slot = Some(id);
            if held.is_some_and(|h| h.load(std::sync::atomic::Ordering::SeqCst) > 0) {
                deferred.set(true);
                let _ = child.kill();
            }
        }
        let out = child.wait_with_output();
        let mut s = pid_slot.lock().unwrap();
        if *s == Some(id) {
            *s = None;
        }
        out
    });
    if deferred.get() {
        return Err(SCAN_DEFERRED.to_string());
    }
    let out = out?;
    parse_tagged(&out.stdout, out.status.success(), &out.stderr, true)
}

/// What a scan held off by a write answers. The frontend matches on "deferred"
/// to try again shortly instead of a whole interval later.
pub const SCAN_DEFERRED: &str = "offline scan deferred: a write is in progress";

/// Like `run`, but a failure record (severity >= E_FAILED) is ALWAYS surfaced as
/// an `Err`, even when the command also emitted data records. `run` lets data
/// records mask errors (fine for reads); for a mutation like `submit` that hides
/// real failures — e.g. "change has shelved files" arrives after progress
/// records, so the submit silently looks successful.
pub fn run_strict(conn: &P4Conn, args: &[&str]) -> Result<Vec<Record>, String> {
    // Auth retry via run_output: it only re-runs when the command produced NO
    // output and failed authentication, so a mutation is never applied twice.
    let out = run_output(conn, args, |c| {
        let mut cmd = Command::new("p4");
        cmd.arg("-ztag").arg("-Mj");
        for g in c.global_args() {
            cmd.arg(g);
        }
        apply_charset(&mut cmd, c);
        if !c.ticket.is_empty() {
            cmd.env("P4PASSWD", &c.ticket); // see base_command
        }
        for a in args {
            cmd.arg(a);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd.output()
    })?;
    let stdout = p4_text(&out.stdout);
    let mut records: Vec<Record> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for line in stdout.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(obj) = val.as_object() else { continue };
        if let Some(sev) = obj.get("severity").and_then(value_as_i64) {
            if sev >= E_FAILED {
                if let Some(d) = obj.get("data").and_then(|d| d.as_str()) {
                    errors.push(d.trim().to_string());
                }
                continue;
            }
            if sev >= E_WARN {
                continue;
            }
        }
        records.push(obj.clone());
    }

    if !errors.is_empty() {
        return Err(errors.join("\n"));
    }
    if !out.status.success() {
        let stderr = p4_text(&out.stderr);
        let stderr = stderr.trim();
        if !stderr.is_empty() {
            return Err(stderr.to_string());
        }
    }
    Ok(records)
}

/// Accept a severity encoded as either a JSON number or a numeric string.
fn value_as_i64(v: &Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
}

/// Several p4 commands pack list results into keys suffixed by row index:
/// filelog uses `rev0`, `change0`, `action0`, `desc0`, ...; describe uses
/// `depotFile0`, `action0`, `rev0`, `fileSize0`, .... Explode such a record
/// into one flat record per row.
///
/// `anchor` is a key that is guaranteed present for every row (`"rev"` for
/// filelog, `"depotFile"` for describe); iteration stops when `{anchor}{i}`
/// is absent. Non-indexed keys (no trailing digit) are treated as shared
/// header fields and copied onto every row — e.g. the top-level `depotFile`
/// in filelog, or `change`/`desc`/`user` in describe.
/// The resolve p4 is actually waiting on, out of an `fstat -Or` record.
///
/// p4 lists every resolve a file has had, settled ones included — an `ignored`
/// base #1/from #2 can sit in front of the `unresolved` base #2/from #3. Taking
/// the first merges against a base two syncs old, which makes content the
/// workspace already holds read as a local add and the depot's copy as an
/// incoming one: the same block, taken twice.
pub fn pending_resolve(rec: &Record) -> Option<Record> {
    let subs = explode_indexed(rec, "resolveBaseFile");
    subs.iter()
        .find(|s| s.get("resolveAction").and_then(|v| v.as_str()) == Some("unresolved"))
        .or_else(|| subs.last())
        .cloned()
}

pub fn explode_indexed(rec: &Record, anchor: &str) -> Vec<Record> {
    // Header fields: keys with no trailing digit and no comma (integration
    // sub-arrays like "file0,0" are always skipped).
    let shared: Record = rec
        .iter()
        .filter(|(k, _)| {
            !k.contains(',') && k.chars().last().map(|c| !c.is_ascii_digit()) == Some(true)
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();

    let mut rows = Vec::new();
    let mut i = 0usize;
    loop {
        if !rec.contains_key(&format!("{anchor}{i}")) {
            break;
        }
        let suffix = i.to_string();
        let mut out = shared.clone();
        for (k, v) in rec.iter() {
            if k.contains(',') {
                continue; // integration sub-array
            }
            let Some(base) = k.strip_suffix(&suffix) else {
                continue;
            };
            // Reject e.g. "rev11" when suffix is "1": the char before the
            // suffix must not itself be a digit.
            if base.is_empty() || base.chars().last().map(|c| c.is_ascii_digit()) == Some(true) {
                continue;
            }
            out.insert(base.to_string(), v.clone());
        }
        rows.push(out);
        i += 1;
    }
    rows
}

#[cfg(test)]
mod resolve_tests {
    use super::{pending_resolve, Record};
    use serde_json::json;

    /// The shape `fstat -Or` returned for ValueHeatMap.ush: a settled resolve in
    /// front of the pending one.
    fn two_resolves() -> Record {
        let mut r = Record::new();
        for (k, v) in [
            ("resolveAction0", "ignored"),
            ("resolveBaseRev0", "1"),
            ("resolveEndFromRev0", "2"),
            ("resolveAction1", "unresolved"),
            ("resolveBaseRev1", "2"),
            ("resolveEndFromRev1", "3"),
            ("resolveBaseFile0", "//d/f"),
            ("resolveBaseFile1", "//d/f"),
        ] {
            r.insert(k.to_string(), json!(v));
        }
        r
    }

    #[test]
    fn takes_the_unresolved_one_not_the_first() {
        let sub = pending_resolve(&two_resolves()).expect("a resolve");
        assert_eq!(sub.get("resolveBaseRev").unwrap(), "2");
        assert_eq!(sub.get("resolveEndFromRev").unwrap(), "3");
    }

    #[test]
    fn a_record_with_no_resolves_yields_none() {
        assert!(pending_resolve(&Record::new()).is_none());
    }
}

#[cfg(test)]
mod notes_tests {
    #[test]
    fn a_client_side_refusal_on_stderr_is_a_note() {
        // An unshelve that opened one file and could not write another: the
        // record is on stdout, the refusal only on stderr (seen live, exit 1).
        let stdout = br#"{"depotFile":"//d/a.cpp","action":"edit"}"#;
        let stderr = b"Can't clobber writable file D:\\ws\\Debug.h\r\n";
        let (recs, notes) = super::parse_tagged(stdout, false, stderr, true).unwrap();
        assert_eq!(recs.len(), 1);
        assert_eq!(notes, vec![r"Can't clobber writable file D:\ws\Debug.h".to_string()]);
        // Commands read only for their data keep ignoring it.
        let (_, quiet) = super::parse_tagged(stdout, false, stderr, false).unwrap();
        assert!(quiet.is_empty());
    }
}

#[cfg(test)]
mod stamp_tests {
    use super::utc_stamp;

    #[test]
    fn known_instants() {
        assert_eq!(utc_stamp(0), "1970-01-01 00:00:00");
        assert_eq!(utc_stamp(1_700_000_000), "2023-11-14 22:13:20");
    }

    #[test]
    fn leap_day_is_not_skipped() {
        assert_eq!(utc_stamp(1_582_934_400), "2020-02-29 00:00:00");
        assert_eq!(utc_stamp(1_583_020_800), "2020-03-01 00:00:00");
    }
}

#[cfg(test)]
mod text_tests {
    #[test]
    fn utf8_output_passes_through_and_a_windows_message_is_decoded() {
        assert_eq!(super::p4_text("//dépôt/a.txt\n".as_bytes()), "//dépôt/a.txt\n");
        // "Hôte inconnu" in cp1252 after a UTF-8 line: each line decoded on its own.
        let mixed = [&b"//d\xc3\xa9p\xc3\xb4t\n"[..], &b"H\xf4te inconnu."[..]].concat();
        let text = super::p4_text(&mixed);
        assert!(text.starts_with("//dépôt\n"), "{text}");
        #[cfg(windows)]
        assert!(!text.contains('\u{FFFD}'), "{text}");
    }
}
