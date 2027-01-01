import { beforeEach, describe, expect, it, vi } from "vitest";

import { nullSecurityLogSink } from "./log-port.js";
import { protectWindowsOwnerPrivateFileAsync } from "./windows-owner-private.js";

const program = vi.hoisted(() => ({ calls: [] as (readonly string[])[], failOn: "" }));

vi.mock("./windows-powershell-program.js", async (importOriginal): Promise<object> => ({
  ...(await importOriginal<typeof import("./windows-powershell-program.js")>()),
  runWindowsProgramCommandAsync: async (
    command: string,
    args: readonly string[],
  ): Promise<{ status: number; stdout: string; stderr: string }> => {
    program.calls.push([command.slice(command.lastIndexOf("\\") + 1), ...args]);
    const status = args[1] === program.failOn ? 5 : 0;
    const stdout = command.endsWith("whoami.exe") ? `"host\\dev","S-1-5-21-1-2-3-1001"\r\n` : "";
    return await Promise.resolve({ status, stdout, stderr: "" });
  },
}));

const FILE = String.raw`C:\Users\dev\state.json`;

function protect(): Promise<void> {
  return protectWindowsOwnerPrivateFileAsync(
    FILE,
    {
      securityLogSink: nullSecurityLogSink(),
      resolveSystemBinary: (name) => `C:\\Windows\\System32\\${name}`,
    },
    new AbortController().signal,
  );
}

describe("protectWindowsOwnerPrivateFileAsync", () => {
  beforeEach(() => {
    program.calls.length = 0;
    program.failOn = "";
  });

  it("makes the current user the owner after the grant", async () => {
    await protect();
    expect(program.calls.slice(1).map((call) => call[2])).toEqual([
      "/reset",
      "/inheritance:r",
      "/setowner",
    ]);
    expect(program.calls.at(-1)).toEqual(["icacls.exe", FILE, "/setowner", "*S-1-5-21-1-2-3-1001"]);
  });

  it("fails closed when the owner cannot be set", async () => {
    program.failOn = "/setowner";
    await expect(protect()).rejects.toThrow("windows-owner-private-protect-failed");
  });
});
