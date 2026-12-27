import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { execFile, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { skipSeatbeltRootsOnWindowsHost } from "../../../../tests/support/symlink-fixture.js";
import {
  createRuntimeGatewayConfinement,
  buildRuntimeGatewaySeatbeltCommand,
  currentPlatform,
  probeBackends,
  planLongLivedRuntimeSandbox,
} from "@oscharko-dev/keiko-sandbox";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

import {
  darwinProcessTableReader,
  type ProcessTable,
  type ProcessTableReader,
} from "@oscharko-dev/keiko-sandbox";
import {
  RuntimeDescendantTracker,
  type DescendantTrackerOptions,
} from "./darwinRuntimeDescendants.js";
import type {
  SandboxMember,
  SandboxMembership,
  SandboxMemberSelf,
} from "@oscharko-dev/keiko-sandbox";
import {
  createDevLaneRuntimeProcessBackend as createProductionDevLaneRuntimeProcessBackend,
  type DevLaneRuntimeChildProcess,
  type DevLaneRuntimeProcessBackendOptions,
  type DevLaneRuntimeSpawn,
} from "./devLaneRuntimeProcessBackend.js";
import {
  CLOSED_RUNTIME_LAUNCH_PROFILE,
  createRuntimeProcessSupervisor,
  type PreparedRuntimeSandboxLaunch,
  type RuntimeProcessBackend,
  type RuntimeProcessTree,
  type RuntimeSupervisorLaunchRequest,
  type RuntimeSupervisorSpawnResult,
} from "./runtimeProcessSupervisor.js";

const refusedProcess = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const processes = await importOriginal<typeof import("node:child_process")>();
  refusedProcess.mockImplementation(processes.spawn);
  return { ...processes, spawn: refusedProcess };
});

const IDENTITY = { platform: "darwin", arch: "arm64", backend: "macos-app-sandbox" } as const;
const SANDBOX: PreparedRuntimeSandboxLaunch = {
  command: "/usr/bin/sandbox-exec",
  args: ["-p", "profile", "/runtime/opencode", "serve"],
  attestation: {
    schemaVersion: 1,
    backend: "seatbelt",
    platform: "darwin",
    networkEnforced: true,
    policyKind: "loopback-only",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    authorityEnvelopeDigest: "e".repeat(64),
    reviewedEgressReceipt: `sha256:${"d".repeat(64)}`,
    policyDigest: "c".repeat(64),
  },
};
const LINUX_IDENTITY = {
  platform: "linux",
  arch: "x64",
  backend: "linux-namespace-gateway",
} as const;
const TEST_GIT = { path: "/qualified/apple/git", sha256: "d".repeat(64) } as const;

function createDevLaneRuntimeProcessBackend(
  options: DevLaneRuntimeProcessBackendOptions,
): RuntimeProcessBackend {
  return createProductionDevLaneRuntimeProcessBackend({
    probeAvailability: () => ({
      bubblewrap: false,
      unshare: false,
      seatbelt: true,
      docker: false,
      podman: false,
    }),
    platform: "darwin",
    resolveGitExecutable: () => TEST_GIT,
    ...options,
  });
}

const roots: string[] = [];

interface FakeChild extends DevLaneRuntimeChildProcess {
  readonly emitter: EventEmitter;
  readonly kills: NodeJS.Signals[];
  /** Marks the synchronous exit fact without dispatching the async exit event. */
  reapWithoutEvent(): void;
  settle(code: number | null): void;
}

function fakeChild(pid: number | undefined, launcherDiagnostics = false): FakeChild {
  const emitter = new EventEmitter();
  const kills: NodeJS.Signals[] = [];
  let reaped = false;
  return {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    ...(launcherDiagnostics ? { launcherDiagnostics: new PassThrough() } : {}),
    emitter,
    kills,
    settled: (): boolean => reaped,
    kill: (signal): boolean => {
      kills.push(signal);
      return true;
    },
    onExit: (listener): void => {
      emitter.once("exit", listener);
    },
    onError: (listener): void => {
      emitter.once("error", listener);
    },
    reapWithoutEvent: (): void => {
      reaped = true;
    },
    settle: (code): void => {
      reaped = true;
      emitter.emit("exit", code);
    },
  };
}

interface Fixture {
  readonly runtimeRoot: string;
  readonly executable: string;
  readonly cwd: string;
  readonly outside: string;
}

function stageFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-dev-lane-backend-")));
  roots.push(root);
  const runtimeRoot = join(root, "payload");
  mkdirSync(join(runtimeRoot, "bin"), { recursive: true, mode: 0o700 });
  const executable = join(runtimeRoot, "bin", "opencode");
  writeFileSync(executable, "#!/bin/sh\nexit 0\n");
  chmodSync(executable, 0o755);
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const outside = join(root, "outside");
  writeFileSync(outside, "#!/bin/sh\nexit 0\n");
  chmodSync(outside, 0o755);
  return { runtimeRoot, executable, cwd, outside };
}

function gatewayConfinement(): ReturnType<typeof createRuntimeGatewayConfinement> {
  return createRuntimeGatewayConfinement({
    gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
    runId: "run-2475",
    treeBindingId: "f".repeat(64),
    envelopeDigest: "a".repeat(64),
    runtimeArtifactDigest: "b".repeat(64),
    modelProfileDigest: "c".repeat(64),
  });
}

// The production macOS profile: the native workspace policy, whose run gets a sandbox member.
function nativeConfinement(
  fixture: Fixture,
  runId = "run-2475",
): ReturnType<typeof createRuntimeGatewayConfinement> {
  const privateStateRoot = join(dirname(fixture.cwd), "state");
  mkdirSync(privateStateRoot, { recursive: true, mode: 0o700 });
  return createRuntimeGatewayConfinement({
    gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
    runId,
    treeBindingId: "f".repeat(64),
    envelopeDigest: "a".repeat(64),
    runtimeArtifactDigest: "b".repeat(64),
    modelProfileDigest: "c".repeat(64),
    profile: "keiko-native",
    filesystem: {
      workspaceRoot: fixture.cwd,
      workspaceAccess: "read-write",
      privateStateRoot,
      runtimeReadRoot: fixture.runtimeRoot,
    },
  });
}

/** The live processes whose command line carries `marker`, read from outside any sandbox. */
function processesCarrying(marker: string): readonly number[] {
  const listing = spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return listing.stdout
    .split("\n")
    .filter((line) => line.includes(marker))
    .map((line) => Number.parseInt(line.trim(), 10));
}

async function holderRetainsZombie(
  readTable: ProcessTableReader,
  holderPid: number | undefined,
  zombiePid: number,
): Promise<boolean> {
  const { records } = await readTable();
  const holder = records.find(({ pid, zombie }) => pid === holderPid && !zombie);
  return (
    holder !== undefined &&
    records.some(
      ({ pid, zombie, parentUniqueId }) =>
        pid === zombiePid && zombie && parentUniqueId === holder.uniqueId,
    )
  );
}

interface NativeProcessObservation {
  readonly before: ProcessTable;
  readonly after: ProcessTable;
  readonly queriedPids: ReadonlySet<number>;
  readonly members: readonly SandboxMember[];
}

function livingIdentitiesAreStable(before: ProcessTable, after: ProcessTable): boolean {
  const worker = before.records.find(({ pid, zombie }) => pid === process.pid && !zombie);
  const living = new Set(
    after.records.filter(({ zombie }) => !zombie).map(({ uniqueId }) => uniqueId),
  );
  if (worker === undefined || !living.has(worker.uniqueId)) return false;
  // The reader itself finishes after returning its table. It was launched by this worker,
  // outside the already-exited runtime, and its original parent identity remains present.
  return before.records.every(
    (row) => row.zombie || living.has(row.uniqueId) || row.parentUniqueId === worker.uniqueId,
  );
}

