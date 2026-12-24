import { answersRed, checkOrderNowMs } from "../gitDelivery/checkOrder.js";

const MAX_RED_TARGETS = 256;

/** Which check results of one run count; the commit proof holds its red results by the same order. */
export class CheckResultOrder {
  private readonly reds = new Map<string, number>();

  /**
   * False for a pass that was admitted before a red result of the same target and edit revision
   * arrived: it must replace nothing. Every red result counts.
   */
  counts(
    result: { readonly target: string; readonly editRevision: number | undefined },
    outcome: { readonly passed: boolean; readonly red: boolean; readonly startedAtMs: number },
  ): boolean {
    const key = `${result.target}:${String(result.editRevision)}`;
    if (outcome.red) {
      this.reds.delete(key);
      this.reds.set(key, checkOrderNowMs());
      if (this.reds.size > MAX_RED_TARGETS) this.reds.delete(this.reds.keys().next().value ?? "");
      return true;
    }
    const redArrivedAtMs = this.reds.get(key);
    if (!outcome.passed || redArrivedAtMs === undefined) return true;
    return answersRed(outcome.startedAtMs, redArrivedAtMs);
  }
}
