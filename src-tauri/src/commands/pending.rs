//! Pending changelists and their file actions: list, shelved files, submit,
//! shelve, review, rename (description), revert, reopen, new changelist.

use super::{run, v, Res};
use crate::p4::{self, P4Conn};

/// Pending changelists for the connection's client.
#[tauri::command]
pub async fn p4_pending(conn: P4Conn, max: u32) -> Res {
    // Pending is workspace-scoped. Without a client, don't fall back to a
    // user-wide `-u` listing — that showed every workspace's pending CLs even
    // when no workspace was selected.
    if conn.client.is_empty() {
        return Ok(Vec::new());
    }
    let max = max.to_string();
    let mut args = v(&["changes", "-l", "-m", &max, "-s", "pending", "-c"]);
    args.push(conn.client.clone());
    run(conn, args).await
}

/// Files open (in the workspace) for a pending changelist (`opened -c`).
///
/// Records of a NAMED changelist gain `localFile` and `missing`: a file can be
/// open for add or edit with nothing on disk — deleted by hand, or by a tool that did not know
/// p4 held it — and p4 keeps the pending operation regardless, so the whole
/// changelist fails at submit with no earlier sign of it.
#[tauri::command]
pub async fn p4_opened(conn: P4Conn, change: String) -> Res {
    // Empty change = every opened file of the client (one cheap command; the
    // change-detection poll fingerprints it).
    if change.is_empty() {
        // Client-wide: this is the keepalive-rate change-detection poll, which
        // fingerprints the records and counts them. It must stay ONE command —
        // surveying the disk for every opened file in the workspace, several
        // times a minute, to answer a question nothing on screen is asking.
        return run(conn, v(&["opened"])).await;
    }
    let mut recs = run(conn.clone(), v(&["opened", "-c", &change])).await?;
    if recs.is_empty() {
        return Ok(recs);
    }
    let paths: Vec<String> = recs
        .iter()
        .filter_map(|r| r.get("depotFile").and_then(|v| v.as_str()).map(String::from))
        .collect();
    let local = tauri::async_runtime::spawn_blocking(move || local_paths(&conn, &paths))
        .await
        .unwrap_or_default();
    for r in &mut recs {
        let Some(depot) = r.get("depotFile").and_then(|v| v.as_str()).map(String::from) else {
            continue;
        };
        let Some(path) = local.get(&depot) else { continue };
        // A file open for delete is meant to be gone.
        let action = r.get("action").and_then(|v| v.as_str()).unwrap_or("");
        let gone = !matches!(action, "delete" | "move/delete") && !std::path::Path::new(path).exists();
        r.insert("localFile".into(), serde_json::Value::String(path.clone()));
        r.insert("missing".into(), serde_json::Value::Bool(gone));
    }
    Ok(recs)
}

/// Depot path -> where this workspace's view puts it, whether or not the file
/// exists anywhere yet (`p4 where`: `path` is the local syntax).
fn where_paths(conn: &P4Conn, depot: &[String]) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    for chunk in depot.chunks(200) {
        let mut args: Vec<&str> = vec!["where"];
        args.extend(chunk.iter().map(String::as_str));
        let Ok(recs) = p4::run(conn, &args) else { continue };
        for r in recs {
            let (Some(d), Some(p)) = (
                r.get("depotFile").and_then(|v| v.as_str()),
                r.get("path").and_then(|v| v.as_str()),
            ) else {
                continue;
            };
            // An unmapped (`-//…`) line names no place on disk.
            if r.get("unmap").is_none() {
                out.insert(d.to_string(), p.to_string());
            }
        }
    }
    out
}

/// Depot path -> the file it maps to on THIS machine.
///
/// `p4 opened` reports `clientFile` in CLIENT syntax (`//client/path`), which is
/// not a path anything can stat, so the local paths come from `fstat` — whose
/// `clientFile` is the real one. Asked in batches: a changelist can hold more
/// files than a command line can carry.
fn local_paths(conn: &P4Conn, depot: &[String]) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    for chunk in depot.chunks(200) {
        let mut args: Vec<&str> = vec!["fstat", "-T", "depotFile,clientFile"];
        for d in chunk {
            args.push(d.as_str());
        }
        let Ok(recs) = p4::run(conn, &args) else { continue };
        for r in recs {
            let (Some(d), Some(c)) = (
                r.get("depotFile").and_then(|v| v.as_str()),
                r.get("clientFile").and_then(|v| v.as_str()),
            ) else {
                continue;
            };
            out.insert(d.to_string(), c.to_string());
        }
    }
    out
}

/// What happened to one file a restore tried to bring back.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub depot: String,
    pub ok: bool,
    pub message: String,
}

