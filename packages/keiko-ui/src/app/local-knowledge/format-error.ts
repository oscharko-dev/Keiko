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
import { failureCause } from "./failure-cause";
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

// A refresh or resume request answers only when its run ends. Two ends are no failure, so no surface
// shows them as an error: the person pressed Pause (`indexing-cancelled`), or the search model changed
// under the run, which the server names with the run's own code. The row and the pod page then show
// Paused with Continue, or the one amber notice with Process now.
export function runEndedWithoutFailure(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.code === "indexing-cancelled" || failureCause(error.code) === "search-model-changed";
}

/** Why an action of the person did not happen, as `PodErrorNotice` shows it. */
export interface ActionFailure {
  readonly message: string;
  /** Nothing failed: a change of the search model is open and has to end first. */
  readonly waits: boolean;
  readonly syncRequired?: true;
}

/** `message` replaces the general wording of a failure where the surface has its own. */
export function actionFailure(
  error: unknown,
  t: I18nTranslate = fallbackTranslate,
  message?: string,
): ActionFailure {
  if (error instanceof ApiError && error.code === "search-model-change-open") {
    // A change that stopped or failed stays open until the person acts, so the text names that step.
    return { message: t("localKnowledge.error.searchModelChangeOpen"), waits: true };
  }
  if (error instanceof ApiError && error.code === "connector-sync-required")
    return { message: error.message, waits: false, syncRequired: true };
  return { message: message ?? formatError(error, t), waits: false };
}
