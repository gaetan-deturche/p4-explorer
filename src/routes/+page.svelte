<script lang="ts">
  import { hydrateScope } from "$lib/store.svelte";
  import { untrack, onMount, onDestroy } from "svelte";
  import { getVersion } from "@tauri-apps/api/app";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import {
    isReleaseBuild,
    emptyConn,
    firstLine,
    setClipboard,
    openFileHistoryWindow,
    openBlameWindow,
    openRevGraphWindow,
    openReviewWindow,
    openWorkspaceWindow,
    noteWorkspaceWindow,
    workspaceSession,
    p4,
    type P4Conn,
    type P4Record,
    type ReviewRow,
    type UserRow,
    type FileHolders,
  } from "$lib/p4";
  import { localPathFor } from "$lib/cache";
  import { updates } from "$lib/updates.svelte";
  import { sync, type SyncTarget } from "$lib/sync.svelte";
  import { patches } from "$lib/patch.svelte";
  import { merges, afterMerge } from "$lib/merge.svelte";
  import { stashes } from "$lib/stash.svelte";
  import type { StashRow } from "$lib/p4";
  import StashList from "$lib/components/StashList.svelte";
  import { pending } from "$lib/pending.svelte";
  import { reviews, type Role } from "$lib/reviews.svelte";
  import { history } from "$lib/history.svelte";
  import { browse } from "$lib/browse.svelte";
  import { connection } from "$lib/connection.svelte";
  import { cmdlog } from "$lib/cmdlog.svelte";
  import { stallwatch } from "$lib/stallwatch";
  import { notifications } from "$lib/notifications.svelte";
  import { editor } from "$lib/editor.svelte";
  import { loadLastServer, saveView, loadViews, saveViews, type Views,
  loadStreamsDepotOnly,
  saveStreamsDepotOnly,
} from "$lib/nav";
  import MenuBar from "$lib/components/MenuBar.svelte";
  import Toolbar from "$lib/components/Toolbar.svelte";
  import { shortcuts, typingInto, type Scope } from "$lib/shortcuts.svelte";
  import StatusBar from "$lib/components/StatusBar.svelte";
  import OptionsDialog from "$lib/components/OptionsDialog.svelte";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import InputDialog from "$lib/components/InputDialog.svelte";
  import LoginDialog from "$lib/components/LoginDialog.svelte";
  import ApprovalDialog from "$lib/components/ApprovalDialog.svelte";
  import NewWorkspaceDialog from "$lib/components/NewWorkspaceDialog.svelte";
  import ManageWorkspacesDialog from "$lib/components/ManageWorkspacesDialog.svelte";
  import SyncProgressDialog from "$lib/components/SyncProgressDialog.svelte";
  import SyncErrorDialog from "$lib/components/SyncErrorDialog.svelte";
  import UpdateDialog from "$lib/components/UpdateDialog.svelte";
  import ApplyPatchDialog from "$lib/components/ApplyPatchDialog.svelte";
  import DepotTree from "$lib/components/DepotTree.svelte";
  import HistoryTable from "$lib/components/HistoryTable.svelte";
  import PendingList from "$lib/components/PendingList.svelte";
  import ReviewList from "$lib/components/ReviewList.svelte";
  import CommandLog from "$lib/components/CommandLog.svelte";
  import NotificationLog from "$lib/components/NotificationLog.svelte";
  import StreamsBrowser from "$lib/components/StreamsBrowser.svelte";
  import ChangeDetails from "$lib/components/ChangeDetails.svelte";
  import ContextMenu from "$lib/components/ContextMenu.svelte";
  import FileHoldersDialog from "$lib/components/FileHoldersDialog.svelte";

  // `conn` stays here (two-way bound by Toolbar/OptionsDialog); all connection
  // logic + derived state (connected/busy/clients/servers) lives in the store.
  let conn = $state<P4Conn>(emptyConn());

  // --- which window is this ----------------------------------------------------
  // A workspace window is the same app on the same route; all that distinguishes
  // it is its label and what its URL asks it to open. `new=1` is an empty one,
  // opened precisely so a DIFFERENT workspace can be picked in it — it must not
  // restore the remembered one.
  const bootArgs = new URLSearchParams(window.location.search);
  const bootClient = bootArgs.get("client") ?? "";
  const bootPort = bootArgs.get("port") ?? "";
  const bootBlank = bootArgs.get("new") === "1";
  const isMainWindow = getCurrentWindow().label === "main";
  let syncing = $state(false);
  /** One place: every store that reports "busy" goes through here, so the offline
   *  scan hears about a write whoever started it — a sync, a submit, a revert. */
  function setSyncing(v: boolean) {
    syncing = v;
    pending.noteBusy(v);
  }
  let reconciling = $state(false);
  let optionsOpen = $state(false);
  let ctxMenu = $state<{ x: number; y: number; change: string } | null>(null);
  let streamCtx = $state<{ x: number; y: number; stream: string } | null>(null);
  let pendingCtx = $state<{ x: number; y: number; cl: P4Record } | null>(null);
  let treeCtx = $state<{
    x: number;
    y: number;
    path: string;
    isDir: boolean;
    targets: SyncTarget[]; // the tree selection the actions apply to
    showInTree?: () => void; // set for a search result
  } | null>(null);

  // In-app confirm dialog (replaces window.confirm).
  let confirmState = $state<{
    title: string;
    message: string;
    okLabel: string;
    optionLabel: string;
    optionChecked: boolean;
    choices?: { label: string; detail?: string; checked: boolean }[];
    footer?: string;
    resolve: (v: { ok: boolean; option: boolean; picks?: boolean[] }) => void;
  } | null>(null);
  function askConfirm(message: string, title = "Confirm", okLabel = "OK"): Promise<boolean> {
    return new Promise((resolve) => {
      confirmState = {
        title,
        message,
        okLabel,
        optionLabel: "",
        optionChecked: false,
        resolve: (v) => resolve(v.ok),
      };
    });
  }
  /** As askConfirm, plus one tick-box whose state comes back with the answer —
   *  for a choice that belongs to the action itself (unshelve's "leave the files
   *  offline"), rather than a dialog of its own. */
  function askOption(
    message: string,
    title: string,
    okLabel: string,
    optionLabel: string,
    optionChecked = false,
  ): Promise<{ ok: boolean; option: boolean }> {
    return new Promise((resolve) => {
      confirmState = { title, message, okLabel, optionLabel, optionChecked, resolve };
    });
  }
  /** As askConfirm, with a tick-box per item; `picks` says which were ticked. */
  function askChoices(
    message: string,
    title: string,
    okLabel: string,
    choices: { label: string; detail?: string; checked: boolean }[],
    footer = "",
  ): Promise<{ ok: boolean; picks: boolean[] }> {
    return new Promise((resolve) => {
      confirmState = {
        title,
        message,
        okLabel,
        optionLabel: "",
        optionChecked: false,
        choices,
        footer,
        resolve: (v) => resolve({ ok: v.ok, picks: v.picks ?? choices.map(() => false) }),
      };
    });
  }
  function resolveConfirm(ok: boolean, option = false, picks?: boolean[]) {
    confirmState?.resolve({ ok, option, picks });
    confirmState = null;
  }

  // Login prompt (user + password), promise-based like askConfirm. `error`
  // carries the previous attempt's failure into the re-prompt.
  type Cred = { user: string; password: string };
  let loginState = $state<{
    user: string;
    port: string;
    error: string;
    resolve: (v: Cred | null) => void;
  } | null>(null);
  function promptLogin(port: string, user: string, error = ""): Promise<Cred | null> {
    return new Promise((resolve) => (loginState = { user, port, error, resolve }));
  }
  function resolveLogin(v: Cred | null) {
    loginState?.resolve(v);
    loginState = null;
  }

  // Transient status helpers (auto-clear).
  /** A notice fades on its own; `ms = 0` makes it wait to be dismissed, for the
   *  ones that arrive long after the click that caused them. */
  function setNotice(m: string, ms = 4000) {
    notice = m;
    notifications.add("notice", m);
    if (ms > 0) window.setTimeout(() => (notice = ""), ms);
  }
  /** Errors STAY until dismissed.
   *
   *  Clearing themselves after six seconds is fine for a message that arrives
   *  while you are looking, and useless for the ones that matter most: a revert
   *  that fails because another program holds the file reports four minutes after
   *  the click (p4 retries the replace ten times), long after you have looked
   *  away. The banner appeared and vanished, and the only evidence left was the
   *  Commands tab. An error worth showing is worth acknowledging.
   *
   *  `ms` is still honoured for a caller that explicitly wants a transient one. */
  function setError(m: string, ms?: number) {
    error = m;
    notifications.add("error", m);
    if (ms !== undefined) window.setTimeout(() => (error = ""), ms);
  }

  // Feature stores wired in onMount: sync ($lib/sync.svelte.ts), history, browse,
  // pending, updates. Depot tree / streams / repo / index state lives in browse.

  // Resizable widths: tree pane (left) and the changelist-details pane that
  // lives on the right INSIDE the History tab.
  let leftW = $state(300);
  let detailsW = $state(400);
  // Streams tab: list only the current workspace's depot (persisted, default on).
  let streamsDepotOnly = $state(loadStreamsDepotOnly());
  function startResize(e: PointerEvent, which: "left" | "details") {
    e.preventDefault();
    const startX = e.clientX;
    const startL = leftW;
    const startD = detailsW;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (which === "left") leftW = Math.max(160, startL + dx);
      else detailsW = Math.max(220, startD - dx); // drag left → wider details
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
  let error = $state("");
  let notice = $state(""); // transient info (e.g. sync result)
  let appVersion = $state("");
  let isRelease = $state(false); // dev/local builds skip auto-update and show -dev

  // Server selector UI (the list + switching live in the connection store).
  let serverCtx = $state<{ x: number; y: number } | null>(null);
  let addServerOpen = $state(false);
  let newWorkspaceOpen = $state(false);
  let manageWsOpen = $state(false); // the picker's "Manage workspaces…" dialog

  // Center tab. History/details pane lives in $lib/history.svelte.ts; the depot
  // tree, streams/repo tabs and index live in $lib/browse.svelte.ts.
  let centerTab = $state<
    "history" | "pending" | "reviews" | "stashes" | "streams" | "log" | "notes"
  >("pending");

  const centerRows = $derived(centerTab === "pending" ? pending.rows : history.rows);

  // --- closable views (Depot pane + center tabs), persisted; re-shown via the
  //     View menu. Depot and Streams are hidden by default.
  let views = $state<Views>(loadViews());
  // Not before the nav scope is hydrated from SQLite: this effect writes views
  // back, and with localStorage evicted it would persist the DEFAULT layout
  // over the real one milliseconds before hydration could restore it.
  let navReady = $state(false);
  $effect(() => {
    if (navReady) saveViews(views);
  });
  const TABS: {
    key: "history" | "pending" | "reviews" | "stashes" | "streams" | "log" | "notes";
    label: string;
  }[] = [
    { key: "history", label: "History" },
    { key: "pending", label: "Pending" },
    { key: "reviews", label: "Reviews" },
    { key: "stashes", label: "Stashes" },
    { key: "streams", label: "Streams" },
    { key: "log", label: "Commands" },
    { key: "notes", label: "Notifications" },
  ];
  // Show a center tab (and load its data). History uses the current selection.
  function showTab(key: (typeof TABS)[number]["key"]) {
    centerTab = key;
    if (key === "pending") pending.load();
    else if (key === "reviews") void reviews.load();
    else if (key === "stashes") void stashes.load();
    else if (key === "streams") browse.loadStreams();
  }
  // Every tab switch into the session log with its cost. A pre-effect, so the
  // clock starts before the new tab is built rather than after.
  let loggedTab: string = untrack(() => centerTab);
  $effect.pre(() => {
    const to = centerTab;
    if (to === loggedTab) return;
    stallwatch.tabSwitch(loggedTab, to);
    loggedTab = to;
  });

  // Keep centerTab on a visible tab; if the active one was closed, pick another.
  $effect(() => {
    if (!views[centerTab]) {
      const next = TABS.find((t) => views[t.key]);
      if (next) centerTab = next.key;
    }
  });
  // Stashes live in the app's own database, so this needs no connection and no
  // cache layer: read the table when the tab is the one on screen.
  $effect(() => {
    if (centerTab === "stashes") void stashes.load();
  });
  // Reviews come from the server, so the tab needs a load when it becomes the
  // active one (including restored at startup) and after a (re)connect — there is
  // no local cache to paint in the meantime. `rootPath` is a dependency too: it
  // scopes the list, so switching stream must re-ask rather than keep the other
  // stream's reviews on screen.
  $effect(() => {
    void browse.rootPath;
    const show = centerTab === "reviews" && connection.connected;
    // untrack: load() writes state synchronously (cached rows, version++), and a
    // tracked read-modify-write like version++ makes the effect retrigger itself
    // in a tight loop — which pegged the main thread the moment a workspace
    // connected (the cached branch only exists once a client is set).
    if (show) untrack(() => void reviews.load());
  });

  function closeTab(key: (typeof TABS)[number]["key"]) {
    views[key] = false;
    if (centerTab === key) {
      const next = TABS.find((t) => views[t.key]);
      if (next) centerTab = next.key;
    }
  }
  // Toggle a view from the View menu; re-showing a center tab focuses it.
  function toggleView(key: keyof Views) {
    if (views[key]) {
      if (key === "files") views.files = false;
      else closeTab(key);
    } else {
      views[key] = true;
      if (key !== "files") showTab(key as (typeof TABS)[number]["key"]);
    }
  }

  // Persist the current workspace's view (tab + selection) on every change, so a
  // restart / workspace switch returns here. selectClient reads this back before
  // it mutates state, so the read always beats this save.
  $effect(() => {
    const client = conn.client;
    // Only once the panes actually describe THIS workspace. The effect re-runs
    // the moment conn.client changes, while the tree and history still hold the
    // outgoing workspace — saving then filed a file selected in one workspace as
    // another workspace's saved view, which is what made a switch look like it
    // carried the selection over.
    if (!connection.connected || !client || browse.viewClient !== client) return;
    // Path AND mode from the SAME source. They used to come from two stores, so
    // a file path could be stored with histMode "folder" — and the restore then
    // ran loadFolder on a file, which asks p4 for `<file>/...` and yields an
    // empty history.
    const subject = history.subject;
    const view = subject
      ? { tab: centerTab, treePath: subject, histMode: history.mode }
      : { tab: centerTab, treePath: browse.selectedTreePath, histMode: "folder" as const };
    saveView(client, view);
  });

  onDestroy(() => connection.stopKeepAlive());

  // --- pending: context/dialog glue over the `pending` store -----------------
  function onPendingContext(cl: P4Record, e: MouseEvent) {
    pendingCtx = { x: e.clientX, y: e.clientY, cl };
  }

  // Build the context-menu items for a pending changelist.
  function pendingMenuItems(cl: P4Record) {
    const own = cl.user === conn.user;
    const isDefault = cl.change === "default";
    // Real Swarm review status (the #review description marker is unreliable —
    // Swarm links by change and doesn't rewrite the pending CL's description).
    const hasReview = !!pending.reviews[cl.change];
    type MenuItem = {
      label: string;
      action?: () => void;
      disabled?: boolean;
      submenu?: MenuItem[];
      sep?: boolean;
      accel?: string; // shortcut id; the key comes from the registry
    };
    const items: MenuItem[] = [];
    /** Start a new group: only ever between two real entries. */
    const group = () => {
      if (items.length && !items[items.length - 1].sep) items.push({ label: "", sep: true });
    };
    if (own) {
      items.push({
        label: isDefault ? "Submit default changelist…" : `Submit @${cl.change}…`,
        accel: "submit",
        action: () => pending.submit(cl.change),
      });
    }
    group();
    if (own && !isDefault) {
      items.push({
        label: "Rename…",
        accel: "rename",
        action: () => (renameCl = { change: cl.change, desc: (cl.desc ?? "").trim() }),
      });
    }
    // Marking a NEW file for add had one home, the Browse tab's menu, which is
    // not where anyone looks after creating a file. Nothing surfaces new files
    // on their own either: the offline scan leaves out reconcile's `-a`, and
    // measurably has to (14x slower, and mostly build output when it finishes).
    if (own) {
      group();
      items.push({ label: "Add files…", action: () => void addFilesTo(cl.change) });
    }
    // Every shelf action in one group: put the work on the server, take it back,
    // throw the server copy away. Each appears only when p4 would accept it —
    // nothing to shelve without open files, nothing to unshelve or delete
    // without a shelf. The default changelist has no shelf of its own.
    const shelf = own && !isDefault;
    const hasShelf = pending.hasShelf(cl.change);
    group();
    if (shelf && (pending.openCount(cl.change) ?? 0) > 0) {
      items.push({
        label: hasShelf ? "Re-shelve files (replace the shelf)" : "Shelve files",
        action: () => pending.shelveChangelist(cl.change),
      });
    }
    if (shelf && hasShelf) {
      items.push({
        label: "Unshelve files…",
        action: () => pending.unshelveChangelist(cl.change),
      });
      items.push({ label: "Delete shelf", action: () => pending.deleteShelf(cl.change) });
    }
    group();
    if (own && !isDefault) {
      if (hasReview) items.push({ label: "Update review", action: () => pending.updateReview(cl.change) });
      else items.push({ label: "Request review", action: () => pending.requestReview(cl.change) });
    }
    if (!isDefault && (pending.reviews[cl.change]?.id ?? 0) > 0) {
      items.push({ label: "Open review…", action: () => void pending.openComments(cl.change) });
    }
    if (!isDefault) {
      items.push({ label: "Open review in browser", action: () => pending.openReview(cl.change) });
      items.push({ label: "Copy review link", action: () => void copyReviewLink(cl.change) });
    }
    group();
    items.push({ label: "Generate patch…", action: () => generatePatch(cl.change, []) });
    // The shelf is a different change from the open files — it is what the
    // files looked like when they were shelved — so it gets its own entry
    // rather than quietly changing what "Generate patch" means.
    if (hasShelf) {
      items.push({
        label: "Generate patch from shelf…",
        action: () => generatePatch(cl.change, [], true),
      });
    }
    items.push({ label: "Stash…", action: () => stash(cl.change, []) });
    if (own) {
      group();
      // Destructive pair, last and on their own — and each only when it would
      // do something: nothing to revert in an empty changelist, nothing to
      // delete in a full one.
      if ((pending.openCount(cl.change) ?? 0) > 0) {
        items.push({
          label: isDefault
            ? "Revert all default-changelist files…"
            : `Revert all files in @${cl.change}…`,
          action: () => pending.revertChangelist(cl.change),
        });
        // The same reach as the revert above it, without the part that loses
        // work: the files leave the changelist and stay on disk.
        items.push({
          label: isDefault
            ? "Make all default-changelist files offline…"
            : `Make all files in @${cl.change} offline…`,
          action: () => pending.revertKeepChangelist(cl.change),
        });
      }
      // Only when p4 would accept it: a changelist still holding files or a
      // shelf cannot be deleted, and offering it there just produced an error.
      if (pending.canDelete(cl.change)) {
        items.push({
          label: `Delete changelist @${cl.change}…`,
          action: () => pending.deleteChangelist(cl.change),
        });
      }
    }
    if (items[items.length - 1]?.sep) items.pop();
    return items;
  }

  // Everyone on the server, for the review filter's user typeahead. Fetched once
  // per connection: it is one cheap p4 call and it never changes mid-session.
  let userList = $state<UserRow[]>([]);
  let userListFor = "";
  $effect(() => {
    const key = `${conn.port}|${conn.user}`;
    if (!conn.user || key === userListFor) return;
    userListFor = key;
    void p4
      .users(conn)
      .then((u) => (userList = u))
      .catch(() => (userList = []));
  });

  // --- reviews: context menu over the Swarm review list ----------------------
  let reviewCtx = $state<{ x: number; y: number; r: ReviewRow } | null>(null);
  /** Whether Swarm lets this user approve the review under the menu (null while
   *  asking), and its reason when not: asked as the menu opens, so the item is
   *  only enabled when the approval would be accepted. */
  let reviewApproval = $state<{ id: number; ok: boolean | null; why: string }>({ id: 0, ok: null, why: "" });

  function openReviewMenu(r: ReviewRow, e: MouseEvent) {
    reviewCtx = { x: e.clientX, y: e.clientY, r };
    reviewApproval = { id: r.id, ok: null, why: "" };
    if (r.kind === "shelf" || r.state === "approved") return;
    const settle = (ok: boolean, why: string) => {
      if (reviewApproval.id === r.id) reviewApproval = { id: r.id, ok, why };
    };
    void p4.swarmTransitions(conn, r.id).then(
      (t) => settle(t.items.some((i) => i.key === "approved"), t.blocked[0] ?? ""),
      (err) => settle(false, String(err)),
    );
  }

  /** Approve from the list, asking first as the review window does: an approval
   *  is what other people act on. */
  async function approveReview(r: ReviewRow) {
    const detail = await p4.swarmReviewDetail(conn, r.id).catch(() => null);
    const stale = detail?.reviewers.some((x) => x.stale && x.vote !== 0)
      ? "\n\nOther reviewers' votes are older than the current version."
      : "";
    if (!(await askConfirm(`Approve review #${r.id}?${stale}`, "Approve", "Approve"))) return;
    void reviews.approve(r);
  }

  function approveItem(r: ReviewRow) {
    if (r.state === "approved") return { label: "Approve (already approved)", disabled: true };
    const a = reviewApproval.id === r.id ? reviewApproval : null;
    if (!a || a.ok === null) return { label: "Approve (checking…)", disabled: true };
    if (a.ok) return { label: "Approve…", action: () => void approveReview(r).catch((e) => setError(String(e))) };
    const why = a.why || "Swarm does not offer it to you";
    return { label: `Can't approve: ${why.length > 70 ? why.slice(0, 69) + "…" : why}`, disabled: true };
  }

  function reviewMenuItems(r: ReviewRow) {
    type MenuItem = { label: string; action?: () => void; disabled?: boolean; sep?: boolean };
    const items: MenuItem[] = [];
    // Whether the review maps into this workspace is only knowable from its
    // files, so it isn't gated here: `review_patch` refuses with the depot name
    // when nothing maps. The content changelist is resolved first — a review that
    // was submitted without approval has no shelf, and its content is the
    // submitted change instead.
    // A shelved changelist with no review has no Swarm page and no review
    // number — everything else here works the same, because a review's content
    // IS a shelved changelist.
    const shelfOnly = r.kind === "shelf";
    // A shelf has no review to open: no reviewers, no versions, no state.
    if (!shelfOnly) {
      items.push({
        label: "Open review window…",
        action: () => void openReviewWindow(conn, r.id).catch((e) => setError(String(e))),
      });
      items.push(approveItem(r));
      items.push({ label: "", sep: true });
    }
    items.push({
      label: "Apply to workspace…",
      disabled: !r.change,
      action: async () => {
        const c = await reviews.content(r);
        const from = c.files.length ? c.change : r.change;
        patches.previewReview(
          String(from),
          shelfOnly ? `Shelved @${from}` : `Review #${r.id} (@${from})`,
        );
      },
    });
    items.push({ label: "", sep: true });
    if (!shelfOnly) items.push({ label: "Open in Swarm", action: () => openReviewPage(r.id) });
    items.push({
      label: `Copy @${r.change}`,
      disabled: !r.change,
      action: () => void setClipboard(String(r.change)),
    });
    return items;
  }

  async function openReviewPage(id: number) {
    const url = await reviews.url(id);
    if (!url) {
      setError("No Swarm server is configured (P4.Swarm.URL is unset).");
      return;
    }
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url).catch((e) => setError(String(e)));
  }

    // --- pending FILE context (local/opened files) -----------------------------
  let fileCtx = $state<{
    x: number;
    y: number;
    file: P4Record;
    change: string;
    files: string[];
  } | null>(null);
  let newClFiles = $state<string[] | null>(null); // files awaiting a new-changelist name
  let renameCl = $state<{ change: string; desc: string } | null>(null); // CL being renamed

  // PendingList instance, for the optimistic file move shared with drag-and-drop.
  let pendingList = $state<{
    moveFile: (file: string, from: string, to: string) => void;
    moveFiles: (files: string[], from: string, to: string) => void;
    rowsOf: (change: string) => string[];
    selection: () => string[];
    selectedChange: () => string;
  }>();

  function onPendingFileContext(file: P4Record, change: string, e: MouseEvent, files: string[]) {
    fileCtx = { x: e.clientX, y: e.clientY, file, change, files };
  }
  const generatePatch = (change: string, files: string[], shelved = false) =>
    pending.generatePatch(change, files, shelved);
  /** The name prompt for a stash about to be taken, and what it will cover. */
  let stashFrom = $state<{ change: string; files: string[]; suggestion: string } | null>(null);
  let stashRenaming = $state<StashRow | null>(null);
  /** Open the name prompt. A stash is a copy: nothing here reverts anything. */
  function stash(change: string, files: string[]) {
    const base =
      files.length === 1
        ? files[0].split("/").pop() || "file"
        : files.length > 1
          ? `${files.length} files`
          : change && change !== "default"
            ? `change ${change}`
            : "workspace";
    stashFrom = { change, files, suggestion: base };
  }
  // Move via the context menu, optimistically (falls back to a plain reopen if
  // the list isn't mounted for some reason).
  /** Move a set between changelists. The context menu passes the selection, so a
   *  right-click move behaves like a drag of the same rows. */
  function moveFilesTo(files: string[], from: string, to: string) {
    if (!files.length) return;
    if (pendingList) pendingList.moveFiles(files, from, to);
    else pending.reopen(files, to);
  }
  function submitNewChangelist(desc: string) {
    const files = newClFiles;
    newClFiles = null;
    if (files?.length) pending.moveToNew(files, desc);
  }
  /** Name given: create the changelist and open the files straight into it. */
  function submitNewClFor(desc: string) {
    const job = newClFor;
    newClFor = null;
    if (!job) return;
    if (job.how === "checkout") void pending.checkoutOffline(job.files, { newDesc: desc });
    else void pending.openFiles("edit", job.files, "", desc);
  }
  function submitRename(desc: string) {
    const target = renameCl;
    renameCl = null;
    if (target) pending.rename(target.change, desc);
  }

  // Right-click menu for a pending file: view/revert, un-open, patch, or move.
  // `files` is the current selection (≥1); single-file actions use the clicked
  // file, the patch action uses the whole selection.
  function fileMenuItems(file: P4Record, change: string, files: string[]) {
    const targets: { label: string; accel?: string; action: () => void }[] = pending.rows
      .filter((cl) => cl.change !== change)
      .map((cl) => {
        const desc = firstLine(cl.desc);
        const short = desc.length > 32 ? desc.slice(0, 31) + "…" : desc;
        const label =
          cl.change === "default" ? "Default" : short ? `@${cl.change}  ${short}` : "@" + cl.change;
        return { label, action: () => moveFilesTo(sel, change, cl.change) };
      });
    targets.push({
      label: "New changelist…",
      accel: "newChange",
      action: () => (newClFiles = sel),
    });
    const patchLabel = files.length > 1 ? `Generate patch (${files.length} files)…` : "Generate patch…";
    const sel = files.length ? files : [file.depotFile];
    // Grouped by what an entry does — look at it, copy it, produce something from
    // it, change the file, move it — so a destructive action never sits directly
    // under one that only reads.
    return [
      // A conflict blocks the submit, so when there is one it comes first — and
      // the entry is absent otherwise, where it would mean nothing. The set comes
      // from the same fstat that drives the "needs resolve" badge, so it is free.
      ...(pending.needsResolve(file.depotFile)
        ? [{ label: "Resolve…", action: () => merges.resolveFile(file.depotFile) }, { label: "", sep: true }]
        : []),
      // Open in p4 with nothing on disk: the shelf is where the content still
      // is, so the repair goes first, where the badge sent the user looking.
      ...(file.missing && pending.hasShelf(change)
        ? [
            {
              label: "Restore from shelf",
              action: () => void pending.restoreFromShelf(change, sel),
            },
            { label: "", sep: true },
          ]
        : []),
      { label: "View diff", accel: "diff", action: () => pending.openLocalDiff(file.depotFile) },
      // What changed since the shelve (the review is behind by exactly this).
      ...(pending.hasShelf(change) && pending.isShelved(change, file.depotFile) !== false
        ? [{ label: "Diff against shelf", action: () => void pending.openLocalShelfDiff(file.depotFile, change) }]
        : []),
      { ...historyMenu(file.depotFile), accel: "fileHistory" },
      holdersMenu(file.depotFile),
      blameMenu(file.depotFile),
      revGraphMenu(file.depotFile),
      { label: openInLabel, action: () => openLocalInEditor(file.depotFile) },
      {
        label: "Show in File Explorer",
        action: () => void revealLocal(file.depotFile, String(file.localFile ?? "")),
      },
      { label: "", sep: true },
      copyMenu(file.depotFile, String(file.localFile ?? "")),
      { label: "", sep: true },
      { label: patchLabel, action: () => generatePatch("", sel) },
      {
        label: sel.length > 1 ? `Stash (${sel.length} files)…` : "Stash…",
        action: () => stash("", sel),
      },
      // Part of a changelist can be shelved on its own — p4 adds the named files
      // to the shelf rather than trimming it, so a shelf can be built up file by
      // file. Not destructive: the files stay open and the workspace untouched.
      {
        label: sel.length > 1 ? `Shelve (${sel.length} files)` : "Shelve",
        action: () => pending.shelveSome(change, sel),
      },
      { label: "", sep: true },
      {
        label: sel.length > 1 ? `Revert (${sel.length} files)…` : "Revert file…",
        accel: "revert",
        action: () => pending.revertMixed(sel),
      },
      {
        // Named for the outcome: it becomes an entry in the Offline section.
        label:
          sel.length > 1
            ? `Make ${sel.length} files offline (keep local edits)…`
            : "Make offline (keep local edits)…",
        action: () => pending.revertKeep(sel),
      },
      { label: "", sep: true },
      { label: "Move to changelist", submenu: targets },
    ];
  }

  // Refresh means the WHOLE view of the server, not just the tree: pending
  // too (an external checkout must show up — nothing else re-asks p4 while
  // sitting on that tab) and, when open, the reviews list.
  // --- keyboard shortcuts ----------------------------------------------------
  // One window-level dispatcher, so every binding lives in $lib/shortcuts and
  // the menu bar can advertise the same key that actually fires. Scopes keep a
  // binding from being dead weight where it means nothing: Ctrl+N is "new
  // changelist" on the Pending tab, and free elsewhere.
  const scopes = $derived<Scope[]>(
    centerTab === "pending" ? ["app", "pending", "files"] : ["app", "files"],
  );
  /** The file the file-scoped actions act on: whatever the pending list has
   *  selected. Without a selection those actions simply do not fire. */
  function selectedFile(): string {
    return pendingList?.selection()[0] ?? "";
  }
  function onAppKey(e: KeyboardEvent) {
    // Never steal a keystroke from a text box, and never fight a dialog: a modal
    // owns the keyboard while it is up.
    if (typingInto(e.target)) return;
    // Text selected on the page (an error message, a description): Ctrl+C copies
    // THAT, not the selected file's path.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && window.getSelection()?.toString().trim()) return;
    if (confirmState || loginState || optionsOpen || renameCl || newClFiles || newClFor) return;
    const id = shortcuts.match(e, scopes);
    if (!id) return;
    const sel = pendingList?.selection() ?? [];
    const file = selectedFile();
    const change = pendingList?.selectedChange() ?? "";
    // Only swallow the key once something is actually going to happen.
    const act = (fn: () => void) => {
      e.preventDefault();
      fn();
    };
    switch (id) {
      case "refresh":
        return act(refreshAll);
      case "sync":
        return act(() => sync.globalSync());
      case "applyPatch":
        return act(() => patches.pickAndPreview());
      case "options":
        return act(() => (optionsOpen = true));
      case "search":
        return act(() => {
          const el = document.querySelector<HTMLInputElement>('input[data-role="search"]');
          el?.focus();
          el?.select();
        });
      case "tabHistory":
        return act(() => showTab("history"));
      case "tabPending":
        return act(() => showTab("pending"));
      case "tabReviews":
        return act(() => showTab("reviews"));
      case "tabStreams":
        return act(() => showTab("streams"));
      case "tabLog":
        return act(() => showTab("log"));
      case "newChange":
        return act(() => (newClFiles = sel.length ? sel : file ? [file] : []));
      case "rename":
        if (change && change !== "default") {
          const cl = pending.rows.find((r) => r.change === change);
          return act(() => (renameCl = { change, desc: (cl?.desc ?? "").trim() }));
        }
        return;
      case "diff":
        if (file) return act(() => pending.openLocalDiff(file));
        return;
      case "copyPath":
        if (sel.length) return act(() => copied(sel.join("\n"), sel.length > 1 ? "depot paths" : "depot path"));
        return;
      case "blame":
        if (file) return act(() => void openBlameWindow(conn, file).catch((err) => setError(String(err))));
        return;
      case "fileHistory":
        if (file) return act(() => fileHistory(file));
        return;
      case "submit":
        if (change) return act(() => pending.submit(change));
        return;
      case "revert":
        if (sel.length) return act(() => pending.revertMixed(sel));
        return;
    }
  }

  function refreshAll() {
    connection.allowRelogin();
    reloadViews();
  }
  function reloadViews() {
    void browse.refresh();
    pending.load();
    if (centerTab === "reviews") void reviews.load();
  }

  // Switch to the Pending tab and (re)load it.
  function openPending() {
    centerTab = "pending";
    pending.load();
  }

  // --- "Open in <editor>" ------------------------------------------------------
  // The menu label for the preferred editor ("Open in Notepad++"). Editors are
  // detected in the background; Notepad always exists, so this is never empty
  // once init resolves.
  const openInLabel = $derived(`Open in ${editor.current?.name ?? "editor"}`);
  function editorOpen(fn: () => Promise<void>) {
    fn().catch((e) => setError(String(e)));
  }
  /** A workspace-local file by depot path (opened/pending/tree-Local files). */
  function openLocalInEditor(depotFile: string) {
    editorOpen(() => editor.openDepotLocal(conn, browse.clientRoot, browse.rootPath, depotFile));
  }
  /** A server revision (depot/workspace head, history #rev, shelved @=change). */
  function openSpecInEditor(spec: string) {
    editorOpen(() => editor.openSpec(conn, spec));
  }

  // Context state for the two file lists that had no menu before.
  // `files` = the shelved selection the right-clicked row belongs to (the review
  // list has no selection of its own, so it passes the single file).
  let shelvedCtx = $state<{
    x: number;
    y: number;
    file: P4Record;
    change: string;
    files: string[];
  } | null>(null);
  let offlineCtx = $state<{ x: number; y: number; file: P4Record; files: string[] } | null>(null);

  /** The Offline section: what the scan found, plus anything a sync could not
   *  write. The second half cannot come from the scan — `reconcile -e -d` reports
   *  edits and deletes of files you hold, and an untracked file sitting where a
   *  depot revision belongs is neither, so the sync that tripped over it is the
   *  only thing that ever learns about it. */
  const offlineRows = $derived.by(() => {
    const rows = pending.offline;
    const known = new Set(rows.map((r) => String(r.depotFile)));
    // Files a scoped "find new files" turned up. No scan reports these, so they
    // are merged in rather than stored, and pending.forgetNewFiles is what drops
    // one for good once p4 takes it. isHidden only covers the moment between the
    // click and that — it EXPIRES, which is why it cannot be the only filter:
    // the row used to come back, showing the file in its changelist and here.
    const found = pending.newFiles.filter(
      (f) =>
        !known.has(String(f.depotFile)) &&
        !pending.isHidden(String(f.depotFile)) &&
        !pending.isOpened(String(f.depotFile)),
    );
    for (const f of found) known.add(String(f.depotFile));
    if (!sync.blockers.length) return found.length ? [...rows, ...found] : rows;
    const extra = sync.blockers
      .filter((b) => b.depotFile && !known.has(b.depotFile) && !pending.isOpened(b.depotFile))
      .map((b) => ({
        depotFile: b.depotFile,
        clientFile: b.clientFile,
        action: b.kind, // untracked | writable | modified
        reason: b.reason,
        blocked: true,
      })) as unknown as P4Record[];
    return [...rows, ...found, ...extra];
  });
  let detailsCtx = $state<{ x: number; y: number; file: P4Record } | null>(null);

  // --- Copy name / depot path / workspace path -------------------------------
  function copied(text: string, label: string) {
    setClipboard(text)
      .then(() => setNotice(`Copied ${label}.`, 2500))
      .catch((e) => setError(String(e)));
  }
  /** Mark files on disk for add, straight into this changelist. */
  async function addFilesTo(change: string) {
    const picked = await p4.pickFilesToAdd(browse.clientRoot).catch((e) => {
      setError(String(e));
      return [] as string[];
    });
    if (picked.length) void pending.openFiles("add", picked, change);
  }

  /** A changelist's review address on the clipboard — the thing that actually
   *  gets pasted into a message, where opening it in a browser does not help. */
  async function copyReviewLink(change: string) {
    const url = await pending.reviewUrl(change);
    if (!url) {
      setError("No Swarm server is configured (P4.Swarm.URL is unset).");
      return;
    }
    // Swarm builds a review from shelved files: with neither a shelf nor a
    // review yet, whoever opens the link finds nothing to review.
    if (!pending.hasShelf(change) && !pending.reviews[change]?.id) {
      const ok = await askConfirm(
        `@${change} has no shelved files, so its review has nothing to show yet. Shelve the files first, or copy the link anyway?`,
        "No files to review",
        "Copy anyway",
      );
      if (!ok) return;
    }
    copied(url, "review link");
  }

  /** The local (workspace) path of a depot path: stream mapping first, `p4 fstat`
   *  for files outside it. "" when this workspace does not map it at all. */
  async function localPathOf(depotFile: string): Promise<string> {
    const mapped = localPathFor(browse.clientRoot, browse.rootPath, depotFile);
    if (mapped) return mapped;
    const recs = await p4.fstat(conn, depotFile).catch(() => [] as P4Record[]);
    return String(recs[0]?.clientFile ?? "");
  }
  /** A path known from a p4 record, if it is one on disk: `p4 opened` gives
   *  `clientFile` in client syntax (`//client/...`), which Explorer took as a
   *  network path. Those are looked up instead. */
  function diskPath(known?: string): string {
    return known && !known.startsWith("//") ? known : "";
  }
  async function copyWorkspacePath(depotFile: string, known?: string) {
    const local = diskPath(known) || (await localPathOf(depotFile));
    if (local) copied(local, "workspace path");
    else setError("This file has no workspace path here.");
  }
  /** Show a file in File Explorer, selected in its folder.
   *
   *  A file open for delete, missing on disk, or simply not synced has nothing
   *  to select, and revealing the folder it belongs to says more than an error
   *  does — it is usually the answer to "where is this?" anyway. */
  async function revealLocal(depotFile: string, known?: string) {
    const local = diskPath(known) || (await localPathOf(depotFile));
    if (!local) {
      setError("This file has no workspace path here.");
      return;
    }
    const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
    try {
      await revealItemInDir(local);
    } catch {
      const dir = local.replace(/[\\/][^\\/]+$/, "");
      await revealItemInDir(dir).catch(() => setError(`Nothing on disk at ${local}.`));
    }
  }
  /** This file's revisions, in their own window. A window rather than the
   *  History tab: the question "what happened to this file" comes up WHILE
   *  looking at something else, and the tab would take that away. */
  function fileHistory(depotFile: string) {
    openFileHistoryWindow(conn, depotFile).catch((e) => setError(String(e)));
  }
  /** The "File history" entry, for every list that shows a file. */
  function historyMenu(depotFile: string) {
    return { label: "File history…", action: () => fileHistory(depotFile) };
  }

  // --- who has a file --------------------------------------------------------
  // On an exclusive-open (+l) type a single checkout locks everyone else out, and
  // p4 reports that with the same fields as a harmless shared checkout — so this
  // asks per file, on demand, and the dialog does the interpreting.
  let holders = $state<{ loading: boolean; error: string; info: FileHolders | null } | null>(null);
  async function whoHas(depotFile: string) {
    holders = { loading: true, error: "", info: null };
    try {
      const info = await p4.fileHolders(conn, depotFile);
      if (holders) holders = { loading: false, error: "", info };
    } catch (e) {
      if (holders) holders = { loading: false, error: String(e), info: null };
    }
  }
  // --- claiming a file: check out / add / delete / move ----------------------
  // The four verbs that open a file BEFORE it is edited. Until these, the only
  // way into a changelist was to change something on disk and let reconcile
  // notice — which cannot reserve a `+l` asset, and cannot express a rename at
  // all (reconcile sees delete + add and the history stops at the new name).
  let moveFrom = $state<string | null>(null); // file awaiting its new path

  /** A file set waiting for a new changelist's name: what to do once it has one. */
  let newClFor = $state<{ files: string[]; how: "checkout" | "edit" } | null>(null);

  /** The changelists a checkout can land in: Default, each existing one, or a new
   *  named one. Checking out straight into the right changelist saves opening
   *  into Default and moving afterwards. */
  function intoChangelist(files: string[], how: "checkout" | "edit") {
    const run = (change: string) =>
      how === "checkout"
        ? pending.checkoutOffline(files, { change })
        : pending.openFiles("edit", files, change);
    const items: { label: string; action: () => void }[] = pending.rows.map((cl) => {
      const desc = firstLine(cl.desc);
      const short = desc.length > 32 ? desc.slice(0, 31) + "…" : desc;
      return {
        label: cl.change === "default" ? "Default" : short ? `@${cl.change}  ${short}` : "@" + cl.change,
        action: () => void run(cl.change),
      };
    });
    items.push({
      label: "New changelist…",
      action: () => {
        newClFor = { files, how };
      },
    });
    return items;
  }

  /** Files out of a tree selection (folders have no per-file action). */
  function filesOf(targets: SyncTarget[]): string[] {
    return targets.filter((x) => !x.isDir).map((x) => x.path);
  }
  function openMenu(targets: SyncTarget[]) {
    const files = filesOf(targets);
    const n = files.length;
    if (!n) return [] as { label: string; action?: () => void; sep?: boolean }[];
    const many = n > 1 ? ` (${n} files)` : "";
    return [
      { label: `Check out${many}`, submenu: intoChangelist(files, "edit") },
      // p4 refuses an add for anything already in the depot, and says so per
      // file, so the entry does not have to guess which of these are new.
      { label: `Mark for add${many}`, action: () => void pending.openFiles("add", files) },
      { label: `Mark for delete${many}…`, action: () => void pending.openFiles("delete", files) },
      ...(n === 1
        ? [{ label: "Rename / move…", action: () => (moveFrom = files[0]) }]
        : []),
    ];
  }

  /** The "Who has this file?" entry, for every list that shows a file. */
  function holdersMenu(depotFile: string) {
    return { label: "Who has this file?…", action: () => void whoHas(depotFile) };
  }
  /** The "Blame" entry: who put each line there. Head revision from a file list;
   *  the file-history window blames a chosen revision instead. */
  function blameMenu(depotFile: string) {
    return {
      label: "Blame…",
      accel: "blame",
      action: () => void openBlameWindow(conn, depotFile).catch((e) => setError(String(e))),
    };
  }

  /** The "Revision graph" entry: every path the file lived at, and how it moved. */
  function revGraphMenu(depotFile: string) {
    return {
      label: "Revision graph…",
      action: () => void openRevGraphWindow(conn, depotFile).catch((e) => setError(String(e))),
    };
  }

  /** The shared "Copy" submenu for any file/folder path shown in the app.
   *  `clientFile` short-circuits the workspace-path lookup when already known. */
  function copyMenu(depotPath: string, clientFile?: string) {
    const name = depotPath.replace(/\/+$/, "").split("/").pop() || depotPath;
    return {
      label: "Copy",
      submenu: [
        { label: "File name", action: () => copied(name, "file name") },
        { label: "Depot path", action: () => copied(depotPath, "depot path") },
        { label: "Workspace path", action: () => void copyWorkspacePath(depotPath, clientFile) },
      ],
    };
  }

  /** Undo a submitted change (whole CL, or one of its files) and land the user
   *  on the result. A single file goes straight to its diff, because the point
   *  of undoing one file is usually to keep PART of the change: that window is
   *  where the unwanted hunks get put back (each block has a revert button). */
  async function undoSubmitted(change: string, files: string[] = []) {
    const res = await pending.undoSubmitted(change, files);
    if (!res) return;
    openPending();
    if (files.length === 1 && res.undone === 1) pending.openLocalDiff(files[0]);
  }

  // --- history row context menu: "update to this changelist" ----------------
  function openHistContext(change: string, e: MouseEvent) {
    if (!change || centerTab !== "history") return;
    history.selectChange(change); // highlight the right-clicked row
    ctxMenu = { x: e.clientX, y: e.clientY, change };
  }

  // --- depot tree: right-click to sync / reconcile just this path ------------
  function onTreeContext(
    path: string,
    isDir: boolean,
    e: MouseEvent,
    targets: SyncTarget[],
    showInTree?: () => void,
  ) {
    if (!connection.connected || !conn.client) return;
    treeCtx = { x: e.clientX, y: e.clientY, path, isDir, targets, showInTree };
  }

  // --- Streams tab: switching reconfigures the current workspace --------------
  function onStreamContext(stream: string, e: MouseEvent) {
    if (!connection.connected || !conn.client) return;
    if (!stream || stream === browse.rootPath) return; // already on it
    streamCtx = { x: e.clientX, y: e.clientY, stream };
  }

  // Closes THIS window. With one window that quits the app, which is what Exit
  // has always meant here; with a window per workspace it shuts the one you are
  // looking at and leaves the others working.
  async function exitApp() {
    await getCurrentWindow().close();
  }

  function showAbout() {
    const ver = appVersion ? (isRelease ? " v" + appVersion : " " + appVersion + "-dev") : "";
    notice = `Auger${ver}${connection.serverVersion ? " · server " + connection.serverVersion : ""}`;
    window.setTimeout(() => (notice = ""), 6000);
  }

  // The taskbar has to say WHICH workspace: the moment a second window exists,
  // two entries both reading "Auger" are indistinguishable.
  $effect(() => {
    getCurrentWindow()
      .setTitle(conn.client ? `Auger — ${conn.client}` : "Auger")
      .catch(() => {});
    // And the app is told, so the next session can bring this window back where
    // it was — including a window that started empty and was pointed somewhere,
    // or one that has since been switched.
    if (!isMainWindow && conn.client) {
      void noteWorkspaceWindow(conn.port, conn.client).catch(() => {});
    }
  });

  onMount(() => {
    cmdlog.start(); // record p4 commands for the Commands view
    // Freezes and tab switches into the session log, with what was on screen.
    stallwatch.start(() => ({
      tab: centerTab,
      history: history.rows.length,
      details: history.descRows.length,
      pending: pending.rows.length,
      offline: pending.offline.length,
      reviews: reviews.rows.length,
      commands: cmdlog.entries.length,
    }));
    void shortcuts.init(); // the user's rebindings, from SQLite
    editor.init(); // detect editors + resolve the preferred one (background)
    history.init({
      conn: () => conn,
      setNotice,
      toQuery: (p) => browse.toQuery(p),
    });
    browse.init({
      conn: () => conn,
      connected: () => connection.connected,
      getTab: () => centerTab,
      setTab: (t) => (centerTab = t),
    });
    connection.init({
      conn: () => conn,
      secondary: () => !isMainWindow,
      getTab: () => centerTab,
      setConnError: (m) => {
        error = m;
        notifications.add("error", m);
      },
      clearAuthError: () => {
        if (/p4passwd|session has expired/i.test(error)) error = "";
      },
      setNotice,
      setOptionsOpen: (v) => (optionsOpen = v),
      getSyncing: () => syncing,
      setSyncing,
      askConfirm,
      askChoices,
      promptLogin,
      refreshViews: reloadViews,
    });
    updates.init({
      isRelease: () => isRelease,
      appVersion: () => appVersion,
      notify: (m) => setNotice(m),
      warn: (m) => setError(m),
    });
    pending.init({
      conn: () => conn,
      connected: () => connection.connected,
      syncing: () => syncing,
      setSyncing,
      setNotice,
      setError,
      askConfirm,
      askOption,
      refresh: () => browse.refresh(),
      rowsOf: (change) => pendingList?.rowsOf(change) ?? [],
    });
    stashes.init({
      conn: () => conn,
      connected: () => connection.connected,
      setNotice,
      setError,
      askConfirm,
      refresh: () => {
        void browse.refresh();
        pending.load();
      },
    });
    merges.init({
      conn: () => conn,
      connected: () => connection.connected,
      setNotice,
      setError,
      refresh: () => browse.refresh(),
      loadPending: () => pending.load(),
    });
    // A resolve window is its own webview; this is how the main one finds out.
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen("merge-done", () => {
        setNotice("Merge saved.", 4000);
        void afterMerge();
        void sync.recheckResolves(); // the entry that sent us here may be gone
      }),
    );
    reviews.init({
      conn: () => conn,
      connected: () => connection.connected,
      setError,
      setNotice,
      rootPath: () => browse.rootPath,
    });
    patches.init({
      conn: () => conn,
      connected: () => connection.connected,
      setNotice,
      setError,
      refresh: () => browse.refresh(),
      loadPending: () => pending.load(),
      scanOffline: () => pending.scanOffline(),
    });
    sync.init({
      conn: () => conn,
      connected: () => connection.connected,
      busy: () => syncing || reconciling,
      setSyncing,
      setReconciling: (v) => (reconciling = v),
      setNotice,
      setError,
      askConfirm,
      refresh: () => browse.refresh(),
      loadPending: () => {
        pending.load();
        void pending.scanOffline(); // a sync/retry changes offline state — refresh the list
      void sync.recheckBlockers(); // and drop the blockers that are settled
      },
      rootPath: () => browse.rootPath,
      histSubject: () => history.subject,
      histMode: () => history.mode,
    });
    // Boot order matters: every boot decision (last server, cached workspace
    // list, saved workspace, per-client view/tab) is a SYNCHRONOUS read of the
    // `nav` scope, so that scope is hydrated from SQLite FIRST — localStorage
    // alone evicts, and one lost key used to reset the tab (or worse, the
    // save-effects then persisted the fallback over the real state).
    void (async () => {
      await hydrateScope("nav");
      views = loadViews(); // re-read: the pre-hydration value may be defaults
      navReady = true;
      // Reconnect to the server used last session. A KNOWN server goes through
      // switchServerTo's optimistic path: the cached workspace opens
      // immediately — every pane paints from the store — and the real connect
      // validates in the background.
      const last = loadLastServer();
      // The main window brings back the workspace windows that were open when the
      // app last closed. Only it does this: a restored window opening its own
      // would multiply them every launch.
      if (isMainWindow) {
        void workspaceSession()
          .then((windows) => {
            for (const w of windows) void openWorkspaceWindow(w.port, w.client).catch(() => {});
          })
          .catch(() => {});
      }
      if (bootClient || bootBlank) {
        // A workspace window: open what it was opened FOR, not the last session.
        void connection.openAt(bootPort || last, bootClient);
      } else if (last) {
        void connection.switchServerTo(last);
      } else {
        void connection.connect(); // first run: adopt ambient P4PORT
      }
    })();
    getVersion()
      .then((v) => (appVersion = v))
      .catch(() => {});
    isReleaseBuild()
      .then((v) => {
        isRelease = v;
        // One window checks: two would race to download the same installer, and
        // the update dialog would open in whichever window the user is not in.
        if (v && isMainWindow) {
          updates.check(true); // silent check only on release builds
          updates.startAutoCheck();
        }
      })
      .catch(() => {});
  });
