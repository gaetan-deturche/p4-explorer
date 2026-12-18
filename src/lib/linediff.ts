//! Line diff for the in-app side-by-side viewer: histogram diff on interned
//! lines (common prefix/suffix trimmed first, Myers where no line is rare
//! enough to anchor on), del/add runs paired into "mod" rows, and an intra-line
//! changed range per mod row. Pure — no reactive state.

export interface DiffSide {
  no: number; // 1-based line number in its file
  text: string;
}

export interface DiffRow {
  type: "same" | "del" | "add" | "mod";
  l?: DiffSide;
  r?: DiffSide;
  lh?: [number, number]; // intra-line changed range [start, end) — mod rows only
  rh?: [number, number];
}

/** How lines are compared. The rows always carry the ORIGINAL text; only the
 *  comparison changes, so "ignore whitespace" hides a re-indent from the diff
 *  without hiding it from the reader. */
export interface DiffOptions {
  /** Treat lines that differ only in whitespace as equal. Runs of whitespace
   *  collapse to one space and the ends are trimmed, which covers a re-indent,
   *  tabs-to-spaces, and trailing space alike. */
  ignoreWhitespace?: boolean;
}

/** The string two lines are compared BY. */
export function lineKey(line: string, opts?: DiffOptions): string {
  return opts?.ignoreWhitespace ? line.replace(/\s+/g, " ").trim() : line;
}

/** Which line endings a file uses — the one invisible difference that survives
 *  every comparison here, since the diff strips CR before looking at a line. It
 *  is reported so the viewer can say so out loud. */
export function lineEndings(text: string): "crlf" | "lf" | "mixed" | "none" {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  if (crlf && lf) return "mixed";
  if (crlf) return "crlf";
  if (lf) return "lf";
  return "none";
}

function splitLines(s: string): string[] {
  const lines = s.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop(); // trailing \n
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

/** Intern lines to ints so the Myers inner loop compares numbers. Interning by
 *  the comparison KEY is what makes "ignore whitespace" work all the way down:
 *  two lines with the same key get the same int and Myers calls them equal. */
function intern(a: string[], b: string[], opts?: DiffOptions): { ia: Int32Array; ib: Int32Array } {
  const ids = new Map<string, number>();
  const get = (s: string) => {
    let v = ids.get(s);
    if (v === undefined) {
      v = ids.size;
      ids.set(s, v);
    }
    return v;
  };
  const ia = new Int32Array(a.length);
  const ib = new Int32Array(b.length);
  for (let i = 0; i < a.length; i++) ia[i] = get(lineKey(a[i], opts));
  for (let i = 0; i < b.length; i++) ib[i] = get(lineKey(b[i], opts));
  return { ia, ib };
}

// Myers greedy diff returning "same/del/add" ops over the two line arrays.
// Bounded: if D exceeds MAXD (pathological inputs), fall back to one del-block +
// one add-block for the remaining middle — still correct, just coarse.
type Op = { type: "same" | "del" | "add"; count: number };

function myers(ia: Int32Array, ib: Int32Array): Op[] {
  const n = ia.length;
  const m = ib.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ type: "add", count: m }];
  if (m === 0) return [{ type: "del", count: n }];
  const MAXD = 4096;
  const max = Math.min(n + m, MAXD);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]; // down: insertion
      } else {
        x = v[offset + k - 1] + 1; // right: deletion
      }
      let y = x - k;
      while (x < n && y < m && ia[x] === ib[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) {
    // Too divergent — coarse fallback (whole middle replaced).
    return [
      { type: "del", count: n },
      { type: "add", count: m },
    ];
  }
  // Backtrack the D-path into ops (built in reverse). trace[d] is the V state
  // BEFORE iteration d ran, i.e. the state the step at depth d branched from.
  const rev: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const pv = trace[d];
    const k = x - y;
    const pk =
      k === -d || (k !== d && pv[offset + k - 1] < pv[offset + k + 1])
        ? k + 1 // came down (insertion)
        : k - 1; // came right (deletion)
    const px = pv[offset + pk];
    const py = px - pk;
    // The single step lands here; the snake (equal run) then slides to (x, y).
    const stepX = pk === k + 1 ? px : px + 1;
    const snake = x - stepX;
    if (snake > 0) rev.push({ type: "same", count: snake });
    rev.push({ type: pk === k + 1 ? "add" : "del", count: 1 });
    x = px;
    y = py;
  }
  if (x > 0) rev.push({ type: "same", count: x }); // leading equal run (d=0 snake)
  const ops = rev.reverse();
  // Merge adjacent same-type ops.
  const merged: Op[] = [];
  for (const op of ops) {
    const last = merged[merged.length - 1];
    if (last && last.type === op.type) last.count += op.count;
    else merged.push({ ...op });
  }
  return merged;
}

