import type { WindowPlacement } from "../hooks/useWorkspace.types";

const EDGE = 16;
const GAP = 16;

/**
 * Where a guide opens: beside the window it was asked from, so it does not cover the controls it
 * points at (#4710). Right of that window when the view has room there, else left of it; when
 * neither side holds all of it, at the view's edge on the side with more room, covering as little
 * as it can. Null (the workspace's own place) when that window is not shown at its own size.
 */
export function besideWindow(sourceWindowId: string): WindowPlacement {
  return ({ list, vp, w, h }) => {
    const source = list.find(
      (win) => win.id === sourceWindowId && win.minimized !== true && !win.max,
    );
    if (source === undefined) return null;
    const y = Math.max(vp.y + EDGE, Math.min(source.y, vp.y + vp.h - h - EDGE));
    const minX = vp.x + EDGE;
    const maxX = Math.max(minX, vp.x + vp.w - w - EDGE);
    const right = source.x + source.w + GAP;
    if (right <= maxX) return { x: right, y };
    const left = source.x - GAP - w;
    if (left >= minX) return { x: left, y };
    const roomRight = vp.x + vp.w - (source.x + source.w);
    return { x: roomRight >= source.x - vp.x ? maxX : minX, y };
  };
}
