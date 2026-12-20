// A rounded span in words, from the one catalog: "18 Min.", "1 Std. 15 Min.", "unter 1 Min.".
// Never seconds (design-system/knowledge-pods.html#long).

import type { I18nTranslate } from "./local-knowledge-i18n";
import type { RoundedSpan } from "./run-eta";

export function spanText(span: RoundedSpan, t: I18nTranslate): string {
  if (span.unit === "under-minute") return t("localKnowledge.duration.underMinute");
  if (span.unit === "minutes") return t("localKnowledge.duration.minutes", { count: span.minutes });
  if (span.minutes === 0) return t("localKnowledge.duration.hours", { hours: span.hours });
  return t("localKnowledge.duration.hoursMinutes", { hours: span.hours, minutes: span.minutes });
}