async function observeQuietNativeWindow(
  readTable: ProcessTableReader,
  membership: SandboxMembership,
): Promise<NativeProcessObservation | undefined> {
  const before = await readTable();
  if (before.goneCount !== 0 || before.unidentifiedCount !== 0 || before.lateCount !== 0)
    return undefined;
  const pids = before.records.filter(({ zombie }) => !zombie).map(({ pid }) => pid);
  const members = await membership.members(pids);
  const after = await readTable();
  if (!livingIdentitiesAreStable(before, after)) return undefined;
  return { before, after, queriedPids: new Set(pids), members };
}

function trackEmptyNativeFixture(options: DescendantTrackerOptions): RuntimeDescendantTracker {
  const { membership, readTable } = options;
  if (membership === undefined) throw new Error("Missing native membership for the empty fixture.");
  let observation: NativeProcessObservation | undefined;
  let observedOnce = false;
  return new RuntimeDescendantTracker({
    ...options,
    membership: {
      self: () => membership.self(),
      occupied: () => membership.occupied(),
      close: (): void => {
        membership.close();
      },
      killAll: () => membership.killAll(),
      members: (pids): Promise<readonly SandboxMember[]> => {
        if (observation === undefined) return membership.members(pids);
        const { queriedPids, members } = observation;
        if (pids.some((pid) => !queriedPids.has(pid)))
          throw new Error("Native sweep requested a process absent from the observed table.");
        return Promise.resolve(members.filter(({ pid }) => pids.includes(pid)));
      },
    },
    readTable: async (): Promise<ProcessTable> => {
      if (observedOnce) {
        const after = observation?.after;
        observation = undefined;
        return after ?? readTable();
      }
      observedOnce = true;
      // Wait for the fixture's input, not a successful outcome. Replay unmodified kernel
      // tables and the actual membership answer between them into the one empty-run sweep.
      await expect
        .poll(
          async () => {
            observation = await observeQuietNativeWindow(readTable, membership);
            return observation !== undefined;
          },
          { timeout: 8_000 },
        )
        .toBe(true);
      if (observation === undefined) throw new Error("Missing native process observation.");
      return observation.before;
    },
  });
}

function expectNativeZombieSweep(
  swept: ServerLogEvent | undefined,
  kind: "empty" | "detached",
): void {
  if (swept === undefined) throw new Error("Missing native descendant sweep.");
  const event = expectActivityLogProof(
    "coding-runtime.descendants.swept.emitted-line",
    formatActivityLogProofLine(swept),
  );
  const rounds = Number(event.roundCount);
  expect(Number(event.identityProofCount), kind).toBeGreaterThanOrEqual(1);
  if (kind === "empty") {
    expect(event, kind).toMatchObject({
      outcome: "clean",
      roundCount: 0,
      memberCount: 0,
    });
    return;
  }
  expect(event, kind).toMatchObject({ outcome: "reaped" });
  expect(rounds, kind).toBeGreaterThan(0);
}

