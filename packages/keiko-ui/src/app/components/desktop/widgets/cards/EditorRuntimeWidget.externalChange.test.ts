import { beforeEach, describe, expect, it } from "vitest";
import { loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages, translateOptionalWidget } from "@/lib/optional-widget-i18n";
import { externalChangeMessage } from "./EditorRuntimeWidget";
import type { EditorExternalChangeState } from "./editorExternalChangeState";

function message(state: Partial<EditorExternalChangeState>, file?: string): string {
  return externalChangeMessage(
    {
      status: "idle",
      relativePath: null,
      oldRelativePath: null,
      sequence: 1,
      reason: "ENOSPC: watcher limit",
      compareOpen: false,
      ...state,
    },
    file,
    (key, values) => translateOptionalWidget("de", key, values),
  );
}

describe("the notice about a file that changed outside the editor, in German", () => {
  beforeEach(async () => {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
  });

  it.each([
    [{ status: "cleanChanged" }, "Die Datei wurde auf dem Datenträger geändert: a.ts."],
    [
      { status: "dirtyChanged" },
      "Die Datei wurde auf dem Datenträger geändert, während du ungespeicherte Änderungen hast: a.ts.",
    ],
    [{ status: "deleted" }, "Die Datei wurde auf dem Datenträger gelöscht: a.ts."],
    [{ status: "renamed" }, "Die Datei wurde vielleicht verschoben: a.ts."],
    [
      { status: "renamed", oldRelativePath: "old.ts" },
      "Die Datei wurde vielleicht verschoben. Vorher lag sie hier: old.ts.",
    ],
    [
      { status: "rescanRequired" },
      "Keiko hat vielleicht Änderungen an Dateien verpasst. Aktualisiere, um den aktuellen Stand zu sehen.",
    ],
    [
      { status: "degraded" },
      "Keiko kann die Dateien gerade nicht zuverlässig überwachen. Aktualisiere, um den aktuellen Stand zu sehen.",
    ],
    [{ status: "idle" }, ""],
  ] as const)("says it in words and without the internal reason: %o", (state, text) => {
    expect(message(state, "a.ts")).toBe(text);
  });

  it("speaks of this file where no file is named", () => {
    expect(message({ status: "deleted" })).toContain("diese Datei");
    expect(message({ status: "deleted" }, "")).toContain("diese Datei");
  });
});
