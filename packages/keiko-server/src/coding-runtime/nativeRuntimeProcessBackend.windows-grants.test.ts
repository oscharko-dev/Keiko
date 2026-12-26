// #4068: the confined Windows tree's filesystem grants travel to the supervisor as one KGG1 frame,
// between the launch packet and the open frame. The native side (gateway_grants.c) applies them once
// the supervisor created the tree's AppContainer SID; these cases pin the host side of that contract.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createRuntimeGatewayConfinement,
  planWindowsGatewayRuntimeSandbox,
} from "@oscharko-dev/keiko-sandbox";

import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { closeFileServerLogSinks, createFileServerLogSink } from "../observability/index.js";
import {
  createNativeRuntimeProcessBackend,
  type NativeRuntimeHelperProcess,
} from "./nativeRuntimeProcessBackend.js";
import { recordLaunchPhase } from "./codingRuntimeActivityOperations.js";
import { recordWindowsGatewayConfinementSpawned } from "./runtimeGatewayProcessSandbox.js";
import {
  encodeLaunchPacket,
  encodeWindowsGatewayGrants,
  encodeWindowsGatewayOpen,
  WINDOWS_FILESYSTEM_GRANTS_MAX,
  type WindowsFilesystemGrant,
} from "./nativeRuntimeProcessProtocol.js";
import {
  createRuntimeProcessSupervisor,
  type PreparedRuntimeSandboxLaunch,
  type RuntimeSupervisorLaunchRequest,
} from "./runtimeProcessSupervisor.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, mkdtempSync: vi.fn(actual.mkdtempSync) };
});

const CAPABILITY = `keiko.workspace.${"0123456789abcdef".repeat(2)}`;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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

describe("the KGG1 grants frame", () => {
  it("frames each grant as access, principal and length-prefixed text", () => {
    const frame = encodeWindowsGatewayGrants([
      { path: "C:\\run", access: "modify", principal: "tree" },
      { path: "D:\\w", access: "read", principal: "capability", capability: CAPABILITY },
    ]);
    const entries = Buffer.concat([
      Buffer.from([2, 1, 6, 0, 0, 0]),
      Buffer.from("C:\\run"),
      Buffer.from([1, 2, 4, 0, 0, 0]),
      Buffer.from("D:\\w"),
      Buffer.from([CAPABILITY.length, 0, 0, 0]),
      Buffer.from(CAPABILITY),
    ]);
    expect(frame.subarray(0, 4).toString()).toBe("KGG1");
    expect(frame.readUInt16LE(4)).toBe(1);
    expect(frame.readUInt16LE(6)).toBe(1);
    expect(frame.readUInt32LE(8)).toBe(2 + entries.length);
    expect(frame.readUInt16LE(12)).toBe(2);
    expect(frame.subarray(14)).toEqual(entries);
  });

  it("sends an empty frame when nothing is granted, and refuses more than eight grants", () => {
    expect(encodeWindowsGatewayGrants([])).toEqual(
      Buffer.from([0x4b, 0x47, 0x47, 0x31, 1, 0, 1, 0, 2, 0, 0, 0, 0, 0]),
    );
    const many = Array.from({ length: 9 }, (): WindowsFilesystemGrant => ({
      path: "C:\\x",
      access: "read",
      principal: "tree",
    }));
    expect(() => encodeWindowsGatewayGrants(many)).toThrow("windows-grants-invalid");
  });
});

function fixture(): {
  root: string;
  helper: string;
  runtime: string;
  workspace: string;
  state: string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-windows-grants-")));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  for (const path of [runtimeRoot, workspace, state]) mkdirSync(path);
  const helper = join(root, "keiko-runtime-supervisor.exe");
  const runtime = join(runtimeRoot, "opencode.exe");
  writeFileSync(helper, "helper");
  writeFileSync(runtime, "runtime");
  return { root, helper, runtime, workspace, state };
}

function launch(runtime: string, workspace: string): RuntimeSupervisorLaunchRequest {
  return {
    runId: "run-4068",
    recoveryHandle: "c".repeat(32),
    treeBindingId: "a".repeat(64),
    executable: runtime,
    args: ["serve"],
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
    authorityEnvelopeDigest: "b".repeat(64),
    egressPolicy: { kind: "loopback-only", reviewedEgressReceipt: `sha256:${"b".repeat(64)}` },
  };
}

