<script lang="ts">
  //! The editable result pane, drawn from the merge document model.
  //!
  //! We own the caret and the rendering; the browser only ever sees a hidden
  //! textarea that absorbs input. That is how editors do it, and it is why dead
  //! keys and IME work: composition happens in a real text control positioned at
  //! the caret, and we take the finished text from it. Nothing the browser does to
  //! that textarea can touch the document.
  import { onMount, tick, untrack, type Snippet } from "svelte";
  import { selectionsOf, type Caret, type DocState, type MergeAction } from "$lib/mergedoc";
  import { shortcuts } from "$lib/shortcuts.svelte";
  import { renderLine } from "$lib/invisibles";
  import { rowWindow } from "$lib/rowwindow";
  import { rangesInLine } from "$lib/find";
  import type { TokenRun } from "$lib/syntax";

  // NOT named `state`: that shadows the $state rune, and `$state` would then read
  // as a store subscription.
  let {
    docState,
    rows,
    starts,
    kinds,
    tokens,
    lineHeight,
    toolbarHeight,
    toolbar,
    showInvisibles = false,
    hotOf,
    findsOf,
    currentOf,
    occurrences = "",
    onAction,
  }: {
    /** The document and every cursor in it. Selections live here too, so the
     *  pane cannot draw a selection the model does not have. */
    docState: DocState;
    /** Aligned row count per region index (max of the three panes). */
    rows: number[];
    /** First line number of each region in the merged file. */
    starts: number[];
    /** Band kind per region: add | del | vs | keep | "". */
    kinds: string[];
    /** Colouring by ABSOLUTE line index in the merged file — the same index
     *  `starts` counts in, less one (it is 1-based). Sparse: a line not yet
     *  coloured has no entry. */
    tokens: (TokenRun[] | undefined)[];
    lineHeight: number;
    toolbarHeight: number;
    /** Rendered inside a conflict region, above its lines. */
    toolbar: Snippet<[number]>;
    /** Draw spaces and tabs. Widths are unchanged by design (see invisibles.ts),
     *  so the caret and click mapping are unaffected. */
    showInvisibles?: boolean;
    /** The changed span of a line, when the host knows one (the diff window does:
     *  its blocks carry the ranges). Highlighting it keeps a one-character edit
     *  from reading as a whole changed line. */
    hotOf?: (region: number, line: number) => readonly [number, number] | null;
    /** Search matches on a line, by its ABSOLUTE index in this pane's file —
     *  the same index `tokens` is keyed by. The host owns the search; this pane
     *  only draws what it is handed. */
    findsOf?: (abs: number) => readonly (readonly [number, number])[] | undefined;
    currentOf?: (abs: number) => readonly [number, number] | null;
    /** Text the host has selected: its other appearances are marked, per drawn
     *  row, so the cost does not depend on the size of the file. */
    occurrences?: string;
    onAction: (a: MergeAction) => void;
  } = $props();

  const MARK: Record<string, string> = { add: "+", del: "-", vs: "!", keep: "=" };

  let sink: HTMLTextAreaElement | undefined = $state();
  let pane: HTMLDivElement | undefined = $state();
  let composing = $state(false);

  /** Top of each region, in px: rows above it plus a strip for each conflict. */
  const tops = $derived.by(() => {
    let y = 0;
    return docState.doc.regions.map((r, i) => {
      const at = y;
      y += (rows[i] ?? r.lines.length) * lineHeight + (r.conflict ? toolbarHeight : 0);
      return at;
    });
  });
  const total = $derived(
    docState.doc.regions.reduce(
      (sum, r, i) => sum + (rows[i] ?? r.lines.length) * lineHeight + (r.conflict ? toolbarHeight : 0),
      0,
    ),
  );

  /** Each caret's row and the text before it on that row — one entry per cursor,
   *  in document order, with the focus one flagged (that is the one the view
   *  follows and where the input sink sits). */
  const caretsAt = $derived.by(() => {
    return docState.cursors.map((cur, n) => {
      const c = cur.head;
      const i = docState.doc.regions.findIndex((r) => r.region === c.region);
      if (i < 0) return null;
      const r = docState.doc.regions[i];
      const top = tops[i] + (r.conflict ? toolbarHeight : 0) + Math.min(c.line, r.lines.length) * lh;
      const line = r.lines[c.line] ?? "";
      return { top, prefix: line.slice(0, c.col), focus: n === docState.focus };
    });
  });
  /** The carets blink while the input sink has the focus (app and pane focused). */
  let sinkFocused = $state(false);
  /** Whether the app's window is the active one. */
  let appFocused = $state(document.hasFocus());
  /** Bumped when a caret moves, so the blink restarts visible and a moving caret stays solid. */
  let blinkEpoch = $state(0);
  $effect(() => {
    void caretsAt;
    void caretLefts;
    untrack(() => blinkEpoch++);
  });

  /** The focus caret: what scrolling and the input sink follow. */
  const caretAt = $derived(caretsAt[docState.focus] ?? caretsAt.find((c) => c) ?? null);

  // --- what is on screen -----------------------------------------------------
  // Only the visible rows are rendered: a big file otherwise puts every line of
  // every region in the DOM, and scrolling then costs a style recalc and a
  // repaint over hundreds of thousands of nodes.
  const OVERSCAN = 24; // rows either side, so a fast scroll shows no blank band
  let viewTop = $state(0);
  let viewH = $state(1200);

  /** The rows of one region worth rendering. */
  function windowOf(i: number, lines: number) {
    const r = docState.doc.regions[i];
    const base = tops[i] + (r.conflict ? toolbarHeight : 0);
    return rowWindow(viewTop, viewH, base, lines, lineHeight, OVERSCAN);
  }
  /** Regions with any row on screen. The rest are an empty box of the right
   *  height, which is all the layout needs from them. */
  const visRegions = $derived.by(() => {
    const out = new Set<number>();
    docState.doc.regions.forEach((r, i) => {
      const h = (rows[i] ?? r.lines.length) * lineHeight + (r.conflict ? toolbarHeight : 0);
      if (tops[i] < viewTop + viewH + OVERSCAN * lineHeight &&
          tops[i] + h > viewTop - OVERSCAN * lineHeight) {
        out.add(i);
      }
    });
    return out;
  });

  let probe: HTMLSpanElement | undefined = $state();
  /** x of each caret, measured — same index as `caretsAt`. */
  let caretLefts = $state<number[]>([]);
  const caretLeft = $derived(caretLefts[docState.focus] ?? 0);
  /** One row's height, and the only one anything uses.
   *
   *  It used to be MEASURED, because rows were stacked in flow and the browser
   *  snaps a fractional CSS height (12px * 1.45 = 17.4) to a device-pixel
   *  multiple — 17.3906 at 125% scaling — so `line * 17.4` drifted from where
   *  the rows had actually landed. Rows are placed by this arithmetic now, so
   *  there is nothing left to drift against: what the browser does with each
   *  row's own painted height no longer decides where the next one starts. */
  const lh = $derived(lineHeight);

  /** Width of `text` as this pane renders it. The probe carries the same font,
   *  white-space and tab-size as a code line, so measuring beats computing:
   *  tabs, ch units and font metrics cannot get out of step with the rendering. */
  function widthOf(text: string): number {
    if (!probe) return 0;
    probe.textContent = text;
    return probe.getBoundingClientRect().width;
  }
  /** Where the code column starts, in the pane's own coordinates — the frame the
   *  carets and selection bands are positioned in.
   *
   *  Measured as a DIFFERENCE of two rects rather than with `offsetLeft`, whose
   *  reference is whichever ancestor happens to be positioned: the rows became
   *  positioned when they started being placed instead of stacked, which
   *  silently reparented the measurement onto the row and dropped its 3px left
   *  border from the answer. Both rects move together under the horizontal pan,
   *  so their difference needs no scroll term. */
  function gutter(): number {
    const code = pane?.querySelector(".code") as HTMLElement | null;
    if (!code || !pane) return 0;
    return code.getBoundingClientRect().left - pane.getBoundingClientRect().left;
  }

  /** Rectangles covering the selections, one per selected line — every cursor's,
   *  so N selections show at once. */
  const bands = $derived.by(() => {
    if (!probe) return [];
    const out: { top: number; left: number; width: number }[] = [];
    for (const { from, to } of selectionsOf(docState)) out.push(...bandsFor(from, to));
    return out;
  });

  function bandsFor(from: Caret, to: Caret): { top: number; left: number; width: number }[] {
    const fi = docState.doc.regions.findIndex((r) => r.region === from.region);
    const ti = docState.doc.regions.findIndex((r) => r.region === to.region);
    if (fi < 0 || ti < 0) return [];
    const gut = gutter();
    const out: { top: number; left: number; width: number }[] = [];
    for (let i = fi; i <= ti; i++) {
      const r = docState.doc.regions[i];
      const base = tops[i] + (r.conflict ? toolbarHeight : 0);
      const first = i === fi ? from.line : 0;
      const last = i === ti ? to.line : r.lines.length - 1;
      for (let l = first; l <= last && l < r.lines.length; l++) {
        const line = r.lines[l];
        const a0 = i === fi && l === from.line ? from.col : 0;
        const b0 = i === ti && l === to.line ? to.col : line.length;
        const x1 = gut + widthOf(line.slice(0, a0));
        const x2 = gut + widthOf(line.slice(0, b0));
        // A selected line-break shows as a sliver, so an empty line still reads
        // as selected.
        const w = Math.max(x2 - x1, b0 >= line.length && !(i === ti && l === to.line) ? 4 : 0);
        out.push({ top: base + l * lh, left: x1, width: w });
      }
    }
    return out;
  }

  // Re-measure whenever a caret or the text under it changes.
  $effect(() => {
    const cs = caretsAt;
    if (!probe) return;
    const gut = gutter();
    caretLefts = cs.map((c) => (c ? gut + widthOf(c.prefix) : 0));
  });

  // The editor's own bindings (add a caret above/below) are rebindable like the
  // rest, and this pane lives in its own window — so the registry is loaded here.
  onMount(() => {
    void shortcuts.init();
    // The scroller is the host's, not ours, so the window is read from it.
    const box = scrollBox();
    if (!box) return;
    const read = () => {
      viewTop = box.scrollTop;
      viewH = box.clientHeight;
    };
    read();
    box.addEventListener("scroll", read, { passive: true });
    const ro = new ResizeObserver(read);
    ro.observe(box);
    return () => {
      box.removeEventListener("scroll", read);
      ro.disconnect();
    };
  });

  /** Keep the caret visible without yanking the view around, in both directions:
   *  typing past the right edge of a long line has to bring the view along, the
   *  same as typing past the bottom. */
  async function reveal() {
    await tick();
    if (!pane || !caretAt) return;
    const box = pane.closest(".scroll") as HTMLElement | null;
    if (box) {
      const y = pane.offsetTop + caretAt.top;
      if (y < box.scrollTop + lineHeight) box.scrollTop = Math.max(0, y - lineHeight * 3);
      else if (y + lineHeight > box.scrollTop + box.clientHeight - lineHeight)
        box.scrollTop = y - box.clientHeight + lineHeight * 4;
    }
    // The pane's own column is what pans; a caret at x needs a little air on
    // either side so the character being typed is not against the frame.
    const hbox = pane.parentElement;
    if (!hbox || hbox.scrollWidth <= hbox.clientWidth) return;
    const margin = 40;
    const x = caretLeft;
    if (x < hbox.scrollLeft + margin) hbox.scrollLeft = Math.max(0, x - margin * 2);
    else if (x > hbox.scrollLeft + hbox.clientWidth - margin)
      hbox.scrollLeft = x - hbox.clientWidth + margin * 2;
  }

  export function focus() {
    sink?.focus({ preventScroll: true });
  }

  function act(a: MergeAction) {
    onAction(a);
    void reveal();
  }

  let dragging = $state(false);
  let lastMouse: { x: number; y: number } | null = null;
  let scroller: number | null = null;

  function scrollBox(): HTMLElement | null {
    return (pane?.closest(".scroll") as HTMLElement) ?? null;
  }
  /** Rows that fit in the viewport — the size of a page. */
  function viewportRows(): number {
    const box = scrollBox();
    return box ? box.clientHeight / lineHeight : 20;
  }

  /** While dragging past an edge, keep scrolling and keep extending. */
  function autoscroll() {
    if (scroller !== null) return;
    scroller = window.setInterval(() => {
      const box = scrollBox();
      if (!dragging || !box || !lastMouse) return stopScroll();
      const r = box.getBoundingClientRect();
      const above = r.top + lineHeight - lastMouse.y;
      const below = lastMouse.y - (r.bottom - lineHeight);
      const step = above > 0 ? -Math.min(4 * lineHeight, above) : below > 0 ? Math.min(4 * lineHeight, below) : 0;
      if (!step) return;
      box.scrollTop += step;
      // The content moved under the pointer, so re-read the position from it.
      extendTo(lastMouse.x, lastMouse.y);
    }, 50);
  }
  function stopScroll() {
    if (scroller !== null) window.clearInterval(scroller);
    scroller = null;
  }

  /** Which region, line and column a point maps to. */
  function hit(clientX: number, clientY: number): Caret | null {
    if (!pane) return null;
    const box = pane.getBoundingClientRect();
    const y = clientY - box.top;
    // Which region owns this y, then which of its lines.
    let idx = 0;
    for (let i = 0; i < tops.length; i++) if (y >= tops[i]) idx = i;
    const r = docState.doc.regions[idx];
    const inner = y - tops[idx] - (r.conflict ? toolbarHeight : 0);
    const line = Math.max(0, Math.min(Math.floor(inner / lh), Math.max(0, r.lines.length - 1)));
    const x = clientX - box.left - gutter();
    return { region: r.region, line, col: columnAtX(r.lines[line] ?? "", x) };
  }

  function place(e: MouseEvent, extend = false) {
    const caret = hit(e.clientX, e.clientY);
    if (!caret) return;
    act({ t: "caret", caret, extend });
    focus();
  }
  function extendTo(clientX: number, clientY: number) {
    const caret = hit(clientX, clientY);
    if (caret) act({ t: "caret", caret, extend: true });
  }

  function onDown(e: MouseEvent) {
    if (e.button !== 0) return;
    const caret = hit(e.clientX, e.clientY);
    if (!caret) return;
    focus();
    if (e.detail >= 3) {
      act({ t: "selectLine", caret });
      return;
    }
    if (e.detail === 2) {
      act({ t: "selectWord", caret });
      return;
    }
    if (e.altKey) {
      // Alt-click drops another cursor without disturbing the ones already down.
      act({ t: "caret", caret, add: true });
      return;
    }
    dragging = true;
    lastMouse = { x: e.clientX, y: e.clientY };
    act({ t: "caret", caret, extend: e.shiftKey });
  }
  function onMove(e: MouseEvent) {
    if (!dragging) return;
    e.preventDefault();
    lastMouse = { x: e.clientX, y: e.clientY };
    extendTo(e.clientX, e.clientY);
    autoscroll();
  }
  function onUp() {
    dragging = false;
    lastMouse = null;
    stopScroll();
  }

  /** The character index whose rendered edge is nearest `x`, by binary search over
   *  measured prefixes — correct through tabs and any font. */
  function columnAtX(line: string, x: number): number {
    if (x <= 0) return 0;
    let lo = 0;
    let hi = line.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (widthOf(line.slice(0, mid)) <= x) lo = mid;
      else hi = mid - 1;
    }
    if (lo >= line.length) return line.length;
    const before = widthOf(line.slice(0, lo));
    const after = widthOf(line.slice(0, lo + 1));
    return x - before <= after - x ? lo : lo + 1;
  }

  function onKey(e: KeyboardEvent) {
    if (composing) return;
    // The editor's own bindings first: they are the only ones that may claim an
    // Alt combination, which otherwise belongs to the window.
    const bound = shortcuts.match(e, ["editor"]);
    if (bound === "addCaretAbove" || bound === "addCaretBelow") {
      e.preventDefault();
      act({ t: "addCursor", dir: bound === "addCaretAbove" ? -1 : 1 });
      return;
    }
    if (bound === "addCaretNextMatch") {
      e.preventDefault();
      act({ t: "addCursorMatch" });
      return;
    }
    if (e.key === "Escape" && docState.cursors.length > 1) {
      // Back to one caret. Only when there is something to collapse, so Escape
      // keeps whatever meaning the window gives it otherwise.
      e.preventDefault();
      act({ t: "collapse" });
      return;
    }
    // Alt combinations belong to the window (change navigation); let them bubble.
    // Typed characters arrive through `input`, not keydown, so nothing is lost —
    // including AltGr, which reports as ctrl+alt.
    if (e.altKey && !e.ctrlKey) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === "z") {
      e.preventDefault();
      act(e.shiftKey ? { t: "redo" } : { t: "undo" });
      return;
    }
    if (ctrl && e.key.toLowerCase() === "s") {
      e.preventDefault();
      act({ t: "save" });
      return;
    }
    if (ctrl && e.key.toLowerCase() === "y") {
      e.preventDefault();
      act({ t: "redo" });
      return;
    }
    if (ctrl && e.key.toLowerCase() === "a") {
      e.preventDefault();
      act({ t: "selectAll" });
      return;
    }
    if (ctrl && (e.key.toLowerCase() === "c" || e.key.toLowerCase() === "x")) {
      e.preventDefault();
      act({ t: "copy", cut: e.key.toLowerCase() === "x" });
      return;
    }
    if (ctrl && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      act({ t: "move", dir: e.key === "ArrowLeft" ? "wordLeft" : "wordRight", extend: e.shiftKey });
      return;
    }
    if (ctrl && (e.key === "Backspace" || e.key === "Delete")) {
      e.preventDefault();
      act({ t: "deleteWord", forward: e.key === "Delete" });
      return;
    }
    if (ctrl) return; // leave the rest of the ctrl space alone for now
    const moves: Record<string, MergeAction> = {
      ArrowLeft: { t: "move", dir: "left" },
      ArrowRight: { t: "move", dir: "right" },
      ArrowUp: { t: "move", dir: "up" },
      ArrowDown: { t: "move", dir: "down" },
      Home: { t: "move", dir: "home" },
      End: { t: "move", dir: "end" },
    };
    const move = moves[e.key];
    if (move) {
      e.preventDefault();
      act(move.t === "move" ? { ...move, extend: e.shiftKey } : move);
      return;
    }
    if (e.key === "PageUp" || e.key === "PageDown") {
      e.preventDefault();
      const page = Math.max(1, Math.floor(viewportRows()) - 1);
      act({ t: "moveLines", delta: e.key === "PageUp" ? -page : page, extend: e.shiftKey });
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      act({ t: "enter" });
      return;
    }
    if (e.key === "Backspace") {
      e.preventDefault();
      act({ t: "backspace" });
      return;
    }
    if (e.key === "Delete") {
      e.preventDefault();
      act({ t: "delete" });
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      act({ t: "insert", text: "\t" });
    }
  }

  /** Text arrives here: plain typing, dead-key results, IME output and paste. */
  function onInput() {
    if (!sink || composing) return;
    const text = sink.value;
    sink.value = "";
    if (text) act({ t: "insert", text });
  }
  function onPaste(e: ClipboardEvent) {
    const text = e.clipboardData?.getData("text/plain");
    if (text === undefined) return;
    e.preventDefault();
    act({ t: "insert", text });
  }
