import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { createOpenCodeGatewayReadinessRegistry } from "../coding-sidecar-gateway.js";
import { scriptedFunctionalPortable } from "./opencodeFunctionalHarness/_support.js";
import { createProductionOpenCodeBackend } from "./productionOpenCodeBackend.js";
import * as host from "./hostMemoryPressure.js";
import { darwinMemoryPressure, readSysctl } from "./hostMemoryPressure.js";

describe("macOS memory pressure", () => {
  it.each([
    ["normal", { status: 0, stdout: "1\n" }, "normal"],
    ["warn", { status: 0, stdout: "2\n" }, "pressured"],
    ["critical", { status: 0, stdout: "4\n" }, "critical"],
    ["an unknown level", { status: 0, stdout: "0\n" }, undefined],
    ["a failed read", { status: 1, stdout: "1\n" }, undefined],
    ["a killed read", { status: null, stdout: "" }, undefined],
    ["malformed output", { status: 0, stdout: "1 high" }, undefined],
    ["empty output", { status: 0, stdout: "" }, undefined],
  ] as const)("reads %s", (_label, result, expected) => {
    expect(darwinMemoryPressure(() => result)).toBe(expected);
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

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: execute,
}));
vi.mock("@oscharko-dev/keiko-security", async (original) => ({
  ...(await original<typeof import("@oscharko-dev/keiko-security")>()),
  resolveWindowsSystemDirectory: (): string => String.raw`C:\Windows`,
  resolveWindowsSystemBinary: (name: string): string =>
    String.raw`C:\Windows\System32` + "\\" + name,
}));

describe("Windows host pressure", () => {
  it.each([
    [
      "a recent diagnosis",
      null,
      "<Event><System><EventID>2004</EventID></System></Event>",
      "pressured",
    ],
    ["no diagnosis", null, "", undefined],
    ["a failed command", new Error("timeout"), "<EventID>2004</EventID>", "unknown"],
    ["invalid output", null, "unavailable", "unknown"],
  ] as const)("reads %s through the fixed system query", async (_, error, output, expected) => {
    execute.mockImplementationOnce(
      (_command, _args, _options, finish: (err: Error | null, data: string) => void) => {
        finish(error, output);
      },
    );
    expect(await host.windowsMemoryPressure(60_000)).toBe(expected);
    expect(execute).toHaveBeenLastCalledWith(
      String.raw`C:\Windows\System32\wevtutil.exe`,
      [
        "qe",
        "System",
        "/q:*[System[Provider[@Name='Microsoft-Windows-Resource-Exhaustion-Detector'] and " +
          "EventID=2004 and TimeCreated[timediff(@SystemTime) >= 0 and timediff(@SystemTime) <= 60000]]]",
        "/rd:true",
        "/c:1",
        "/f:xml",
      ],
      {
        cwd: String.raw`C:\Windows`,
        env: { SystemRoot: String.raw`C:\Windows`, WINDIR: String.raw`C:\Windows` },
        windowsHide: true,
        shell: false,
        timeout: 1_000,
        encoding: "utf8",
      },
      expect.any(Function),
    );
  });

  it("passes a launch refusal to the admission queue", async () => {
    execute.mockImplementationOnce(() => {
      throw new Error("unavailable");
    });
    await expect(host.windowsMemoryPressure(60_000)).rejects.toThrow("unavailable");
  });
});

it.each(["darwin", "win32"] as const)(
  "consults macOS pressure only on a Darwin host (%s)",
  async (platform) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-host-admission-"));
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    if (original === undefined) throw new Error("Missing host platform");
    const pressure = vi.spyOn(host, "darwinMemoryPressure").mockReturnValue("normal");
    const windows = vi.spyOn(host, "windowsMemoryPressure").mockResolvedValue("pressured");
    const available = vi
      .spyOn(process, "availableMemory")
      .mockReturnValue(platform === "darwin" ? 1 : Number.MAX_SAFE_INTEGER);
    const log = createBufferedServerLogSink();
    const controller = new AbortController();
    try {
      const portable = scriptedFunctionalPortable(root);
      Object.defineProperty(process, "platform", { value: platform });
      const backend = createProductionOpenCodeBackend({
        portable,
        runtimeStateRoot: root,
        gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
        toolFacadeUrl: "http://127.0.0.1:1983/api/coding-sidecar/tool",
        resolveGatewayRunMetadata: () => ({
          maxPromptTokens: 128_000,
          maxOutputTokens: 4_096,
          maxInputMessages: 512,
          maxRequestBytes: 1_048_576,
        }),
        runtimeEvidence: { observe: (): void => undefined },
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry(),
        activityLog: log,
      });
      const gate = backend.startupMemoryAdmission;
      if (gate === undefined) throw new Error("Missing startup admission");
      const start = gate.acquire("run-pressure", controller.signal);
      if (platform === "win32") {
        await vi.waitFor(() => {
          expect(log.events.at(-1)).toMatchObject({
            op: "coding-runtime.host-memory-admission",
            correlationId: "run-pressure",
            extra: { state: "queued", reason: "os-memory-pressure", pressure: "pressured" },
          });
        });
      }
      controller.abort();
      const release = await start;
      release?.();
      expect(windows).toHaveBeenCalledTimes(platform === "win32" ? 1 : 0);
      expect(pressure).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);
      expect(release !== undefined).toBe(platform === "darwin");
    } finally {
      Object.defineProperty(process, "platform", original);
      controller.abort();
      windows.mockRestore();
      pressure.mockRestore();
      available.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
