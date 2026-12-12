import { describe, expect, it } from "vitest";
import { sbplString } from "./seatbelt-string.js";

describe("sbplString", () => {
  it("quotes a path, escaping only what SBPL reads back", () => {
    expect(sbplString("/Users/a b/Ünïcode 😀")).toBe('"/Users/a b/Ünïcode 😀"');
    expect(sbplString('/tmp/q"uote\\slash')).toBe('"/tmp/q\\"uote\\\\slash"');
  });

  it.each(["\0", "\n", "\r", "\t", "\u001b", "\u001f", "\u007f", "\ud800", "x\udfffy"])(
    "refuses a value SBPL would read as another path: %j",
    (bad) => {
      expect(() => sbplString(`/work/${bad}/root`)).toThrow("seatbelt-path-invalid");
    },
  );
});
