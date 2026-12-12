import type { MemoryProvenance } from "@oscharko-dev/keiko-contracts";
import type { OptionalWidgetTranslate } from "./optional-widget-i18n";

// A legacy record can name its chat without saying whether the turn was typed, spoken or grounded.
type Source = Pick<
  MemoryProvenance,
  "capturedAt" | "sourceConversationId" | "sourceWorkflowRunId" | "sourceSurface"
>;

function historicalLabel(provenance: Source, date: string, t: OptionalWidgetTranslate): string {
  if (date === "") return t("memoria.learned.unknownDate");
  if (provenance.sourceWorkflowRunId !== undefined) return t("memoria.learned.workflow", { date });
  const when =
    provenance.sourceConversationId === undefined
      ? "memoria.learned.other"
      : "memoria.learned.chat";
  return `${t(when, { date })} · ${t("memoria.surface.unrecorded")}`;
}

export function learnedLabel(
  provenance: Source,
  t: OptionalWidgetTranslate,
  chatTitle?: string,
): string {
  const date = new Date(provenance.capturedAt);
  const knownDate = !Number.isNaN(date.getTime());
  const formatted = knownDate
    ? date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
    : "";
  const origin = provenance.sourceSurface;
  if (origin === undefined && chatTitle === undefined) {
    return historicalLabel(provenance, formatted, t);
  }
  const surface =
    origin === undefined ? t("memoria.surface.unrecorded") : t(`memoria.surface.${origin}`);
  return [surface, chatTitle, formatted].filter(Boolean).join(" · ");
}
