//! Connection feature store: connect/reconnect, the workspace (client) list and
//! selection, the remembered-servers list + switching, workspace stream switch,
//! and the keep-alive/health-check poll. The `conn` object itself stays in the
//! page (it is two-way bound by dialogs); this store drives everything around it.

import { emit, listen } from "@tauri-apps/api/event";
import { p4, pickFolder as pickFolderCmd, type P4Conn, type P4Record, type ParkedChange } from "$lib/p4";
import { loadServers, loadServersAsync, saveServers, withServer, withoutServer } from "$lib/servers";
import {
  loadClientFor,
  saveClientFor,
  loadClientsFor,
  saveClientsFor,
  saveLastServer,
  loadView,
  saveView,
  loadUserFor,
  saveUserFor,
  loadCharsetFor,
  saveCharsetFor,
} from "$lib/nav";
import { browse } from "$lib/browse.svelte";
import { history } from "$lib/history.svelte";
import { pending } from "$lib/pending.svelte";
import { cacheGet, cacheSet } from "$lib/store.svelte";
import { sync } from "$lib/sync.svelte";

/** A changelist parked (shelved, files reverted) for a stream switch, and the
 *  stream it was parked from. */
type ParkedCl = { change: string; from: string };
const parkedKey = (conn: P4Conn) => `parked:${conn.port}:${conn.client}`;
async function loadParked(conn: P4Conn): Promise<ParkedCl[]> {
  try {
    return JSON.parse((await cacheGet("nav", parkedKey(conn))) ?? "[]") as ParkedCl[];
  } catch {
    return [];
  }
}
function saveParked(conn: P4Conn, list: ParkedCl[]): void {
  cacheSet("nav", parkedKey(conn), JSON.stringify(list));
}

type Tab = "history" | "pending" | "reviews" | "stashes" | "streams" | "log" | "notes";
type Hooks = {
  conn: () => P4Conn;
  /** True in a per-workspace window. Those must not move where the MAIN window
   *  reopens: opening CuriosityClean beside Curiosity2 says nothing about which
   *  one the session should start on next time. */
  secondary: () => boolean;
  getTab: () => Tab;
  setConnError: (m: string) => void; // persistent connection banner ("" clears)
  /** Drop the banner only if it is a login/ticket error. */
  clearAuthError: () => void;
  setNotice: (m: string, ms?: number) => void;
  setOptionsOpen: (v: boolean) => void;
  getSyncing: () => boolean;
  setSyncing: (v: boolean) => void;
  askConfirm: (msg: string, title?: string, ok?: string) => Promise<boolean>;
  // A confirmation with a tick-box per item; `picks` says which were ticked.
  askChoices: (
    msg: string,
    title: string,
    ok: string,
    choices: { label: string; detail?: string; checked: boolean }[],
    footer?: string,
  ) => Promise<{ ok: boolean; picks: boolean[] }>;
  // Reload what the open tabs show (the Refresh button). Needed after a login
  // that happened AFTER the views were painted — see connect().
  refreshViews: () => void;
  // Ask for login credentials (user + password); `error` shows why the previous
  // attempt failed (re-prompt loop). Resolves null if cancelled.
  promptLogin: (
    port: string,
    user: string,
    error?: string,
  ) => Promise<{ user: string; password: string } | null>;
};

let h: Hooks | null = null;
let keepAliveId: number | null = null;
let focused = true; // window focus; slows background polling
const KEEPALIVE_MS_FOCUS = 20_000;
const KEEPALIVE_MS_BG = 120_000;
function keepAliveMs(): number {
  return focused ? KEEPALIVE_MS_FOCUS : KEEPALIVE_MS_BG;
}

/** Prepend the `ssl:` prefix Perforce needs when the user omits a protocol —
 *  most servers are SSL and typing a bare host:port otherwise fails to connect. */
function normalizePort(port: string): string {
  const v = port.trim();
  if (!v) return v;
  return /^(ssl|tcp)[46]?:/i.test(v) ? v : "ssl:" + v;
}

/** If `msg` is a unicode-mismatch error, flip conn.charset to the fix and return
 *  true (so the caller retries). A unicode client hitting a non-unicode server
 *  drops its charset ("none"); a plain client hitting a unicode server enables
 *  one ("utf8"). Returns false for unrelated errors. */
function adjustCharset(conn: P4Conn, msg: string): boolean {
  if (/unicode clients? require|requires? a unicode enabled server/i.test(msg) && conn.charset !== "none") {
    conn.charset = "none";
    return true;
  }
  if (/only unicode enabled clients|unicode enabled client/i.test(msg) && conn.charset !== "utf8") {
    conn.charset = "utf8";
    return true;
  }
  return false;
}

/** Prompt for credentials and log in, RE-PROMPTING with the p4 error on failure
 *  until it succeeds or the user cancels — a wrong user (e.g. an account that
 *  doesn't exist on that server) or password must never dead-end the flow.
 *  Charset mismatches are fixed inline. Returns false when cancelled. */
