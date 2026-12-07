//! Stall watch: the page's own record of where it froze, in the session log.
//!
//! A heartbeat notices when the main thread was blocked for more than a second.
//! A rolling self-profile (the JS Self-Profiling API, which the Rust side enables
//! with a `Document-Policy: js-profiling` header) is then cut, and the samples
//! taken during the freeze are summarised: hottest functions, hottest stack, and
//! how much of it was outside JavaScript (garbage collection, layout). Tab
//! switches log their cost and the sizes of the big lists, so a slow one can be
//! read against what was on screen.
//!
//! Release builds are minified: frames are named by bundle file, line and column,
//! which map back to source with a sourcemap build of the same version.

import { appLog } from "$lib/p4";

type Metrics = () => Record<string, number | string>;

interface TraceFrame {
  name: string;
  resourceId?: number;
  line?: number;
  column?: number;
}
interface Trace {
  resources: string[];
  frames: TraceFrame[];
  stacks: { frameId: number; parentId?: number }[];
  samples: { timestamp: number; stackId?: number }[];
}
interface SelfProfiler {
  stop(): Promise<Trace>;
}
type ProfilerCtor = new (o: { sampleInterval: number; maxBufferSize: number }) => SelfProfiler;

const BEAT_MS = 250;
const STALL_MS = 1000;
/** A profile is cut and restarted this often, so the one stopped after a stall
 *  holds the stall and little else. */
const WINDOW_MS = 10_000;

let metrics: Metrics = () => ({});
let profiler: SelfProfiler | null = null;
let profilerStart = 0;
let profiling = true;
let started = false;

function startProfiler() {
  const P = (window as unknown as { Profiler?: ProfilerCtor }).Profiler;
  if (!P || !profiling) return;
  try {
    // ~16 ms effective on Windows; 20k samples covers a stall of several minutes.
    profiler = new P({ sampleInterval: 10, maxBufferSize: 20_000 });
    profilerStart = performance.now();
  } catch {
    profiling = false; // no header (dev server) or no API: heartbeat only
    profiler = null;
  }
}

function snapshot(): string {
  const out: Record<string, number | string> = {};
  try {
    Object.assign(out, metrics());
  } catch {
    /* a metric that throws must not cost the rest */
  }
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  if (mem) out.heapMB = Math.round(mem.usedJSHeapSize / 1048576);
  out.dom = document.getElementsByTagName("*").length;
  return Object.entries(out)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
}

function frameLabel(trace: Trace, id: number): string {
  const f = trace.frames[id];
  const res = f.resourceId !== undefined ? (trace.resources[f.resourceId] ?? "") : "";
  const file = res.split(/[\\/]/).pop() ?? "";
  const at = file ? ` ${file}:${f.line ?? 0}:${f.column ?? 0}` : "";
  return `${f.name || "(anonymous)"}${at}`;
}

/** The freeze's samples as hottest self/total frames and the hottest stack. */
function summarize(trace: Trace, from: number, to: number): string[] {
  const inside = trace.samples.filter((s) => s.timestamp >= from - 50 && s.timestamp <= to + 50);
  if (!inside.length) return ["  no samples in the freeze"];
  const self = new Map<number, number>();
  const total = new Map<number, number>();
  const stacks = new Map<number, number>();
  let outside = 0;
  for (const s of inside) {
    if (s.stackId === undefined) {
      outside++; // no JS on the stack: GC, layout, style, or the event loop itself
      continue;
    }
    stacks.set(s.stackId, (stacks.get(s.stackId) ?? 0) + 1);
    const leaf = trace.stacks[s.stackId].frameId;
    self.set(leaf, (self.get(leaf) ?? 0) + 1);
    const seen = new Set<number>();
    for (let id: number | undefined = s.stackId; id !== undefined; id = trace.stacks[id].parentId) {
      const fr = trace.stacks[id].frameId;
      if (seen.has(fr)) continue;
      seen.add(fr);
      total.set(fr, (total.get(fr) ?? 0) + 1);
    }
  }
  const n = inside.length;
  const pct = (c: number) => `${Math.round((c * 100) / n)}%`;
  const top = (m: Map<number, number>, k: number) =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([id, c]) => `    ${pct(c)} ${frameLabel(trace, id)}`);
  const lines = [`  ${n} samples, ${pct(outside)} outside JS (GC, layout, style)`, "  self:", ...top(self, 8), "  total:", ...top(total, 12)];
  const hot = [...stacks.entries()].sort((a, b) => b[1] - a[1])[0];
  if (hot) {
    lines.push(`  hottest stack (${pct(hot[1])}):`);
    let depth = 0;
    for (let id: number | undefined = hot[0]; id !== undefined && depth < 20; id = trace.stacks[id].parentId, depth++) {
      lines.push(`    ${frameLabel(trace, trace.stacks[id].frameId)}`);
    }
  }
  return lines;
}

async function onStall(from: number, to: number) {
  const ms = Math.round(to - from);
  const state = snapshot();
  const p = profiler;
  profiler = null;
  let lines = ["  no profile (self-profiling unavailable)"];
  if (p) {
    try {
      lines = summarize(await p.stop(), from, to);
    } catch (e) {
      lines = [`  profile failed: ${String(e)}`];
    }
  }
  startProfiler();
  appLog(`stall ${ms} ms — ${state}`);
  for (const l of lines) appLog(`stall ${l}`);
}

export const stallwatch = {
  /** Begin watching (once per window). `m` reports the app's list sizes. */
  start(m: Metrics) {
    if (started) return;
    started = true;
    metrics = m;
    startProfiler();
    appLog(`stallwatch: heartbeat on, self-profiling ${profiler ? "on" : "unavailable"}`);
    let last = performance.now();
    window.setInterval(() => {
      const now = performance.now();
      const gap = now - last;
      last = now;
      if (gap > BEAT_MS + STALL_MS) {
        void onStall(now - gap + BEAT_MS, now);
      } else if (profiler && now - profilerStart > WINDOW_MS) {
        const old = profiler;
        profiler = null;
        void old.stop().catch(() => {});
        startProfiler();
      }
    }, BEAT_MS);
  },
  /** A tab switch: logged once the new tab has painted, with what it cost. */
  tabSwitch(from: string, to: string) {
    const t0 = performance.now();
    requestAnimationFrame(() =>
      setTimeout(() => appLog(`tab ${from} -> ${to} ${Math.round(performance.now() - t0)} ms — ${snapshot()}`), 0),
    );
  },
};