</script>

{#snippet codeOf(line: string, region: number, at: number, abs: number)}
  {#each renderLine(line, tokens[abs], {
    invisibles: showInvisibles,
    hot: hotOf?.(region, at) ?? null,
    finds: findsOf?.(abs),
    current: currentOf?.(abs) ?? null,
    occurs: occurrences ? rangesInLine(line, occurrences, true) : undefined,
  }) as seg}<span
      style:color={seg.color}
      class:ghost={seg.ghost}
      class:sp={seg.ghost === "space"}
      class:tb={seg.ghost === "tab"}
      class:hot={seg.hot}
      class:found={seg.found}
      class:current={seg.current}
      class:occur={seg.occur}>{seg.text}</span
    >{/each}
{/snippet}

<svelte:window onfocus={() => (appFocused = true)} onblur={() => (appFocused = false)} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  class="pane"
  class:blink={sinkFocused && appFocused}
  bind:this={pane}
  style="height:{total}px; --lh:{lineHeight}px"
  role="textbox"
  aria-multiline="true"
  aria-label="merged result"
  tabindex="0"
  onmousedown={onDown}
  onmousemove={onMove}
  onmouseup={onUp}
  onmouseleave={onUp}
  ondblclick={(e) => e.preventDefault()}
  onfocus={focus}
