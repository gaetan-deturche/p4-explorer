<script lang="ts">
  import { fmtTime, firstLine, splitPath, type P4Record, type ReviewInfo } from "$lib/p4";
  import DiffView from "$lib/components/DiffView.svelte";
  import { describeFileType } from "$lib/filetype";
  import { pending, isProvisionalChange } from "$lib/pending.svelte";

  let {
    rows,
    loading,
    client,
    refreshKey,
    reviews,
    offline,
    offlineScanning,
    offlineScannedAt,
    offlineCached,
    onOfflineDiff,
    onOpenOfflineDiff,
    needsResolve,
  isUnchanged,
  caseTwin,
    onLocalFiles,
    onLocalFilesCached,
    onShelvedFiles,
    onShelvedFilesCached,
    onLocalDiff,
    onShelvedDiff,
    onOpenLocalDiff,
    onOpenShelvedDiff,
    contextChange,
    onContext,
    onFileContext,
    onShelvedContext,
    onOfflineContext,
    onMoveFile,
  onAddFiles,
  onCheckoutOffline,
  }: {
    rows: P4Record[];
    loading: boolean;
    client: string; // resets the per-CL cache when the workspace changes
    refreshKey: number; // bumps when pending data changes → refetch open CLs' files
    reviews: Record<string, ReviewInfo | null>; // change → Swarm review status
    offline: P4Record[]; // files changed on disk but not open in any changelist
    offlineScanning: boolean; // an offline-change scan is in progress
    offlineScannedAt: number | null; // when the last scan completed (freshness)
    offlineCached: boolean; // false = never scanned (vs a cached empty result)
    onOfflineDiff: (depotFile: string) => Promise<string>; // forced local-vs-server diff
    onOpenOfflineDiff: (depotFile: string) => void; // open the offline diff externally
    needsResolve: (depotFile: string) => boolean; // p4 is holding a resolve on it
    // Open for edit but identical to the depot: a checkout with nothing in it.
    isUnchanged: (depotFile: string) => boolean;
    // The depot path differing from this one only in case, if there is one.
    caseTwin: (depotFile: string) => string;
    contextChange: string; // the changelist whose context menu is open (highlight it)
    onLocalFiles: (change: string) => Promise<P4Record[]>; // opened (workspace) files
    // cached opened/shelved files (all cache layers, resolves in ~ms);
    // undefined = never fetched (loading)
    onLocalFilesCached: (change: string) => Promise<P4Record[] | undefined>;
    onShelvedFiles: (change: string) => Promise<P4Record[]>; // shelved files
    onShelvedFilesCached: (change: string) => Promise<P4Record[] | undefined>;
    onLocalDiff: (depotFile: string) => Promise<string>; // local vs server
    onShelvedDiff: (depotFile: string, rev: number, change: string) => Promise<string>;
    onOpenLocalDiff: (depotFile: string) => void;
    onOpenShelvedDiff: (depotFile: string, rev: number, change: string) => void;
    onContext: (cl: P4Record, e: MouseEvent) => void; // right-click a changelist
    // right-click a file → (file, change, event, selected depot files)
    onFileContext: (file: P4Record, change: string, e: MouseEvent, files: string[]) => void;
    // right-click a shelved file; `files` is the shelved selection it belongs to
    onShelvedContext?: (file: P4Record, change: string, e: MouseEvent, files: string[]) => void;
    // right-click an offline file → (file, event, selected depot files)
    onOfflineContext?: (file: P4Record, e: MouseEvent, files: string[]) => void;
    onMoveFile: (files: string[], toChange: string) => void; // drag files onto another CL
  // Files dropped from the OS onto a changelist, as local paths.
  onAddFiles: (files: string[], change: string) => void;
  // Offline files dropped on a changelist: opened there as edit/add/delete.
  onCheckoutOffline: (files: string[], change: string) => void;
  } = $props();

  // Multi-select of local (opened) AND offline files via click / Ctrl+click /
  // Shift+click — one selection set, keyed by depot path.
  let selected = $state<Set<string>>(new Set());
  let anchor: string | null = null;
  // Selectable files in render order (open changelists, then the open Offline
  // section), for Shift-range.
  const orderedFiles = $derived.by(() => {
    const out: string[] = [];
    for (const r of rows) {
      const s = cls[r.change];
      if (s?.open) for (const f of localOf(String(r.change))) if (f.depotFile) out.push(f.depotFile);
    }
    if (offlineOpen) for (const f of offline) if (f.depotFile) out.push(f.depotFile);
    return out;
  });
  function clickFile(file: string, e: MouseEvent | KeyboardEvent) {
    clearShelved();
    if (e.shiftKey && anchor) {
      const a = orderedFiles.indexOf(anchor);
      const b = orderedFiles.indexOf(file);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        selected = new Set(orderedFiles.slice(lo, hi + 1));
      }
    } else if (e.ctrlKey || e.metaKey) {
      const n = new Set(selected);
      if (n.has(file)) n.delete(file);
      else n.add(file);
      selected = n;
      anchor = file;
    } else {
      selected = new Set([file]);
      anchor = file;
    }
  }
  function clearSelection() {
    selected = new Set();
    anchor = null;
    clearShelved();
  }

  // --- shelved selection -----------------------------------------------------
  // Kept apart from the opened-file selection: the same path can be open AND
  // shelved in one changelist, and the actions differ completely (revert a file
  // vs remove its shelved copy). Scoped to ONE shelf, because shelve and
  // unshelve are per-changelist — clicking into another changelist's shelf
  // starts a new selection there rather than building a set no action can take.
  let shelvedOf = $state(""); // which changelist's shelf the selection is in
  let shelvedSel = $state<Set<string>>(new Set());
  let shelvedAnchor: string | null = null;
  // Only one of the two selections shows at a time.
  function clearShelved() {
    shelvedOf = "";
    shelvedSel = new Set();
    shelvedAnchor = null;
  }

  /** The shelved rows of `change`, in display order — the range a shift-click
   *  spans. */
  function shelvedOrder(change: string): string[] {
    return (cls[change]?.shelved ?? []).map((f) => String(f.depotFile));
  }
  function clickShelved(change: string, file: string, e: MouseEvent | KeyboardEvent) {
    selected = new Set();
    anchor = null;
    if (change !== shelvedOf) {
      // A different shelf: start over there.
      shelvedOf = change;
      shelvedSel = new Set([file]);
      shelvedAnchor = file;
      return;
    }
    const order = shelvedOrder(change);
    if (e.shiftKey && shelvedAnchor) {
      const a = order.indexOf(shelvedAnchor);
      const b = order.indexOf(file);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        shelvedSel = new Set(order.slice(lo, hi + 1));
      }
    } else if (e.ctrlKey || e.metaKey) {
      const n = new Set(shelvedSel);
      if (n.has(file)) n.delete(file);
      else n.add(file);
      shelvedSel = n;
      shelvedAnchor = file;
    } else {
      shelvedSel = new Set([file]);
      shelvedAnchor = file;
    }
  }

  // Rubber-band (marquee) selection: drag over empty space to box-select local
  // file rows. Rows carry data-file; hit-testing is done in viewport (client)
  // coords so it works regardless of scroll.
  let bodyEl: HTMLDivElement;
  let marquee = $state<{ left: number; top: number; width: number; height: number } | null>(null);
  let marqStart: { x: number; y: number } | null = null;
  let marqBase: Set<string> = new Set(); // selection to preserve when Ctrl-adding

  function bodyMouseDown(e: MouseEvent) {
    // Only from empty space (not a row/button, which are child targets) and LMB.
    if (e.button !== 0 || e.target !== e.currentTarget) return;
    e.preventDefault();
    const additive = e.ctrlKey || e.metaKey;
    marqStart = { x: e.clientX, y: e.clientY };
    marqBase = additive ? new Set(selected) : new Set();
    if (!additive) clearSelection();
    else clearShelved();
    window.addEventListener("mousemove", bodyMouseMove);
    window.addEventListener("mouseup", bodyMouseUp);
  }
  function bodyMouseMove(e: MouseEvent) {
    if (!marqStart) return;
    const r = bodyEl.getBoundingClientRect();
    const cx = Math.max(r.left, Math.min(e.clientX, r.right));
    const cy = Math.max(r.top, Math.min(e.clientY, r.bottom));
    const x0 = Math.min(marqStart.x, cx),
      x1 = Math.max(marqStart.x, cx);
    const y0 = Math.min(marqStart.y, cy),
      y1 = Math.max(marqStart.y, cy);
    marquee = { left: x0, top: y0, width: x1 - x0, height: y1 - y0 };
    const next = new Set(marqBase);
    for (const el of bodyEl.querySelectorAll<HTMLElement>("[data-file]")) {
      const b = el.getBoundingClientRect();
      if (b.bottom >= y0 && b.top <= y1) next.add(el.dataset.file!);
    }
    selected = next;
  }
  function bodyMouseUp() {
    marqStart = null;
    marquee = null;
    window.removeEventListener("mousemove", bodyMouseMove);
    window.removeEventListener("mouseup", bodyMouseUp);
  }

  // --- moving a file to another changelist by dragging -------------------------
  // Mouse events, deliberately NOT the HTML5 drag API. A native drag hands the
  // mouse to the OS for its duration, and the webview delivers no input until
  // the system reports that the drag ended; when that report goes missing the
  // window is deaf to mouse AND keyboard while it carries on painting and
  // polling. That is not a theory — it is what the frozen v0.58.0 instance
  // measured as: message loop idle in GetMessageW, renderer still running its
  // 20s poll on time, every window answering, and the dragged rows still dimmed
  // because `dragend` never arrived either. The flag that gates input lives in
  // the webview's browser process, so nothing the page can do will clear it.
  // A drag made of mousedown/mousemove/mouseup never opens that gate.
  let drag = $state<{ files: string[]; from: string } | null>(null);
  let dragOver = $state<string | null>(null); // CL currently hovered as a drop target
  let dragPos = $state<{ x: number; y: number } | null>(null); // the ghost follows the cursor
  let pressed: { x: number; y: number; file: string; change: string } | null = null;
  const OFFLINE = "@offline"; // drag origin of an Offline row; no changelist has this name
  const DRAG_SLOP = 4; // px before a press counts as a drag, so a click stays a click
  const DRAG_EDGE = 26; // px from the list edge that scrolls while dragging
  let edgeTimer: number | null = null;
  let edgeDir = 0;

  function rowMouseDown(file: string, change: string, e: MouseEvent) {
    if (e.button !== 0) return;
    pressed = { x: e.clientX, y: e.clientY, file, change };
    window.addEventListener("mousemove", dragMove);
    window.addEventListener("mouseup", dragUp);
    window.addEventListener("keydown", dragKey, true);
    window.addEventListener("blur", cancelDrag);
  }

  /** The changelist section at a viewport point, whatever is being dragged. */
  function sectionAt(x: number, y: number): string | null {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    return el?.closest<HTMLElement>(".clsec")?.dataset.change ?? null;
  }

  /** The changelist under a point, if these files can actually go there. */
  function dropTarget(x: number, y: number): string | null {
    const to = sectionAt(x, y);
    return to && to !== drag?.from ? to : null;
  }

  // --- files dropped from the OS (Explorer) ------------------------------------
  // `p4 add` had one home, the Browse tab's context menu, and nothing surfaces a
  // new file on its own — the offline scan leaves out reconcile's `-a`, which is
  // 14x slower and mostly finds build output. Dropping the file on the
  // changelist it belongs in is the gesture people try first.
  //
  // This is Tauri's OS drag-drop handler, which used to be disabled app-wide
  // because it swallowed the HTML5 drag this list once used to move files
  // between changelists. That drag is mouse events now, so the handler is free.
  let osDropOver = $state<string | null>(null);
  $effect(() => {
    let stop: (() => void) | null = null;
    let gone = false;
    void (async () => {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      const un = await getCurrentWebview().onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === "leave") {
          osDropOver = null;
          return;
        }
        // The OS reports PHYSICAL pixels; the DOM hit test wants CSS ones.
        const ratio = window.devicePixelRatio || 1;
        const change = sectionAt(p.position.x / ratio, p.position.y / ratio);
        if (p.type === "drop") {
          osDropOver = null;
          if (change && p.paths.length) onAddFiles(p.paths, change);
        } else {
          osDropOver = change; // enter / over
        }
      });
      // Unmounted while the listener was still being registered.
      if (gone) un();
      else stop = un;
    })();
    return () => {
      gone = true;
      stop?.();
    };
  });

  function dragMove(e: MouseEvent) {
    if (pressed && !drag) {
      if (Math.abs(e.clientX - pressed.x) < DRAG_SLOP && Math.abs(e.clientY - pressed.y) < DRAG_SLOP)
        return;
      // Dragging a row that is part of the selection drags the SELECTION;
      // grabbing an unselected row drags (and selects) just that one, which is
      // what makes a stray drag predictable.
      let files: string[];
      if (selected.has(pressed.file)) {
        // Offline and opened files go to a changelist by different commands,
        // so a drag carries only the rows of the kind it was started on.
        const offlineKeys = new Set(offline.filter((f) => !f.desync).map((f) => f.depotFile ?? ""));
        const fromOffline = pressed.change === OFFLINE;
        files = [...selected].filter((f) => offlineKeys.has(f) === fromOffline);
      } else {
        files = [pressed.file];
        selected = new Set(files);
        anchor = pressed.file;
      }
      drag = { files, from: pressed.change };
    }
    if (!drag) return;
    e.preventDefault(); // no text selection dragged along with it
    dragPos = { x: e.clientX, y: e.clientY };
    dragOver = dropTarget(e.clientX, e.clientY);
    edgeScroll(e.clientY);
  }

  /** Keep scrolling while the cursor rests near the top or bottom of the list,
   *  re-testing the target as changelists move under a still cursor. */
  function edgeScroll(y: number) {
    const r = bodyEl.getBoundingClientRect();
    edgeDir = y < r.top + DRAG_EDGE ? -1 : y > r.bottom - DRAG_EDGE ? 1 : 0;
    if (!edgeDir) return stopEdge();
    if (edgeTimer != null) return;
    edgeTimer = window.setInterval(() => {
      bodyEl.scrollTop += edgeDir * 12;
      if (dragPos) dragOver = dropTarget(dragPos.x, dragPos.y);
    }, 16);
  }
  function stopEdge() {
    if (edgeTimer != null) clearInterval(edgeTimer);
    edgeTimer = null;
  }

  function dragUp() {
    const d = drag;
    const to = dragOver;
    endDrag();
    if (!d) return;
    if (to && d.from === OFFLINE) onCheckoutOffline(d.files, to);
    else if (to && to !== d.from) moveFiles(d.files, d.from, to);
    swallowNextClick();
  }
  function dragKey(e: KeyboardEvent) {
    if (e.key === "Escape") cancelDrag();
  }
  function cancelDrag() {
    const was = !!drag;
    endDrag();
    if (was) swallowNextClick();
  }

  /** The press that began a drag must not also land as a click and collapse the
   *  selection to the one row it started from. The timeout is the release: a
   *  drag that ended without a click (mouseup outside the window) would
   *  otherwise leave the swallower armed for the next real one. */
  function swallowNextClick() {
    const eat = (e: MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
      window.removeEventListener("click", eat, true);
    };
    window.addEventListener("click", eat, true);
    setTimeout(() => window.removeEventListener("click", eat, true), 0);
  }

  /** Every exit goes through here. A drag left half-torn-down is what dimmed
   *  rows and a stranded ghost look like, so there is exactly one way out. */
  function endDrag() {
    pressed = null;
    drag = null;
    dragOver = null;
    dragPos = null;
    stopEdge();
    window.removeEventListener("mousemove", dragMove);
    window.removeEventListener("mouseup", dragUp);
    window.removeEventListener("keydown", dragKey, true);
    window.removeEventListener("blur", cancelDrag);
  }
  // Unmounting mid-drag would strand those listeners on window.
  $effect(() => endDrag);

  type CL = {
    open: boolean;
    loading: boolean;
    local: P4Record[];
    shelved: P4Record[];
    shelvedOpen: boolean;
  };
  let cls = $state<Record<string, CL>>({});

  // WHICH files the UI is pretending are gone belongs to the store, not to this
  // component: the guess has to outlive the tab. It used to live here, and
  // leaving the Pending tab destroyed it — the refetch on the way back asked p4
  // while the command was still running, p4 truthfully said the files were still
  // open, and the rows came back as though nothing had been asked for.

  /** The depot paths a changelist is currently showing. The store's caches can be
   *  cold (a fresh boot reads them from SQLite asynchronously) while these rows
   *  are already on screen, so a changelist-wide action asks the list rather than
   *  the cache — otherwise it optimistically removes nothing. */
  export function rowsOf(change: string): string[] {
    return localOf(change).map((f) => String(f.depotFile));
  }

  /** A changelist's rows, minus anything being optimistically removed. */
  function localOf(change: string): P4Record[] {
    const list = cls[change]?.local ?? [];
    if (!pending.hiddenCount) return list;
    return list.filter((f) => !pending.isHidden(String(f.depotFile)));
  }

  // Per-file inline diff, keyed by "<change>|<kind>|<depotFile>".
  let fdiff = $state<Record<string, { open: boolean; loading: boolean; text: string }>>({});

  // Stale-while-revalidate: keep any existing files visible during a refetch so
  // a refresh (e.g. after moving a file) doesn't flash "Loading…".
  async function loadCL(change: string) {
    const prev = cls[change];
    // Paint the cached opened + shelved files first (so an expanded CL isn't
    // empty — or flashing the empty state — while p4 runs); the fetch reconciles.
    // The cache read is async because it falls through to SQLite (localStorage
    // is a bounded mirror and evicts), but it resolves in ~ms — not p4 time.
    // `undefined` from the cache means NEVER fetched (show loading); `[]` means
    // fetched-and-empty (a genuine empty CL — render it empty, no loading flash).
    if (!prev) {
      cls[change] = { open: true, loading: true, local: [], shelved: [], shelvedOpen: false };
    }
    const [cachedLocal, cachedShelved] = prev
      ? [prev.local, prev.shelved]
      : await Promise.all([onLocalFilesCached(change), onShelvedFilesCached(change)]);
    const known = cachedLocal !== undefined || cachedShelved !== undefined;
    cls[change] = {
      open: cls[change]?.open ?? true,
      // Spinner only when nothing is known yet — not for a cached empty CL.
      loading: !prev && !known,
      local: cachedLocal ?? [],
      shelved: cachedShelved ?? [],
      shelvedOpen: cls[change]?.shelvedOpen ?? false,
    };
    const [local, shelved] = await Promise.all([onLocalFiles(change), onShelvedFiles(change)]);
    const local2 = local.filter((f) => f.depotFile);
    const shelved2 = shelved.filter((f) => f.depotFile);
    pending.reconcileHidden(change, local2);
    cls[change] = {
      open: cls[change]?.open ?? true,
      loading: false,
      local: local2,
      shelved: shelved2,
      shelvedOpen: cls[change]?.shelvedOpen ?? false,
    };
  }

  // Optimistic move: reflect the move in the UI immediately (we already have the
  // file record), then fire the p4 command. The reload it triggers reconciles —
  // and rolls back — once p4 answers, so a failed move snaps back on its own.
  // Exported so the right-click "Move to changelist" menu shares this one path.
  /** The selected depot files, for the window's keyboard shortcuts. */
  export function selection(): string[] {
    return [...selected];
  }
  /** The changelist the selection sits in ("" when nothing is selected, or the
   *  selection spans several). A shortcut that acts on a changelist needs one
   *  unambiguous answer. */
  export function selectedChange(): string {
    const owners = new Set<string>();
    for (const [change, cl] of Object.entries(cls)) {
      for (const f of localOf(change)) if (selected.has(String(f.depotFile))) owners.add(change);
    }
    return owners.size === 1 ? [...owners][0] : "";
  }

  /** Move files between changelists, updating the expanded lists at once so the
   *  rows jump immediately; the reload that follows reconciles. */
  export function moveFiles(files: string[], from: string, to: string) {
    const gone = new Set(files);
    const src = cls[from];
    const recs = localOf(from).filter((f) => gone.has(String(f.depotFile)));
    if (src && recs.length) {
      cls[from] = { ...src, local: src.local.filter((f) => !gone.has(String(f.depotFile))) };
      const dst = cls[to];
      if (dst) cls[to] = { ...dst, local: [...dst.local, ...recs.map((r) => ({ ...r }))] };
    }
    onMoveFile(files, to);
  }
  /** One file — the context menu's "Move to changelist" for a single row. */
  export function moveFile(file: string, from: string, to: string) {
    moveFiles([file], from, to);
  }

  function toggleCL(change: string) {
    const cur = cls[change];
    if (!cur) {
      loadCL(change);
      return;
    }
    cls[change] = { ...cur, open: !cur.open };
  }
  function toggleShelved(change: string) {
    const cur = cls[change];
    if (cur) cls[change] = { ...cur, shelvedOpen: !cur.shelvedOpen };
  }

  // Expand every changelist by default. Reset the cache when the workspace
  // changes — CL keys like "default" are reused across workspaces. When
  // refreshKey bumps (a pending mutation reloaded the list), refetch the files
  // of every already-open changelist so moved/reverted files show immediately.
  let lastClient = "";
  let lastKey = -1;
  $effect(() => {
    const key = refreshKey;
    if (client !== lastClient) {
      lastClient = client;
      cls = {};
      pending.clearHidden();
      fdiff = {};
      selected = new Set();
      anchor = null;
      clearShelved();
    }
    const forced = key !== lastKey;
    lastKey = key;
    for (const r of rows) {
      if (!cls[r.change]) loadCL(r.change);
      else if (forced && cls[r.change].open) loadCL(r.change);
    }
  });

  async function toggleFileDiff(change: string, kind: "local" | "shelved", f: P4Record) {
    const key = `${change}|${kind}|${f.depotFile}`;
    const cur = fdiff[key];
    if (cur?.open) {
      fdiff[key] = { ...cur, open: false };
      return;
    }
    if (cur && !cur.loading) {
      fdiff[key] = { ...cur, open: true };
      return;
    }
    fdiff[key] = { open: true, loading: true, text: "" };
    const text =
      kind === "local"
        ? await onLocalDiff(f.depotFile)
        : await onShelvedDiff(f.depotFile, Number(f.rev), change);
    fdiff[key] = { open: true, loading: false, text };
  }
  function openExt(change: string, kind: "local" | "shelved", f: P4Record) {
    if (kind === "local") onOpenLocalDiff(f.depotFile);
    else onOpenShelvedDiff(f.depotFile, Number(f.rev), change);
  }
  // Inline diff for offline (unopened) files — forced local-vs-server diff.
  let offlineDiffs = $state<Record<string, { open: boolean; loading: boolean; text: string }>>({});
  async function toggleOfflineDiff(f: P4Record) {
    const key = f.depotFile ?? f.clientFile ?? "";
    const cur = offlineDiffs[key];
    if (cur?.open) {
      offlineDiffs[key] = { ...cur, open: false };
      return;
    }
    if (cur && !cur.loading) {
      offlineDiffs[key] = { ...cur, open: true };
      return;
    }
    offlineDiffs[key] = { open: true, loading: true, text: "" };
    const text = await onOfflineDiff(f.depotFile ?? "");
    offlineDiffs[key] = { open: true, loading: false, text };
  }

  let offlineOpen = $state(true); // the "Offline changes" group is expanded