</script>

<svelte:window onkeydown={onAppKey} />

<div class="app">
  <MenuBar
    connected={connection.connected}
    refreshing={browse.refreshing}
    {syncing}
    {views}
    onOptions={() => (optionsOpen = true)}
    onReconnect={() => connection.connect()}
    onExit={exitApp}
    onRefresh={refreshAll}
    onSync={() => sync.globalSync()}
    onApplyPatch={() => patches.pickAndPreview()}
    onNewWorkspace={() => (newWorkspaceOpen = true)}
    workspaces={connection.clients.map((c) => ({ client: c.client, root: c.Root ?? "" }))}
    currentWorkspace={conn.client}
    onOpenWorkspaceWindow={(c) => void openWorkspaceWindow(conn.port, c)}
    onToggleView={toggleView}
    onAbout={showAbout}
    onCheckUpdates={() => updates.check(false)}
  />
  <Toolbar
    bind:conn
    clients={connection.clients}
    localClients={connection.localClients}
    servers={connection.servers}
    connected={connection.connected}
    refreshing={browse.refreshing}
    {syncing}
    {reconciling}
    onClientChange={(c) => connection.selectClient(c)}
    onNewWorkspace={() => (newWorkspaceOpen = true)}
    onNewWindow={() => void openWorkspaceWindow(conn.port, "")}
    onPickWorkspaces={() => void connection.refreshClients()}
    onManageWorkspaces={() => (manageWsOpen = true)}
    onServerChange={(p) => connection.switchServerTo(p)}
    onAddServer={() => (addServerOpen = true)}
    onServerContext={(e) => {
      if (conn.port) serverCtx = { x: e.clientX, y: e.clientY };
    }}
    onRefresh={refreshAll}
    onSync={() => sync.globalSync()}
    onReconcile={() => sync.reconcile()}
  />

  <!-- Floating toasts: overlaid, so appearing/disappearing never reflows the app. -->
  {#if error || notice}
    <div class="toasts">
      {#if error}
        <div class="error mono">
          <span class="etext">{error}</span>
          <button class="x" title="Copy the message" onclick={() => void setClipboard(error)}>Copy</button>
          <button class="x" title="Dismiss" onclick={() => (error = "")}>✕</button>
        </div>
      {/if}
      {#if notice}
        <div class="notice">
          <span class="etext">{notice}</span>
          <button class="x" title="Dismiss" onclick={() => (notice = "")}>✕</button>
        </div>
      {/if}
    </div>
  {/if}

  <div class="cols">
    {#if views.files}
      <section class="col left" style="width:{leftW}px">
        <div class="panehdr">
          <span>Files</span>
          <!-- Only the server-backed sources can contain deleted-at-head files
               (Local lists what's on disk), so the option only appears there. -->
          {#if browse.source !== "local"}
            <label class="hdrchk" title="List files deleted at head — struck through; they can't be synced, but their history is browsable">
              <input
                type="checkbox"
                checked={browse.showDeleted}
                onchange={(e) => browse.setShowDeleted(e.currentTarget.checked)}
              />
              show deleted
            </label>
          {/if}
          <button class="paneclose" title="Close view" onclick={() => (views.files = false)}>✕</button>
        </div>
        <div class="srcsel">
          {#each [{ k: "local", l: "Local" }, { k: "workspace", l: "Workspace" }, { k: "depot", l: "Depot" }] as s (s.k)}
            <button
              class="srcbtn"
              class:active={browse.source === s.k}
              title={s.k === "local"
                ? "Files on disk in this workspace"
                : s.k === "workspace"
                  ? "This workspace's stream, from the server"
                  : "The whole depot (all depots), from the server"}
              onclick={() => browse.setSource(s.k as "local" | "workspace" | "depot")}
            >
              {s.l}
            </button>
          {/each}
        </div>
        <DepotTree
          root={browse.tree}
          selectedPath={browse.selectedTreePath}
          indexing={browse.indexing}
          searchScope={browse.searchScope}
          onSelect={(n) => browse.selectNode(n)}
          onExpand={(n) => browse.expandNode(n)}
          onSearch={(t) => browse.searchDepot(t)}
          onOpenResult={(f) => browse.openResult(f)}
          onOpenFolder={(p) => browse.openFolderResult(p)}
          onReveal={(p) => browse.reveal(p)}
          onContext={(n, e, sel, showInTree) =>
            onTreeContext(
              n.path,
              n.isDir,
              e,
              sel.map((x) => ({ path: x.path, isDir: x.isDir })),
              showInTree,
            )}
        />
      </section>

      <div
        class="gutter"
        role="separator"
        aria-orientation="vertical"
        onpointerdown={(e) => startResize(e, "left")}
      ></div>
    {/if}

    <section class="col center">
      <div class="tabs">
        {#each TABS.filter((t) => views[t.key]) as t (t.key)}
          <div class="tab" class:active={centerTab === t.key}>
            <button class="tablabel" onclick={() => showTab(t.key)}>{t.label}</button>
            <button
              class="tabclose"
              title="Close view"
              onclick={(e) => {
                e.stopPropagation();
                closeTab(t.key);
              }}>✕</button
            >
          </div>
        {/each}
      </div>
      <!-- Flex wrapper so every tab panel fills the space left by .tabs; without it
           a panel's own height:100% ignores the tab bar and overflows under the
           status bar (as the tree did). -->
      <div class="tabbody">
      {#if !TABS.some((t) => views[t.key])}
        <div class="msg dim">All views are closed — reopen one from the View menu.</div>
      {:else if centerTab === "streams"}
        <StreamsBrowser
          rows={browse.streamRows}
          loading={browse.streamsLoading}
          currentStream={browse.rootPath}
          depotOnly={streamsDepotOnly}
          onDepotOnly={(v: boolean) => {
            streamsDepotOnly = v;
            saveStreamsDepotOnly(v);
          }}
          onContext={onStreamContext}
        />
      {:else if centerTab === "stashes"}
        <StashList
          rows={stashes.rows}
          loading={stashes.loading}
          client={conn.client}
          onApply={(s) => patches.previewStash(s.id, s.name)}
          onRename={(s) => (stashRenaming = s)}
          onDelete={(s) => void stashes.remove(s)}
        />
      {:else if centerTab === "log"}
        <CommandLog entries={cmdlog.entries}
          running={cmdlog.running}
          onClearRunning={() => cmdlog.clearRunning()} onClear={() => cmdlog.clear()} />
      {:else if centerTab === "notes"}
        <NotificationLog entries={notifications.entries} onClear={() => notifications.clear()} />
      {:else if centerTab === "reviews"}
        <ReviewList
          rows={reviews.rows}
          loading={reviews.loading}
          paging={reviews.paging}
          more={reviews.more}
          error={reviews.error}
          states={reviews.states}
          user={reviews.user}
          role={reviews.role}
          search={reviews.search}
          streamOnly={reviews.streamOnly}
          hideSubmitted={reviews.hideSubmitted}
          onlyInReview={reviews.onlyInReview}
          streamPath={reviews.streamPath}
          me={conn.user}
          refreshKey={reviews.version}
          contextReview={reviewCtx?.r.id ?? 0}
          onToggleState={(k: string) => reviews.toggleState(k)}
          onUser={(u: string) => reviews.setUser(u)}
          onRole={(r: Role) => reviews.setRole(r)}
          onSearch={(q: string) => reviews.setSearch(q)}
          onStreamOnly={(v: boolean) => reviews.setStreamOnly(v)}
          onHideSubmitted={(v: boolean) => reviews.setHideSubmitted(v)}
          onOnlyInReview={(v: boolean) => reviews.setOnlyInReview(v)}
          onLoadMore={() => void reviews.loadMore()}
          onContent={(r) => reviews.content(r)}
          onContentCached={(r) => reviews.contentCached(r)}
          onDiff={(f, rev, change, submitted) => reviews.diff(f, rev, change, submitted)}
          onOpenDiff={(f, rev, change, submitted) => reviews.openDiff(f, rev, change, submitted)}
          onContext={(r, e) => {
            e.preventDefault();
            openReviewMenu(r, e);
          }}
          users={userList}
          onOpenReview={(r) =>
            void openReviewWindow(conn, r.id).catch((e) => setError(String(e)))}
          onFileContext={(f, r, e) =>
            (shelvedCtx = {
              x: e.clientX,
              y: e.clientY,
              file: f,
              change: String(r.change),
              files: [String(f.depotFile)],
            })}
        />
      {:else if centerTab === "pending"}
        <PendingList
          bind:this={pendingList}
          rows={pending.rows}
          loading={pending.loading}
          client={conn.client}
          refreshKey={pending.version}
          reviews={pending.reviews}
          offline={offlineRows}
          offlineScanning={pending.offlineScanning}
          offlineScannedAt={pending.offlineScannedAt}
          offlineCached={pending.offlineCached}
          onOfflineDiff={pending.offlineDiff}
          onOpenOfflineDiff={pending.openLocalDiff}
          needsResolve={pending.needsResolve}
          isUnchanged={pending.isUnchanged}
          caseTwin={pending.caseTwin}
          contextChange={pendingCtx?.cl.change ?? ""}
          onLocalFiles={pending.localFiles}
          onLocalFilesCached={pending.localFilesCached}
          onShelvedFiles={pending.shelvedFiles}
          onShelvedFilesCached={pending.shelvedFilesCached}
          onLocalDiff={pending.localDiff}
          onShelvedDiff={pending.shelvedDiff}
          onOpenLocalDiff={pending.openLocalDiff}
          onOpenShelvedDiff={pending.openShelvedDiff}
          onContext={onPendingContext}
          onFileContext={onPendingFileContext}
          onShelvedContext={(f, change, e, files) =>
            (shelvedCtx = { x: e.clientX, y: e.clientY, file: f, change, files })}
          onOfflineContext={(f, e, files) =>
            (offlineCtx = { x: e.clientX, y: e.clientY, file: f, files })}
          onMoveFile={(files: string[], to: string) => pending.reopen(files, to)}
          onAddFiles={(files: string[], change: string) =>
            void pending.openFiles("add", files, change)}
          onCheckoutOffline={(files: string[], change: string) =>
            void pending.checkoutOffline(files, { change: change === "default" ? "" : change })}
        />
      {:else}
        <div class="hsplit">
          <div class="hlist">
            <HistoryTable
              mode={history.mode}
              subject={history.subject}
              rows={centerRows}
              loading={history.loading}
              more={history.more}
              haveChange={history.haveChange}
              haveRev={history.haveRev}
              selectedChange={history.selectedChange}
              onSelectChange={(c) => history.selectChange(c)}
              onContextMenu={openHistContext}
              onDeepen={() => history.deepen()}
              deepening={history.deepening}
              followBranches={history.followBranches}
              onFollowBranches={(v) => history.setFollowBranches(v)}
              onSearch={(q) => history.search(q)}
            />
          </div>
          <div
            class="gutter"
            role="separator"
            aria-orientation="vertical"
            onpointerdown={(e) => startResize(e, "details")}
          ></div>
          <div class="hdetails" style="width:{detailsW}px">
            <ChangeDetails
              change={history.selectedChange}
              rows={history.descRows}
              loading={history.descLoading}
              onDiff={(f, r) => history.fileDiff(f, r)}
              onOpenDiff={(f, r) => history.openFileDiff(f, r)}
              onFileContext={(f, e) => (detailsCtx = { x: e.clientX, y: e.clientY, file: f })}
            />
          </div>
        </div>
      {/if}
      </div>
    </section>
  </div>

  <StatusBar
    connected={connection.connected}
    serverVersion={connection.serverVersion}
    {appVersion}
    {isRelease}
    busy={connection.busy}
    onConnect={() => connection.connect()}
  />
</div>

{#if optionsOpen}
  <OptionsDialog
    bind:conn
    busy={connection.busy}
    servers={connection.servers}
    onConnect={() => connection.connect()}
    onSelectServer={(p) => connection.switchServerTo(p)}
    onRelogin={(p) => connection.relogin(p)}
    onForget={(p) => connection.forgetServer(p)}
    onAdd={(p) => connection.addAndSwitch(p)}
    onClose={() => (optionsOpen = false)}
  />
{/if}

{#if loginState}
  <LoginDialog
    port={loginState.port}
    user={loginState.user}
    error={loginState.error}
    onSubmit={(c) => resolveLogin(c)}
    onCancel={() => resolveLogin(null)}
  />
{/if}

{#if moveFrom !== null}
  <InputDialog
    title="Rename / move"
    label="New depot path"
    initial={moveFrom}
    okLabel="Move"
    onSubmit={(to) => {
      const from = moveFrom!;
      moveFrom = null;
      void pending.moveFile(from, to);
    }}
    onCancel={() => (moveFrom = null)}
  />
{/if}

{#if stashFrom}
  <InputDialog
    title="Stash"
    label="Name this stash"
    initial={stashFrom.suggestion}
    okLabel="Stash"
    optionLabel="Revert these files afterwards (the change stays in the stash)"
    onSubmit={(name, clear) => {
      const from = stashFrom!;
      stashFrom = null;
      if (name.trim()) void stashes.save(name.trim(), from.change, from.files, clear);
    }}
    onCancel={() => (stashFrom = null)}
  />
{/if}

{#if stashRenaming}
  <InputDialog
    title="Rename stash"
    label="Name"
    initial={stashRenaming.name}
    okLabel="Rename"
    onSubmit={(name) => {
      const s = stashRenaming!;
      stashRenaming = null;
      void stashes.rename(s.id, name);
    }}
    onCancel={() => (stashRenaming = null)}
  />
{/if}

{#if holders}
  <FileHoldersDialog
    info={holders.info}
    loading={holders.loading}
    error={holders.error}
    me={conn.user}
    onClose={() => (holders = null)}
  />
{/if}

{#if confirmState}
  <ConfirmDialog
    title={confirmState.title}
    message={confirmState.message}
    okLabel={confirmState.okLabel}
    optionLabel={confirmState.optionLabel}
    optionChecked={confirmState.optionChecked}
    choices={confirmState.choices}
    footer={confirmState.footer}
    onOk={(option, picks) => resolveConfirm(true, option, picks)}
    onCancel={() => resolveConfirm(false)}
  />
{/if}

{#if sync.progress}
  <SyncProgressDialog
    title={sync.progress.title}
    count={sync.progress.count}
    current={sync.progress.current}
    issues={sync.progress.issues}
    issueLine={sync.progress.issueLine}
    phase={sync.progress.phase}
    message={sync.progress.message}
    totalFiles={sync.progress.totalFiles}
    written={sync.progress.written}
    totalBytes={sync.progress.totalBytes}
    rate={sync.progress.rate}
    idleSecs={sync.progress.idleSecs}
    onCancel={() => sync.cancel()}
    onClose={() => sync.dismissProgress()}
  />
{/if}

{#if sync.errors}
  <SyncErrorDialog
    title={sync.errors.title}
    items={sync.errors.items}
    busyFile={sync.busyFile}
    onFixFile={(f, force) => sync.fixFile(f, force)}
    onResolveFile={(f) => merges.resolveFile(f)}
    onIgnoreFile={(f) => sync.ignoreFile(f)}
    onRetryAll={() => sync.fixAll(false)}
    onForceAll={() => sync.fixAll(true)}
    onClose={() => sync.dismissErrors()}
  />
{/if}

{#if pending.unshelveReport}
  <SyncErrorDialog
    title={pending.unshelveReport.title}
    items={pending.unshelveReport.items}
    busyFile={pending.unshelveBusy}
    words={{
      failed: "could not be unshelved",
      done: "unshelved",
      retry: "unshelves the file again (safe — e.g. after closing an app that held it).",
      force: "overwrites the local copy with the shelved one and opens it (discards the local content).",
    }}
    onFixFile={(f, force) => void pending.retryUnshelvedFile(f, force)}
    onResolveFile={(f) => merges.resolveFile(f)}
    onIgnoreFile={(f) => pending.ignoreUnshelved(f)}
    onRetryAll={() => void pending.retryUnshelvedAll(false)}
    onForceAll={() => void pending.retryUnshelvedAll(true)}
    onClose={() => pending.dismissUnshelveReport()}
  />
{/if}

{#if ctxMenu}
  {@const change = ctxMenu.change}
  <ContextMenu
    x={ctxMenu.x}
    y={ctxMenu.y}
    items={[
      { label: `Update to changelist @${change}`, action: () => sync.updateToChange(change) },
      { label: "", sep: true },
      // Opens the undo as a pending changelist; nothing reaches the depot here.
      { label: `Undo changelist @${change}…`, action: () => void undoSubmitted(change) },
    ]}
    onClose={() => (ctxMenu = null)}
  />
{/if}

{#if streamCtx}
  {@const stream = streamCtx.stream}
  <ContextMenu
    x={streamCtx.x}
    y={streamCtx.y}
    items={[{ label: `Switch workspace to ${stream}`, action: () => connection.switchStream(stream) }]}
    onClose={() => (streamCtx = null)}
  />
{/if}

{#if treeCtx}
  {@const p = treeCtx.path}
  {@const dir = treeCtx.isDir}
  {@const kind = dir ? "folder" : "file"}
  {@const name = p.replace(/\/+$/, "").split("/").pop() || p}
  <!-- Sync/unsync/reconcile act on the whole tree selection (Ctrl/Shift click);
       a single right-clicked node is just a selection of one. -->
  {@const tgts = treeCtx.targets}
  {@const what = tgts.length > 1 ? `${tgts.length} items` : `${kind} “${name}”`}
  <ContextMenu
    x={treeCtx.x}
    y={treeCtx.y}
    items={[
      ...(treeCtx.showInTree
        ? [{ label: "Show in tree", action: treeCtx.showInTree }, { label: "", sep: true }]
        : []),
      // A folder is the only place a `-a` reconcile is affordable, so that is
      // where the "anything here p4 has not got?" question is asked from.
      ...(dir
        ? [
            { label: "Find new files here…", action: () => void pending.findNewFiles(p) },
            { label: "", sep: true },
          ]
        : [
            {
              label: browse.source === "local" ? openInLabel : `${openInLabel} (from server)`,
              action: () =>
                browse.source === "local"
                  ? openLocalInEditor(p)
                  : openSpecInEditor(browse.source === "depot" ? p : browse.toQuery(p)),
            },
            { label: "Show in File Explorer", action: () => void revealLocal(p) },
            historyMenu(p),
            holdersMenu(p),
            blameMenu(p),
            revGraphMenu(p),
            { label: "", sep: true },
          ]),
      copyMenu(p),
      { label: "", sep: true },
      ...(openMenu(tgts).length ? [...openMenu(tgts), { label: "", sep: true }] : []),
      { label: `Sync ${what}`, action: () => sync.syncPath(tgts) },
      // The inverse of sync: drop the local copy, keep the depot untouched.
      { label: `Unsync ${what}…`, action: () => sync.unsyncPath(tgts) },
      { label: `Reconcile ${what}`, action: () => sync.reconcilePath(tgts) },
    ]}
    onClose={() => (treeCtx = null)}
  />
{/if}

{#if pendingCtx}
  {@const items = pendingMenuItems(pendingCtx.cl)}
  {#if items.length}
    <ContextMenu x={pendingCtx.x} y={pendingCtx.y} {items} onClose={() => (pendingCtx = null)} />
  {/if}
{/if}

{#if fileCtx}
  <ContextMenu
    x={fileCtx.x}
    y={fileCtx.y}
    items={fileMenuItems(fileCtx.file, fileCtx.change, fileCtx.files)}
    onClose={() => (fileCtx = null)}
  />
{/if}

{#if shelvedCtx}
  {@const f = shelvedCtx.file}
  {@const ch = shelvedCtx.change}
  {@const shelvedSel = shelvedCtx.files.length ? shelvedCtx.files : [String(f.depotFile)]}
  <ContextMenu
    x={shelvedCtx.x}
    y={shelvedCtx.y}
    items={[
      // The shelved content lives on the server — download @=change and open.
      { label: `${openInLabel} (shelved)`, action: () => openSpecInEditor(`${f.depotFile}@=${ch}`) },
      ...(pending.isOpenIn(ch, String(f.depotFile))
        ? [{ label: "Diff against workspace", action: () => void pending.openLocalShelfDiff(String(f.depotFile), ch) }]
        : []),
      historyMenu(f.depotFile),
      holdersMenu(f.depotFile),
      blameMenu(f.depotFile),
      revGraphMenu(f.depotFile),
      copyMenu(f.depotFile),
      { label: "", sep: true },
      {
        label:
          shelvedSel.length > 1
            ? `Generate patch (${shelvedSel.length} files)…`
            : "Generate patch…",
        action: () => generatePatch(ch, shelvedSel, true),
      },
      { label: "", sep: true },
      // The counterpart of a partial shelve: without this, one file shelved by
      // mistake could only be cleared by deleting the whole shelf.
      // Restore just this file, or drop just this file — the shelf-wide pair of
      // both lives on the changelist row.
      {
        label: shelvedSel.length > 1 ? `Unshelve ${shelvedSel.length} files…` : "Unshelve this file…",
        action: () => void pending.unshelveChangelist(ch, shelvedSel),
      },
      {
        label:
          shelvedSel.length > 1
            ? `Remove ${shelvedSel.length} files from shelf…`
            : "Remove from shelf…",
        action: () => pending.unshelveSome(ch, shelvedSel),
      },
    ]}
    onClose={() => (shelvedCtx = null)}
  />
{/if}

{#if offlineCtx}
  {@const f = offlineCtx.file}
  <!-- Patch/revert act on the WHOLE selection (opened + offline mix); only
       "Check out" is inherently offline-only, so it uses the offline subset. -->
  {@const sel = offlineCtx.files.length ? offlineCtx.files : f.depotFile ? [f.depotFile] : []}
  <!-- Filtered against the rows actually SHOWN here, not against the scan's list.
       This section also holds files a sync could not write, and files a scoped
       "find new files" turned up; neither is in pending.offline, so filtering on
       that left offSel empty for them and "Check out" was present, enabled, and
       silently did nothing. -->
  {@const offSel = sel.filter((d) => offlineRows.some((o) => String(o.depotFile) === d))}
  <!-- The desync rows of the selection: a `p4 flush` on a file that really IS
       modified moves its have record for nothing and leaves it listed as a
       plain offline edit, so the repair takes only the rows it explains. -->
  {@const desyncSel = sel.filter((d) =>
    offlineRows.some((o) => String(o.depotFile) === d && o.desync),
  )}
  {@const co = offSel.length > 1 ? ` (${offSel.length} files)` : ""}
  {@const dc = desyncSel.length > 1 ? ` (${desyncSel.length} files)` : ""}
  {@const many = sel.length > 1 ? ` (${sel.length} files)` : ""}
  <!-- Same grouping as the pending file menu: look at it, copy it, produce
       something from it, change it, destroy it — Revert was sitting directly
       above "Open in", which is exactly the adjacency that ordering avoids. -->
  <ContextMenu
    x={offlineCtx.x}
    y={offlineCtx.y}
    items={[
      // Desync entries aren't local edits — offer the record repair (p4 flush).
      // First, like Resolve in the pending menu: it explains the row.
      ...(desyncSel.length
        ? [
            {
              label: `Repair sync record (file${desyncSel.length > 1 ? "s" : ""} untouched)${dc}`,
              action: () => pending.repairDesync(desyncSel),
            },
            { label: "", sep: true },
          ]
        : []),
      {
        label: openInLabel,
        action: () => {
          const local = diskPath(f.clientFile);
          if (local) editorOpen(() => editor.openLocal(local));
          else if (f.depotFile) openLocalInEditor(f.depotFile);
        },
      },
      {
        label: "Show in File Explorer",
        action: () => void revealLocal(String(f.depotFile ?? ""), f.clientFile),
      },
      ...(f.depotFile ? [historyMenu(f.depotFile), holdersMenu(f.depotFile), blameMenu(f.depotFile), revGraphMenu(f.depotFile)] : []),
      { label: "", sep: true },
      copyMenu(f.depotFile ?? f.clientFile ?? "", f.clientFile),
      { label: "", sep: true },
      { label: `Generate patch${many}…`, action: () => generatePatch("", sel) },
      { label: `Stash${many}…`, action: () => stash("", sel) },
      { label: "", sep: true },
      { label: `Check out${co}`, submenu: intoChangelist(offSel, "checkout") },
      { label: "", sep: true },
      { label: `Revert${many}…`, action: () => pending.revertMixed(sel) },
    ]}
    onClose={() => (offlineCtx = null)}
  />
{/if}

{#if detailsCtx}
  {@const f = detailsCtx.file}
  <ContextMenu
    x={detailsCtx.x}
    y={detailsCtx.y}
    items={[
      // The submitted revision from the server (not the local file, which may differ).
      {
        label: `${openInLabel} (revision #${f.rev})`,
        action: () => openSpecInEditor(`${f.depotFile}#${f.rev}`),
      },
      historyMenu(f.depotFile),
      holdersMenu(f.depotFile),
      blameMenu(f.depotFile),
      revGraphMenu(f.depotFile),
      copyMenu(f.depotFile),
      { label: "", sep: true },
      // Undo just this file out of the changelist — the one case the whole-CL
      // undo cannot express, and the one the DefaultEngine.ini loss needed.
      {
        label: `Undo this file's change (@${history.selectedChange})…`,
        disabled: !history.selectedChange,
        action: () => void undoSubmitted(history.selectedChange, [f.depotFile]),
      },
    ]}
    onClose={() => (detailsCtx = null)}
  />
{/if}

{#if newClFor}
  <InputDialog
    title={newClFor.files.length > 1
      ? `Check out ${newClFor.files.length} files into a new changelist`
      : "Check out into a new changelist"}
    label="Description"
    placeholder="Describe the change…"
    okLabel="Create & check out"
    onSubmit={submitNewClFor}
    onCancel={() => (newClFor = null)}
  />
{/if}

{#if newClFiles}
  <InputDialog
    title="New changelist"
    label="Description"
    placeholder="Describe the change…"
    okLabel="Create & move"
    onSubmit={submitNewChangelist}
    onCancel={() => (newClFiles = null)}
  />
{/if}

{#if renameCl}
  <InputDialog
    title="Rename changelist @{renameCl.change}"
    label="Description"
    initial={renameCl.desc}
    multiline
    okLabel="Save"
    onSubmit={submitRename}
    onCancel={() => (renameCl = null)}
  />
{/if}

{#if reviewCtx}
  <ContextMenu
    x={reviewCtx.x}
    y={reviewCtx.y}
    items={reviewMenuItems(reviewCtx.r)}
    onClose={() => (reviewCtx = null)}
  />
{/if}

{#if serverCtx}
  <ContextMenu
    x={serverCtx.x}
    y={serverCtx.y}
    items={[{ label: `Forget "${conn.port}"`, action: () => connection.forgetServer(conn.port) }]}
    onClose={() => (serverCtx = null)}
  />
{/if}

{#if addServerOpen}
  <InputDialog
    title="Add server"
    label="Server (P4PORT)"
    placeholder="ssl:host:1666"
    okLabel="Connect"
    onSubmit={(port) => {
      addServerOpen = false;
      connection.addAndSwitch(port);
    }}
    onCancel={() => (addServerOpen = false)}
  />
{/if}

{#if manageWsOpen}
  <ManageWorkspacesDialog
    clients={connection.clients}
    localClients={connection.localClients}
    current={conn.client}
    clientHost={connection.clientHost}
    loadSpec={(c) => connection.clientSpec(c)}
    onSave={(v) => connection.saveWorkspace(v)}
    onRename={(from, to) => connection.renameWorkspace(from, to)}
    onDelete={(c) => connection.deleteWorkspace(c)}
    pickFolder={(s) => connection.pickFolder(s)}
    loadStreams={() => connection.loadStreams()}
    {askConfirm}
    onClose={() => (manageWsOpen = false)}
  />
{/if}

{#if newWorkspaceOpen}
  <NewWorkspaceDialog
    initialName={connection.suggestWorkspaceName()}
    initialStream={browse.rootPath}
    pickFolder={(s) => connection.pickFolder(s)}
    loadStreams={() => connection.loadStreams()}
    onSubmit={(w) => {
      newWorkspaceOpen = false;
      connection.createWorkspace(w.name, w.root, w.stream);
    }}
    onCancel={() => (newWorkspaceOpen = false)}
  />
{/if}

<ApprovalDialog />

{#if updates.state}
  <UpdateDialog
    version={updates.state.version}
    notes={updates.state.notes}
    phase={updates.state.phase}
    downloaded={updates.state.downloaded}
    total={updates.state.total}
    message={updates.state.message}
    onInstall={() => updates.install()}
    onDismiss={() => updates.dismiss()}
  />
{/if}

{#if patches.open}
  <ApplyPatchDialog
    path={patches.path}
    phase={patches.phase}
    files={patches.files}
    busy={patches.busy}
    subject={patches.subject}
    skipped={patches.skipped}
    newClName={patches.reviewDesc}
    onApply={(mode, partial) => patches.apply(mode, partial)}
    onResolveHunk={(depot, hunk) => merges.resolvePatchHunk(patches.path, depot, hunk)}
    onClose={() => patches.close()}
  />
{/if}

<style>
  .app {
    display: flex;
    flex-direction: column;
    /* 100% (of html/body, which fill the webview) not 100vh: in the Tauri WebView2
       the viewport unit overshoots the real client area, pushing the status bar
       partly off-screen. overflow:hidden guards any residual sub-pixel overflow. */
    height: 100%;
    overflow: hidden;
  }
  /* Overlay container just below the toolbar; the toasts inside never affect
     the app layout. */
  .toasts {
    position: fixed;
    /* At the Refresh/Sync button-row level: that band is mostly empty, so the
       toast masks chrome rather than content below. */
    top: 64px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 45;
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-width: min(720px, 90vw);
    pointer-events: none; /* don't block clicks on the UI beneath */
  }
  .error,
  .notice {
    pointer-events: auto; /* but allow selecting/copying the message text */
    border-radius: 6px;
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.35);
    padding: 6px 14px;
    font-size: 12px;
  }
  .error {
    background: var(--warn);
    color: white;
    /* Room for the dismiss button, and the text wraps rather than being clipped:
       a failure explains itself in a sentence or two. */
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }
  .error .etext {
    flex: 1;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .error .x {
    flex: none;
    padding: 0 2px;
    background: none;
    border: 0;
    color: inherit;
    font: inherit;
    cursor: pointer;
    opacity: 0.75;
  }
  .error .x:hover {
    opacity: 1;
  }
  .notice {
    background: var(--have-bg);
    color: var(--have);
    border: 1px solid var(--have);
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }
  .notice .etext {
    flex: 1;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .notice .x {
    flex: none;
    padding: 0 2px;
    background: none;
    border: 0;
    color: inherit;
    font: inherit;
    cursor: pointer;
    opacity: 0.75;
  }
  .notice .x:hover {
    opacity: 1;
  }
  .cols {
    flex: 1;
    display: flex;
    min-height: 0;
  }
  .col {
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .col.left {
    flex: none;
  }
  .col.center {
    flex: 1;
  }
  .gutter {
    flex: none;
    width: 5px;
    cursor: col-resize;
    background: var(--border);
  }
  .gutter:hover {
    background: var(--accent);
  }
  /* History tab: list on the left, changelist details on the right. */
  .hsplit {
    flex: 1;
    display: flex;
    min-height: 0;
  }
  .hlist {
    flex: 1;
    min-width: 0;
    display: flex;
    min-height: 0;
  }
  .hdetails {
    flex: none;
    min-width: 0;
    display: flex;
    min-height: 0;
  }
  .center {
    background: var(--bg-panel);
  }
  /* Holds the active tab's panel; fills the space under .tabs so a panel's own
     height:100% resolves against this (not the whole column). */
  .tabbody {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .tabs {
    display: flex;
    gap: 2px;
    padding: 6px 8px 0;
    background: var(--bg-panel);
    border-bottom: 1px solid var(--border);
  }
  .tab {
    display: flex;
    align-items: center;
    border-bottom: 2px solid transparent;
  }
  .tab.active {
    border-bottom-color: var(--accent);
  }
  .tablabel {
    border: none;
    border-radius: 0;
    background: none;
    padding: 4px 2px 4px 12px;
    color: var(--text-dim);
  }
  .tab.active .tablabel {
    color: var(--text);
  }
  .tabclose {
    border: none;
    background: none;
    border-radius: 4px;
    padding: 0 5px;
    margin-right: 2px;
    color: var(--text-dim);
    font-size: 10px;
    line-height: 1;
    cursor: pointer;
  }
  .tabclose:hover {
    color: var(--text);
    background: var(--bg-hover);
  }
  /* A small labelled checkbox option in a pane header, pushed to the right next
     to the close button. A real checkbox so both states read unambiguously. */
  .hdrchk {
    margin-left: auto;
    margin-right: 6px;
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 10px;
    font-weight: 400;
    text-transform: none;
    letter-spacing: 0;
    color: var(--text-dim);
    cursor: pointer;
  }
  .hdrchk input {
    width: 11px;
    height: 11px;
    margin: 0;
    cursor: pointer;
  }
  .panehdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 6px 4px 10px;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-dim);
    background: var(--bg-panel);
    border-bottom: 1px solid var(--border);
  }
  .paneclose {
    border: none;
    background: none;
    border-radius: 4px;
    padding: 0 6px;
    color: var(--text-dim);
    font-size: 10px;
    cursor: pointer;
  }
  .paneclose:hover {
    color: var(--text);
    background: var(--bg-hover);
  }
  .srcsel {
    display: flex;
    gap: 2px;
    padding: 4px 6px;
    background: var(--bg-panel);
    border-bottom: 1px solid var(--border);
  }
  .srcbtn {
    flex: 1;
    border: 1px solid var(--border);
    background: var(--bg-alt);
    border-radius: 4px;
    padding: 3px 6px;
    font-size: 11px;
    color: var(--text-dim);
    cursor: pointer;
  }
  .srcbtn:hover {
    color: var(--text);
    background: var(--bg-hover);
  }
  .srcbtn.active {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--bg-sel);
  }
  .center :global(.panel) {
    flex: 1;
    min-height: 0;
  }
  .msg {
    padding: 16px;
    font-size: 12px;
  }
</style>
