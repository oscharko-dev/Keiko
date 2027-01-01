import { describe, expect, it } from "vitest";
import { deriveEditorStatusBar, EDITOR_STATUS_TEXT } from "@oscharko-dev/keiko-editor";
import { DE_STATUS_TEXT } from "./editor-status-bar-i18n.de";
import { editorStatusText } from "./editorStatusBarText";

const placeholders = (text: string): readonly string[] => (text.match(/\{\w+\}/gu) ?? []).sort();

describe("editor status bar words", () => {
  it("fills the same values in both languages", () => {
    for (const [id, english] of Object.entries(EDITOR_STATUS_TEXT)) {
      expect([id, placeholders(DE_STATUS_TEXT[id as keyof typeof DE_STATUS_TEXT])]).toEqual([
        id,
        placeholders(english),
      ]);
    }
  });

  it("shows the bar of an ordinary file in each language", () => {
    const bar = (locale: "en" | "de"): ReturnType<typeof deriveEditorStatusBar> =>
      deriveEditorStatusBar({
        languageId: "typescript",
        cursor: { line: 0, column: 0 },
        saveStatus: "idle",
        dirty: false,
        completionsEnabled: true,
        diagnostics: { errors: 1, warnings: 2, infos: 0 },
        languageService: { providerId: "typescript", available: true },
        text: editorStatusText(locale),
      });
    expect(bar("de").name).toBe("Editor-Status");
    expect(bar("de").fields.map((field) => field.label)).toEqual([
      "TypeScript",
      "Vervollständigung an",
      "1 Fehler, 2 Warnungen",
      "typescript bereit",
      "Zeile 1, Spalte 1",
      "Gespeichert",
    ]);
    expect(bar("en").name).toBe(EDITOR_STATUS_TEXT.bar);
    expect(bar("en").fields.map((field) => field.label)).toContain("1 error, 2 warnings");
  });
});