>
  <!-- Measuring probe: same font, white-space and tab-size as a code line. -->
  <span class="probe" bind:this={probe} aria-hidden="true"></span>

  {#each docState.doc.regions as r, i (r.region)}
    {@const kind = kinds[i] ?? ""}
    {@const strip = r.conflict ? toolbarHeight : 0}
    <div
      class="rgn"
      class:conflict={r.conflict}
      class:settled={r.conflict && kind !== "vs"}
      data-rgn={r.region}
      style="top:{tops[i]}px; height:{(rows[i] ?? r.lines.length) * lineHeight +
        (r.conflict ? toolbarHeight : 0)}px"
    >
      {#if r.conflict}
        <div class="bar" style="height:{toolbarHeight}px">{@render toolbar(r.region)}</div>
      {/if}
      {#if visRegions.has(i)}
        {@const win = windowOf(i, r.lines.length)}
        {@const first = win.first}
        {@const last = win.last}
        <!-- Each drawn row is PLACED at its line's own offset rather than
             stacked after a spacer. Nothing accumulates, so a row cannot drift
             from the caret and the selection bands, which are placed by the
             same arithmetic. (It used to: the spacer was sized in nominal rows
             while the overlays used the height the browser had actually given a
             row, and the two differ by a hundredth of a pixel — invisible at the
             top of a file and half a row down at line 600.) -->
        {#each r.lines.slice(first, last + 1) as line, k (first + k)}
          <div
            class="rl k-{kind}"
            style="top:{strip + (first + k) * lineHeight}px; height:{lineHeight}px"
          >
            <span class="mk">{MARK[kind] ?? ""}</span><span class="ln">{starts[i] + first + k}</span
            ><span class="code">{@render codeOf(line, r.region, first + k, starts[i] - 1 + first + k)}</span>
          </div>
        {/each}
      {/if}
      <!-- Rows this side does not have (the other side is longer). Hatched, so a
           void never looks like a real empty line — one element for the whole
           run, so the diagonals stay continuous across rows. -->
      {#if (rows[i] ?? r.lines.length) > r.lines.length}
        <div
          class="void"
          style="top:{strip + r.lines.length * lineHeight}px; height:{((rows[i] ??
            r.lines.length) -
            r.lines.length) *
            lineHeight}px"
          aria-hidden="true"
        ></div>
      {/if}
    </div>
  {/each}

  {#each bands as b (b.top + ":" + b.left)}
    <div class="sel" style="top:{b.top}px; left:{b.left}px; width:{b.width}px"></div>
  {/each}

  {#key blinkEpoch}
    {#each caretsAt as c, n (n)}
      {#if c}
        <div
          class="caret"
          class:extra={!c.focus}
          style="top:{c.top}px; left:{caretLefts[n] ?? 0}px"
        ></div>
      {/if}
    {/each}
  {/key}

  <!-- The input sink: invisible, but a real text control at the caret, so dead
       keys and IME candidate windows behave normally. -->
  <textarea
    class="sink"
    bind:this={sink}
    style="top:{caretAt?.top ?? 0}px; left:{caretLeft}px"
    spellcheck="false"
    autocapitalize="off"
    autocomplete="off"
    oninput={onInput}
    onfocus={() => (sinkFocused = true)}
    onblur={() => (sinkFocused = false)}
    onkeydown={onKey}
    onpaste={onPaste}
    oncompositionstart={() => (composing = true)}
    oncompositionend={() => {
      composing = false;
      onInput();
    }}
></textarea>
</div>

<style>
  /* Stands in for rows outside the window: height only, so everything below it
     sits where it would have. */
  .pane {
    position: relative;
    /* See the scrollers: rows are swapped as this pane scrolls, and scroll
       anchoring must not chase them. */
    overflow-anchor: none;
    /* The host window sets --content-w from its longest line (monospace, so it is
       arithmetic); the pane is at least that wide or the column has nothing to
       scroll to. */
    width: max(100%, var(--content-w, 100%));
    /* mark + line number + gap, matching the read-only panes */
    --gut: calc(4.2em + 8px);
    font-family: var(--mono, ui-monospace, Consolas, monospace);
    font-size: 12px;
    cursor: text;
    outline: none;
  }
  .probe {
    position: absolute;
    visibility: hidden;
    white-space: pre;
    tab-size: 4;
    top: 0;
    left: 0;
  }
  .rgn {
    position: absolute;
    left: 0;
    right: auto;
    width: max(100%, var(--content-w, 100%));
    overflow: hidden;
  }
  .rgn.conflict {
    background: rgba(224, 85, 90, 0.09);
  }
  /* A conflict the host has settled: the band it asks for is no longer "vs". */
  .rgn.conflict.settled {
    background: transparent;
  }
  .rgn.settled .bar {
    background: rgba(140, 140, 140, 0.1);
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 6px;
    box-sizing: border-box;
    background: rgba(224, 85, 90, 0.16);
  }
  .rl {
    position: absolute;
    left: 0;
    display: flex;
    width: max(100%, var(--content-w, 100%));
    align-items: flex-start;
    line-height: var(--lh);
    border-left: 3px solid transparent;
    box-sizing: border-box;
  }
  /* A row that does not exist on this side — see the diff window's .void. */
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
  .mk {
    flex: none;
    width: 1em;
    text-align: center;
    user-select: none;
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
  .code {
    white-space: pre;
    tab-size: 4; /* must match TAB_WIDTH */
    min-width: 0;
    padding-right: 6px;
  }
  /* Colour says add / drop, never which side — same scale as the other panes. */
  .k-add {
    background: rgba(108, 195, 108, 0.15);
    border-left-color: #5faf5f;
  }
  .k-add .mk {
    color: #7cc47c;
  }
  .k-del {
    background: rgba(217, 135, 58, 0.14);
    border-left-color: #d9873a;
  }
  .k-del .mk {
    color: #d9873a;
  }
  /* Another occurrence of what is selected: present, but not a search result. */
  .occur {
    background: rgba(170, 178, 190, 0.16);
    border-radius: 2px;
  }
  /* A match keeps its syntax colour and takes a wash behind it; the one the
     find bar is ON takes a stronger one. */
  .found {
    background: rgba(232, 192, 90, 0.25);
    border-radius: 2px;
  }
  .current {
    background: rgba(232, 192, 90, 0.6);
  }
  .k-vs {
    background: rgba(224, 85, 90, 0.2);
    border-left-color: #e0555a;
  }
  .k-vs .mk {
    color: #e0555a;
  }
  .k-keep {
    background: rgba(180, 180, 180, 0.08);
    border-left-color: #6d6d6d;
  }
  .k-keep .mk {
    color: var(--text-dim, #999);
  }
  .sel {
    position: absolute;
    height: var(--lh);
    background: rgba(217, 141, 58, 0.28);
    pointer-events: none;
  }
  /* The part of the line that changed — the local side, so it takes the "added"
     colour rather than the reference side's. */
  .hot {
    background: rgba(95, 175, 95, 0.3);
    border-radius: 2px;
  }
  /* Whitespace marks: visible, never competing with the code. */
  .ghost {
    color: var(--text-dim);
    opacity: 0.55;
  }
  /* The marks are drawn, never written: the text keeps its real spaces and
     tabs, so a double click stops at a space and a copy carries no mark. Each
     one is its own span, and its mark is the font's glyph laid over it. */
  .ghost.sp,
  .ghost.tb {
    position: relative;
  }
  .ghost.sp::before,
  .ghost.tb::before {
    position: absolute;
    left: 0;
  }
  .ghost.sp::before {
    content: "\00b7";
  }
  .ghost.tb::before {
    content: "\2192";
  }
  /* An added caret is the same caret, a little dimmer, so the one the view
     follows is still findable in a column of them. */
  .caret.extra {
    opacity: 0.75;
  }
  /* Solid while unfocused or moving (each move restarts the blink visible). */
  .caret {
    position: absolute;
    width: 2px;
    height: var(--lh);
    background: var(--accent, #d98d3a);
    pointer-events: none;
  }
  .blink .caret {
    animation: caret-blink 1.06s step-end infinite;
  }
  @keyframes caret-blink {
    50% {
      visibility: hidden;
    }
  }
  /* Invisible, but present and focusable: composition needs a real control. */
  .sink {
    position: absolute;
    width: 1px;
    height: var(--lh);
    padding: 0;
    border: 0;
    outline: none;
    resize: none;
    overflow: hidden;
    opacity: 0;
    background: transparent;
    color: transparent;
    caret-color: transparent;
    font: inherit;
  }
</style>
