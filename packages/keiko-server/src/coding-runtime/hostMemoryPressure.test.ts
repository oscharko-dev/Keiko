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

it.each(["darwin", "win32"] as const)(
  "consults macOS pressure only on a Darwin host (%s)",
  async (platform) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-host-admission-"));
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    if (original === undefined) throw new Error("Missing host platform");
    const pressure = vi.spyOn(host, "darwinMemoryPressure").mockReturnValue("normal");
    const available = vi.spyOn(process, "availableMemory").mockReturnValue(1);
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
        activityLog: createBufferedServerLogSink(),
      });
      const gate = backend.startupMemoryAdmission;
      if (gate === undefined) throw new Error("Missing startup admission");
      const start = gate.acquire("run-pressure", controller.signal);
      controller.abort();
      const release = await start;
      release?.();
      expect(pressure).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);
      expect(release !== undefined).toBe(platform === "darwin");
    } finally {
      Object.defineProperty(process, "platform", original);
      controller.abort();
      pressure.mockRestore();
      available.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
