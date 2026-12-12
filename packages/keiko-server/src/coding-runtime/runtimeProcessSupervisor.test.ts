import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { planLongLivedRuntimeSandbox } from "@oscharko-dev/keiko-sandbox";

import {
  createRuntimeProcessSupervisor,
  verifyRuntimeReapReceipt,
  type RuntimeProcessBackend,
  type RuntimeProcessTree,
  type RuntimeQualificationIdentity,
  type RuntimeSupervisorLaunchRequest,
} from "./runtimeProcessSupervisor.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import type {
  LongLivedRuntimeSandboxDecision,
  LongLivedRuntimeSandboxRequest,
} from "@oscharko-dev/keiko-sandbox";

function launchRequest(platform: "darwin" | "win32" = "win32"): RuntimeSupervisorLaunchRequest {
  return {
    runId: "run-1",
    recoveryHandle: "d".repeat(32),
    treeBindingId: "c".repeat(64),
    executable: "/managed/runtime",
    args: ["--stdio"],
    cwd: "/workspace",
    env: {},
    qualification: {
      platform,
      arch: platform === "darwin" ? "arm64" : "x64",
      backend: platform === "darwin" ? "macos-app-sandbox" : "windows-job-object",
      releaseReceipt: `sha256:${"a".repeat(64)}`,
    },
    launchProfile: {
      upstreamEditAuthority: false,
      upstreamShellAuthority: false,
      upstreamGitAuthority: false,
      upstreamDeliveryAuthority: false,
      upstreamConnectorAuthority: false,
      upstreamBrowserAuthority: false,
      unrestrictedNetworkAuthority: false,
    },
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    authorityEnvelopeDigest: "e".repeat(64),
    egressPolicy: {
      kind: "loopback-only",
      reviewedEgressReceipt: `sha256:${"f".repeat(64)}`,
    },
  };
}