function launchRequest(fixture: Fixture, executable?: string): RuntimeSupervisorLaunchRequest {
  return {
    runId: "run-2475",
    recoveryHandle: "0".repeat(32),
    treeBindingId: "f".repeat(64),
    executable: executable ?? fixture.executable,
    args: ["serve"],
    cwd: fixture.cwd,
    env: { OPENCODE_DISABLE_PROJECT_CONFIG: "true" },
    qualification: { ...IDENTITY, releaseReceipt: `sha256:${"0".repeat(64)}` },
    launchProfile: CLOSED_RUNTIME_LAUNCH_PROFILE,
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    authorityEnvelopeDigest: "e".repeat(64),
    egressPolicy: {
      kind: "loopback-only",
      reviewedEgressReceipt: `sha256:${"d".repeat(64)}`,
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const MIB = 1024 * 1024;

interface NativeResourceFixture {
  readonly backend: RuntimeProcessBackend;
  readonly tree: RuntimeProcessTree;
  readonly output: () => string;
  readonly exit: Promise<number | null>;
}

function startNativeResourceFixture(
  runId: string,
  program: string,
  resourceLimits: { readonly maxResidentBytes: number; readonly maxProcesses: number },
): NativeResourceFixture {
  const fixture = stageFixture();
  writeFileSync(fixture.executable, `#!/bin/sh\nexec /usr/bin/perl -e '${program}'\n`);
  const options = {
    identity: IDENTITY,
    runtimeRoot: fixture.runtimeRoot,
    gatewayConfinement: nativeConfinement(fixture, runId),
    resourceLimits,
  };
  const backend = createDevLaneRuntimeProcessBackend(options);
  const tree = backend.spawnOwnedTree({
    ...launchRequest(fixture),
    runId,
    parentLifetime: "stdin-eof",
  });
  let output = "";
  tree.stdout.on("data", (value: Buffer) => {
    output += value.toString("utf8");
  });
  const exit = new Promise<number | null>((resolve): void => {
    tree.onTreeExit(resolve);
  });
  return { backend, tree, output: () => output, exit };
}

function reapNativeResourceFixture(fixture: NativeResourceFixture): Promise<boolean> {
  fixture.backend.signalTree(fixture.tree, "force");
  return fixture.backend.waitForCompleteTreeExit(fixture.tree, 10_000);
}

describe("real Seatbelt run resource limits", () => {
  it.skipIf(currentPlatform() !== "darwin" || !probeBackends().seatbelt).each([
    {
      reason: "native-memory-bound",
      // Both processes hold a private 64 MiB after the fork. The run-wide 100 MiB limit is
      // above either process's allocation and below what they hold together.
      program:
        '$| = 1; defined(my $child = fork()) or die; my $buffer = "m" x (64 * 1024 * 1024); print "ready\n"; while (<STDIN>) {}',
      resourceLimits: { maxResidentBytes: 100 * MIB, maxProcesses: 1_024 },
    },
    {
      reason: "native-process-bound",
      program: '$| = 1; defined(my $child = fork()) or die; print "ready\n"; while (<STDIN>) {}',
      resourceLimits: { maxResidentBytes: 1_024 * MIB, maxProcesses: 1 },
    },
  ] as const)(
    "reports $reason, reaps that tree, and allows a concurrent peer to complete",
    async ({ reason, program, resourceLimits }) => {
      const peer = startNativeResourceFixture(
        "native-resource-peer",
        '$| = 1; print "ready\n"; while (<STDIN>) {}',
        resourceLimits,
      );
      try {
        await expect.poll(peer.output).toContain("ready");
        const exhausted = startNativeResourceFixture(
          "native-resource-outlier",
          program,
          resourceLimits,
        );
        try {
          await expect.poll(exhausted.output).toContain("ready");
          await expect
            .poll(() => exhausted.tree.resourceLimitReason?.(), { timeout: 8_000 })
            .toBe(reason);
          await expect(
            exhausted.backend.waitForCompleteTreeExit(exhausted.tree, 10_000),
          ).resolves.toBe(true);
          await expect(exhausted.exit).resolves.toBeNull();
          expect(peer.tree.resourceLimitReason?.()).toBeUndefined();
          peer.backend.signalTree(peer.tree, "graceful");
          await expect(peer.backend.waitForCompleteTreeExit(peer.tree, 10_000)).resolves.toBe(true);
          await expect(peer.exit).resolves.toBe(0);
        } finally {
          await reapNativeResourceFixture(exhausted);
        }
      } finally {
        await reapNativeResourceFixture(peer);
      }
    },
    30_000,
  );
});

describe("dev-lane runtime process backend", () => {
  it("enforces the exact gateway and executable policy through supervisor preparation", () => {
    const fixture = stageFixture();
    const activityLog = createBufferedServerLogSink();
    const spawn = vi.fn<DevLaneRuntimeSpawn>(() => fakeChild(4711));
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      runtimeRoot: fixture.runtimeRoot,
      gatewayConfinement: gatewayConfinement(),
      activityLog,
      spawnRuntime: spawn,
    });
    const request = launchRequest(fixture);
    const supervisor = createRuntimeProcessSupervisor({
      backend,
      qualifications: [request.qualification],
      planSandbox: (sandboxRequest): ReturnType<typeof planLongLivedRuntimeSandbox> =>
        planLongLivedRuntimeSandbox(
          sandboxRequest,
          { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
          "darwin",
        ),
    });

    expect(supervisor.spawnOwnedTree(request).ok).toBe(true);
    const profile = spawn.mock.calls[0]?.[1][1];
    expect(profile).toContain('(remote tcp4 "localhost:1983")');
    expect(profile).toContain("(deny process-exec)");
    expect(profile).not.toContain('(remote ip "localhost:*")');
    expect(activityLog.events).toContainEqual(
      expect.objectContaining({ op: "runtime.confinement.spawned", correlationId: request.runId }),
    );
  });

  // #3897 lab (T7): the agent's shell answered "command not found: npm" because the child saw only
  // the attested Git directory. Customer 1.3.4: a managed Mac whose only Git is Xcode's, under the
  // admin-writable /Applications, refused every native run at Git attestation. The native profile
  // has no exec allowlist, so it attests no Git and keeps the launcher's PATH; the gateway profile
  // still sees the attested Git alone and fails closed without one.
  it("starts a native-profile child with the launcher's PATH and no Git attestation", (context) => {
    skipSeatbeltRootsOnWindowsHost(context);
    const fixture = stageFixture();
    const privateStateRoot = join(dirname(fixture.cwd), "state", "run-2475");
    mkdirSync(privateStateRoot, { recursive: true, mode: 0o700 });
    const nativePolicy = createRuntimeGatewayConfinement({
      gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
      runId: "run-2475",
      treeBindingId: "f".repeat(64),
      envelopeDigest: "a".repeat(64),
      runtimeArtifactDigest: "b".repeat(64),
      modelProfileDigest: "c".repeat(64),
      profile: "keiko-native",
      filesystem: {
        workspaceRoot: fixture.cwd,
        workspaceAccess: "read-write",
        privateStateRoot,
        runtimeReadRoot: fixture.runtimeRoot,
      },
    });
    const request = {
      ...launchRequest(fixture),
      env: { PATH: "/opt/toolchain/bin:/usr/bin", OPENCODE_DISABLE_PROJECT_CONFIG: "true" },
    };
    const unattestable = vi.fn((): typeof TEST_GIT => {
      throw new Error("darwin-git-ancestor-writable");
    });
    const launch = (
      policy: ReturnType<typeof gatewayConfinement>,
      resolveGitExecutable: () => typeof TEST_GIT,
    ): {
      readonly spawn: ReturnType<typeof vi.fn<DevLaneRuntimeSpawn>>;
      readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
      readonly result: RuntimeSupervisorSpawnResult;
    } => {
      const spawn = vi.fn<DevLaneRuntimeSpawn>(() => fakeChild(4711));
      const activityLog = createBufferedServerLogSink();
      const supervisor = createRuntimeProcessSupervisor({
        backend: createDevLaneRuntimeProcessBackend({
          identity: IDENTITY,
          runtimeRoot: fixture.runtimeRoot,
          gatewayConfinement: policy,
          activityLog,
          spawnRuntime: spawn,
          resolveGitExecutable,
        }),
        qualifications: [request.qualification],
        planSandbox: (sandboxRequest): ReturnType<typeof planLongLivedRuntimeSandbox> =>
          planLongLivedRuntimeSandbox(
            sandboxRequest,
            { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
            "darwin",
          ),
      });
      return { spawn, activityLog, result: supervisor.spawnOwnedTree(request) };
    };

    const native = launch(nativePolicy, unattestable);
    expect(native.result).toMatchObject({ ok: true });
    expect(unattestable).not.toHaveBeenCalled();
    expect(native.spawn.mock.calls[0]?.[2].env.PATH).toBe("/opt/toolchain/bin:/usr/bin");
    expect(
      native.activityLog.events.filter((event) => event.op === "runtime.confinement.failed"),
    ).toEqual([]);
    expect(
      native.activityLog.events.find((event) => event.op === "runtime.confinement.spawned")?.extra,
    ).toMatchObject({ profile: "keiko-native", childExecutablePolicy: "toolchain-inherited" });

    const gateway = launch(gatewayConfinement(), () => TEST_GIT);
    expect(gateway.result).toMatchObject({ ok: true });
    expect(gateway.spawn.mock.calls[0]?.[2].env.PATH).toBe(dirname(TEST_GIT.path));

    const refused = launch(gatewayConfinement(), unattestable);
    expect(refused.result).toMatchObject({ ok: false });
    expect(unattestable).toHaveBeenCalledOnce();
    expect(refused.spawn).not.toHaveBeenCalled();
    expect(refused.activityLog.events).toContainEqual(
      expect.objectContaining({
        op: "runtime.confinement.failed",
        extra: expect.objectContaining({ launchPhase: "git-attestation" }) as unknown,
      }),
    );
  });

  it("does not mistake a live child's error event for a completed process tree", async () => {
    const fixture = stageFixture();
    const child = fakeChild(4711);
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      runtimeRoot: fixture.runtimeRoot,
      gatewayConfinement: gatewayConfinement(),
      spawnRuntime: () => child,
    });
    const tree = backend.spawnOwnedTree(launchRequest(fixture));
    child.emitter.emit("error", new Error("failed signal"));
    await expect(backend.reconcileTreeExit(tree)).resolves.toBe(false);
    child.settle(0);
    await expect(backend.reconcileTreeExit(tree)).resolves.toBe(true);
  });

  it.each(["runId", "treeBindingId"] as const)(
    "rejects %s drift before spawn with body-free evidence",
    (key) => {
      const fixture = stageFixture();
      const activityLog = createBufferedServerLogSink();
      let spawns = 0;
      const backend = createDevLaneRuntimeProcessBackend({
        identity: IDENTITY,
        runtimeRoot: fixture.runtimeRoot,
        gatewayConfinement: gatewayConfinement(),
        activityLog,
        spawnRuntime: () => {
          spawns += 1;
          return fakeChild(4711);
        },
      });
      const request = { ...launchRequest(fixture), [key]: "different" };
      expect(() => backend.spawnOwnedTree(request)).toThrow("runtime-gateway-confinement-drift");
      expect(spawns).toBe(0);
      expect(activityLog.events).toContainEqual(
        expect.objectContaining({
          op: "runtime.confinement.failed",
          correlationId: request.runId,
          errorKind: "conflict",
        }),
      );
      const confinementFailedLine = activityLog.events.find(
        (event) => event.op === "runtime.confinement.failed",
      );
      if (confinementFailedLine === undefined) throw new Error("expected confinement.failed line");
      const persistedConfinementFailure = expectActivityLogProof(
        "runtime.confinement.failed.emitted-line",
        formatActivityLogProofLine(confinementFailedLine),
      );
      expect(persistedConfinementFailure).toMatchObject({
        op: "runtime.confinement.failed",
        correlationId: request.runId,
        errorKind: "conflict",
      });
      expect(JSON.stringify(activityLog.events)).not.toContain(fixture.runtimeRoot);
    },
  );

  it("refuses a missing gateway confinement before spawning a sidecar (#2951)", () => {
    const fixture = stageFixture();
    const activityLog = createBufferedServerLogSink();
    let spawns = 0;
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      runtimeRoot: fixture.runtimeRoot,
      activityLog,
      spawnRuntime: () => {
        spawns += 1;
        return fakeChild(4711);
      },
      killProcessGroup: () => undefined,
    });
    expect(() => backend.spawnOwnedTree(launchRequest(fixture))).toThrow(
      "runtime-gateway-confinement-required",
    );
    expect(Array.isArray(activityLog.events[0]?.extra?.frames)).toBe(true);
    expect(Array.isArray(activityLog.events[0]?.extra?.causeChain)).toBe(true);
    expect(spawns).toBe(0);
  });

  it("retains the leased stdin through the existing owned tree and records its lifetime", () => {
    const fixture = stageFixture();
    const stdin = new PassThrough();
    const child = { ...fakeChild(4711), stdin };
    const spawned: Parameters<DevLaneRuntimeSpawn>[] = [];
    const activityLog = createBufferedServerLogSink();
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      runtimeRoot: fixture.runtimeRoot,
      gatewayConfinement: gatewayConfinement(),
      activityLog,
      spawnRuntime: (...args) => {
        spawned.push(args);
        return child;
      },
    });
    const tree = backend.spawnOwnedTree({
      ...launchRequest(fixture),
      args: ["serve", "--stdio"],
      parentLifetime: "stdin-eof",
    });
    expect(backend.supportsStdinLifetime).toBe(true);
    expect(spawned[0]?.[2]).toMatchObject({ parentLifetime: "stdin-eof" });
    expect(stdin.destroyed).toBe(false);
    expect(stdin.writableEnded).toBe(false);
    expect(tree).not.toHaveProperty("stdin");
    const event = activityLog.events.find((record) => record.op === "runtime.confinement.spawned");
    if (event === undefined) throw new Error("expected native lifetime evidence");
    expect(
      expectActivityLogProof(
        "runtime.confinement.spawned.emitted-line",
        formatActivityLogProofLine(event),
      ),
    ).toMatchObject({ parentLifetime: "stdin-eof", correlationId: "run-2475" });
    child.settle(0);
  });

  it.each(["missing", "ended", "destroyed", "non-writable"] as const)(
    "refuses a requested stdin lease with a %s pipe and terminates the unowned child",
    (state) => {
      const fixture = stageFixture();
      const stdin = new PassThrough();
      if (state === "ended") stdin.end();
      if (state === "destroyed") stdin.destroy();
      if (state === "non-writable") Object.defineProperty(stdin, "writable", { value: false });
      const child = { ...fakeChild(4711), ...(state === "missing" ? {} : { stdin }) };
      const kills: NodeJS.Signals[] = [];
      const activityLog = createBufferedServerLogSink();
      const backend = createDevLaneRuntimeProcessBackend({
        identity: IDENTITY,
        runtimeRoot: fixture.runtimeRoot,
        gatewayConfinement: gatewayConfinement(),
        activityLog,
        spawnRuntime: () => child,
        killProcessGroup: (_pid, signal) => {
          kills.push(signal);
        },
      });
      expect(() =>
        backend.spawnOwnedTree({
          ...launchRequest(fixture),
          args: ["serve", "--stdio"],
          parentLifetime: "stdin-eof",
        }),
      ).toThrow("runtime-stdin-lifetime-unavailable");
      expect(kills).toEqual(["SIGKILL"]);
      expect(activityLog.events.some((event) => event.op === "runtime.confinement.spawned")).toBe(
        false,
      );
      expect(activityLog.events[0]?.extra).toMatchObject({ launchPhase: "tree-ownership" });
    },
  );

  it("kills the unowned child and listens for its errors when launch evidence cannot be written", () => {
    const fixture = stageFixture();
    const child = fakeChild(4711);
    const kills: [number, NodeJS.Signals][] = [];
    const sink = createBufferedServerLogSink();
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      runtimeRoot: fixture.runtimeRoot,
      gatewayConfinement: gatewayConfinement(),
      activityLog: {
        write: (event) => {
          if (event.op === "runtime.confinement.spawned") throw new Error("sink-unavailable");
          sink.write(event);
        },
      },
      spawnRuntime: () => child,
      killProcessGroup: (pid, signal) => {
        kills.push([pid, signal]);
      },
    });

    expect(() => backend.spawnOwnedTree(launchRequest(fixture))).toThrow("sink-unavailable");
    expect(kills).toEqual([[4711, "SIGKILL"]]);
    expect(child.emitter.listenerCount("error")).toBeGreaterThan(0);
    expect(sink.events.some((event) => event.op === "runtime.confinement.failed")).toBe(true);
  });

  it("does not await a stalled descendant sweep forever when it reconciles an exited tree", async () => {
    vi.useFakeTimers();
    try {
      const fixture = stageFixture();
      const child = fakeChild(4711);
      const backend = createDevLaneRuntimeProcessBackend({
        identity: IDENTITY,
        runtimeRoot: fixture.runtimeRoot,
        gatewayConfinement: gatewayConfinement(),
        spawnRuntime: () => child,
        killProcessGroup: () => undefined,
        trackDescendants: (options) =>
          new RuntimeDescendantTracker({
            ...options,
            membership: {
              self: (): Promise<SandboxMemberSelf> => new Promise(() => undefined),
              occupied: (): Promise<boolean> => Promise.resolve(true),
              members: (): Promise<readonly SandboxMember[]> => Promise.resolve([]),
              killAll: (): Promise<void> => Promise.resolve(),
              close: (): void => undefined,
            },
          }),
      });
      const tree = backend.spawnOwnedTree(launchRequest(fixture));
      child.settle(0);
      let result: boolean | undefined;
      void backend.reconcileTreeExit(tree).then((ended) => {
        result = ended;
      });
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(result).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands a failed descendant sweep to the caller instead of leaving it unhandled", async () => {
    const fixture = stageFixture();
    const child = fakeChild(4712);
    const failure = new Error("descendant-sweep-failed");
    // One sweep per tree, as the tracker memoizes it: the exit starts it, the reap awaits it.
    const swept = Promise.reject(failure);
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      runtimeRoot: fixture.runtimeRoot,
      gatewayConfinement: gatewayConfinement(),
      spawnRuntime: () => child,
      killProcessGroup: () => undefined,
      trackDescendants: (options) =>
        Object.assign(
          new RuntimeDescendantTracker({
            ...options,
            membership: {
              self: (): Promise<SandboxMemberSelf> => new Promise(() => undefined),
              occupied: (): Promise<boolean> => Promise.resolve(true),
              members: (): Promise<readonly SandboxMember[]> => Promise.resolve([]),
              killAll: (): Promise<void> => Promise.resolve(),
              close: (): void => undefined,
            },
          }),
          { sweep: (): Promise<never> => swept },
        ),
    });
    const tree = backend.spawnOwnedTree(launchRequest(fixture));
    child.settle(0);

    await expect(backend.reconcileTreeExit(tree)).rejects.toBe(failure);
  });

  it("records stdin port errors without pretending that the live child was reaped", async () => {
    const fixture = stageFixture();
    const stdin = new PassThrough();
    const child = { ...fakeChild(4711), stdin };
    const activityLog = createBufferedServerLogSink();
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      runtimeRoot: fixture.runtimeRoot,
      gatewayConfinement: gatewayConfinement(),
      activityLog,
      spawnRuntime: () => child,
    });
    const tree = backend.spawnOwnedTree({
      ...launchRequest(fixture),
      args: ["serve", "--stdio"],
      parentLifetime: "stdin-eof",
    });
    expect(() => stdin.emit("error", new Error("test-only-pipe-error"))).not.toThrow();
    await expect(backend.reconcileTreeExit(tree)).resolves.toBe(false);
    const failure = activityLog.events.find((record) => record.op === "runtime.confinement.failed");
    expect(failure).toMatchObject({ correlationId: "run-2475", errorKind: "internal" });
    expect(Array.isArray(failure?.extra?.frames)).toBe(true);
    expect(Array.isArray(failure?.extra?.causeChain)).toBe(true);
    expect(JSON.stringify(failure)).not.toContain("test-only-pipe-error");
    child.settle(0);
  });

  it.each(["clean", "forced", "nonzero", "pipe-error"] as const)(
    "uses Linux stdin lifetime and refuses uncertain %s reaping at wait and reconciliation",
    async (outcome) => {
      const fixture = stageFixture();
      const stdin = new PassThrough();
      const child = { ...fakeChild(4711, true), stdin };
      const killProcessGroup = vi.fn();
      const backend = createDevLaneRuntimeProcessBackend({
        identity: LINUX_IDENTITY,
        platform: "linux",
        runtimeRoot: fixture.runtimeRoot,
        gatewayConfinement: gatewayConfinement(),
        spawnRuntime: () => child,
        killProcessGroup,
        activityLog: createBufferedServerLogSink(),
        probeAvailability: () => ({
          bubblewrap: true,
          unshare: false,
          seatbelt: false,
          docker: false,
          podman: false,
        }),
      });
      const tree = backend.spawnOwnedTree({
        ...launchRequest(fixture),
        parentLifetime: "stdin-eof",
      });
      expect(backend.supportsStdinLifetime).toBe(true);
      backend.signalTree(tree, "graceful");
      backend.signalTree(tree, "graceful");
      expect(stdin.writableEnded).toBe(true);
      expect(killProcessGroup).not.toHaveBeenCalled();
      if (outcome === "forced") backend.signalTree(tree, "force");
      if (outcome === "pipe-error") stdin.emit("error", new Error("fixture-lease-failed"));
      const waiting = backend.waitForCompleteTreeExit(tree, 100);
      child.settle(outcome === "nonzero" ? 1 : 0);
      expect(await waiting).toBe(outcome === "clean");
      expect(await backend.waitForCompleteTreeExit(tree, 100)).toBe(outcome === "clean");
      expect(await backend.reconcileTreeExit(tree)).toBe(outcome === "clean");
      expect(killProcessGroup).toHaveBeenCalledTimes(outcome === "forced" ? 1 : 0);
    },
  );

  it("refuses a stdin lease when platform and runtime identity disagree", () => {
    const fixture = stageFixture();
    const spawnRuntime = vi.fn(() => fakeChild(4711, true));
    const backend = createDevLaneRuntimeProcessBackend({
      identity: LINUX_IDENTITY,
      platform: "darwin",
      runtimeRoot: fixture.runtimeRoot,
      gatewayConfinement: gatewayConfinement(),
      spawnRuntime,
    });
    expect(backend.supportsStdinLifetime).toBeUndefined();
    expect(() =>
      backend.spawnOwnedTree({
        ...launchRequest(fixture),
        args: ["serve", "--stdio"],
        parentLifetime: "stdin-eof",
      }),
    ).toThrow("runtime-stdin-lifetime-unavailable");
    expect(spawnRuntime).not.toHaveBeenCalled();
  });

  it("observes a pid-less Seatbelt failure before inspecting the membership pipe", () => {
    const fixture = stageFixture();
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
    });
    const child = new EventEmitter();
    refusedProcess.mockReturnValueOnce(child);
    expect(() => backend.spawnOwnedTree(launchRequest(fixture), SANDBOX)).toThrow();
    expect(child.listenerCount("error")).toBeGreaterThan(0);
    child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
  });

  it("spawns a detached child from inside the runtime root and reports its exit", async () => {
    const fixture = stageFixture();
    const spawned: {
      executable: string;
      args: readonly string[];
      options: Parameters<DevLaneRuntimeSpawn>[2];
    }[] = [];
    const child = fakeChild(4711);
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      spawnRuntime: (executable, args, options) => {
        spawned.push({ executable, args, options });
        return child;
      },
      killProcessGroup: () => undefined,
    });
    const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.executable).toBe(SANDBOX.command);
    expect(spawned[0]?.args).toEqual(
      buildRuntimeGatewaySeatbeltCommand(
        gatewayConfinement(),
        fixture.executable,
        ["serve"],
        TEST_GIT.path,
      ).args,
    );
    expect(spawned[0]?.options.detached).toBe(true);
    expect(spawned[0]?.options.shell).toBe(false);
    await expect(backend.reconcileTreeExit(tree)).resolves.toBe(false);
    const wait = backend.waitForCompleteTreeExit(tree, 5_000);
    child.settle(0);
    await expect(wait).resolves.toBe(true);
    await expect(backend.reconcileTreeExit(tree)).resolves.toBe(true);
    let observed: number | null | undefined;
    tree.onTreeExit((code) => {
      observed = code;
    });
    expect(observed).toBe(0);
  });

  // The activity line exposes the bounded child-executable policy without logging either path.
  // #3899 AC2: the original service starts its shell children in their own process groups, so a
  // crashed service's children outlive the group kill unless the recorded descendants are ended.
  describe("macOS descendants of the service", () => {
    function descendantBackend(
      processes: Set<number>,
      keep: (pid: number) => boolean,
      member: boolean,
    ): {
      readonly backend: RuntimeProcessBackend;
      readonly child: FakeChild;
      readonly signals: string[];
      readonly fixture: Fixture;
    } {
      const fixture = stageFixture();
      const child = fakeChild(4711);
      const signals: string[] = [];
      const backend = createDevLaneRuntimeProcessBackend({
        identity: IDENTITY,
        gatewayConfinement: gatewayConfinement(),
        runtimeRoot: fixture.runtimeRoot,
        spawnRuntime: () => child,
        killProcessGroup: () => undefined,
        trackDescendants: (options) => {
          // The kernel's answer for the run's sandbox instance, and its member's broadcast.
          const membership: SandboxMembership | undefined = member
            ? {
                self: () =>
                  Promise.resolve({
                    pid: 4799,
                    uniqueId: "47990",
                    parentPid: options.rootPid,
                    parentUniqueId: "47110",
                  }),
                occupied: () => Promise.resolve(processes.size > 0),
                members: (pids) =>
                  Promise.resolve(
                    pids
                      .filter((pid) => processes.has(pid))
                      .map((pid) => ({ pid, uniqueId: String(pid * 10) })),
                  ),
                killAll: (): Promise<void> => {
                  signals.push("kill-all");
                  for (const pid of [...processes]) if (!keep(pid)) processes.delete(pid);
                  return Promise.resolve();
                },
                close: (): void => undefined,
              }
            : undefined;
          return new RuntimeDescendantTracker({
            ...options,
            ...(membership === undefined ? {} : { membership }),
            // The host's table: the run's processes, forked after the run's root.
            readTable: (): Promise<ProcessTable> =>
              Promise.resolve({
                records: [...processes].map((pid) => ({
                  pid,
                  zombie: false,
                  uniqueId: String(pid * 10),
                  parentUniqueId: "47110",
                })),
                goneCount: 0,
                foreignUserCount: 0,
                unidentifiedCount: 0,
                lateCount: 0,
              }),
            settleMs: 0,
          });
        },
      });
      return { backend, child, signals, fixture };
    }

    async function crash(
      keep: (pid: number) => boolean,
      member = true,
    ): Promise<{ readonly complete: boolean; readonly signals: readonly string[] }> {
      const processes = new Set<number>();
      const { backend, child, signals, fixture } = descendantBackend(processes, keep, member);
      const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
      // The service has crashed; its child lives on under launchd.
      processes.add(4800);
      const wait = backend.waitForCompleteTreeExit(tree, 5_000);
      child.settle(null);
      return { complete: await wait, signals };
    }

    it("ends the processes of a crashed service's sandbox before the tree counts as ended", async () => {
      await expect(crash(() => false)).resolves.toEqual({
        complete: true,
        signals: ["kill-all"],
      });
    });

    it("keeps the tree unproven while a process of the run never ends", async () => {
      const result = await crash(() => true);
      expect(result.complete).toBe(false);
      expect(result.signals).toHaveLength(50);
    });

    // Without the member nothing proves the end, and no host signal may stand in for it.
    it("keeps a tree without a sandbox member unproven and signals nothing", async () => {
      await expect(crash(() => false, false)).resolves.toEqual({
        complete: false,
        signals: [],
      });
    });

    it("never records a Linux tree, whose namespace launcher owns its own descendants", () => {
      const fixture = stageFixture();
      const trackDescendants = vi.fn();
      const backend = createProductionDevLaneRuntimeProcessBackend({
        identity: LINUX_IDENTITY,
        gatewayConfinement: gatewayConfinement(),
        runtimeRoot: fixture.runtimeRoot,
        platform: "linux",
        probeAvailability: () => ({
          bubblewrap: true,
          unshare: true,
          seatbelt: false,
          docker: false,
          podman: false,
        }),
        spawnRuntime: () => fakeChild(4711, true),
        killProcessGroup: () => undefined,
        trackDescendants,
      });
      backend.spawnOwnedTree({
        ...launchRequest(fixture),
        qualification: { ...LINUX_IDENTITY, releaseReceipt: `sha256:${"0".repeat(64)}` },
      });
      expect(trackDescendants).not.toHaveBeenCalled();
    });
  });

  it("records the runtime-and-attested-git executable boundary (#3390)", () => {
    const fixture = stageFixture();
    const activityLog = createBufferedServerLogSink();
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      activityLog,
      spawnRuntime: () => fakeChild(4711),
      killProcessGroup: () => undefined,
    });
    backend.spawnOwnedTree(launchRequest(fixture));
    expect(activityLog.events).toContainEqual(
      expect.objectContaining({
        category: "process",
        op: "runtime.confinement.spawned",
        correlationId: "run-2475",
        extra: expect.objectContaining({
          profile: "keiko-gateway",
          childExecutablePolicy: "runtime-and-attested-git-only",
          childExecutableDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) as string,
        }) as unknown,
      }),
    );
    const spawnedLine = activityLog.events.find(
      (event) => event.op === "runtime.confinement.spawned",
    );
    if (spawnedLine === undefined) throw new Error("expected confinement.spawned line");
    expect(
      expectActivityLogProof(
        "runtime.confinement.spawned.emitted-line",
        formatActivityLogProofLine(spawnedLine),
      ),
    ).toMatchObject({
      profile: "keiko-gateway",
      childExecutablePolicy: "runtime-and-attested-git-only",
    });
  });

  it("routes Linux production launches through the namespace gateway without resolving macOS Git", () => {
    const fixture = stageFixture();
    const activityLog = createBufferedServerLogSink();
    const spawned: Parameters<DevLaneRuntimeSpawn>[] = [];
    const resolveGitExecutable = vi.fn(() => {
      throw new Error("darwin-git-must-not-be-resolved");
    });
    const backend = createProductionDevLaneRuntimeProcessBackend({
      identity: LINUX_IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      activityLog,
      platform: "linux",
      probeAvailability: () => ({
        bubblewrap: true,
        unshare: true,
        seatbelt: false,
        docker: false,
        podman: false,
      }),
      resolveGitExecutable,
      spawnRuntime: (...args) => {
        spawned.push(args);
        return fakeChild(4711, true);
      },
      killProcessGroup: () => undefined,
    });

    backend.spawnOwnedTree({
      ...launchRequest(fixture),
      qualification: {
        ...LINUX_IDENTITY,
        releaseReceipt: `sha256:${"0".repeat(64)}`,
      },
    });

    expect(resolveGitExecutable).not.toHaveBeenCalled();
    expect(spawned[0]?.[0]).toBe(process.execPath);
    expect(spawned[0]?.[1].slice(1, 3)).toEqual(["host", "bubblewrap"]);
    expect(spawned[0]?.[2].env.PATH).toBeUndefined();
    expect(activityLog.events).toContainEqual(
      expect.objectContaining({
        op: "runtime.confinement.spawned",
        correlationId: "run-2475",
        extra: expect.objectContaining({
          backend: "bubblewrap",
          childExecutablePolicy: "namespace-inherited",
        }) as unknown,
      }),
    );
  });

  it("records Linux gateway unavailability and refuses before spawning", () => {
    const fixture = stageFixture();
    const activityLog = createBufferedServerLogSink();
    const spawnRuntime = vi.fn(() => fakeChild(4711, true));
    const backend = createProductionDevLaneRuntimeProcessBackend({
      identity: LINUX_IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      activityLog,
      platform: "linux",
      probeAvailability: () => ({
        bubblewrap: false,
        unshare: false,
        seatbelt: false,
        docker: true,
        podman: true,
      }),
      spawnRuntime,
      killProcessGroup: () => undefined,
    });

    expect(() =>
      backend.spawnOwnedTree({
        ...launchRequest(fixture),
        qualification: {
          ...LINUX_IDENTITY,
          releaseReceipt: `sha256:${"0".repeat(64)}`,
        },
      }),
    ).toThrow("runtime-gateway-confinement-unavailable");
    expect(spawnRuntime).not.toHaveBeenCalled();
    expect(activityLog.events).toContainEqual({
      category: "process",
      level: "info",
      op: "runtime.confinement.unavailable",
      correlationId: "run-2475",
      extra: { ...LINUX_IDENTITY, completeness: "complete", loss: "none" },
    });
    const unavailableLine = activityLog.events.find(
      (event) => event.op === "runtime.confinement.unavailable",
    );
    if (unavailableLine === undefined) throw new Error("expected confinement.unavailable line");
    expect(
      expectActivityLogProof(
        "runtime.confinement.unavailable.emitted-line",
        formatActivityLogProofLine(unavailableLine),
      ),
    ).toMatchObject({ ...LINUX_IDENTITY });
  });

  it("refuses when the injected platform drifts from the backend identity", () => {
    const fixture = stageFixture();
    const spawnRuntime = vi.fn(() => fakeChild(4711, true));
    const backend = createProductionDevLaneRuntimeProcessBackend({
      identity: LINUX_IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      platform: "darwin",
      probeAvailability: () => ({
        bubblewrap: true,
        unshare: true,
        seatbelt: false,
        docker: false,
        podman: false,
      }),
      spawnRuntime,
      killProcessGroup: () => undefined,
    });

    expect(() =>
      backend.spawnOwnedTree({
        ...launchRequest(fixture),
        qualification: {
          ...LINUX_IDENTITY,
          releaseReceipt: `sha256:${"0".repeat(64)}`,
        },
      }),
    ).toThrow("runtime-gateway-platform-identity-drift");
    expect(spawnRuntime).not.toHaveBeenCalled();
  });

  it("refuses executables outside the runtime root and unsafe paths, fail closed", () => {
    const fixture = stageFixture();
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      spawnRuntime: () => fakeChild(1),
      killProcessGroup: () => undefined,
    });
    expect(() =>
      backend.spawnOwnedTree(launchRequest(fixture, fixture.outside), SANDBOX),
    ).toThrow();
    expect(() =>
      backend.spawnOwnedTree(launchRequest(fixture, join(fixture.runtimeRoot, "missing")), SANDBOX),
    ).toThrow();
  });

  it("terminates the whole process group, falling back to the direct child", () => {
    const fixture = stageFixture();
    const groupKills: { pid: number; signal: NodeJS.Signals }[] = [];
    const child = fakeChild(4711);
    let groupKillFails = false;
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      spawnRuntime: () => child,
      killProcessGroup: (pid, signal) => {
        if (groupKillFails) throw new Error("ESRCH");
        groupKills.push({ pid, signal });
      },
    });
    const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
    backend.signalTree(tree, "graceful");
    backend.signalTree(tree, "force");
    expect(groupKills).toEqual([
      { pid: 4711, signal: "SIGTERM" },
      { pid: 4711, signal: "SIGKILL" },
    ]);
    expect(child.kills).toEqual([]);
    groupKillFails = true;
    backend.signalTree(tree, "force");
    expect(child.kills).toEqual(["SIGKILL"]);
    child.settle(null);
    backend.signalTree(tree, "force");
    expect(child.kills).toEqual(["SIGKILL"]);
  });

  // Gitar finding (#2475 review): once the OS has reaped the child its process-group id may be
  // reused; the synchronous exit fact must suppress every signal even before Node dispatches
  // the async exit event.
  it("never signals a group whose leader is already reaped but not yet event-dispatched", () => {
    const fixture = stageFixture();
    const child = fakeChild(4711);
    const groupKills: NodeJS.Signals[] = [];
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      spawnRuntime: () => child,
      killProcessGroup: (_pid, signal) => {
        groupKills.push(signal);
      },
    });
    const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
    child.reapWithoutEvent();
    backend.signalTree(tree, "force");
    backend.signalTree(tree, "graceful");
    expect(groupKills).toEqual([]);
    expect(child.kills).toEqual([]);
  });

  it("signals the direct child when the platform reports no pid", () => {
    const fixture = stageFixture();
    const child = fakeChild(undefined);
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      spawnRuntime: () => child,
      killProcessGroup: () => {
        throw new Error("group-kill-must-not-run");
      },
    });
    const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
    backend.signalTree(tree, "graceful");
    expect(child.kills).toEqual(["SIGTERM"]);
  });

  it("rejects trees it does not own", () => {
    const fixture = stageFixture();
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      spawnRuntime: () => fakeChild(1),
      killProcessGroup: () => undefined,
    });
    const foreign = {
      treeId: "foreign",
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      onTreeExit: (): void => undefined,
    };
    expect(() => {
      backend.signalTree(foreign, "force");
    }).toThrow("dev-lane-runtime-tree-not-owned");
    expect(() => backend.reconcileTreeExit(foreign)).toThrow("dev-lane-runtime-tree-not-owned");
  });

  it("times out honestly when the child never exits", async () => {
    const fixture = stageFixture();
    const child = fakeChild(1);
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: gatewayConfinement(),
      runtimeRoot: fixture.runtimeRoot,
      spawnRuntime: () => child,
      killProcessGroup: () => undefined,
    });
    const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
    await expect(backend.waitForCompleteTreeExit(tree, 10)).resolves.toBe(false);
  });

  it.skipIf(process.platform !== "darwin")("spawns and reaps a real process group", async () => {
    const fixture = stageFixture();
    const backend = createDevLaneRuntimeProcessBackend({
      identity: IDENTITY,
      gatewayConfinement: nativeConfinement(fixture),
      runtimeRoot: fixture.runtimeRoot,
    });
    const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
    await expect(backend.waitForCompleteTreeExit(tree, 10_000)).resolves.toBe(true);
    await expect(backend.reconcileTreeExit(tree)).resolves.toBe(true);
  });

  // PR #4064 review (#3899 AC2, #3901 AC3), on the real kernel: a process the run detached with
  // `setsid`, outside its workspace, before any sample, is still the run's and is ended; a process
  // started in the workspace from outside the run is never signalled.
  it.skipIf(process.platform !== "darwin")(
    "ends a detached process of the run and never one started beside it",
    async () => {
      const fixture = stageFixture();
      const marker = `3901.${String(process.pid)}`;
      writeFileSync(
        fixture.executable,
        `#!/bin/sh\n/usr/bin/perl -e 'use POSIX; if (fork() == 0) { POSIX::setsid(); chdir "/"; exec "/bin/sleep", "${marker}1" } sleep 1'\nexit 0\n`,
      );
      const foreign = spawn("/bin/sleep", [`${marker}2`], {
        cwd: fixture.cwd,
        detached: true,
        stdio: "ignore",
      });
      foreign.unref();
      try {
        const sink = createBufferedServerLogSink();
        const backend = createDevLaneRuntimeProcessBackend({
          identity: IDENTITY,
          gatewayConfinement: nativeConfinement(fixture),
          runtimeRoot: fixture.runtimeRoot,
          activityLog: sink,
        });
        const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
        await expect(backend.waitForCompleteTreeExit(tree, 15_000)).resolves.toBe(true);
        expect(processesCarrying(`${marker}1`)).toEqual([]);
        expect(processesCarrying(`${marker}2`)).toEqual([foreign.pid]);
        const swept = sink.events.find((event) => event.op === "coding-runtime.descendants.swept");
        expect(swept?.extra).toMatchObject({ outcome: "reaped", roundCount: 1 });
      } finally {
        foreign.kill("SIGKILL");
      }
    },
    30_000,
  );

  // PR #4064 review (4371619368, 4371860462), on the real kernel: a detached process of the run keeps
  // forking a child and exiting, so its PID changes all the time, the pattern that defeated process
  // listings. The kernel's broadcast reaches whatever process of the run exists, and the end is the
  // kernel's answer that none does.
  it.skipIf(process.platform !== "darwin")(
    "ends a run whose detached process keeps forking and exiting",
    async () => {
      const fixture = stageFixture();
      const marker = `3899.${String(process.pid)}`;
      writeFileSync(
        fixture.executable,
        `#!/bin/sh\n/usr/bin/perl -e 'use POSIX; if (fork() == 0) { POSIX::setsid(); for (1..500) { select(undef, undef, undef, 0.02); exit 0 if fork() } exec "/bin/sleep", "${marker}7" } # ${marker}7'\nexit 0\n`,
      );
      const sink = createBufferedServerLogSink();
      const backend = createDevLaneRuntimeProcessBackend({
        identity: IDENTITY,
        gatewayConfinement: nativeConfinement(fixture),
        runtimeRoot: fixture.runtimeRoot,
        activityLog: sink,
      });
      try {
        const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
        await expect(backend.waitForCompleteTreeExit(tree, 20_000)).resolves.toBe(true);
        expect(processesCarrying(`${marker}7`)).toEqual([]);
        const swept = sink.events.find((event) => event.op === "coding-runtime.descendants.swept");
        expect(swept?.extra).toMatchObject({ outcome: "reaped" });
        expect(Number(swept?.extra?.roundCount)).toBeGreaterThanOrEqual(1);
      } finally {
        for (const pid of processesCarrying(`${marker}7`)) process.kill(pid, "SIGKILL");
      }
    },
    40_000,
  );

  // PR #4064 review (4372402175, 4373090489), on the real kernel: a parent outside every sandbox
  // holds an exited child unreaped for the whole sweep. XNU counts that zombie in the member's
  // broadcast check, so the sweep proves the end by kernel identity. The empty fixture must settle
  // clean without a broadcast; the fixture with a detached process must reap it.
  it.skipIf(process.platform !== "darwin")(
    "proves a run's end while an unrelated zombie of the same user exists",
    async () => {
      const holder = spawn(
        "/usr/bin/perl",
        ["-e", '$| = 1; my $c = fork(); if ($c == 0) { exit 0 } print "$c\\n"; sleep 60'],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      const marker = `3901.${String(process.pid)}`;
      try {
        const zombie = await new Promise<number>((resolve) => {
          holder.stdout.once("data", (chunk: Buffer) => {
            resolve(Number(chunk.toString().trim()));
          });
        });
        const readProcessTable = darwinProcessTableReader(promisify(execFile));
        const outsideZombieIsPresent = (): Promise<boolean> =>
          holderRetainsZombie(readProcessTable, holder.pid, zombie);
        await expect.poll(outsideZombieIsPresent, { timeout: 10_000 }).toBe(true);
        for (const [script, kind] of [
          ["#!/bin/sh\nexit 0\n", "empty"],
          [
            `#!/bin/sh\n/usr/bin/perl -e 'use POSIX; if (fork() == 0) { POSIX::setsid(); exec "/bin/sleep", "${marker}9" } exit 0'\nexit 0\n`,
            "detached",
          ],
        ] as const) {
          const fixture = stageFixture();
          writeFileSync(fixture.executable, script);
          const sink = createBufferedServerLogSink();
          const backend = createDevLaneRuntimeProcessBackend({
            identity: IDENTITY,
            gatewayConfinement: nativeConfinement(fixture),
            runtimeRoot: fixture.runtimeRoot,
            activityLog: sink,
            ...(kind === "empty" ? { trackDescendants: trackEmptyNativeFixture } : {}),
          });
          const tree = backend.spawnOwnedTree(launchRequest(fixture), SANDBOX);
          await expect(backend.waitForCompleteTreeExit(tree, 20_000), kind).resolves.toBe(true);
          const swept = sink.events.find(
            (event) => event.op === "coding-runtime.descendants.swept",
          );
          expectNativeZombieSweep(swept, kind);
          expect(processesCarrying(`${marker}9`)).toEqual([]);
          await expect(outsideZombieIsPresent(), kind).resolves.toBe(true);
        }
      } finally {
        holder.kill("SIGKILL");
        for (const pid of processesCarrying(`${marker}9`)) process.kill(pid, "SIGKILL");
      }
    },
    60_000,
  );
});

