// What a person reads when something in the MemoriaViva window fails (#4214): one plain, localized
// sentence from the message catalogs, never a code or a server message. The technical detail goes to
// the client diagnostic, where support can find it by correlation id.

import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import type { OptionalWidgetTranslate } from "@/lib/optional-widget-i18n";

export type MemoryFailureAction = "load" | "delete" | "pin" | "edit";

export function isChangedElsewhere(error: unknown): boolean {
  return error instanceof ApiError && error.code === "CONFLICT";
}

function sentence(error: unknown, action: MemoryFailureAction, t: OptionalWidgetTranslate): string {
  if (error instanceof ApiError && error.code === "MEMORY_LINEAGE_LIMIT") {
    return t("memoria.error.lineageLimit");
  }
  if (error instanceof ApiError && error.code === "MEMORY_UNAVAILABLE") {
    return t("memoria.error.unavailable");
  }
  if (isChangedElsewhere(error)) return t("memoria.error.changed");
  return action === "delete" ? t("memoria.error.delete") : t("memoria.error.generic");
}

// Reports the failure body-free and returns the sentence to show.
export function explainMemoryFailure(
  error: unknown,
  action: MemoryFailureAction,
  t: OptionalWidgetTranslate,
): string {
  reportClientDiagnostic(`MemoriaViva ${action} failed.`, {
    correlationId: correlationIdOf(error),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
  return sentence(error, action, t);
}