/// Write a changelist's SHELVED content back over the working file.
///
/// For a file that is open but missing from disk: the shelf still holds what it
/// said, and `print -o` puts those bytes back without touching the pending
/// operation — so the add stays an add and the changelist becomes submittable
/// again. Nothing is opened, reverted or resolved here.
#[tauri::command]
pub async fn p4_restore_shelved(
    conn: P4Conn,
    change: String,
    files: Vec<String>,
) -> Result<Vec<RestoreResult>, String> {
    if change.trim().is_empty() {
        return Err("This changelist has no shelf to restore from.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let local = local_paths(&conn, &files);
        let mut out = Vec::new();
        for depot in &files {
            let Some(path) = local.get(depot) else {
                out.push(RestoreResult {
                    depot: depot.clone(),
                    ok: false,
                    message: "not mapped in this workspace".into(),
                });
                continue;
            };
            if let Some(dir) = std::path::Path::new(path).parent() {
                let _ = std::fs::create_dir_all(dir); // the folder may have gone too
            }
            let spec = format!("{depot}@={change}");
            match p4::run_raw(&conn, &["print", "-q", "-o", path, &spec]) {
                Ok(_) if std::path::Path::new(path).exists() => out.push(RestoreResult {
                    depot: depot.clone(),
                    ok: true,
                    message: String::new(),
                }),
                Ok(_) => out.push(RestoreResult {
                    depot: depot.clone(),
                    ok: false,
                    message: "the shelf does not hold this file".into(),
                }),
                Err(e) => out.push(RestoreResult { depot: depot.clone(), ok: false, message: e }),
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("restore task failed: {e}"))?
}

/// Depot paths of files opened for edit whose content is IDENTICAL to the depot
/// revision (`diff -sr`).
///
/// Workspace-wide in one command — `p4 diff` takes no `-c`, and it is cheap
/// anyway: 21 opened files, mostly binary .uasset, answered in 0.21s. Binaries
/// are compared without needing `-t`, since the server answers from digests.
///
/// Only `edit`/`integrate` files can appear: an `add` has no depot revision to
/// match and a `delete` is meant to be missing, so p4 lists neither. The caller
/// therefore treats "not in this set" as "differs" only for the actions that
/// have something to compare.
#[tauri::command]
pub async fn p4_unchanged_open(conn: P4Conn) -> Result<Vec<String>, String> {
    if conn.client.is_empty() {
        return Ok(Vec::new());
    }
    let (recs, _notes) = p4::run_full(&conn, &["diff", "-sr"])?;
    Ok(unchanged_paths(&recs))
}

/// The depot paths out of a `diff -sr` answer.
fn unchanged_paths(recs: &[p4::Record]) -> Vec<String> {
    recs.iter()
        .filter_map(|r| r.get("depotFile").and_then(|v| v.as_str()).map(str::to_string))
        .collect()
}

/// Shelved files of a pending changelist (`describe -S -s`), one row per file.
#[tauri::command]
pub async fn p4_describe_shelved(conn: P4Conn, change: String) -> Res {
    let recs = run(conn.clone(), v(&["describe", "-S", "-s", &change])).await?;
    let mut out = Vec::new();
    for rec in &recs {
        let rows = p4::explode_indexed(rec, "depotFile");
        if rows.is_empty() {
            out.push(rec.clone());
        } else {
            out.extend(rows);
        }
    }
    // A move is a move/add and a move/delete: name each one's other half
    // (`movedFile`), which describe leaves out, so a list can show one rename.
    let moves: Vec<String> = out
        .iter()
        .filter(|r| r.get("action").and_then(|a| a.as_str()).is_some_and(|a| a.starts_with("move/")))
        .filter_map(|r| r.get("depotFile").and_then(|f| f.as_str()).map(String::from))
        .collect();
    if !moves.is_empty() {
        let mut args = v(&["fstat", "-Rs", "-e", &change, "-T", "depotFile,movedFile"]);
        args.extend(moves);
        if let Ok(stats) = run(conn, args).await {
            let partner: std::collections::HashMap<String, serde_json::Value> = stats
                .iter()
                .filter_map(|s| Some((s.get("depotFile")?.as_str()?.to_string(), s.get("movedFile")?.clone())))
                .collect();
            for r in out.iter_mut() {
                let file = r.get("depotFile").and_then(|f| f.as_str()).unwrap_or("").to_string();
                if let Some(m) = partner.get(&file) {
                    r.insert("movedFile".into(), m.clone());
                }
            }
        }
    }
    Ok(out)
}

/// Submit a pending changelist (`p4 submit -c <change>`, or the default CL).
/// Depot-modifying — call only from an explicit, confirmed user action. Uses the
/// strict runner so a blocked submit (e.g. shelved files still in the CL)
/// surfaces its error instead of being masked by submit's progress records.
#[tauri::command]
pub async fn p4_submit(conn: P4Conn, change: String) -> Res {
    tauri::async_runtime::spawn_blocking(move || {
        let args: Vec<&str> = if change == "default" {
            vec!["submit"]
        } else {
            vec!["submit", "-c", &change]
        };
        p4::run_strict(&conn, &args)
    })
    .await
    .map_err(|e| format!("submit task failed: {e}"))?
}

/// The client's pending changelists that HAVE shelved files
/// (`p4 changes -s shelved -c <client>`, ~0.1s).
///
/// Without this the app cannot tell an empty changelist from a shelved one
/// without describing each of them, so it offered "Delete shelf" on changelists
/// that had no shelf.
#[tauri::command]
pub async fn p4_shelved_changes(conn: P4Conn) -> Res {
    if conn.client.is_empty() {
        return Ok(Vec::new());
    }
    let client = conn.client.clone();
    let mut args = v(&["changes", "-s", "shelved", "-c"]);
    args.push(client);
    run(conn, args).await
}

/// Revert every file open in a changelist, discarding their local edits. The
/// changelist itself stays — an empty changelist is deleted separately, so a
/// revert never silently takes the description with it.
///
/// `depot_files` is what the caller already knows is in the changelist. NAMING
/// them matters: `//...` makes p4 expand the whole depot through the client view
/// before the `-c` filter applies, measured at 119s on this user's workspace
/// against a fraction of a second for the same revert with the files spelled
/// out. `-c` is kept either way, so a stale list can never revert a file that
/// has since moved to another changelist. Empty = fall back to `//...`, which is
/// slow but complete.
#[tauri::command]
pub async fn p4_revert_change(conn: P4Conn, change: String, depot_files: Vec<String>, wipe: Option<bool>) -> Res {
    // `-w`: files open for add are deleted from disk, not left untracked.
    let head: &[&str] = if wipe.unwrap_or(false) { &["revert", "-w"] } else { &["revert"] };
    run(conn, revert_change_args(head, &change, depot_files)).await
}

/// The same, keeping the workspace content (`-k`): the files leave the
/// changelist and stay on disk as offline changes.
#[tauri::command]
pub async fn p4_revert_keep_change(conn: P4Conn, change: String, depot_files: Vec<String>) -> Res {
    run(conn, revert_change_args(&["revert", "-k"], &change, depot_files)).await
}

/// `<head…> -c <change> <files… | //...>`.
fn revert_change_args(head: &[&str], change: &str, depot_files: Vec<String>) -> Vec<String> {
    let mut args = v(head);
    args.push("-c".to_string());
    args.push(change.to_string());
    if depot_files.is_empty() {
        args.push("//...".to_string());
    } else {
        args.extend(depot_files);
    }
    args
}

/// Delete an EMPTY pending changelist (`p4 change -d <change>`). p4 refuses
/// while it still holds opened or shelved files, and says which — that refusal
/// is the guard, so nothing is reverted or unshelved on the user's behalf here.
///
/// The refusal cannot be read from the command's own result: p4 reports it as an
/// ordinary info line with NO severity and exit status 0 — verified,
/// `{"data":"Change N has 1 open file(s) ... can't be deleted.","level":0}`
/// against the same shape as success, `{"data":"Change N deleted.","level":0}`.
/// Every runner therefore takes it for a data record and reports success, which
/// is how a refused delete produced a "Changelist @N deleted." notification. So
/// the outcome is read from the STATE afterwards, not from the message.
#[tauri::command]
pub async fn p4_delete_change(conn: P4Conn, change: String) -> Res {
    tauri::async_runtime::spawn_blocking(move || {
        let out = p4::run(&conn, &["change", "-d", &change])?;
        let status = p4::run(&conn, &["change", "-o", &change])
            .ok()
            .and_then(|r| {
                r.first()
                    .and_then(|r| r.get("Status"))
                    .and_then(|v| v.as_str())
                    .map(String::from)
            });
        if still_exists(status.as_deref()) {
            let why: String = out
                .iter()
                .filter_map(|r| r.get("data").and_then(|v| v.as_str()))
                .collect::<Vec<_>>()
                .join(" ");
            return Err(if why.trim().is_empty() {
                format!("changelist @{change} could not be deleted")
            } else {
                why.trim().to_string()
            });
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("delete-changelist task failed: {e}"))?
}

/// Does `change -o` still describe a real changelist? A deleted (or never-used)
/// number answers "Change N unknown." — no record, hence no status — while a
/// surviving one reports `pending` or `shelved`.
fn still_exists(status: Option<&str>) -> bool {
    matches!(status, Some(s) if s != "new")
}

/// Delete shelved files (`p4 shelve -d -c <change> [files…]`): the whole shelf
/// with no files, or just the ones named — p4 answers the partial case with
/// "Shelved change N partially deleted, still contains 1 file(s)".
#[tauri::command]
pub async fn p4_shelve_delete(conn: P4Conn, change: String, files: Vec<String>) -> Res {
    let mut args = v(&["shelve", "-d", "-c", &change]);
    args.extend(files);
    run(conn, args).await
}

/// Restore a changelist's shelved files into the workspace
/// (`p4 unshelve -s <change> -c <change>`), leaving the shelf in place — the
/// server copy stays as a safety net until "Delete shelf" removes it.
///
/// The result is reported rather than assumed. p4 permits unshelving over an
/// already-open file only when both sides are `edit`, and then flags the file
/// UNRESOLVED (`p4 resolve` required); unshelving an `add` over an open file is
/// not supported at all. So the notice has to be able to say "restored, and some
/// of it needs a resolve" instead of a flat success.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnshelveResult {
    pub restored: u32,
    pub needs_resolve: bool,
    /// p4's own remarks (warnings included) — shown when there is something to say.
    pub notes: Vec<String>,
    /// Shelved files p4 did not open, each with p4's reason when one names it.
    /// p4 skips a file it refuses (an add onto an untracked local copy: "can't
    /// clobber writable file") and still restores the rest with exit status 0.
    pub skipped: Vec<Skipped>,
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Skipped {
    pub file: String,
    pub line: String,
}

/// A p4 message that refuses a file ("Can't clobber writable file …").
fn is_refusal(note: &str) -> bool {
    let l = note.to_lowercase();
    ["can't", "cannot", "failed"].iter().any(|w| l.contains(w))
}

/// The shelved files that did not come back, and the note that explains each:
/// the one naming its depot path, else its local path, else its file name.
///
/// A file p4 still LISTED can have been refused too: an add onto a writable
/// local copy comes back as a record and then "Can't clobber writable file
/// <local path>", with the open rolled back (measured on a real report). So a
/// refusal naming the file by depot or local path counts as skipped as well.
fn skipped_files(
    wanted: &[String],
    restored: &[String],
    local: &std::collections::HashMap<String, String>,
    notes: &[String],
) -> Vec<Skipped> {
    let got: std::collections::HashSet<&str> = restored.iter().map(String::as_str).collect();
    let lower = |s: &str| s.replace('\\', "/").to_lowercase();
    let refusals: Vec<&String> = notes.iter().filter(|n| is_refusal(n)).collect();
    wanted
        .iter()
        .filter_map(|f| {
            let paths: Vec<String> = [Some(f.clone()), local.get(f).cloned()].into_iter().flatten().map(|k| lower(&k)).collect();
            let refused = refusals.iter().find(|n| paths.iter().any(|p| lower(n).contains(p.as_str())));
            if let Some(n) = refused {
                return Some(Skipped { file: f.clone(), line: (*n).clone() });
            }
            if got.contains(f.as_str()) {
                return None;
            }
            let name = lower(f.rsplit('/').next().unwrap_or(f));
            let line = paths
                .iter()
                .chain(std::iter::once(&name))
                .find_map(|k| notes.iter().find(|n| lower(n).contains(k.as_str())))
                .cloned()
                .unwrap_or_else(|| format!("{f} - not unshelved"));
            Some(Skipped { file: f.clone(), line })
        })
        .collect()
}

/// How a shelf from ANOTHER stream could reach this workspace.
///
/// p4 can generate a branch view between two streams (`unshelve -S <stream>
/// -P <parent>`), which is the only way a shelf whose files are not in the
/// client view can be placed. Whether it accepts a given pair is p4's business,
/// not ours to predict — so this is only ever returned after `unshelve -n` has
/// said it would work.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnshelveMapping {
    /// The stream the shelved files live in.
    pub from: String,
    /// This workspace's stream, where they would land.
    pub into: String,
    /// How many files the preview said it would open.
    pub files: usize,
}

/// The stream a depot path belongs to, from a list of known streams: the longest
/// one that prefixes it.
pub(crate) fn stream_of(path: &str, streams: &[String]) -> Option<String> {
    streams
        .iter()
        .filter(|s| path.starts_with(&format!("{s}/")))
        .max_by_key(|s| s.len())
        .cloned()
}

/// Could this shelf be unshelved through a generated branch view, and how?
///
/// Called only after a plain unshelve has been refused for being outside the
/// client view. Everything here is read-only, `unshelve -n` included.
#[tauri::command]
pub async fn p4_unshelve_mapping(
    conn: P4Conn,
    change: String,
) -> Result<Option<UnshelveMapping>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Where this workspace lives.
        let info = p4::run(&conn, &["info"])?;
        let into = info
            .first()
            .and_then(|r| r.get("clientStream").or_else(|| r.get("Client stream")))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if into.is_empty() {
            return Ok(None); // not a stream client: nothing to generate a view from
        }
        // Where the shelved files live.
        let shelved = p4::run(&conn, &["describe", "-S", "-s", &change])?;
        let Some(first) = shelved
            .iter()
            .filter_map(|r| r.get("depotFile0").or_else(|| r.get("depotFile")))
            .filter_map(|v| v.as_str())
            .next()
            .map(|s| s.to_string())
        else {
            return Ok(None);
        };
        let streams: Vec<String> = p4::run(&conn, &["streams"])?
            .iter()
            .filter_map(|r| r.get("Stream").and_then(|v| v.as_str()).map(String::from))
            .collect();
        let Some(from) = stream_of(&first, &streams) else { return Ok(None) };
        if from == into {
            return Ok(None); // same stream: the view was never the problem
        }
        // Ask p4 whether it would work, rather than reasoning about whether the
        // two streams are related. `-n` writes nothing.
        let preview = p4::run_notes(
            &conn,
            &["unshelve", "-n", "-s", &change, "-S", &from, "-P", &into],
        );
        match preview {
            Ok((recs, _notes)) if !recs.is_empty() => Ok(Some(UnshelveMapping {
                from,
                into,
                files: recs.iter().filter(|r| r.contains_key("depotFile")).count(),
            })),
            _ => Ok(None),
        }
    })
    .await
    .map_err(|e| format!("unshelve-mapping task failed: {e}"))?
}

/// `files` empty restores the whole shelf; naming files restores only those,
/// leaving the rest shelved (`p4 unshelve -s <change> [-c <change>] [file…]`).
///
/// `stream`/`parent`, when given, add the generated branch view that lets a
/// shelf from another stream land here — see `p4_unshelve_mapping`, which is
/// what decides they are worth passing.
#[tauri::command]
pub async fn p4_unshelve(
    conn: P4Conn,
    change: String,
    files: Vec<String>,
    stream: Option<String>,
    parent: Option<String>,
    force: Option<bool>,
) -> Result<UnshelveResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // run_notes, not run: a per-file refusal is a WARNING with exit status 0
        // (see commands/undo.rs), so `run` would drop the reason and report a
        // success that never happened.
        let mut args: Vec<&str> = vec!["unshelve", "-s", &change, "-c", &change];
        // -f: overwrite a writable local copy p4 would otherwise refuse.
        if force.unwrap_or(false) {
            args.push("-f");
        }
        let mapped = stream.is_some() && parent.is_some();
        if let (Some(s), Some(p)) = (stream.as_deref(), parent.as_deref()) {
            args.extend(["-S", s, "-P", p]);
        }
        args.extend(files.iter().map(String::as_str));
        // A run where p4 refused EVERY file may come back as an error: its
        // messages are what the report needs, so they are kept, not thrown.
        let (recs, notes) = match p4::run_notes(&conn, &args) {
            Ok(r) => r,
            Err(e) => (Vec::new(), e.lines().map(str::to_string).filter(|l| !l.trim().is_empty()).collect()),
        };
        // What was asked for against what p4 opened. A mapped unshelve lands
        // files at other paths, so it cannot be compared this way.
        let skipped = if mapped {
            Vec::new()
        } else {
            let wanted: Vec<String> = if files.is_empty() {
                p4::run(&conn, &["describe", "-S", "-s", &change])
                    .unwrap_or_default()
                    .iter()
                    .flat_map(|r| p4::explode_indexed(r, "depotFile"))
                    .filter_map(|r| r.get("depotFile").and_then(|v| v.as_str()).map(String::from))
                    .collect()
            } else {
                files.clone()
            };
            let restored: Vec<String> = recs
                .iter()
                .filter_map(|r| r.get("depotFile").and_then(|v| v.as_str()).map(String::from))
                .collect();
            // Local paths only when something is off: p4 names refused files by them.
            // A refused ADD exists nowhere yet (not in the depot, its open rolled
            // back), so fstat knows no path for it: `p4 where` maps it anyway.
            let clean = notes.is_empty() && wanted.iter().all(|f| restored.contains(f));
            let mut local = if clean { Default::default() } else { local_paths(&conn, &wanted) };
            if !clean {
                let unmapped: Vec<String> = wanted.iter().filter(|f| !local.contains_key(*f)).cloned().collect();
                local.extend(where_paths(&conn, &unmapped));
            }
            skipped_files(&wanted, &restored, &local, &notes)
        };
        if recs.is_empty() {
            // Every file refused (e.g. all onto writable local copies): the report
            // can force them. Anything else (not in the client view…) stays an error.
            if skipped.iter().any(|s| is_refusal(&s.line)) {
                return Ok(UnshelveResult { restored: 0, needs_resolve: false, notes, skipped });
            }
            return Err(if notes.is_empty() {
                format!("nothing was unshelved from @{change}")
            } else {
                notes.join("; ")
            });
        }
        // Ask the STATE, never the message. p4 reports an unshelve as
        // "...#10 - unshelved, opened for edit" whether or not it left a merge to
        // settle, and it says nothing about a resolve — verified live. `resolve -n
        // -c <change>` is exact and scoped to this changelist: files to resolve
        // come back as records, and "No file(s) to resolve." is a severity-2
        // warning that `run` drops, so an empty result means genuinely nothing.
        let mut resolve_args: Vec<&str> = vec!["resolve", "-n", "-c", &change];
        resolve_args.extend(files.iter().map(String::as_str));
        let needs_resolve = p4::run(&conn, &resolve_args)
            .map(|r| !r.is_empty())
            .unwrap_or(false);
        // p4 lists a refused file among the unshelved ones: it was not opened.
        let refused_listed = skipped
            .iter()
            .filter(|s| recs.iter().any(|r| r.get("depotFile").and_then(|v| v.as_str()) == Some(s.file.as_str())))
            .count();
        let restored = recs.len().saturating_sub(refused_listed) as u32;
        Ok(UnshelveResult { restored, needs_resolve, notes, skipped })
    })
    .await
    .map_err(|e| format!("unshelve task failed: {e}"))?
}

