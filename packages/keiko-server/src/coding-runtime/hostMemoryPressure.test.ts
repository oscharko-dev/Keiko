import { describe, expect, it } from "vitest";
import { darwinMemoryPressured, readSysctl } from "./hostMemoryPressure.js";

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

  it("reads one fixed sysctl key by absolute path, without a shell, within a second", () => {
    const calls: unknown[] = [];
    const reading = readSysctl((command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: "2\n" };
    });
    expect(calls).toEqual([
      {
        command: "/usr/sbin/sysctl",
        args: ["-n", "kern.memorystatus_vm_pressure_level"],
        options: { encoding: "utf8", timeout: 1_000, windowsHide: true },
      },
    ]);
    expect(reading).toEqual({ status: 0, stdout: "2\n" });
  });

  it("turns a missing output of a killed read into an empty reading", () => {
    expect(readSysctl(() => ({ status: null, stdout: null }))).toEqual({
      status: null,
      stdout: "",
    });
  });
});