describe("a confined Windows launch", () => {
  it("releases the prepared execution copy when admission closes before spawn", async () => {
    const paths = fixture();
    const request = launch(paths.runtime, paths.workspace);
    const spawnHelper = vi.fn(() => new FakeHelper());
    const backend = createNativeRuntimeProcessBackend({
      helperPath: paths.helper,
      useWindowsRelayConfinement: true,
      expectedHelperSha256: createHash("sha256").update("helper").digest("hex"),
      runtimeRoots: [dirname(paths.runtime)],
      workspaceRoot: paths.workspace,
      gatewayConfinement: createRuntimeGatewayConfinement({
        gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
        runId: request.runId,
        treeBindingId: request.treeBindingId,
        envelopeDigest: "b".repeat(64),
        runtimeArtifactDigest: "c".repeat(64),
        modelProfileDigest: "d".repeat(64),
      }),
      spawnHelper,
    });
    const supervisor = createRuntimeProcessSupervisor({
      backend,
      qualifications: [request.qualification],
      planSandbox: planWindowsGatewayRuntimeSandbox,
    });
    const preflight = supervisor.preflight(request);
    if (!preflight.ok) throw new Error("expected an admitted test launch");
    const allocate = vi.mocked(mkdtempSync).mockClear();
    const beforeSpawn = vi.fn((): never => {
      throw new Error("test-admission-closed");
    });
    const result = backend.spawnOwnedTreeAsync?.(request, preflight.sandbox, {
      signal: new AbortController().signal,
      beforeSpawn,
    });
    expect(result).toBeInstanceOf(Promise);
    await expect(result).rejects.toThrow("test-admission-closed");
    const directory: unknown = allocate.mock.results[0]?.value;
    if (typeof directory !== "string") throw new Error("expected the execution copy directory");
    roots.push(directory);
    expect(beforeSpawn).toHaveBeenCalledOnce();
    expect(spawnHelper).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(existsSync(directory)).toBe(false);
    });
  });

  it("discards the exact execution copy without launching when the grant frame refuses", async () => {
    const paths = fixture();
    const request = launch(paths.runtime, paths.workspace);
    const policy = createRuntimeGatewayConfinement({
      gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
      runId: request.runId,
      treeBindingId: request.treeBindingId,
      envelopeDigest: "b".repeat(64),
      runtimeArtifactDigest: "c".repeat(64),
      modelProfileDigest: "d".repeat(64),
    });
    const spawnHelper = vi.fn(() => new FakeHelper());
    const supervisor = createRuntimeProcessSupervisor({
      backend: createNativeRuntimeProcessBackend({
        helperPath: paths.helper,
        useWindowsRelayConfinement: true,
        expectedHelperSha256: createHash("sha256").update("helper").digest("hex"),
        runtimeRoots: [dirname(paths.runtime)],
        workspaceRoot: paths.workspace,
        gatewayConfinement: policy,
        windowsFilesystemGrants: Array.from({ length: WINDOWS_FILESYSTEM_GRANTS_MAX }, () => ({
          path: paths.state,
          access: "read" as const,
          principal: "tree" as const,
        })),
        spawnHelper,
      }),
      qualifications: [request.qualification],
      planSandbox: planWindowsGatewayRuntimeSandbox,
    });
    const allocate = vi.mocked(mkdtempSync).mockClear();
    expect(supervisor.spawnOwnedTree(request)).toMatchObject({ ok: false });
    expect(spawnHelper).not.toHaveBeenCalled();
    expect(allocate).toHaveBeenCalledTimes(1);
    const directory: unknown = allocate.mock.results[0]?.value;
    if (typeof directory !== "string") throw new Error("expected the execution copy directory");
    roots.push(directory);
    await vi.waitFor(() => {
      expect(existsSync(directory)).toBe(false);
    });
  });

  it("sends the launch, tree grants and exact verified copy read grant, then the open frame", () => {
    const paths = fixture();
    const helper = new FakeHelper();
    const packets: Buffer[] = [];
    helper.controlInput.on("data", (packet: Buffer) => {
      packets.push(packet);
    });
    const policy = createRuntimeGatewayConfinement({
      gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
      runId: "run-4068",
      treeBindingId: "a".repeat(64),
      envelopeDigest: "b".repeat(64),
      runtimeArtifactDigest: "c".repeat(64),
      modelProfileDigest: "d".repeat(64),
    });
    const runtimeGrant: WindowsFilesystemGrant = {
      path: join(paths.runtime, ".."),
      access: "read",
      principal: "tree",
    };
    const stateGrant: WindowsFilesystemGrant = {
      path: paths.state,
      access: "modify",
      principal: "tree",
    };
    const worktreeGrant: WindowsFilesystemGrant = {
      path: paths.workspace,
      access: "read",
      principal: "capability",
      capability: CAPABILITY,
    };
    const request = launch(paths.runtime, paths.workspace);
    const activityLog = createBufferedServerLogSink();
    let launchedHelperPath: string | undefined;
    const supervisor = createRuntimeProcessSupervisor({
      backend: createNativeRuntimeProcessBackend({
        helperPath: paths.helper,
        useWindowsRelayConfinement: true,
        expectedHelperSha256: createHash("sha256").update("helper").digest("hex"),
        runtimeRoots: [join(paths.runtime, "..")],
        workspaceRoot: paths.workspace,
        gatewayConfinement: policy,
        windowsFilesystemGrants: [runtimeGrant, stateGrant, worktreeGrant],
        activityLog,
        spawnHelper: (path): FakeHelper => {
          launchedHelperPath = path;
          return helper;
        },
      }),
      qualifications: [request.qualification],
      planSandbox: planWindowsGatewayRuntimeSandbox,
    });

    expect(supervisor.spawnOwnedTree(request)).toMatchObject({ ok: true });
    if (launchedHelperPath === undefined) throw new Error("expected to spawn the verified copy");
    expect(launchedHelperPath).not.toBe(paths.helper);
    expect(Buffer.concat(packets)).toEqual(
      Buffer.concat([
        encodeLaunchPacket(request, { executable: paths.runtime, cwd: paths.workspace }),
        encodeWindowsGatewayGrants([
          { ...runtimeGrant, path: realpathSync(join(paths.runtime, "..")) },
          stateGrant,
          worktreeGrant,
          { path: realpathSync(dirname(launchedHelperPath)), access: "read", principal: "tree" },
        ]),
        encodeWindowsGatewayOpen(policy, request.recoveryHandle),
      ]),
    );
    // The grants are counted, never named: no path or capability reaches the log.
    const event = activityLog.events.find((record) => record.op === "runtime.confinement.spawned");
    if (event === undefined) throw new Error("expected confined Windows tree evidence");
    expect(
      expectActivityLogProof(
        "runtime.confinement.spawned.emitted-line",
        formatActivityLogProofLine(event),
      ),
    ).toMatchObject({
      correlationId: "run-4068",
      backend: "windows-appcontainer",
      childExecutablePolicy: "appcontainer-inherited",
      windowsTreeGrantCount: 3,
      windowsWorktreeAccess: "capability-read",
    });

    const serialized = JSON.stringify(activityLog.events);
    expect(serialized).not.toContain("keiko-windows-grants-");
    expect(serialized).not.toContain(CAPABILITY);
  });

  // #4068 B1 crash rule: the supervisor's launch response states what its stale-grant sweep
  // removed; the host records it as counts, and records nothing for a sweep that found nothing.
  function spawnConfined(
    persisted?: ServerLogSink,
    grantsEnded: (applied: boolean) => void = () => undefined,
    spawnRefused?: Error,
  ): {
    readonly helper: FakeHelper;
    readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
  } {
    const paths = fixture();
    const helper = new FakeHelper();
    const buffered = createBufferedServerLogSink();
    const activityLog =
      persisted === undefined
        ? buffered
        : {
            ...buffered,
            write: (event: Parameters<ServerLogSink["write"]>[0]): void => {
              buffered.write(event);
              persisted.write(event);
            },
          };
    const request = launch(paths.runtime, paths.workspace);
    const supervisor = createRuntimeProcessSupervisor({
      backend: createNativeRuntimeProcessBackend({
        helperPath: paths.helper,
        useWindowsRelayConfinement: true,
        expectedHelperSha256: createHash("sha256").update("helper").digest("hex"),
        runtimeRoots: [join(paths.runtime, "..")],
        workspaceRoot: paths.workspace,
        gatewayConfinement: createRuntimeGatewayConfinement({
          gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
          runId: "run-4068",
          treeBindingId: "a".repeat(64),
          envelopeDigest: "b".repeat(64),
          runtimeArtifactDigest: "c".repeat(64),
          modelProfileDigest: "d".repeat(64),
        }),
        windowsFilesystemGrants: [{ path: paths.state, access: "modify", principal: "tree" }],
        claimWindowsGrants: () => ({
          grants: [{ path: join(paths.runtime, ".."), access: "read", principal: "tree" }],
          ended: grantsEnded,
        }),
        activityLog,
        spawnHelper: () => {
          if (spawnRefused !== undefined) throw spawnRefused;
          return helper;
        },
      }),
      qualifications: [request.qualification],
      planSandbox: planWindowsGatewayRuntimeSandbox,
    });
    expect(supervisor.spawnOwnedTree(request)).toMatchObject({ ok: true });
    return { helper, activityLog };
  }

  function refusalAnswer(): Buffer {
    const response = Buffer.alloc(14);
    response.write("KRS1", 0, "ascii");
    response.writeUInt16LE(1, 4);
    response.writeUInt16LE(3, 6);
    response.writeUInt32LE(2, 8);
    response.writeUInt16LE(1, 12);
    return response;
  }

  function answer(kind: number, words: readonly number[]): Buffer {
    const response = Buffer.alloc(12 + 4 * words.length);
    response.write("KRS1", 0, "ascii");
    response.writeUInt16LE(1, 4);
    response.writeUInt16LE(kind, 6);
    response.writeUInt32LE(4 * words.length, 8);
    words.forEach((word, index) => response.writeUInt32LE(word, 12 + 4 * index));
    return response;
  }

  // The supervisor applies every grant before it answers a launch, and a refusal answers none.
  it.each([
    ["a launch", 1, [0, 0, 0, 0], true],
    ["a refusal", 3, undefined, false],
    ["no answer at all", 0, undefined, false],
  ] as const)("tells after %s whether the grants were applied", async (_, kind, words, applied) => {
    const ended = vi.fn();
    const { helper, activityLog } = spawnConfined(undefined, ended);
    expect(ended).not.toHaveBeenCalled();
    // The claimed grant is part of the launch: private state, supervisor copy and the claim.
    expect(
      activityLog.events.find((event) => event.op === "runtime.confinement.spawned")?.extra,
    ).toMatchObject({ windowsTreeGrantCount: 3 });
    if (words !== undefined) helper.controlOutput.write(answer(kind, words));
    else if (kind === 3) helper.controlOutput.write(refusalAnswer());
    await new Promise((settle) => setImmediate(settle));
    helper.emit("exit", 1);
    expect(ended.mock.calls[0]).toEqual([applied]);
  });

  it("hands the claimed grants on when the supervisor could not be started", () => {
    const ended = vi.fn();
    expect(() => spawnConfined(undefined, ended, new Error("spawn refused"))).toThrow();
    expect(ended).toHaveBeenCalledWith(false);
  });

  // The launch response carries the sweeps' counts: stale tree entries (#4068) and the profiles of
  // runs whose supervisor is gone (#4495). Nothing is recorded for sweeps that found nothing.
  it.each([
    [
      [2, 1, 3, 0],
      { removedEntryCount: 2, failedCount: 1, removedProfileCount: 3, failedProfileCount: 0 },
    ],
    [
      [0, 0, 0, 1],
      { removedEntryCount: 0, failedCount: 0, removedProfileCount: 0, failedProfileCount: 1 },
    ],
    [[0, 0, 0, 0], undefined],
  ])("records the sweeps %o of the launch response", async (counts, expected) => {
    const { helper, activityLog } = spawnConfined();
    helper.controlOutput.write(answer(1, counts));
    await new Promise((settle) => setImmediate(settle));

    const event = activityLog.events.find(
      (record) => record.op === "runtime.confinement.stale-grants-swept",
    );
    if (expected === undefined) {
      expect(event).toBeUndefined();
      return;
    }
    if (event === undefined) throw new Error("expected stale-grant sweep evidence");
    expect(
      expectActivityLogProof(
        "runtime.confinement.stale-grants-swept.emitted-line",
        formatActivityLogProofLine(event),
      ),
    ).toMatchObject({ correlationId: "run-4068", backend: "windows-appcontainer", ...expected });
  });

  // #4495 AC3/AC5: the backend's own wiring carries both statements through the production file
  // writer to the run's analyzer timeline (the view `keiko support analyze` projects). Each count
  // is distinct, so a swapped or misread field cannot pass.
  it("carries the sweep counts and the root exit code through the real writer to the timeline", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "keiko-4495-backend-log-"));
    roots.push(stateDir);
    try {
      const { helper } = spawnConfined(
        createFileServerLogSink(stateDir, { env: { KEIKO_LOG_LEVEL: "debug" } }),
      );
      helper.controlOutput.write(answer(1, [2, 3, 5, 7]));
      helper.controlOutput.end(answer(2, [0xc0000142, 0]));
      helper.emit("exit", 0);
      await new Promise((settle) => setImmediate(settle));

      const analyzed = analyzeLogText(readPersistedActivityLog(stateDir));
      expect(analyzed.evidence.classification).toBe("supported");
      const lines =
        analyzed.timelines.find((timeline) => timeline.correlationId === "run-4068")?.lines ?? [];
      const extraOf = (op: string): Readonly<Record<string, unknown>> | undefined =>
        lines.find((line) => line.op === op)?.extra;
      expect(extraOf("runtime.confinement.stale-grants-swept")).toMatchObject({
        backend: "windows-appcontainer",
        removedEntryCount: 2,
        failedCount: 3,
        removedProfileCount: 5,
        failedProfileCount: 7,
      });
      expect(extraOf("runtime.confinement.tree-reaped")).toMatchObject({
        backend: "windows-appcontainer",
        rootExitCode: 0xc0000142,
      });
      expect(JSON.stringify(lines)).not.toContain(stateDir);
      expect(JSON.stringify(lines)).not.toContain(CAPABILITY);
    } finally {
      closeFileServerLogSinks();
    }
  });

  // #4495: the reap proof's root exit code reaches the run's log as a number, for a normal and an
  // abnormal end; nothing else of the tree is recorded with it.
  it.each([0, 137, 0xc0000142])("records root exit code %i of the reaped tree", async (code) => {
    const { helper, activityLog } = spawnConfined();
    helper.controlOutput.write(answer(1, [0, 0, 0, 0]));
    helper.controlOutput.end(answer(2, [code, 0]));
    helper.emit("exit", 0);
    await new Promise((settle) => setImmediate(settle));

    const event = activityLog.events.find(
      (record) => record.op === "runtime.confinement.tree-reaped",
    );
    if (event === undefined) throw new Error("expected tree-reaped evidence");
    const line = formatActivityLogProofLine(event);
    expect(
      expectActivityLogProof("runtime.confinement.tree-reaped.emitted-line", line),
    ).toMatchObject({
      correlationId: "run-4068",
      backend: "windows-appcontainer",
      rootExitCode: code,
    });
    expect(line).not.toContain("helper");
    // A number and a closed backend word only: no message text, path or command line rides along.
    expect(event.extra).toMatchObject({ backend: "windows-appcontainer", rootExitCode: code });
    for (const field of ["message", "path", "commandLine", "stderr"]) {
      expect(event.extra).not.toHaveProperty(field);
    }
    expect(line).not.toMatch(/[\\/]/u);
  });

  it.each([
    ["a relative path", [{ path: "state", access: "modify", principal: "tree" }]],
    ["an access the frame does not know", [{ path: "/w", access: "full", principal: "tree" }]],
    [
      "write access for a capability",
      [{ path: "/w", access: "modify", principal: "capability", capability: CAPABILITY }],
    ],
    [
      "a capability that names no worktree",
      [{ path: "/w", access: "read", principal: "capability", capability: "keiko.other" }],
    ],
  ])("refuses %s before anything spawns", (_name, grants) => {
    const paths = fixture();
    expect(() =>
      createNativeRuntimeProcessBackend({
        helperPath: paths.helper,
        runtimeRoots: [join(paths.runtime, "..")],
        workspaceRoot: paths.workspace,
        windowsFilesystemGrants: grants as unknown as readonly WindowsFilesystemGrant[],
      }),
    ).toThrow("native-runtime-config-invalid");
  });

  // A refusal raised after the first guard (attestation, drift, helper pin, unresolved grant) left
  // no Activity Log line before; each now records one runtime.confinement.failed line.
  it.each(["attestation", "pin", "grant-path"] as const)(
    "records runtime.confinement.failed for the %s refusal of a confined launch",
    (refusal) => {
      const paths = fixture();
      const activityLog = createBufferedServerLogSink();
      const request = launch(paths.runtime, paths.workspace);
      const backend = createNativeRuntimeProcessBackend({
        helperPath: paths.helper,
        useWindowsRelayConfinement: true,
        ...(refusal === "pin"
          ? {}
          : { expectedHelperSha256: createHash("sha256").update("helper").digest("hex") }),
        runtimeRoots: [join(paths.runtime, "..")],
        workspaceRoot: paths.workspace,
        gatewayConfinement: createRuntimeGatewayConfinement({
          gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
          runId: "run-4068",
          treeBindingId: "a".repeat(64),
          envelopeDigest: "b".repeat(64),
          runtimeArtifactDigest: "c".repeat(64),
          modelProfileDigest: "d".repeat(64),
        }),
        windowsFilesystemGrants:
          refusal === "grant-path"
            ? [{ path: join(paths.root, "missing", "state"), access: "modify", principal: "tree" }]
            : [],
        activityLog,
        spawnHelper: () => new FakeHelper(),
      });
      const sandbox =
        refusal === "attestation"
          ? undefined
          : ({
              command: request.executable,
              args: request.args,
              attestation: { backend: "windows-wfp" },
            } as unknown as PreparedRuntimeSandboxLaunch);
      expect(() => backend.spawnOwnedTree(request, sandbox)).toThrow();
      const failures = activityLog.events.filter(
        (record) => record.op === "runtime.confinement.failed",
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ correlationId: "run-4068", level: "error" });
      expect(JSON.stringify(activityLog.events)).not.toContain(paths.root);
    },
  );
});