/// (Re)shelve a changelist's files — used to update an existing Swarm review
/// (Swarm picks up the new shelf), and to shelve part of a changelist.
///
/// `replace` is "make the shelf match the changelist": `-r`, which p4 documents
/// as "previously shelved files will be deleted". That is what the caller wants
/// when re-shelving a changelist whose files have changed — `-f` updates what is
/// shelved and adds what is new but leaves the rest, so a file that had left the
/// changelist stayed in the shelf.
///
/// Without it, `-f`: naming files is ADDITIVE, verified live — shelving one file
/// of a two-file changelist and then the other left both in the shelf. That is
/// right for shelving PART of a changelist, which must not throw away the rest
/// of it, and it is why the counterpart below removes files one at a time.
///
/// The caller decides rather than this inferring it from an empty file list,
/// because a FIRST shelve has nothing to replace and `-r` is only documented
/// against an existing one.
#[tauri::command]
pub async fn p4_shelve(
    conn: P4Conn,
    change: String,
    files: Vec<String>,
    replace: bool,
) -> Res {
    let mut args = if replace && files.is_empty() {
        v(&["shelve", "-r", "-c", &change])
    } else {
        v(&["shelve", "-f", "-c", &change])
    };
    args.extend(files);
    run(conn, args).await
}

/// What parking does (or, on a dry run, would do) to one changelist.
#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Parked {
    pub change: String,
    pub files: usize,
    /// It had a shelf before.
    pub had_shelf: bool,
    /// Its shelf is (to be) written: there was none, or it no longer matches the
    /// files on disk. Replacing a `#review` changelist's shelf updates its review.
    pub shelves: bool,
}

