// Holds the counter itself: it sees the rereading of a backtracking pattern, and only that.
import { describe, expect, it } from "vitest";

import { regexScanGrowth, regexScanWork } from "@/test-utils/regex-scan-work";

const whitespaceRun = (size: number): string => `${"\n".repeat(size)}no marker here`;
const slashRun = (size: number): string => `${"/".repeat(size)}x`;

describe("regexScanGrowth", () => {
  // The shapes S8786 named in the Chat window, each behind another entry point of RegExp.
  it.each<[string, (size: number) => void]>([
    ["replace with a leading run", (n): void => void whitespaceRun(n).replace(/\s*\[\d+\]/gu, "")],
    [
      "matchAll with a leading run",
      (n): void => void [...whitespaceRun(n).matchAll(/\s*\[\d+\]/gu)],
    ],
    ["replace anchored at the end only", (n): void => void slashRun(n).replace(/\/+$/u, "")],
    ["test anchored at the end only", (n): void => void /\/+$/u.test(slashRun(n))],
    ["a repeated group", (n): void => void /(?:\s)+\[/u.exec(whitespaceRun(n))],
  ])("sees the rereading of %s", (_name, run) => {
    expect(regexScanGrowth(run)).toBeGreaterThan(3.5);
  });

  it.each<[string, (size: number) => void]>([
    [
      "a pattern without a leading run",
      (n): void => void whitespaceRun(n).replace(/\[\d+\]/gu, ""),
    ],
    ["a run that is matched at once", (n): void => void whitespaceRun(n).replace(/\s+/gu, " ")],
    ["a pattern anchored at the start", (n): void => void slashRun(n).replace(/^\/+$/u, "")],
    [
      "one test per character",
      (n): void => void [...slashRun(n)].filter((char) => /\//u.test(char)),
    ],
  ])("reports linear work for %s", (_name, run) => {
    expect(regexScanGrowth(run)).toBeLessThan(2.5);
  });

  it("keeps the results of the call and restores RegExp, also after a failure", () => {
    const native = RegExp.prototype.exec;
    let replaced = "";
    regexScanWork(() => {
      replaced = "a1b22".replace(/(\d)+/gu, "<$1>");
    });
    expect(replaced).toBe("a<1>b<2>");
    expect(() =>
      regexScanWork(() => {
        throw new Error("synthetic");
      }),
    ).toThrow("synthetic");
    expect(RegExp.prototype.exec).toBe(native);
  });

  it("reads nothing where no regular expression runs", () => {
    expect(regexScanGrowth((n) => slashRun(n).split("/"))).toBe(0);
  });
});