describe("recordWindowsGatewayConfinementSpawned", () => {
  it("reports worktree access only for the workspace, not for a kept runtime capability", () => {
    const log = createBufferedServerLogSink();
    const record = (workspaceRoot: string): unknown => {
      recordWindowsGatewayConfinementSpawned(
        log,
        "run-4931",
        createRuntimeGatewayConfinement({
          gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
          runId: "run-4931",
          treeBindingId: "a".repeat(64),
          envelopeDigest: "b".repeat(64),
          runtimeArtifactDigest: "c".repeat(64),
          modelProfileDigest: "d".repeat(64),
          profile: "keiko-native",
        }),
        [{ principal: "capability", path: "C:\\keiko\\payload" }],
        workspaceRoot,
      );
      return log.events.at(-1)?.extra;
    };
    expect(record("C:\\work")).toMatchObject({ windowsWorktreeAccess: "none" });
    expect(record("C:\\keiko\\payload")).toMatchObject({
      windowsWorktreeAccess: "capability-read",
    });
  });
});

describe("recordLaunchPhase", () => {
  // Each step between the run's policy and its confined process has a duration.
  it("records the step and how long it took, correlated to the run", () => {
    const log = createBufferedServerLogSink();

    recordLaunchPhase(log, "run-4931", "payload-attestation", Date.now() - 25);

    const line = expectActivityLogProof(
      "coding-runtime.launch.phase-settled.emitted-line",
      formatActivityLogProofLine(log.events[0] ?? {}),
    );
    expect(line).toMatchObject({ correlationId: "run-4931", phase: "payload-attestation" });
    expect(line.durationMs).toBeGreaterThanOrEqual(25);
  });
});
