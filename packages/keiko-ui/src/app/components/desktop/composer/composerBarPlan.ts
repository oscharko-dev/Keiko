// Which controls stay in the composer's one row and which give way when the row gets narrow
// (design-system/components.html#composer-narrow). One rule for Chat and the Coding Workbench.

/** Every control that can give way, in the order in which it does: the first one goes first. */
export const COMPOSER_GIVE_WAY_ORDER = [
  "connectors",
  "speed",
  "context",
  "playback",
  "queue",
  "skill",
  "rights",
  "model",
  "dictation",
  "pause",
  "model-icon",
] as const;

export type ComposerControlId = (typeof COMPOSER_GIVE_WAY_ORDER)[number];

/** The room between two controls of the row, in CSS pixels (ComposerBar.module.css). */
export const COMPOSER_BAR_GAP = 6;
/** An icon button of the row (globals.css `.cmp-icon`). */
export const COMPOSER_ICON_WIDTH = 34;

export interface ComposerControlRoom {
  readonly id: ComposerControlId;
  /** What the control takes in the row; 0 while it stands in the plus menu anyway. */
  readonly full: number;
  /** What it takes after giving way: a shorter form, or 0 once it moved into the plus menu. */
  readonly reduced: number;
}

function occupied(widths: readonly number[]): number {
  const shown = widths.filter((width) => width > 0);
  return (
    shown.reduce((sum, width) => sum + width, 0) + COMPOSER_BAR_GAP * Math.max(0, shown.length - 1)
  );
}

/**
 * The controls that give way so that the row fits `available`. `fixed` are the widths of what never
 * gives way (plus, Send, Stop, the voice conversation). An unknown width gives way to nothing.
 */
export function planComposerBar(
  available: number | null,
  fixed: readonly number[],
  controls: readonly ComposerControlRoom[],
): ReadonlySet<ComposerControlId> {
  const reduced = new Set<ComposerControlId>();
  if (available === null || available <= 0) return reduced;
  const width = (): number =>
    occupied([
      ...fixed,
      ...controls.map((control) => (reduced.has(control.id) ? control.reduced : control.full)),
    ]);
  for (const id of COMPOSER_GIVE_WAY_ORDER) {
    if (width() <= available) break;
    if (controls.some((control) => control.id === id && control.full > control.reduced)) {
      reduced.add(id);
    }
  }
  return reduced;
}