/** Lines repeated more often than this in a region are never anchors (git's
 *  max_chain_length). */
const MAX_CHAIN = 64;
/** Nesting allowed before a left-hand region is handed to Myers instead. */
const MAX_DEPTH = 500;

/** Histogram diff, as git's xhistogram.c: anchor on the RAREST line common to
 *  both sides, grow the match both ways, recurse left and right of it.
 *
 *  Myers only minimises the number of changed lines, so a common line (`{`, a
 *  `for` header) can pull the alignment anywhere an equally short script exists.
 *  On TranslucentLighting.cpp that split one moved block into 8 change blocks
 *  where git --histogram shows 3, for the same 83 added / 25 removed lines. */
function histogram(ia: Int32Array, ib: Int32Array): Op[] {
  const ops: Op[] = [];
  const push = (type: Op["type"], count: number) => {
    if (count <= 0) return;
    const last = ops[ops.length - 1];
    if (last && last.type === type) last.count += count;
    else ops.push({ type, count });
  };
  const viaMyers = (a0: number, a1: number, b0: number, b1: number) => {
    for (const op of myers(ia.subarray(a0, a1), ib.subarray(b0, b1))) push(op.type, op.count);
  };
  const region = (a0: number, a1: number, b0: number, b1: number, depth: number): void => {
    // The right-hand part is a loop, not a call: only the left side nests.
    for (;;) {
      if (a0 >= a1 || b0 >= b1) {
        push("del", a1 - a0);
        push("add", b1 - b0);
        return;
      }
      const where = new Map<number, number[]>(); // line → its positions in a
      for (let i = a0; i < a1; i++) {
        const p = where.get(ia[i]);
        if (p) p.push(i);
        else where.set(ia[i], [i]);
      }
      const count = (i: number) => where.get(ia[i])!.length;
      let as0 = 0, ae0 = -1, bs0 = 0;
      let bestCnt = MAX_CHAIN + 1;
      let common = false;
      for (let b = b0; b < b1; ) {
        let next = b + 1;
        const p = where.get(ib[b]);
        if (p) common = true;
        if (p && p.length <= bestCnt) {
          for (let k = 0; k < p.length; ) {
            let as = p[k], bs = b, ae = as, be = b;
            let rc = p.length;
            while (as > a0 && bs > b0 && ia[as - 1] === ib[bs - 1]) {
              as--;
              bs--;
              if (rc > 1) rc = Math.min(rc, count(as));
            }
            while (ae + 1 < a1 && be + 1 < b1 && ia[ae + 1] === ib[be + 1]) {
              ae++;
              be++;
              if (rc > 1) rc = Math.min(rc, count(ae));
            }
            if (next <= be) next = be + 1;
            // Rarer wins; at the same rarity, longer wins.
            if (ae0 - as0 < ae - as || rc < bestCnt) {
              as0 = as;
              ae0 = ae;
              bs0 = bs;
              bestCnt = rc;
            }
            k++;
            while (k < p.length && p[k] <= ae) k++; // inside the match just taken
          }
        }
        b = next;
      }
      if (ae0 < as0) {
        if (!common) {
          push("del", a1 - a0);
          push("add", b1 - b0);
        } else viaMyers(a0, a1, b0, b1); // every common line too frequent to anchor on
        return;
      }
      if (depth < MAX_DEPTH) region(a0, as0, b0, bs0, depth + 1);
      else viaMyers(a0, as0, b0, bs0);
      const len = ae0 - as0 + 1;
      push("same", len);
      a0 = ae0 + 1;
      b0 = bs0 + len;
    }
  };
  region(0, ia.length, 0, ib.length, 0);
  return ops;
}

/** Intra-line changed range: common prefix/suffix trimmed, middle highlighted. */
function charRange(a: string, b: string): { la: [number, number]; lb: [number, number] } {
  let p = 0;
  const max = Math.min(a.length, b.length);
  while (p < max && a[p] === b[p]) p++;
  let sa = a.length;
  let sb = b.length;
  while (sa > p && sb > p && a[sa - 1] === b[sb - 1]) {
    sa--;
    sb--;
  }
  return { la: [p, sa], lb: [p, sb] };
}

