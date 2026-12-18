//! Drawn asset graphs: the shapes Rust sends (one revision of one graph) and
//! where each node and pin lands on the canvas, in graph units (the editor's).

export interface GPin {
  name: string;
  /** "exec", or a pin category ("bool", "real", "object", …; "data" for materials). */
  kind: string;
  value?: string;
}

export type GStatus = "same" | "changed" | "added" | "removed";

export interface GNode {
  id: string;
  label: string;
  x: number;
  y: number;
  shape: "node" | "comment" | "knot";
  w?: number;
  h?: number;
  color?: [number, number, number, number];
  /** A Custom node's HLSL, drawn inside it. */
  code?: string;
  inputs: GPin[];
  outputs: GPin[];
  status: GStatus;
  moved: boolean;
}

export interface GWire {
  from: string;
  fromPin: string;
  to: string;
  toPin: string;
  kind: string;
  status: GStatus;
}

export interface GSide {
  nodes: GNode[];
  wires: GWire[];
}

export interface GraphPair {
  name: string;
  left: GSide | null;
  right: GSide | null;
  changes: number;
}

export const HEADER = 26;
export const ROW = 20;
const CHAR = 6.6; // 11px mono-ish text
const KNOT = 12;
export const CODE_ROW = 13;
const CODE_CHAR = 6.05; // 10px monospace
const CODE_LINES = 24;
const CODE_COLUMNS = 100;

function rawLines(n: GNode): string[] {
  if (!n.code) return [];
  return n.code.replace(/\r/g, "").replace(/\t/g, "    ").replace(/\n+$/, "").split("\n");
}

/** Whether the drawn code is cut, so a click on it can show all of it. */
export function codeFoldable(n: GNode): boolean {
  const lines = rawLines(n);
  return lines.length > CODE_LINES || lines.some((l) => l.length > CODE_COLUMNS);
}

/** The lines of a node's code as drawn: tabs expanded, long lines and long code
 *  cut unless `full`. */
export function codeLines(n: GNode, full = false): string[] {
  const lines = rawLines(n);
  if (full) return lines;
  const cut = lines.slice(0, CODE_LINES).map((l) => (l.length > CODE_COLUMNS ? l.slice(0, CODE_COLUMNS - 1) + "…" : l));
  if (lines.length > CODE_LINES) cut.push(`… ${lines.length - CODE_LINES} more lines, click to show them`);
  return cut;
}

export interface Geom {
  x: number;
  y: number;
  w: number;
  h: number;
  ins: Map<string, [number, number]>;
  outs: Map<string, [number, number]>;
}

/** A node's box and its pins' anchor points; `full` when its code is unfolded. */
export function geom(n: GNode, full = false): Geom {
  if (n.shape === "comment") {
    return { x: n.x, y: n.y, w: n.w ?? 400, h: n.h ?? 100, ins: new Map(), outs: new Map() };
  }
  if (n.shape === "knot") {
    const c: [number, number] = [n.x + KNOT / 2, n.y + KNOT / 2];
    const at = (pins: GPin[]) => new Map(pins.map((p) => [p.name, c] as [string, [number, number]]));
    return { x: n.x, y: n.y, w: KNOT, h: KNOT, ins: at(n.inputs), outs: at(n.outputs) };
  }
  const label = (p: GPin) => (p.kind === "exec" && /^(execute|then)$/i.test(p.name) ? "" : p.name);
  const inW = Math.max(0, ...n.inputs.map((p) => (label(p).length + (p.value ? p.value.length + 2 : 0)) * CHAR));
  const outW = Math.max(0, ...n.outputs.map((p) => label(p).length * CHAR));
  const code = codeLines(n, full);
  const codeW = Math.max(0, ...code.map((l) => l.length * CODE_CHAR + 20));
  const w = Math.max(110, n.label.length * 7.2 + 24, inW + outW + 48, codeW);
  const rows = Math.max(n.inputs.length, n.outputs.length, 1);
  const h = HEADER + rows * ROW + 6 + (code.length ? code.length * CODE_ROW + 10 : 0);
  const pinY = (i: number) => n.y + HEADER + i * ROW + ROW / 2;
  return {
    x: n.x,
    y: n.y,
    w,
    h,
    ins: new Map(n.inputs.map((p, i) => [p.name, [n.x, pinY(i)]] as [string, [number, number]])),
    outs: new Map(n.outputs.map((p, i) => [p.name, [n.x + w, pinY(i)]] as [string, [number, number]])),
  };
}

/** The bounding box of everything drawn on either side. */
export function bounds(sides: (GSide | null)[]): { x: number; y: number; w: number; h: number } | null {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const s of sides) {
    for (const n of s?.nodes ?? []) {
      const g = geom(n);
      x0 = Math.min(x0, g.x);
      y0 = Math.min(y0, g.y);
      x1 = Math.max(x1, g.x + g.w);
      y1 = Math.max(y1, g.y + g.h);
    }
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Wire colours by pin kind, after the editor's palette. */
export function kindColor(kind: string): string {
  switch (kind) {
    case "exec":
      return "#e6e6e6";
    case "bool":
      return "#b0262a";
    case "int":
    case "int64":
      return "#1fe3af";
    case "real":
    case "float":
    case "double":
      return "#9ff241";
    case "string":
      return "#f20cb1";
    case "name":
      return "#c88cf0";
    case "text":
      return "#e57fa0";
    case "object":
    case "softobject":
      return "#0ba3ec";
    case "class":
    case "softclass":
      return "#8a5ae6";
    case "struct":
      return "#2c7fe0";
    case "byte":
    case "enum":
      return "#139c7f";
    case "interface":
      return "#e8f070";
    case "delegate":
    case "mcdelegate":
      return "#ff6060";
    default:
      return "#b8b8b8";
  }
}

export const STATUS_COLOR: Record<GStatus, string> = {
  same: "#5a5d64",
  changed: "#5a96e6",
  added: "#5faf5f",
  removed: "#d9873a",
};
