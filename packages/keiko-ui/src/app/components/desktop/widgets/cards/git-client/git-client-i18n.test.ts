import { describe, expect, it } from "vitest";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";

// The German Git window addresses a person with du; the formal Sie and Ihr never appear in it.
const FORMAL = /\b\p{L}+en Sie\b|\bIhr(?:e|en|em|er|es)?\b|\bIhnen\b|(?:^|\. )Sie (?!sind|ist)/u;

describe("the German Git window texts", () => {
  it("never use the formal Sie", () => {
    const keys = Object.keys(OPTIONAL_WIDGET_DE_MESSAGES).filter(
      (key) => key.startsWith("gitClientWindow.ui.") || key.startsWith("commitComposer.preview."),
    );
    expect(keys.length).toBeGreaterThan(10);
    const offenders = keys.filter((key) =>
      FORMAL.test(OPTIONAL_WIDGET_DE_MESSAGES[key as keyof typeof OPTIONAL_WIDGET_DE_MESSAGES]),
    );
    expect(offenders).toEqual([]);
  });

  it.each([
    "commitComposer.preview.noBranchDetail",
    "gitClientWindow.ui.detachedHeadAt",
    "gitClientWindow.ui.detachedHead",
  ] as const)("addresses a person with du in %s", (key) => {
    expect(OPTIONAL_WIDGET_DE_MESSAGES[key]).not.toMatch(FORMAL);
    expect(OPTIONAL_WIDGET_DE_MESSAGES[key]).not.toMatch(/\bSie\b/u);
  });
});