/** How much two lines look alike: the share of the longer one their common head
 *  and tail cover. 1 is identical, 0 is nothing in common at either end.
 *
 *  The same prefix/suffix walk the intra-line highlight uses, so a line scores
 *  well here exactly when the highlight would have something small to point at:
 *  a renamed identifier leaves everything around it in place. */
function resemblance(x: string, y: string): number {
  const longest = Math.max(x.length, y.length);
  if (longest === 0) return 1;
  const lim = Math.min(x.length, y.length);
  let head = 0;
  while (head < lim && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < lim - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  return (head + tail) / longest;
}

/** How far the pairing of a lopsided hunk is allowed to be searched. Beyond
 *  this the scan is not worth its cost, and position is as good a guess as any. */
const PAIR_SCAN = 200;
/** Total resemblance the best offset must beat position 0 by before the rows
 *  move. Under a quarter of one line's worth is noise, not correspondence. */
const PAIR_MARGIN = 0.25;

// --- where to place an ambiguous run ---------------------------------------
//
// Myers is free to put an insertion (or deletion) anywhere its boundary lines
// repeat, and it takes the earliest such position. Both extremes are wrong half
// the time:
//
//   appended after a block with the same tail   → the earliest position cuts the
//     PREVIOUS block in half and shows its tail as part of the addition
//   prepended before a block with the same head → the latest position leaves the
//     run ending on an opening brace it never closes
//
// So every position in the window is scored and the best one wins. This is the
// same idea as git's indent heuristic (Haggerty, git 2.11, on by default since
// 2.14): score each candidate split by how well it lines up with the structure of
// the code, rather than picking an extreme. The weights here are our own and
// documented below — not git's constants, which this does not attempt to
// reproduce.
//
// The signals, in order of how much they matter:
//
//   the run closes a block it never opened  a run whose running brace depth goes
//     negative starts INSIDE something else — the ValueHeatMap case exactly
//   the run does not balance its braces     it borrows or leaves one
//   it begins with a closer / ends with an opener   the same fault seen from the
//     line rather than from the depth, which catches `}` and `{` on their own
//   a blank line (or the file edge) on either side  a split at a paragraph break
//   a shallow first line                    top-level code is a likelier boundary
//     than the middle of an indented body; this is what carries languages with no
//     braces, where indentation is the only structure there is
//
// Ties go to the later position: appending after something complete is the more
// common change, and it is what the earliest-position bug looked like.

const SLIDE_CAP = 100; // a pathological run of repeated lines is not worth scoring
// How much better a placement must score before an insertion is moved out of a
// del+add block. A pure run takes the best score going; this one is breaking a
// modification's line-to-line pairing to do it, so it only moves on a clear
// structural win, not on a rounding difference.
const MIXED_MARGIN = 20;

function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === " ") n += 1;
    else if (ch === "\t") n += 4;
    else break;
  }
  return n;
}
function isBlank(line: string | undefined): boolean {
  return line === undefined || line.trim() === "";
}
/** The line with quoted spans and a trailing line comment removed, so a brace in
 *  a string or a comment does not count as structure. Crude on purpose: it only
 *  has to be right often enough to rank candidates. */
function codeOnly(line: string): string {
  const noStr = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  const at = noStr.indexOf("//");
  return at >= 0 ? noStr.slice(0, at) : noStr;
}
/** Running brace depth over a run: where it ends, and how low it dips. A dip
 *  below zero means the run closed a block that was opened before it started. */
