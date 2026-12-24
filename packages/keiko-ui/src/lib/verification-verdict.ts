// The words a person reads for the outcome of a verification run, in their language. The English ones
// are those of `verificationVerdictText` in keiko-contracts, which the command line and the reports
// use: a run in which a check did not run never reads as a plain pass.
import type { OptionalWidgetMessageKey } from "./i18n-messages.optional.en";
import type { OptionalWidgetTranslate } from "./optional-widget-i18n";

const VERDICT_KEYS: ReadonlyMap<string, OptionalWidgetMessageKey> = new Map([
  ["passed", "verificationVerdict.passed"],
  ["failed", "verificationVerdict.failed"],
  ["timed-out", "verificationVerdict.timedOut"],
  ["resource-exceeded", "verificationVerdict.resourceExceeded"],
  ["cancelled", "verificationVerdict.cancelled"],
  ["denied", "verificationVerdict.denied"],
  ["skipped", "verificationVerdict.skipped"],
]);

/** `overallStatus` as text; `notRun` counts the checks that were skipped. */
export function verificationVerdictLabel(
  t: OptionalWidgetTranslate,
  overallStatus: string,
  notRun: number,
): string {
  if (overallStatus === "passed" && notRun === 1) return t("verificationVerdict.passedOneNotRun");
  if (overallStatus === "passed" && notRun > 1) {
    return t("verificationVerdict.passedSomeNotRun", { count: notRun });
  }
  const key = VERDICT_KEYS.get(overallStatus);
  // A status a newer server sends is shown as it is rather than hidden.
  return key === undefined ? overallStatus : t(key);
}
