// The one order of a run's check results, for what the Workbench shows and for what a commit counts
// (#4905). Overlapping checks can finish in another order than they were admitted in.

let latest = 0;

/** Now in milliseconds, later than every earlier answer: two stamps always have an order. */
export function checkOrderNowMs(): number {
  latest = Math.max(Date.now(), latest + 1);
  return latest;
}

/**
 * Whether a passing check can answer a red result. A run that started before the red result arrived
 * may have read other files, and the same millisecond proves no order.
 */
export function answersRed(startedAtMs: number, redArrivedAtMs: number): boolean {
  return startedAtMs > redArrivedAtMs;
}
