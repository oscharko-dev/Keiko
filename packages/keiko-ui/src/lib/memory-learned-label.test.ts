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
const SOURCE_LABELS = {
  plain: ["Chat", "Chat"],
  "knowledge-pod": ["Knowledge Pod", "Knowledge Pod"],
  "connected-folder": ["Connected folder", "Verbundener Ordner"],
  hybrid: ["Combined sources", "Kombinierte Quellen"],
  tool: ["Chat with tools", "Chat mit Werkzeugen"],
  attachment: ["Chat with an attachment", "Chat mit Anhang"],
  voice: ["Voice", "Spracheingabe"],
  coding: ["Coding Workbench", "Coding Workbench"],
  "editor-context": ["Editor", "Editor"],
  "git-description": ["Git change description", "Git-Änderungsbeschreibung"],
  workflow: ["Workflow", "Workflow"],
} satisfies Record<NonNullable<MemoryProvenance["sourceSurface"]>, readonly [string, string]>;

describe("learnedLabel", () => {
  it("names every recorded work surface in English and German", async () => {
    await loadOptionalWidgetMessages("de");
    for (const sourceSurface of Object.keys(SOURCE_LABELS) as (keyof typeof SOURCE_LABELS)[]) {
      const source = { capturedAt: CAPTURED_AT, sourceSurface };
      const [english, german] = SOURCE_LABELS[sourceSurface];
      expect(learnedLabel(source, t, "en", "Planning").split(" · ")).toMatchObject([
        english,
        "Planning",
        expect.any(String),
      ]);
      expect(learnedLabel(source, tDe, "de", "Planning").split(" · ")).toMatchObject([
        german,
        "Planning",
        expect.any(String),
      ]);
    }
  });

  it("names a chat when the memory came from a conversation", () => {
    const label = learnedLabel(
      { capturedAt: CAPTURED_AT, sourceConversationId: "c-1" as ConversationId },
      t,
      "en",
    );
    expect(label).toMatch(/^Learned in a chat on /);
    expect(label).not.toContain("c-1");
  });

  it("keeps the recorded surface when its chat was deleted, and identifies missing legacy provenance", () => {
    const date = { capturedAt: CAPTURED_AT };
    expect(learnedLabel({ ...date, sourceSurface: "voice" }, t, "en")).toMatch(/^Voice · /u);
    expect(learnedLabel(date, t, "en")).toContain("Source not recorded");
    expect(learnedLabel(date, t, "en", "Planning")).toMatch(/^Source not recorded · Planning · /u);
    expect(learnedLabel({ ...date, sourceSurface: "hybrid" }, t, "en", "Planning")).toMatch(
      /^Combined sources · Planning · /u,
    );
  });

  it("names a workflow run when the memory came from one", () => {
    const label = learnedLabel(
      { capturedAt: CAPTURED_AT, sourceWorkflowRunId: "w-1" as WorkflowRunId },
      t,
      "en",
    );
    expect(label).toMatch(/^Learned in a workflow run on /);
    expect(label).not.toContain("w-1");
  });

  it("keeps the capture date when the historical origin is unknown", () => {
    expect(learnedLabel({ capturedAt: CAPTURED_AT }, t, "en")).toMatch(/^Learned on /);
  });

  it("does not show an invalid date", () => {
    expect(learnedLabel({ capturedAt: Number.NaN }, t, "en")).toBe("Learned some time ago");
  });

  // The browser of this test speaks English; the date follows the language chosen in Keiko (#4698).
  it("writes the date in the UI language, not in the browser's", async () => {
    await loadOptionalWidgetMessages("de");
    // Local noon is 3 March in every time zone.
    const localNoon = new Date(2026, 2, 3, 12).getTime();
    const browserMonth = new Date(localNoon).toLocaleDateString(undefined, { month: "long" });
    expect(browserMonth).toBe("March");
    const german = learnedLabel({ capturedAt: localNoon }, tDe, "de");
    expect(german).toMatch(/^Gelernt am 3\. März 2026 · /u);
    expect(german).not.toContain("Mar ");
    expect(learnedLabel({ capturedAt: localNoon }, t, "en")).toMatch(/^Learned on Mar 3, 2026 · /u);
  });

  it("is available in German with the informal tone", async () => {
    await loadOptionalWidgetMessages("de");
    const label = learnedLabel(
      { capturedAt: CAPTURED_AT, sourceConversationId: "c-1" as ConversationId },
      tDe,
      "de",
    );
    expect(label).toMatch(/^Im Chat gelernt am /);
    expect(label).not.toMatch(/\{date\}/);
  });
});
