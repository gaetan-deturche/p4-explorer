//! Pending-changelists feature store: the pending list + all changelist and
//! file actions (submit, review, rename, revert, reopen, new CL) and the
//! file-content providers for PendingList. Shared bits come via `init()`.

import { openUrl } from "@tauri-apps/plugin-opener";
import {
  p4,
  appLog,
  idx,
  openReviewWindow,
  type P4Conn,
  type P4Record,
  type ScanPiece,
  type ReviewInfo,
  type Comment,
  type UnshelveMapping,
  type UndoResult,
  type UnshelveResult,
  type OpenResult,
} from "$lib/p4";
import { openDiff, openInApp } from "$lib/opendiff";
import { editor, isUnrealAsset } from "$lib/editor.svelte";
import { cacheGet, cacheGetSync, cacheSet, storeGet, hydrate, storeSet, storeSetMem } from "$lib/store.svelte";

type Hooks = {
  conn: () => P4Conn;
  connected: () => boolean;
  syncing: () => boolean; // shared busy guard
  setSyncing: (v: boolean) => void;
  /** The depot paths a changelist is showing right now (the rendered rows, which
   *  can be ahead of this store's caches on a fresh boot). */
  rowsOf: (change: string) => string[];
  setNotice: (m: string, ms?: number) => void;
  setError: (m: string) => void;
  askConfirm: (msg: string, title?: string, ok?: string) => Promise<boolean>;
  // A confirmation carrying one tick-box (unshelve's "leave the files offline").
  askOption: (
    msg: string,
    title: string,
    ok: string,
    optionLabel: string,
    optionChecked?: boolean,
  ) => Promise<{ ok: boolean; option: boolean }>;
  refresh: () => Promise<void>;
};

let h: Hooks | null = null;
let swarmBase = "";
let version = $state(0); // bumps on every (re)load so views refetch file lists
// change → Swarm review status, persisted per workspace (store scope `p4:reviews`)
// so the badges paint with the cached list instead of waiting for p4 and Swarm.
let reviewsMemo: { client: string; json: string | undefined; map: Record<string, ReviewInfo | null> } = {
  client: "",
  json: undefined,
  map: {},
};
function currentReviews(): Record<string, ReviewInfo | null> {
  void version; // reactive even when read before init()
  if (!h || !h.connected()) return {};
  const client = h.conn().client;
  if (!client) return {};
  const json = storeGet("p4:reviews", client);
  if (reviewsMemo.client === client && reviewsMemo.json === json) return reviewsMemo.map;
  let map: Record<string, ReviewInfo | null> = {};
  try {
    if (json) map = JSON.parse(json) as Record<string, ReviewInfo | null>;
  } catch {
    map = {};
  }
  reviewsMemo = { client, json, map };
  return map;
}
// Open-file count per changelist ("default" included). Undefined until the
// first `p4 opened` lands — an unknown count must not read as "empty", or an
// action gated on emptiness gets offered on a changelist full of work.
let openCounts = $state<Record<string, number> | null>(null);
// Every depot path open in a changelist, from the same `p4 opened`: such a file
// is not an offline change, whatever the last (slow) offline scan found.
let openedFiles = $state<Set<string>>(new Set());
// Pending changelists that hold shelved files. One cheap `changes -s shelved`
// per load answers it for every CL at once — describing each CL instead would
// cost one command per row.
let shelved = $state<Set<string>>(new Set());
// The last unshelve's result, handed from the action callback to the notice that
// reports it — `mutate` can only take a message, not the outcome it describes.
let lastUnshelve: UnshelveResult | null = null;
// Depot paths p4 is holding a resolve on. `p4 opened` says nothing about resolve
// state, so a conflicted file is indistinguishable from a plain edit without this.
let unresolved = $state<Set<string>>(new Set());
// Files open for edit whose content matches the depot: nothing to submit. Empty
// until the first answer, so a row is only ever marked on evidence.
let unchanged = $state<Set<string>>(new Set());
// depotFile -> the depot path that differs from it only in case. One file on
// Windows serves both, so whichever one you restore leaves the other looking
// modified: a revert appears to do nothing and the row returns. Nothing local
// can settle that, so the least the app can do is name it.
//
// Persisted per workspace (store scope `p4:casetwins`), like the offline list
// itself: the rows paint from cache instantly, and the answer to "why does this
// one keep coming back" has to arrive with them. It used to be computed only
// after a scan, so for the ~20s a scan takes — every restart, every workspace
// switch — the rows were there and the explanation was not.
let twinVer = $state(0);
// Parsed once per (workspace, version) rather than per row rendered.
let twinMemo: { client: string; ver: number; map: Record<string, string> } = {
  client: "",
  ver: -1,
  map: {},
};

function currentTwins(): Record<string, string> {
  const ver = twinVer; // read for reactivity, like currentOffline's offlineVer
  const client = h?.conn().client ?? "";
  if (twinMemo.client === client && twinMemo.ver === ver) return twinMemo.map;
  let map: Record<string, string> = {};
  const json = client ? storeGet("p4:casetwins", client) : undefined;
  if (json) {
    try {
      map = JSON.parse(json) as Record<string, string>;
    } catch {
      map = {};
    }
  }
  twinMemo = { client, ver, map };
  return map;
}
// Fingerprint of `p4 opened` from the last poll; null = no baseline yet.
let openedFingerprint: string | null = null;

// Shelved files an unshelve could not open, shown in the sync's error report:
// p4 skips a file it refuses (an add onto an untracked local copy) and still
// restores the rest, so without this the file is simply missing from the CL.
type UnshelveItem = { line: string; file: string | null; why?: string; kind?: string; done?: boolean };
let unshelveReport = $state<{ change: string; title: string; items: UnshelveItem[] } | null>(null);
let unshelveBusy = $state<string | null>(null); // file being retried ("*" = all)

function openUnshelveReport(change: string, skipped: { file: string; line: string }[]) {
  if (!skipped.length) return;
  unshelveReport = { change, title: `Unshelve @${change}`, items: skipped.map((s) => ({ ...s })) };
  void explainUnshelved();
}
/** The local state behind each refusal (untracked / writable / modified). */
async function explainUnshelved() {
  const r = unshelveReport;
  if (!h || !r) return;
  const files = r.items.map((i) => i.file).filter((f): f is string => !!f);
  const infos = await p4.syncBlockers(h.conn(), files).catch(() => null);
  if (!infos || unshelveReport !== r) return;
  const by = new Map(infos.map((i) => [i.file, i]));
  unshelveReport = {
    ...r,
    items: r.items.map((it) => {
      const info = it.file ? by.get(it.file) : undefined;
      return info ? { ...it, why: info.reason, kind: info.kind } : it;
    }),
  };
}
/** Unshelve some of the report's files again; `force` overwrites local copies. */
async function retryUnshelved(files: string[], force: boolean) {
  const r = unshelveReport;
  if (!h || !r || unshelveBusy || !files.length) return;
  const n = files.length;
  if (
    force &&
    !(await h.askConfirm(
      `${n === 1 ? files[0] : `${n} files`}\n\nOverwrite the local ${n === 1 ? "copy" : "copies"} with the shelved version and open ${n === 1 ? "it" : "them"} in @${r.change}? The local content is DISCARDED.`,
      "Force unshelve",
      "Overwrite",
    ))
  )
    return;
  unshelveBusy = n === 1 ? files[0] : "*";
  try {
    const res = await p4.unshelve(h.conn(), r.change, files, undefined, undefined, force);
    const still = new Map(res.skipped.map((s) => [s.file, s.line]));
    if (unshelveReport === r) {
      unshelveReport = {
        ...r,
        items: r.items.map((i) =>
          !i.file || !files.includes(i.file)
            ? i
            : still.has(i.file)
              ? { ...i, line: still.get(i.file)!, done: false }
              : { ...i, done: true },
        ),
      };
    }
    if (still.size) h.setNotice(`${still.size} file${still.size === 1 ? "" : "s"} still not unshelved — see the report.`, 6000);
  } catch (e) {
    h.setError(String(e));
  } finally {
    unshelveBusy = null;
    pending.load();
  }
}

function reviewInfo(r: P4Record): ReviewInfo {
  return {
    id: Number(r.id ?? 0),
    state: String(r.state ?? ""),
    stateLabel: String(r.stateLabel ?? ""),
  };
}

// Swarm comments of this workspace's pending changelists, from each one's own
// page and its review, with the newest id the user has seen per topic in Swarm.
// Persisted per workspace (store scope `p4:comments`) like the review badges.
type Watched = Record<string, { list: Comment[]; lastSeen: Record<string, number> }>;
let watchedMemo: { client: string; json: string | undefined; map: Watched } = { client: "", json: undefined, map: {} };
function currentWatched(): Watched {
  void version; // reactive even when read before init()
  if (!h || !h.connected()) return {};
  const client = h.conn().client;
  if (!client) return {};
  const json = storeGet("p4:comments", client);
  if (watchedMemo.client === client && watchedMemo.json === json) return watchedMemo.map;
  let map: Watched = {};
  try {
    if (json) map = JSON.parse(json) as Watched;
  } catch {
    map = {};
  }
  watchedMemo = { client, json, map };
  return map;
}
// Comments read in Auger (badge clicked), per "port|change": Swarm's own marker
// only moves when its web page is viewed.
const SEEN_KEY = "auger:commentsSeen";
let seen = $state<Record<string, number>>(readSeen());
// Comments already announced this session, so a toast is shown once.
const announced = new Set<number>();
let firstPoll = true;

function readSeen(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}
function seenKey(change: string): string {
  return `${h?.conn().port ?? ""}|${change}`;
}
function markSeen(change: string) {
  const top = Math.max(0, ...(currentWatched()[change]?.list ?? []).map((c) => c.id));
  seen = { ...seen, [seenKey(change)]: top };
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {
    /* not persisted: the badge comes back next session */
  }
}
function unreadOf(change: string): Comment[] {
  const w = currentWatched()[change];
  if (!w) return [];
  const mine = seen[seenKey(change)] ?? 0;
  const me = h?.conn().user ?? "";
  return w.list.filter(
    (c) => c.user !== me && !c.bookkeeping && c.id > Math.max(mine, w.lastSeen[c.topic] ?? 0),
  );
}

// One badge request of each kind at a time: Swarm can take 45 s to answer
// (measured), longer than the 20 s poll.
let commentsInFlight = false;
let reviewsInFlight = false;

async function loadComments() {
  if (!h || commentsInFlight) return;
  const conn = h.conn();
  const items = currentPendingRows()
    .map((r) => String(r.change))
    .filter((c) => c !== "default" && (shelved.has(c) || (currentReviews()[c]?.id ?? 0) > 0))
    .map((change) => ({ change, review: currentReviews()[change]?.id ?? 0 }));
  if (!items.length) return;
  commentsInFlight = true;
  const got = await p4.swarmWatchedComments(conn, items)
    .catch(() => null)
    .finally(() => (commentsInFlight = false));
  if (!got || h.conn().client !== conn.client) return;
  const next: Watched = {};
  for (const w of got) next[w.change] = { list: w.comments, lastSeen: w.lastSeen };
  const json = JSON.stringify(next);
  if (storeGet("p4:comments", conn.client) !== json) storeSet("p4:comments", conn.client, json);
  // What is unread at start-up was announced by the badge, not a toast each launch.
  const quiet = firstPoll;
  firstPoll = false;
  for (const change of Object.keys(next)) {
    const fresh = unreadOf(change).filter((c) => !announced.has(c.id));
    fresh.forEach((c) => announced.add(c.id));
    if (quiet || !fresh.length) continue;
    if (fresh.length === 1) {
      const c = fresh[0];
      const text = c.body.replace(/\s+/g, " ").slice(0, 80);
      h.setNotice(`💬 ${c.user} commented on @${change}${c.file ? ` (${c.file.split("/").pop()})` : ""}: “${text}”`, 12000);
    } else {
      const who = [...new Set(fresh.map((c) => c.user))].join(", ");
      h.setNotice(`💬 ${fresh.length} new comments on @${change} from ${who}`, 12000);
    }
  }
}

