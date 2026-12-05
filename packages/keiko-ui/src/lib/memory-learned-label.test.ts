import { describe, expect, it } from "vitest";
import type { MemoryProvenance } from "@oscharko-dev/keiko-contracts";
import {
  loadOptionalWidgetMessages,
  translateOptionalWidget,
  type OptionalWidgetTranslate,
} from "./optional-widget-i18n";
import { learnedLabel } from "./memory-learned-label";

const t: OptionalWidgetTranslate = (key, values) => translateOptionalWidget("en", key, values);
const tDe: OptionalWidgetTranslate = (key, values) => translateOptionalWidget("de", key, values);
type ConversationId = NonNullable<MemoryProvenance["sourceConversationId"]>;
type WorkflowRunId = NonNullable<MemoryProvenance["sourceWorkflowRunId"]>;
const CAPTURED_AT = Date.UTC(2026, 2, 3, 12);

describe("learnedLabel", () => {
  it("names a chat when the memory came from a conversation", () => {
    const label = learnedLabel(
      { capturedAt: CAPTURED_AT, sourceConversationId: "c-1" as ConversationId },
      t,
    );
    expect(label).toMatch(/^Learned in a chat on /);
    expect(label).not.toContain("c-1");
  });

  it("keeps the recorded surface when its chat was deleted, and identifies missing legacy provenance", () => {
    const date = { capturedAt: CAPTURED_AT };
    expect(learnedLabel({ ...date, sourceSurface: "voice" }, t)).toMatch(/^Voice · /u);
    expect(learnedLabel(date, t)).toContain("Source not recorded");
    expect(learnedLabel(date, t, "Planning")).toMatch(/^Source not recorded · Planning · /u);
    expect(learnedLabel({ ...date, sourceSurface: "hybrid" }, t, "Planning")).toMatch(
      /^Combined sources · Planning · /u,
    );
  });

  it("names a workflow run when the memory came from one", () => {
    const label = learnedLabel(
      { capturedAt: CAPTURED_AT, sourceWorkflowRunId: "w-1" as WorkflowRunId },
      t,
    );
    expect(label).toMatch(/^Learned in a workflow run on /);
    expect(label).not.toContain("w-1");
  });

  it("keeps the capture date when the historical origin is unknown", () => {
    expect(learnedLabel({ capturedAt: CAPTURED_AT }, t)).toMatch(/^Learned on /);
  });

  it("does not show an invalid date", () => {
    expect(learnedLabel({ capturedAt: Number.NaN }, t)).toBe("Learned some time ago");
  });

  it("is available in German with the informal tone", async () => {
    await loadOptionalWidgetMessages("de");
    const label = learnedLabel(
      { capturedAt: CAPTURED_AT, sourceConversationId: "c-1" as ConversationId },
      tDe,
    );
    expect(label).toMatch(/^Im Chat gelernt am /);
    expect(label).not.toMatch(/\{date\}/);
  });
});
