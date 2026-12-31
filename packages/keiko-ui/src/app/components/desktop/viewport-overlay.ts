/** Shared viewport geometry for portaled composer controls, independent of canvas transforms. */
export interface OverlayAnchor {
  readonly left: number;
  readonly top: number;
  readonly bottom: number;
}

export interface OverlayPosition {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly maxHeight: number;
  readonly openUp: boolean;
}

/** The sides a panel stays between. */
export interface OverlayBounds {
  readonly left: number;
  readonly right: number;
}

/** The sides of the workspace window an element stands in, so that its panel does not hang out. */
export function windowBounds(element: Element): OverlayBounds | undefined {
  const frame = element.closest("[data-window-id]")?.getBoundingClientRect();
  return frame === undefined || frame.width === 0
    ? undefined
    : { left: frame.left, right: frame.right };
}

const VIEWPORT_EDGE = 16;
const WINDOW_EDGE = 8;

function sides(
  viewportWidth: number,
  bounds: OverlayBounds | undefined,
): { readonly start: number; readonly end: number } {
  const viewport = { start: VIEWPORT_EDGE, end: viewportWidth - VIEWPORT_EDGE };
  if (bounds === undefined) return viewport;
  return {
    start: Math.max(viewport.start, bounds.left + WINDOW_EDGE),
    end: Math.min(viewport.end, bounds.right - WINDOW_EDGE),
  };
}

export function viewportOverlayPosition(input: {
  readonly anchor: OverlayAnchor;
  readonly width: number;
  readonly height: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly gap: number;
  readonly preferUp: boolean;
  readonly minimumHeightAbove?: number;
  readonly bounds?: OverlayBounds | undefined;
}): OverlayPosition {
  const edge = VIEWPORT_EDGE;
  const { start, end } = sides(input.viewportWidth, input.bounds);
  const width = Math.max(0, Math.min(input.width, end - start));
  const above = Math.max(0, input.anchor.top - edge - input.gap);
  const below = Math.max(0, input.viewportHeight - input.anchor.bottom - edge - input.gap);
  const openUp = input.preferUp
    ? above >= Math.min(input.height, input.minimumHeightAbove ?? 96) || above >= below
    : below < input.height && above > below;
  const maxHeight = Math.max(
    0,
    Math.min(input.height, openUp ? above : below, input.viewportHeight - edge * 2),
  );
  return {
    left: Math.max(start, Math.min(input.anchor.left, end - width)),
    top: Math.max(
      edge,
      Math.min(
        openUp ? input.anchor.top - input.gap - maxHeight : input.anchor.bottom + input.gap,
        input.viewportHeight - edge - maxHeight,
      ),
    ),
    width,
    maxHeight,
    openUp,
  };
}
