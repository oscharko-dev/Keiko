import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { longLivedRuntimeEgressPolicyDigest } from "@oscharko-dev/keiko-sandbox";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

import {
  createNativeRuntimeProcessBackend,
  type NativeRuntimeHelperProcess,
  type NativeRuntimeHelperSpawn,
} from "./nativeRuntimeProcessBackend.js";
import { encodeLaunchPacket, validateLaunchPacketRequest } from "./nativeRuntimeProcessProtocol.js";
import {
  createRuntimeProcessSupervisor,
  type PreparedRuntimeSandboxLaunch,
  type RuntimeProcessBackend,
  type RuntimeProcessTree,
  type RuntimeProcessSupervisor,
  type RuntimeSpawnAdmission,
  type RuntimeSupervisorLaunchRequest,
} from "./runtimeProcessSupervisor.js";

const SANDBOX: PreparedRuntimeSandboxLaunch = {
  command: "/usr/bin/sandbox-exec",
  args: ["runtime"],
  attestation: {
    schemaVersion: 1,
    backend: "seatbelt",
    platform: "darwin",
    networkEnforced: true,
    policyKind: "loopback-only",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    authorityEnvelopeDigest: "d".repeat(64),
    reviewedEgressReceipt: `sha256:${"e".repeat(64)}`,
    policyDigest: "f".repeat(64),
  },
};