function enforcingSandbox(
  request: LongLivedRuntimeSandboxRequest,
): LongLivedRuntimeSandboxDecision {
  return planLongLivedRuntimeSandbox(
    request,
    { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
    "darwin",
  );
}

function backend(
  exitProof: boolean,
  qualification: RuntimeQualificationIdentity = launchRequest().qualification,
): {
  readonly value: RuntimeProcessBackend;
  readonly spawn: ReturnType<typeof vi.fn>;
  readonly signals: string[];
} {
  const signals: string[] = [];
  const spawn = vi.fn((): RuntimeProcessTree => ({
    treeId: "tree-1",
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    onTreeExit: (): void => undefined,
  }));
  return {
    spawn,
    signals,
    value: {
      identity: {
        platform: qualification.platform,
        arch: qualification.arch,
        backend: qualification.backend,
      },
      spawnOwnedTree: spawn,
      signalTree: (_tree, signal): void => {
        signals.push(signal);
      },
      waitForCompleteTreeExit: (): Promise<boolean> => Promise.resolve(exitProof),
      reconcileTreeExit: (): Promise<boolean> => Promise.resolve(exitProof),
    },
  };
}

describe("runtime process supervisor", () => {
  it("binds a supervisor to one run and refuses a second tree while its own is unreaped", async () => {
    const request = { ...launchRequest("darwin"), runId: "coding-run-1" };
    const fake = backend(false, request.qualification);
    const log = createBufferedServerLogSink();
    const config = {
      runId: request.runId,
      backend: fake.value,
      qualifications: [request.qualification],
      planSandbox: enforcingSandbox,
      activityLog: log,
    };
    const supervisor = createRuntimeProcessSupervisor(config);
    const other = { ...request, runId: "coding-run-2" };
    expect(supervisor.spawnOwnedTree(other)).toMatchObject({ ok: false });
    const first = supervisor.spawnOwnedTree(request);
    if (!first.ok) throw new Error("expected qualified launch");
    expect(await supervisor.reconcile(first.tree)).toEqual({ status: "recovery-required" });
    expect(supervisor.spawnOwnedTree(request)).toMatchObject({ ok: false });
    expect(fake.spawn).toHaveBeenCalledOnce();
    const otherBackend = backend(true, other.qualification);
    const otherSupervisor = createRuntimeProcessSupervisor({
      ...config,
      runId: other.runId,
      backend: otherBackend.value,
    });
    expect(otherSupervisor.spawnOwnedTree(other)).toMatchObject({ ok: true });
    expect(otherBackend.spawn).toHaveBeenCalledOnce();
    expect(log.events.map((event) => event.errorKind)).toEqual(["validation-failed", "conflict"]);
    for (const event of log.events) {
      expectActivityLogProof(
        "runtime.confinement.failed.emitted-line",
        formatActivityLogProofLine(event),
      );
      expect(event).toMatchObject({
        op: "runtime.confinement.failed",
        correlationId: request.runId,
        extra: { launchPhase: "tree-ownership" },
      });
    }
  });

  it("refuses a stdin lifetime request when the selected backend does not own that pipe", () => {
    const request = { ...launchRequest("darwin"), parentLifetime: "stdin-eof" as const };
    const fake = backend(true, request.qualification);
    const supervisor = createRuntimeProcessSupervisor({
      backend: fake.value,
      qualifications: [request.qualification],
      planSandbox: enforcingSandbox,
    });
    expect(supervisor.spawnOwnedTree(request)).toEqual({
      ok: false,
      failureCode: "runtime-unqualified",
    });
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it("propagates only the selected backend's server-owned stdin lifetime capability", () => {
    const request = { ...launchRequest("darwin"), parentLifetime: "stdin-eof" as const };
    const fake = backend(true, request.qualification);
    const supervisor = createRuntimeProcessSupervisor({
      backend: { ...fake.value, supportsStdinLifetime: true as const },
      qualifications: [request.qualification],
      planSandbox: enforcingSandbox,
    });
    expect(supervisor.supportsStdinLifetime).toBe(true);
    expect(supervisor.spawnOwnedTree(request)).toMatchObject({ ok: true });
    expect(fake.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ parentLifetime: "stdin-eof" }),
      expect.anything(),
    );
  });

  // Audit finding 12: a spawn that threw reduced to the closed `spawn-failed` code, so a helper
  // digest mismatch, an unavailable pipe or a missing executable left no cause on the log.
  it("records the error class and frames of a failed spawn on the confinement-failed line", () => {
    const request = launchRequest("darwin");
    const fake = backend(true, request.qualification);
    fake.spawn.mockImplementation(() => {
      throw new TypeError("native-runtime-helper-pipes-unavailable /secret/path");
    });
    const log = createBufferedServerLogSink();
    const supervisor = createRuntimeProcessSupervisor({
      backend: fake.value,
      qualifications: [request.qualification],
      planSandbox: enforcingSandbox,
      activityLog: log,
    });

    expect(supervisor.spawnOwnedTree(request)).toEqual({ ok: false, failureCode: "spawn-failed" });

    const lines = log.events.filter((event) => event.op === "runtime.confinement.failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "error",
      correlationId: "unknown-correlation-id",
      errorKind: "validation-failed",
    });
    expect(lines[0]?.extra).toMatchObject({ launchPhase: "process-spawn" });
    expect(lines[0]?.extra).toHaveProperty("frames");
    expect(JSON.stringify(lines[0])).not.toContain("/secret/path");
  });

  it("performs zero spawn without an exact release qualification", () => {
    const fake = backend(true);
    const supervisor = createRuntimeProcessSupervisor({ backend: fake.value });

    expect(supervisor.preflight(launchRequest())).toEqual({
      ok: false,
      failureCode: "runtime-unqualified",
    });
    expect(supervisor.spawnOwnedTree(launchRequest())).toEqual({
      ok: false,
      failureCode: "runtime-unqualified",
    });
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it("performs zero spawn for a qualified Windows tree when egress is unenforceable", () => {
    const request = launchRequest("win32");
    const fake = backend(true, request.qualification);
    const supervisor = createRuntimeProcessSupervisor({
      backend: fake.value,
      qualifications: [request.qualification],
      planSandbox: (sandboxRequest) =>
        planLongLivedRuntimeSandbox(
          sandboxRequest,
          { bubblewrap: true, unshare: true, seatbelt: true, docker: true, podman: true },
          "win32",
        ),
    });

    expect(supervisor.spawnOwnedTree(request)).toEqual({
      ok: false,
      failureCode: "runtime-egress-unenforceable",
    });
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it("performs zero spawn when no backend can enforce the reviewed egress profile", () => {
    const request = launchRequest();
    const fake = backend(true);
    const supervisor = createRuntimeProcessSupervisor({
      backend: fake.value,
      qualifications: [request.qualification],
      planSandbox: (): LongLivedRuntimeSandboxDecision => ({
        kind: "fail-closed",
        reason: "policy-unenforceable",
      }),
    });

    expect(supervisor.spawnOwnedTree(request)).toEqual({
      ok: false,
      failureCode: "runtime-egress-unenforceable",
    });
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it("performs zero spawn when a planner attests another authority", () => {
    const request = launchRequest();
    const fake = backend(true);
    const supervisor = createRuntimeProcessSupervisor({
      backend: fake.value,
      qualifications: [request.qualification],
      planSandbox: (sandboxRequest) => {
        const planned = enforcingSandbox(sandboxRequest);
        if (planned.kind !== "wrapped") return planned;
        return {
          ...planned,
          attestation: {
            ...planned.attestation,
            authorityEnvelopeDigest: "0".repeat(64),
          },
        };
      },
    });

    expect(supervisor.spawnOwnedTree(request)).toEqual({
      ok: false,
      failureCode: "runtime-egress-unenforceable",
    });
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it("performs zero spawn when the prepared wrapper exceeds native protocol bounds", () => {
    const request = launchRequest();
    const fake = backend(true);
    const supervisor = createRuntimeProcessSupervisor({
      backend: fake.value,
      qualifications: [request.qualification],
      planSandbox: (sandboxRequest) => {
        const planned = enforcingSandbox(sandboxRequest);
        return planned.kind === "wrapped"
          ? { ...planned, args: Array.from({ length: 65 }, () => "argument") }
          : planned;
      },
    });

    expect(supervisor.spawnOwnedTree(request)).toEqual({
      ok: false,
      failureCode: "runtime-egress-unenforceable",
    });
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it("rejects an incomplete launch profile at runtime", () => {
    const fake = backend(true);
    const request = launchRequest();
    const supervisor = createRuntimeProcessSupervisor({
      backend: fake.value,
      qualifications: [request.qualification],
      planSandbox: enforcingSandbox,
    });
    const incomplete = {
      ...request,
      launchProfile: { upstreamEditAuthority: false },
    } as unknown as RuntimeSupervisorLaunchRequest;

    expect(supervisor.preflight(incomplete)).toEqual({
      ok: false,
      failureCode: "runtime-profile-open",
    });
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it("binds qualification to the actual supervisor backend identity", () => {
    const request = launchRequest("darwin");
    const windowsBackend = backend(true);
    const supervisor = createRuntimeProcessSupervisor({
      backend: windowsBackend.value,
      qualifications: [request.qualification],
      planSandbox: enforcingSandbox,
    });

    expect(supervisor.preflight(request)).toEqual({
      ok: false,
      failureCode: "runtime-unqualified",
    });
    expect(windowsBackend.spawn).not.toHaveBeenCalled();
  });

  it.each(["win32", "darwin"] as const)(
    "owns, signals, and proves complete tree exit on %s",
    async (platform) => {
      const request = launchRequest(platform);
      const fake = backend(true, request.qualification);
      const supervisor = createRuntimeProcessSupervisor({
        backend: fake.value,
        qualifications: [request.qualification],
        planSandbox: enforcingSandbox,
      });

      const launched = supervisor.spawnOwnedTree(request);
      expect(launched.ok).toBe(true);
      if (!launched.ok) throw new Error("expected qualified launch");
      supervisor.terminate(launched.tree, "graceful");

      const result = await supervisor.waitForCompleteTreeExit(launched.tree, 50);
      expect(result).toMatchObject({
        status: "reaped",
        receipt: { runId: "run-1", treeId: "tree-1" },
      });
      if (result.status !== "reaped") throw new Error("expected reap proof");
      expect(verifyRuntimeReapReceipt(result.receipt, "run-1", "c".repeat(64))).toBe(true);
      expect(verifyRuntimeReapReceipt(result.receipt, "run-1", "d".repeat(64))).toBe(false);
      expect(verifyRuntimeReapReceipt({ ...result.receipt }, "run-1", "c".repeat(64))).toBe(false);
      expect(await supervisor.reconcile(launched.tree)).toEqual(result);
      expect(fake.signals).toEqual(["graceful"]);
    },
  );

  it("retains an unproven tree for explicit reconciliation", async () => {
    const request = launchRequest();
    const fake = backend(false);
    const supervisor = createRuntimeProcessSupervisor({
      backend: fake.value,
      qualifications: [request.qualification],
      planSandbox: enforcingSandbox,
    });
    const launched = supervisor.spawnOwnedTree(request);
    if (!launched.ok) throw new Error("expected qualified launch");

    expect(await supervisor.waitForCompleteTreeExit(launched.tree, 50)).toEqual({
      status: "recovery-required",
    });
    expect(await supervisor.reconcile(launched.tree)).toEqual({
      status: "recovery-required",
    });
  });
});
