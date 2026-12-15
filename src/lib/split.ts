//! The asset diff's left/right split: one ratio shared by the graph, texture,
//! mesh and property views, dragged from any of their dividers.

export const SPLIT_MIN = 0.1;
export const SPLIT_MAX = 0.9;

/** Follow a drag on a divider: `onratio` gets the left side's share of `box`'s
 *  width on every move. */
export function dragSplit(e: PointerEvent, box: HTMLElement, onratio: (ratio: number) => void): void {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const el = e.currentTarget as HTMLElement;
  el.setPointerCapture(e.pointerId);
  const move = (m: PointerEvent) => {
    const r = box.getBoundingClientRect();
    if (r.width > 0) onratio(Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, (m.clientX - r.left) / r.width)));
  };
  const up = () => el.removeEventListener("pointermove", move);
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up, { once: true });
  el.addEventListener("lostpointercapture", up, { once: true });
}
