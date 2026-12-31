import { describe, expect, it } from "vitest";
import { deriveEditorStatusBar, EDITOR_STATUS_TEXT } from "@oscharko-dev/keiko-editor";
import { editorStatusText } from "./editor-status-bar-i18n";

const placeholders = (text: string): readonly string[] => (text.match(/\{\w+\}/gu) ?? []).sort();

describe("editor status bar words", () => {
  it("fills the same values in both languages", () => {
    const german = editorStatusText("de");
    for (const [id, english] of Object.entries(EDITOR_STATUS_TEXT)) {
      expect([id, placeholders(german[id as keyof typeof german])]).toEqual([
        id,
        placeholders(english),
      ]);
    }
  });

  it("shows the bar of an ordinary file in German", () => {
    const view = deriveEditorStatusBar({
      languageId: "typescript",
      cursor: { line: 0, column: 0 },
      saveStatus: "idle",
      dirty: false,
      completionsEnabled: true,
      diagnostics: { errors: 1, warnings: 2, infos: 0 },
      languageService: { providerId: "typescript", available: true },
      text: editorStatusText("de"),
    });
    expect(view.name).toBe("Editor-Status");
    expect(view.fields.map((field) => field.label)).toEqual([
      "TypeScript",
      "Vervollständigung an",
      "1 Fehler, 2 Warnungen",
      "typescript bereit",
      "Zeile 1, Spalte 1",
      "Gespeichert",
    ]);
  });
});