// The pending list is DERIVED from the store — the single source the UI reads
// (see the `rows`/`loading` getters). `load()` only writes the p4 result to the
// store; the getters re-read it, so components tracking them re-render.
function currentPendingRows(): P4Record[] {
  void version; // subscribe to reloads: forces a re-run after load() even if `h` was
  // still null on the first evaluation (before init()), so the getter reaches the
  // storeGet() read below and thereafter tracks the store key directly.
  if (!h || !h.connected()) return [];
  const conn = h.conn();
  if (!conn.client) return [];
  const def = { change: "default", desc: "", user: conn.user, time: "" } as P4Record;
  const json = storeGet("p4:pending", conn.client); // reactive read
  if (json === undefined) return [def];
  try {
    return [def, ...(JSON.parse(json) as P4Record[])];
  } catch {
    return [def];
  }
}

// Offline changes (files modified/added/deleted on disk but not open in any
// changelist). Scanned on its own low-rate timer — a workspace-wide p4 scan is
// slow, so it's decoupled from the fast pending refresh and eased off further
// when the app is in the background.
// Offline list is DERIVED from the store (scope `p4:offline`, key = client); the
// scan only writes it. `offlineVer` bumps to re-run the getter (bootstrap + after
// a scan). `offlineScanning` is transient status, not data — it stays $state.
/** Drop found files that have stopped being new, by depot OR workspace path.
 *
 *  Both, because the routes that end it disagree on which they hand over: a
 *  checkout from Offline passes depot paths, while the picker and an Explorer
 *  drop pass what the OS gave them. Compared case-insensitively with separators
 *  normalised — Windows hands back `H:\\Dev\\...` where p4 says `H:/Dev/...`. */
function forgetNewFiles(paths: string[]) {
  if (!newFiles.length || !paths.length) return;
  const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();
  const gone = new Set(paths.map(norm));
  const kept = newFiles.filter(
    (f) => !gone.has(norm(String(f.depotFile ?? ""))) && !gone.has(norm(String(f.clientFile ?? ""))),
  );
  if (kept.length !== newFiles.length) newFiles = kept;
}

// Files a scoped "find new files" turned up. Kept apart from the offline list
// because no scan produces them: the offline scan leaves out reconcile's `-a`
// (a ~14x slower walk), so these exist only for as long as the session, until
// they are checked out or the next look replaces them.
let newFiles = $state<P4Record[]>([]);
let offlineVer = $state(0);
let offlineScanning = $state(false);
let offlineScannedAt = $state<number | null>(null); // last completed scan (freshness stamp)
let offlineTimer: number | null = null;
let offlineDue = 0; // when the armed timer fires
let offlineStopped = true;
/** When the last interactive write finished — the scan keeps clear of it. */
let lastWriteAt = 0;
/** Bumped whenever the workspace is about to be written to, or has just stopped
 *  being. An offline scan snapshots it and throws its result away if it moved:
 *  the files it looked at are not the files that are there now.
 *
 *  "Don't start a scan while busy" was never enough on its own. A scan of this
 *  user's workspace takes ~160 SECONDS, so the one that matters is the one
 *  already running when the sync starts — it spends that time watching files
 *  being rewritten underneath it, and then caches what it saw as offline
 *  changes. Which is precisely the list of files the sync had just updated. */
let workspaceGen = 0;
let offlineFocused = true;
const OFFLINE_MS_FOCUS = 300_000; // 5 min (the scan itself is ~30s)
const OFFLINE_MS_BG = 1_800_000; // 30 min in the background
// The scan used to start the instant a workspace opened. It costs a write that
// lands during it about 10x: a small db write measured 0.57s against 0.05s idle.
// Sub-second, so this is a polish item, not the reason a revert can take seconds
// (that is the revert's own work — restoring .uasset files from the depot).
const OFFLINE_MS_FIRST = 20_000; // grace period after a workspace opens
const OFFLINE_QUIET_MS = 30_000; // quiet after a write: a burst of them stays cheap

/** The offline scan pass in progress, run piece by piece (see `plan_scan` in
 *  index.rs): a write waits for one piece at most, not a whole-workspace scan,
 *  and the pass resumes at `next` afterwards instead of starting over. */
let scanPass: { client: string; pieces: ScanPiece[]; next: number; files: number; secs: number } | null = null;
/** Files per piece, re-aimed after every pass at PIECE_SECS a piece. */
let scanTarget = 20_000;
const PIECE_SECS = 2;

/** Is `depotFile` one of the files `piece` scanned? */
function pieceCovers(piece: ScanPiece, depotFile: string): boolean {
  return piece.patterns.some((p) =>
    p.endsWith("/...")
      ? depotFile.startsWith(p.slice(0, -3))
      : p.endsWith("/*")
        ? depotFile.startsWith(p.slice(0, -1)) && !depotFile.slice(p.length - 1).includes("/")
        : depotFile === p,
  );
}

/** Fold one piece's findings into the workspace's offline list: what it found
 *  replaces what was listed under it; the rest stays until its piece comes up. */
function mergePiece(client: string, piece: ScanPiece | null, found: P4Record[]): P4Record[] {
  let old: P4Record[] = [];
  try {
    old = JSON.parse(storeGet("p4:offline", client) ?? "[]") as P4Record[];
  } catch {
    /* unreadable: start over */
  }
  const kept = piece ? old.filter((r) => !pieceCovers(piece, String(r.depotFile ?? ""))) : [];
  const next = kept.concat(found);
  next.sort((a, b) => String(a.depotFile ?? "").localeCompare(String(b.depotFile ?? "")));
  saveOfflineCache(client, next);
  offlineVer++;
  return next;
}

// Persist the last offline result per workspace (store scope `p4:offline`) so
// switching back shows it instantly; a fresh scan then refreshes it. Durable in
// SQLite, mirrored in localStorage for the instant read.
function currentOffline(): P4Record[] {
  void offlineVer;
  if (!h || !h.connected()) return [];
  const client = h.conn().client;
  if (!client) return [];
  const json = storeGet("p4:offline", client);
  if (json === undefined) return [];
  try {
    return JSON.parse(json) as P4Record[];
  } catch {
    return [];
  }
}
function saveOfflineCache(client: string, recs: P4Record[]): void {
  if (client) cacheSet("p4:offline", client, JSON.stringify(recs));
}

// Cached opened/shelved files per changelist (store scopes p4:clfiles:<client> /
// p4:clshelved:<client>, key = change). `undefined` means NEVER fetched (show a
// loading state); `[]` means fetched and genuinely empty (show nothing, no flash)
// — the distinction the UI needs so an empty CL doesn't flicker "loading".
function loadClFilesCache(client: string, change: string): P4Record[] | undefined {
  if (!client) return undefined;
  const json = cacheGetSync(`p4:clfiles:${client}`, change);
  if (json === null) return undefined;
  try {
    return JSON.parse(json) as P4Record[];
  } catch {
    return undefined;
  }
}
/** Like the sync variants below, but falling through to SQLite. localStorage is
 *  only a bounded mirror — after enough caching it evicts, and a fresh boot then
 *  found nothing synchronously and sat on "Loading files…" until p4 answered,
 *  even though the list was a millisecond away on disk. */
async function loadClCacheDeep(scope: string, change: string): Promise<P4Record[] | undefined> {
  const client = h?.conn().client;
  if (!client) return undefined;
  const json = await cacheGet(`${scope}:${client}`, change);
  if (json === null) return undefined;
  try {
    return JSON.parse(json) as P4Record[];
  } catch {
    return undefined;
  }
}

function saveClFilesCache(client: string, change: string, recs: P4Record[]): void {
  if (client) cacheSet(`p4:clfiles:${client}`, change, JSON.stringify(recs));
}
function saveShelvedCache(client: string, change: string, recs: P4Record[]): void {
  if (client) cacheSet(`p4:clshelved:${client}`, change, JSON.stringify(recs));
}

// Self-scheduling loop: the next scan is armed only after the current one
// finishes, so a long (~30s) scan never overlaps or piles up behind a timer.
async function runOfflineLoop() {
  offlineTimer = null; // fired: while it runs, nothing is armed
  if (offlineStopped) return;
  const ran = await pending.scanOffline();
  if (offlineStopped) return;

  // If the scan was skipped (another scan held the lock, a write just happened,
  // or one is in flight), retry soon instead of waiting the full interval.
  armOfflineScan(ran ? (offlineFocused ? OFFLINE_MS_FOCUS : OFFLINE_MS_BG) : 5_000);
}
/** The only way the loop is armed, so there is never more than one: a second
 *  timer started a second loop that ran passes back to back. */
function armOfflineScan(delay: number) {
  if (offlineTimer !== null) clearTimeout(offlineTimer);
  offlineDue = Date.now() + delay;
  offlineTimer = window.setTimeout(runOfflineLoop, delay);
}

/** Apply a change to the cached lists straight away and return its undo.
 *
 *  p4 can take seconds on a large file, and waiting for the command and the reload
 *  before touching the UI makes the app look dead. These write only the reactive
 *  map, never the persisted layers: the view updates on the next frame, the reload
 *  that follows replaces the guess with the truth, and a failure rolls it back.
 */
/** Tally `p4 opened` records per changelist. Files with no `change` field sit
 *  in the default changelist. */
function countOpen(recs: P4Record[]): void {
  const next: Record<string, number> = {};
  const files = new Set<string>();
  for (const r of recs) {
    if (!r.depotFile) continue;
    const c = String(r.change ?? "default");
    next[c] = (next[c] ?? 0) + 1;
    files.add(String(r.depotFile));
  }
  openCounts = next;
  openedFiles = files;
}

/** A line for the confirmation when some files cannot be settled by a revert at
 *  all: their depot path has a twin differing only in case, so restoring one
 *  leaves the other looking modified. */
function twinWarning(files: string[]): string {
  const twins = currentTwins();
  const clashing = files.filter((f) => twins[f]);
  if (!clashing.length) return "";
  const one = clashing.length === 1;
  return (
    `\n\nNote: ${one ? "this file" : `${clashing.length} of these`} also exist${one ? "s" : ""} in the depot under a path ` +
    `differing only in case (e.g. ${twins[clashing[0]]}). Windows keeps one file for both, so reverting moves the ` +
    `difference to the twin instead of clearing it — it comes back. Only renaming one path in the depot fixes that.`
  );
}

// Files the UI is pretending are gone, the changelist each was hidden from, and
// whether the command it was covering has finished.
//
// This is what makes an optimistic removal survive: a `p4 opened` answer that
// was already in flight when the user acted cannot resurrect the row, and
// neither can the stale-while-revalidate paint of the refetch that follows.
//
// An entry clears when an authoritative fetch of its changelist comes back
// WITHOUT the file — the command really happened. While the command is still
// running, a fetch that still lists the file changes nothing: the guess is about
// a state p4 has not reached yet.
//
// `settled` closes the loop. Once a mutation has completed, p4's answer wins: a
// settled entry is dropped whatever the fetch says, so a guess that turned out
// wrong — or a file reverted and then checked out again inside the same window —
// cannot leave a row invisible for the rest of the session.
//
// It lives HERE, not in the list component, because the component is destroyed
// whenever the user leaves the tab. It used to die with it: the rows came back
// mid-command, looking like the command had failed.
interface Hide {
  change: string;
  settled: boolean;
}
let hidden = $state<Map<string, Hide>>(new Map());

