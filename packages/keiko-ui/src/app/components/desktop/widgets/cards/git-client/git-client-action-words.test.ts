import { describe, expect, it } from "vitest";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";

// FU-1220-11.14: the result line of a Git action named it by its raw code, "branch-create: …".
describe("Git result line action names", () => {
  it("names every action in words", () => {
    const names = Object.entries(OPTIONAL_WIDGET_EN_MESSAGES).filter(([key]) =>
      key.startsWith("gitClientWindow.outcome.action."),
    );
    expect(names.length).toBeGreaterThanOrEqual(5);
    for (const [, name] of names) expect(name).not.toMatch(/[-_]/);
  });
});