/// Does the shelf of `change` hold exactly `opened`, with the same content as
/// on disk? `p4 diff -sa <file>@=<change>` names every file that differs.
fn shelf_matches(conn: &P4Conn, change: &str, opened: &[String]) -> bool {
    let shelved: std::collections::BTreeSet<String> = p4::run(conn, &["describe", "-S", "-s", change])
        .unwrap_or_default()
        .iter()
        .flat_map(|r| p4::explode_indexed(r, "depotFile"))
        .filter_map(|r| r.get("depotFile").and_then(|v| v.as_str()).map(String::from))
        .collect();
    if shelved.len() != opened.len() || opened.iter().any(|f| !shelved.contains(f)) {
        return false;
    }
    // `diff -sa` cannot compare a file with no synced revision (an add, a
    // branch, a move's new name): it answers "file(s) not on client". Those are
    // compared byte for byte against the printed shelf instead.
    let mut unsynced: Vec<String> = Vec::new();
    for chunk in opened.chunks(100) {
        let specs: Vec<String> = chunk.iter().map(|f| format!("{f}@={change}")).collect();
        let mut args: Vec<&str> = vec!["diff", "-sa"];
        args.extend(specs.iter().map(String::as_str));
        let notes = match p4::run_notes(conn, &args) {
            Ok((recs, _)) if !recs.is_empty() => return false, // a file differs
            Ok((_, notes)) => notes,
            Err(e) => e.lines().map(str::to_string).collect(),
        };
        for n in notes.iter().filter(|n| !n.trim().is_empty()) {
            match n.split_once(&format!("@={change} - ")) {
                Some((file, why)) if why.contains("not on client") => unsynced.push(file.trim().to_string()),
                _ => return false,
            }
        }
    }
    let local = local_paths(conn, &unsynced);
    unsynced.iter().enumerate().all(|(i, f)| {
        let Some(path) = local.get(f) else { return false };
        let tmp = std::env::temp_dir().join(format!("auger-park-{}-{change}-{i}", std::process::id()));
        let tmp_s = tmp.to_string_lossy().to_string();
        let same = p4::run_raw(conn, &["print", "-q", "-o", &tmp_s, &format!("{f}@={change}")]).is_ok()
            && matches!((std::fs::read(&tmp), std::fs::read(path)), (Ok(a), Ok(b)) if a == b);
        // `print -o` leaves it read-only, which Windows will not delete.
        if let Ok(md) = std::fs::metadata(&tmp) {
            let mut perm = md.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            perm.set_readonly(false);
            let _ = std::fs::set_permissions(&tmp, perm);
        }
        let _ = std::fs::remove_file(&tmp);
        same
    })
}

