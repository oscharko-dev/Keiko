import type { SpawnSyncReturns } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
} from "@oscharko-dev/keiko-security";
import {
  probeSmartAppControlState,
  readSmartAppControlState,
  SMART_APP_CONTROL_BLOCK_MESSAGE,
  smartAppControlStateFromRegQuery,
} from "./windows-smart-app-control.js";

const spawnQuery = vi.hoisted(() => vi.fn<typeof import("node:child_process").spawnSync>());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: spawnQuery,
}));
beforeEach(() => {
  spawnQuery.mockReset();
});

function completedQuery(stdout: string): SpawnSyncReturns<string> {
  return { pid: 1, output: [null, stdout, null], stdout, stderr: "", status: 0, signal: null };
}

it.each([
  { kind: "nonzero exit", result: { ...completedQuery(regOutput("0x1")), status: 1 } },
  {
    kind: "signal exit",
    result: { ...completedQuery(regOutput("0x1")), status: null, signal: "SIGTERM" as const },
  },
])("discards policy-shaped output after a $kind", ({ result }) => {
  spawnQuery.mockReturnValueOnce(result);
  expect(readSmartAppControlState("win32", {}, undefined, () => "trusted-reg.exe")).toBe("unknown");
});

function regOutput(value: string): string {
  return [
    "",
    "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy",
    `    VerifiedAndReputablePolicyState    REG_DWORD    ${value}`,
    "",
  ].join("\r\n");
}

it("points a packaged user to the public SAC runbook and distinguishes state from cause", () => {
  expect(SMART_APP_CONTROL_BLOCK_MESSAGE).toContain(
    "https://github.com/oscharko-dev/Keiko/blob/dev/docs/troubleshooting/portable-launch-setup.md#smart-app-control",
  );
  expect(SMART_APP_CONTROL_BLOCK_MESSAGE).toContain("does not establish");
});

