<script lang="ts">
  //! The diff window: the same layout, palette and editing as the resolve window,
  //! with one reference side instead of two.
  //!
  //! A diff is expressed as the merge model: each run of same / removed / added
  //! lines becomes a region, the right side owns its lines, and a run present on
  //! only one side leaves a void on the other. Alignment is then the same single
  //! arithmetic pass both windows use, and the right side is editable exactly like
  //! a merge result — which is what makes "fix it while you are looking at it"
  //! possible on the workspace file.
  import { onDestroy, onMount, tick } from "svelte";
  import { openInApp } from "$lib/opendiff";
  import { invoke } from "@tauri-apps/api/core";
  import { listen } from "@tauri-apps/api/event";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { diffLines, lineEndings, lineKey, type DiffRow } from "$lib/linediff";
  import { endingLabel, renderLine } from "$lib/invisibles";
  import { watchOccurrences } from "$lib/occurhighlight";
  import FindBar from "$lib/components/FindBar.svelte";
  import {
    findHits,
    rangesByLine,
    selectionTerm,
    sortByRow,
    stepHit,
    type Hit,
  } from "$lib/find";
  import { rowWindow } from "$lib/rowwindow";
  import { cacheGet, cacheSet } from "$lib/store.svelte";
  import { langForFile, openSyntax, type SyntaxSession, type TokenRun } from "$lib/syntax";
  import ApprovalDialog from "$lib/components/ApprovalDialog.svelte";
  import MergeResult from "$lib/components/MergeResult.svelte";
  import CommentThread from "$lib/components/CommentThread.svelte";
  import {
    anchorFor,
    placeComment,
    relocateComment,
    threadsOf,
    type AnchorRow,
    type PaneVersion,
    type Thread,
  } from "$lib/comments";
  import OverviewRuler, { type Mark } from "$lib/components/OverviewRuler.svelte";
  import {
    visualColumn,
    addCursorAtNextMatch,
    addCursorVertical,
    applyBackspace,
    applyCaret,
    applyCollapse,
    applyDelete,
    applyDeleteWord,
    applyEnter,
    applyInsert,
    applyMove,
    applyMoveLines,
    applyRegionLines,
    applyRegionSlice,
    applySelectAll,
    applySelectLine,
    applySelectWord,
    copyText,
    cursorRange,
    focusCursor,
    hasSelection,
    primaryCaret,
    singleCursor,
    docText,
    emptyHistory,
    push,
    redo,
    undo,
    type Caret,
    type DocState,
    type History,
    type MergeAction,
  } from "$lib/mergedoc";
  import {
    p4,
    appLog,
    diffJob,
    emptyConn,
    setClipboard,
    writeLocalFile,
    type Comment,
    type CommentAnchor,
    type CommentTarget,
    type P4Conn,
  } from "$lib/p4";

  // Opened by the Rust `open_diff_window` command with both sides materialized.
  const params = new URLSearchParams(window.location.search);
  const leftPath = params.get("left") ?? "";
  const rightPath = params.get("right") ?? "";
  const leftLabel = params.get("ll") ?? "left";
  const rightLabel = params.get("rl") ?? "right";
  const title = params.get("title") ?? "";
  /** Opened before the sides were ready: a spinner until the diff is loaded into
   *  this window, or the reason it could not be prepared. */
  const waiting = params.get("pending") === "1";
  const waitError = params.get("error") ?? "";
  /** What the waiting window will show: a resolve loads into it too. */
  const waitWhat = params.get("what") === "merge" ? "merge" : "diff";
  /** Only a workspace file can be edited; a printed revision cannot. */
  const editable = params.get("edit") === "1";
  /** Non-empty when the file still owes a resolve, i.e. this diff does NOT show
   *  the depot change that is about to land. Loud on purpose: acting on the diff
   *  in that state is how an incoming change gets deleted by hand. */
  const note = params.get("note") ?? "";

  const LH = 17.4; // one row: 12px * 1.45
  const TOOLBAR = 0; // the diff has no per-region toolbar

  /** One hunk: a run of unchanged rows, or a run of changed ones. */
  interface Block {
    kind: "same" | "change";
    left: string[];
    right: string[];
    leftFrom: number; // 1-based line number in the left file
    /** The changed span within each line, parallel to `left` / `right`. Comes
     *  from the diff itself (linediff trims the common prefix and suffix), and
     *  was previously dropped on the way into the blocks — so a one-character
     *  edit painted the whole line as changed. */
    lhot: (readonly [number, number] | null)[];
    rhot: (readonly [number, number] | null)[];
    /** Rows at the top of the block the left side has no line for, so a paired
     *  line is drawn beside the line it is paired WITH. A hunk whose insertion
     *  leads with new code pairs its old lines with the rewrites further down
     *  (see linediff), and drawing both sides from the top of the block put the
     *  old line next to the new code instead — highlighted against a line it
     *  was not compared to. The mirror case, a deletion whose rewrites come
     *  last, is not handled: that side is the editable document, which lays
     *  itself out. */
    leftPad: number;
  }

  let leftText = "";
  let blocks = $state<Block[]>([]);
  let ds = $state<DocState | null>(null);
  let hist = $state<History>(emptyHistory());

  // --- movable center split --------------------------------------------------
  // Fraction of the width given to the LEFT pane. Persisted once dragged; an
  // ADDED file (no previous version, left side empty) defaults to a sliver so
  // the real content isn't halved for the sake of a blank column.
  const SPLIT_MIN = 0.15;
  const SPLIT_MAX = 0.85;
  // Deliberately NOT persisted: every diff is a different file with a different
  // shape, so last window's split is not a useful default for this one — and one
  // shared key across windows is what let an added-file window collapse the
  // panes of every later diff. Drag applies to the window you are in.
  let split = $state(0.5);
  // An ADDED file has no previous version: one pane, no gutter. The hidden
  // columns stay in the DOM at zero width so the change-navigation anchors
  // (data-change) keep their positions.
  let single = $state(false);
  let gridEl = $state<HTMLDivElement>();
  /** An added file (empty left side) renders as a single pane; anything else
   *  opens evenly split. */
  function initSplit(leftEmpty: boolean) {
    single = leftEmpty;
  }
  /** The longest line in either side, in visual columns — tabs expanded exactly
   *  as the panes render them. This drives --content-w, and with it how far there
   *  is to pan. */
  const maxCols = $derived.by(() => {
    let n = 0;
    for (const b of blocks) {
      for (const l of b.left) n = Math.max(n, visualColumn(l, l.length));
      for (const l of b.right) n = Math.max(n, visualColumn(l, l.length));
    }
    return n;
  });

  // What there is to pan is a LAYOUT fact, so it is observed rather than guessed
  // at: the first attempt measured on a state change, which happens while the
  // grid is still behind the loading branch — it saw nothing to pan and never
  // looked again. A ResizeObserver catches the grid appearing, the split moving
  // and the window changing; `measurePan` is also called on the way into a pan,
  // so a stale number can never block one.
  $effect(() => {
    const ps = paneEls.filter((x): x is HTMLElement => !!x);
    if (!ps.length) return;
    const ro = new ResizeObserver(() => measurePan());
    for (const p of ps) ro.observe(p);
    measurePan();
    return () => ro.disconnect();
  });
  // Content can grow wider without any box being resized (a re-diff swaps the
  // lines inside panes that keep their width), so the blocks are watched too.
  $effect(() => {
    void blocks;
    void ds;
    void maxCols;
    requestAnimationFrame(measurePan);
  });

  // --- review comments -------------------------------------------------------
  // Present only when this window was opened on two versions of a review: those
  // are the only diffs Swarm can anchor a comment to (it stores review, version
  // and line).
  const job = new URLSearchParams(window.location.search).get("job") ?? "";
  let conn = $state<P4Conn>(emptyConn());
  let target = $state<CommentTarget | null>(null);
  let comments = $state<Comment[]>([]);
  let cLoading = $state(false);
  let cBusy = $state(false);
  let cError = $state("");
  let showComments = $state(true);
  /** The line a new comment is being written against. */
  let compose = $state<{ side: "left" | "right"; row: number; line: number } | null>(null);
  let composeDraft = $state("");
  let composeTask = $state(false);
  /** Thread the panel should scroll to and flash, after a marker click. */
  let focusThread = $state(0);

  const leftPane = $derived<PaneVersion>({
    version: target?.leftVersion ?? 0,
    of: target?.leftOf ?? 0,
  });
  const rightPane = $derived<PaneVersion>({ version: target?.rightVersion ?? 0, of: 0 });

  const threads = $derived<Thread[]>(threadsOf(comments).filter((th) => !th.root.closed));
  /** Threads that belong to a line on screen, by side and line number. */
  const placed = $derived.by(() => {
    const left = new Map<number, Thread[]>();
    const right = new Map<number, Thread[]>();
    const elsewhere: Thread[] = [];
    const changed = new Set<number>(); // placed on code edited since the comment
    for (const th of threads) {
      const at = placeOf(th);
      if (at?.changed) changed.add(th.root.id);
      if (!at) {
        elsewhere.push(th);
        continue;
      }
      const m = at.side === "left" ? left : right;
      const list = m.get(at.line) ?? [];
      list.push(th);
      m.set(at.line, list);
    }
    return { left, right, elsewhere, changed };
  });

  /** Every row of the rendered diff, flattened: what each side has on it, which
   *  is what an anchor and its snippet are built from. */
  const flatRows = $derived.by(() => {
    const out: AnchorRow[] = [];
    blocks.forEach((b, i) => {
      const rightLines = ds?.doc.regions[i]?.lines ?? [];
      const n = rows[i];
      for (let k = 0; k < n; k++) {
        const hasL = k < b.left.length;
        const hasR = k < rightLines.length;
        out.push({
          type:
            b.kind === "same" ? "same" : hasL && hasR ? "mod" : hasL ? "del" : "add",
          leftNo: hasL ? starts[i].l + k : 0,
          rightNo: hasR ? starts[i].r + k : 0,
          leftText: hasL ? b.left[k] : "",
          rightText: hasR ? rightLines[k] : "",
        });
      }
    });
    return out;
  });
  /** Each side's file text by line, for placing threads by their context. */
  const sideText = $derived.by(() => {
    const left: string[] = [];
    const right: string[] = [];
    for (const r of flatRows) {
      if (r.leftNo) left[r.leftNo - 1] = r.leftText;
      if (r.rightNo) right[r.rightNo - 1] = r.rightText;
    }
    return { left, right };
  });
  /** Where a thread sits on screen: by version and line in a review diff, by its
   *  context lines in a workspace diff. */
  function placeOf(th: Thread): { side: "left" | "right"; line: number; changed?: boolean } | null {
    return target?.relocate
      ? relocateComment(th, sideText.left, sideText.right)
      : placeComment(th, leftPane, rightPane);
  }
  /** Line number -> row index, per side, for placing a marker at a thread's line. */
  const rowOfLine = $derived.by(() => {
    const left = new Map<number, number>();
    const right = new Map<number, number>();
    flatRows.forEach((r, i) => {
      if (r.leftNo) left.set(r.leftNo, i);
      if (r.rightNo) right.set(r.rightNo, i);
    });
    return { left, right };
  });
  /** Markers to draw in a column: y in px and the threads at that row. */
  function markersFor(side: "left" | "right") {
    const m = side === "left" ? placed.left : placed.right;
    const index = side === "left" ? rowOfLine.left : rowOfLine.right;
    const out: { y: number; line: number; threads: Thread[] }[] = [];
    for (const [line, list] of m) {
      const row = index.get(line);
      if (row === undefined) continue; // the line is not in this diff
      out.push({ y: row * LH, line, threads: list });
    }
    return out.sort((a, b) => a.y - b.y);
  }

  // --- comments in the margin ---------------------------------------------------
  let marginEl = $state<HTMLElement>();
  let marginShift = $state(0);
  let itemH = $state<Record<string, number>>({});
  /** The margin's line 0 sits level with the panes' line 0, wherever they scroll. */
  function syncMargin() {
    const col = paneEls[0] ?? paneEls[1];
    if (!col || !marginEl) return;
    marginShift = col.getBoundingClientRect().top - marginEl.getBoundingClientRect().top;
  }
  $effect(() => {
    void viewTop;
    void viewH;
    void total;
    void marginEl;
    requestAnimationFrame(syncMargin);
  });
  /** Threads, and the comment being written, at the height of their line; pushed
   *  down where they would overlap the one above. */
  const marginItems = $derived.by(() => {
    const want: { key: string; y: number; th: Thread | null; side: "left" | "right" }[] = [];
    for (const side of ["left", "right"] as const) {
      for (const m of markersFor(side)) for (const th of m.threads) want.push({ key: `t${th.root.id}`, y: m.y, th, side });
    }
    if (compose) want.push({ key: "compose", y: compose.row * LH, th: null, side: compose.side });
    want.sort((a, b) => a.y - b.y);
    let bottom = 0;
    return want.map((w) => {
      const top = Math.max(w.y, bottom);
      bottom = top + (itemH[w.key] ?? 60) + 6;
      return { ...w, top };
    });
  });
  const marginBottom = $derived.by(() => {
    const last = marginItems[marginItems.length - 1];
    return last ? last.top + (itemH[last.key] ?? 60) + LH : 0;
  });

  /** Threads placed on a line of this diff, top to bottom, for the ▲/▼ jumps. */
  const onLines = $derived(marginItems.filter((it) => it.th).map((it) => ({ th: it.th!, y: it.y })));
  const focusAt = $derived(onLines.findIndex((p) => p.th.root.id === focusThread));
  /** Step to the previous/next thread: from the one last jumped to, else from
   *  where the view is. */
  function jumpComment(dir: 1 | -1) {
    if (!onLines.length) return;
    showComments = true;
    let at: number;
    if (focusAt >= 0) at = Math.min(onLines.length - 1, Math.max(0, focusAt + dir));
    else {
      const here = viewTop + viewH / 3;
      at = dir > 0 ? onLines.findIndex((p) => p.y > here + 1) : onLines.findLastIndex((p) => p.y < here - 1);
      if (at < 0) at = dir > 0 ? onLines.length - 1 : 0;
    }
    goToThread(onLines[at].th);
  }

  /** From a workspace diff: open the review's latest shelved version of this
   *  file, whose lines Swarm can anchor a new comment to. */
  let openingShelf = $state(false);
  async function openShelvedVersion() {
    const t = target;
    if (!t || openingShelf) return;
    openingShelf = true;
    cError = "";
    try {
      const detail = await p4.swarmReviewDetail(conn, t.review);
      const v = detail.versions[detail.versions.length - 1];
      if (!v) throw new Error(`Review #${t.review} has no version to comment on.`);
      const ref = (base: boolean) => ({ change: v.change, pending: v.pending, label: `v${v.n}`, base });
      await openInApp(
        conn,
        { kind: "versions", file: t.file, a: ref(true), b: ref(false), review: t.review, aVersion: 0, bVersion: v.n },
        { review: t.review, file: t.file, leftVersion: 0, leftOf: v.n, rightVersion: v.n },
      );
    } catch (e) {
      cError = String(e);
    } finally {
      openingShelf = false;
    }
  }

  async function loadComments() {
    if (!target) return;
    cLoading = true;
    cError = "";
    try {
      const all = await p4.swarmComments(conn, target.review);
      // Only this file's discussion. Comments on the review as a whole belong to
      // the review window, where they are not repeated under every file.
      comments = all.filter((c) => c.file === target!.file);
    } catch (e) {
      cError = String(e);
    } finally {
      cLoading = false;
    }
  }

  async function commentWrite(fn: () => Promise<unknown>) {
    if (cBusy) return;
    cBusy = true;
    cError = "";
    try {
      await fn();
      await loadComments();
    } catch (e) {
      cError = String(e);
    } finally {
      cBusy = false;
    }
  }

  /** Alt+click a line to comment on it — in either pane, without a per-row
   *  handler on thousands of rows, and without touching the shared right-hand
   *  renderer. The row is arithmetic: every row is exactly LH tall. */
  function onGridClick(e: MouseEvent) {
    if (!target || !e.altKey) return;
    if (target.relocate) {
      cError = "This is the workspace file: use “Open the shelved version to comment” above, whose lines Swarm knows.";
      return;
    }
    const el = e.target as HTMLElement | null;
    const col = el?.closest(".col:not(.gut), .resultcol") as HTMLElement | null;
    if (!col) return;
    const side: "left" | "right" = col.classList.contains("resultcol") ? "right" : "left";
    const row = Math.floor((e.clientY - col.getBoundingClientRect().top) / LH);
    const r = flatRows[row];
    if (!r) return;
    const line = side === "left" ? r.leftNo : r.rightNo;
    if (!line) {
      cError = "That row does not exist on this side, so there is no line to comment on.";
      return;
    }
    e.preventDefault();
    compose = { side, row, line };
    composeDraft = "";
    composeTask = false;
    showComments = true;
  }

  function addComment() {
    const t2 = target;
    const c = compose;
    if (!t2 || !c) return;
    const pane = c.side === "left" ? leftPane : rightPane;
    const a = anchorFor(t2.file, pane, flatRows, c.row, c.side);
    if (!a) {
      cError = "Could not work out what to anchor this comment to.";
      return;
    }
    const body = composeDraft.trim();
    if (!body) return;
    void commentWrite(async () => {
      await p4.swarmAddComment(conn, t2.review, body, a, composeTask ? "open" : "comment");
      compose = null;
      composeDraft = "";
    });
  }

  function replyTo(th: Thread, body: string) {
    const t2 = target;
    if (!t2) return Promise.resolve();
    const a: CommentAnchor = {
      file: th.file,
      version: th.version,
      leftLine: th.leftLine,
      rightLine: th.rightLine,
      content: th.root.content,
      parent: th.root.id,
    };
    return commentWrite(() => p4.swarmAddComment(conn, t2.review, body, a, "comment", th.root.topic));
  }

  /** Scroll the panes so a thread's line is in view, and flash it in the panel. */
  function goToThread(th: Thread) {
    focusThread = th.root.id;
    const at = placeOf(th);
    if (!at) return;
    const index = at.side === "left" ? rowOfLine.left : rowOfLine.right;
    const row = index.get(at.line);
    if (row === undefined || !scrollEl) return;
    scrollEl.scrollTo({ top: Math.max(0, row * LH - scrollEl.clientHeight / 3) });
  }

  const gridCols = $derived(
    single
      ? "0 0 minmax(0, 1fr)"
      : `minmax(0, ${split}fr) 3rem minmax(0, ${1 - split}fr)`,
  );
  // --- what is on screen -----------------------------------------------------
  // Only the visible rows are rendered. Both panes do this: at 17942 lines this
  // window was building a quarter of a million nodes, and every scroll frame
  // paid for them.
  const OVERSCAN = 24;
  let viewTop = $state(0);
  let viewH = $state(1200);
  function readView() {
    if (!scrollEl) return;
    viewTop = scrollEl.scrollTop;
    viewH = scrollEl.clientHeight;
  }
  /** The rows of a block worth rendering, and the padding that stands in for the
   *  rest of it. */
  function windowOf(top: number, lines: number) {
    return rowWindow(viewTop, viewH, top, lines, LH, OVERSCAN);
  }

  // --- horizontal panning ----------------------------------------------------
  // A scrollbar under each pane, and the panes move together: side by side, the
  // panes show the same columns of two versions of a file, so panning one and not
  // the other would break the comparison. One bar stretched across both panels
  // was the first attempt and read as if the two were a single surface.
  //
  // The bars are ours rather than the panes' own, because a pane is as tall as the
  // file: the scrollbar it would grow sits at the bottom of the DOCUMENT, hundreds
  // of rows below the window. And the wheel is handled here, since a WebView2 does
  // not reliably turn shift+wheel into horizontal scroll.
  let paneEls = $state<(HTMLElement | undefined)[]>([]);
  let barEls = $state<(HTMLDivElement | undefined)[]>([]);
  let barWs = $state<number[]>([]);
  let panWs = $state<number[]>([]); // content width per pane
  let panViews = $state<number[]>([]); // visible width per pane
  /** The shared range: the panes move as one, so it is the widest need. */
  const panRange = $derived(
    Math.max(0, ...panWs.map((w, i) => w - (panViews[i] ?? 0)), 0),
  );
  const canPan = $derived(panRange > 1);
  let panning = false;

  function measurePan() {
    const w = paneEls.map((p) => p?.scrollWidth ?? 0);
    const v = paneEls.map((p) => p?.clientWidth ?? 0);
    // Only write when something actually moved. Assigning unconditionally fed the
    // ResizeObserver from its own results — measure, show the bar, layout changes,
    // observe, measure — which ran thousands of times for one open file.
    const same = (a: number[], b: number[]) =>
      a.length === b.length && a.every((n, i) => n === b[i]);
    if (same(w, panWs) && same(v, panViews)) return;
    panWs = w;
    panViews = v;
  }
  /** Spacer width giving bar `i` the shared scroll range.
   *
   *  Sizing it to the CONTENT width was the bug behind "no scrollbar at all": a
   *  bar is not as wide as the content it stands for, and a spacer narrower than
   *  its own bar leaves nothing to scroll. What must match is the range. */
  function spacerW(i: number): number {
    return (barWs[i] ?? 0) + panRange;
  }
  function setPan(x: number) {
    const to = Math.max(0, Math.min(x, panRange));
    panning = true;
    for (const p of paneEls) if (p && p.scrollLeft !== to) p.scrollLeft = to;
    for (const b of barEls) if (b && b.scrollLeft !== to) b.scrollLeft = to;
    requestAnimationFrame(() => (panning = false));
  }
  function onBarScroll(i: number) {
    if (panning) return;
    const bar = barEls[i];
    if (bar) setPan(bar.scrollLeft);
  }
  /** A pane scrolled itself (a trackpad gesture, a focus jump): follow it. */
  function onPaneScroll(i: number) {
    if (panning) return;
    const pane = paneEls[i];
    if (pane) setPan(pane.scrollLeft);
  }
  /** Shift+wheel, or a horizontal wheel/swipe. */
  function onPanWheel(e: WheelEvent) {
    const dx = e.deltaX !== 0 ? e.deltaX : e.shiftKey ? e.deltaY : 0;
    if (!dx) return;
    measurePan(); // a stale measurement must not refuse a pan
    if (!canPan) return;
    e.preventDefault(); // or the vertical scroller eats a shifted wheel
    setPan((paneEls[0]?.scrollLeft ?? 0) + dx);
  }

  function splitDown(e: PointerEvent) {
    // Only from the gutter background — the revert buttons stay clickable.
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const move = (ev: PointerEvent) => {
      if (!gridEl) return;
      const r = gridEl.getBoundingClientRect();
      split = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, (ev.clientX - r.left) / r.width));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
  // --- view options ----------------------------------------------------------
  // Persisted through the store (authoritative: SQLite, with localStorage only as
  // an accelerator), because a preference that forgets itself between windows is
  // worse than no preference — the editor choice already taught us that.
  let ignoreWs = $state(false);
  let invisibles = $state(false);
  /** Line endings of the two sides, for the header. The diff strips CR before
   *  comparing lines, so a file that differs ONLY in line endings shows no diff
   *  at all — this is where that becomes visible instead of mysterious. */
  let endings = $state({ left: "", right: "" });

  async function loadOptions() {
    ignoreWs = (await cacheGet("nav", "diff-ignore-ws")) === "1";
    invisibles = (await cacheGet("nav", "diff-invisibles")) === "1";
  }
  function setIgnoreWs(v: boolean) {
    ignoreWs = v;
    cacheSet("nav", "diff-ignore-ws", v ? "1" : "0");
    // The comparison changed, so the blocks have to be recomputed from the text
    // that is on screen now (edits included).
    if (ds) {
      const at = absoluteCaret();
      rebuild(docTextForDiff(), at.line, at.col);
    }
  }
  function setInvisibles(v: boolean) {
    invisibles = v;
    cacheSet("nav", "diff-invisibles", v ? "1" : "0");
  }

  let dirty = $state(false);
  let saving = $state(false);
  let error = $state("");
  let loading = $state(true);
  /** The right side as it last stood ON DISK — what was read when the window
   *  opened, and what it wrote when it saved. Comparing against this is the only
   *  test that cannot mistake the window's own save, or a touch that changed
   *  nothing, for someone else's edit. */
  let diskText = "";
  let changedOnDisk = $state(false);
  /** A pane's colouring: runs per line, sparse — a line not yet asked for has
   *  no entry and renders uncoloured. */
  type Toks = (TokenRun[] | undefined)[];
  /** Colouring per side, by ABSOLUTE line index into that side's own file.
   *  Indexed, not keyed by line text: a grammar is a state machine, so the same
   *  text tokenizes differently in two places — and a text key also lets one
   *  side's answer land on the other side's identical line. */
  let tokLeft = $state<Toks>([]);
  let tokRight = $state<Toks>([]);
  let typing = false;

  /** Do the two sides of block `i` currently agree? Under the same rule the diff
   *  itself used, or a block would count as changed while its rows showed as
   *  unchanged. */
  function agrees(i: number): boolean {
    const b = blocks[i];
    const right = ds?.doc.regions[i]?.lines ?? [];
    const opts = { ignoreWhitespace: ignoreWs };
    return (
      !!b &&
      right.length === b.left.length &&
      right.every((l, k) => lineKey(l, opts) === lineKey(b.left[k], opts))
    );
  }
  const settled = $derived(blocks.map((_, i) => agrees(i)));
  const changes = $derived(blocks.map((_, i) => (settled[i] ? -1 : i)).filter((i) => i >= 0));

  /** Group the aligned rows into hunks. Adjacent changed rows belong to ONE hunk
   *  whatever their individual types: a change where the sides have different line
   *  counts comes back from the diff as mod rows followed by add or del rows, and
   *  counting those separately reported one visible change as several. */
  function toBlocks(rows: DiffRow[]): Block[] {
    const out: Block[] = [];
    for (const row of rows) {
      const kind: Block["kind"] = row.type === "same" ? "same" : "change";
      const last = out[out.length - 1];
      if (last && last.kind === kind) {
        // Still before this block's first left line: the left side starts lower.
        if (!row.l && last.left.length === 0) last.leftPad++;
        if (row.l) {
          last.left.push(row.l.text);
          last.lhot.push(row.lh ?? null);
        }
        if (row.r) {
          last.right.push(row.r.text);
          last.rhot.push(row.rh ?? null);
        }
        continue;
      }
      out.push({
        kind,
        left: row.l ? [row.l.text] : [],
        right: row.r ? [row.r.text] : [],
        lhot: row.l ? [row.lh ?? null] : [],
        rhot: row.r ? [row.rh ?? null] : [],
        leftFrom: row.l?.no ?? (last ? last.leftFrom + last.left.length : 1),
        leftPad: row.l ? 0 : 1,
      });
    }
    return out;
  }

  /** Colour by add / drop, the same scale as the resolve window. */
  function leftKind(i: number): string {
    return settled[i] ? "" : "del";
  }
  const kinds = $derived(blocks.map((_, i) => (settled[i] ? "" : "add")));

  // Alignment: a block takes as many rows as its taller side.
  const rows = $derived(
    blocks.map((b, i) => Math.max(b.left.length, ds?.doc.regions[i]?.lines.length ?? 0)),
  );
  const tops = $derived.by(() => {
    let y = 0;
    return blocks.map((_, i) => {
      const at = y;
      y += rows[i] * LH;
      return at;
    });
  });
  const total = $derived(rows.reduce((sum, r) => sum + r * LH, 0));
  /** Where `goTo` parks a change in the viewport: far enough down that the lines
   *  leading into it are visible. `current` has to reach that far or the change
   *  just jumped to is never the current one. */
  const LEAD = 1 / 3;

  /** Which change the view is on: the last one at or above the reading line, or
   *  the first when the view sits above them all.
   *
   *  DERIVED from the scroll, never remembered. The counter has to follow the
   *  scroll, and prev/next have to step from where the reader is looking rather
   *  than from the last button press — otherwise "next" from the middle of a
   *  file flies back to change 2. Both were true before the panes were
   *  virtualised, answered by walking the rendered rows; the walk could not
   *  survive rows that are not rendered, and this cannot fall out of step. */
  const current = $derived.by(() => {
    if (!changes.length) return 0;
    // At the end of the document the scroll cannot give the lead-in, so the
    // whole viewport counts there — otherwise the last change is never current
    // and `next` sticks on it.
    const reach = viewTop >= total - viewH - 1 ? viewH : viewH * LEAD;
    let at = 0;
    for (let k = 0; k < changes.length; k++) {
      if (tops[changes[k]] <= viewTop + reach + LH) at = k;
      else break;
    }
    return at;
  });
  /** First line number of each block, per side (each side is its own file). */
  const starts = $derived.by(() => {
    let r = 1;
    return blocks.map((b, i) => {
      const at = { l: b.leftFrom, r };
      r += ds?.doc.regions[i]?.lines.length ?? 0;
      return at;
    });
  });

  /** Re-diff `rightText` against the left side and rebuild the regions. `keep` is
   *  an absolute line index in the right file, so the caret survives the new block
   *  structure. */
  function rebuild(rightText: string, caret: Caret | number, col = 0) {
initSplit(leftText.trim() === "");
    blocks = toBlocks(diffLines(leftText, rightText, { ignoreWhitespace: ignoreWs }));
    endings = { left: endingLabel(lineEndings(leftText)), right: endingLabel(lineEndings(rightText)) };
    const regions = blocks.map((b, i) => ({
      region: i,
      kind: b.kind === "same" ? "" : "add",
      conflict: false,
      lines: b.right.slice(),
    }));
    let target: Caret = { region: 0, line: 0, col: 0 };
    if (typeof caret === "number") {
      let n = caret;
      const put = (r: (typeof regions)[number], line: number) => ({
        region: r.region,
        line,
        col: Math.min(col, r.lines[line]?.length ?? 0),
      });
      for (const r of regions) {
        if (n < r.lines.length) {
          target = put(r, n);
          break;
        }
        n -= r.lines.length;
        target = put(r, Math.max(0, r.lines.length - 1));
      }
    } else {
      target = caret;
    }
    ds = singleCursor({ regions }, target);
  }

  /** Re-diff immediately after an edit.
   *
   *  Every marker, colour and the change count derive from `agrees(i)` — a
   *  whole-BLOCK comparison — and `blocks` only changes here. Since everything
   *  after the last real change is ONE "same" block, any edit inside it makes
   *  that whole block unequal, so the rest of the file paints as removed/added
   *  until the blocks are recomputed. Deferring that by even a few hundred
   *  milliseconds is visible as a flash of a whole-file diff, so it is
   *  SYNCHRONOUS: measured (Claude/bench-diff-reflow.ts) at 0.1ms for 1k lines,
   *  2.4ms for 20k and 4.8ms for 50k — inside one frame at every realistic size.
   *
   *  Skipped only while a selection is open, since re-blocking rebuilds the
   *  regions its endpoints point into; the next edit (or its collapse) reflows. */
  function reflow() {
    if (!ds || !editable) return;
    // Re-blocking is what a selection defers; the colouring is not — the
    // document changed, so the session in hand no longer describes it.
    if (!hasSelection(ds)) {
      const at = absoluteCaret();
      rebuild(docTextForDiff(), at.line, at.col);
    }
    scheduleRecolor(); // the edited lines have no tokens yet
  }

  /** The text the writer would put on disk: `docText` plus the file's own
   *  terminator. The diff has to see THAT: `docText` alone has no terminator
   *  while the left text does, so a trailing blank line restored into the
   *  document was stripped again on the way back in and the block it came from
   *  reappeared unchanged — a revert of the last line that could never stick. */
  function docTextForDiff(): string {
    return ds ? docText(ds.doc) + (diskText.endsWith("\n") ? "\n" : "") : "";
  }

  /** Where the caret is in the right file: its line counted from the top, and
   *  its column. Both halves are needed — a rebuild that restores the line alone
   *  puts the caret at the START of it, so the next character typed lands there
   *  instead of where it was being typed. */
  function absoluteCaret(): { line: number; col: number } {
    if (!ds) return { line: 0, col: 0 };
    const caret = primaryCaret(ds);
    let n = 0;
    for (const r of ds.doc.regions) {
      if (r.region === caret.region) return { line: n + caret.line, col: caret.col };
      n += r.lines.length;
    }
    return { line: n, col: caret.col };
  }

  let scrollEl: HTMLDivElement | undefined = $state();
  /** The native scrollbar's width, so the ruler sits beside it rather than under. */
  const barWidth = $derived(scrollEl ? scrollEl.offsetWidth - scrollEl.clientWidth : 0);
  /** One tick per block that still differs. */
  const marks = $derived<Mark[]>(
    blocks
      .map((b, i) => ({ b, i }))
      .filter(({ i }) => !settled[i])
      .map(({ b, i }) => {
        const right = ds?.doc.regions[i]?.lines ?? [];
        // Same reading as the panes: the local side gained it, lost it, or both.
        const kind = !b.left.length
          ? ("add" as const)
          : !right.length
            ? ("del" as const)
            : ("mod" as const);
        const what = kind === "add" ? "added" : kind === "del" ? "removed" : "changed";
        return {
          pct: total ? tops[i] / total : 0,
          kind,
          title: `${what} at line ${starts[i].r}`,
          index: i,
        };
      }),
  );
  // --- find ------------------------------------------------------------------
  // The webview's own Ctrl+F searches the DOM, which holds sixty rows out of
  // however many the file has. This searches both panes' LINES and orders the
  // matches by the row they are drawn on, so "next" means next on screen even
  // though the two sides are separate files.
  let finding = $state(false);
  let query = $state("");
  let caseSensitive = $state(false);
  let hitAt = $state(-1);

  /** Where a line of one pane is drawn, or null when it is in no block — a
   *  re-diff can move a line out from under a match. */
  function yOfHit(h: Hit): number | null {
    const baseOf = (i: number) => (h.pane === 0 ? starts[i].l : starts[i].r) - 1;
    const lenOf = (i: number) =>
      h.pane === 0 ? blocks[i].left.length : (ds?.doc.regions[i]?.lines.length ?? 0);
    // The last block that starts at or before the line, then back to the one
    // that actually holds it: empty blocks share their neighbour's start.
    let lo = 0;
    let hi = blocks.length - 1;
    let first = blocks.length; // first block starting AFTER the line
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (baseOf(mid) > h.line) {
        first = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    for (let i = first - 1; i >= 0; i--) {
      const b = baseOf(i);
      const len = lenOf(i);
      if (h.line - b < len) return tops[i] + (h.line - b) * LH;
      if (len > 0) break; // an earlier block ends even sooner
    }
    return null;
  }

  const hits = $derived.by<Hit[]>(() => {
    if (!finding || !query) return [];
    const left = blocks.flatMap((b) => b.left);
    const right = ds?.doc.regions.flatMap((r) => r.lines) ?? [];
    return sortByRow(findHits([left, right], query, caseSensitive), yOfHit);
  });
  const leftHits = $derived(rangesByLine(hits, 0));
  const rightHits = $derived(rangesByLine(hits, 1));
  const currentHit = $derived(hitAt >= 0 && hitAt < hits.length ? hits[hitAt] : null);
  /** The selected match, if it is on this line of this pane. */
  function currentOn(pane: number, line: number): readonly [number, number] | null {
    const c = currentHit;
    return c && c.pane === pane && c.line === line ? [c.start, c.end] : null;
  }
  /** The bar itself, so an already-open one can be re-focused. When it is
   *  opening, this is still undefined — the component focuses itself on mount. */
  let findBar: { focus: () => void } | undefined = $state();

  function openFind() {
    // Whatever is selected is almost always what the search is for — including
    // when the bar is already open on something else, which is how a search gets
    // moved from one word to the next.
    const seed = selectionQuery();
    finding = true;
    hitAt = -1;
    if (seed) query = seed;
    // After the new term reaches the box: focus() selects what is IN it, and the
    // value it was given a line ago has not been written to the DOM yet.
    void tick().then(() => findBar?.focus());
  }
  function closeFind() {
    finding = false;
    query = "";
    hitAt = -1;
  }
  function stepFind(delta: number) {
    hitAt = stepHit(hits.length, hitAt, delta);
    goToHit(hitAt);
  }
  function goToHit(i: number) {
    hitAt = i;
    const h = hits[i];
    if (!h || !scrollEl) return;
    const y = yOfHit(h);
    if (y !== null) scrollEl.scrollTop = Math.max(0, y - scrollEl.clientHeight / 3);
  }
  // A new query starts from the top and lands on the first match without a
  // second keystroke — but ONLY when the query itself changed. Reacting to the
  // hits would re-run on every edit (they are derived from the document) and
  // drag the selection back to the first match mid-typing; and reading `hitAt`
  // here while writing it is a loop, so the first match is named outright.
  let lastQuery = "";
  let lastCase = false;
  $effect(() => {
    const q = query;
    const cs = caseSensitive;
    if (q === lastQuery && cs === lastCase) return;
    lastQuery = q;
    lastCase = cs;
    if (hits.length) goToHit(0);
    else hitAt = -1;
  });
  /** One tick per match, alongside the change ticks. Indices continue past the
   *  blocks so a click can tell a match from a change. */
  const findMarks = $derived<Mark[]>(
    hits.map((h, i) => ({
      pct: total ? (yOfHit(h) ?? 0) / total : 0,
      kind: "mod" as const, // unused: `color` wins
      color: "#e8c05a",
      title: `Match ${i + 1} of ${hits.length}`,
      index: blocks.length + i,
    })),
  );
  function onPickMark(i: number) {
    if (i < blocks.length) jumpTo(i);
    else goToHit(i - blocks.length);
  }

  // --- the selection's other occurrences --------------------------------------
  // Selecting a word marks the same word elsewhere on screen, and Ctrl+F starts
  // from it. Two sources: the result pane keeps its selection in the MODEL (it
  // draws its own bands), while the read-only panes are ordinary DOM text and
  // the browser owns theirs.
  let nativeSel = $state("");
  $effect(() => {
    const on = () => (nativeSel = window.getSelection()?.toString() ?? "");
    document.addEventListener("selectionchange", on);
    return () => document.removeEventListener("selectionchange", on);
  });
  /** What the selection is asking about, whether or not the find bar is up.
   *  Not `occurQuery`: that one goes quiet while a search is on screen, which is
   *  right for MARKING but wrong for ctrl+f — pressing it with something
   *  selected means "search for this", and it meant nothing at all once a term
   *  was already in the box. */
  function selectionQuery(): string {
    if (ds && hasSelection(ds)) return selectionTerm(copyText(ds!));
    return selectionTerm(nativeSel);
  }
  const occurQuery = $derived.by(() => {
    if (finding) return ""; // a search on screen is what the eye is following
    return selectionQuery();
  });
  // The left pane's marks; the result pane draws its own.
  $effect(() => watchOccurrences([paneEls[0]], ".line .src", occurQuery));

  /** Alt+Up / Alt+Down step through the changes from anywhere in the window. */
  function onWindowKey(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F")) {
      e.preventDefault(); // the webview's own find would only see the drawn rows
      openFind();
      return;
    }
    if (finding && e.key === "F3") {
      e.preventDefault();
      stepFind(e.shiftKey ? -1 : 1);
      return;
    }
    if (finding && e.key === "Escape") {
      e.preventDefault();
      closeFind();
      return;
    }
    // Whoever handled it first wins: the editor claims alt+shift+arrows for its
    // extra carets, and preventDefault does not stop the event bubbling to here.
    if (e.defaultPrevented) return;
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    // Alt+Left points the way the text moves: from the reference side into this
    // one, for the lines the caret or the selection is on.
    if (e.key === "ArrowLeft" && editable) {
      e.preventDefault();
      takeCaretLines();
      return;
    }
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    goTo(current + (e.key === "ArrowDown" ? 1 : -1));
  }
  function jumpTo(i: number) {
    const at = changes.indexOf(i);
    if (at >= 0) goTo(at);
  }
  function seek(fraction: number) {
    if (!scrollEl) return;
    scrollEl.scrollTop = fraction * (scrollEl.scrollHeight - scrollEl.clientHeight);
  }

  function goTo(n: number) {
    if (!changes.length || !scrollEl) return;
    const at = ((n % changes.length) + changes.length) % changes.length;
    // By position, not by element: a block outside the rendered window is not in
    // the DOM, so scrollIntoView had nothing to scroll to and a jump to a
    // distant change did nothing at all. A third of the way down, as the find
    // bar places its hits — the change reads better with its lead-in visible.
    scrollEl.scrollTop = Math.max(0, tops[changes[at]] - scrollEl.clientHeight * LEAD);
  }

  /** Actions that only look: caret, selection, copy. A read-only pane keeps
   *  these — it is the same editor, it just refuses to change the document. */
  const READ_ONLY_OK = new Set([
    "move",
    "moveLines",
    "caret",
    "selectWord",
    "selectLine",
    "selectAll",
    "copy",
    "addCursor",
    "addCursorMatch",
    "collapse",
  ]);

  /** Apply an intent to the document. Identical handling to the resolve window,
   *  because it is the same model. */
  function apply(a: MergeAction) {
    if (!ds) return;
    if (!editable) {
      // Dropping EVERY action here made a click scroll to the top: the caret
      // never moved, and the pane's reveal() then scrolled to where it still
      // was — line one. Navigation, selection and copy stay; mutations don't.
      if (!READ_ONLY_OK.has(a.t)) return;
      if (a.t === "copy" && a.cut) a = { ...a, cut: false }; // cut writes; degrade to copy
    }
    const before = ds;
    const edit = (next: DocState, coalesce = false) => {
      hist = push(hist, before, coalesce);
      ds = next;
      dirty = true;
      reflow();
    };
    switch (a.t) {
      case "insert":
        // Coalescing stops at a selection: replacing text is one step of its own.
        edit(applyInsert(before, a.text), typing && !hasSelection(before));
        typing = true;
        break;
      case "enter":
        typing = false;
        edit(applyEnter(before));
        break;
      case "backspace":
        typing = false;
        edit(applyBackspace(before));
        break;
      case "delete":
        typing = false;
        edit(applyDelete(before));
        break;
      case "deleteWord":
        typing = false;
        edit(applyDeleteWord(before, a.forward));
        break;
      case "move":
        typing = false;
        ds = applyMove(before, a.dir, a.extend);
        break;
      case "moveLines":
        typing = false;
        ds = applyMoveLines(before, a.delta, a.extend);
        break;
      case "caret":
        typing = false;
        ds = applyCaret(before, a.caret, { extend: a.extend, add: a.add });
        break;
      case "addCursor":
        typing = false;
        ds = addCursorVertical(before, a.dir);
        break;
      case "addCursorMatch":
        typing = false;
        ds = addCursorAtNextMatch(before);
        break;
      case "collapse":
        typing = false;
        ds = applyCollapse(before);
        break;
      case "selectWord":
        ds = applySelectWord(before, a.caret, a.add);
        break;
      case "selectLine":
        ds = applySelectLine(before, a.caret, a.add);
        break;
      case "selectAll":
        ds = applySelectAll(before);
        break;
      case "copy": {
        const text = copyText(before);
        if (!text) break;
        void setClipboard(text).catch((e) => (error = String(e)));
        // Cut is copy plus "delete what was selected", which is exactly what
        // backspace does to a selection — at every cursor.
        if (a.cut) edit(applyBackspace(before));
        break;
      }
      case "undo": {
        const u = undo(hist, before);
        if (u) {
          ds = u.state;
          hist = u.history;
          dirty = true;
          reflow(); // the restored doc predates the current blocks
        }
        break;
      }
      case "save":
        void save();
        break;
      case "redo": {
        const r = redo(hist, before);
        if (r) {
          ds = r.state;
          hist = r.history;
          dirty = true;
          reflow(); // the restored doc predates the current blocks
        }
        break;
      }
    }
  }

  /** The other side's line for row `k` of block `i`, and where it goes: the two
   *  panes draw row k of a block beside row k of the other side, so that is the
   *  pairing the eye is already using. A row past the end of one side has no
   *  counterpart — it is a line this side added (take it away) or one it removed
   *  (put it back).
   *
   *  `null` when there is nothing to do. */
  function lineTake(i: number, k: number): { from: number; to: number; lines: string[] } | null {
    const b = blocks[i];
    const right = ds?.doc.regions[i]?.lines;
    if (!b || !right || b.kind === "same") return null;
    const line = b.left[k];
    if (line === undefined) {
      // Added here and nowhere on the other side: taking that side drops it.
      return k < right.length ? { from: k, to: k + 1, lines: [] } : null;
    }
    if (k < right.length) return { from: k, to: k + 1, lines: [line] };
    // Removed here: put it back where it sat relative to the rows around it.
    const at = Math.min(k, right.length);
    return { from: at, to: at, lines: [line] };
  }

  /** Take one line of a block from the other side, leaving the rest of the block
   *  alone — the finer version of reverting the whole block. */
  function takeLine(i: number, k: number) {
    if (!ds || !editable) return;
    const take = lineTake(i, k);
    if (!take) return;
    hist = push(hist, ds, false);
    typing = false;
    ds = applyRegionSlice(ds, i, take.from, take.to, take.lines);
    dirty = true;
    // Re-diff, exactly as an edit does. Recolouring alone left the OLD blocks in
    // place: a line taken from the other side went on being painted as a change,
    // with its intra-line marks, and went on being counted as one.
    reflow();
  }

  /** The same, for every line the selection touches — or the caret’s line when
   *  nothing is selected. The mouse takes one line at a time; this takes a run.
   *
   *  Each region is rewritten in ONE go: doing it line by line would move the
   *  lines still to come. */
  function takeCaretLines() {
    if (!ds || !editable) return;
    const { from, to } = cursorRange(ds.doc, focusCursor(ds));
    let next = ds;
    let touched = false;
    // Bottom-up: a region above keeps its index whatever happens below it, and
    // rewriting is per region anyway.
    for (let n = ds.doc.regions.length - 1; n >= 0; n--) {
      const r = ds.doc.regions[n];
      if (blocks[n]?.kind === "same") continue;
      const fromOrder = ds.doc.regions.findIndex((x) => x.region === from.region);
      const toOrder = ds.doc.regions.findIndex((x) => x.region === to.region);
      if (n < fromOrder || n > toOrder) continue;
      const a = n === fromOrder ? from.line : 0;
      const b = n === toOrder ? to.line + 1 : r.lines.length;
      const lines: string[] = [];
      for (let k = a; k < b; k++) {
        const take = lineTake(r.region, k);
        if (take && take.from === k && take.to === k + 1) lines.push(...take.lines);
        else lines.push(r.lines[k]); // nothing pairs with it; leave it as it is
      }
      if (lines.join("\n") === r.lines.slice(a, b).join("\n")) continue;
      next = applyRegionSlice(next, r.region, a, b, lines);
      touched = true;
    }
    if (!touched) return;
    hist = push(hist, ds, false);
    typing = false;
    ds = next;
    dirty = true;
    reflow();
  }

  /** Discard the local change in one block: take the other side's lines. */
  function revertBlock(i: number) {
    if (!ds || !editable) return;
    const b = blocks[i];
    if (!b) return;
    hist = push(hist, ds, false);
    typing = false;
    ds = applyRegionLines(ds, i, b.left);
    dirty = true;
    reflow(); // the text changed, so the diff has to be recomputed, as for an edit
  }

  async function save() {
    if (!ds || !editable || saving) return;
    saving = true;
    try {
      const text = docText(ds.doc);
      const at = absoluteCaret();
      // What the write REPORTS, not `text`: it keeps the file's own line endings
      // and BOM, so the bytes that landed are not the ones the model holds —
      // and the watcher compares the file against this. Recording `text` made
      // every save on a CRLF file announce itself as an outside edit.
      diskText = await writeLocalFile(rightPath, text);
      changedOnDisk = false;
      dirty = false;
      // The file on disk is the new right side, so the diff is recomputed against
      // it: blocks that were edited into agreement stop being changes.
      //
      // The undo stack SURVIVES. A save is not a new document — it is the same
      // one, written down — and undo already restores states that predate the
      // current blocks: it reflows afterwards for exactly that reason. Ctrl+Z
      // then steps back past the save and marks the window dirty again, which is
      // what it does in any editor. (Reloading from disk is the other case and
      // does still clear it: there the content came from somewhere else, and
      // undoing into it would put this window's text back over theirs.)
      rebuild(docTextForDiff(), at.line, at.col);
      // Blocks edited into agreement stop being changes, and the counter simply
      // follows: it is derived from where the view is, so there is nothing to
      // clamp and nothing to scroll. A save is not a navigation — the user is
      // reading where they are. This used to call goTo, which scrolls, so saving
      // jumped to the first change whenever prev/next had not been used.
    } catch (e) {
      error = String(e);
    } finally {
      saving = false;
    }
  }

  async function close() {
    await getCurrentWindow().close();
  }

  /** Basename of a path, for extension sniffing. */
  function base(p: string): string {
    return p.split(/[\\/]/).pop() ?? p;
  }
  // An edit moves the lines the colouring was asked about, so the session no
  // longer describes the document. It is reopened after the edit rather than per
  // keystroke, and `docGen` keeps answers from the OLD session from being
  // painted onto the new document.
  //
  // What stays on screen meanwhile is the colouring already there. It is a
  // little wrong — by one line per line the edit added — and a little wrong for
  // a fraction of a second beats the whole pane going white on every keystroke,
  // which is what clearing it did.
  let recolorTimer: number | null = null;
  function scheduleRecolor() {
    docGen++; // the session in hand no longer describes the document
    if (recolorTimer !== null) clearTimeout(recolorTimer);
    recolorTimer = window.setTimeout(() => {
      recolorTimer = null;
      void openRight();
    }, 250);
  }

  /** The language, from the paths: the window TITLE carries revisions
   *  ("foo.cpp#12 vs #14") and has no trailing extension. */
  const lang = $derived(langForFile(base(rightPath)) ?? langForFile(base(leftPath)));
  const dark = () => window.matchMedia("(prefers-color-scheme: dark)").matches;

  // One colouring session per side. The grammar is a state machine, so a line is
  // coloured from the lines before it — which is why a side is a session over
  // the WHOLE text, even though only a window of it is ever asked for.
  let leftSyntax: SyntaxSession | null = null;
  let rightSyntax: SyntaxSession | null = null;
  let painted = "";
  /** Bumped by every change to the right-hand document, and recorded by the
   *  session opened over it. An answer from a session older than the document is
   *  thrown away rather than painted onto lines it does not describe. */
  let docGen = 0;
  let rightGen = -1;

  async function openLeft() {
    if (!lang) return;
    leftSyntax?.close();
    leftSyntax = await openSyntax(blocks.flatMap((b) => b.left).join("\n"), lang, dark());
    tokLeft = [];
    painted = "";
    colourWindow();
  }
  async function openRight() {
    if (!lang || !ds) return;
    const gen = docGen; // the document this session describes
    rightSyntax?.close();
    rightSyntax = await openSyntax(
      ds.doc.regions.flatMap((r) => r.lines).join("\n"),
      lang,
      dark(),
    );
    rightGen = gen;
    painted = ""; // the window has to be asked for again; what it holds stays up
    colourWindow();
  }

  /** The visible line range on one side, as absolute 0-based indices into that
   *  side's file — which is what a session is addressed by. */
  function visibleRange(side: "left" | "right"): [number, number] | null {
    let lo = Infinity;
    let hi = -Infinity;
    blocks.forEach((b, i) => {
      const lines = side === "left" ? b.left.length : (ds?.doc.regions[i]?.lines.length ?? 0);
      if (!lines) return;
      const w = windowOf(tops[i], lines);
      if (w.last < w.first) return; // this block is off screen
      const base0 = (side === "left" ? starts[i].l : starts[i].r) - 1;
      lo = Math.min(lo, base0 + w.first);
      hi = Math.max(hi, base0 + w.last);
    });
    return hi >= lo ? [lo, hi] : null;
  }

  /** Colour the rows about to be drawn, on both sides. Cheap on every scroll: a
   *  window already asked for is skipped, and the session walks the grammar only
   *  as far as it must. */
  function colourWindow() {
    const l = visibleRange("left");
    const r = visibleRange("right");
    const key = `${l?.[0]},${l?.[1]},${r?.[0]},${r?.[1]}`;
    if (key === painted) return;
    painted = key;
    const gen = docGen;
    const fresh = rightGen === gen;
    void Promise.all([
      l && leftSyntax ? leftSyntax.window(l[0], l[1] - l[0] + 1) : Promise.resolve(null),
      r && rightSyntax && fresh ? rightSyntax.window(r[0], r[1] - r[0] + 1) : Promise.resolve(null),
    ]).then(([lr, rr]) => {
      const put = (into: Toks, runs: TokenRun[][] | null, w: [number, number] | null): Toks => {
        if (!runs || !w) return into;
        const next = into.slice();
        runs.forEach((run, k) => (next[w[0] + k] = run));
        return next;
      };
      tokLeft = put(tokLeft, lr, l);
      // The document may have moved on while the worker was answering.
      if (gen === docGen) tokRight = put(tokRight, rr, r);
    });
  }
  // Follow the view, and the blocks: a re-diff moves every line.
  $effect(() => {
    void viewTop;
    void viewH;
    void blocks;
    colourWindow();
  });

  /** A waiting window switches itself to the diff once it is handed over: on
   *  the event if this page is already listening, or straight from the handed
   *  route if it arrived while the page was still loading. */
  async function awaitHandOver() {
    const label = getCurrentWindow().label;
    let gone = false;
    const take = async () => {
      if (gone) return;
      const url = await invoke<string | null>("take_diff_redirect", { label }).catch(() => null);
      if (url && !gone) {
        gone = true;
        window.location.replace(url);
      }
    };
    await listen("diff-redirect", () => void take());
    await take();
  }

  onMount(async () => {
    if (waiting) {
      if (!waitError) void awaitHandOver();
      return; // nothing to read yet: the diff is loaded into this window
    }
    // Before the first diff, so the very first blocks already honour the option.
    await loadOptions();
    // A diff of two review versions carries a job: the connection and the review
    // anchor. Anything else has none, and simply shows no comment layer.
    if (job) {
      void diffJob(job)
        .then((j) => {
          conn = j.conn;
          target = j.comments;
          void loadComments();
        })
        .catch(() => {});
    }
    try {
      const [l, r] = await Promise.all([
        invoke<string>("read_text_file", { path: leftPath }),
        invoke<string>("read_text_file", { path: rightPath }),
      ]);
      leftText = l;
      diskText = r;
      rebuild(r, { region: 0, line: 0, col: 0 });
      loading = false;
      // From this page's start (window creation or load into a waiting window).
      const shownAt = Math.round(performance.now());
      if (shownAt > 1500) appLog(`diff page ${title}: shown ${shownAt} ms after it started loading`);
      void openLeft();
      void openRight();
      if (changes.length) setTimeout(() => goTo(0), 0);
    } catch (e) {
      error = String(e);
      loading = false;
    }
    // Only the workspace file can change underneath us; a printed revision is a
    // temp file nothing else writes.
    if (!editable) return;
    const label = getCurrentWindow().label;
    void p4.watchFile(label, rightPath).catch(() => {});
    stopWatching = await listen("file-on-disk-changed", () => {
      void invoke<string>("read_text_file", { path: rightPath })
        .then((now) => {
          if (now !== diskText) changedOnDisk = true;
        })
        .catch(() => {});
    });
  });

  // Not the value onMount returns: this one is async, so Svelte gets a promise
  // and never calls what it resolves to.
  let stopWatching: (() => void) | null = null;
  onDestroy(() => {
    stopWatching?.();
    void p4.unwatchFile(getCurrentWindow().label).catch(() => {});
  });

  /** Take the file as it now stands. Whatever was typed here is lost, which is
   *  why nothing does this on its own. */
  async function reloadFromDisk() {
    try {
      const text = await invoke<string>("read_text_file", { path: rightPath });
      diskText = text;
      changedOnDisk = false;
      const at = absoluteCaret();
      rebuild(text, at.line, at.col);
      hist = emptyHistory();
      dirty = false;
      void openRight();
    } catch (e) {
      error = String(e);
    }
  }