function depthOf(lines: string[]): { end: number; min: number } {
  let d = 0;
  let min = 0;
  for (const line of lines) {
    for (const ch of codeOnly(line)) {
      if (ch === "{" || ch === "(" || ch === "[") d++;
      else if (ch === "}" || ch === ")" || ch === "]") d--;
      if (d < min) min = d;
    }
  }
  return { end: d, min };
}
function closesBlock(line: string): boolean {
  const s = codeOnly(line).trim();
  return /^[}\)\]]/.test(s) || /^(end|fi|done|esac)\b/.test(s);
}
function opensBlock(line: string): boolean {
  const s = codeOnly(line).trim();
  return /[{(\[:]$/.test(s);
}

/** How good a placement is. Higher wins; see the note above for the reasoning. */
function placementScore(run: string[], before: string | undefined, after: string | undefined): number {
  const firstNB = run.find((l) => !isBlank(l));
  const lastNB = [...run].reverse().find((l) => !isBlank(l));
  let s = 0;
  const { end, min } = depthOf(run);
  if (min < 0) s -= 30; // starts inside a block it did not open
  if (end !== 0) s -= 20; // leaves one open, or closes one too many
  if (firstNB && closesBlock(firstNB)) s -= 25;
  if (lastNB && opensBlock(lastNB)) s -= 25;
  if (isBlank(before)) s += 8; // a paragraph break, or the top of the file
  if (isBlank(after)) s += 8;
  s -= 0.5 * Math.min(indentOf(firstNB ?? ""), 16); // prefer a shallow start
  return s;
}

/** Move each pure insertion / deletion to the best-scoring position in its
 *  ambiguity window.
 *
 *  A del+add block is a modification, and its rows ARE matched line to line —
 *  that pairing is what the intra-line highlight is computed from, so the block
 *  is not moved as a unit. The insertion alone still can move, though, and must:
 *  a one-line deletion sitting in front of a forty-line insertion pairs that
 *  line with whatever the insertion happens to start with, and if the insertion
 *  starts on a `}` the brace closing the SAME function is matched pages later.
 *  When the insertion's head repeats after it, moving it down turns
 *  `del + add` into `del + same + add` at identical edit cost, and the braces
 *  line up. See slideInsertion. */
function slideRuns(a: string[], b: string[], ops: Op[], opts?: DiffOptions): Op[] {
  const same = (x: string | undefined, y: string | undefined) =>
    x !== undefined && y !== undefined && lineKey(x, opts) === lineKey(y, opts);
  const out = ops.map((o) => ({ ...o }));
  let ia = 0;
  let ib = 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i].type === "same") {
      ia += out[i].count;
      ib += out[i].count;
      continue;
    }
    let j = i;
    let dels = 0;
    let adds = 0;
    while (j < out.length && out[j].type !== "same") {
      if (out[j].type === "del") dels += out[j].count;
      else adds += out[j].count;
      j++;
    }
    const pure = dels === 0 && adds > 0 ? "add" : adds === 0 && dels > 0 ? "del" : "";
    // A modification whose insertion can be moved off the deletion. Only the
    // plain `del` then `add` shape, which is what Myers emits for a changed
    // region: with more ops interleaved, what "the insertion" even means stops
    // being obvious, and the pairing is worth more than the guess.
    if (!pure && j === i + 2 && out[i].type === "del" && out[i + 1].type === "add") {
      const next = out[j];
      let down = 0;
      if (next && next.type === "same") {
        while (
          down < next.count &&
          down < SLIDE_CAP &&
          same(b[ib + down], b[ib + adds + down])
        ) {
          down++;
        }
      }
      let best = 0;
      let bestScore = placementScore(b.slice(ib, ib + adds), b[ib - 1], b[ib + adds]) + MIXED_MARGIN;
      for (let shift = 1; shift <= down; shift++) {
        const from = ib + shift;
        const score = placementScore(b.slice(from, from + adds), b[from - 1], b[from + adds]);
        if (score > bestScore) {
          bestScore = score;
          best = shift;
        }
      }
      if (best > 0) {
        // `best` same-lines leave the run that follows and sit between the
        // deletion and the insertion — the insertion has moved down by that
        // much, and the deletion has not moved at all.
        out.splice(i + 1, 0, { type: "same", count: best });
        j++;
        out[j].count -= best;
        if (out[j].count === 0) out.splice(j, 1);
        dels += best; // the new `same` consumes from both sides
        adds += best;
      }
    }
    if (pure) {
      const lines = pure === "add" ? b : a;
      const at = pure === "add" ? ib : ia;
      const len = pure === "add" ? adds : dels;
      const prev = i > 0 ? out[i - 1] : undefined;
      const next = out[j];
      // The window: down while the first line repeats after the run, up while the
      // last line repeats before it.
      let down = 0;
      if (next && next.type === "same") {
        while (
          down < next.count &&
          down < SLIDE_CAP &&
          same(lines[at + down], lines[at + len + down])
        ) {
          down++;
        }
      }
      let up = 0;
      if (prev && prev.type === "same") {
        while (
          up < prev.count &&
          up < SLIDE_CAP &&
          same(lines[at + len - 1 - up], lines[at - 1 - up])
        ) {
          up++;
        }
      }
      if (down > 0 || up > 0) {
        let best = 0;
        let bestScore = -Infinity;
        for (let shift = -up; shift <= down; shift++) {
          const from = at + shift;
          const run = lines.slice(from, from + len);
          const score =
            placementScore(run, lines[from - 1], lines[from + len]) + 0.001 * (shift + up);
          if (score > bestScore) {
            bestScore = score;
            best = shift;
          }
        }
        if (best !== 0) {
          // Moving the run by `best` means moving that many `same` lines across
          // it, from one neighbour to the other.
          const move = Math.abs(best);
          if (best > 0) {
            next!.count -= move;
            if (prev && prev.type === "same") prev.count += move;
            else {
              out.splice(i, 0, { type: "same", count: move });
              i++;
              j++;
            }
            ia += move;
            ib += move;
            if (next!.count === 0) out.splice(j, 1);
          } else {
            prev!.count -= move;
            if (next && next.type === "same") next.count += move;
            else out.splice(j, 0, { type: "same", count: move });
            ia -= move;
            ib -= move;
            if (prev!.count === 0) {
              out.splice(i - 1, 1);
              i--;
              j--;
            }
          }
        }
      }
    }
    ia += dels;
    ib += adds;
    i = j - 1;
  }
  return out.filter((o) => o.count > 0);
}