/** Which changelist the caches say holds `file` ("*" when none does — nothing on
 *  screen is showing it, so hiding it is free and any fetch may clear it). */
function changeHolding(file: string): string {
  const client = h?.conn().client ?? "";
  if (!client) return "*";
  for (const row of currentPendingRows()) {
    const change = String(row.change);
    if (loadClFilesCache(client, change)?.some((f) => String(f.depotFile) === file)) return change;
  }
  return "*";
}

function forgetFiles(files: string[]): () => void {
  const client = h?.conn().client;
  if (!client || !files.length) return () => {};
  const gone = new Set(files);
  const undo: (() => void)[] = [];
  // Hide the rows first. Trimming the caches below only shows up when the list
  // refetches, which happens AFTER the p4 command — so on its own it is not an
  // optimistic update at all: it just stops the row flashing back afterwards.
  // With a fast command that was invisible; behind the offline scan's server
  // locks the whole thing sat still for ten seconds.
  const before = hidden;
  const next = new Map(hidden);
  for (const f of files) next.set(f, { change: changeHolding(f), settled: false });
  hidden = next;
  undo.push(() => (hidden = before));

  for (const row of currentPendingRows()) {
    const change = String(row.change);
    const cached = loadClFilesCache(client, change);
    if (!cached) continue;
    const kept = cached.filter((f) => !gone.has(String(f.depotFile)));
    if (kept.length === cached.length) continue;
    const scope = `p4:clfiles:${client}`;
    storeSetMem(scope, change, JSON.stringify(kept));
    undo.push(() => storeSetMem(scope, change, JSON.stringify(cached)));
  }

  const offline = currentOffline();
  const keptOffline = offline.filter((o) => !gone.has(String(o.depotFile)));
  if (keptOffline.length !== offline.length) {
    storeSetMem("p4:offline", client, JSON.stringify(keptOffline));
    offlineVer++;
    undo.push(() => {
      storeSetMem("p4:offline", client, JSON.stringify(offline));
      offlineVer++;
    });
  }
  return () => {
    for (const f of undo) f();
  };
}

/** As `forgetFiles`, and also list it under Offline - what `revert -k` produces. */
function makeOfflineNow(file: string, record: P4Record): () => void {
  const client = h?.conn().client;
  const undoForget = forgetFiles([file]);
  if (!client) return undoForget;
  const offline = currentOffline();
  storeSetMem(
    "p4:offline",
    client,
    JSON.stringify([...offline.filter((o) => String(o.depotFile) !== file), record]),
  );
  offlineVer++;
  return () => {
    undoForget();
    storeSetMem("p4:offline", client, JSON.stringify(offline));
    offlineVer++;
  };
}

/** The files in `change`: what the list is showing, falling back to the cache.
 *  On a fresh boot the rows are on screen before the caches are warm, and an
 *  empty answer here used to mean the action removed nothing until p4 replied.
 *
 *  It matters beyond the optimistic update: a changelist-wide revert NAMES these
 *  files, and the alternative — handing p4 `//...` and letting `-c` filter it —
 *  expands the whole depot through the client view. Measured at 119 SECONDS on
 *  this user's workspace, during which the app looks like it did nothing. */
/** Which of these depot paths are open for add, from the cached changelist lists. */
function openedForAdd(files: string[]): string[] {
  const client = h?.conn().client ?? "";
  const want = new Set(files);
  const out: string[] = [];
  for (const r of currentPendingRows()) {
    for (const f of loadClFilesCache(client, String(r.change)) ?? []) {
      if (want.has(String(f.depotFile)) && f.action === "add") out.push(String(f.depotFile));
    }
  }
  return out;
}

/** Confirm a revert and run it. When files open for add are among them, the
 *  dialog offers to delete them from disk too (`revert -w`): otherwise they stay
 *  behind as untracked writable files, which a later unshelve refuses to
 *  overwrite. Unticked by default — a new file exists nowhere else. */
async function confirmRevert(
  files: string[],
  msg: string,
  title: string,
  ok: string,
  note: string,
  run: (wipe: boolean) => Promise<unknown>,
  opts?: { optimistic?: () => () => void },
) {
  if (!h || !h.connected()) return;
  const adds = openedForAdd(files);
  if (!adds.length) return pending.action(() => run(false), msg, title, ok, note, opts);
  const n = adds.length;
  const answer = await h.askOption(
    `${msg}\n\n${n === 1 ? "One file is" : `${n} files are`} open for add: a revert leaves ${n === 1 ? "it on disk as an untracked file" : "them on disk as untracked files"}.`,
    title,
    ok,
    `Also delete the added file${n === 1 ? "" : "s"} from disk`,
    false,
  );
  if (!answer.ok) return;
  await pending.mutate(() => run(answer.option), note, { label: title, ...opts });
}

function changelistFiles(change: string): string[] {
  const client = h?.conn().client ?? "";
  const shown = h?.rowsOf(change) ?? [];
  if (shown.length) return shown;
  return (loadClFilesCache(client, change) ?? []).map((f) => String(f.depotFile));
}

// Commands run ONE AT A TIME, and a second ask waits its turn rather than being
// thrown away. It used to be refused with "Busy — finishing the previous
// command. Try again in a moment.", which is wrong twice over: it makes the user
// the scheduler, and it reads as progress on the thing they just clicked rather
// than as a refusal of it. What they asked for is now simply done, in order.
//
// The optimistic guess is still applied the moment they ask, so a queued command
// looks as immediate as a running one — which is the whole point of the guess.
let chain: Promise<unknown> = Promise.resolve();
let running = ""; // the command on the wire, named for the notice
let depth = 0; // asked for and not yet finished, running included

/** Run `job` after the commands already asked for. `label` names it while it
 *  waits. Never rejects: a failed command must not stop the queue. */
function enqueue<T>(label: string, job: () => Promise<T>): Promise<T | undefined> {
  if (depth > 0) {
    h?.setNotice(`Queued: ${label} — it runs when ${running || "the current command"} finishes.`, 5000);
  }
  depth++;
  h?.setSyncing(true);
  const mine = chain.then(async () => {
    running = label;
    try {
      return await job();
    } finally {
      running = "";
      if (--depth === 0) h?.setSyncing(false);
    }
  });
  // The chain itself must always resolve, or one failure would strand every
  // command behind it.
  chain = mine.then(
    () => {},
    () => {},
  );
  return mine.catch(() => undefined);
}

/** Is this file being optimistically hidden? */
function isHiddenFile(file: string): boolean {
  return hidden.has(file);
}

/** Which changelist a file is cached under, "" when it is in none. */
function currentChangeOf(file: string): string {
  const client = h?.conn().client;
  if (!client) return "";
  for (const row of currentPendingRows()) {
    const change = String(row.change);
    const cached = loadClFilesCache(client, change);
    if (cached?.some((f) => String(f.depotFile) === file)) return change;
  }
  return "";
}

/** Move a file between two changelists' cached lists. */
/** A changelist the UI is showing before p4 has named it.
 *
 *  p4 assigns the number, so a guessed row cannot have the real one. It gets a
 *  provisional key instead, and the reload at the end of the command replaces
 *  the whole pending list with the truth — real number included — so the
 *  placeholder never has to be renamed in place. The prefix cannot collide with
 *  a real changelist: those are all digits. */
const NEW_CL = "new:";
let newClSeq = 0;
export function isProvisionalChange(change: string): boolean {
  return change.startsWith(NEW_CL);
}

function moveFileNow(file: string, from: string, to: string): () => void {
  const client = h?.conn().client;
  if (!client) return () => {};
  const scope = `p4:clfiles:${client}`;
  const src = loadClFilesCache(client, from);
  const dst = loadClFilesCache(client, to);
  const rec = src?.find((f) => String(f.depotFile) === file);
  if (!src || !rec) return () => {};
  storeSetMem(scope, from, JSON.stringify(src.filter((f) => f !== rec)));
  if (dst) storeSetMem(scope, to, JSON.stringify([...dst, rec]));
  return () => {
    storeSetMem(scope, from, JSON.stringify(src));
    if (dst) storeSetMem(scope, to, JSON.stringify(dst));
  };
}