/// Park numbered changelists before a stream switch, which `p4 switch` refuses
/// while any has open files: each one's files go to its shelf, then are
/// reverted (`-w`: an added file is in the shelf, so it leaves the disk too).
/// The changelists stay pending with their shelves, to come back by unshelving.
///
/// Nothing is reverted until EVERY shelf is known to hold its files, so a
/// shelve that fails (a file missing on disk) stops it with the workspace as it
/// was. A shelf that already matches the disk is left alone: re-shelving a
/// `#review` changelist would update its Swarm review for nothing. `dry_run`
/// reports what would happen and changes nothing.
#[tauri::command]
pub async fn p4_park_changelists(conn: P4Conn, changes: Vec<String>, dry_run: bool) -> Result<Vec<Parked>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let opened_in = |change: &str| -> Result<Vec<String>, String> {
            Ok(p4::run(&conn, &["opened", "-c", change])?
                .iter()
                .filter_map(|r| r.get("depotFile").and_then(|v| v.as_str()).map(String::from))
                .collect())
        };
        let mut plan = Vec::new();
        let mut files_of = Vec::new();
        for change in &changes {
            let opened = opened_in(change)?;
            if opened.is_empty() {
                continue;
            }
            let had_shelf = !p4::run(&conn, &["describe", "-S", "-s", change])
                .unwrap_or_default()
                .iter()
                .flat_map(|r| p4::explode_indexed(r, "depotFile"))
                .collect::<Vec<_>>()
                .is_empty();
            let shelves = !had_shelf || !shelf_matches(&conn, change, &opened);
            plan.push(Parked { change: change.clone(), files: opened.len(), had_shelf, shelves });
            files_of.push(opened);
        }
        if dry_run {
            return Ok(plan);
        }
        for (p, opened) in plan.iter().zip(&files_of) {
            if p.shelves {
                let flag = if p.had_shelf { "-r" } else { "-f" };
                p4::run_strict(&conn, &["shelve", flag, "-c", &p.change])
                    .map_err(|e| format!("@{} could not be shelved, so nothing was reverted: {e}", p.change))?;
            }
            if !shelf_matches(&conn, &p.change, opened) {
                return Err(format!(
                    "The shelf of @{} does not hold all of its open files, so nothing was reverted.",
                    p.change
                ));
            }
        }
        for (p, opened) in plan.iter().zip(&files_of) {
            for chunk in opened.chunks(100) {
                let mut args: Vec<&str> = vec!["revert", "-w", "-c", &p.change];
                args.extend(chunk.iter().map(String::as_str));
                p4::run_strict(&conn, &args).map_err(|e| format!("@{} is shelved, but its revert failed: {e}", p.change))?;
            }
        }
        Ok(plan)
    })
    .await
    .map_err(|e| format!("park task failed: {e}"))?
}