// --- lines that carry no content ------------------------------------------
//
// A brace, a blank line or a lone `);` matches its twin anywhere, so between two
// changes it is a coincidence, not an anchor: in HLSLMaterialTranslator.cpp a
// function commented out in place, with new functions added after it, had its
// `{` and `}` matched to the new functions' braces 25 lines further down, and
// every line around them paired with whatever sat next to it.

/** No letter or digit: a brace, punctuation, a blank line. */
function trivial(line: string): boolean {
  return !/[A-Za-z0-9_]/.test(line);
}

/** Fold a run of trivial same-lines into the changes around it when it is no
 *  longer than either of them (diff-match-patch's semantic cleanup rule, for
 *  lines that say nothing). The hunk's alignment then decides whether the run
 *  really corresponds, and identical pairs come back as unchanged rows. */
function dissolveTrivial(a: string[], ops: Op[]): Op[] {
  let out = ops.map((o) => ({ ...o }));
  for (let changed = true; changed; ) {
    changed = false;
    const size = (from: number, step: number) => {
      let d = 0;
      let n = 0;
      for (let k = from; k >= 0 && k < out.length && out[k].type !== "same"; k += step) {
        if (out[k].type === "del") d += out[k].count;
        else n += out[k].count;
      }
      return Math.max(d, n);
    };
    let ia = 0;
    for (let i = 0; i < out.length; i++) {
      const op = out[i];
      if (op.type === "same" && i > 0 && i + 1 < out.length && out[i - 1].type !== "same" && out[i + 1].type !== "same") {
        const len = op.count;
        let flat = true;
        for (let k = 0; k < len && flat; k++) flat = trivial(a[ia + k]);
        if (flat && len <= size(i - 1, -1) && len <= size(i + 1, 1)) {
          out.splice(i, 1, { type: "del", count: len }, { type: "add", count: len });
          changed = true;
          break;
        }
      }
      if (op.type !== "add") ia += op.count;
    }
  }
  // Adjacent ops of one type merge, as everywhere else.
  const merged: Op[] = [];
  for (const op of out) {
    const last = merged[merged.length - 1];
    if (last && last.type === op.type) last.count += op.count;
    else merged.push(op);
  }
  return merged;
}

const SPACE = 32;
const TAB = 9;

/** Non-whitespace characters: what a line actually says. */
function weight(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== SPACE && c !== TAB) n++;
  }
  return n;
}

/** How strongly two lines correspond, in shared characters (whitespace not
 *  counted): identical lines all of theirs, others their common head and tail,
 *  so commenting a line out or renaming a word keeps most of it. A match of a
 *  couple of characters (a `;`, a `}`) is noise and scores nothing. Absolute,
 *  not a ratio: one long line kept beats any number of braces. `wx` and `wy`
 *  are the lines' weights. */