async function loginLoop(conn: P4Conn): Promise<boolean> {
  let error = "";
  for (;;) {
    const cred = await h!.promptLogin(conn.port, conn.user, error);
    if (!cred) return false;
    conn.user = cred.user;
    await p4.trust(conn).catch(() => {}); // first-contact SSL fingerprint
    let lastErr = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await p4.login(conn, cred.password);
        return true;
      } catch (e) {
        lastErr = String(e);
        if (!adjustCharset(conn, lastErr)) break; // not a charset issue — re-prompt
      }
    }
    error = lastErr || "Login failed.";
  }
}

/** One login at a time: a second caller joins the one in progress. Two used to
 *  open the dialog at once (connect at boot + the expired-session handler); the
 *  second replaced the first, whose promise then never settled. */
let loginInFlight: Promise<boolean> | null = null;
function loginOnce(conn: P4Conn): Promise<boolean> {
  if (!loginInFlight) loginInFlight = loginLoop(conn).finally(() => (loginInFlight = null));
  return loginInFlight;
}

let relogging = false;
/** The user cancelled the login for this dead session: failing commands stop
 *  asking until Refresh. */
let declined = false;

/** A command was refused for want of a valid ticket even after its retries
 *  (expired, or dropped by the server) — while `p4 info`, which needs no login,
 *  kept the status at "connected" over emptied views. Re-authenticate the way
 *  connect() does, once however many commands failed, then reload the views. */
async function relogin(): Promise<void> {
  if (!h || !connected || busy || relogging || declined) return;
  const conn = h.conn();
  relogging = true;
  try {
    // p4's own ticket store may hold a newer, valid ticket (a login from P4V) —
    // or the very ticket this window already uses, when the refusal came from a
    // command started with the old one before a login: then nothing is wrong.
    const fresh = await p4.ticketValue(conn).catch(() => "");
    if (fresh) {
      const newer = fresh !== conn.ticket;
      conn.ticket = fresh;
      if ((await p4.loginStatus(conn).catch(() => ({ ok: false, error: "" }))).ok) {
        h.clearAuthError();
        if (newer) h.refreshViews();
        return;
      }
    }
    conn.ticket = ""; // the pinned ticket is the dead one
    h.setConnError("Your Perforce session has expired. Log in to continue — Refresh asks again.");
    // One password prompt for the app: every window hears the event. The others
    // pick the new ticket up from p4's store on their next refused command.
    if (h.secondary()) return;
    const joined = loginInFlight !== null;
    if (!(await loginOnce(conn))) {
      declined = true;
      return;
    }
    if (joined) {
      // connect() owns that login and reloads the views itself.
      h.clearAuthError();
      return;
    }
    conn.ticket = await p4.ticketValue(conn).catch(() => "");
    h.setConnError("");
    h.refreshViews();
    announceLogin(conn);
  } finally {
    relogging = false;
  }
}

/** Tell every window this server has a fresh ticket: the others showed the
 *  expired banner and never prompted, and nothing else would clear it. */
function announceLogin(conn: P4Conn) {
  void emit("p4-session-restored", { port: conn.port }).catch(() => {});
}

/** Another window logged in to this server: take its ticket and drop the banner. */
async function adoptLogin(): Promise<void> {
  if (!h) return;
  const conn = h.conn();
  declined = false;
  const fresh = await p4.ticketValue(conn).catch(() => "");
  if (!fresh || fresh === conn.ticket) {
    h.clearAuthError(); // this window made the login and already has it
    return;
  }
  conn.ticket = fresh;
  if ((await p4.loginStatus(conn).catch(() => ({ ok: false, error: "" }))).ok) {
    h.clearAuthError();
    h.refreshViews();
  }
}

let connected = $state(false);
let busy = $state(false);
let serverVersion = $state("");
let clients = $state<P4Record[]>([]);
let servers = $state<string[]>([]);
let localClients = $state<Set<string>>(new Set()); // clients bound to this machine (Host)
let clientHost = ""; // this machine's hostname (p4 info clientHost)

// Apply a client list: flag the ones bound to this machine (Host match) and
// sort those first.
function setClientList(list: P4Record[]) {
  localClients = new Set(
    clientHost ? list.filter((c) => (c.Host ?? "").trim() === clientHost).map((c) => c.client) : [],
  );
  clients = [...list].sort((a, b) => {
    const la = localClients.has(a.client) ? 0 : 1;
    const lb = localClients.has(b.client) ? 0 : 1;
    return la - lb || a.client.localeCompare(b.client);
  });
}

// Each `p4` CLI call reconnects; the first `dirs` on a huge stream root is a
// ~2.7s server-side cold disk read of db.rev. Re-running it periodically keeps
// that cache hot so it doesn't recur mid-session. Doubles as a health check.
function startKeepAlive() {
  if (keepAliveId !== null) clearInterval(keepAliveId);
  keepAliveId = window.setInterval(async () => {
    if (!h) return;
    try {
      await p4.info(h.conn());
      if (!connected) {
        connected = true; // recovered
        h.setConnError("");
      }
      if (browse.rootPath) p4.dirs(h.conn(), browse.rootPath).catch(() => {}); // keep cache warm
      void pending.checkExternalChanges(); // external checkouts show within a tick
      // A workspace created elsewhere (p4v, another machine) used to appear only
      // after a reconnect. Measured at 0.05s for this user's 7 workspaces, so
      // there is no reason to hold a stale list.
      void connection.refreshClients();
    } catch {
      if (connected) {
        connected = false;
        h.setConnError("Lost connection to the Perforce server. Retrying…");
      }
    }
  }, keepAliveMs());
}