/// Request a Swarm review: ensure `#review` is in the changelist description,
/// then shelve. Swarm's trigger creates the review from the shelf.
#[tauri::command]
pub async fn p4_request_review(conn: P4Conn, change: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let recs = p4::run(&conn, &["change", "-o", &change])?;
        let desc = recs
            .first()
            .and_then(|r| r.get("Description"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !desc.contains("#review") {
            let newdesc = format!("{}\n#review", desc.trim_end());
            // Emit the form with the new Description, then feed it to `change -i`.
            let field = format!("Description={newdesc}");
            let form = p4::run_raw(&conn, &["--field", &field, "change", "-o", &change])?;
            p4::run_raw_stdin(&conn, &["change", "-i"], &form)?;
        }
        p4::run_raw(&conn, &["shelve", "-f", "-c", &change])?;
        Ok(())
    })
    .await
    .map_err(|e| format!("review task failed: {e}"))?
}

/// Set a numbered pending changelist's description (`change -o | change -i`).
/// This is the closest thing to "renaming" a changelist in Perforce.
#[tauri::command]
pub async fn p4_set_description(
    conn: P4Conn,
    change: String,
    description: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let field = format!("Description={description}");
        let form = p4::run_raw(&conn, &["--field", &field, "change", "-o", &change])?;
        p4::run_raw_stdin(&conn, &["change", "-i"], &form)?;
        Ok(())
    })
    .await
    .map_err(|e| format!("rename task failed: {e}"))?
}

