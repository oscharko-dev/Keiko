import { prefersReducedMotion } from "@/lib/reduced-motion";

interface Span {
  readonly left: number;
  readonly right: number;
}

const DOCK_MARGIN = 16;

/**
 * The horizontal centre of the orb's dock: the middle of the workspace, unless the dock would cover
 * the guide it reads there and the free space beside that guide is wide enough for it.
 */
export function dockCenter(workspace: Span, guide: Span, dockWidth: number): number {
  const middle = (workspace.left + workspace.right) / 2;
  const needed = dockWidth + 2 * DOCK_MARGIN;
  const covers = guide.left < middle + needed / 2 && guide.right > middle - needed / 2;
  // A minimized Help window has no box of its own.
  if (!covers || guide.right <= guide.left) return middle;
  const before = guide.left - workspace.left;
  const after = workspace.right - guide.right;
  if (Math.max(before, after) < needed) return middle;
  return after >= before ? (guide.right + workspace.right) / 2 : (workspace.left + guide.left) / 2;
}

/** Puts `dock` where {@link dockCenter} says, relative to the workspace that contains it. */
export function placeDock(dock: HTMLElement, workspace: HTMLElement, guide: Element): void {
  const bounds = workspace.getBoundingClientRect();
  const center = dockCenter(bounds, guide.getBoundingClientRect(), dock.offsetWidth);
  dock.style.left = `${String(center - bounds.left)}px`;
}

const FLIGHT_MS = { out: 900, home: 600 } as const;
const FLIGHT_ARC = 110;

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high);
}

// A button scrolled out of its guide is not visible: the flight then meets the guide's nearest edge.
function flightKeyframes(orb: DOMRect, origin: DOMRect, guide: DOMRect): Keyframe[] {
  const originX = clamp(origin.left + origin.width / 2, guide.left, guide.right);
  const originY = clamp(origin.top + origin.height / 2, guide.top, guide.bottom);
  const x = originX - (orb.left + orb.width / 2);
  const y = originY - (orb.top + orb.height / 2);
  const scale = origin.width / orb.width;
  return [
    { transform: `translate(${String(x)}px, ${String(y)}px) scale(${String(scale)})` },
    {
      transform: `translate(${String(x / 2)}px, ${String(y / 2 - FLIGHT_ARC)}px) scale(${String((1 + scale) / 2)})`,
    },
    { transform: "translate(0px, 0px) scale(1)" },
  ];
}

/**
 * Flies `orb` between `origin` (its place in a button of `guide`) and the workspace, then calls
 * `onArrived`. Without an origin, without a visible box, or with reduced motion it arrives at once.
 * Returns the function that abandons the flight; `onArrived` is not called after that.
 */
export function flyOrb(
  orb: HTMLElement,
  origin: Element | null,
  guide: Element,
  direction: "out" | "home",
  onArrived: () => void,
): () => void {
  let abandoned = false;
  const arrive = (): void => {
    if (!abandoned) onArrived();
  };
  const from = origin?.getBoundingClientRect();
  const to = orb.getBoundingClientRect();
  if (
    from === undefined ||
    from.width === 0 ||
    to.width === 0 ||
    prefersReducedMotion() ||
    typeof orb.animate !== "function"
  ) {
    queueMicrotask(arrive);
    return () => {
      abandoned = true;
    };
  }
  const animation = orb.animate(flightKeyframes(to, from, guide.getBoundingClientRect()), {
    duration: FLIGHT_MS[direction],
    direction: direction === "out" ? "normal" : "reverse",
    easing: "ease-in-out",
    // The orb stays in its button until React takes it away.
    fill: direction === "home" ? "forwards" : "none",
  });
  animation.onfinish = arrive;
  return () => {
    abandoned = true;
    animation.cancel();
  };
}
