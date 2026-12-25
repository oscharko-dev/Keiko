import { describe, expect, it } from "vitest";

import { createTypedTextLedger } from "./typed-text-ledger.js";

describe("createTypedTextLedger", () => {
  it("still knows the renders between two reports of the same text", () => {
    const typed = createTypedTextLedger();
    for (const text of ["ab", "abc", "ab", "abd"]) typed.report(text);
    // Text the model never reported is the host's own change, also while reports are open.
    expect(typed.isBehind("xyz")).toBe(false);

    // A host that renders one report at a time: none of these may be written back over "abd".
    for (const rendered of ["ab", "ab", "abc", "ab", "abd"]) {
      expect(typed.isBehind(rendered)).toBe(true);
    }
  });

  it("takes an earlier typed text as the host's change once a later one was shown", () => {
    const typed = createTypedTextLedger();
    for (const text of ["ab", "abc", "abcd"]) typed.report(text);

    expect(typed.isBehind("abc")).toBe(true);
    expect(typed.isBehind("ab")).toBe(false);
  });
});