/// Revert an opened file, discarding local changes (`p4 revert <file>`).
#[tauri::command]
pub async fn p4_revert(conn: P4Conn, depot_file: String, wipe: Option<bool>) -> Res {
    if wipe.unwrap_or(false) {
        return run(conn, v(&["revert", "-w", &depot_file])).await;
    }
    run(conn, v(&["revert", &depot_file])).await
}

/// Un-open files while keeping the workspace content (`p4 revert -k <files…>`):
/// drops them from their changelist but leaves your local edits on disk.
/// One command for the whole set, like `p4_reopen`.
#[tauri::command]
pub async fn p4_revert_keep(conn: P4Conn, depot_files: Vec<String>) -> Res {
    if depot_files.is_empty() {
        return Ok(Vec::new());
    }
    let mut args = v(&["revert", "-k"]);
    args.extend(depot_files);
    run(conn, args).await
}



/// Move opened files to another pending changelist (`p4 reopen -c <change>
/// <files…>`); `change` may be "default". One command for the whole set: a
/// dragged multi-selection is one move, not N.
#[tauri::command]
pub async fn p4_reopen(conn: P4Conn, depot_files: Vec<String>, change: String) -> Res {
    if depot_files.is_empty() {
        return Ok(Vec::new());
    }
    let mut args = v(&["reopen", "-c", &change]);
    args.extend(depot_files);
    run(conn, args).await
}

/// Create a new empty pending changelist with `description`; returns its number.
/// The `change -o` form's Files section is stripped so currently-open files are
/// NOT swept into the new changelist.
#[tauri::command]
pub async fn p4_new_changelist(conn: P4Conn, description: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let field = format!("Description={description}");
        let form = p4::run_raw(&conn, &["--field", &field, "change", "-o"])?;
        let form = match form.find("\nFiles:") {
            Some(i) => format!("{}\n", &form[..i]),
            None => form,
        };
        let out = p4::run_raw_stdin(&conn, &["change", "-i"], &form)?;
        // Output looks like: "Change 12345 created."
        out.split_whitespace()
            .skip_while(|w| *w != "Change")
            .nth(1)
            .map(|s| s.trim_end_matches('.').to_string())
            .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
            .ok_or_else(|| format!("could not parse new change number from: {}", out.trim()))
    })
    .await
    .map_err(|e| format!("new-changelist task failed: {e}"))?
}

#[cfg(test)]
mod type_tests {
    use super::is_exclusive;

    #[test]
    fn exclusive_types_are_recognised() {
        // Live: every .uasset on this depot is binary+l, and an open on one of
        // them locks everyone else out.
        assert!(is_exclusive("binary+l"));
        assert!(is_exclusive("text+lw"));
        assert!(is_exclusive("text+Cl"));
    }

    #[test]
    fn shared_types_are_not() {
        // Live: DefaultEditorPerProjectUserSettings.ini is text+w and was open by
        // two people at once, blocking nobody.
        assert!(!is_exclusive("text+w"));
        assert!(!is_exclusive("text"));
        assert!(!is_exclusive("binary"));
        assert!(!is_exclusive(""));
    }

    #[test]
    fn only_the_modifiers_are_searched() {
        // The whole reason this is a function: an `l` in the BASE type must not
        // count. Anything before the '+' is a name, not a permission.
        assert!(!is_exclusive("apple+w"));
        assert!(!is_exclusive("symlink"));
        assert!(!is_exclusive("symlink+w"));
    }
}

#[cfg(test)]
mod delete_tests {
    use super::still_exists;

    #[test]
    fn a_deleted_changelist_reports_no_status() {
        // "Change N unknown." yields no record at all.
        assert!(!still_exists(None));
        // A number p4 offers as a fresh form is not an existing changelist.
        assert!(!still_exists(Some("new")));
    }

    #[test]
    fn a_surviving_changelist_is_detected() {
        assert!(still_exists(Some("pending")));
        assert!(still_exists(Some("shelved")));
    }
}

/// Who has a file open, and who — if anyone — holds it exclusively.
///
/// Perforce answers this in two different ways and the difference matters:
///
/// * an explicit `p4 lock` shows up as `otherLock` (someone else) or `ourLock`;
/// * a file whose type carries `+l` is exclusive-open, so ANY open on it locks
///   everyone else out — and fstat reports NO lock field for that case, only
///   `otherOpen0`. Verified on a live `binary+l` asset held by another user:
///   `otherOpen0`/`otherAction0`/`otherChange0` came back, `otherLock` did not.
///
/// So "who owns the lock" is `otherLock`, else the holder of an open on a `+l`
/// file. Everything else is a plain shared checkout, which blocks nobody.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Holder {
    /// User name alone, and the workspace they hold it in.
    pub user: String,
    pub client: String,
    pub action: String,
    pub change: String,
    /// This holder blocks everyone else: an explicit lock, or an open on a `+l`
    /// file.
    pub blocking: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHolders {
    pub depot_file: String,
    pub head_type: String,
    /// The type carries `+l`: one open at a time, whoever gets there first.
    pub exclusive_type: bool,
    /// We have it open — the reason nobody ELSE can, on an exclusive type.
    pub our_action: String,
    /// We hold an explicit `p4 lock`.
    pub our_lock: bool,
    /// Someone else holds an explicit `p4 lock`.
    pub other_lock: bool,
    /// Everyone else holding it open, in p4's order.
    pub others: Vec<Holder>,
}

