import { describe, expect, it } from "vitest";
import { darwinMemoryPressured } from "./hostMemoryPressure.js";

describe("macOS memory pressure", () => {
  it.each([
    ["normal", { status: 0, stdout: "1\n" }, false],
    ["warn", { status: 0, stdout: "2\n" }, true],
    ["critical", { status: 0, stdout: "4\n" }, true],
    ["a failed read", { status: 1, stdout: "" }, false],
    ["a killed read", { status: null, stdout: "" }, false],
    ["malformed output", { status: 0, stdout: "high" }, false],
    ["empty output", { status: 0, stdout: "" }, false],
  ] as const)("reads %s", (_label, result, expected) => {
    expect(darwinMemoryPressured(() => result)).toBe(expected);
  });
});