export const connection = {
  init(hooks: Hooks) {
    h = hooks;
    void listen<{ port: string }>("p4-session-expired", (e) => {
      if (h && e.payload.port === h.conn().port) void relogin();
    });
    void listen<{ port: string }>("p4-session-restored", (e) => {
      if (h && e.payload.port === h.conn().port) void adoptLogin();
    });
    servers = loadServers();
    // If localStorage was reset, recover the list from the SQLite source of truth.
    if (!servers.length) loadServersAsync().then((l) => (servers = l.length ? l : servers));
    // Ease off background polling when the app isn't focused.
    if (typeof window !== "undefined") {
      window.addEventListener("focus", () => connection.setFocused(true));
      window.addEventListener("blur", () => connection.setFocused(false));
    }
  },
  /** Window focus changed → re-pace the keep-alive and the offline scan. */
  setFocused(v: boolean) {
    if (v === focused) return;
    focused = v;
    if (keepAliveId !== null) startKeepAlive(); // re-arm keep-alive at the new rate
    pending.setFocused(v);
  },
  /** Refresh after a cancelled login: the next refused command asks again. */
  allowRelogin() {
    declined = false;
  },
  get connected() {
    return connected;
  },
  get busy() {
    return busy;
  },
  get serverVersion() {
    return serverVersion;
  },
  /** Re-read the workspace list. Cheap (`p4 clients -u <user>`: 0.05s here), so
   *  it runs on the keepalive tick and again when the picker is about to open —
   *  a native select does not repaint a popup that is already showing, so the
   *  list has to be current BEFORE it opens. */
  async refreshClients() {
    if (!h || !connected) return;
    const conn = h.conn();
    if (!conn.port) return;
    try {
      const list = await p4.clients(conn);
      if (h.conn().port !== conn.port) return; // server switched mid-fetch
      // Only write when something actually changed. Replacing the array on every
      // tick would re-render the picker's options — and a native select does not
      // take kindly to that while its popup is open.
      const fingerprint = (l: P4Record[]) =>
        l
          .map((c) => `${c.client}|${c.Stream ?? ""}|${c.Root ?? ""}|${c.Host ?? ""}`)
          .sort()
          .join(";");
      if (fingerprint(list) === fingerprint(clients)) return;
      setClientList(list);
      saveClientsFor(conn.port, list);
    } catch {
      /* keep the list we have */
    }
  },

  get clients() {
    return clients;
  },
  get servers() {
    return servers;
  },
  get localClients() {
    return localClients;
  },

  stopKeepAlive() {
    if (keepAliveId !== null) clearInterval(keepAliveId);
    keepAliveId = null;
  },

  rememberServer(port: string) {
    const next = withServer(servers, port);
    if (next !== servers) {
      servers = next;
      saveServers(servers);
    }
  },
  forgetServer(port: string) {
    servers = withoutServer(servers, port);
    saveServers(servers);
    // If we forgot the server we're on, drop the connection so it doesn't linger
    // as the selected entry in the dropdown.
    if (h && port === h.conn().port) {
      connection.stopKeepAlive();
      connected = false;
      const conn = h.conn();
      conn.client = "";
      conn.port = "";
      browse.reset();
    }
  },

  async connect(opts?: {
    skipAuth?: boolean;
    skipReselect?: boolean;
    /** Open THIS workspace rather than the remembered one (a workspace window
     *  was opened for it). */
    target?: string;
    /** Connect and list the workspaces, but select none — an empty window is
     *  opened precisely so a workspace can be chosen in it. */
    pickNone?: boolean;
  }) {
    if (!h) return;
    const conn = h.conn();
    // `skipReselect`: a background validation of an already-open (optimistically
    // shown) workspace — don't flip the UI into a connecting/empty state.
    if (!opts?.skipReselect) {
      busy = true;
      clients = []; // don't show the previous server's workspaces while switching
      localClients = new Set();
    }
    connection.stopKeepAlive(); // no health-check poll while (re)connecting
    h.setConnError("");
    try {
      // Seed the server dropdown: adopt the ambient P4PORT if none was set.
      if (!conn.port) {
        const env = await p4.envPort(conn).catch(() => "");
        if (env) conn.port = env;
      }
      if (conn.port) conn.port = normalizePort(conn.port); // ssl: prefix if omitted
      conn.charset = loadCharsetFor(conn.port); // this server's remembered charset
      const origPort = conn.port;
      // Connect, auto-fixing first-connect papercuts: a server that needs the
      // `ssl:` prefix, an untrusted fingerprint (`p4 trust`), and a unicode
      // client/server charset mismatch.
      let info: P4Record[] | null = null;
      for (let attempt = 0; attempt < 5 && !info; attempt++) {
        try {
          info = await p4.info(conn);
        } catch (e) {
          const msg = String(e);
          if (/SSL/i.test(msg) && conn.port && !conn.port.startsWith("ssl:")) {
            conn.port = "ssl:" + conn.port;
          } else if (/trust|fingerprint|authenticity|P4TRUST/i.test(msg)) {
            await p4.trust(conn).catch(() => {});
          } else if (adjustCharset(conn, msg)) {
            // charset flipped; retry
          } else {
            throw e;
          }
        }
      }
      if (!info) info = await p4.info(conn); // last try; throws → outer catch
      const i = info[0] ?? {};
      serverVersion = i.serverVersion ?? "";
      // Deterministic charset: `p4 info` says whether the server is unicode
      // (works regardless of the client charset). Pin the explicit value on
      // first contact and PERSIST it — every command then carries -C + env
      // P4CHARSET; no mismatch-error guessing on a freshly added server.
      if (!conn.charset) {
        conn.charset = i.unicode === "enabled" ? "utf8" : "none";
        saveCharsetFor(conn.port, conn.charset);
      }
      // Pick the user for this server: a remembered one wins; else the account
      // an existing ticket was issued to (e.g. a prior P4V login) — that server
      // may not accept the ambient P4USER — and only then p4 info's default.
      if (!conn.user) {
        conn.user = (await p4.ticketUser(conn).catch(() => "")) || i.userName || "";
      }
      // If we corrected the port (e.g. added ssl:), replace the remembered entry.
      if (conn.port !== origPort && origPort) connection.forgetServer(origPort);
      connection.rememberServer(conn.port);
      // Ensure this server's session is authenticated; prompt for a password and
      // log in on demand (per-server tickets can be missing or expired). Skip the
      // check when the caller (relogin) has just logged in — some servers don't
      // report the fresh ticket via `login -s` immediately, which re-prompted.
      // Authenticated? A failing `login -s` can mean a missing/expired ticket
      // (→ prompt) OR a charset mismatch (→ fix the charset and re-check; the
      // ticket may be perfectly valid — prompting for a password would be wrong
      // AND recur every boot) OR p4 failing to LOOK UP a valid ticket (multi-
      // edge servers whose auth.id keying doesn't match the edge this connection
      // landed on — seen on Epic; → pass the ticket explicitly via -P).
      let authed = opts?.skipAuth === true;
      if (!authed) {
        const check = () => p4.loginStatus(conn).catch(() => ({ ok: true, error: "" }));
        let st = await check();
        if (!st.ok && adjustCharset(conn, st.error)) st = await check();
        if (!st.ok) {
          const t = await p4.ticketValue(conn).catch(() => "");
          if (t) {
            conn.ticket = t;
            st = await check();
            if (!st.ok) conn.ticket = ""; // the ticket wasn't it — drop it
          }
        }
        authed = st.ok;
      }
      // Whether this connect had to go through the password prompt. The
      // optimistic path (switchServerTo, and the boot reconnect) opens the saved
      // workspace BEFORE calling us, so a login here means every load the UI
      // already did ran against an expired ticket.
      const loggedIn = !authed;
      if (!authed && !(await loginOnce(conn))) {
        connected = false;
        return; // user cancelled — stay disconnected, no success toast
      }
      // The views restored before this connect ran on the expired ticket, and
      // their errors landed after the clear above.
      if (loggedIn) h.clearAuthError();
      // Pin the session to its ticket: later commands can land on a different
      // edge where the automatic lookup fails mid-session ("P4PASSWD invalid").
      if (!conn.ticket) conn.ticket = await p4.ticketValue(conn).catch(() => "");
      if (loggedIn) announceLogin(conn);
      connected = true;
      h.setOptionsOpen(false);
      startKeepAlive();
      saveLastServer(conn.port); // restore THIS server on next launch, regardless of workspace
      saveUserFor(conn.port, conn.user); // remember this server's user
      saveCharsetFor(conn.port, conn.charset); // and its charset choice
      browse.ensureDepotIndex(); // background: build the whole-depot search index
      // Flag workspaces bound to THIS machine (client Host == this host) and
      // sort those first — Host-locked is the accurate signal; a shared client
      // (empty Host) is not "this machine" even if its Root folder exists here.
      clientHost = (i.clientHost ?? "").trim();
      // Prefer the workspace the user last used on this server; fall back to the
      // client reported by `p4 info`.
      const saved = opts?.target || loadClientFor(conn.port);
      const cn = i.clientName;
      const pick = (list: P4Record[]) =>
        saved && list.some((c) => c.client === saved)
          ? saved
          : cn && cn !== "*unknown*" && list.some((c) => c.client === cn)
            ? cn
            : "";

      // Show the cached workspace list instantly, then refresh from the server in
      // the BACKGROUND — so selecting the workspace doesn't wait on a `p4 clients`
      // round-trip (noticeable on a remote server like Epic). A listing failure
      // must SURFACE — swallowing it left a silently-empty dropdown that read as
      // a dead app (e.g. a charset error on a freshly added server).
      const cachedClients = loadClientsFor(conn.port);
      if (cachedClients.length && !opts?.skipReselect) setClientList(cachedClients);
      const refreshClients = p4
        .clients(conn)
        .then((fresh) => {
          setClientList(fresh);
          saveClientsFor(conn.port, fresh);
        })
        .catch((e) => h!.setConnError(`Couldn't list this server's workspaces: ${String(e)}`));

      if (opts?.pickNone) {
        await refreshClients; // the picker is the point of this window
        h.setNotice("Connected — pick a workspace for this window.", 8000);
      } else if (opts?.skipReselect) {
        await refreshClients; // workspace already open — just refresh list + Host marks
        // Those pre-login loads all failed, and nothing re-asked: the History tab
        // stayed empty and the file tree greyed out until the user pressed
        // Refresh by hand. Press it for them.
        if (loggedIn) h.refreshViews();
      } else {
        const cachedTarget = pick(clients);
        if (cachedTarget) {
          await connection.selectClient(cachedTarget); // open now, from the cached list
        } else {
          await refreshClients; // no usable cache — need the fresh list to pick a target
          let t = pick(clients);
          // Fresh server, nothing saved: auto-open a workspace bound to THIS
          // machine rather than sitting on an unexplained empty view.
          if (!t) t = clients.find((c) => localClients.has(c.client))?.client ?? "";
          if (t) {
            await connection.selectClient(t);
          } else if (clients.length) {
            h.setNotice("Connected — pick a workspace from the dropdown.", 6000);
          }
        }
      }
    } catch (e) {
      connected = false;
      h.setConnError(String(e));
    } finally {
      busy = false;
    }
  },

  /** Select a workspace. `target` is the incoming client (from the picker);
   *  omit it to (re)select the current one (e.g. after a stream switch). */
  async selectClient(target?: string) {
    if (!h) return;
    const conn = h.conn();
    const next = target ?? conn.client;
    const prev = conn.client;
    const fallbackTab = h.getTab(); // used only if the incoming ws has no saved view
    // Persist the OUTGOING workspace's view, and read the INCOMING workspace's
    // saved view BEFORE conn.client changes — so neither the page's save-effect
    // nor the reset below can clobber the view we're about to restore.
    if (prev && prev !== next) {
      saveView(prev, { tab: fallbackTab, treePath: browse.selectedTreePath, histMode: history.mode });
    }
    const saved = loadView(next);
    conn.client = next;
    h.setConnError("");
    browse.reset();
    const rec = clients.find((c) => c.client === next);
    if (!rec) return;
    if (!rec.Stream) {
      h.setConnError("This workspace has no stream. Depot browsing currently requires a stream client.");
      return;
    }
    if (!h.secondary()) {
      saveLastServer(conn.port);
      saveClientFor(conn.port, next);
    }
    await browse.openWorkspace(rec.Stream, rec.Root ?? "", saved, fallbackTab);
  },

  /** Open one specific workspace on `port` — how a workspace window boots.
   *  Unlike switchServerTo it never consults the remembered workspace: this
   *  window was opened to show THIS one. `client` empty = connect and let the
   *  user pick. */
  async openAt(port: string, client: string) {
    if (!h) return;
    const conn = h.conn();
    conn.port = normalizePort(port);
    conn.user = loadUserFor(conn.port);
    conn.ticket = "";
    conn.charset = loadCharsetFor(conn.port);
    conn.client = "";
    browse.reset();
    if (!client) {
      await connection.connect({ pickNone: true });
      return;
    }
    // Same optimistic path as a known server: the cached list can open the
    // workspace before `p4 clients` answers, and the real connect validates
    // behind it.
    const cached = loadClientsFor(conn.port);
    if (cached.some((c) => c.client === client && c.Stream)) {
      connected = true; // reverted by connect() below if auth fails
      setClientList(cached);
      await connection.selectClient(client);
      void connection.connect({ skipReselect: true });
      return;
    }
    await connection.connect({ target: client });
  },

  async switchServerTo(port: string) {
    if (!h) return;
    const conn = h.conn();
    if (port === conn.port) return;
    conn.port = port;
    conn.user = loadUserFor(port); // this server's remembered user ("" → ambient)
    conn.ticket = ""; // never carry a ticket across servers
    conn.charset = loadCharsetFor(port);
    conn.client = "";
    browse.reset();

    // Optimistic fast path for a KNOWN server: show its cached workspace list and
    // open the saved workspace immediately (its views paint from the store), then
    // validate auth + refresh in the background. Unknown/first-time servers take
    // the full blocking connect (SSL/trust/charset first-connect fixup).
    const cachedClients = loadClientsFor(port);
    const savedClient = loadClientFor(port);
    const hasTarget =
      !!savedClient && cachedClients.some((c) => c.client === savedClient && c.Stream);
    if (hasTarget) {
      connected = true; // optimistic — reverted by connect() below if auth fails
      setClientList(cachedClients);
      await connection.selectClient(savedClient); // opens the cached workspace instantly
      void connection.connect({ skipReselect: true }); // validate + refresh in background
    } else {
      await connection.connect();
    }
  },
  /** Create a new stream workspace bound to this machine, then switch to it. */
  async createWorkspace(name: string, root: string, stream: string) {
    if (!h) return;
    const conn = h.conn();
    try {
      await p4.newClient(conn, name.trim(), root.trim(), stream.trim());
    } catch (e) {
      h.setConnError(`Create workspace failed: ${String(e)}`);
      return;
    }
    h.setNotice(`Workspace ${name.trim()} created.`);
    const list = await p4.clients(conn).catch(() => [] as P4Record[]); // pick up the new client
    setClientList(list);
    saveClientsFor(conn.port, list);
    await connection.selectClient(name.trim());
  },
  /** Read one workspace's spec, for the manage dialog. */
  clientSpec(client: string) {
    return p4.clientSpec(h!.conn(), client);
  },
  /** Change a workspace's root, stream, host or description.
   *
   *  Editing the workspace currently in use changes what the app is looking at —
   *  a new root or stream means a different tree — so it is re-opened afterwards
   *  rather than left describing the old one. */
  async saveWorkspace(v: {
    client: string;
    root: string;
    stream: string;
    host: string;
    description: string;
  }) {
    if (!h) return;
    const conn = h.conn();
    await p4.clientSave(conn, v.client, v.root, v.stream, v.host, v.description);
    await connection.refreshClients();
    h.setNotice(`Workspace ${v.client} updated.`);
    if (conn.client === v.client) await connection.selectClient(v.client);
  },
  /** Rename a workspace. p4 moves its pending changes, shelves, opened files and
   *  have-list across; what it will NOT do is rename a client with opened streams
   *  or promoted shelves, and it refuses a name that already exists — its own
   *  words come back in that case.
   *
   *  Renaming the one in use leaves the app pointed at a name that no longer
   *  exists, so it re-selects under the new one. Every cache scope is keyed by
   *  client name, so this also starts that workspace's caches afresh rather than
   *  reading another workspace's leftovers. */
  async renameWorkspace(from: string, to: string) {
    if (!h) return;
    const conn = h.conn();
    await p4.clientRename(conn, from, to);
    await connection.refreshClients();
    h.setNotice(`Workspace ${from} renamed to ${to}.`);
    if (conn.client === from) await connection.selectClient(to);
  },
  /** Delete a workspace. p4 refuses while it holds opened files or pending
   *  changes and says so; that text is what the caller reports. Deleting the one
   *  in use leaves nothing selected, which is the honest state. */
  async deleteWorkspace(client: string) {
    if (!h) return;
    const conn = h.conn();
    await p4.clientDelete(conn, client);
    await connection.refreshClients();
    h.setNotice(`Workspace ${client} deleted.`);
    if (conn.client === client) await connection.selectClient("");
  },
  /** This machine's host name, for the manage dialog's "bound to this machine". */
  get clientHost() {
    return clientHost;
  },

  /** A P4V-style default workspace name: user_host_NNNN (fresh number each call). */
  suggestWorkspaceName(): string {
    const clean = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, "").trim();
    const user = clean(h?.conn().user ?? "") || "user";
    const host = clean(clientHost) || "host";
    const n = 1000 + Math.floor(Math.random() * 9000);
    return `${user}_${host}_${n}`;
  },
  /** Open the native folder-picker for the New-workspace Root field. */
  pickFolder(start: string) {
    return pickFolderCmd(start);
  },
  /** Existing streams on the current server, for the New-workspace stream picker. */
  async loadStreams(): Promise<{ stream: string; name: string }[]> {
    if (!h) return [];
    const rows = await p4.streams(h.conn()).catch(() => [] as P4Record[]);
    return rows
      .filter((r) => r.Stream)
      .map((r) => ({ stream: r.Stream, name: r.Name ?? r.Stream }));
  },
  /** Remember `port` and connect. Adding a server goes through the login flow so
   *  the user picks the account for it (the ambient P4USER may have no access to
   *  a newly-added server). */
  async addAndSwitch(port: string) {
    const v = normalizePort(port);
    if (!v) return;
    connection.rememberServer(v);
    await connection.relogin(v);
  },
  /** Log in to `port` (from Add server or Options → Re-login): point at that
   *  server, prompt for the user + password, establish SSL trust, log in (fixing
   *  a charset mismatch if needed), then connect with the fresh ticket. */
  async relogin(port: string) {
    if (!h) return;
    const conn = h.conn();
    connection.stopKeepAlive(); // avoid a background "lost connection" while the login prompt is open
    if (port && port !== conn.port) {
      conn.port = normalizePort(port);
      conn.user = loadUserFor(conn.port);
      conn.charset = loadCharsetFor(conn.port);
      conn.client = "";
      conn.ticket = ""; // never carry a ticket across servers
      browse.reset();
    }
    // Prefill the user from an existing ticket for this server if we have none.
    if (!conn.user) conn.user = await p4.ticketUser(conn).catch(() => "");
    // Resolve the server's charset BEFORE logging in (see connect) so the login
    // itself runs with the right one. Best effort — some servers reject info
    // for unknown users; the loginLoop's mismatch fallback still covers that.
    if (!conn.charset) {
      const inf = await p4.info(conn).catch(() => [] as P4Record[]);
      if (inf.length) {
        conn.charset = inf[0].unicode === "enabled" ? "utf8" : "none";
        saveCharsetFor(conn.port, conn.charset);
      }
    }
    if (!(await loginOnce(conn))) return; // cancelled — leave the state untouched
    announceLogin(conn);
    h.setNotice("Logged in.");
    saveUserFor(conn.port, conn.user); // remember the account that worked NOW —
    saveCharsetFor(conn.port, conn.charset); // even if the connect below hiccups
    await connection.connect({ skipAuth: true }); // fresh ticket → don't re-prompt
  },

  async switchStream(stream: string) {
    if (!h || !connected || h.getSyncing()) return;
    const conn = h.conn();
    const from = clients.find((c) => c.client === conn.client)?.Stream ?? "";
    // p4 refuses to switch while a NUMBERED changelist has open files. Those are
    // parked instead: shelved, then reverted, to come back by unshelving.
    const numbered = pending.rows
      .map((r) => String(r.change))
      .filter((c) => c !== "default" && (pending.openCount(c) ?? 0) > 0);
    let plan: ParkedChange[] = [];
    if (numbered.length) {
      h.setNotice("Checking the open changelists…", 0);
      try {
        plan = await p4.parkChangelists(conn, numbered, true);
      } catch (e) {
        h.setNotice("", 1);
        h.setConnError(String(e));
        return;
      }
      h.setNotice("", 1);
    }
    // The row ellipsizes whatever does not fit; the dialog sets the width.
    const descOf = (c: string) =>
      String(pending.rows.find((r) => String(r.change) === c)?.desc ?? "").split("\n")[0].trim();
    const choices = plan.map((p) => ({
      label: `@${p.change} ${descOf(p.change)}`,
      detail:
        `${p.files} file${p.files === 1 ? "" : "s"}` +
        (!p.shelves ? " · shelf up to date" : p.hadShelf ? " · shelf replaced (review updates)" : ""),
      checked: false,
    }));
    const offline = pending.offline.length;
    const short = stream.split("/").pop() ?? stream;
    const home = from.split("/").pop() || "this stream";
    // The default changelist: left alone, p4 shelves it and restores it on the
    // return; ticked, `p4 switch -r` reopens its files in the new stream.
    const defOpen = pending.openCount("default") ?? 0;
    if (defOpen) {
      choices.push({ label: "Default changelist", detail: `${defOpen} file${defOpen === 1 ? "" : "s"}`, checked: true });
    }
    const footer = offline ? `${offline} offline file${offline === 1 ? "" : "s"} may not update.` : "";
    let bringAlong: string[] = [];
    let carryDefault = false;
    if (choices.length) {
      const a = await h.askChoices(
        `Switch to ${stream}?\n\n` +
          (plan.length ? "Numbered changelists are shelved, then reverted. " : "") +
          `Tick what to bring into ${short}; the rest comes back when you return to ${home}.`,
        "Switch workspace stream",
        plan.length ? "Park & switch" : "Switch",
        choices,
        footer,
      );
      if (!a.ok) return;
      bringAlong = plan.filter((_, i) => a.picks[i]).map((p) => p.change);
      carryDefault = defOpen > 0 && a.picks[plan.length];
    } else if (!(await h.askConfirm(`Switch to ${stream}?${footer ? "\n\n" + footer : ""}`, "Switch workspace stream", "Switch"))) {
      return;
    }
    h.setSyncing(true);
    h.setConnError("");
    let parkedNow: string[] = [];
    let switched = false;
    let reopenRefused = "";
    try {
      if (plan.length) {
        h.setNotice(`Parking ${plan.length} changelist${plan.length === 1 ? "" : "s"}…`, 0);
        const done = await p4.parkChangelists(conn, plan.map((p) => p.change), false);
        parkedNow = done.map((p) => p.change);
        const kept = (await loadParked(conn)).filter((p) => !parkedNow.includes(p.change));
        saveParked(conn, [...kept, ...parkedNow.map((change) => ({ change, from }))]);
        h.setNotice("", 1);
      }
      h.setNotice(`Switching to ${short}…`, 0);
      // With the default changelist along: `-r`, and if p4 refuses it, a plain
      // switch (p4 then shelves it) whose shelf is copied over afterwards.
      const doSwitch = async (unrelated: boolean) => {
        if (carryDefault) {
          try {
            await p4.switch(conn, stream, unrelated, true);
            return;
          } catch (e) {
            if (/allow-unrelated/.test(String(e))) throw e;
            reopenRefused = String(e);
          }
        }
        await p4.switch(conn, stream, unrelated);
      };
      try {
        await doSwitch(false); // throws (surfaced below) if p4 refuses
      } catch (e) {
        // A stream from another hierarchy: p4 asks for --allow-unrelated, and
        // that is a choice worth asking about, not one to make silently.
        if (!/allow-unrelated/.test(String(e))) throw e;
        h.setSyncing(false);
        const from = clients.find((c) => c.client === conn.client)?.Stream ?? "the current stream";
        const yes = await h.askConfirm(
          `${stream} is not in the stream hierarchy of ${from}. p4 relates streams only through ` +
            `their Parent field, not through merges between them.\n\nSwitch the workspace across hierarchies anyway?`,
          "Unrelated stream",
          "Switch anyway",
        );
        if (!yes) return;
        h.setSyncing(true);
        h.setNotice(`Switching to ${short}…`, 0);
        await doSwitch(true);
      }
      switched = true;
      h.setNotice("", 1);
      // The switch only re-pointed the view (--no-sync); the sync is the app's
      // own, with its progress dialog and its report of what it could not write.
      await sync.run(`Sync to ${short}`);
      clients = await p4.clients(conn); // pick up the client's new Stream
      await connection.selectClient();
    } catch (e) {
      h.setNotice("", 1);
      h.setConnError(String(e));
    } finally {
      h.setSyncing(false);
    }
    // Still where it was, with changelists just parked: put them straight back.
    if (!switched && parkedNow.length) {
      await connection.unpark(parkedNow, `The switch did not happen. Unshelve the parked changelists back?`);
      return;
    }
    if (!switched) return;
    const parked = await loadParked(conn);
    const back = parked.filter((p) => p.from === stream).map((p) => p.change);
    if (back.length) {
      await connection.unpark(back, `These changelists were parked when the workspace left ${stream}:`);
    }
    // B, ticked per changelist in the switch dialog: bring those along.
    const along = parkedNow.filter((c) => bringAlong.includes(c));
    if (along.length) await connection.unpark(along, "", "", false);
    if (reopenRefused) await connection.carryStash(reopenRefused);
  },

  /** `p4 switch -r` was refused, so p4 shelved the default changelist for the
   *  return instead. Bring that shelf's files into this stream's default
   *  changelist, copied to the same paths (the stash itself stays for the return). */
  async carryStash(why: string) {
    if (!h) return;
    const conn = h.conn();
    const stash = (await p4.pending(conn, 20).catch(() => []))
      .filter((r) => /created by 'p4 switch'/.test(String(r.desc ?? "")))
      .map((r) => String(r.change))
      .sort((a, b) => Number(b) - Number(a))[0];
    if (!stash) {
      h.setConnError(`p4 refused to bring the default changelist (${why}), and its shelf was not found.`);
      return;
    }
    h.setSyncing(true);
    h.setNotice(`Bringing the default changelist from @${stash}…`, 0);
    try {
      const files = (await pending.shelvedFiles(stash)).map((f) => String(f.depotFile));
      const res = await p4.reviewCopyFiles(conn, stash, files, "edit");
      const bad = res.filter((r) => r.status === "failed" || r.status === "skipped");
      if (bad.length) h.setConnError(`${bad.length} file(s) of the default changelist not brought over — ${bad[0].message}`);
      else h.setNotice(`Default changelist brought over: ${res.length} file${res.length === 1 ? "" : "s"} opened.`);
    } catch (e) {
      h.setConnError(String(e));
    } finally {
      h.setSyncing(false);
      pending.load();
    }
  },

  /** Unshelve parked changelists into their own changelists, after asking
   *  (unless `ask` is false: the switch dialog already did). */
  async unpark(changes: string[], question: string, ok = "Unshelve", ask = true) {
    if (!h || !changes.length) return;
    const conn = h.conn();
    const list = changes.map((c) => `  @${c}`).join("\n");
    if (ask && !(await h.askConfirm(`${question}\n${list}`, "Parked changelists", ok))) return;
    h.setSyncing(true);
    const failed: string[] = [];
    let resolve = false;
    let copied = false;
    try {
      for (const change of changes) {
        h.setNotice(`Unshelving @${change}…`, 0);
        try {
          const r = await p4.unshelve(conn, change, []);
          resolve ||= r.needsResolve;
          if (r.skipped.length) failed.push(`@${change}: ${r.skipped.length} file(s) not unshelved — ${r.skipped[0].line}`);
        } catch (e) {
          // An unrelated stream: p4 has no mapping and finds nothing. Copy the
          // shelved files to the same paths here and open them in the changelist.
          if (!/no such file|not in client view|not under client/i.test(String(e))) {
            failed.push(`@${change}: ${String(e)}`);
            continue;
          }
          const files = (await pending.shelvedFiles(change)).map((f) => String(f.depotFile));
          const res = await p4.reviewCopyFiles(conn, change, files, "edit", change).catch((err) => {
            failed.push(`@${change}: ${String(err)}`);
            return null;
          });
          const bad = res?.filter((r) => r.status === "failed" || r.status === "skipped") ?? [];
          if (bad.length) failed.push(`@${change}: ${bad.length} file(s) not brought over — ${bad[0].message}`);
          copied ||= !!res;
        }
      }
    } finally {
      h.setSyncing(false);
      h.setNotice("", 1);
    }
    const done = changes.filter((c) => !failed.some((f) => f.startsWith(`@${c}:`)));
    saveParked(conn, (await loadParked(conn)).filter((p) => !done.includes(p.change)));
    pending.load();
    if (failed.length) h.setConnError(`Some parked changelists could not be unshelved:\n${failed.join("\n")}`);
    else
      h.setNotice(
        `Unshelved ${done.length} changelist${done.length === 1 ? "" : "s"}` +
          (copied ? " (copied from an unrelated stream, as shelved)" : "") +
          (resolve ? " — some files need a resolve." : "."),
      );
  },
};
