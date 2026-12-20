import { describe, expect, it } from "vitest";
import { translateLocalKnowledge, type I18nTranslate } from "./local-knowledge-i18n";
import { processedAtText } from "./processed-at";

const de: I18nTranslate = (key, values) => translateLocalKnowledge("de", key, values);
const en: I18nTranslate = (key, values) => translateLocalKnowledge("en", key, values);

// Local wall-clock times, so the expectations hold in every time zone the test runs in.
const NOW = new Date(2026, 11, 18, 18, 30).getTime();

describe("processedAtText", () => {
  it("names the time for a run that finished today", () => {
    const at = new Date(2026, 11, 18, 17, 12).getTime();
    expect(processedAtText(at, NOW, "de-DE", de)).toBe("eingelesen heute, 17:12");
  });

  it("says yesterday for a run that finished the day before", () => {
    const at = new Date(2026, 11, 17, 9, 5).getTime();
    expect(processedAtText(at, NOW, "de-DE", de)).toBe("eingelesen gestern, 09:05");
  });

  it("names the date for an older run", () => {
    const at = new Date(2026, 11, 12, 17, 12).getTime();
    expect(processedAtText(at, NOW, "de-DE", de)).toBe("eingelesen am 12.12., 17:12");
  });

  it("treats midnight as today and one minute before it as yesterday", () => {
    const midnight = new Date(2026, 11, 18, 0, 0).getTime();
    expect(processedAtText(midnight, NOW, "de-DE", de)).toBe("eingelesen heute, 00:00");
    expect(processedAtText(midnight - 60_000, NOW, "de-DE", de)).toBe("eingelesen gestern, 23:59");
  });

  it("speaks English with the English catalog", () => {
    const at = new Date(2026, 11, 18, 17, 12).getTime();
    expect(processedAtText(at, NOW, "en-GB", en)).toBe("processed today, 17:12");
  });
});