// LIVE OS-level proof through the production backend (#2951). runtime-gateway.test.ts proves the
// wrapper builder in isolation; this proves createDevLaneRuntimeProcessBackend's real
// spawnOwnedTree path actually applies it when spawning a real process, not only that it exits 0.
// Both destinations are real, listening loopback servers on ephemeral ports -- never the internet.
// It self-skips with a loud, recorded closed reason (never a silent green) off macOS or without
// sandbox-exec on PATH.
// Use the real interpreter installation as the read-only runtime payload. A script shebang
// would require a second executable and be denied before the network probe; copying Homebrew
// Node alone also loses its relative shared-library dependencies. The workspace stays temporary.
function connectProbeScript(): string {
  return [
    "const net = require('net');",
    "const port = parseInt(process.argv[1], 10);",
    "const s = net.connect({ host: '127.0.0.1', port });",
    "s.setTimeout(3000);",
    "s.on('connect', () => { process.stdout.write('CONNECTED'); s.destroy(); process.exit(0); });",
    "s.on('error', () => { process.stdout.write('BLOCKED'); process.exit(3); });",
    "s.on('timeout', () => { process.stdout.write('TIMEOUT'); s.destroy(); process.exit(3); });",
    "",
  ].join("\n");
}

function stageProbeFixture(): Fixture {
  const fixture = stageFixture();
  const executable = realpathSync(process.execPath);
  return { ...fixture, executable, runtimeRoot: dirname(executable) };
}

