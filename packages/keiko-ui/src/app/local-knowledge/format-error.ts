// Shared error formatting for Local Knowledge surfaces (uiux-fix F033, C064).
// Previously five components each duplicated a local formatError that rendered
// `${err.code}: ${err.message}` into role="alert" regions, so users saw raw
// machine strings like "LK_VALIDATION: …" or "INTERNAL: HTTP 500". The message
// now comes first; the technical code is appended in parentheses so support and
// audit can still identify the failure (same pattern as memoriaviva/format-error).

import { ApiError } from "@/lib/api";
import { BROWSER_SESSION_LOST_CODE } from "@/lib/browser-session-wait";
import { readStoredLocale } from "@/lib/i18n";
import { isNetworkFailureMessage } from "@/lib/network-failure";
import { translateLocalKnowledge, type I18nTranslate } from "./local-knowledge-i18n";

// A caller without the interface's own translate still answers in the chosen language.
const fallbackTranslate: I18nTranslate = (key, values) =>
  translateLocalKnowledge(readStoredLocale(), key, values);

export function formatError(error: unknown, t: I18nTranslate = fallbackTranslate): string {
  if (error instanceof ApiError && error.code === BROWSER_SESSION_LOST_CODE) return error.message;
  if (error instanceof ApiError) {
    if (error.message.trim().length > 0) return `${error.message} (${error.code})`;
    return t("localKnowledge.error.api", { code: error.code });
  }
  if (error instanceof Error && isNetworkFailureMessage(error.message)) {
    return t("localKnowledge.error.unreachable");
  }
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return t("localKnowledge.error.unexpected");
}

// A refresh or resume request answers only when its run ends. When the person pressed Pause, the
// server ends that request with `indexing-cancelled`: the run did what the person asked, so no
// surface shows it as an error. The row and the pod page then show Paused with Continue.
export function isRunPausedByPerson(error: unknown): boolean {
  return error instanceof ApiError && error.code === "indexing-cancelled";
}
