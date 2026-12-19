import { describe, expect, it } from "vitest";
import { admitsJiraPick, admitsNewPick } from "./podPickAdmission";

const pods = [
  { id: "ready", ready: true },
  { id: "unready", ready: false },
];

describe("admitsNewPick", () => {
  it("admits a ready Pod from a list read without failure", () => {
    expect(admitsNewPick({ failed: false, pods }, "ready")).toBe(true);
  });

  it("refuses an unready, unlisted, or failed-read Pod", () => {
    expect(admitsNewPick({ failed: false, pods }, "unready")).toBe(false);
    expect(admitsNewPick({ failed: false, pods }, "gone")).toBe(false);
    expect(admitsNewPick({ failed: true, pods }, "ready")).toBe(false);
  });

  it("always admits clearing", () => {
    expect(admitsNewPick({ failed: true, pods: [] }, null)).toBe(true);
  });
});

describe("admitsJiraPick", () => {
  it.each([
    { loading: true, failed: false },
    { loading: false, failed: true },
  ])("blocks new picks from unconfirmed Jira rows and allows clearing", (state) => {
    expect(admitsJiraPick({ ...state, pods }, "ready")).toBe(false);
    expect(admitsJiraPick({ ...state, pods }, null)).toBe(true);
  });

  it("allows only ready rows from a confirmed read", () => {
    const confirmed = { loading: false, failed: false, pods };
    expect(admitsJiraPick(confirmed, "ready")).toBe(true);
    expect(admitsJiraPick(confirmed, "unready")).toBe(false);
  });
});