export const pending = {
  init(hooks: Hooks) {
    h = hooks;
  },
  get rows() {
    return currentPendingRows(); // reads the store — reactive to components
  },
  get loading() {
    void version; // same bootstrap as currentPendingRows (re-run after load())
    // Connected to a workspace whose pending list isn't in the store yet.
    if (!h || !h.connected()) return false;
    const client = h.conn().client;
    return !!client && storeGet("p4:pending", client) === undefined;
  },
  get version() {
    return version;
  },
  get reviews() {
    return currentReviews();
  },
  get unshelveReport() {
    return unshelveReport;
  },
  get unshelveBusy() {
    return unshelveBusy;
  },
  retryUnshelvedFile(file: string, force: boolean) {
    return retryUnshelved([file], force);
  },
  retryUnshelvedAll(force: boolean) {
    const files = (unshelveReport?.items ?? []).filter((i) => !i.done && i.file).map((i) => i.file!);
    return retryUnshelved(files, force);
  },
  ignoreUnshelved(file: string) {
    if (!unshelveReport) return;
    const rest = unshelveReport.items.filter((i) => i.file !== file);
    unshelveReport = rest.length ? { ...unshelveReport, items: rest } : null;
  },
  dismissUnshelveReport() {
    unshelveReport = null;
  },
  /** A changelist's review discussion: open threads, and comments by others the
   *  user has not seen yet. */
  commentsOf(change: string): { threads: number; unread: number } {
    const list = currentWatched()[change]?.list ?? [];
    const threads = list.filter((c) => !c.parent && !c.closed && !c.bookkeeping).length;
    return { threads, unread: unreadOf(change).length };
  },
  /** Open threads anchored on one file of a changelist's review. */
  fileThreads(change: string, depotFile: string): number {
    return (currentWatched()[change]?.list ?? []).filter(
      (c) => !c.parent && !c.closed && !c.bookkeeping && c.file === depotFile,
    ).length;
  },
  /** Open the review window (files and comments) and count its comments as
   *  read. A changelist with no review has only its Swarm page to show them. */
  async openComments(change: string) {
    if (!h) return;
    markSeen(change);
    const id = currentReviews()[change]?.id ?? 0;
    if (id > 0) await openReviewWindow(h.conn(), id).catch((e) => h!.setError(String(e)));
    else await pending.openReview(change);
  },
  get offline() {
    const rows = currentOffline();
    // Opened since the scan (checked out here, unshelved, opened in P4V): it is
    // in its changelist now, so it leaves Offline at the next `p4 opened`
    // instead of at the next scan, minutes later.
    return openedFiles.size ? rows.filter((r) => !openedFiles.has(String(r.depotFile))) : rows;
  },
  /** Is this depot path open in a changelist (as of the last `p4 opened`)? */
  isOpened(depotFile: string): boolean {
    return openedFiles.has(depotFile);
  },
  get newFiles() {
    return newFiles;
  },
  /** Look under `path` for files p4 does not know about, and list them with the
   *  offline changes — where "Check out" already opens each one as an add. */
  async findNewFiles(path: string) {
    if (!h || !h.connected() || !path) return;
    h.setNotice(`Looking for new files under ${path.split(/[\\/]/).pop() ?? path}…`, 4000);
    try {
      const recs = await p4.newFiles(h.conn(), path);
      // reconcile calls the action "add" because that is what it WOULD do;
      // nothing is open yet, so the row says `untracked` — the same word (and
      // badge) a sync blocker uses for a file p4 has never heard of.
      newFiles = recs
        .filter((r) => r.depotFile)
        .map((r) => ({ ...r, action: "untracked" }) as P4Record);
      h.setNotice(
        newFiles.length
          ? `${newFiles.length} new file${newFiles.length === 1 ? "" : "s"} — listed under Offline changes.`
          : "No new files there.",
        6000,
      );
    } catch (e) {
      h.setError(String(e));
    }
  },
  get offlineScanning() {
    return offlineScanning;
  },
  get offlineScannedAt() {
    return offlineScannedAt;
  },
  /** Has this workspace ever been scanned? `undefined` in the store means never
   *  (→ show "scanning"), while an empty list is a real cached result: zero
   *  offline files, which must NOT read as "still loading". */
  get offlineCached() {
    void offlineVer;
    if (!h || !h.connected()) return false;
    const client = h.conn().client;
    return !!client && storeGet("p4:offline", client) !== undefined;
  },

  /** Drop transient state (on disconnect / workspace switch). rows/loading are
   *  derived from the store, so they follow the client automatically. */
  clear() {
    offlineVer++; // re-run the offline getter (clears it on disconnect/switch)
    offlineScannedAt = null; // the stamp belongs to the previous workspace
    pending.stopOfflineScan();
  },

  /** Scan the whole workspace for offline changes (read-only p4 preview). The
   *  in-flight guard lives on `window`, so it serializes even across stray
   *  duplicate scan loops (e.g. dev-HMR module reloads) — a workspace-wide p4
   *  scan must never run more than once at a time. */
  async scanOffline(): Promise<boolean> {
    if (!h || !h.connected() || !h.conn().client) {
      offlineVer++;
      return true;
    }
    const w = window as unknown as { __p4guiOfflineBusy?: boolean };
    if (w.__p4guiOfflineBusy) return false; // a scan is already running — skipped
    w.__p4guiOfflineBusy = true;
    offlineScanning = true;
    const conn = h.conn();
    const client = conn.client; // snapshot: the workspace THIS scan is for
    try {
      if (!scanPass || scanPass.client !== client) {
        // No index (or none yet): one whole-workspace piece, as before.
        const pieces = await idx.scanPlan(client, scanTarget).catch(() => [] as ScanPiece[]);
        scanPass = { client, pieces, next: 0, files: 0, secs: 0 };
      }
      const pass = scanPass;
      const whole = pass.pieces.length === 0;
      while (whole ? pass.next === 0 : pass.next < pass.pieces.length) {
        if (offlineStopped || h.conn().client !== client) return false;
        // Never scan while a sync is writing files: mid-write they look modified
        // and not-yet-written ones look deleted, so the scan would cache phantom
        // "offline changes". Nor in the seconds after an interactive write: a
        // revert of a handful of files is a burst, not one event. Either way the
        // pass pauses here and the loop resumes it shortly (see runOfflineLoop).
        if (h.syncing() || Date.now() - lastWriteAt < OFFLINE_QUIET_MS) return false;
        const piece = whole ? null : pass.pieces[pass.next];
        const gen = workspaceGen; // the state of the workspace this piece describes
        const t0 = performance.now();
        let recs: P4Record[];
        try {
          recs = await p4.status(conn, piece?.patterns);
        } catch (e) {
          // Killed by a write, or held off by one this window never saw (the
          // resolve window's): run this piece again shortly. Failed: give up
          // the pass and keep the list, normal interval.
          if (/deferred|cancelled/.test(String(e))) return false;
          scanPass = null;
          return true;
        }
        // Something wrote the workspace while this piece ran — a sync, a revert,
        // an unshelve. What came back describes it mid-write: run it again.
        if (gen !== workspaceGen) return false;
        pass.secs += (performance.now() - t0) / 1000;
        pass.files += piece?.files ?? 0;
        // Keep only real change entries (an action + a file).
        mergePiece(client, piece, recs.filter((r) => (r.action ?? r.status) && (r.clientFile || r.depotFile)));
        pass.next++;
      }
      scanPass = null;
      if (pass.files > 0 && pass.secs > 0) {
        scanTarget = Math.round(Math.min(200_000, Math.max(2_000, (pass.files / pass.secs) * PIECE_SECS)));
      }
      appLog(
        `offline scan ${client}: ${whole ? "whole workspace" : `${pass.pieces.length} pieces`} in ${pass.secs.toFixed(1)} s; next pieces <= ${scanTarget} files`,
      );
      if (h && h.conn().client === client) offlineScannedAt = Date.now(); // freshness stamp
      let listed: P4Record[] = [];
      try {
        listed = JSON.parse(storeGet("p4:offline", client) ?? "[]") as P4Record[];
      } catch {
        /* nothing to look twins up for */
      }
      void pending.loadCaseTwins(listed.map((r) => String(r.depotFile)).filter(Boolean));
      return true;
    } finally {
      offlineScanning = false;
      w.__p4guiOfflineBusy = false;
    }
  },
  /** Start the low-rate offline-change scan: show the cached result immediately,
   *  then run a fresh scan (and keep polling) to update it. Idempotent — if a
   *  loop is already running, just refresh the cached display. */
  startOfflineScan() {
    if (!h) return;
    hydrate("p4:offline", h.conn().client); // instant: last known set for this workspace
    hydrate("p4:casetwins", h.conn().client); // and why any of those rows cannot settle
    offlineVer++;
    twinVer++;
    if (!offlineStopped) return; // a loop is already active — don't spawn another
    offlineStopped = false;
    // Not immediately: the cached list is already on screen (hydrate above), and
    // the app's first seconds belong to whatever the user opened it to do.
    armOfflineScan(OFFLINE_MS_FIRST);
  },
  stopOfflineScan() {
    offlineStopped = true;
    if (offlineTimer !== null) clearTimeout(offlineTimer);
    offlineTimer = null;
  },
  /** Focus-aware pacing: slow the offline scan right down in the background, and
   *  pull the next scan in soon when focus returns. */
  setFocused(v: boolean) {
    if (v === offlineFocused) return;
    offlineFocused = v;
    // Only a waiting loop is pulled in (a running pass schedules its own next),
    // and no sooner than the focused interval after the last pass.
    if (!offlineStopped && v && offlineTimer !== null) {
      const age = offlineScannedAt === null ? Infinity : Date.now() - offlineScannedAt;
      const delay = Math.max(2000, OFFLINE_MS_FOCUS - age);
      if (Date.now() + delay < offlineDue) armOfflineScan(delay);
    }
  },

  /** Refresh the pending changelists: hydrate the store from persistence (so the
   *  cached list shows at once), then write the fresh p4 result to the store —
   *  the derived `rows` re-renders. One path: the UI only reads the store. */
  async load() {
    if (!h) return;
    // Every mutation reloads through here, so this is where a guess stops being
    // in-flight: from now on p4's answer wins over it.
    pending.settleHidden();
    const conn = h.conn();
    if (!h.connected() || !conn.client) {
      unresolved = new Set();
      unchanged = new Set();
      version++; // re-run the derived getters (clears the list on disconnect)
      return;
    }
    const client = conn.client;
    hydrate("p4:pending", client); // fill the store from localStorage/SQLite (reactive)
    hydrate("p4:casetwins", client);
    hydrate("p4:reviews", client);
    hydrate("p4:comments", client);
    twinVer++;
    version++; // paint the cached list now, before the server round-trip
    const r = await p4.pending(conn, 100).catch(() => [] as P4Record[]);
    if (h.conn().client !== client) return; // switched workspace during the fetch
    storeSet("p4:pending", client, JSON.stringify(r)); // ONE write → rows re-derive
    openedFingerprint = null; // next poll re-baselines instead of re-reloading
    version++; // fresh list in; also signals open CLs to refetch their file lists
    pending.loadReviews(); // fire-and-forget: populate Swarm review badges
    pending.loadUnresolved();
    pending.loadShelved();
    pending.loadOpenCounts();
    pending.loadUnchanged();
  },

  /** Cheap change-detection poll, run at keepalive rate: ONE `p4 opened` over
   *  the whole client, fingerprinted. Only an actual change (a checkout made in
   *  the editor or p4v, a revert elsewhere...) triggers the full pending reload
   *  — so external changes show within seconds without per-tick churn. */
  async checkExternalChanges() {
    if (!h || !h.connected() || h.syncing() || !h.conn().client) return;
    const conn = h.conn();
    const recs = await p4.opened(conn, "").catch(() => null);
    if (recs === null || h.conn().client !== conn.client) return; // error / switched
    countOpen(recs); // same records the fingerprint uses — no extra command
    const fp = recs
      .filter((r) => r.depotFile)
      .map((r) => `${r.depotFile}|${r.action}|${r.change}`)
      .sort()
      .join("\n");
    // Review status, shelves and resolve state move WITHOUT `p4 opened`
    // changing — somebody approves a review, Swarm re-shelves, a colleague
    // submits over a file we hold. None of that touched the fingerprint, so the
    // badges sat stale until a manual refresh. They are refreshed every tick
    // now: one batched Swarm request, one server-filtered `changes -s shelved`
    // (0.09s for the whole client) and one server-filtered `fstat -Ru`.
    void pending.loadReviews();
    void pending.loadShelved();
    void pending.loadUnresolved();
    void pending.loadUnchanged();

    if (fp === openedFingerprint) return;
    const first = openedFingerprint === null;
    openedFingerprint = fp;
    if (!first) pending.load(); // baseline tick just records; changes reload
  },

  /** One client-wide `p4 opened` → how many files each changelist holds. Also
   *  refreshed by the change-detection poll, which fetches the same records. */
  async loadOpenCounts() {
    if (!h || !h.connected() || !h.conn().client) return;
    const conn = h.conn();
    const recs = await p4.opened(conn, "").catch(() => null);
    if (recs === null || h.conn().client !== conn.client) return;
    countOpen(recs);
  },
  /** Files this changelist holds open; undefined while still unknown. */
  openCount(change: string): number | undefined {
    return openCounts ? (openCounts[change] ?? 0) : undefined;
  },
  /** Can `p4 change -d` succeed on this changelist? Only when p4 has nothing
   *  left to refuse over: no open files, no shelf, and not the default CL
   *  (which cannot be deleted at all). Undefined counts mean "not yet known",
   *  and answer false — better a missing entry than one that lies. */
  canDelete(change: string): boolean {
    return change !== "default" && pending.openCount(change) === 0 && !shelved.has(change);
  },

  /** Which opened files still need resolving (server-side filtered, so cheap). */
  async loadUnresolved() {
    if (!h || !h.connected() || !h.conn().client) return;
    const conn = h.conn();
    try {
      const files = await p4.resolveNeeded(conn, "");
      if (h.conn().client !== conn.client) return; // workspace switched mid-fetch
      unresolved = new Set(files);
    } catch {
      unresolved = new Set(); // no badge rather than a stale one
    }
  },
  /** Which pending changelists have a shelf. */
  async loadShelved() {
    if (!h || !h.connected() || !h.conn().client) return;
    const conn = h.conn();
    try {
      const recs = await p4.shelvedChanges(conn);
      if (h.conn().client !== conn.client) return; // switched workspace mid-fetch
      shelved = new Set(recs.map((r) => String(r.change)));
    } catch {
      shelved = new Set(); // no entry rather than a stale one
    }
  },
  /** True when this changelist holds shelved files. */
  hasShelf(change: string): boolean {
    return shelved.has(change);
  },

  /** Revert every file in a changelist. The count in the prompt comes from the
   *  cached file list, so the user is told how much they are discarding rather
   *  than agreeing to "the files, whatever they are". */
  revertChangelist(change: string) {
    const files = changelistFiles(change);
    const what = change === "default" ? "the default changelist" : `@${change}`;
    const count = files.length
      ? `${files.length} file${files.length === 1 ? "" : "s"} in ${what}`
      : `every file in ${what}`;
    void confirmRevert(
      files,
      `Revert ${count}?\n\nTheir local changes are discarded and cannot be recovered. The changelist itself stays (delete it separately).`,
      "Revert changelist",
      "Revert all",
      "Changelist reverted.",
      (wipe) => p4.revertChange(h!.conn(), change, files, wipe),
      { optimistic: () => forgetFiles(files) },
    );
  },

  /** Delete an empty pending changelist. p4 refuses while it still holds opened
   *  or shelved files and says so — deleting those for the user would throw away
   *  work they never asked to lose. */
  deleteChangelist(change: string) {
    pending.action(
      () => p4.deleteChange(h!.conn(), change),
      `Delete changelist @${change}?\n\nIt holds no files; only its description goes away.`,
      "Delete changelist",
      "Delete",
      `Changelist @${change} deleted.`,
      { refresh: false }, // no synced content changes
    );
  },

  /** True when p4 is holding a resolve on this depot file. */
  needsResolve(depotFile: string): boolean {
    return unresolved.has(depotFile);
  },

  /** Ask which of these depot paths have a case-twin. Only run over what the
   *  scan reported, so the cost is a short walk for a handful of files. */
  async loadCaseTwins(files: string[]) {
    if (!h) return;
    const conn = h.conn();
    if (!conn.client) return;
    const save = (map: Record<string, string>) => {
      cacheSet("p4:casetwins", conn.client, JSON.stringify(map));
      twinVer++;
    };
    if (!files.length) {
      save({}); // nothing offline: nothing to explain
      return;
    }
    try {
      const twins = await p4.caseTwins(conn, files);
      if (h.conn().client !== conn.client) return; // workspace switched mid-walk
      save(Object.fromEntries(twins.map((t) => [t.file, t.twin])));
    } catch {
      /* keep the previous answer rather than dropping a true one */
    }
  },
  /** The depot path that differs from this one only in case ("" if none). */
  caseTwin(depotFile: string): string {
    return currentTwins()[depotFile] ?? "";
  },

  /** Which opened files are byte-identical to the depot — one `p4 diff -sr` for
   *  the whole workspace (measured: 0.21s over 21 files, binaries included). */
  async loadUnchanged() {
    if (!h || !h.connected() || !h.conn().client) return;
    const conn = h.conn();
    try {
      const files = await p4.unchangedOpen(conn);
      if (h.conn().client !== conn.client) return; // workspace switched mid-fetch
      unchanged = new Set(files);
    } catch {
      unchanged = new Set(); // no marker rather than a stale one
    }
  },
  /** True when this file is open for edit but identical to the depot revision —
   *  a checkout with nothing in it. Only `edit`/`integrate` files can qualify:
   *  an `add` has no depot revision to match, a `delete` is meant to be missing,
   *  and p4 lists neither, so nothing else is ever marked. */
  isUnchanged(depotFile: string): boolean {
    return unchanged.has(depotFile);
  },
  /** How many of a changelist's files have nothing in them. */
  unchangedCount(files: { depotFile?: unknown }[]): number {
    return files.filter((f) => unchanged.has(String(f.depotFile))).length;
  },

  /** Fetch the Swarm review status for every numbered changelist (the review is
   *  linked by change, so we can't pre-filter on a description marker). Builds a
   *  fresh map so statuses for removed changelists are pruned. */
  async loadReviews() {
    if (!h || !h.connected() || !h.conn().client || reviewsInFlight) return;
    const conn = h.conn();
    const targets = currentPendingRows()
      .filter((r) => r.change !== "default")
      .map((r) => String(r.change));
    if (!targets.length) {
      if (storeGet("p4:reviews", conn.client) !== "{}") storeSet("p4:reviews", conn.client, "{}");
      return;
    }
    // ONE request for all of them: Swarm's change[] filter takes a list, and each
    // returned review names the changelists it covers. It used to be a request
    // per changelist, which is why polling this was not affordable — and so the
    // badges only moved on a manual refresh.
    reviewsInFlight = true;
    try {
      const rows = await p4.swarmReviewsFor(conn, targets).finally(() => (reviewsInFlight = false));
      if (h.conn().client !== conn.client) return; // switched workspace mid-flight
      const next: Record<string, ReviewInfo | null> = {};
      for (const r of rows) {
        next[String(r.change)] = reviewInfo(r);
      }
      const json = JSON.stringify(next);
      // Polled every tick: only an actual change is worth a disk write.
      if (storeGet("p4:reviews", conn.client) !== json) storeSet("p4:reviews", conn.client, json);
      void loadComments();
    } catch {
      /* unreachable Swarm → leave the badges as they were */
    }
  },

  /** Run a workspace-mutating action, then reload. `refresh` (default true) also
   *  reloads the depot tree + history; skip it for CL-only moves that change no
   *  synced content. Pending is always reloaded in `finally`, so an optimistic UI
   *  update reconciles with the truth on success AND rolls back on error. */
  async mutate(
    runFn: () => Promise<unknown>,
    // A function when the message can only be written once the action has run
    // (an undo names the changelist it just created).
    okNotice: string | (() => string),
    opts?: {
      refresh?: boolean;
      optimistic?: () => () => void;
      label?: string;
      /** The command ran but only partly worked: show the message as a warning. */
      partly?: () => boolean;
    },
  ) {
    if (!h || !h.connected()) return;
    lastWriteAt = Date.now(); // keep the offline scan off the server while we write
    // Guess the outcome NOW, even if the command has to wait its turn: the user
    // acted now, and the list should say so. The reload at the end reconciles
    // it, and `rollback` undoes the guess if p4 refuses.
    const rollback = opts?.optimistic?.();
    await enqueue(opts?.label ?? "the command", async () => {
      lastWriteAt = Date.now();
      try {
        // Killing the scan's client is enough: p4d drops a scan piece's reconcile
        // ~0.5 s later (measured via `p4 monitor show`). `p4 monitor terminate`
        // would be the direct route but is refused for our own process on this
        // server, despite the help offering it to "the owner of the process id".
        await p4.cancelOfflineScan().catch(() => {});
        await runFn();
        const said = typeof okNotice === "string" ? okNotice : okNotice();
        if (opts?.partly?.()) h!.setError(said);
        else h!.setNotice(said);
        if (opts?.refresh !== false) await h!.refresh();
      } catch (e) {
        rollback?.();
        h!.setError(String(e));
      } finally {
        lastWriteAt = Date.now(); // and for a while after
        pending.load();
      }
    });
  },
  /** As `mutate`, but confirm first. */
  async action(
    runFn: () => Promise<unknown>,
    msg: string,
    title: string,
    ok: string,
    // A function when only the completed action can describe itself (see mutate).
    note: string | (() => string),
    opts?: { refresh?: boolean; optimistic?: () => () => void },
  ) {
    if (!h || !h.connected()) return;
    // Confirm NOW even if a command is still running: the answer is wanted while
    // the user is here, and the work queues behind whatever is in flight. The
    // title doubles as the name the queue reports it by.
    if (!(await h.askConfirm(msg, title, ok))) return;
    await pending.mutate(runFn, note, { label: title, ...opts });
  },

  async submit(change: string) {
    if (!h || !h.connected()) return;
    const what = change === "default" ? "the default changelist" : `changelist @${change}`;
    // p4 refuses to submit a changelist with a shelf. Known here, so asked here,
    // rather than after a submit that could only fail.
    const shelved = change !== "default" && pending.hasShelf(change);
    const go = await h.askConfirm(
      shelved
        ? `Submit ${what}?
Its shelved files block a submit, so the shelf is deleted first.
This commits the files to the depot and cannot be undone.`
        : `Submit ${what}?
This commits the files to the depot and cannot be undone.`,
      "Submit changelist",
      shelved ? "Delete shelf & submit" : "Submit",
    );
    if (go) await pending.doSubmit(change, shelved);
  },
  /** Submit, reporting the result of the SUBMIT command itself — a later refresh
   *  failure must not look like a failed submit (#3). `dropShelf` deletes the
   *  shelf first; a shelf the list did not know of still gets offered (#1). */
  async doSubmit(change: string, dropShelf = false) {
    if (!h) return;
    const label = change === "default" ? "The default changelist" : `Changelist @${change}`;
    const name = change === "default" ? "the default changelist" : `@${change}`;
    await enqueue(`the submit of ${name}`, async () => {
      lastWriteAt = Date.now(); // keep the offline scan off the server while we write
      // Until p4 answers: a submit can wait on the server, and nothing else says so.
      h!.setNotice(`Submitting ${name}…`, 0);
      try {
        await p4.cancelOfflineScan().catch(() => {}); // p4d follows the client down (see mutate)
        if (dropShelf) await p4.shelveDelete(h!.conn(), change);
        try {
          await p4.submit(h!.conn(), change);
        } catch (e) {
          if (!/shelved/i.test(String(e))) throw e;
          // Blocked by a shelf the list did not show — offer to remove it.
          h!.setNotice("", 1);
          const yes = await h!.askConfirm(
            `${label} has shelved files that block the submit.
Remove the shelf and submit?`,
            "Shelved files",
            "Remove shelf & submit",
          );
          if (!yes) return;
          h!.setNotice(`Submitting ${name}…`, 0);
          await p4.shelveDelete(h!.conn(), change);
          await p4.submit(h!.conn(), change); // may still throw → outer catch
        }
        h!.setNotice("Changelist submitted.");
        // Refresh separately: the submit already succeeded, so a refresh error is
        // not a submit error (don't surface it as one).
        try {
          await h!.refresh();
        } catch {
          /* submit succeeded regardless */
        }
      } catch (e) {
        h!.setNotice("", 1);
        h!.setError(String(e));
      } finally {
        lastWriteAt = Date.now(); // and for a while after
        pending.load();
      }
    });
  },
  requestReview(change: string) {
    pending.action(
      () => p4.requestReview(h!.conn(), change),
      `Request a Swarm review for @${change}?\nThis adds #review to the description and shelves the files.`,
      "Request review",
      "Request",
      "Review requested.",
      { refresh: false }, // shelving changes no synced content
    );
  },
  updateReview(change: string) {
    pending.action(
      () => p4.shelveUpdate(h!.conn(), change, [], pending.hasShelf(change)),
      `Update the review for @${change} by re-shelving its files?`,
      "Update review",
      "Update",
      "Review updated.",
      { refresh: false }, // shelving changes no synced content
    );
  },
  /** Copy this changelist's open files to the server shelf. The files stay open
   *  and the workspace is untouched — shelving is a server-side copy, so this
   *  needs no confirmation. `-f` replaces an existing shelf. */
  shelveChangelist(change: string) {
    const replacing = shelved.has(change);
    pending.mutate(
      () => p4.shelveUpdate(h!.conn(), change, [], pending.hasShelf(change)),
      replacing ? `Shelf of @${change} replaced.` : `Files of @${change} shelved.`,
      { refresh: false }, // shelving changes no synced content
    );
  },

  /** Shelve just these files of a changelist. Additive: it adds them to
   *  whatever the shelf already holds rather than trimming the shelf to this
   *  set, which is p4's behaviour and the useful one — you can build a shelf up
   *  a file at a time. */
  shelveSome(change: string, files: string[]) {
    if (!files.length) return;
    const n = files.length;
    pending.mutate(
      () => p4.shelveUpdate(h!.conn(), change, files),
      `Shelved ${n} file${n === 1 ? "" : "s"} of @${change}.`,
      { refresh: false }, // a server-side copy; the workspace is untouched
    );
  },

  /** Take files back out of a changelist's shelf, leaving the rest shelved. */
  unshelveSome(change: string, files: string[]) {
    if (!files.length) return;
    const n = files.length;
    pending.action(
      () => p4.shelveDelete(h!.conn(), change, files),
      `Remove ${n === 1 ? "this file" : `these ${n} files`} from the shelf of @${change}?\n\nThe shelved copy goes; the file stays open with your edits.`,
      "Remove from shelf",
      "Remove",
      `Removed ${n} file${n === 1 ? "" : "s"} from the shelf.`,
      { refresh: false },
    );
  },

  /** Restore this changelist's shelf into the workspace.
   *
   *  Two ways, the same choice the patch dialog offers and defaulting the same
   *  way. OFFLINE writes the shelved content to disk and opens nothing, so no
   *  file is checked out and no `+l` asset is exclusive-locked — it is
   *  `review_copy_files`, which exists for exactly this and handles adds and
   *  deletes. CHECKED OUT is `p4 unshelve`, which opens every file it restores;
   *  that also brings the pending integration history a later submit records as a
   *  merge, which the offline copy cannot.
   *
   *  p4 can only merge a shelf onto files that are still open, leaving them to
   *  resolve, so the dialog says so when that applies. */
  async unshelveChangelist(change: string, only: string[] = []) {
    if (!h || !h.connected()) return;
    // Only the files being restored matter for the merge warning: unshelving one
    // file onto a changelist where a DIFFERENT file is open costs nothing.
    const cached = loadClFilesCache(h.conn().client, change) ?? [];
    const openPaths = new Set(cached.map((f) => String(f.depotFile)));
    const open = only.length
      ? only.filter((f) => openPaths.has(f)).length
      : (pending.openCount(change) ?? 0);
    const what = only.length
      ? only.length === 1
        ? (only[0].split("/").pop() ?? "this file")
        : `${only.length} files of @${change}`
      : `the files of @${change}`;
    const answer = await h.askOption(
      `Unshelve ${what} into your workspace?\n\n` +
        (open
          ? `${open === 1 ? "It is" : `${open} of them are`} still open. Checked out, p4 can only ` +
            `merge the shelf onto ${open === 1 ? "it" : "those"}, which leaves ` +
            `${open === 1 ? "it" : "them"} needing a resolve.\n\n`
          : "") +
        (only.length
          ? "The rest of the shelf is untouched, and the shelved copy of these stays too."
          : "The shelf stays on the server — delete it separately when you no longer need it."),
      only.length ? "Unshelve files" : "Unshelve changelist",
      "Unshelve",
      "Leave the files offline (write to disk only, no checkout)",
      // Unticked: unshelving your own changelist means getting back to work on it.
      false,
    );
    if (!answer.ok) return;

    if (!answer.option) {
      lastUnshelve = null;
      // A shelf made in another stream has depot paths this workspace does not
      // map, and p4 refuses it as "not in client view" — correctly. It CAN place
      // them through a generated branch view, so when that is what went wrong,
      // ask p4 whether such a view would work and offer it. The question is
      // asked inside the attempt (it is part of handling this command) and the
      // offer comes after, when the queue slot is free.
      let mapping: UnshelveMapping | null = null;
      let refused = false;
      await pending.mutate(
        async () => {
          try {
            lastUnshelve = await p4.unshelve(h!.conn(), change, only);
          } catch (e) {
            if (/not in client view|not under client|no such file/i.test(String(e))) {
              refused = true;
              mapping = await p4.unshelveMapping(h!.conn(), change).catch(() => null);
            }
            throw e;
          }
        },
        // A resolve left behind must not be silent, and only the finished command
        // knows whether there is one.
        () =>
          lastUnshelve
            ? `Restored ${lastUnshelve.restored} file${lastUnshelve.restored === 1 ? "" : "s"} from the shelf of @${change}` +
              (lastUnshelve.skipped.length
                ? `; ${lastUnshelve.skipped.length} could not be unshelved — see the report.`
                : lastUnshelve.needsResolve
                  ? " — some need a resolve before they can be submitted."
                  : ".")
            : `Unshelved @${change}.`,
        { partly: () => !!lastUnshelve?.skipped.length },
      );
      if (lastUnshelve) openUnshelveReport(change, (lastUnshelve as UnshelveResult).skipped);
      if (mapping) await pending.offerMapped(change, only, mapping);
      else if (refused) await pending.offerCarry(change, only);
      return;
    }

    const files = only.length
      ? only
      : (await pending.shelvedFiles(change)).map((f) => String(f.depotFile));
    if (!files.length) {
      h.setError(`@${change} has no shelved files.`);
      return;
    }
    let copied = 0;
    let failed: string[] = [];
    await pending.mutate(
      async () => {
        const res = await p4.reviewCopyFiles(h!.conn(), change, files, "offline");
        copied = res.filter((r) => r.status === "copied").length;
        failed = res.filter((r) => r.status === "failed" || r.status === "skipped").map((r) => r.message);
      },
      () =>
        `Wrote ${copied} file${copied === 1 ? "" : "s"} from the shelf of @${change} to disk` +
        (failed.length ? `, ${failed.length} skipped: ${failed[0]}` : " — nothing is checked out."),
    );
  },

  /** The shelf comes from an UNRELATED stream: p4 has no mapping, so unshelve
   *  finds nothing (Main into Weekly). Offer to copy the shelved files to the
   *  same paths here and open them in the changelist — the content as shelved. */
  async offerCarry(change: string, only: string[]) {
    if (!h) return;
    const ok = await h.askConfirm(
      `p4 cannot place the shelf of @${change} here: it comes from an unrelated stream.\n\n` +
        `Copy its files to the same paths in this stream and open them in @${change}? ` +
        `The shelved content replaces this stream's version of each file.`,
      "Unshelve from an unrelated stream",
      "Copy & open",
    );
    if (!ok) return;
    const files = only.length ? only : (await pending.shelvedFiles(change)).map((f) => String(f.depotFile));
    let opened = 0;
    let failed: string[] = [];
    await pending.mutate(
      async () => {
        const res = await p4.reviewCopyFiles(h!.conn(), change, files, "edit", change);
        opened = res.filter((r) => r.status === "opened" || r.status === "copied").length;
        failed = res.filter((r) => r.status === "failed" || r.status === "skipped").map((r) => r.message);
      },
      () =>
        `Opened ${opened} file${opened === 1 ? "" : "s"} of @${change} in this stream` +
        (failed.length ? `, ${failed.length} not: ${failed[0]}` : "."),
    );
  },

  /** The shelf is in another stream, and p4 has already said a generated branch
   *  view would place it. Offer exactly that, in p4's own terms, and say which
   *  way the files would travel — this writes into the workspace, so it is not
   *  something to do on the user's behalf because the first try failed. */
  async offerMapped(change: string, only: string[], mapping: UnshelveMapping) {
    if (!h) return;
    const n = mapping.files;
    const ok = await h.askConfirm(
      `The files shelved in @${change} are in ${mapping.from}; this workspace is ${mapping.into}, ` +
        `so a plain unshelve cannot place them — that is what p4 refused.\n\n` +
        `p4 can map them between the two streams. It reports that ${n} file${n === 1 ? "" : "s"} ` +
        `would be opened here.\n\nUnshelve them through that mapping?`,
      "Unshelve from another stream",
      "Unshelve with the mapping",
    );
    if (!ok) return;
    lastUnshelve = null;
    await pending.mutate(
      async () => {
        lastUnshelve = await p4.unshelve(h!.conn(), change, only, mapping.from, mapping.into);
      },
      () =>
        lastUnshelve
          ? `Restored ${lastUnshelve.restored} file${lastUnshelve.restored === 1 ? "" : "s"} from ${mapping.from}` +
            (lastUnshelve.needsResolve ? " — some need a resolve before they can be submitted." : ".")
          : `Unshelved @${change} from ${mapping.from}.`,
      { label: "Unshelve from another stream" },
    );
  },

  deleteShelf(change: string) {
    // Removing a shelf changes no synced content — skip the full tree/index
    // refresh (it was making this feel slow); just reload the pending list.
    pending.action(
      () => p4.shelveDelete(h!.conn(), change),
      `Delete the shelved files of @${change}?`,
      "Delete shelf",
      "Delete",
      "Shelf deleted.",
      { refresh: false },
    );
  },
  /** The Swarm address of a changelist's review, or "" when the server has no
   *  Swarm URL configured.
   *
   *  A review that exists is named directly (`/reviews/<id>`) — that is the
   *  address someone expects to be handed, and it stays right if the review is
   *  later updated from another changelist. A review only REQUESTED has no id
   *  yet (id 0), and a changelist may have no review at all; both fall back to
   *  `/changes/<change>`, which Swarm resolves to the review once there is one. */
  async reviewUrl(change: string): Promise<string> {
    if (!h) return "";
    if (!swarmBase) swarmBase = await p4.swarmUrl(h.conn()).catch(() => "");
    if (!swarmBase) return "";
    const base = swarmBase.replace(/\/$/, "");
    let id = currentReviews()[change]?.id ?? 0;
    if (id <= 0) {
      // The last poll may predate the review: ask now, or a copied link names the changelist.
      const rows = await p4.swarmReviewsFor(h.conn(), [change]).catch(() => []);
      const row = rows.find((r) => String(r.change) === change);
      id = Number(row?.id ?? 0);
      const client = h.conn().client;
      if (row && id > 0 && client)
        storeSet("p4:reviews", client, JSON.stringify({ ...currentReviews(), [change]: reviewInfo(row) }));
    }
    return id > 0 ? `${base}/reviews/${id}` : `${base}/changes/${change}`;
  },
  async openReview(change: string) {
    if (!h) return;
    try {
      const url = await pending.reviewUrl(change);
      if (!url) {
        h.setError("Swarm URL is not configured on the server.");
        return;
      }
      await openUrl(url);
    } catch (e) {
      h.setError(String(e));
    }
  },
  /** Check out, mark for add, or mark for delete. Reports what p4 actually did
   *  per file: a refusal on an exclusive file names whoever holds it, which is
   *  the whole reason to attempt the checkout in the first place. */
  async openFiles(
    verb: "edit" | "add" | "delete",
    files: string[],
    change = "",
    newDesc = "",
  ) {
    if (!h || !h.connected() || !files.length) return;
    const what =
      verb === "edit" ? "Checked out" : verb === "add" ? "Marked for add" : "Marked for delete";
    if (verb === "delete") {
      const list =
        files.slice(0, 8).join("\n") +
        (files.length > 8 ? `\n…and ${files.length - 8} more` : "");
      const go = await h.askConfirm(
        `${list}\n\nMark ${files.length === 1 ? "this file" : `these ${files.length} files`} ` +
          `for delete? The local cop${files.length === 1 ? "y" : "ies"} will be removed; ` +
          `nothing leaves the depot until you submit.`,
        "Mark for delete",
        "Mark for delete",
      );
      if (!go) return;
    }
    let done = 0;
    let failed: OpenResult[] = [];
    await pending.mutate(
      async () => {
        // A named changelist is created first, so the files never pass through
        // Default on their way to it.
        const into = newDesc ? await p4.newChangelist(h!.conn(), newDesc) : change;
        const res = await p4.openFiles(h!.conn(), verb, files, into);
        done = res.filter((r) => r.ok).length;
        failed = res.filter((r) => !r.ok);
      },
      () =>
        `${what} ${done} file${done === 1 ? "" : "s"}` +
        (failed.length ? ` · ${failed.length} refused: ${failed[0].message}` : "."),
    );
    // Whatever p4 accepted is no longer a file it has never heard of. Only the
    // ones it took: a refusal leaves the file exactly as new as it was.
    if (done) forgetNewFiles(files.filter((f) => !failed.some((r) => r.file === f)));
    // A refusal is the interesting outcome, so it gets the error line too — the
    // notice above is transient and a blocked checkout is worth reading twice.
    if (failed.length && !done) h.setError(`${failed[0].file}\n${failed[0].message}`);
  },

  /** Rename or move a file, keeping its history. */
  async moveFile(from: string, to: string) {
    if (!h || !h.connected()) return;
    const out: { res: OpenResult | null } = { res: null };
    await pending.mutate(
      async () => {
        out.res = await p4.moveFile(h!.conn(), from, to);
      },
      () =>
        out.res?.ok
          ? `Moved to ${to.split("/").pop()} — submit the change to make it stick.`
          : `Move refused: ${out.res?.message ?? "unknown reason"}`,
    );
    if (out.res && !out.res.ok) h.setError(`${from}\n${out.res.message}`);
  },

  /** Undo a SUBMITTED change, or just some of its files, into a new pending
   *  changelist. Nothing reaches the depot: the user reviews the result, trims
   *  it if they only wanted part of it, and submits.
   *
   *  Confirms against a real `p4 undo -n`, not against an intention — a file
   *  that is already open elsewhere or outside this workspace is listed as such
   *  before anything happens. Returns the result so the caller can take the user
   *  to it; null when it was refused or cancelled. */
  async undoSubmitted(change: string, files: string[] = []): Promise<UndoResult | null> {
    if (!h || !h.connected()) return null;
    let preview: P4Record[] = [];
    try {
      preview = await p4.undoPreview(h.conn(), change, files);
    } catch (e) {
      h.setError(String(e));
      return null;
    }
    const can = preview.filter((r) => r.ok);
    const blocked = preview.filter((r) => !r.ok);
    if (!can.length) {
      h.setError(
        blocked[0]?.message
          ? `Nothing of @${change} can be undone here: ${blocked[0].message}`
          : `Nothing of @${change} can be undone in this workspace.`,
      );
      return null;
    }
    const name = (f: string) => String(f).split("/").pop() ?? String(f);
    const show = can.slice(0, 12).map((r) => "  " + name(String(r.depotFile)));
    if (can.length > show.length) show.push(`  …and ${can.length - show.length} more`);
    const what = files.length === 1 ? name(files[0]) : `@${change}`;
    const msg =
      `Undo ${files.length === 1 ? `${what} from @${change}` : `all of @${change}`}?\n\n` +
      `${can.length} file${can.length === 1 ? "" : "s"} will be opened in a NEW changelist at the ` +
      `revision before this change:\n${show.join("\n")}\n\n` +
      (blocked.length
        ? `${blocked.length} cannot be undone here and will be skipped:\n` +
          blocked
            .slice(0, 5)
            .map((r) => `  ${name(String(r.depotFile))} — ${r.message}`)
            .join("\n") +
          "\n\n"
        : "") +
      "Nothing is submitted — review the result and submit it yourself. You can keep part of the " +
      "change by editing the files before submitting.";
    if (!(await h.askConfirm(msg, "Undo submitted change", "Undo"))) return null;

    let res: UndoResult | null = null;
    await pending.mutate(
      async () => {
        res = await p4.undoChange(h!.conn(), change, files);
      },
      () =>
        res
          ? `Undo of @${change} opened in @${res.change} — ${res.undone} file${res.undone === 1 ? "" : "s"}` +
            (res.failed ? `, ${res.failed} skipped` : "") +
            (res.needsResolve
              ? ". Some files need a resolve before submitting."
              : ". Nothing is submitted yet.")
          : `Undo of @${change} done.`,
    );
    return res;
  },

  revert(file: string) {
    void confirmRevert(
      [file],
      `${file}\n\nRevert this file? Your local changes will be discarded.`,
      "Revert file",
      "Revert",
      "File reverted.",
      (wipe) => p4.revert(h!.conn(), file, wipe),
      { optimistic: () => forgetFiles([file]) },
    );
  },
  /** `p4 revert -k`: un-open the file but leave the edited copy on disk — i.e.
   *  turn it into an offline change, which is where it then shows up. Named for
   *  that outcome ("Make offline") rather than the mechanism, since "remove from
   *  changelist" reads like the edits go away. */
  /** Un-open files but keep what is on disk: they leave the changelist and
   *  reappear under Offline. One p4 command whatever the count, like reopen —
   *  a selection of twenty is one revert, not twenty. */
  revertKeep(files: string[]) {
    if (!files.length) return;
    const n = files.length;
    const what = n === 1 ? files[0] : `${n} files`;
    pending.action(
      () => p4.revertKeep(h!.conn(), files),
      `${what}\n\nMake ${n === 1 ? "this an offline change" : "these offline changes"}? ${
        n === 1 ? "The file stops" : "The files stop"
      } being checked out (${n === 1 ? "it leaves" : "they leave"} the changelist, nothing is submitted) but your edited ${
        n === 1 ? "copy stays" : "copies stay"
      } on disk — ${n === 1 ? "it" : "they"} will show up under Offline.`,
      "Make offline",
      "Make offline",
      n === 1
        ? "File is now an offline change (your edits are still on disk)."
        : `${n} files are now offline changes (your edits are still on disk).`,
      {
        optimistic: () => {
          const client = h!.conn().client;
          const cached = currentPendingRows().flatMap(
            (row) => loadClFilesCache(client, String(row.change)) ?? [],
          );
          const undos = files.map((file) => {
            const rec = cached.find((f) => String(f.depotFile) === file);
            return makeOfflineNow(file, { ...(rec ?? {}), depotFile: file } as P4Record);
          });
          return () => undos.forEach((u) => u());
        },
      },
    );
  },

  /** The same for every file open in a changelist. The changelist itself stays,
   *  exactly as it does after reverting one — an empty changelist is deleted
   *  separately, so this never quietly takes the description with it. */
  revertKeepChangelist(change: string) {
    const client = h?.conn().client ?? "";
    const files = changelistFiles(change);
    const what = change === "default" ? "the default changelist" : `@${change}`;
    const count = files.length
      ? `${files.length} file${files.length === 1 ? "" : "s"} in ${what}`
      : `every file in ${what}`;
    pending.action(
      () => p4.revertKeepChange(h!.conn(), change, files),
      `Make ${count} offline?\n\nThey stop being checked out and leave the changelist, but your edited copies stay on disk — they will show up under Offline. Nothing is discarded and nothing is submitted. The changelist itself stays.`,
      "Make offline",
      "Make all offline",
      "Those files are now offline changes (your edits are still on disk).",
      {
        optimistic: () => {
          const cached = loadClFilesCache(client, change) ?? [];
          const undos = files.map((file) => {
            const rec = cached.find((f) => String(f.depotFile) === file);
            return makeOfflineNow(file, { ...(rec ?? {}), depotFile: file } as P4Record);
          });
          return () => undos.forEach((u) => u());
        },
      },
    );
  },
  /** Files the UI is pretending are gone. Reactive: a list that filters on this
   *  re-renders when a guess is made, settled or reconciled away. */
  isHidden(file: string): boolean {
    return isHiddenFile(file);
  },
  get hiddenCount(): number {
    return hidden.size;
  },

  /** Every current guess now covers a FINISHED command: from here on the next
   *  authoritative answer decides, whatever it says. */
  settleHidden() {
    if (!hidden.size) return;
    let changed = false;
    const next = new Map(hidden);
    for (const [file, hide] of next) {
      if (!hide.settled) {
        next.set(file, { ...hide, settled: true });
        changed = true;
      }
    }
    if (changed) hidden = next;
  },

  /** A fresh, authoritative list for `change` has arrived: stop hiding the files
   *  it no longer contains (the command really happened) and the settled ones
   *  (their command has finished, so p4's answer is the truth now). */
  reconcileHidden(change: string, fresh: P4Record[]) {
    if (!hidden.size) return;
    const present = new Set(fresh.map((f) => String(f.depotFile)));
    const next = new Map(hidden);
    for (const [file, hide] of hidden) {
      if (hide.change !== change && hide.change !== "*") continue;
      if (!present.has(file) || hide.settled) next.delete(file);
    }
    if (next.size !== hidden.size) hidden = next;
  },

  /** Nothing is pretended about another workspace's files. */
  clearHidden() {
    if (hidden.size) hidden = new Map();
  },

  /** The workspace is about to be written to (a sync, a submit, a revert), or has
   *  just stopped being. Cancels the scan that is running — it is about to be
   *  describing the past, and it holds p4 busy meanwhile — and invalidates any
   *  answer still on its way. */
  noteBusy(busy: boolean) {
    workspaceGen++;
    lastWriteAt = Date.now();
    if (busy) void p4.cancelOfflineScan().catch(() => {});
  },

  /** Move files into `change`. One p4 command whatever the count, so a dragged
   *  selection of twenty is one move — and one optimistic update. */
  reopen(files: string[], change: string) {
    if (!files.length) return;
    const label = change === "default" ? "Default" : "@" + change;
    const n = files.length;
    // CL move only — no synced content changes, so skip the tree/history refresh.
    pending.mutate(
      () => p4.reopen(h!.conn(), files, change),
      n === 1 ? `Moved to ${label}.` : `Moved ${n} files to ${label}.`,
      {
        refresh: false,
        optimistic: () => {
          const undos = files.map((f) => moveFileNow(f, currentChangeOf(f), change));
          return () => undos.forEach((u) => u());
        },
      },
    );
  },
  moveToNew(files: string[], desc: string) {
    pending.mutate(
      async () => {
        const ch = await p4.newChangelist(h!.conn(), desc);
        await p4.reopen(h!.conn(), files, ch);
      },
      files.length === 1 ? "Moved to a new changelist." : `Moved ${files.length} files to a new changelist.`,
      {
        refresh: false,
        // The row cannot wait for p4 to name the changelist. The command runs
        // behind the queue — and behind an offline scan being cancelled, which
        // is where the seconds went — while the files have visibly left the
        // changelist they were in. Moving into an EXISTING changelist has
        // always guessed; this is the same guess with a provisional key.
        optimistic: () => {
          const client = h?.conn().client;
          const before = client ? storeGet("p4:pending", client) : undefined;
          // Nothing loaded yet: there is no list to add a row to, and writing
          // one would turn "still loading" into "loaded, with one row".
          if (!client || before === undefined) return () => {};
          const temp = `${NEW_CL}${++newClSeq}`;
          const rows = JSON.parse(before) as P4Record[];
          const row = {
            change: temp,
            desc,
            user: h!.conn().user,
            time: String(Math.floor(Date.now() / 1000)),
          } as unknown as P4Record;
          storeSetMem("p4:pending", client, JSON.stringify([row, ...rows]));
          // Seed its file cache before moving anything in: moveFileNow only
          // ADDS to a changelist it can already read, so without this the files
          // would leave the old row and appear nowhere.
          storeSetMem(`p4:clfiles:${client}`, temp, "[]");
          const undos = files.map((f) => moveFileNow(f, currentChangeOf(f), temp));
          return () => {
            storeSetMem("p4:pending", client, before);
            undos.forEach((u) => u());
          };
        },
      },
    );
  },
  rename(change: string, desc: string) {
    pending.mutate(() => p4.setDescription(h!.conn(), change, desc), "Changelist renamed.");
  },
  /** Put a changelist's SHELVED content back over working files that have gone
   *  missing, leaving the pending add/edit alone.
   *
   *  The alternative for a file open for add with nothing on disk is to revert
   *  it, which throws the change away; this keeps it, because the shelf still
   *  has what the file said. */
  async restoreFromShelf(change: string, files: string[]) {
    if (!h || !files.length) return;
    try {
      const rows = await p4.restoreShelved(h.conn(), change, files);
      const back = rows.filter((r) => r.ok).length;
      const failed = rows.filter((r) => !r.ok);
      if (failed.length) {
        h.setError(
          `Restored ${back} of ${rows.length}:\n` +
            failed.map((r) => `${r.depot.split("/").pop()} — ${r.message}`).join("\n"),
        );
      } else {
        h.setNotice(`Restored ${back} file${back === 1 ? "" : "s"} from the shelf.`, 6000);
      }
      pending.load();
    } catch (e) {
      h.setError(String(e));
    }
  },

  /** Export a .patch from a changelist (files=[]) or an explicit file set.
   *  `shelved` takes the content from the changelist's SHELF instead of from
   *  the workspace — which is also the only route that works for a shelf made
   *  in another workspace, since none of its files are on this disk. */
  async generatePatch(change: string, files: string[], shelved = false) {
    if (!h) return;
    const base =
      files.length === 1
        ? files[0].split("/").pop() || "file"
        : files.length > 1
          ? "selected"
          : shelved
            ? `shelf-${change}`
            : change && change !== "default"
              ? `change-${change}`
              : "workspace";
    try {
      const path = await p4.exportPatch(h.conn(), change, files, `${base}.patch`, shelved);
      if (path) h.setNotice(`Patch saved to ${path}`, 6000);
    } catch (e) {
      h.setError(String(e));
    }
  },

  // --- file-content providers for PendingList (no `this`; safe as callbacks) --
  /** The cached opened files of a changelist (sync) — for instant paint.
   *  `undefined` = never fetched (loading); `[]` = fetched, empty (no flash). */
  localFilesCached(change: string): Promise<P4Record[] | undefined> {
    return loadClCacheDeep("p4:clfiles", change);
  },
  async localFiles(change: string): Promise<P4Record[]> {
    // `p4 opened -c new:1` is an error, and the empty result would be cached
    // over the guessed contents — emptying the row the guess just filled.
    if (isProvisionalChange(change)) return loadClFilesCache(h!.conn().client, change) ?? [];
    const conn = h!.conn();
    const recs = await p4.opened(conn, change).catch(() => [] as P4Record[]);
    const files = recs.filter((r) => r.depotFile); // drop any non-file header record
    saveClFilesCache(conn.client, change, files); // cache the FILTERED list
    return files;
  },
  /** The cached shelved files of a changelist (sync) — for instant paint.
   *  `undefined` = never fetched (loading); `[]` = fetched, empty (no flash).
   *  The default changelist can never have a shelf, so it's known-empty. */
  async shelvedFilesCached(change: string): Promise<P4Record[] | undefined> {
    if (change === "default") return [];
    return loadClCacheDeep("p4:clshelved", change);
  },
  async shelvedFiles(change: string): Promise<P4Record[]> {
    if (change === "default") return [];
    if (isProvisionalChange(change)) return []; // it does not exist yet, so it has no shelf
    const conn = h!.conn();
    const recs = await p4.describeShelved(conn, change).catch(() => [] as P4Record[]);
    // `describe -S` returns a header record (the change itself, no depotFile)
    // even with no shelf — keep only the actual shelved files, or the cache
    // (and count) would show a phantom "Shelved (1)".
    const files = recs.filter((r) => r.depotFile);
    saveShelvedCache(conn.client, change, files);
    return files;
  },
  localDiff(file: string): Promise<string> {
    return p4.diffLocal(h!.conn(), file);
  },
  offlineDiff(file: string): Promise<string> {
    return p4.diffOffline(h!.conn(), file); // -f: diff an unopened (offline) file
  },
  /** Repair a have/disk desync (`p4 flush #head` — record only, disk untouched).
   *
   *  The row goes on the click: repairing the record removes the only reason it
   *  was listed, and waiting for the rescan left a fixed file sitting in Offline
   *  for the length of a workspace-wide scan. `mutate` puts it back if p4
   *  refuses, and the scan still follows to reconcile the guess. */
  async repairDesync(files: string[]) {
    if (!files.length) return;
    const n = files.length;
    await pending.mutate(
      () => p4.flush(h!.conn(), files),
      `Sync record repaired for ${n} file${n === 1 ? "" : "s"} (have = head, files untouched).`,
      { refresh: false, optimistic: () => forgetFiles(files) },
    );
    void pending.scanOffline();
  },
  /** Check out offline-modified files into `change` ("" = the default
   *  changelist, or a description to create a new one for them).
   *
   *  The rows are dropped from Offline immediately. They used to linger there
   *  until the next workspace-wide offline scan finished — a ~30s job — so a
   *  freshly checked-out file sat in a changelist AND in Offline at the same
   *  time. The reload that follows brings the truth either way; the scan is
   *  still kicked off, it just no longer decides when the UI stops lying. */
  async checkoutOffline(files: string[], target: { change?: string; newDesc?: string } = {}) {
    if (!files.length) return;
    const n = files.length;
    let where = "the default changelist";
    if (target.change && target.change !== "default") where = "@" + target.change;
    if (target.newDesc) where = "a new changelist";
    await pending.mutate(
      async () => {
        const change = target.newDesc
          ? await p4.newChangelist(h!.conn(), target.newDesc)
          : (target.change ?? "");
        await p4.reconcileFiles(h!.conn(), files, change);
      },
      `Checked out ${n} file${n === 1 ? "" : "s"} into ${where}.`,
      {
        refresh: false, // no synced content changes — just opened
        optimistic: () => forgetFiles(files), // leaves Offline now, not in 30s
      },
    );
    forgetNewFiles(files); // opened now: no scan reports these, so drop them here
    void pending.scanOffline(); // reconciles the guess with a real scan
  },
  /** Revert a selection that may mix OPENED and OFFLINE files: opened files are
   *  `p4 revert`ed, offline ones restored to depot state (`p4 clean`) — one
   *  confirmation for the lot. Destructive for the local edits. */
  async revertMixed(files: string[]) {
    if (!files.length) return;
    const n = files.length;
    const list = n <= 5 ? files.join("\n") : `${n} files`;
    await confirmRevert(
      files,
      `${list}\n\nRevert? Opened files are reverted, offline files restored to their depot state — your local changes are DISCARDED.` +
        twinWarning(files),
      "Revert files",
      "Revert",
      `Reverted ${n} file${n === 1 ? "" : "s"}.`,
      async (wipe) => {
        // One command that splits the selection by asking p4 which files are
        // open, then checks the result of each. The split used to come from the
        // cached offline list and nothing was verified, so a file the cache had
        // not seen was sent to `p4 revert` — a no-op with exit status 0 for a
        // file that is not open — and the row simply came back at the next scan.
        const results = await p4.revertLocal(h!.conn(), files, wipe);
        const failed = results.filter((r) => !r.ok);
        // p4 can complain about a file it nonetheless left clean; that is a notice,
        // not a failure, but it must not be silent either.
        const moaned = results.filter((r) => r.ok && r.message);
        if (moaned.length && !failed.length) {
          // 0: it waits to be dismissed. This lands minutes after the click on a
          // file p4 struggled with, so a fading banner would be gone before the
          // user looks back.
          h!.setNotice(
            `${moaned.length === 1 ? moaned[0].file.split("/").pop() : `${moaned.length} files`}: ${moaned[0].message}`,
            0,
          );
        }
        if (failed.length) {
          const lines = failed.map((r) => `${r.file.split("/").pop()} — ${r.message}`);
          // Thrown, so `mutate` rolls the optimistic removal back: these rows
          // belong on screen, since nothing happened to them.
          throw new Error(
            `${failed.length} of ${results.length} file${results.length === 1 ? "" : "s"} could not be reverted:\n` +
              lines.join("\n"),
          );
        }
      },
      { optimistic: () => forgetFiles(files) },
    );
    void pending.scanOffline();
  },
  shelvedDiff(file: string, rev: number, change: string): Promise<string> {
    return p4.diffShelved(h!.conn(), file, rev, change);
  },
  // Double-click diff: the opened file against #have, the shelved one against
  // its base revision (see $lib/opendiff for which tool each ends up in).
  async openLocalDiff(file: string) {
    const conn = h!.conn();
    // A file the review discusses: its threads placed by their code, since the
    // workspace may have moved on from the shelved lines Swarm numbered.
    const all = currentWatched();
    const change = Object.keys(all).find((c) => all[c].list.some((m) => m.file === file));
    const id = change ? (currentReviews()[change]?.id ?? 0) : 0;
    if (id > 0 && editor.diffTool === "inapp" && !isUnrealAsset(file)) {
      try {
        const target = { review: id, file, leftVersion: 0, leftOf: 0, rightVersion: 0, relocate: true };
        return await openInApp(conn, { kind: "local", file }, target);
      } catch (e) {
        h!.setError(String(e));
        return;
      }
    }
    return openDiff(conn, { kind: "local", file }, h!.setNotice, h!.setError);
  },
  async openShelvedDiff(file: string, rev: number, change: string) {
    const conn = h!.conn();
    const id = currentReviews()[change]?.id ?? 0;
    // Under review and shown in-app: the review's latest version against its
    // base, the same sides, so the window joins the review's comments.
    if (id > 0 && editor.diffTool === "inapp" && !isUnrealAsset(file)) {
      const latest = await p4
        .swarmReviewDetail(conn, id)
        .then((d) => d.versions[d.versions.length - 1])
        .catch(() => undefined);
      if (latest) {
        const ref = (base: boolean) => ({ change: latest.change, pending: latest.pending, label: `v${latest.n}`, base });
        return openDiff(
          conn,
          { kind: "versions", file, a: ref(true), b: ref(false), review: id, aVersion: 0, bVersion: latest.n },
          h!.setNotice,
        );
      }
    }
    return openDiff(conn, { kind: "shelved", file, rev, change }, h!.setNotice, h!.setError);
  },
  /** The workspace file against its shelved copy: what changed since the shelve. */
  openLocalShelfDiff(file: string, change: string) {
    return openDiff(h!.conn(), { kind: "localShelf", file, change }, h!.setNotice, h!.setError);
  },
  /** Is `file` in the shelf of `change`, from the cached shelf list? `undefined`
   *  when that list was never fetched. */
  isShelved(change: string, file: string): boolean | undefined {
    if (!h || change === "default") return false;
    const json = cacheGetSync(`p4:clshelved:${h.conn().client}`, change);
    if (json === null) return undefined;
    try {
      return (JSON.parse(json) as P4Record[]).some((r) => String(r.depotFile) === file);
    } catch {
      return undefined;
    }
  },
  /** Is `file` open in `change` here, from the cached file list? */
  isOpenIn(change: string, file: string): boolean {
    return !!h && !!loadClFilesCache(h.conn().client, change)?.some((r) => String(r.depotFile) === file);
  },
};