const roots: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function fixture(): {
  readonly helper: string;
  readonly runtime: string;
  readonly workspace: string;
} {
  const root = mkdtempSync(join(tmpdir(), "keiko-native-backend-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const workspace = join(root, "workspace");
  mkdirSync(runtimeRoot);
  mkdirSync(workspace);
  const helper = join(root, "keiko-runtime-supervisor.exe");
  const runtime = join(runtimeRoot, "runtime.exe");
  writeFileSync(helper, "helper");
  writeFileSync(runtime, "runtime");
  return { helper, runtime, workspace };
}

class FakeHelper extends EventEmitter implements NativeRuntimeHelperProcess {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly controlInput = new PassThrough();
  public readonly controlOutput = new PassThrough();

  public onExit(listener: (code: number | null) => void): void {
    this.once("exit", listener);
  }

  public onError(listener: () => void): void {
    this.once("error", listener);
  }
}

function request(runtime: string, workspace: string): RuntimeSupervisorLaunchRequest {
  return {
    runId: "run-1",
    recoveryHandle: "c".repeat(32),
    treeBindingId: "a".repeat(64),
    executable: runtime,
    args: ["--stdio"],
    cwd: workspace,
    env: { KEIKO_RUNTIME_MODE: "managed" },
    qualification: {
      platform: "win32",
      arch: "x64",
      backend: "windows-job-object",
      releaseReceipt: `sha256:${"b".repeat(64)}`,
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
    authorityEnvelopeDigest: "d".repeat(64),
    egressPolicy: {
      kind: "loopback-only",
      reviewedEgressReceipt: `sha256:${"e".repeat(64)}`,
    },
  };
}

function backendFixture(): {
  readonly backend: ReturnType<typeof createNativeRuntimeProcessBackend>;
  readonly child: FakeHelper;
  readonly spawn: ReturnType<typeof vi.fn<NativeRuntimeHelperSpawn>>;
  readonly paths: ReturnType<typeof fixture>;
} {
  const paths = fixture();
  const child = new FakeHelper();
  const spawn = vi.fn<NativeRuntimeHelperSpawn>(() => child);
  return {
    backend: createNativeRuntimeProcessBackend({
      helperPath: paths.helper,
      runtimeRoots: [join(paths.runtime, "..")],
      workspaceRoot: paths.workspace,
      spawnHelper: spawn,
    }),
    child,
    spawn,
    paths,
  };
}

function response(kind: number, payload = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(12);
  header.write("KRS1", 0, "ascii");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(kind, 6);
  header.writeUInt32LE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

interface MacosFallbackTestSpies {
  readonly spawnOwnedTree: ReturnType<typeof vi.fn<RuntimeProcessBackend["spawnOwnedTree"]>>;
  readonly signalTree: ReturnType<typeof vi.fn<RuntimeProcessBackend["signalTree"]>>;
}

function macosFallbackFixture(
  failedToStart = false,
  production = false,
): {
  readonly child: FakeHelper;
  readonly launch: RuntimeSupervisorLaunchRequest;
  readonly fallbackTree: RuntimeProcessTree;
  readonly fallback: MacosFallbackTestSpies;
  readonly write: ReturnType<typeof vi.fn<(event: ServerLogEvent) => void>>;
  readonly supervisor: RuntimeProcessSupervisor;
  readonly admission: RuntimeSpawnAdmission;
  readonly sandbox: PreparedRuntimeSandboxLaunch;
} {
  const paths = fixture();
  const child = Object.assign(new FakeHelper(), { failedToStart });
  const launch = {
    ...request(paths.runtime, paths.workspace),
    runId: "run-4934",
    qualification: {
      platform: "darwin",
      arch: "arm64",
      backend: "macos-endpoint-security",
      releaseReceipt: `sha256:${"b".repeat(64)}`,
    } as const,
  };
  const fallbackTree = {
    treeId: "seatbelt-tree",
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    onTreeExit: vi.fn(),
  };
  const fallback = {
    identity: { platform: "darwin", arch: "arm64", backend: "macos-app-sandbox" },
    spawnOwnedTree: vi.fn<RuntimeProcessBackend["spawnOwnedTree"]>(() => fallbackTree),
    signalTree: vi.fn<RuntimeProcessBackend["signalTree"]>(),
    waitForCompleteTreeExit: vi.fn(() => Promise.resolve(true)),
    reconcileTreeExit: vi.fn(() => Promise.resolve(true)),
  } satisfies RuntimeProcessBackend;
  const write = vi.fn<(event: ServerLogEvent) => void>();
  const backend = createNativeRuntimeProcessBackend({
    helperPath: paths.helper,
    runtimeRoots: [join(paths.runtime, "..")],
    workspaceRoot: paths.workspace,
    identity: launch.qualification,
    ...(production ? {} : { spawnHelper: (): FakeHelper => child }),
    macosSandboxFallback: fallback,
    activityLog: { write },
  });
  const sandbox = {
    ...SANDBOX,
    attestation: {
      ...SANDBOX.attestation,
      policyDigest: longLivedRuntimeEgressPolicyDigest(launch.egressPolicy),
    },
  };
  const supervisor = createRuntimeProcessSupervisor({
    backend,
    runId: launch.runId,
    qualifications: [launch.qualification],
    planSandbox: () => ({ kind: "wrapped", ...sandbox }),
  });
  const admission = { signal: new AbortController().signal, beforeSpawn: vi.fn() };
  return { child, launch, fallbackTree, fallback, write, supervisor, admission, sandbox };
}

describe("macOS supervisor fallback", () => {
  it("uses the same Seatbelt plan when an OS refusal precedes the supervisor pipes", async () => {
    const f = macosFallbackFixture(false, true);
    // The executable fixture has no execute permission. The Node process creation error
    // must be consumed even on a host that supplies no descriptors for a rejected spawn.
    const result = await f.supervisor.spawnOwnedTreeAsync?.(f.launch, f.admission);
    expect(result).toMatchObject({ ok: true, processGuardUnavailable: true, tree: f.fallbackTree });
    expect(f.fallback.spawnOwnedTree).toHaveBeenCalledWith(f.launch, f.sandbox);
    expect(f.admission.beforeSpawn).toHaveBeenCalledTimes(2);
  });

  it.each(["helper-start-failed", "monitor-unavailable"] as const)(
    "uses the Seatbelt backend and logs %s before the runtime starts",
    async (reason) => {
      const f = macosFallbackFixture(reason === "helper-start-failed");
      const spawned = f.supervisor.spawnOwnedTreeAsync?.(f.launch, f.admission);
      if (reason === "monitor-unavailable") {
        f.child.controlOutput.end(response(3, Buffer.from([6, 0])));
        f.child.emit("exit", 1);
      }
      await expect(spawned).resolves.toMatchObject({
        ok: true,
        tree: f.fallbackTree,
        processGuardUnavailable: true,
        sandboxAttestation: { backend: "seatbelt", platform: "darwin", networkEnforced: true },
      });
      expect(f.fallback.spawnOwnedTree).toHaveBeenCalledOnce();
      expect(f.fallback.spawnOwnedTree).toHaveBeenCalledWith(f.launch, f.sandbox);
      expect(f.admission.beforeSpawn).toHaveBeenCalledTimes(2);
      expect(f.write).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "runtime.process-guard.seatbelt-fallback",
          correlationId: f.launch.runId,
          extra: { reason, completeness: "complete", loss: "none" },
        }),
      );
      const line = f.write.mock.calls[0]?.[0];
      if (line === undefined) throw new Error("Expected the process guard Activity Log event.");
      expect(
        expectActivityLogProof(
          "runtime.process-guard.seatbelt-fallback.emitted-line",
          formatActivityLogProofLine(line),
        ),
      ).toMatchObject({ reason });
      f.supervisor.terminate(f.fallbackTree, "graceful");
      expect(f.fallback.signalTree).toHaveBeenCalledWith(f.fallbackTree, "graceful");
      await expect(f.supervisor.waitForCompleteTreeExit(f.fallbackTree, 10)).resolves.toMatchObject(
        { status: "reaped" },
      );
    },
  );

  it("never launches a Seatbelt fallback from a refusal followed by another frame", async () => {
    const f = macosFallbackFixture();
    const spawned = f.supervisor.spawnOwnedTreeAsync?.(f.launch, f.admission);
    f.child.controlOutput.write(response(3, Buffer.from([6, 0])));
    f.child.controlOutput.end(response(1));
    f.child.emit("exit", 1);
    await expect(spawned).resolves.toMatchObject({
      ok: true,
      tree: { treeId: f.launch.recoveryHandle },
    });
    expect(f.fallback.spawnOwnedTree).not.toHaveBeenCalled();
    expect(f.admission.beforeSpawn).toHaveBeenCalledOnce();
    expect(f.write).not.toHaveBeenCalledWith(
      expect.objectContaining({ op: "runtime.process-guard.seatbelt-fallback" }),
    );
  });

  it("does not start a fallback after the caller cancelled", async () => {
    const f = macosFallbackFixture();
    const controller = new AbortController();
    const spawned = f.supervisor.spawnOwnedTreeAsync?.(f.launch, {
      ...f.admission,
      signal: controller.signal,
    });
    controller.abort();
    f.child.controlOutput.end(response(3, Buffer.from([6, 0])));
    f.child.emit("exit", 1);
    await spawned;
    expect(f.fallback.spawnOwnedTree).not.toHaveBeenCalled();
  });

  it.each(["error event", "throw"] as const)(
    "logs a failed control write (%s) independently of a successful reap",
    async (fault) => {
      const f = macosFallbackFixture();
      const spawned = f.supervisor.spawnOwnedTreeAsync?.(f.launch, f.admission);
      f.child.controlOutput.write(response(1));
      const result = await spawned;
      if (!result?.ok) throw new Error("expected a launched supervisor");
      f.supervisor.terminate(result.tree, "graceful");
      const error = new Error("private control write detail");
      if (fault === "throw") {
        vi.spyOn(f.child.controlInput, "write").mockImplementationOnce(() => {
          throw error;
        });
      }
      f.supervisor.terminate(result.tree, "force");
      if (fault === "error event") f.child.controlInput.emit("error", error);
      f.child.controlOutput.end(response(2, Buffer.alloc(8)));
      f.child.emit("exit", 0);
      await expect(f.supervisor.waitForCompleteTreeExit(result.tree, 1_000)).resolves.toMatchObject(
        { status: "reaped" },
      );
      const lines = f.write.mock.calls
        .map(([event]) => event)
        .filter((event) => event.op === "coding-runtime.reap.stage");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        correlationId: f.launch.runId,
        errorKind: "internal",
        extra: {
          stage: "control-write-failed",
          outcome: "failed",
        },
      });
      expect(lines[0]).toHaveProperty("extra.durationMs", expect.any(Number));
      expect(lines[0]).toHaveProperty("extra.frames", expect.any(Array));
      expect(lines[0]).toHaveProperty("extra.causeChain", expect.any(Array));
      expect(JSON.stringify(lines)).not.toContain(error.message);
      expect(f.fallback.spawnOwnedTree).not.toHaveBeenCalled();
    },
  );

  it("keeps the existing native owner once the helper has observed the root", async () => {
    const f = macosFallbackFixture();
    const spawned = f.supervisor.spawnOwnedTreeAsync?.(f.launch, f.admission);
    f.child.controlOutput.write(response(1));
    f.child.controlOutput.end(response(3, Buffer.from([6, 0])));
    f.child.emit("exit", 1);
    await expect(spawned).resolves.toMatchObject({
      ok: true,
      tree: { treeId: f.launch.recoveryHandle },
    });
    expect(f.fallback.spawnOwnedTree).not.toHaveBeenCalled();
  });
});