</script>

<!-- Read-only side: mark, line number, coloured code — as in the resolve window. -->
{#snippet pane(
  lines: string[],
  hots: (readonly [number, number] | null)[],
  base: number,
  kind: string,
  fill = 0,
  top = 0,
  pad = 0,
)}
  {@const win = windowOf(top + pad * LH, lines.length)}
  {@const first = win.first}
  {@const last = win.last}
  <!-- Each drawn row is PLACED at its line's own offset: nothing accumulates,
       so a row cannot drift from the void below it, from the other pane, or from
       the overlays drawn over it (comment markers, and the result pane's caret
       and selection). A spacer sized in nominal rows could, and did. -->
  {#each lines.slice(first, last + 1) as line, k}
    <div class="line k-{kind}" style="top:{(first + k + pad) * LH}px"><span class="mk"
        >{kind === "del" ? "-" : ""}</span
      ><span class="ln"
        >{base + first + k + 1}</span
      ><span class="src"
        >{#each renderLine(line, tokLeft[base + first + k], {
            invisibles,
            hot: hots[first + k],
            finds: leftHits.get(base + first + k),
            current: currentOn(0, base + first + k),
          }) as seg}<span
            style:color={seg.color}
            class:ghost={seg.ghost}
            class:sp={seg.ghost === "space"}
            class:tb={seg.ghost === "tab"}
            class:hot={seg.hot}
            class:found={seg.found}
            class:current={seg.current}>{seg.text}</span
          >{:else}<span> </span>{/each}</span
      ></div>
  {/each}
  <!-- Rows this side does not HAVE: the block is taller because the other side
       has more lines. Hatched, because a blank row is indistinguishable from a
       real empty line — only the line numbers gave it away. Drawn as ONE element
       spanning the whole run, so the diagonals run continuously instead of
       restarting (and visibly stepping) at every row. -->
  {#if pad > 0}
    <div class="void" style="top:0px; height:{pad * LH}px" aria-hidden="true"></div>
  {/if}
  {#if fill - pad > 0}
    <div
      class="void"
      style="top:{(pad + lines.length) * LH}px; height:{(fill - pad) * LH}px"
      aria-hidden="true"
    ></div>
  {/if}
{/snippet}

{#snippet noToolbar(_region: number)}{/snippet}

{#snippet thread(th: Thread, compact: boolean)}
  <CommentThread
    thread={th}
    {compact}
    me={conn.user}
    busy={cBusy}
    onReply={(b) => replyTo(th, b)}
    onEdit={(c, b) => commentWrite(() => p4.swarmEditComment(conn, c.id, b, null, null))}
    onTask={(c, st) => commentWrite(() => p4.swarmEditComment(conn, c.id, null, st, null))}
    onArchive={(c, cl) => commentWrite(() => p4.swarmEditComment(conn, c.id, null, null, cl))}
    taskStates={(c) => p4.swarmTaskTransitions(conn, c.id).catch(() => [])}
  />
{/snippet}

<!-- Comment markers for one pane. An overlay rather than part of the rows: the
     right pane is the shared MergeResult, and rows are a uniform height, so a
     line's y is arithmetic. -->
{#snippet markers(side: "left" | "right")}
  {#each markersFor(side) as m (m.line)}
    <button
      class="cmark"
      class:task={m.threads.some((th) => th.openTask)}
      style="top:{m.y}px"
      title={`${m.threads.length} comment thread(s) on line ${m.line}`}
      onclick={(e) => {
        e.stopPropagation();
        showComments = true;
        goToThread(m.threads[0]);
      }}
    >≡</button>
  {/each}
{/snippet}

<svelte:window onkeydown={onWindowKey} onresize={measurePan} onclick={onGridClick} />

<div class="wrap">
  <div class="bar">
    <span class="name mono">{title}</span>
    {#if !waiting}
    <span class="dim">
      {changes.length} change{changes.length === 1 ? "" : "s"}{editable
        ? dirty
          ? " · unsaved edits"
          : ""
        : " · read-only"}
    </span>
    {/if}
    <span class="grow"></span>
    {#if !waiting}
    <label class="opt" title="Ignore whitespace: lines that differ only in spaces, tabs or indentation count as unchanged. The text shown is always the real text.">
      <input type="checkbox" checked={ignoreWs} onchange={(e) => setIgnoreWs(e.currentTarget.checked)} />
      ignore spaces
    </label>
    <label class="opt" title="Show spaces as · and tabs as →, at their real width.">
      <input type="checkbox" checked={invisibles} onchange={(e) => setInvisibles(e.currentTarget.checked)} />
      show spaces
    </label>
    {#if invisibles && (endings.left || endings.right)}
      <!-- The one invisible difference the diff cannot show as a change: CR is
           stripped before lines are compared, so a file that differs only in line
           endings looks identical here. -->
      <span class="dim" title="Line endings of each side. The diff ignores them, so a difference here never shows as a changed line.">
        {endings.left && endings.right && endings.left !== endings.right
          ? `${endings.left} → ${endings.right}`
          : (endings.right || endings.left)}
      </span>
    {/if}
    <span class="legend dim">
      <span class="chip add">+ local</span><span class="chip del">− other side</span>
    </span>
    {/if}
    {#if target && threads.length}
      <button
        class:on={showComments}
        onclick={() => (showComments = !showComments)}
        title={`${threads.length} comment thread${threads.length === 1 ? "" : "s"} on this file${
          placed.elsewhere.length ? ` (${placed.elsewhere.length} not on a line here)` : ""
        } — click to ${showComments ? "hide" : "show"} them`}
      >💬 {threads.length}</button>
    {/if}
    {#if changes.length > 1}
      <button onclick={() => goTo(current - 1)} title="Previous change (alt+up)">▲</button>
      <span class="dim">{current + 1}/{changes.length}</span>
      <button onclick={() => goTo(current + 1)} title="Next change (alt+down)">▼</button>
    {/if}
    <button onclick={close}>{dirty ? "Close without saving" : "Close"}</button>
    {#if editable}
      <button class="primary" disabled={!dirty || saving} onclick={save} title={rightPath}>
        {saving ? "Saving…" : "Save"}
      </button>
    {/if}
  </div>

  {#if finding}
    <FindBar
      bind:this={findBar}
      bind:query
      bind:caseSensitive
      index={hitAt}
      total={hits.length}
      onStep={stepFind}
      onClose={closeFind}
    />
  {/if}

  {#if note}
    <div class="warn">{note}</div>
  {/if}

  <!-- Something else wrote the file this window is showing. Offered, never
       done on its own: reloading throws away whatever was typed here, and even
       with nothing typed, a diff rearranging itself while it is being read is
       not a kindness. -->
  {#if changedOnDisk}
    <div class="warn stale">
      <span>
        This file has changed on disk since the window opened.
        {#if dirty}Reloading discards your unsaved edits.{/if}
      </span>
      <span class="grow"></span>
      <button onclick={reloadFromDisk}>
        {dirty ? "Reload, discarding my edits" : "Reload"}
      </button>
      <button onclick={() => (changedOnDisk = false)} title="Keep showing what the window has">
        Ignore
      </button>
    </div>
  {/if}

  {#if waiting}
    {#if waitError}
      <div class="err mono">Could not prepare the {waitWhat} of {title}: {waitError}</div>
    {:else}
      <div class="waiting"><span class="spinner"></span> Preparing the {waitWhat} of {title}…</div>
    {/if}
  {:else if error}
    <div class="err mono">{error}</div>
  {:else if loading || !ds}
    <div class="dim pad">Loading…</div>
  {:else}
    <div class="body">
    <div class="viewport" onwheel={onPanWheel}>
      <div
        class="scroll"
        class:hasbar={canPan}
        bind:this={scrollEl}
        bind:clientHeight={viewH}
        onscroll={readView}
      >
      <div
        class="grid mono"
        class:single
        bind:this={gridEl}
        style="grid-template-columns: {gridCols}; --content-w: calc(4.2em + {maxCols}ch + 20px)"
      >
        <div class="head">{leftLabel}</div>
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="head gut splitgrip" title="Drag to resize the panes" onpointerdown={splitDown}>⋮</div>
        <div class="head mid">
          {rightLabel}{#if editable}<span class="dim"> — editable</span>{/if}
        </div>

        <div
          class="col"
          style="height:{total}px"
          bind:this={paneEls[0]}
          onscroll={() => onPaneScroll(0)}
        >
          {#each blocks as b, i (i)}
            <div
              class="rgn"
              class:change={b.kind !== "same"}
              data-change={b.kind === "same" ? undefined : i}
              style="top:{tops[i]}px; height:{rows[i] * LH}px"
            >
              {@render pane(
              b.left,
              b.lhot,
              starts[i].l - 1,
              leftKind(i),
              rows[i] - b.left.length,
              tops[i],
              b.leftPad,
            )}
            </div>
          {/each}
          {@render markers("left")}
        </div>

        <!-- Two columns of buttons: the whole block on the right, one line of it
             on the left. They have separate homes rather than sharing a slot,
             because a control that appears where another one was is a control
             you cannot aim at. The line arrows are drawn only for the rows on
             screen — a file of changes would otherwise put thousands of buttons
             in the DOM — and only show on hover, since the block arrow is the
             one wanted most of the time.
             The gutter background doubles as the split-drag handle. -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="col gut splitgrip" style="height:{total}px" onpointerdown={splitDown}>
          {#each blocks as _b, i (i)}
            {#if !settled[i]}
              <div class="revwrap" style="top:{tops[i]}px">
                {#if editable}
                  <!-- Points the way the text moves: from the reference side into
                       the local file. -->
                  <button
                    class="rev"
                    title="Revert this block — take {leftLabel} into the local file"
                    onclick={() => revertBlock(i)}>▶</button
                  >
                {:else}
                  <span class="dim ro" title="Read-only diff">•</span>
                {/if}
              </div>
              {#if editable}
                {@const w = windowOf(tops[i], rows[i])}
                {#each Array.from({ length: Math.max(0, w.last - w.first + 1) }, (_, n) => w.first + n) as k (k)}
                  {#if lineTake(i, k)}
                    <div class="linewrap" style="top:{tops[i] + k * LH}px">
                      <button
                        class="rev line"
                        title="Take this one line from {leftLabel}"
                        onclick={() => takeLine(i, k)}>›</button
                      >
                    </div>
                  {/if}
                {/each}
              {/if}
            {/if}
          {/each}
        </div>

        <div class="resultcol" bind:this={paneEls[1]} onscroll={() => onPaneScroll(1)}>
          <MergeResult
            docState={ds}
            {rows}
            starts={starts.map((s) => s.r)}
            {kinds}
            tokens={tokRight}
            showInvisibles={invisibles}
            hotOf={(region, line) => blocks[region]?.rhot[line] ?? null}
            findsOf={(abs) => rightHits.get(abs)}
            occurrences={occurQuery}
            currentOf={(abs) => currentOn(1, abs)}
            lineHeight={LH}
            toolbarHeight={TOOLBAR}
            toolbar={noToolbar}
            onAction={apply}
          />
          {@render markers("right")}
        </div>
        </div>
        {#if marginBottom > total}<div style="height:{marginBottom - total}px" aria-hidden="true"></div>{/if}
      </div>
      {#if canPan}
        <!-- On the grid's own column template, so each bar is exactly as wide as
             the pane above it. -->
      <!-- The row stops at the vertical scrollbar, so its columns match the panes'
           (which are fractions of the scroller's CLIENT width). The ruler is an
           overlay on top of the content rather than a column, so it is not
           subtracted here — the last bar just keeps clear of it. -->
        <div class="hbars" style="grid-template-columns: {gridCols}; right: {barWidth}px">
          <div
            class="hbar"
            bind:this={barEls[0]}
            bind:clientWidth={barWs[0]}
            onscroll={() => onBarScroll(0)}
          >
            <div class="hspace" style="width:{spacerW(0)}px"></div>
          </div>
          <div class="hgut"></div>
          <div
            class="hbar"
            style="margin-right: {marks.length ? 11 : 0}px"
            bind:this={barEls[1]}
            bind:clientWidth={barWs[1]}
            onscroll={() => onBarScroll(1)}
          >
            <div class="hspace" style="width:{spacerW(1)}px"></div>
          </div>
        </div>
      {/if}
      {#if marks.length}
        <OverviewRuler
          marks={findMarks.length ? [...marks, ...findMarks] : marks}
          offsetRight={barWidth}
          onPick={onPickMark}
          onSeek={seek}
        />
      {/if}
    </div>
    {#if target && showComments}
      <div class="cpanel">
        <div class="chead">
          Comments
          <span class="dim small">
            — review #{target.review}{cLoading ? " · loading…" : ""}
          </span>
          <span class="grow"></span>
          {#if onLines.length}
            <button class="cjump" onclick={() => jumpComment(-1)} title="Previous comment">▲</button>
            <span class="dim small">{focusAt >= 0 ? focusAt + 1 : "–"}/{onLines.length}</span>
            <button class="cjump" onclick={() => jumpComment(1)} title="Next comment">▼</button>
          {/if}
          <button class="link" onclick={() => void loadComments()} disabled={cLoading}>refresh</button>
          <button class="link" onclick={() => (showComments = false)}>hide</button>
        </div>
        <div class="ctop">
          {#if cError}
            <div class="err mono small">{cError}</div>
          {/if}
          {#if target.relocate}
            <div class="small hint">
              <span class="dim">Placed where their code is in this file now.</span>
              <button
                class="link"
                disabled={openingShelf}
                onclick={() => void openShelvedVersion()}
                title="Open the review's latest shelved version of this file, where Alt+click adds a comment"
              >{openingShelf ? "opening…" : "Open the shelved version to comment"}</button>
            </div>
          {:else}
            <div class="dim small hint">Alt+click a line in either pane to comment on it.</div>
          {/if}
          {#if threads.length === 0 && !cLoading}
            <div class="dim small">Nothing has been said about this file yet.</div>
          {/if}
          {#each placed.elsewhere as th (th.root.id)}
            <div class="tw" class:focus={focusThread === th.root.id}>
              <div class="tgo dim">
                {#if target.relocate}
                  line {th.rightLine || th.leftLine} of v{th.version} — that code has changed since
                {:else if th.file}
                  v{th.version} — not shown here
                {:else}
                  on the review
                {/if}
              </div>
              {@render thread(th, false)}
            </div>
          {/each}
        </div>
        <!-- Each thread at the height of its line, moving with the diff. -->
        <div
          class="cmargin"
          bind:this={marginEl}
          onwheel={(e) => scrollEl && (scrollEl.scrollTop += e.deltaY)}
        >
          <div class="cmargin-in" style="transform: translateY({marginShift}px)">
            {#each marginItems as it (it.key)}
              <div
                class="mitem tw"
                class:focus={it.th !== null && focusThread === it.th.root.id}
                style="top:{it.top}px"
                bind:clientHeight={itemH[it.key]}
              >
                {#if it.th}
                  {#if it.side === "left" || placed.changed.has(it.th.root.id)}
                    <div class="tgo dim">
                      {it.side === "left" ? leftLabel : ""}{placed.changed.has(it.th.root.id)
                        ? `${it.side === "left" ? " · " : ""}code changed since this comment`
                        : ""}
                    </div>
                  {/if}
                  {@render thread(it.th, true)}
                {:else if compose}
                  <div class="composer">
                    <div class="small">
                      New comment on <b>{compose.side === "left" ? leftLabel : rightLabel}</b> line {compose.line}
                    </div>
                    <!-- svelte-ignore a11y_autofocus -->
                    <textarea
                      bind:value={composeDraft}
                      rows="3"
                      autofocus
                      placeholder="Comment on this line…"
                      onkeydown={(e) => {
                        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          addComment();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          compose = null;
                        }
                      }}
                    ></textarea>
                    <div class="crow">
                      <button disabled={cBusy || !composeDraft.trim()} onclick={addComment}>Comment</button>
                      <label class="opt" title="Swarm tracks an open task until someone marks it addressed and verified.">
                        <input type="checkbox" bind:checked={composeTask} />
                        as a task
                      </label>
                      <button class="link" onclick={() => (compose = null)}>cancel</button>
                    </div>
                    <div class="dim small">Ctrl+Enter posts — everyone on the review is mailed.</div>
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        </div>
      </div>
    {/if}
    </div>
  {/if}
</div>

<!-- Safe mode queues its approvals per window: without this, saving an edit or
     posting a comment from here would wait on a dialog only the main window
     renders. -->
<ApprovalDialog />

<style>
  :global(body) {
    margin: 0;
    background: var(--bg, #1b1b1b);
    color: var(--text, #ddd);
  }
  .wrap {
    display: flex;
    flex-direction: column;
    height: 100vh;
    font-size: 12px;
  }
  .mono {
    font-family: var(--mono, ui-monospace, Consolas, monospace);
  }
  .dim {
    color: var(--text-dim, #999);
  }
  .pad {
    padding: 12px;
  }
  .waiting {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 16px;
    color: var(--text-dim, #999);
  }
  .spinner {
    width: 14px;
    height: 14px;
    border: 2px solid var(--border, #444);
    border-top-color: var(--accent, #4a7);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .grow {
    flex: 1;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border, #333);
    background: var(--bg-panel, #232323);
    flex: none;
  }
  .name {
    font-weight: 600;
  }
  .opt {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--text-dim);
    cursor: pointer;
    white-space: nowrap;
  }
  /* The part of the line that actually changed. Strong enough to find at a
     glance, weak enough to read the code through. */
  /* A match keeps its syntax colour and takes a wash behind it; the one the
     find bar is ON takes a stronger one, so stepping is visible without
     reading the counter. */
  /* Another occurrence of what is selected: present, but not a search result. */
  :global(::highlight(occur)) {
    background-color: rgba(170, 178, 190, 0.16);
  }
  /* The browser's selection, in the colour the result pane draws its own in. */
  .col :global(::selection) {
    background: rgba(217, 141, 58, 0.28);
  }
  .src :global(.found) {
    background: rgba(232, 192, 90, 0.25);
    border-radius: 2px;
  }
  .src :global(.current) {
    background: rgba(232, 192, 90, 0.6);
  }
  .src :global(.hot) {
    background: rgba(217, 135, 58, 0.3);
    border-radius: 2px;
  }
  /* Whitespace marks: present, but never competing with the code. */
  .src :global(.ghost) {
    color: var(--text-dim);
    opacity: 0.55;
  }
  /* The marks are drawn, never written: the text keeps its real spaces and
     tabs, so a double click stops at a space and a copy carries no mark. Each
     one is its own span, and its mark is the font's glyph laid over it. */
  .src :global(.ghost.sp),
  .src :global(.ghost.tb) {
    position: relative;
  }
  .src :global(.ghost.sp)::before,
  .src :global(.ghost.tb)::before {
    position: absolute;
    left: 0;
  }
  .src :global(.ghost.sp)::before {
    content: "\00b7";
  }
  .src :global(.ghost.tb)::before {
    content: "\2192";
  }
  .legend {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 10px;
  }
  .chip {
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid currentColor;
  }
  .chip.add {
    color: #7cc47c;
  }
  .chip.del {
    color: #d9873a;
  }
  .warn {
    flex: none;
    padding: 6px 10px;
    font-size: 12px;
    line-height: 1.4;
    color: #f0c674;
    background: color-mix(in srgb, #f0c674 12%, transparent);
    border-bottom: 1px solid color-mix(in srgb, #f0c674 40%, transparent);
  }
  .stale {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .stale button {
    font-size: 11px;
    padding: 1px 8px;
    flex: none;
  }
  .err {
    padding: 10px;
    color: var(--warn, #d9a33a);
    white-space: pre-wrap;
  }
  .hbars {
    position: absolute;
    left: 0;
    /* `right` comes from the markup: it depends on the scrollbar width and
       whether the ruler is there. */
    bottom: 0;
    display: grid;
    height: 12px;
    background: var(--bg-panel);
    border-top: 1px solid var(--border);
    z-index: 3;
  }
  .hbar {
    overflow-x: auto;
    overflow-y: hidden;
    min-width: 0;
  }
  /* The gutter column, so the two bars read as belonging to their own panes. */
  .hgut {
    border-left: 1px solid var(--border);
    border-right: 1px solid var(--border);
  }
  .hspace {
    height: 1px;
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .viewport {
    position: relative;
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
  }
  /* The comment panel: its own column beside the panes, so the diff keeps every
     pixel it had when there is nothing to discuss. */
  .cpanel {
    flex: 0 0 340px;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border-left: 1px solid var(--border, #333);
    background: var(--bg-panel, #232323);
  }
  .chead {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    border-bottom: 1px solid var(--border, #333);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .chead .dim,
  .chead .link {
    text-transform: none;
    letter-spacing: normal;
  }
  .bar button.on {
    border-color: var(--accent, #4a7);
  }
  .cjump {
    padding: 0 5px;
    font-size: 10px;
    line-height: 16px;
  }
  .ctop {
    flex: none;
    max-height: 35%;
    overflow: auto;
    padding: 6px;
    border-bottom: 1px solid var(--border, #333);
  }
  .cmargin {
    flex: 1;
    min-height: 0;
    position: relative;
    overflow: hidden;
  }
  .cmargin-in {
    position: absolute;
    inset: 0 0 auto 0;
  }
  .mitem {
    position: absolute;
    left: 6px;
    right: 6px;
    background: var(--bg-panel, #232323);
    border: 1px solid var(--border, #333);
    padding: 2px 6px;
  }
  .small {
    font-size: 11px;
  }
  .hint {
    padding-bottom: 6px;
  }
  .composer {
    border: 1px solid var(--border, #333);
    border-radius: 4px;
    padding: 6px;
    margin-bottom: 8px;
  }
  .composer textarea {
    width: 100%;
    box-sizing: border-box;
    font-family: var(--mono, ui-monospace, Consolas, monospace);
    font-size: 12px;
    resize: vertical;
  }
  .crow {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-top: 4px;
  }
  .tw {
    border-radius: 4px;
    margin-bottom: 4px;
  }
  .tw.focus {
    outline: 1px solid var(--accent, #4a7);
  }
  .tgo {
    display: block;
    font-size: 11px;
    padding-bottom: 2px;
  }
  button.link {
    background: none;
    border: none;
    padding: 0;
    color: inherit;
    font: inherit;
    font-size: 11px;
    text-decoration: underline;
    cursor: pointer;
    opacity: 0.85;
  }
  button.link:hover {
    opacity: 1;
  }
  /* The marker beside a commented line. Inside the scrolling column, so it moves
     with the code it belongs to. */
  .cmark {
    position: absolute;
    left: 0;
    width: 1em;
    height: 17.4px;
    padding: 0;
    line-height: 17.4px;
    background: none;
    border: none;
    color: var(--accent, #4a7);
    font-size: 11px;
    cursor: pointer;
    z-index: 2;
  }
  .cmark.task {
    color: var(--writable);
  }
  .cmark:hover {
    background: color-mix(in srgb, var(--accent, #4a7) 25%, transparent);
  }
  /* Room for the pinned pan bar, so it does not sit on top of the last line. */
  .scroll.hasbar {
    padding-bottom: 12px;
  }
  .scroll {
    flex: 1;
    overflow: auto;
    min-height: 0;    /* Rows come and go as this scrolls, and Chromium's scroll anchoring reacts to
       that by "correcting" scrollTop toward whatever element it had anchored to
       — which, when the anchor is a row we just replaced with a spacer, throws
       the view a long way at random. A virtualized list has to opt out. */
    overflow-anchor: none;
  }
  .grid {
    display: grid;
    /* columns come from the inline style (movable split) */
    align-items: start;
  }
  .splitgrip {
    cursor: col-resize;
    user-select: none;
  }
  /* Single-pane (added file): the zero-width columns must not leave stray
     borders, and there is nothing to drag. */
  .grid.single .col,
  .grid.single .head {
    border-right: none;
  }
  .grid.single .head:not(.mid) {
    padding: 0;
  }
  .grid.single .splitgrip {
    cursor: default;
    pointer-events: none;
  }
  .head {
    position: sticky;
    top: 0;
    z-index: 2;
    padding: 5px 8px;
    font-size: 11px;
    font-weight: 600;
    color: var(--text-dim, #999);
    background: var(--bg-alt, #1f1f1f);
    border-bottom: 1px solid var(--border, #333);
    border-right: 1px solid var(--border, #333);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .head.mid {
    color: var(--text, #ddd);
  }
  .col {
    position: relative;
    border-right: 1px solid var(--border, #333);
    /* Sideways is the pane's own scroll; vertical belongs to the whole grid. */
    overflow-x: auto;
    overflow-y: hidden;
    min-width: 0;
    /* The pane is as tall as the file, so its own scrollbar would sit at the
       bottom of the document, out of reach. Hidden: shift+wheel and trackpad
       gestures do the panning. */
    scrollbar-width: none;
  }
  .col::-webkit-scrollbar {
    height: 0;
  }
  .col.gut {
    background: var(--bg-alt, #1f1f1f);
    text-align: center;
  }
  .head.gut {
    padding: 5px 0;
  }
  /* The block’s own arrow keeps the right half of the gutter; the per-line ones
     take the left. Fixed halves, so neither ever moves under the pointer — and
     each button is CLIPPED to its half, because a button wider than its slot
     overflows both ways and the one drawn later then swallows the other’s
     clicks. Which is exactly what happened when the halves were too narrow. */
  .revwrap,
  .linewrap {
    position: absolute;
    height: 17.4px;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .revwrap {
    left: 50%;
    right: 0;
    z-index: 2; /* the block arrow wins any overlap: it is the one wanted most */
  }
  .linewrap {
    left: 0;
    right: 50%;
    z-index: 1;
  }
  .revwrap > *,
  .linewrap > * {
    max-width: 100%;
    box-sizing: border-box;
  }
  /* Quiet until the gutter is pointed at: the whole-block arrow is what is
     wanted most of the time, and a column of arrows would drown it. Hidden means
     hidden — an invisible button that still takes clicks is a trap. */
  .rev.line {
    opacity: 0;
    pointer-events: none;
    transition: opacity 90ms linear;
  }
  .col.gut:hover .rev.line {
    opacity: 0.55;
    pointer-events: auto;
  }
  .col.gut:hover .rev.line:hover {
    opacity: 1;
  }
  .rev {
    padding: 0 3px;
    height: 14px;
    line-height: 12px;
    font-size: 10px;
    opacity: 0.65;
  }
  .rev:hover {
    opacity: 1;
    border-color: var(--accent, #d98d3a);
    color: var(--accent, #d98d3a);
  }
  .ro {
    font-size: 10px;
    opacity: 0.5;
  }
  .resultcol {
    position: relative; /* the comment markers are absolute inside it */
    background: rgba(255, 255, 255, 0.02);
    /* Same as .col: sideways here, vertical on the grid. */
    overflow-x: auto;
    overflow-y: hidden;
    min-width: 0;
    scrollbar-width: none;
  }
  .resultcol::-webkit-scrollbar {
    height: 0;
  }
  .rgn {
    position: absolute;
    left: 0;
    right: auto;
    /* Wide enough for the longest line, from --content-w (set on the grid): the
       panes are monospace, so that width is arithmetic rather than a measurement,
       and it does not depend on intrinsic sizing reaching through an absolutely
       positioned box. Never narrower than the pane, so backgrounds still span. */
    width: max(100%, var(--content-w, 100%));
    overflow: hidden;
  }
  /* Stands in for rows outside the window: height only. */
  .pad {
    flex: none;
  }
  .line {
    position: absolute;
    left: 0;
    display: flex;
    width: max(100%, var(--content-w, 100%));
    align-items: flex-start;
    line-height: 1.45;
    height: 17.4px;
    border-left: 3px solid transparent;
    box-sizing: border-box;
  }
  .src {
    white-space: pre;
    tab-size: 4;
    min-width: 0;
    padding-right: 6px;
  }
  .mk {
    flex: none;
    width: 1em;
    text-align: center;
    user-select: none;
  }
  /* A row that does not exist on this side. Faint diagonal hatching reads as
     "nothing here" without competing with the add/drop colours. */
  .void {
    position: absolute;
    left: 0;
    width: max(100%, var(--content-w, 100%));
    /* Ramped stops, not hard ones: a hard edge at -45deg lands between device
       pixels at fractional display scaling and the stripes come out jittery.
       Ramping lets them anti-alias, and the alpha is the only opacity knob. */
    background-image: repeating-linear-gradient(
      -45deg,
      transparent 0px,
      rgba(255, 255, 255, 0.16) 1px,
      rgba(255, 255, 255, 0.16) 2px,
      transparent 3px,
      transparent 9px
    );
  }
  .ln {
    flex: none;
    width: 3.2em;
    padding-right: 8px;
    text-align: right;
    color: var(--text-dim, #999);
    opacity: 0.55;
    user-select: none;
  }
  /* Same scale as the resolve window: green is kept, orange is dropped. */
  .k-del {
    background: rgba(217, 135, 58, 0.14);
    border-left-color: #d9873a;
  }
  .k-del .mk {
    color: #d9873a;
  }
  button {
    background: var(--bg-alt, #1f1f1f);
    color: inherit;
    border: 1px solid var(--border, #333);
    border-radius: 4px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .primary {
    border-color: var(--accent, #d98d3a);
    color: var(--accent, #d98d3a);
  }
</style>