</script>

<div class="panel">
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="scroll body"
    bind:this={bodyEl}
    onmousedown={bodyMouseDown}
    onkeydown={(e) => e.key === "Escape" && clearSelection()}
  >
    {#if loading}
      <div class="msg dim">Loading…</div>
    {:else if rows.length === 0}
      <div class="msg dim">{client ? "No pending changelists." : "Select a workspace to browse."}</div>
    {:else}
      {#each rows as r (r.change)}
        {@const s = cls[r.change]}
        {@const rv = reviews[r.change]}
        {@const shown = localOf(String(r.change))}
        {@const empty = !!s && !s.loading && shown.length === 0 && s.shelved.length === 0}
        {@const provisional = isProvisionalChange(String(r.change))}
        <!-- Section wrapper = the sticky header's containing block, so the pinned
             CL row is pushed out by its own section's end (clean hand-off to the
             next CL) instead of being painted over mid-overlap. -->
        <!-- The drop target is the whole SECTION — title row and file list
             alike. Aiming at the title alone meant an expanded changelist was
             mostly a dead zone, and the obvious place to drop a file is among the
             files it will join. -->
        <!-- data-change is how a drag hit-tests this section: the drop target
             is read from the element under the cursor, so the section carries
             its own identity instead of every row handling drag events. -->
        <div
          class="clsec"
          data-change={String(r.change)}
          class:dropinto={dragOver === String(r.change) || osDropOver === String(r.change)}
        >
        <!-- A changelist p4 has not named yet: shown so the move is visible at
             once, but it answers to nothing — every action needs the number,
             and the reload replaces this row with the real one within moments. -->
        <button
          class="cl"
          class:contextsel={contextChange === r.change}
          class:provisional
          onclick={() => !provisional && toggleCL(r.change)}
          oncontextmenu={(e) => (provisional ? e.preventDefault() : onContext(r, e))}
        >
          <span class="tw">{empty || provisional ? "" : s?.open ? "▾" : "▸"}</span>
          <span class="cnum mono">
            {r.change === "default" ? "Default" : provisional ? "@…" : "@" + r.change}
          </span>
          <span class="desc" title={r.desc}>
            {r.change === "default" ? "" : firstLine(r.desc) || "(no description)"}
          </span>
          {#if rv}
            <span
              class="review rv-{rv.state}"
              title={"Swarm review" + (rv.id ? " #" + rv.id : "") + ": " + rv.stateLabel}
            >
              {rv.stateLabel}
            </span>
            {@const cm = pending.commentsOf(String(r.change))}
            {#if cm.threads || cm.unread}
              <span
                class="cmts"
                role="button"
                tabindex="-1"
                onkeydown={(e) => e.key === "Enter" && void pending.openComments(String(r.change))}
                class:unread={cm.unread > 0}
                title={(cm.unread ? `${cm.unread} new comment${cm.unread > 1 ? "s" : ""}. ` : "") +
                  `${cm.threads} open thread${cm.threads === 1 ? "" : "s"}. Click to open the review's comments.`}
                onclick={(e) => {
                  e.stopPropagation();
                  void pending.openComments(String(r.change));
                }}
              >
                💬 {cm.unread ? `${cm.unread} new` : cm.threads}
              </span>
            {/if}
          {/if}
          <span class="user dim">{r.user}</span>
          <span class="date dim">{fmtTime(r.time)}</span>
        </button>
        {#if s?.open && !empty}
          {#if s.loading}
            <div class="finfo dim">Loading files…</div>
          {:else}
            {#if s.shelved.length}
              <!-- Same sticky treatment as the CL header: pinned just below it
                   (top = CL header height), bounded by its own section. -->
              <div class="shsec">
                <button class="subfolder" onclick={() => toggleShelved(r.change)}>
                  <span class="tw">{s.shelvedOpen ? "▾" : "▸"}</span>
                  <span class="ic">📁</span> Shelved <span class="dim">({s.shelved.length})</span>
                </button>
                {#if s.shelvedOpen}
                  {#each s.shelved as f (f.depotFile)}
                    {@render fileRow(f, r.change, "shelved", 2)}
                  {/each}
                {/if}
              </div>
            {/if}
            {#each shown as f (f.depotFile)}
              {@render fileRow(f, r.change, "local", 1)}
            {/each}
          {/if}
        {/if}
        </div>
      {/each}

      <!-- Always present, so a rescan (every refresh) can't make the section pop
           in and out. "scanning" shows only when nothing is cached yet: an empty
           result is a real answer (zero offline files), not a loading state. -->
      <div class="clsec">
        <button class="cl offlinehdr" onclick={() => (offlineOpen = !offlineOpen)}>
          <span class="tw">{offlineOpen ? "▾" : "▸"}</span>
          <span class="cnum mono">Offline</span>
          <span class="desc">modified on disk, not checked out</span>
          <!-- Freshness: this list is a cached scan result — make its age visible. -->
          <span class="date dim">
            {!offlineCached
              ? offlineScanning
                ? "scanning…"
                : "not scanned yet"
              : offlineScannedAt
                ? "scanned " +
                  new Date(offlineScannedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                : "cached"}
          </span>
          <span class="user dim">{offlineCached ? offline.length : ""}</span>
        </button>
        {#if offlineOpen}
          {#if !offlineCached}
            <div class="finfo dim">{offlineScanning ? "Scanning…" : "Not scanned yet."}</div>
          {:else if offline.length === 0}
            <div class="finfo dim">No offline changes.</div>
          {:else}
            {#each offline as f (f.clientFile ?? f.depotFile)}
              {@const key = f.depotFile ?? f.clientFile ?? ""}
              {@const od = offlineDiffs[key]}
              {@const sp = splitPath(f.depotFile ?? f.clientFile ?? "")}
              <!-- svelte-ignore a11y_no_static_element_interactions a11y_click_events_have_key_events -->
              <div
                class="frow mono"
                data-file={f.depotFile}
                class:selected={!!f.depotFile && selected.has(f.depotFile)}
                class:candrag={!!f.depotFile && !f.desync}
                class:dragging={!!f.depotFile && drag?.files.includes(f.depotFile)}
                style="padding-left:20px"
                onmousedown={(e) => f.depotFile && !f.desync && rowMouseDown(f.depotFile, OFFLINE, e)}
                title={f.desync
                  ? "Not a local edit: the file matches the latest revision but the sync record is behind (interrupted sync). Right-click → Repair sync record.\n" +
                    (f.clientFile ?? f.depotFile ?? "")
                  : "Double-click to open in external diff. Drag onto a changelist to open it there.\n" +
                    (f.clientFile ?? f.depotFile ?? "")}
                onclick={(e) => f.depotFile && clickFile(f.depotFile, e)}
                onkeydown={(e) => {
                  if (f.depotFile && (e.key === "Enter" || e.key === " ")) {
                    e.preventDefault();
                    clickFile(f.depotFile, e);
                  }
                }}
                ondblclick={() => onOpenOfflineDiff(f.depotFile ?? "")}
                oncontextmenu={(e) => {
                  if (onOfflineContext) {
                    e.preventDefault();
                    // Right-click selects the item (unless already in the selection).
                    if (f.depotFile && !selected.has(f.depotFile)) {
                      selected = new Set([f.depotFile]);
                      anchor = f.depotFile;
                      clearShelved();
                    }
                    onOfflineContext(f, e, [...selected]);
                  }
                }}
              >
                <button class="fchev" title="Show diff" onclick={() => toggleOfflineDiff(f)}>
                  {od?.open ? "▾" : "▸"}
                </button>
                {#if f.desync}
                  <span class="act act-desync">desync</span>
                {:else}
                  <!-- `reason` is set for rows a sync could not write (see
                       p4_sync_blockers): the state is the status, and the
                       explanation travels with it. -->
                  <span class="act act-{f.action}" title={String(f.reason ?? "")}
                    >{f.action ?? ""}</span
                  >
                {/if}
                <span class="fpath"><span class="pfile">{sp.name}</span><span class="pdir dim">{sp.dir}</span></span>
                {#if f.lockedBy}
                  <!-- p4 will refuse to check this out until the holder lets go;
                       the edit itself is here on disk like any other. -->
                  <span class="clash" title={String(f.reason ?? "")}>locked by {f.lockedBy}</span>
                {/if}
                {#if caseTwin(f.depotFile ?? "")}
                  <!-- Why this row keeps coming back however often it is reverted. -->
                  <span
                    class="clash"
                    title={`Also in the depot as:\n${caseTwin(f.depotFile ?? "")}\n\nTwo paths differing only in case are ONE file on Windows, so whichever you restore leaves the other looking modified — a revert just moves the difference to the twin. Only renaming one of the two paths in the depot settles it.`}
                    >case clash</span
                  >
                {/if}
              </div>
              {#if od?.open}
                {#if od.loading}
                  <div class="finfo dim" style="padding-left:36px">Loading diff…</div>
                {:else if !od.text.trim()}
                  <div class="finfo dim" style="padding-left:36px">No diff (identical, or file gone).</div>
                {:else}
                  <DiffView text={od.text} />
                {/if}
              {/if}
            {/each}
          {/if}
        {/if}
      </div>
    {/if}
  </div>
  {#if drag && dragPos}
    <div class="dragghost mono" style="left:{dragPos.x + 14}px;top:{dragPos.y + 12}px">
      {drag.files.length === 1 ? splitPath(drag.files[0]).name : `${drag.files.length} files`}
    </div>
  {/if}
  {#if marquee}
    <div
      class="marquee"
      style="left:{marquee.left}px;top:{marquee.top}px;width:{marquee.width}px;height:{marquee.height}px"
    ></div>
  {/if}
</div>

{#snippet fileRow(f: P4Record, change: string, kind: "local" | "shelved", depth: number)}
  {@const key = `${change}|${kind}|${f.depotFile}`}
  {@const fd = fdiff[key]}
  {@const sp = splitPath(f.depotFile)}
  <!-- svelte-ignore a11y_no_static_element_interactions a11y_click_events_have_key_events -->
  <div
    class="frow mono"
    data-file={kind === "local" ? f.depotFile : undefined}
    class:dragging={drag?.files.includes(f.depotFile)}
    class:candrag={kind === "local"}
    class:selected={kind === "local"
      ? selected.has(f.depotFile)
      : shelvedOf === change && shelvedSel.has(f.depotFile)}
    style="padding-left:{depth * 16 + 4}px"
    title={"Double-click to open in external diff\n" + f.depotFile}
    onmousedown={(e) => {
      if (kind === "local") rowMouseDown(f.depotFile, String(change), e);
    }}
    onclick={(e) =>
      kind === "local" ? clickFile(f.depotFile, e) : clickShelved(change, f.depotFile, e)}
    onkeydown={(e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      if (kind === "local") clickFile(f.depotFile, e);
      else clickShelved(change, f.depotFile, e);
    }}
    ondblclick={() => openExt(change, kind, f)}
    oncontextmenu={(e) => {
      if (kind === "local") {
        e.preventDefault();
        // Right-click selects the item (unless it's already in the selection).
        if (!selected.has(f.depotFile)) {
          selected = new Set([f.depotFile]);
          anchor = f.depotFile;
          clearShelved();
        }
        onFileContext(f, change, e, [...selected]);
      } else if (onShelvedContext) {
        e.preventDefault();
        // Right-click selects the row unless it is already in the selection —
        // same rule as the opened files, so a menu never acts on something
        // invisible.
        if (shelvedOf !== change || !shelvedSel.has(f.depotFile)) {
          shelvedOf = change;
          shelvedSel = new Set([f.depotFile]);
          shelvedAnchor = f.depotFile;
          selected = new Set();
          anchor = null;
        }
        onShelvedContext(f, change, e, [...shelvedSel]);
      }
    }}
  >
    <button
      class="fchev"
      title="Show diff"
      onclick={(e) => {
        e.stopPropagation();
        toggleFileDiff(change, kind, f);
      }}
      ondblclick={(e) => e.stopPropagation()}
    >
      {fd?.open ? "▾" : "▸"}
    </button>
    <!-- `p4 diff -sr`: open for edit and byte-identical to the depot, so there is
         nothing in it to submit. Its own status rather than a note beside "edit",
         because that is what it is — and a status is where the eye already looks
         to see what a row will do on submit.
         "writable" rather than "unchanged": the checkout is what the file HAS
         (it is checked out and writable), while having no changes is only true
         until the next keystroke. A status should not read as a verdict. -->
    {#if kind === "local" && isUnchanged(f.depotFile)}
      <span
        class="act act-unchanged"
        title="Checked out and writable, but still identical to the depot revision — nothing to submit yet. Reverting it loses nothing."
      >writable</span>
    {:else}
      <span class="act act-{f.action}">{f.action ?? ""}</span>
    {/if}
    <span class="fpath"><span class="pfile">{sp.name}</span><span class="pdir dim">{sp.dir}</span></span>
    {#if pending.fileThreads(change, String(f.depotFile))}
      {@const ft = pending.fileThreads(change, String(f.depotFile))}
      <span class="fcmts" title="{ft} open review thread{ft === 1 ? '' : 's'} on this file. Double-click a shelved file to see them on its lines.">💬 {ft}</span>
    {/if}
    {#if kind === "local" && needsResolve(f.depotFile)}
      <span class="unres">needs resolve</span>
    {/if}
    <!-- Open in p4, but the working file is gone. p4 keeps the pending
         operation regardless, so the whole changelist fails at submit; this is
         the only place it shows before then. -->
    {#if kind === "local" && f.missing}
      <span class="gone" title="Opened for {f.action ?? 'change'}, but there is no file at {f.localFile}. The submit will fail until it is restored or reverted.">
        missing on disk
      </span>
    {/if}
    <span class="ftype dim" title={describeFileType(String(f.type ?? ""))}>{f.type ?? ""}</span>
  </div>
  {#if fd?.open}
    {#if fd.loading}
      <div class="finfo dim" style="padding-left:{depth * 16 + 20}px">Loading diff…</div>
    {:else if !fd.text.trim()}
      <div class="finfo dim" style="padding-left:{depth * 16 + 20}px">
        No textual diff (added, binary, or identical).
      </div>
    {:else}
      <DiffView text={fd.text} />
    {/if}
  {/if}
{/snippet}

<style>
  .panel {
    display: flex;
    flex-direction: column;
    height: 100%;
    background: var(--bg-panel);
  }
  .body {
    flex: 1;
    /* Bottom only: top padding on a scroller leaves a band above a top:0 sticky
       header — the header stops at the content edge, so rows scroll visibly
       through it. That band was the few-pixel gap under the tab bar. */
    padding: 0 0 2px;
  }
  .marquee {
    position: fixed;
    z-index: 50;
    pointer-events: none;
    border: 1px solid var(--accent);
    background: var(--bg-sel);
    opacity: 0.35;
  }
  .cl {
    display: flex;
    /* center + fixed line box so the async review pill (see .review) fits inside
       the line and its arrival doesn't change the row height. */
    align-items: center;
    line-height: 18px;
    gap: 6px;
    width: 100%;
    text-align: left;
    border: none;
    /* Sticky: the owning changelist stays pinned at the top while its (long) file
       list scrolls, so files are always attributable; the next CL row slides in
       over it. Needs the opaque background (was none). */
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--bg-panel);
    border-radius: 0;
    padding: 4px 10px;
    font-size: 12px;
    color: var(--text);
    white-space: nowrap;
    cursor: pointer;
    border-bottom: 1px solid var(--border);
    user-select: none;
  }
  .cl:hover {
    background: var(--bg-hover);
  }
  .clsec.dropinto {
    background: var(--bg-sel);
    outline: 1px dashed var(--accent);
    outline-offset: -2px;
  }
  .tw {
    flex: none;
    width: 12px;
    color: var(--text-dim);
    font-size: 10px;
  }
  .cnum {
    flex: none;
    font-weight: 600;
  }
  .desc {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .user,
  .date {
    flex: none;
    font-size: 11px;
  }
  .review {
    flex: none;
    font-size: 10px;
    font-weight: 600;
    /* total height = 16 (line) + 2 (border) = 18px = the row's line box, so the
       badge sits within the line and never grows the row when it lands. */
    line-height: 16px;
    padding: 0 6px;
    box-sizing: border-box;
    border-radius: 10px;
    border: 1px solid currentColor;
    white-space: nowrap;
    color: var(--text-dim);
  }
  .rv-needsReview {
    color: var(--accent);
  }
  .rv-approved {
    color: var(--have);
  }
  .rv-needsRevision,
  .rv-rejected {
    color: var(--warn);
  }
  .rv-requested,
  .rv-archived {
    color: var(--text-dim);
    font-style: italic;
  }
  .subfolder {
    display: flex;
    align-items: center;
    gap: 5px;
    width: 100%;
    text-align: left;
    border: none;
    /* Sticky under the CL header (top = its 27px: 4+4 padding + 18 line + 1
       border), bounded by .shsec; below the header's z-index so it slides under. */
    position: sticky;
    top: 27px;
    z-index: 1;
    background: var(--bg-panel);
    border-radius: 0;
    padding: 3px 10px 3px 20px;
    font-size: 12px;
    color: var(--text);
    cursor: pointer;
    user-select: none;
  }
  .subfolder:hover {
    background: var(--bg-hover);
  }
  .finfo {
    padding: 3px 10px;
    font-size: 11px;
    font-style: italic;
  }
  .frow {
    display: flex;
    align-items: baseline;
    gap: 5px;
    padding: 2px 10px 2px 4px;
    font-size: 12px;
    white-space: nowrap;
    cursor: default;
    user-select: none;
  }
  .frow:hover {
    background: var(--bg-hover);
  }
  .frow.candrag {
    cursor: grab;
  }
  .frow.candrag:active {
    cursor: grabbing;
  }
  /* Fixed and pointer-events:none: the ghost sits under the cursor, and the
     drop test reads the element under the cursor. */
  .dragghost {
    position: fixed;
    z-index: 60;
    pointer-events: none;
    padding: 1px 7px;
    border: 1px solid var(--accent);
    border-radius: 3px;
    background: var(--bg-sel);
    color: var(--text);
    font-size: 12px;
  }
  .frow.dragging {
    opacity: 0.4;
  }
  .frow.selected {
    background: var(--bg-sel);
  }
  .frow.selected:hover {
    background: var(--bg-sel);
  }
  .cl.contextsel {
    background: var(--bg-sel);
  }
  /* Visibly not-yet-real: it is about to be replaced by the same changelist
     carrying its number. */
  .cl.provisional {
    opacity: 0.6;
    cursor: default;
  }
  .fchev {
    flex: none;
    border: none;
    background: none;
    border-radius: 0;
    padding: 0 2px;
    color: var(--text-dim);
    cursor: pointer;
    font-size: 10px;
    line-height: 1;
  }
  .fchev:hover {
    color: var(--text);
  }
  .act {
    flex: none;
    text-transform: capitalize;
    /* Wide enough for the longest status p4 can report. Measured at the row's
       12px Segoe UI: "Move/Delete" is 68px and "Move/Add" 57px, against the 52px
       that 4rem used to give (the root font is 13px) — both were overflowing into
       the path column on any rename. 5.6rem = 72.8px, ~5px of slack. */
    width: 5.6rem;
  }
  .act-add {
    color: var(--have);
  }
  .act-delete {
    color: var(--warn);
  }
  .act-edit {
    color: var(--accent);
  }
  .act-desync {
    color: var(--text-dim);
    font-style: italic;
  }
  /* Its own hue: add is green, edit is blue, delete is red, and a checkout that
     holds nothing yet is amber. Same size as every other status — "Writable" is
     44px, well inside the column. */
  .act-unchanged,
  /* A file that is writable where a depot revision belongs: same state, same
     colour, whether it turned up in a changelist or blocked a sync. */
  .act-writable {
    color: var(--writable);
  }
  /* Perforce has no record of this file at all — it is why a sync stopped, and
     nothing else in the app can see it. */
  .act-untracked {
    color: var(--warn);
  }
  /* Not a local problem at all: two depot paths differing only in case. Same
     shape as the resolve badge, since both mean "this needs a decision". */
  .clash {
    flex: none;
    font-size: 10px;
    color: var(--warn);
    border: 1px solid currentColor;
    border-radius: 999px;
    padding: 0 6px;
    margin-left: 6px;
  }
  /* Same shape as the resolve badge — both mean "this will not submit as it
     stands" — in the warning colour, since nothing is in conflict. */
  .gone {
    flex: none;
    font-size: 10px;
    color: var(--warn, #e0a33a);
    border: 1px solid currentColor;
    border-radius: 999px;
    padding: 0 6px;
    margin-left: 6px;
  }
  .cmts {
    flex: none;
    font-size: 10px;
    line-height: 16px;
    padding: 0 6px;
    margin-left: 4px;
    box-sizing: border-box;
    border-radius: 10px;
    border: 1px solid var(--border);
    color: var(--text-dim);
    white-space: nowrap;
    cursor: pointer;
  }
  .cmts:hover {
    border-color: var(--accent);
  }
  .cmts.unread {
    font-weight: 700;
    color: var(--bg);
    background: var(--accent);
    border-color: var(--accent);
  }
  .fcmts {
    flex: none;
    font-size: 10px;
    color: var(--text-dim);
    margin-left: 6px;
  }
  .unres {
    flex: none;
    font-size: 10px;
    color: var(--warn);
    border: 1px solid currentColor;
    border-radius: 999px;
    padding: 0 6px;
    margin-left: 6px;
  }
  .fpath {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex: 1;
    min-width: 0;
    overflow: hidden;
  }
  .fpath .pfile {
    flex: none;
    white-space: nowrap;
  }
  .fpath .pdir {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ftype {
    flex: none;
    font-size: 11px;
  }
  .msg {
    padding: 12px;
    font-size: 12px;
  }
</style>
