import { describe, expect, it } from "vitest";
import { exemptionViolations } from "../../../../scripts/testing/release-lab/contracts/exemptions.mjs";

describe("Activity Log registry time boundary", () => {
  it("allows a single registered exemption exactly 180 days ahead", () => {
    expect(exemptionViolations("2026-06-30")).toEqual([]);
  });

  it("refuses a single registered exemption 181 days ahead", () => {
    expect(exemptionViolations("2026-07-01")).toEqual([
      expect.objectContaining({ code: "exemption-permanent" }),
    ]);
  });
});