function affinity(x: string, y: string, wx: number, wy: number): number {
  if (x === y) return wx + 0.5;
  const lim = Math.min(x.length, y.length);
  let shared = 0;
  let head = 0;
  for (; head < lim; head++) {
    const c = x.charCodeAt(head);
    if (c !== y.charCodeAt(head)) break;
    if (c !== SPACE && c !== TAB) shared++;
  }
  for (let tail = 0; tail < lim - head; tail++) {
    const c = x.charCodeAt(x.length - 1 - tail);
    if (c !== y.charCodeAt(y.length - 1 - tail)) break;
    if (c !== SPACE && c !== TAB) shared++;
  }
  return shared >= Math.max(3, 0.3 * Math.min(wx, wy)) ? shared : 0;
}

/** Above this many line pairs a hunk is paired by offset instead of aligned. */
const ALIGN_CELLS = 250_000;

/** The pairs (index into the deleted run, index into the added run) that
 *  maximise total affinity without crossing: a small edit-distance alignment
 *  over the hunk, so several kept lines can each find their counterpart however
 *  many new lines sit between them. */
function alignHunk(dl: string[], al: string[]): [number, number][] {
  const n = dl.length;
  const m = al.length;
  const w = m + 1;
  const wd = dl.map(weight);
  const wa = al.map(weight);
  const best = new Float64Array((n + 1) * w);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const up = best[(i - 1) * w + j];
      const left = best[i * w + j - 1];
      const s = affinity(dl[i - 1], al[j - 1], wd[i - 1], wa[j - 1]);
      const diag = s > 0 ? best[(i - 1) * w + j - 1] + s : -1;
      best[i * w + j] = Math.max(up, left, diag);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = n, j = m; i > 0 && j > 0; ) {
    const here = best[i * w + j];
    if (here === best[(i - 1) * w + j]) i--;
    else if (here === best[i * w + j - 1]) j--;
    else {
      pairs.push([i - 1, j - 1]);
      i--;
      j--;
    }
  }
  return pairs.reverse();
}

/** Aligned side-by-side rows for two file contents.
 *
 *  Matching is always EXACT, whatever the options say. "Ignore whitespace" is
 *  applied at the end, by folding rows whose two sides differ only in
 *  whitespace into unchanged ones.
 *
 *  Comparing by a whitespace-blind key instead made `}` and `\t}` the same
 *  line, and every `}` in a file interchangeable with every other. Myers then
 *  had equal-cost alignments that anchored a closing brace to the wrong block:
 *  measured on one real file, the same 57 changed rows came out as 22 change
 *  blocks with the option on against 17 with it off, the function's closing
 *  brace matched to an `if`'s and its own brace reported as an addition. The
 *  option should hide changes, never rearrange them. */