async function listenEphemeral(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.end());
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("ephemeral-listen-failed"));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

// Waits on the stdout pipe's own "end" (EOF), not the process "exit" event: exit can fire before
// the last buffered chunk is delivered to a listener, which would otherwise race an empty read.
function collectStdout(tree: RuntimeProcessTree): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    tree.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    tree.stdout.on("end", () => {
      resolve(out);
    });
  });
}

describe("real OS-level gateway confinement through the production backend (#2951)", () => {
  const canProveOnThisHost = currentPlatform() === "darwin" && probeBackends().seatbelt;

  it.skipIf(!canProveOnThisHost)(
    "denies a hostile loopback destination while permitting the gateway port via spawnOwnedTree",
    async () => {
      const fixture = stageProbeFixture();
      const gateway = await listenEphemeral();
      const hostile = await listenEphemeral();
      try {
        const backend = createProductionDevLaneRuntimeProcessBackend({
          identity: IDENTITY,
          runtimeRoot: fixture.runtimeRoot,
          gatewayConfinement: createRuntimeGatewayConfinement({
            gatewayUrl: `http://127.0.0.1:${String(gateway.port)}/gateway`,
            runId: "run-2951-os",
            treeBindingId: "f".repeat(64),
            envelopeDigest: "a".repeat(64),
            runtimeArtifactDigest: "b".repeat(64),
            modelProfileDigest: "c".repeat(64),
          }),
        });
        const deniedTree = backend.spawnOwnedTree({
          ...launchRequest(fixture),
          runId: "run-2951-os",
          args: ["-e", connectProbeScript(), String(hostile.port)],
        });
        expect(["BLOCKED", "TIMEOUT"]).toContain(await collectStdout(deniedTree));

        const allowedTree = backend.spawnOwnedTree({
          ...launchRequest(fixture),
          runId: "run-2951-os",
          args: ["-e", connectProbeScript(), String(gateway.port)],
        });
        expect(await collectStdout(allowedTree)).toBe("CONNECTED");
      } finally {
        gateway.server.close();
        hostile.server.close();
      }
    },
    20_000,
  );

  it("records a closed skip reason when the real OS proof cannot run on this host", () => {
    if (canProveOnThisHost) {
      expect(canProveOnThisHost).toBe(true);
      return;
    }
    const reason =
      currentPlatform() !== "darwin"
        ? `non-darwin platform (${currentPlatform()})`
        : "sandbox-exec is not on PATH";
    process.stderr.write(
      `[gateway-confinement-proof] skipped: ${reason}. The real seatbelt OS-level proof runs on ` +
        "macOS hosts only (ADR-0043/ADR-0140 macOS-only scope; Linux/Windows tracked separately).\n",
    );
    expect(canProveOnThisHost).toBe(false);
  });
});
