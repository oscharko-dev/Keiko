import type { MemoryProvenance } from "@oscharko-dev/keiko-contracts";
import type { OptionalWidgetTranslate } from "./optional-widget-i18n";

// When and where Keiko learned a memory, in a person's words and with no ids or codes. The record
// carries the conversation or workflow run it came from, which is the nearest thing to a surface
// it states; anything else reads as a plain date (#4214, epic #4205 R14).
export function learnedLabel(
  provenance: Pick<MemoryProvenance, "capturedAt" | "sourceConversationId" | "sourceWorkflowRunId">,
  t: OptionalWidgetTranslate,
): string {
  const date = new Date(provenance.capturedAt);
  if (Number.isNaN(date.getTime())) return t("memoria.learned.unknownDate");
  const formatted = date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  if (provenance.sourceConversationId !== undefined) {
    return t("memoria.learned.chat", { date: formatted });
  }
  if (provenance.sourceWorkflowRunId !== undefined) {
    return t("memoria.learned.workflow", { date: formatted });
  }
  return t("memoria.learned.other", { date: formatted });
}
