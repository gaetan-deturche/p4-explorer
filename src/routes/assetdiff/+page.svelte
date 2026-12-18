<script lang="ts">
  //! The asset diff window: two revisions of a .uasset / .umap compared object by
  //! object and property by property, read straight from the files — hidden
  //! properties, graph links and references included, no editor needed.
  //!
  //! The rows come from Rust as one flat tree in display order (a row's children
  //! follow it with a greater depth). What is shown is decided here: changed
  //! branches open, unchanged ones closed, and "changes only" drops the rest.
  //!
  //! Above the tree, the asset's graphs (event graph, functions, a material's
  //! graph) are drawn: both revisions side by side, sharing one pan and zoom.
  //! Clicking a node shows its entry in the tree.
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { listen } from "@tauri-apps/api/event";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import {
    p4,
    assetDiffJob,
    openDiffWindow,
    setClipboard,
    type AssetDiff,
    type P4Conn,
    type P4Record,
  } from "$lib/p4";
  import { dragSplit } from "$lib/split";
  import { cacheGet, cacheSet } from "$lib/store.svelte";
  import { bounds, geom, type GNode } from "$lib/assetgraph";
  import AssetGraph from "$lib/components/AssetGraph.svelte";
  import AnimTimeline from "$lib/components/AnimTimeline.svelte";
  import TextureView, { type TexLayout } from "$lib/components/TextureView.svelte";
  import MeshView from "$lib/components/MeshView.svelte";
  import { invoke } from "@tauri-apps/api/core";

  const params = new URLSearchParams(window.location.search);
  const job = params.get("job") ?? "";
  const MULTILINE_TIP = "Double-click to compare the whole value in the text diff";
  /** The two sides as the window was opened with them. */
  const opened = {
    left: { path: params.get("left") ?? "", label: params.get("ll") ?? "left" },
    right: { path: params.get("right") ?? "", label: params.get("rl") ?? "right" },
    title: params.get("title") ?? "",
    live: params.get("live") === "1",
  };
  let leftPath = $state(opened.left.path);
  let rightPath = $state(opened.right.path);
  let leftLabel = $state(opened.left.label);
  let rightLabel = $state(opened.right.label);
  let title = $state(opened.title);
  /** The right side is the workspace file, which something else can rewrite. */
  let live = $state(opened.live);

  /** The left side's share of the width, in every side-by-side view. */
  let split = $state(0.5);
  let splitSaved = 0;
  $effect(() => {
    const v = split;
    window.clearTimeout(splitSaved);
    splitSaved = window.setTimeout(() => cacheSet("nav", "assetdiff-split", String(v)), 300);
  });
  let garea = $state<HTMLDivElement | null>(null);

  /** The left value column's share of the two in the property table: its own
   *  ratio, since the table's columns never line up with the panes above. */
  let colSplit = $state(0.5);
  let colSaved = 0;
  $effect(() => {
    const v = colSplit;
    window.clearTimeout(colSaved);
    colSaved = window.setTimeout(() => cacheSet("nav", "assetdiff-colsplit", String(v)), 300);
  });
  let tblEl = $state<HTMLDivElement | null>(null);
  let tblW = $state(0);
  /** The rows' width (the table less its scroll bar), which the header matches. */
  let rowsW = $state(0);
  /** Where the property column ends and the two value columns start (minmax(220px, 34%)). */
  const keyW = $derived(Math.max(220, rowsW * 0.34));
  const colX = $derived(keyW + colSplit * (rowsW - keyW));

  function colSplitDown(e: PointerEvent) {
    if (!tblEl) return;
    const el = tblEl;
    const box = {
      getBoundingClientRect: () => {
        const r = el.getBoundingClientRect();
        return new DOMRect(r.left + keyW, r.top, rowsW - keyW, r.height);
      },
    } as HTMLElement;
    dragSplit(e, box, (v) => (colSplit = v));
  }

  const RH = 22; // row height
  /** An added or removed branch this small opens by itself. */
  const SMALL = 8;

  let data = $state<AssetDiff | null>(null);
  let error = $state("");
  let notice = $state("");
  let loading = $state(true);
  let onlyChanges = $state(true);
  let filter = $state("");
  /** Branches the user opened or closed, overriding the default. */
  let toggled = $state(new Map<number, boolean>());
  let selected = $state(-1);
  let scrollEl = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewH = $state(600);

  /** The graph drawn above the tree. */
  let graphName = $state("");
  /** Height of the graph section, and whether it is folded away. */
  let graphH = $state(Math.round(window.innerHeight * 0.5));
  let graphOpen = $state(true);
  let view = $state({ x: 0, y: 0, k: 1 });
  let selectedNode = $state("");
  let dimSame = $state(true);
  let areaW = $state(0);
  let areaH = $state(0);
  let changeAt = $state(-1);
  let fitted = ""; // the graph the view was last fitted to

  const graph = $derived(data?.graphs.find((g) => g.name === graphName) ?? null);
  /** What the top pane shows: the graphs or the animations' time line. */
  let topMode = $state<"graph" | "anim">("graph");
  let animName = $state("");
  const anims = $derived(data?.animations ?? []);
  const anim = $derived(anims.find((a) => a.name === animName) ?? null);
  const showAnim = $derived(!!anim && (topMode === "anim" || !graph));
  /** The side a graph exists on when only one revision has it, else null. */
  const graphOnly = $derived(graph && !graph.left ? "right" : graph && !graph.right ? "left" : null);
  /** Width of the narrower graph pane: the whole area when only one side is drawn. */
  const paneW = $derived(graphOnly ? areaW : areaW * Math.min(split, 1 - split));

  function pickGraph(name: string) {
    graphName = name;
    selectedNode = "";
    changeAt = -1;
    fitted = "";
  }

  /** Drag the splitter between the graph and the tree. */
  function splitDown(e: PointerEvent) {
    const y0 = e.clientY;
    const h0 = graphH;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => {
      graphH = Math.max(120, Math.min(window.innerHeight - 160, h0 + m.clientY - y0));
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      cacheSet("nav", "assetdiff-graphh", String(graphH));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up, { once: true });
  }

  /** Both revisions in view, in the pane's size. */
  function fit() {
    const b = graph && bounds([graph.left, graph.right]);
    if (!b) return;
    const w = paneW;
    const h = areaH - 24;
    const k = Math.min(1, Math.max(0.03, Math.min((w - 40) / Math.max(b.w, 1), (h - 40) / Math.max(b.h, 1))));
    view = { k, x: (w - b.w * k) / 2 - b.x * k, y: (h - b.h * k) / 2 - b.y * k };
  }
  $effect(() => {
    if (graph && graphOpen && areaW > 0 && fitted !== graph.name) {
      fitted = graph.name;
      untrack(fit);
    }
  });

  /** The nodes that differ, top to bottom (moved-only nodes are not changes). */
  const changed = $derived.by(() => {
    const byId = new Map<string, GNode>();
    for (const n of [...(graph?.left?.nodes ?? []), ...(graph?.right?.nodes ?? [])]) {
      if (n.status !== "same") byId.set(n.id, n);
    }
    return [...byId.values()].sort((a, b) => a.y - b.y || a.x - b.x);
  });

  function nextChange(step: number) {
    if (!changed.length) return;
    changeAt = (changeAt + step + changed.length) % changed.length;
    const n = changed[changeAt];
    void selectNode(n.id);
    const g = geom(n);
    const k = Math.max(view.k, 0.6);
    view = { k, x: paneW / 2 - (g.x + g.w / 2) * k, y: (areaH - 24) / 2 - (g.y + g.h / 2) * k };
  }

  /** A node's row in the tree (under All data › Graphs), or -1. */
  function nodeRow(graphName: string, id: string): number {
    return rowAt(["All data", "Graphs", graphName, id]);
  }

  /** The row at a key path from the top of the tree, or -1. */
  function rowAt(path: string[]): number {
    let lo = 0;
    let hi = rows.length;
    let found = -1;
    for (let depth = 0; depth < path.length; depth++) {
      found = -1;
      for (let j = lo; j < hi; j++) {
        if (rows[j].depth === depth && rows[j].key === path[depth]) {
          found = j;
          break;
        }
      }
      if (found < 0) return -1;
      lo = found + 1;
      hi = shape.end[found];
    }
    return found;
  }

  /** Select a node on both sides and show its entry in the tree, opened. */
  async function selectNode(id: string) {
    selectedNode = id;
    await revealRow(graph ? nodeRow(graph.name, id) : -1);
  }

  /** Open the tree down to a row and scroll it into view. */
  async function revealRow(at: number) {
    if (at < 0) return;
    filter = "";
    if (onlyChanges && rows[at].status === "same") setOnlyChanges(false);
    const next = new Map(toggled);
    for (let p = at; p >= 0; p = shape.parent[p]) next.set(p, true);
    toggled = next;
    selected = at;
    await tick();
    const n = visible.indexOf(at);
    if (n >= 0 && scrollEl) scrollEl.scrollTop = Math.max(0, n * RH - 2 * RH);
  }

  // --- textures: both revisions' source pixels, decoded in Rust -------------
  let texLayouts = $state<[TexLayout | null, TexLayout | null]>([null, null]);
  let texLoading = $state(false);
  let texError = $state("");
  const isTexture = $derived(/Texture/.test(data?.class ?? ""));

  /** One view of one side: RGBA from Rust, or a PNG/JPEG source decoded here. */
  async function texView(side: 0 | 1, block: number, layer: number, mip: number, slice: number, max: number) {
    const path = side === 0 ? leftPath : rightPath;
    if (!path || !texLayouts[side]) return null;
    const buf = new Uint8Array(
      await invoke<ArrayBuffer>("texture_pixels", { path, job, block, layer, mip, slice, max }),
    );
    const kind = buf[0];
    const head = new DataView(buf.buffer, buf.byteOffset, 9);
    const body = buf.subarray(9);
    if (kind === 0) return new ImageData(new Uint8ClampedArray(body), head.getUint32(1, true), head.getUint32(5, true));
    const bmp = await createImageBitmap(new Blob([body], { type: kind === 1 ? "image/png" : "image/jpeg" }));
    const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d")!;
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(0, 0, bmp.width, bmp.height);
  }

  async function loadTexture() {
    texLoading = true;
    try {
      texLayouts = (await Promise.all(
        [leftPath, rightPath].map((path) => invoke<TexLayout | null>("texture_layout", { path })),
      )) as [TexLayout | null, TexLayout | null];
    } catch (e) {
      texError = String(e);
    } finally {
      texLoading = false;
    }
  }

  // --- meshes: both revisions' source geometry, decoded in Rust ---------------
  const isMesh = $derived(/^(StaticMesh|SkeletalMesh)$/.test(data?.class ?? ""));
  const meshView = (lod: string) =>
    invoke<ArrayBuffer>("mesh_view", { left: leftPath, right: rightPath, job, lod });

  function setNotice(m: string, ms = 5000) {
    notice = m;
    window.setTimeout(() => (notice = ""), ms);
  }

  async function load() {
    data = await p4.assetDiff(leftPath, rightPath, job);
    // Stay on the graph being looked at, else open on the one that changed most.
    if (!data.graphs.some((g) => g.name === graphName)) {
      graphName = [...data.graphs].sort((a, b) => b.changes - a.changes)[0]?.name ?? "";
    }
    if (/Texture/.test(data.class)) void loadTexture();
    if (!data.animations.some((a) => a.name === animName)) {
      animName = (data.animations.find((a) => a.status !== "same") ?? data.animations[0])?.name ?? "";
      // Open on the time line when that is where the changes are.
      const graphChanged = data.graphs.some((g) => g.changes > 0);
      if (data.animations.some((a) => a.status !== "same") && !graphChanged) topMode = "anim";
    }
  }

  onMount(async () => {
    onlyChanges = ((await cacheGet("nav", "assetdiff-changes")) ?? "1") === "1";
    const h = Number(await cacheGet("nav", "assetdiff-graphh"));
    if (h > 0) graphH = Math.min(h, window.innerHeight - 160);
    const sp = Number(await cacheGet("nav", "assetdiff-split"));
    if (sp > 0 && sp < 1) split = sp;
    const cs = Number(await cacheGet("nav", "assetdiff-colsplit"));
    if (cs > 0 && cs < 1) colSplit = cs;
    void loadRevisions();
    try {
      await load();
    } catch (e) {
      error = String(e);
    } finally {
      loading = false;
    }
    if (live) await setWatch(true);
  });

  /** Watch the workspace file while it is the right side. */
  async function setWatch(on: boolean) {
    const label = getCurrentWindow().label;
    if (!on) {
      stopWatching?.();
      stopWatching = null;
      changedOnDisk = false;
      await p4.unwatchFile(label).catch(() => {});
      return;
    }
    if (stopWatching) return;
    diskDigest = await p4.fileDigest(rightPath).catch(() => "");
    void p4.watchFile(label, rightPath).catch(() => {});
    stopWatching = await listen("file-on-disk-changed", () => {
      void p4
        .fileDigest(rightPath)
        .then((now) => {
          if (now !== diskDigest) changedOnDisk = true;
        })
        .catch(() => {});
    });
  }

  // --- revision pickers: compare any two revisions of the file in this window ---
  /** One revision the pickers offer; `key` is its spec. */
  type Rev = { key: string; label: string; text: string; deleted: boolean };
  /** "" = the side as the window opened it; WS = the workspace file. */
  const WS = "workspace";
  let conn: P4Conn | null = null;
  let depotFile = "";
  let revs = $state<Rev[]>([]);
  /** The workspace file, when the file is synced and on disk. */
  let workspaceFile = $state("");
  let leftKey = $state("");
  let rightKey = $state("");
  let picking = $state(false);
  /** The picker entry each side opened on; "" when it is none of them (a shelf). */
  let openedKey = $state({ left: "", right: "" });
  /** Newest first: the workspace file, then every revision that has content. */
  const sequence = $derived([...(workspaceFile ? [WS] : []), ...revs.filter((r) => !r.deleted).map((r) => r.key)]);

  const baseName = (p: string) => p.split("/").pop() ?? p;
  const field = (r: P4Record, k: string) => String(r[k] ?? "");

  async function loadRevisions() {
    try {
      const j = await assetDiffJob(job);
      if (!j.file) return;
      conn = j.conn;
      depotFile = j.file;
      const [log, st] = await Promise.all([
        p4.filelog(j.conn, j.file, 200, true).catch(() => [] as P4Record[]),
        p4.fstat(j.conn, j.file).catch(() => [] as P4Record[]),
      ]);
      const have = st[0] ? field(st[0], "haveRev") : "";
      const clientFile = st[0] ? field(st[0], "clientFile") : "";
      const head = st[0] ? field(st[0], "depotFile") : "";
      revs = log
        .filter((r) => field(r, "rev"))
        .map((r) => {
          const file = field(r, "depotFile") || depotFile;
          const rev = field(r, "rev");
          const time = Number(field(r, "time"));
          const date = time ? new Date(time * 1000).toLocaleDateString() : "";
          const desc = field(r, "desc").split("\n")[0].trim();
          const other = file !== depotFile ? `${baseName(file)} ` : "";
          const mark = file === head && rev === have ? " (have)" : "";
          return {
            key: `${file}#${rev}`,
            label: `${baseName(file)}#${rev}`,
            text: `${other}#${rev}${mark} · ${field(r, "change")} · ${field(r, "user")} · ${date} · ${desc.length > 60 ? desc.slice(0, 60) + "…" : desc}`,
            deleted: field(r, "action").includes("delete"),
          };
        });
      if (clientFile && (await p4.fileDigest(clientFile).then(() => true, () => false))) workspaceFile = clientFile;
      openedKey = { left: keyOf(opened.left.label), right: keyOf(opened.right.label) };
      leftKey = openedKey.left;
      rightKey = openedKey.right;
    } catch {
      revs = [];
    }
  }

  /** The picker entry a side's label names, or "" (shown as opened). */
  function keyOf(label: string): string {
    if (/\(workspace\)$/.test(label)) return workspaceFile ? WS : "";
    const m = /^(.*?)#(\d+)/.exec(label);
    if (!m) return "";
    const [, who, rev] = m;
    return revs.find((r) => r.key.endsWith(`#${rev}`) && (r.key === `${who}#${rev}` || r.label === `${baseName(who)}#${rev}`))?.key ?? "";
  }

  /** A side's file and label for a picker entry. */
  async function sideFor(side: "left" | "right", key: string): Promise<{ path: string; label: string }> {
    if (key === "") return opened[side];
    if (key === WS) return { path: workspaceFile, label: `${baseName(depotFile)} (workspace)` };
    return { path: await p4.printRevision(conn!, key), label: revs.find((r) => r.key === key)?.label ?? key };
  }

  /** Compare another pair of revisions in this window. */
  async function setPair(lk: string, rk: string) {
    if (picking || !conn) return;
    picking = true;
    try {
      const [l, r] = await Promise.all([
        lk === leftKey ? { path: leftPath, label: leftLabel } : sideFor("left", lk),
        rk === rightKey ? { path: rightPath, label: rightLabel } : sideFor("right", rk),
      ]);
      const wasLive = live;
      leftPath = l.path;
      leftLabel = l.label;
      rightPath = r.path;
      rightLabel = r.label;
      leftKey = lk;
      rightKey = rk;
      live = rk === WS || (rk === "" && opened.live);
      title = lk === "" && rk === "" ? opened.title : `${baseName(depotFile)}  ${l.label} → ${r.label}`;
      await getCurrentWindow().setTitle(`Asset diff — ${title}`).catch(() => {});
      if (wasLive) await setWatch(false);
      await reloadPair();
      if (live) await setWatch(true);
    } catch (e) {
      setNotice(String(e), 8000);
    } finally {
      picking = false;
    }
  }

  /** Step the pair one revision back (older) or forward (newer) in history. */
  function step(dir: 1 | -1) {
    const li = sequence.indexOf(leftKey);
    const ri = sequence.indexOf(rightKey);
    if (dir === 1 && li >= 0 && li + 1 < sequence.length) void setPair(sequence[li + 1], leftKey);
    if (dir === -1 && ri > 0) void setPair(rightKey, sequence[ri - 1]);
  }
  const canOlder = $derived(sequence.indexOf(leftKey) >= 0 && sequence.indexOf(leftKey) + 1 < sequence.length);
  const canNewer = $derived(sequence.indexOf(rightKey) > 0);

  // --- the workspace file rewritten while the window is open (a save in the editor) ---
  let changedOnDisk = $state(false);
  let reloading = $state(false);
  /** Bumps on a reload, so the texture and mesh views read the file again. */
  let generation = $state(0);
  /** The workspace file as this window last read it. */
  let diskDigest = "";
  let stopWatching: (() => void) | null = null;
  onDestroy(() => {
    stopWatching?.();
    if (live) void p4.unwatchFile(getCurrentWindow().label).catch(() => {});
  });

  /** Compare against the file as it stands now. Offered, never done on its own:
   *  a diff rearranging itself while it is being read is not a kindness. */
  async function reloadFromDisk() {
    reloading = true;
    try {
      const now = await p4.fileDigest(rightPath).catch(() => "");
      await reloadPair();
      diskDigest = now;
      changedOnDisk = false;
    } catch (e) {
      setNotice(String(e), 8000);
    } finally {
      reloading = false;
    }
  }

  /** Read both sides again and start the views over on them. */
  async function reloadPair() {
    await load();
    toggled = new Map();
    selected = -1;
    selectedNode = "";
    changeAt = -1;
    generation++;
  }

  const rows = $derived(data?.rows ?? []);
  /** The only side the asset exists on (added or deleted), else null. */
  const only = $derived.by(() => {
    const top = rows.filter((r) => r.depth === 0);
    if (!top.length) return null;
    if (top.every((r) => r.status === "added")) return "right";
    if (top.every((r) => r.status === "removed")) return "left";
    return null;
  });
  /** Index just past each row's subtree, and each row's parent. */
  const shape = $derived.by(() => {
    const end = new Array<number>(rows.length);
    const parent = new Array<number>(rows.length).fill(-1);
    const stack: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      while (stack.length && rows[stack[stack.length - 1]].depth >= rows[i].depth) end[stack.pop()!] = i;
      if (stack.length) parent[i] = stack[stack.length - 1];
      stack.push(i);
    }
    for (const i of stack) end[i] = rows.length;
    return { end, parent };
  });

  const summaryChanged = $derived(rows.some((r) => r.depth === 0 && r.key !== "All data" && r.status !== "same"));

  function isOpen(i: number): boolean {
    const t = toggled.get(i);
    if (t !== undefined) return t;
    const r = rows[i];
    // The raw package contents behind an asset-type summary: there when wanted,
    // or when they hold every change (a graph edit).
    if (r.depth === 0 && r.key === "All data") return !summaryChanged;
    if (r.status === "changed") return true;
    if (r.status === "same") return false;
    // An object that came or went shows as one row saying what it was.
    if (!isSize(r.left ?? r.right) && inObjects(i)) return false;
    return shape.end[i] - i - 1 <= SMALL;
  }

  /** Whether a row sits under the package's Objects (an object, not a property). */
  function inObjects(i: number): boolean {
    let p = shape.parent[i];
    if (p < 0 || rows[i].key === "Properties" || rows[i].key === "Pins") return false;
    for (; p >= 0; p = shape.parent[p]) {
      if (rows[p].key === "Objects" && (rows[p].depth === 0 || (rows[p].depth === 1 && rows[shape.parent[p]].key === "All data")))
        return true;
      if (rows[p].key === "Properties" || rows[p].key === "Pins") return false;
    }
    return false;
  }

  function matches(i: number, term: string): boolean {
    const r = rows[i];
    return (
      r.key.toLowerCase().includes(term) ||
      (r.left ?? "").toLowerCase().includes(term) ||
      (r.right ?? "").toLowerCase().includes(term)
    );
  }

  /** The rows on screen, in order. */
  const visible = $derived.by(() => {
    const out: number[] = [];
    const term = filter.trim().toLowerCase();
    // With a filter: the matching rows, the branches leading to them, and what
    // an open match holds.
    let keep: Uint8Array | null = null;
    if (term) {
      keep = new Uint8Array(rows.length);
      for (let i = 0; i < rows.length; i++) {
        if (!matches(i, term)) continue;
        for (let p = i; p >= 0 && !keep[p]; p = shape.parent[p]) keep[p] = 1;
        for (let c = i + 1; c < shape.end[i]; c++) keep[c] = 1;
      }
    }
    let i = 0;
    while (i < rows.length) {
      const r = rows[i];
      if ((onlyChanges && r.status === "same") || (keep && !keep[i])) {
        i = shape.end[i];
        continue;
      }
      out.push(i);
      const open = keep && keep[i] && !matches(i, term) ? true : isOpen(i);
      i = r.kids && !open ? shape.end[i] : i + 1;
    }
    return out;
  });

  const first = $derived(Math.max(0, Math.floor(scrollTop / RH) - 10));
  const last = $derived(Math.min(visible.length, Math.ceil((scrollTop + viewH) / RH) + 10));

  function toggle(i: number, open = !isOpen(i)) {
    const next = new Map(toggled);
    next.set(i, open);
    toggled = next;
  }

  /** Open or close every branch at once. */
  function setAll(open: boolean) {
    const next = new Map<number, boolean>();
    rows.forEach((r, i) => r.kids && next.set(i, open));
    toggled = next;
  }

  function setOnlyChanges(v: boolean) {
    onlyChanges = v;
    cacheSet("nav", "assetdiff-changes", v ? "1" : "0");
  }

  /** Custom nodes whose code the graph draws whole, on both sides. */
  const unfolded = new SvelteSet<string>();
  function toggleUnfold(id: string) {
    if (unfolded.has(id)) unfolded.delete(id);
    else unfolded.add(id);
  }

  /** A value over several lines (a Custom node's HLSL): the table shows one line
   *  of it, so it is compared whole in the text diff. */
  function multiline(i: number): boolean {
    const r = rows[i];
    return !r.kids && [r.left, r.right].some((v) => v?.includes("\n"));
  }
  async function openValueDiff(i: number) {
    const r = rows[i];
    const owner = shape.parent[i] >= 0 ? rows[shape.parent[i]].key : r.key;
    try {
      const pair = await p4.textDiffPair(
        r.left ?? "",
        r.right ?? "",
        `${owner}.${r.key === "Code" ? "hlsl" : "txt"}`,
        leftLabel,
        rightLabel,
        pathOf(i),
      );
      await openDiffWindow(pair);
    } catch (e) {
      setNotice(String(e), 5000);
    }
  }

  /** "Objects › BP_C › Properties › Speed" for the clipboard. */
  function pathOf(i: number): string {
    const parts: string[] = [];
    for (let p = i; p >= 0; p = shape.parent[p]) parts.unshift(rows[p].key);
    return parts.join(" › ");
  }

  function copyRow(i: number) {
    const r = rows[i];
    const side = (v: string | null) => v ?? "(none)";
    const text =
      r.status === "same" ? `${pathOf(i)} = ${side(r.right)}` : `${pathOf(i)}: ${side(r.left)} → ${side(r.right)}`;
    setClipboard(text).then(() => setNotice("Copied."), (e) => setNotice(String(e)));
  }

  function scrollToRow(n: number) {
    if (!scrollEl) return;
    const y = n * RH;
    if (y < scrollEl.scrollTop) scrollEl.scrollTop = y;
    else if (y + RH > scrollEl.scrollTop + scrollEl.clientHeight) scrollEl.scrollTop = y + RH - scrollEl.clientHeight;
  }

  function onKey(e: KeyboardEvent) {
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    const at = visible.indexOf(selected);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = Math.max(0, Math.min(visible.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)));
      selected = visible[n] ?? -1;
      scrollToRow(n);
    } else if (e.key === "ArrowRight" && selected >= 0 && rows[selected].kids) {
      toggle(selected, true);
    } else if (e.key === "ArrowLeft" && selected >= 0) {
      if (rows[selected].kids && isOpen(selected)) toggle(selected, false);
      else if (shape.parent[selected] >= 0) {
        selected = shape.parent[selected];
        scrollToRow(visible.indexOf(selected));
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key === "c" && selected >= 0 && !window.getSelection()?.toString()) {
      e.preventDefault();
      copyRow(selected);
    }
  }

  async function openInUnreal() {
    try {
      const j = await assetDiffJob(job);
      setNotice("Opening Unreal diff…", 15000);
      const mode = await p4.openUnrealDiff(j.conn, leftPath, rightPath, j.name, leftLabel, rightLabel);
      setNotice(
        mode === "remote"
          ? "Diff opened in the running Unreal Editor."
          : mode === "nocompare"
            ? "No earlier revision of this asset to compare."
            : mode.startsWith("single")
              ? "No earlier revision — opened the asset in Unreal instead."
              : "Launching Unreal Editor for the diff — this takes a moment…",
        8000,
      );
    } catch (e) {
      setNotice(String(e), 8000);
    }
  }

  const MARK = { same: "", changed: "~", added: "+", removed: "−" } as const;

  /** A container's size ("{4}", "[12]") rather than a value or a node's label. */
  function isSize(v: string | null): boolean {
    return v !== null && /^(\{\d+\}|\[\d+\])$/.test(v);
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="wrap">
  <div class="bar">
    <span class="name mono" title={title}>{title}</span>
    {#if data?.class}<span class="cls">{data.class}</span>{/if}
    {#if data}
      <span class="dim"
        >{data.changes === 0 ? "no differences" : `${data.changes} change${data.changes === 1 ? "" : "s"}`}{data.rawChanges
          ? ` · ${data.rawChanges} in all data`
          : ""}</span
      >
    {/if}
    <span class="grow"></span>
    {#if sequence.length > 1}
      <button onclick={() => step(1)} disabled={picking || !canOlder} title="Compare the previous pair of revisions"
        >◀ Older</button
      >
      <button onclick={() => step(-1)} disabled={picking || !canNewer} title="Compare the next pair of revisions"
        >Newer ▶</button
      >
      {#if picking}<span class="dim">reading…</span>{/if}
    {/if}
    <input class="filter" placeholder="Filter properties…" bind:value={filter} spellcheck="false" />
    <label class="opt"
      ><input type="checkbox" checked={onlyChanges} onchange={(e) => setOnlyChanges(e.currentTarget.checked)} />Changes
      only</label
    >
    <button onclick={() => setAll(true)} title="Open every branch">Expand all</button>
    <button onclick={() => setAll(false)} title="Close every branch">Collapse all</button>
    <button onclick={openInUnreal} title="Diff the same two files in Unreal's own asset diff">Open in Unreal</button>
  </div>
  {#if notice}<div class="note">{notice}</div>{/if}
  {#if changedOnDisk}
    <div class="stale">
      <span>This file has changed on disk since the window opened.</span>
      <span class="grow"></span>
      <button disabled={reloading} onclick={reloadFromDisk}>{reloading ? "Reading…" : "Reload"}</button>
      <button disabled={reloading} onclick={() => (changedOnDisk = false)} title="Keep showing what the window has"
        >Ignore</button
      >
    </div>
  {/if}
  {#if data?.leftError}<div class="err">{leftLabel}: {data.leftError}</div>{/if}
  {#if data?.rightError}<div class="err">{rightLabel}: {data.rightError}</div>{/if}

  {#if error}
    <div class="err mono">{error}</div>
  {:else if loading}
    <div class="pad dim">Reading both revisions…</div>
  {:else}
    {#if graph || anim}
      <div class="gsec" style={graphOpen ? `height:${graphH}px` : ""}>
        <div class="gbar">
          <button class="fold" onclick={() => ((graphOpen = !graphOpen), (fitted = ""))} title={graphOpen ? "Hide the graph" : "Show the graph"}
            >{graphOpen ? "▾" : "▸"}</button
          >
          {#if graph && anim}
            <span class="modes">
              <button class:on={!showAnim} onclick={() => ((topMode = "graph"), (fitted = ""))}>Graphs</button>
              <button class:on={showAnim} onclick={() => (topMode = "anim")}
                >Animations{anims.some((a) => a.status !== "same") ? " •" : ""}</button
              >
            </span>
          {/if}
          {#if showAnim && anim}
            <select value={animName} onchange={(e) => (animName = e.currentTarget.value)}>
              {#each anims as a (a.name)}
                <option value={a.name}
                  >{a.name}{a.status === "same" ? "" : ` (${a.status === "changed" ? `${a.lanes.filter((l) => l.status !== "same").length} changed` : a.status})`}</option
                >
              {/each}
            </select>
            {#if graphOpen}
              <span class="grow"></span>
              <span class="legend"
                ><i class="lg-added"></i>added <i class="lg-removed"></i>removed <i class="lg-changed"></i>changed · keys
                only on one side take its colour</span
              >
            {/if}
          {:else if graph}
            <select value={graphName} onchange={(e) => pickGraph(e.currentTarget.value)}>
              {#each data?.graphs ?? [] as g (g.name)}
                <option value={g.name}>{g.name}{g.changes ? ` (${g.changes})` : ""}</option>
              {/each}
            </select>
            {#if graphOpen}
              <button onclick={() => nextChange(-1)} disabled={!changed.length} title="Previous changed node">◀</button>
              <button onclick={() => nextChange(1)} disabled={!changed.length} title="Next changed node">Next change ▶</button>
              <span class="dim"
                >{changed.length
                  ? `${changeAt >= 0 ? changeAt + 1 : "–"} / ${changed.length} changed node${changed.length === 1 ? "" : "s"}`
                  : "no node changed"}</span
              >
              <span class="grow"></span>
              <span class="legend"
                ><i class="lg-added"></i>added <i class="lg-removed"></i>removed <i class="lg-changed"></i>changed
                <i class="lg-moved"></i>moved</span
              >
              <label class="opt"><input type="checkbox" bind:checked={dimSame} />Dim unchanged</label>
              <button onclick={fit} title="Show the whole graph">Fit</button>
            {/if}
          {/if}
        </div>
        {#if graphOpen && showAnim && anim}
          <AnimTimeline
            {anim}
            {leftLabel}
            {rightLabel}
            onselect={(track) => void revealRow(rowAt(["Animations", anim.name, track]))}
          />
        {:else if graphOpen && graph}
          <div class="garea" bind:this={garea} bind:clientWidth={areaW} bind:clientHeight={areaH}>
            {#if graphOnly !== "right"}
              <AssetGraph
                side={graph.left}
                title={leftLabel}
                bind:view
                selected={selectedNode}
                dim={dimSame}
                onselect={(id) => void selectNode(id)}
                grow={graphOnly ? 1 : split}
                {unfolded}
                onunfold={toggleUnfold}
              />
            {/if}
            {#if !graphOnly}
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <div class="vsplit" onpointerdown={(e) => garea && dragSplit(e, garea, (r) => (split = r))} title="Drag to resize"></div>
            {/if}
            {#if graphOnly !== "left"}
              <AssetGraph
                grow={graphOnly ? 1 : 1 - split}
                side={graph.right}
                title={rightLabel}
                bind:view
                selected={selectedNode}
                dim={dimSame}
                onselect={(id) => void selectNode(id)}
                {unfolded}
                onunfold={toggleUnfold}
              />
            {/if}
          </div>
        {/if}
      </div>
      {#if graphOpen}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="split" onpointerdown={splitDown} title="Drag to resize"></div>
      {/if}
    {:else if isTexture}
      <div class="gsec" style="height:{graphH}px">
        {#if texError}<div class="err mono">{texError}</div>{/if}
        {#if texLoading}
          <div class="pad dim">Reading the texture's source layout…</div>
        {:else if texLayouts[0] || texLayouts[1]}
          {#key generation}<TextureView layouts={texLayouts} load={texView} {leftLabel} {rightLabel} bind:split />{/key}
        {/if}
      </div>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="split" onpointerdown={splitDown} title="Drag to resize"></div>
    {:else if isMesh}
      <div class="gsec" style="height:{graphH}px">
        {#key generation}<MeshView load={meshView} {leftLabel} {rightLabel} bind:split />{/key}
      </div>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="split" onpointerdown={splitDown} title="Drag to resize"></div>
    {:else if data?.dataOnly}
      <div class="dataonly">
        Data-only Blueprint: it saves no graphs, only its parent class and the defaults it overrides (under
        <b>Class defaults</b>).
      </div>
    {/if}
    {#snippet picker(side: "left" | "right", key: string, label: string)}
      {#if sequence.length}
        <select
          class="rev"
          value={key}
          disabled={picking}
          title="Compare another revision on this side"
          onchange={(e) =>
            void (side === "left" ? setPair(e.currentTarget.value, rightKey) : setPair(leftKey, e.currentTarget.value))}
        >
          {#if openedKey[side] === ""}<option value="">{opened[side].label}</option>{/if}
          {#if workspaceFile}<option value={WS}>Workspace file</option>{/if}
          {#each revs as r (r.key)}
            <option value={r.key} disabled={r.deleted}>{r.text}{r.deleted ? " (deleted)" : ""}</option>
          {/each}
        </select>
      {:else}{label}{/if}
    {/snippet}
    <div class="tbl" bind:this={tblEl} bind:clientWidth={tblW} style="--l:{colSplit}fr;--r:{1 - colSplit}fr">
    <div class="head" class:single={only} style="padding-right:{Math.max(0, tblW - rowsW)}px">
      <span>Property</span>
      {#if only !== "right"}
        <span class="side">
          {#if data?.leftThumb}<img src={data.leftThumb} alt="" />{/if}{@render picker("left", leftKey, leftLabel)}
        </span>
      {/if}
      {#if only !== "left"}
        <span class="side">
          {#if data?.rightThumb}<img src={data.rightThumb} alt="" />{/if}{@render picker("right", rightKey, rightLabel)}
        </span>
      {/if}
    </div>
    <div
      class="scroll"
      bind:this={scrollEl}
      bind:clientHeight={viewH}
      bind:clientWidth={rowsW}
      onscroll={() => (scrollTop = scrollEl?.scrollTop ?? 0)}
    >
      {#if !visible.length}
        <div class="pad dim">
          {filter ? "Nothing matches the filter." : onlyChanges ? "The two revisions hold the same data." : "Empty."}
        </div>
      {/if}
      <div class="rows" style="height:{visible.length * RH}px">
        {#each visible.slice(first, last) as i, k (i)}
          {@const r = rows[i]}
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="row s-{r.status}"
            class:single={only}
            class:sel={i === selected}
            class:diffval={r.status === "changed" && r.left !== r.right && !isSize(r.left)}
            style="top:{(first + k) * RH}px"
            onclick={() => (selected = i)}
            ondblclick={() => (r.kids ? toggle(i) : multiline(i) && openValueDiff(i))}
          >
            <span class="key" style="padding-left:{6 + r.depth * 16}px" title={pathOf(i)}>
              {#if r.kids}
                <button class="tw" onclick={(e) => (e.stopPropagation(), toggle(i))}>{isOpen(i) ? "▾" : "▸"}</button>
              {:else}<span class="tw"></span>{/if}<span class="mk">{MARK[r.status]}</span>{r.key}
            </span>
            {#if only !== "right"}
              <span class="val l" class:muted={isSize(r.left)} title={multiline(i) ? MULTILINE_TIP : (r.left ?? "")}
                >{r.left ?? ""}</span
              >
            {/if}
            {#if only !== "left"}
              <span class="val r" class:muted={isSize(r.right)} title={multiline(i) ? MULTILINE_TIP : (r.right ?? "")}
                >{r.right ?? ""}</span
              >
            {/if}
          </div>
        {/each}
      </div>
    </div>
    {#if !only && rowsW > 0}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <i class="colsplit" style:left="{colX}px" onpointerdown={colSplitDown} title="Drag to resize"></i>
    {/if}
    </div>
  {/if}
</div>

<style>
  .wrap {
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
  }
  .bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 8px;
    border-bottom: 1px solid var(--border);
    font-size: 12px;
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
  }
  .cls {
    flex: none;
    font-size: 11px;
    padding: 0 6px;
    border-radius: 8px;
    border: 1px solid var(--border);
  }
  .grow {
    flex: 1;
  }
  .filter {
    width: 200px;
    font-size: 12px;
  }
  .opt {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
  }
  .dim {
    opacity: 0.65;
  }
  .mono {
    font-family: var(--mono);
  }
  .err,
  .note,
  .pad {
    flex: none;
    padding: 6px 10px;
    font-size: 12px;
  }
  .err {
    color: var(--warn);
    background: color-mix(in srgb, var(--warn) 12%, transparent);
  }
  .stale {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    font-size: 12px;
    color: #f0c674;
    background: color-mix(in srgb, #f0c674 12%, transparent);
    border-bottom: 1px solid color-mix(in srgb, #f0c674 40%, transparent);
  }
  .stale button {
    font-size: 11px;
    padding: 1px 8px;
    flex: none;
  }
  .head,
  .row {
    display: grid;
    grid-template-columns: minmax(220px, 34%) var(--l, 1fr) var(--r, 1fr);
  }
  .head.single,
  .row.single {
    grid-template-columns: minmax(220px, 34%) 1fr;
  }
  .head {
    flex: none;
    font-size: 12px;
    font-weight: 600;
    border-bottom: 1px solid var(--border);
  }
  .head > span {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .tbl {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    position: relative;
  }
  .colsplit {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 6px;
    margin-left: -3px;
    cursor: col-resize;
    z-index: 2;
  }
  .colsplit:hover {
    background: #5a96e6;
  }
  .rev {
    min-width: 0;
    max-width: 100%;
    font-size: 12px;
    font-weight: 600;
  }
  .head img {
    height: 48px;
    width: 48px;
    object-fit: contain;
    border-radius: 3px;
  }
  .scroll {
    flex: 1;
    overflow: auto;
  }
  .rows {
    position: relative;
  }
  .row {
    position: absolute;
    left: 0;
    right: 0;
    height: 22px;
    line-height: 22px;
    font-family: var(--mono);
    font-size: 12px;
    border-left: 3px solid transparent;
    cursor: default;
  }
  .row.sel {
    outline: 1px solid color-mix(in srgb, var(--accent, #5a96e6) 70%, transparent);
    outline-offset: -1px;
  }
  .row > span {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .val {
    padding: 0 8px;
    border-left: 1px solid var(--border);
  }
  .muted {
    opacity: 0.5;
  }
  .tw {
    display: inline-block;
    width: 14px;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font-size: 10px;
    cursor: pointer;
  }
  .mk {
    display: inline-block;
    width: 12px;
    font-weight: 700;
  }
  .gbar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 8px;
    font-size: 12px;
    border-bottom: 1px solid var(--border);
  }
  .legend {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    opacity: 0.8;
  }
  .legend i {
    display: inline-block;
    width: 12px;
    height: 8px;
    margin-left: 6px;
    border-radius: 2px;
  }
  .lg-added {
    background: #5faf5f;
  }
  .lg-removed {
    background: #d9873a;
  }
  .lg-changed {
    background: #5a96e6;
  }
  .lg-moved {
    border: 1px dashed #9aa0aa;
  }
  .garea {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .vsplit {
    flex: none;
    width: 5px;
    cursor: col-resize;
    background: var(--border);
  }
  .vsplit:hover {
    background: #5a96e6;
  }
  .gsec {
    flex: none;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .dataonly {
    flex: none;
    padding: 8px 10px;
    font-size: 12px;
    opacity: 0.8;
    border-bottom: 1px solid var(--border);
  }
  .split {
    flex: none;
    height: 5px;
    cursor: row-resize;
    background: var(--border);
  }
  .split:hover {
    background: #5a96e6;
  }
  .fold {
    padding: 0 6px;
  }
  .modes {
    display: flex;
  }
  .modes button {
    padding: 1px 8px;
    border-radius: 0;
  }
  .modes button:first-child {
    border-radius: 3px 0 0 3px;
  }
  .modes button:last-child {
    border-radius: 0 3px 3px 0;
  }
  .modes button.on {
    background: var(--bg-sel);
    border-color: var(--accent);
  }
  .s-changed {
    background: rgba(90, 150, 230, 0.1);
    border-left-color: #5a96e6;
  }
  .s-changed .mk {
    color: #7aaef0;
  }
  .s-changed.diffval .l {
    background: rgba(217, 135, 58, 0.16);
  }
  .s-changed.diffval .r {
    background: rgba(108, 195, 108, 0.17);
  }
  .s-added {
    background: rgba(108, 195, 108, 0.12);
    border-left-color: #5faf5f;
  }
  .s-added .mk {
    color: #7cc47c;
  }
  .s-removed {
    background: rgba(217, 135, 58, 0.12);
    border-left-color: #d9873a;
  }
  .s-removed .mk {
    color: #d9873a;
  }
</style>