export function diffLines(leftText: string, rightText: string, opts?: DiffOptions): DiffRow[] {
  const a = splitLines(leftText);
  const b = splitLines(rightText);
  const same = (x: string, y: string) => x === y;

  // Trim common prefix/suffix before diffing — the dominant cost saver.
  let pre = 0;
  const maxPre = Math.min(a.length, b.length);
  while (pre < maxPre && same(a[pre], b[pre])) pre++;
  let sufA = a.length;
  let sufB = b.length;
  while (sufA > pre && sufB > pre && same(a[sufA - 1], b[sufB - 1])) {
    sufA--;
    sufB--;
  }

  const { ia, ib } = intern(a.slice(pre, sufA), b.slice(pre, sufB));
  const raw: Op[] = [];
  if (pre > 0) raw.push({ type: "same", count: pre });
  raw.push(...histogram(ia, ib));
  if (a.length - sufA > 0) raw.push({ type: "same", count: a.length - sufA });
  const ops = dissolveTrivial(a, slideRuns(a, b, raw));

  // Expand ops into rows, pairing each del-run with the add-run that follows it
  // ("mod" rows). WHICH lines pair is chosen by resemblance rather than by
  // position: pairing deleted line i with added line i is right when the two
  // runs are the same length, and wrong the moment the insertion leads with new
  // code — a renamed identifier then pairs with a line it has nothing to do
  // with, and its own rewrite renders as a plain add with no highlight on it.
  const rows: DiffRow[] = [];
  let la = 0;
  let lb = 0;
  let i = 0;
  while (i < ops.length) {
    const op = ops[i];
    if (op.type === "same") {
      for (let k = 0; k < op.count; k++) {
        rows.push({
          type: "same",
          l: { no: la + 1, text: a[la] },
          r: { no: lb + 1, text: b[lb] },
        });
        la++;
        lb++;
      }
      i++;
      continue;
    }
    // Collect the full changed hunk (consecutive del/add runs in any order).
    let dels = 0;
    let adds = 0;
    while (i < ops.length && ops[i].type !== "same") {
      if (ops[i].type === "del") dels += ops[i].count;
      else adds += ops[i].count;
      i++;
    }
    const mod = (lt: string, rt: string): DiffRow => {
      const l = { no: la + 1, text: lt };
      const r = { no: lb + 1, text: rt };
      if (lt === rt) return { type: "same", l, r };
      const { la: lh, lb: rh } = charRange(lt, rt);
      return { type: "mod", l, r, lh, rh };
    };
    // The next `dels` deleted and `adds` added lines, paired as one block at the
    // offset where they resemble each other most.
    const byOffset = (dels: number, adds: number) => {
      const paired = Math.min(dels, adds);
      // Where the paired rows start within the longer run. Ties keep position 0,
      // so a hunk whose lines resemble nothing stays exactly as it was.
      let offset = 0;
      const spread = Math.max(dels, adds) - paired;
      if (paired > 0 && spread > 0 && spread <= PAIR_SCAN) {
        const delSide = dels > adds;
        const score = (at: number) => {
          let s = 0;
          for (let k = 0; k < paired; k++) {
            s += delSide
              ? resemblance(a[la + at + k], b[lb + k])
              : resemblance(a[la + k], b[lb + at + k]);
          }
          return s;
        };
        const base = score(0);
        let best = base + PAIR_MARGIN;
        for (let at = 1; at <= spread; at++) {
          const s = score(at);
          if (s > best) {
            best = s;
            offset = at;
          }
        }
      }
      // Whatever the offset skipped comes first, as plain rows: those lines are
      // new (or gone), not a rewrite of anything.
      for (let k = 0; k < (dels > adds ? offset : 0); k++) {
        rows.push({ type: "del", l: { no: la + 1, text: a[la] } });
        la++;
      }
      for (let k = 0; k < (adds > dels ? offset : 0); k++) {
        rows.push({ type: "add", r: { no: lb + 1, text: b[lb] } });
        lb++;
      }
      for (let k = 0; k < paired; k++) {
        rows.push(mod(a[la], b[lb]));
        la++;
        lb++;
      }
      for (let k = paired + (dels > adds ? offset : 0); k < dels; k++) {
        rows.push({ type: "del", l: { no: la + 1, text: a[la] } });
        la++;
      }
      for (let k = paired + (adds > dels ? offset : 0); k < adds; k++) {
        rows.push({ type: "add", r: { no: lb + 1, text: b[lb] } });
        lb++;
      }
    };
    if (dels > 0 && adds > 0 && dels * adds <= ALIGN_CELLS) {
      // Between two aligned pairs, what is left pairs as a hunk with nothing to
      // align always did.
      const a0 = la;
      const b0 = lb;
      for (const [di, ai] of alignHunk(a.slice(a0, a0 + dels), b.slice(b0, b0 + adds))) {
        byOffset(a0 + di - la, b0 + ai - lb);
        rows.push(mod(a[la], b[lb]));
        la++;
        lb++;
      }
      byOffset(a0 + dels - la, b0 + adds - lb);
    } else byOffset(dels, adds);
  }
  if (!opts?.ignoreWhitespace) return rows;
  // The option, applied: a pair that differs only in whitespace is not a change.
  // Only PAIRED rows can fold — a line that has no counterpart is an insertion
  // or a deletion whatever its spacing, which is the same thing git means by it.
  return rows.map((r) =>
    r.type === "mod" && r.l && r.r && lineKey(r.l.text, opts) === lineKey(r.r.text, opts)
      ? { type: "same" as const, l: r.l, r: r.r }
      : r,
  );
}

/** First row index of every change block (for prev/next navigation). */
export function changeBlocks(rows: DiffRow[]): number[] {
  const out: number[] = [];
  let inBlock = false;
  for (let i = 0; i < rows.length; i++) {
    const changed = rows[i].type !== "same";
    if (changed && !inBlock) out.push(i);
    inBlock = changed;
  }
  return out;
}
