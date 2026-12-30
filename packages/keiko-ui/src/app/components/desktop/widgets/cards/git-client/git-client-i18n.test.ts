import { describe, expect, it } from "vitest";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { REPOSITORY_DE_MESSAGES } from "./git-repository-i18n";

// The German Git window addresses a person with du; the formal Sie and Ihr never appear in it.
const FORMAL =
  /\b\p{L}+n Sie\b|\bIhr(?:e|en|em|er|es)?\b|\bIhnen\b|(?:^|\. )Sie (?!sind|ist)|, wenn Sie\b|\bbevor Sie\b|\b(?:Sie können|können Sie)\b/u;

describe("the German Git window texts", () => {
  it("never use the formal Sie", () => {
    // Every text of the window: its banners, sync control, branch list, composer, draft and errors.
    const keys = Object.keys(OPTIONAL_WIDGET_DE_MESSAGES).filter(
      (key) => key.startsWith("gitClientWindow.") || key.startsWith("commitComposer."),
    );
    expect(keys.length).toBeGreaterThan(100);
    const offenders = keys.filter((key) =>
      FORMAL.test(OPTIONAL_WIDGET_DE_MESSAGES[key as keyof typeof OPTIONAL_WIDGET_DE_MESSAGES]),
    );
    expect(offenders).toEqual([]);
    for (const text of Object.values(REPOSITORY_DE_MESSAGES)) expect(text).not.toMatch(FORMAL);
  });

  it.each([
    "commitComposer.preview.noBranchDetail",
    "gitClientWindow.ui.detachedHeadAt",
    "gitClientWindow.ui.detachedHead",
  ] as const)("addresses a person with du in %s", (key) => {
    expect(OPTIONAL_WIDGET_DE_MESSAGES[key]).not.toMatch(FORMAL);
    expect(OPTIONAL_WIDGET_DE_MESSAGES[key]).not.toMatch(/\bSie\b/u);
  });

  // The window promises what it refuses during an unfinished operation; the German sentence once
  // said "Keiko committet, wechselt keine Branches …", which promises the opposite of the refusal.
  it.each(["merge", "rebase", "cherry-pick", "revert"] as const)(
    "says Keiko does not commit, switch or create branches while a %s is unfinished",
    (kind) => {
      const text = OPTIONAL_WIDGET_DE_MESSAGES[`gitClientWindow.ui.operation.${kind}`];
      expect(text).toMatch(/committet Keiko nicht, wechselt keine Branches und legt keine an\./u);
      expect(text).toMatch(/Schließe ihn in einem Terminal ab oder brich ihn dort ab\./u);
    },
  );
});