describe("native runtime process backend", () => {
  it("revalidates the final prepared wrapper arguments before encoding a helper packet", () => {
    const launch = request("/runtime/opencode", "/accepted/workspace");
    expect(() =>
      encodeLaunchPacket(
        { ...launch, args: ["-p", "x".repeat(4097)] },
        { executable: "/usr/bin/sandbox-exec", cwd: launch.cwd },
      ),
    ).toThrow("native-runtime-request-invalid");
  });
  it("encodes the exact executable and workspace paths accepted by validation", () => {
    const launch = request("/untrusted/runtime.exe", "/untrusted/workspace");
    const validated = validateLaunchPacketRequest(launch, {
      runtimeRoots: ["/validated/runtime"],
      workspaceRoot: "/validated/workspace",
      safeRealFile: () => "/validated/runtime/runtime.exe",
      safeRealDirectory: () => "/validated/workspace",
      pathIsContained: (root, candidate) => candidate.startsWith(root),
      invalidRequest: () => {
        throw new Error("unexpected-invalid-request");
      },
    });
    expect(decodeLaunchStrings(encodeLaunchPacket(launch, validated)).slice(1, 3)).toEqual([
      "/validated/runtime/runtime.exe",
      "/validated/workspace",
    ]);
  });

  it("spawns the fixed helper without a shell and sends a bounded launch packet", () => {
    const { backend, child, paths, spawn } = backendFixture();
    const chunks: Buffer[] = [];
    child.controlInput.on("data", (chunk: Buffer) => chunks.push(chunk));

    const launch = {
      ...request(paths.runtime, paths.workspace),
      args: ["--stdio", "second"],
      env: { KEIKO_ALPHA: "one", KEIKO_BETA: "two" },
    };
    const tree = backend.spawnOwnedTree(launch, SANDBOX);

    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[0]).toBe(realpathSync(paths.helper));
    expect(spawn.mock.calls[0]?.[1]).toEqual([]);
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ shell: false, windowsHide: true });
    expect(tree.stdout).toBe(child.stdout);
    expect(tree.stderr).toBe(child.stderr);
    expect(tree.stdin).toBe(child.stdin);
    expect(tree.treeId).toBe(launch.recoveryHandle);
    const packet = Buffer.concat(chunks);
    expect(packet.subarray(0, 4).toString("ascii")).toBe("KRP1");
    expect(decodeLaunchStrings(packet)).toEqual([
      tree.treeId,
      SANDBOX.command,
      realpathSync(paths.workspace),
      ...SANDBOX.args,
      "KEIKO_ALPHA",
      "one",
      "KEIKO_BETA",
      "two",
    ]);
  });

  it("accepts reap proof only when the helper reports zero active Job Object processes", async () => {
    const { backend, child, paths } = backendFixture();
    const tree = backend.spawnOwnedTree(request(paths.runtime, paths.workspace), SANDBOX);
    const payload = Buffer.alloc(8);
    payload.writeInt32LE(0, 0);
    payload.writeUInt32LE(0, 4);
    child.controlOutput.write(response(1));
    child.controlOutput.end(response(2, payload));
    child.emit("exit", 0);

    await expect(backend.waitForCompleteTreeExit(tree, 50)).resolves.toBe(true);
  });

  it("rejects path, environment, and protocol abuse before spawning", () => {
    const { backend, paths, spawn } = backendFixture();
    const candidates = [
      { ...request(paths.runtime, paths.workspace), executable: join(paths.workspace, "evil.exe") },
      { ...request(paths.runtime, paths.workspace), cwd: join(paths.workspace, "..") },
      { ...request(paths.runtime, paths.workspace), args: ["ok\0bad"] },
      {
        ...request(paths.runtime, paths.workspace),
        env: { "BAD=KEY": "value" },
      },
      {
        ...request(paths.runtime, paths.workspace),
        env: { SECRET: "x".repeat(16_385) },
      },
    ];

    for (const candidate of candidates) {
      expect(() => backend.spawnOwnedTree(candidate, SANDBOX)).toThrow(
        "native-runtime-request-invalid",
      );
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rechecks a Windows helper digest immediately before spawn", () => {
    const paths = fixture();
    const spawn = vi.fn<NativeRuntimeHelperSpawn>(() => new FakeHelper());
    const expectedHelperSha256 = createHash("sha256").update("helper").digest("hex");
    const backend = createNativeRuntimeProcessBackend({
      helperPath: paths.helper,
      expectedHelperSha256,
      runtimeRoots: [join(paths.runtime, "..")],
      workspaceRoot: paths.workspace,
      spawnHelper: spawn,
    });
    writeFileSync(paths.helper, "replaced helper");

    expect(() => backend.spawnOwnedTree(request(paths.runtime, paths.workspace))).toThrow(
      "native-runtime-helper-digest-mismatch",
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("executes a private copy of the verified Windows helper bytes", () => {
    const paths = fixture();
    const child = new FakeHelper();
    let executedBytes = "";
    const spawn = vi.fn<NativeRuntimeHelperSpawn>((helperPath) => {
      writeFileSync(paths.helper, "replaced after verification");
      executedBytes = readFileSync(helperPath, "utf8");
      return child;
    });
    const backend = createNativeRuntimeProcessBackend({
      helperPath: paths.helper,
      expectedHelperSha256: createHash("sha256").update("helper").digest("hex"),
      runtimeRoots: [join(paths.runtime, "..")],
      workspaceRoot: paths.workspace,
      spawnHelper: spawn,
    });

    backend.spawnOwnedTree(request(paths.runtime, paths.workspace));

    expect(spawn.mock.calls[0]?.[0]).not.toBe(realpathSync(paths.helper));
    expect(executedBytes).toBe("helper");
    child.emit("exit", 0);
  });

  // The verified helper bytes are reused while the file is unchanged, never after it was replaced:
  // even a same-length replacement moves the file's change time and is verified again.
  it("reuses verified helper bytes for a second launch and rejects a same-length replacement", () => {
    const paths = fixture();
    const executed: string[] = [];
    const spawn = vi.fn<NativeRuntimeHelperSpawn>((helperPath) => {
      executed.push(readFileSync(helperPath, "utf8"));
      return new FakeHelper();
    });
    const backend = createNativeRuntimeProcessBackend({
      helperPath: paths.helper,
      expectedHelperSha256: createHash("sha256").update("helper").digest("hex"),
      runtimeRoots: [join(paths.runtime, "..")],
      workspaceRoot: paths.workspace,
      spawnHelper: spawn,
    });

    backend.spawnOwnedTree(request(paths.runtime, paths.workspace));
    backend.spawnOwnedTree(request(paths.runtime, paths.workspace));
    expect(executed).toEqual(["helper", "helper"]);

    writeFileSync(paths.helper, "HELPER");
    expect(() => backend.spawnOwnedTree(request(paths.runtime, paths.workspace))).toThrow(
      "native-runtime-helper-digest-mismatch",
    );
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("maps both signals to closed helper protocol commands without OS process signaling", () => {
    const { backend, child, paths } = backendFixture();
    const tree = backend.spawnOwnedTree(request(paths.runtime, paths.workspace), SANDBOX);
    const write = vi.spyOn(child.controlInput, "write");

    backend.signalTree(tree, "graceful");
    backend.signalTree(tree, "force");

    expect(write).toHaveBeenCalledTimes(2);
    expect((write.mock.calls[0]?.[0] as Buffer).subarray(0, 4).toString("ascii")).toBe("KRC1");
    expect((write.mock.calls[1]?.[0] as Buffer).subarray(0, 4).toString("ascii")).toBe("KRC1");
  });

  it("fails closed on malformed or nonzero-active-process responses", async () => {
    const { backend, child, paths } = backendFixture();
    const tree = backend.spawnOwnedTree(request(paths.runtime, paths.workspace), SANDBOX);
    child.controlOutput.write(Buffer.from("attacker-controlled-output"));
    child.emit("exit", 0);

    await expect(backend.waitForCompleteTreeExit(tree, 10)).resolves.toBe(false);
    await expect(backend.reconcileTreeExit(tree)).resolves.toBe(false);
  });
});

function decodeLaunchStrings(packet: Buffer): readonly string[] {
  const payloadLength = packet.readUInt32LE(8);
  const argumentCount = packet.readUInt16LE(12);
  const environmentCount = packet.readUInt16LE(14);
  const values: string[] = [];
  let offset = 16;
  const count = 3 + argumentCount + environmentCount * 2;
  for (let index = 0; index < count; index += 1) {
    const length = packet.readUInt32LE(offset);
    offset += 4;
    values.push(packet.subarray(offset, offset + length).toString("utf8"));
    expect(packet[offset + length]).toBe(0);
    offset += length + 1;
  }
  expect(offset).toBe(12 + payloadLength);
  return values;
}