it("reads the default query's successful output through a bounded hidden system process", () => {
  spawnQuery.mockReturnValueOnce(completedQuery(regOutput("0x1")));
  expect(readSmartAppControlState("win32", {}, undefined, () => "trusted-reg.exe")).toBe("on");
  expect(spawnQuery).toHaveBeenCalledWith(
    "trusted-reg.exe",
    [
      "query",
      String.raw`HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy`,
      "/v",
      "VerifiedAndReputablePolicyState",
    ],
    { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
});

it("keeps a timed-out query inconclusive even if its termination handler exited zero", () => {
  // Node may report both ETIMEDOUT and status 0 after the child handles the timeout signal.
  const error = Object.assign(new Error("query timed out"), { code: "ETIMEDOUT" });
  spawnQuery.mockReturnValueOnce({ ...completedQuery(regOutput("0x1")), error });
  expect(readSmartAppControlState("win32", {}, undefined, () => "trusted-reg.exe")).toBe("unknown");
});

describe("smartAppControlStateFromRegQuery", () => {
  it("maps the three documented policy values", () => {
    expect(smartAppControlStateFromRegQuery(regOutput("0x0"))).toBe("off");
    expect(smartAppControlStateFromRegQuery(regOutput("0x1"))).toBe("on");
    expect(smartAppControlStateFromRegQuery(regOutput("0x2"))).toBe("evaluation");
  });

  it("reads an undocumented value, empty output and a foreign line as unknown", () => {
    expect(smartAppControlStateFromRegQuery(regOutput("0x3"))).toBe("unknown");
    expect(smartAppControlStateFromRegQuery("")).toBe("unknown");
    expect(smartAppControlStateFromRegQuery("    OtherValue    REG_DWORD    0x1\r\n")).toBe(
      "unknown",
    );
    expect(
      smartAppControlStateFromRegQuery("    VerifiedAndReputablePolicyState    REG_SZ    0x1\r\n"),
    ).toBe("unknown");
  });

  it("does not accept the value name inside a longer name", () => {
    expect(
      smartAppControlStateFromRegQuery(
        "    XVerifiedAndReputablePolicyState    REG_DWORD    0x1\r\n",
      ),
    ).toBe("unknown");
  });
});

describe("readSmartAppControlState", () => {
  const env = { SystemRoot: String.raw`C:\Windows` };
  const trustedReg = (): string => String.raw`C:\Windows\System32\reg.exe`;
  const hostileRoot = String.raw`\\attacker\share`;

  it("never resolves or queries outside Windows", () => {
    let calls = 0;
    const state = readSmartAppControlState(
      "linux",
      env,
      () => {
        calls += 1;
        return regOutput("0x1");
      },
      () => {
        calls += 1;
        return "reg.exe";
      },
    );
    expect(state).toBe("not-windows");
    expect(calls).toBe(0);
  });

  it("queries the trusted reg.exe for the policy value", () => {
    const seen: { executable: string; args: readonly string[] }[] = [];
    const resolvedFor: unknown[] = [];
    const state = readSmartAppControlState(
      "win32",
      env,
      (executable, args) => {
        seen.push({ executable, args });
        return regOutput("0x1");
      },
      (readEnv) => {
        resolvedFor.push(readEnv);
        return trustedReg();
      },
    );
    expect(state).toBe("on");
    expect(resolvedFor).toEqual([env]);
    expect(seen).toEqual([
      {
        executable: String.raw`C:\Windows\System32\reg.exe`,
        args: [
          "query",
          String.raw`HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy`,
          "/v",
          "VerifiedAndReputablePolicyState",
        ],
      },
    ]);
  });

  it("runs no query when the trusted resolver refuses the system root", () => {
    let calls = 0;
    const refused = new WindowsSystemDirectoryError("refused");
    expect(() =>
      readSmartAppControlState(
        "win32",
        { SystemRoot: hostileRoot },
        () => {
          calls += 1;
          return regOutput("0x1");
        },
        () => {
          throw refused;
        },
      ),
    ).toThrow(refused);
    expect(calls).toBe(0);
  });

  it("refuses a hostile system root through the default trusted resolver", () => {
    expect(() =>
      readSmartAppControlState("win32", { SystemRoot: hostileRoot }, () => regOutput("0x1")),
    ).toThrow(WindowsSystemDirectoryError);
  });

  it("is unknown when the query fails", () => {
    expect(readSmartAppControlState("win32", env, () => undefined, trustedReg)).toBe("unknown");
  });
});

describe("probeSmartAppControlState", () => {
  const env = { SystemRoot: String.raw`C:\Windows` };

  function probeWith(error: Error): string {
    return probeSmartAppControlState(
      "win32",
      env,
      () => regOutput("0x1"),
      () => {
        throw error;
      },
    );
  }

  // The refusal keeps its single line on the surface that uses the system root (#4569 next to the
  // hostile shortcut host root pin in portable.test.ts); the probe only reads as unknown.
  it("reads a refused system root and a missing reg.exe as unknown", () => {
    expect(probeWith(new WindowsSystemDirectoryError("refused"))).toBe("unknown");
    expect(probeWith(new WindowsSystemBinaryMissingError())).toBe("unknown");
  });

  it("reads a hostile system root as unknown through the default trusted resolver", () => {
    let calls = 0;
    const state = probeSmartAppControlState(
      "win32",
      { SystemRoot: String.raw`\\attacker\share` },
      () => {
        calls += 1;
        return regOutput("0x1");
      },
    );
    expect(state).toBe("unknown");
    expect(calls).toBe(0);
  });

  it("propagates an error that is not the resolver's own", () => {
    const foreign = new Error("foreign");
    expect(() => probeWith(foreign)).toThrow(foreign);
  });

  it("returns the read state when the read succeeds", () => {
    const state = probeSmartAppControlState(
      "win32",
      env,
      () => regOutput("0x2"),
      () => String.raw`C:\Windows\System32\reg.exe`,
    );
    expect(state).toBe("evaluation");
  });
});
