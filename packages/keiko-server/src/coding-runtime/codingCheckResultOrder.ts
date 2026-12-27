import { answersRed } from "../gitDelivery/checkOrder.js";

const MAX_RED_TARGETS = 256;

interface CheckTarget {
  readonly target: string;
  readonly editRevision: number | undefined;
}

/** Which check results of one run count; the commit proof holds its red results by the same order. */
export class CheckResultOrder {
  private readonly reds = new Map<string, number>();

  /** A red result arrived, at the instant the commit proof holds it from; reports may overtake each other. */
  red(result: CheckTarget, arrivedAtMs: number): void {
    const key = keyOf(result);
    const newest = Math.max(this.reds.get(key) ?? arrivedAtMs, arrivedAtMs);
    this.reds.delete(key);
    this.reds.set(key, newest);
    if (this.reds.size > MAX_RED_TARGETS) this.reds.delete(this.reds.keys().next().value ?? "");
  }

  /**
   * False for a result that is not red and was admitted before a red result of the same target and
   * edit revision arrived: whatever it says, it replaces nothing.
   */
  counts(result: CheckTarget, startedAtMs: number): boolean {
    const redArrivedAtMs = this.reds.get(keyOf(result));
    return redArrivedAtMs === undefined || answersRed(startedAtMs, redArrivedAtMs);
  }
}

function keyOf({ target, editRevision }: CheckTarget): string {
  return `${target}:${String(editRevision)}`;
}