/// Does this file type take an exclusive lock on open?
///
/// The `l` modifier follows the base type after `+` — `binary+l`, `text+lw`.
/// Only the MODIFIERS may be searched: base types and other modifiers contain
/// `l` too (`text+Cl` is exclusive, but a naive contains() on the whole string
/// would also call `apple`-ish or `+C`-with-l-in-the-base types exclusive).
fn is_exclusive(head_type: &str) -> bool {
    head_type.split_once('+').map(|(_, m)| m.contains('l')).unwrap_or(false)
}

#[tauri::command]
pub async fn p4_file_holders(conn: P4Conn, depot_file: String) -> Result<FileHolders, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // No -T: the other-user fields are indexed (otherOpen0, otherOpen1, …) and
        // their count is not known in advance, so ask for the whole record.
        let recs = p4::run(&conn, &["fstat", &depot_file])?;
        let rec = recs.first().ok_or_else(|| format!("{depot_file} is not in the depot"))?;
        let get = |k: &str| rec.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();

        let head_type = get("headType");
        let exclusive_type = is_exclusive(&head_type);
        let other_lock = rec.contains_key("otherLock") || rec.contains_key("otherLock0");
        let our_lock = rec.contains_key("ourLock");

        let others: Vec<Holder> = p4::explode_indexed(rec, "otherOpen")
            .iter()
            .map(|r| {
                let who = r.get("otherOpen").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let (user, client) = match who.split_once('@') {
                    Some((u, c)) => (u.to_string(), c.to_string()),
                    None => (who.clone(), String::new()),
                };
                Holder {
                    user,
                    client,
                    action: r.get("otherAction").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    change: r.get("otherChange").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    blocking: exclusive_type || other_lock,
                }
            })
            .collect();

        Ok(FileHolders {
            depot_file: get("depotFile"),
            head_type,
            exclusive_type,
            our_action: get("action"),
            our_lock,
            other_lock,
            others,
        })
    })
    .await
    .map_err(|e| format!("file-holders task failed: {e}"))?
}

#[cfg(test)]
mod unchanged_tests {
    use super::*;
    use serde_json::json;

    fn rec(pairs: &[(&str, &str)]) -> p4::Record {
        let mut m = p4::Record::default();
        for (k, v) in pairs {
            m.insert(k.to_string(), json!(v));
        }
        m
    }

    #[test]
    fn reads_the_depot_paths_of_diff_sr() {
        // The measured shape: one field record per file, depotFile + clientFile +
        // rev + type.
        let recs = vec![
            rec(&[
                ("depotFile", "//Curiosity/main/Curiosity.uproject"),
                ("clientFile", "H:\\Dev\\Curiosity\\Games\\Curiosity\\Curiosity.uproject"),
                ("rev", "61"),
                ("type", "text+D"),
            ]),
            rec(&[("depotFile", "//depot/b.cpp"), ("rev", "3")]),
        ];
        assert_eq!(
            unchanged_paths(&recs),
            vec!["//Curiosity/main/Curiosity.uproject", "//depot/b.cpp"]
        );
    }

    #[test]
    fn an_empty_answer_means_everything_differs() {
        let none: Vec<p4::Record> = Vec::new();
        assert!(unchanged_paths(&none).is_empty());
    }

    #[test]
    fn a_refused_add_is_reported_with_its_reason() {
        let wanted = vec!["//d/Main/a.cpp".to_string(), "//d/Main/New.h".to_string()];
        let restored = vec!["//d/Main/a.cpp".to_string()];
        let local = std::collections::HashMap::from([("//d/Main/New.h".to_string(), r"H:\ws\New.h".to_string())]);
        let notes = vec![r"Can't clobber writable file H:\ws\New.h".to_string()];
        assert_eq!(
            skipped_files(&wanted, &restored, &local, &notes),
            vec![Skipped { file: "//d/Main/New.h".into(), line: notes[0].clone() }]
        );
        // No note names it: still listed, with a plain reason.
        let bare = skipped_files(&wanted, &restored, &Default::default(), &[]);
        assert_eq!(bare[0].line, "//d/Main/New.h - not unshelved");
    }

    #[test]
    fn a_listed_file_that_p4_refused_is_still_skipped() {
        // Measured: p4 lists the add, then refuses it by LOCAL path and rolls
        // the open back; only the error says so.
        let wanted = vec!["//d/Main/a.cpp".to_string(), "//d/Main/Debug.h".to_string()];
        let restored = wanted.clone();
        let local = std::collections::HashMap::from([
            ("//d/Main/a.cpp".to_string(), r"D:\ws\a.cpp".to_string()),
            ("//d/Main/Debug.h".to_string(), r"D:\ws\Debug.h".to_string()),
        ]);
        let notes = vec![r"Can't clobber writable file D:\ws\Debug.h".to_string()];
        assert_eq!(
            skipped_files(&wanted, &restored, &local, &notes),
            vec![Skipped { file: "//d/Main/Debug.h".into(), line: notes[0].clone() }]
        );
        // A warning that names a file without refusing it is not a skip.
        let fine = vec![r"D:\ws\Debug.h - also opened by someone".to_string()];
        assert!(skipped_files(&wanted, &restored, &local, &fine).is_empty());
    }
}
