import { allowUnguardedForTest } from "../test-support/unguarded-choice.js";
import { windowsStartChecks } from "../test-support/qualified-windows-runtime.js";
import {
  answerUnguardedChoice,
  resetUnguardedChoice,
  unguardedRunQuestion,
} from "./unguardedRunChoice.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  probeWindowsProgram,
  releaseAfterWindowsProbe,
  releaseWindowsProgramProbes,
  reopenWindowsProgramProbes,
  forgetWindowsProgramStart,
  rememberWindowsProgramRefusal,
  WINDOWS_PROGRAM_VERDICT_MS,
  windowsStartCheckUnanswered,
} from "./windowsProgramProbe.js";
import {
  forgetWindowsPowerShellForTest,
  resolveWindowsPowerShellExecutable,
  windowsPowerShellHost,
  WINDOWS_PROGRAM_START_MS,
} from "@oscharko-dev/keiko-security";
// #4931 (ADR-0043 D21): application control blocks the per-run supervisor copy on corporate Windows.
// The run must still start, as a plain child process, end its whole tree, and say in its evidence
// and the Activity Log that the process guard was unavailable.
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createRuntimeGatewayConfinement,
  planWindowsGatewayRuntimeSandbox,
} from "@oscharko-dev/keiko-sandbox";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../../tests/support/buffered-server-log.js";
import {
  WINDOWS_SUPERVISOR_LAUNCH_MS,
  createNativeRuntimeProcessBackend,
  type NativeRuntimeHelperProcess,
} from "./nativeRuntimeProcessBackend.js";
import { deferred } from "../_support.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  preparationResults,
  withHelperPreparationFailure,
} from "../test-support/windows-helper-preparation.js";
import {
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
} from "@oscharko-dev/keiko-security";
import { WindowsProcessTable } from "./windowsProcessTable.js";
import { HelperNotCreated } from "./nativeChildCreation.js";
import {
  reconcileInterruptedWindowsRoot,
  WindowsJobObservation,
} from "./windowsRuntimeReconciliation.js";
import * as custody from "./windowsHelperCopyCustody.js";
import {
  createRuntimeProcessSupervisor,
  verifyRuntimeReapReceipt,
  verifyRuntimeRootExitReceipt,
  type RuntimeProcessBackend,
  type RuntimeProcessSupervisor,
  type RuntimeProcessTree,
  type RuntimeSupervisorLaunchRequest,
} from "./runtimeProcessSupervisor.js";
import {
  descendantsOf,
  parseProcessTable,
  probeWindowsHelperLaunch,
  type HelperLaunchProbeOutcome,
  type UnguardedChildProcess,
  type UnguardedProcessEntry,
  type UnguardedProcessHost,
  windowsUnguardedProcessHost,
  WindowsUnguardedRuntimeTree,
} from "./windowsUnguardedRuntime.js";

// What these runs do without the sandbox is their subject; the question before it has its own block.
beforeEach(() => {
  allowUnguardedForTest("run");
});

const createProcess = vi.hoisted(() => vi.fn());
const execute = vi.hoisted(() => vi.fn());
import { defaultServerDiagnosticSink } from "../diagnostics-log.js";
vi.mock("node:fs/promises", async (importOriginal) => {
  const files = await importOriginal<typeof import("node:fs/promises")>();
  return { ...files, rm: vi.fn(files.rm) };
});
vi.mock("node:child_process", async (importOriginal) => {
  const childProcess = await importOriginal<typeof import("node:child_process")>();
  createProcess.mockImplementation(childProcess.spawn);
  return { ...childProcess, execFile: execute, spawn: createProcess };
});

const roots: string[] = [];
afterEach(() => {
  vi.mocked(rm).mockClear();
  execute.mockReset();
  createProcess.mockClear();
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

class FakeChild extends EventEmitter implements UnguardedChildProcess {
  public readonly stopRoot = vi.fn<() => void>();
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public constructor(public readonly pid: number | undefined) {
    super();
  }
  public onExit(listener: (code: number | null) => void): void {
    this.once("exit", listener);
  }
  public onError(listener: () => void): void {
    this.once("error", listener);
  }
}

/** The live parent of processes that are not the run's. */
const MACHINE: UnguardedProcessEntry = { pid: 1, parentPid: 0, createdAt: "1" };

/** A process table the fake operating system changes as kills arrive. */
interface FakeOs {
  host: UnguardedProcessHost;
  child: () => FakeChild;
  table: UnguardedProcessEntry[];
  spawned: { executable: string; args: readonly string[]; cwd: string }[];
  killed: number[];
  listings: () => number;
  /** Replaces the listing; the default reads the live fake table. */
  setListing: (listing: (call: number) => readonly UnguardedProcessEntry[] | undefined) => void;
}

function fakeHost(initial: UnguardedProcessEntry[]): FakeOs {
  const table = [...initial];
  const spawned: { executable: string; args: readonly string[]; cwd: string }[] = [];
  const killed: number[] = [];
  let current: FakeChild | undefined;
  let calls = 0;
  let listing = (_call: number): readonly UnguardedProcessEntry[] | undefined => [...table];
  const remove = (pid: number): void => {
    const index = table.findIndex((entry) => entry.pid === pid);
    if (index >= 0) table.splice(index, 1);
  };
  const host: UnguardedProcessHost = {
    startProcess: (executable, args, options) => {
      spawned.push({ executable, args, cwd: options.cwd });
      current = new FakeChild(100);
      return current;
    },
    killTree: (pid) => {
      // taskkill /T ends the root and the children it can still see; the grandchild 300 had been
      // reparented away and survives, so only the sweep can end it.
      remove(pid);
      remove(200);
      current?.emit("exit", 1);
      return Promise.resolve();
    },
    killProcess: (pid) => {
      killed.push(pid);
      remove(pid);
      return Promise.resolve();
    },
    listProcesses: () => {
      calls += 1;
      return Promise.resolve(listing(calls));
    },
  };
  return {
    host,
    table,
    spawned,
    killed,
    child: () => current ?? new FakeChild(undefined),
    listings: () => calls,
    setListing: (next): void => {
      calls = 0;
      listing = next;
    },
  };
}

function fixture(): { helper: string; runtime: string; workspace: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-unguarded-")));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const workspace = join(root, "workspace");
  for (const path of [runtimeRoot, workspace]) mkdirSync(path);
  const helper = join(root, "keiko-runtime-supervisor.exe");
  const runtime = join(runtimeRoot, "opencode.exe");
  writeFileSync(helper, "helper");
  writeFileSync(runtime, "runtime");
  return { helper, runtime, workspace };
}

function launch(runtime: string, workspace: string): RuntimeSupervisorLaunchRequest {
  return {
    runId: "run-4931",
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

interface WindowsSetup {
  paths: { helper: string; runtime: string; workspace: string };
  request: RuntimeSupervisorLaunchRequest;
  activityLog: BufferedServerLogSink & ServerLogSink;
  spawnHelper: ReturnType<typeof vi.fn>;
  backend: RuntimeProcessBackend;
  supervisor: RuntimeProcessSupervisor;
}

function proofOf(setup: WindowsSetup, op: string): { line: string; level: string | undefined } {
  const event = setup.activityLog.events.find((record) => record.op === op);
  if (event === undefined) throw new Error(`expected ${op}`);
  return { line: formatActivityLogProofLine(event), level: event.level };
}

function windowsSetup(
  outcome: HelperLaunchProbeOutcome | typeof probeWindowsHelperLaunch,
  host?: UnguardedProcessHost,
  productionSpawn = false,
  unavailable?: "missing" | "policy-refused" | "chosen-standalone",
  windowsWorkspaceOnAnotherVolume = false,
): WindowsSetup {
  const paths = fixture();
  const request = launch(paths.runtime, paths.workspace);
  const activityLog = createBufferedServerLogSink();
  const spawnHelper = vi.fn(() => new FakeHelper());
  const probeHelperLaunch = vi.fn(
    typeof outcome === "function"
      ? outcome
      : (): Promise<HelperLaunchProbeOutcome> => Promise.resolve(outcome),
  );
  const backend = createNativeRuntimeProcessBackend({
    helperPath: unavailable ? undefined : paths.helper,
    useWindowsRelayConfinement: true,
    windowsWorkspaceOnAnotherVolume,
    windowsSupervisorUnavailable: unavailable,
    expectedHelperSha256: unavailable
      ? undefined
      : createHash("sha256").update("helper").digest("hex"),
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
    activityLog,
    ...(productionSpawn ? {} : { spawnHelper }),
    probeHelperLaunch,
    unguardedProcessHost: host,
  });
  const supervisor = createRuntimeProcessSupervisor({
    backend,
    qualifications: [request.qualification],
    planSandbox: planWindowsGatewayRuntimeSandbox,
  });
  expect(probeHelperLaunch).not.toHaveBeenCalled();
  return { paths, request, activityLog, spawnHelper, backend, supervisor };
}

const admission = { signal: new AbortController().signal, beforeSpawn: (): void => undefined };

describe("the question before a Windows run without the sandbox", () => {
  beforeEach(resetUnguardedChoice);

  const refusedHelper = (): never => {
    throw new HelperNotCreated(
      Promise.resolve(Object.assign(new Error("spawn EACCES"), { code: "EACCES" })),
    );
  };

  it.each([
    ["discovery says it is missing", "started", "missing", "blocked"],
    ["discovery says policy refused it", "started", "policy-refused", "blocked"],
    ["the start check was refused", "spawn-refused", undefined, "blocked"],
    ["another program answered", "probe-mismatch", undefined, "blocked"],
    ["a program ended without a word", "probe-silent-exit", undefined, "blocked"],
    ["the start check failed", "probe-failed", undefined, "blocked"],
    ["the start check got no answer", "probe-waiting", undefined, "unanswered"],
    ["Windows refused the helper after a good check", "started", undefined, "blocked"],
  ] as const)("starts nothing and asks when %s", async (_case, outcome, unavailable, reason) => {
    const os = fakeHost([]);
    const setup = windowsSetup(outcome, os.host, false, unavailable);
    if (outcome === "started") setup.spawnHelper.mockImplementation(refusedHelper);
    const beforeSpawn = vi.fn();
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
      ...admission,
      beforeSpawn,
    });
    expect(result).toEqual({ ok: false, failureCode: "unprotected-choice-required" });
    expect(os.spawned).toEqual([]);
    expect(unguardedRunQuestion()).toBe(reason);
    const ops = setup.activityLog.events.map((event) => event.op);
    expect(
      setup.activityLog.events.filter((event) => event.op === "runtime.process-guard.choice-asked"),
    ).toMatchObject([{ correlationId: setup.request.runId, extra: { subject: "run", reason } }]);
    // A question is neither a failure of the sandbox nor a run that went on without it.
    expect(ops).not.toContain("runtime.confinement.failed");
    expect(ops).not.toContain("runtime.process-guard.unavailable");
  });

  it("stays closed after a no and starts the next run after a yes", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup("spawn-refused", os.host);
    const start = (): Promise<unknown> =>
      Promise.resolve(setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission));
    await start();
    answerUnguardedChoice({ subject: "run", decision: "decline" }, setup.activityLog);
    await expect(start()).resolves.toMatchObject({ failureCode: "unprotected-choice-required" });
    expect(os.spawned).toEqual([]);
    answerUnguardedChoice({ subject: "run", decision: "allow" }, setup.activityLog);
    await expect(start()).resolves.toMatchObject({ ok: true, processGuardUnavailable: true });
    expect(os.spawned).toHaveLength(1);
  });

  it("does not take a yes to project checks for a yes to runs", async () => {
    allowUnguardedForTest("check");
    const os = fakeHost([]);
    const setup = windowsSetup("spawn-refused", os.host);
    await expect(
      setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission),
    ).resolves.toMatchObject({ failureCode: "unprotected-choice-required" });
    expect(os.spawned).toEqual([]);
  });

  it("starts the native Windows runtime without asking for a fallback decision", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup("started", os.host, false, "chosen-standalone");
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!result?.ok) throw new Error("launch failed");
    expect(unguardedRunQuestion()).toBeUndefined();
    expect(setup.spawnHelper).not.toHaveBeenCalled();
    expect(os.spawned).toHaveLength(1);
    expect((await setup.supervisor.reconcile(result.tree)).status).toBe("reaped");
  });

  it("asks nothing when Windows starts the helper", async () => {
    const setup = windowsSetup("started", fakeHost([]).host);
    await expect(
      setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission),
    ).resolves.toMatchObject({ ok: true });
    expect(unguardedRunQuestion()).toBeUndefined();
  });
});

describe("a Windows run whose supervisor is blocked", () => {
  it("passes the original PATH through the approved unsandboxed launch", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const startProcess = vi.fn(os.host.startProcess.bind(os.host));
    const setup = windowsSetup("spawn-refused", { ...os.host, startProcess });
    const env = { Path: String.raw`C:\Users\fixture\Programs\Git\cmd;C:\Windows\System32` };
    const request = { ...setup.request, env };
    await expect(setup.supervisor.spawnOwnedTreeAsync?.(request, admission)).resolves.toMatchObject(
      { ok: true },
    );
    expect(startProcess).toHaveBeenCalledExactlyOnceWith(
      request.executable,
      request.args,
      expect.objectContaining({ env }),
    );
    expect(setup.activityLog.events.some(({ op }) => op === "runtime.confinement.spawned")).toBe(
      false,
    );
  });

  it.each([
    ["missing", "warn"],
    ["policy-refused", "warn"],
    ["chosen-standalone", "info"],
  ] as const)(
    "starts and settles once without the supervisor when the reason is %s",
    async (reason, level) => {
      const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
      const setup = windowsSetup("started", os.host, false, reason);
      const beforeSpawn = vi.fn();
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
        ...admission,
        beforeSpawn,
      });
      if (!result?.ok) throw new Error("launch failed");
      expect(result.processGuardUnavailable).toBe(true);
      expect(setup.spawnHelper).not.toHaveBeenCalled();
      expect(os.spawned).toHaveLength(1);
      expect(beforeSpawn).toHaveBeenCalledOnce();
      const proof = proofOf(setup, "runtime.process-guard.unavailable");
      expect(proof.line).toContain(reason);
      expect(proof.level).toBe(level);
      expect((await setup.supervisor.reconcile(result.tree)).status).toBe("reaped");
    },
  );

  it.each(["missing", "policy-refused", "probe-refused"] as const)(
    "starts on a different Windows drive when the helper is %s",
    async (reason) => {
      const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
      const refusedProbe = reason === "probe-refused";
      const setup = windowsSetup(
        refusedProbe ? "spawn-refused" : "started",
        os.host,
        false,
        refusedProbe ? undefined : reason,
        true,
      );
      const beforeSpawn = vi.fn();
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
        ...admission,
        beforeSpawn,
      });
      if (!result?.ok) throw new Error("expected the plain runtime to start");
      expect(beforeSpawn).toHaveBeenCalledOnce();
      expect(setup.spawnHelper).not.toHaveBeenCalled();
      expect(os.spawned).toHaveLength(1);
      expect(os.spawned[0]?.cwd).toBe(setup.request.cwd);
      expect(result.processGuardUnavailable).toBe(true);
      expect(proofOf(setup, "runtime.process-guard.unavailable").line).toContain(
        refusedProbe ? "spawn-refused" : reason,
      );
      expect((await setup.supervisor.reconcile(result.tree)).status).toBe("reaped");
    },
  );

  it("refuses a different volume only after the verified Windows supervisor starts", async () => {
    const os = fakeHost([]);
    const probe = vi.fn(() => Promise.resolve("started" as const));
    const setup = windowsSetup(probe, os.host, false, undefined, true);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    expect(probe).toHaveBeenCalledOnce();
    expect(result).toEqual({ ok: false, failureCode: "workspace-volume-unsupported" });
    expect(setup.spawnHelper).not.toHaveBeenCalled();
    expect(os.spawned).toHaveLength(0);
    expect(setup.activityLog.events).toContainEqual(
      expect.objectContaining({
        op: "runtime.confinement.failed",
        correlationId: setup.request.runId,
        errorKind: "conflict",
        extra: expect.objectContaining({ launchPhase: "workspace-path" }) as unknown,
      }),
    );
    expect(JSON.stringify(setup.activityLog.events)).not.toContain(setup.paths.workspace);
  });

  it.each(preparationResults)(
    "starts the admitted plain runtime only if private copy preparation could not run (%s)",
    async (verdict, canRun) => {
      const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
      const probe = vi.fn(() => Promise.resolve("started" as const));
      const setup = windowsSetup(probe, os.host);
      const beforeSpawn = vi.fn();
      const launch = setup.supervisor.spawnOwnedTreeAsync?.bind(setup.supervisor);
      if (!launch) throw new Error("missing async launch");
      const result = await withHelperPreparationFailure(verdict, () =>
        launch(setup.request, { ...admission, beforeSpawn }),
      );
      expect(probe).not.toHaveBeenCalled();
      expect(setup.spawnHelper).not.toHaveBeenCalled();
      expect(JSON.stringify(setup.activityLog.events)).not.toContain("private-custody-details");
      if (canRun) {
        if (!result.ok) throw new Error("expected an admitted plain runtime");
        expect(result.processGuardUnavailable).toBe(true);
        expect(beforeSpawn).toHaveBeenCalledOnce();
        expect(os.spawned).toHaveLength(1);
        expect(proofOf(setup, "runtime.process-guard.unavailable").line).toContain(
          "policy-refused",
        );
        expect((await setup.supervisor.reconcile(result.tree)).status).toBe("reaped");
      } else {
        expect(result.ok).toBe(false);
        expect(beforeSpawn).not.toHaveBeenCalled();
        expect(os.spawned).toHaveLength(0);
        expect(setup.activityLog.events).toContainEqual(
          expect.objectContaining({ op: "runtime.confinement.failed" }),
        );
      }
    },
  );

  it("handles removal between discovery and the private copy, never a changed digest", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup("started", os.host);
    rmSync(setup.paths.helper);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!result?.ok) throw new Error("launch failed");
    expect((await setup.supervisor.reconcile(result.tree)).status).toBe("reaped");
    expect(proofOf(setup, "runtime.process-guard.unavailable").line).toContain("missing");
    const next = windowsSetup("started", os.host);
    writeFileSync(next.paths.helper, "wrong!");
    expect((await next.supervisor.spawnOwnedTreeAsync?.(next.request, admission))?.ok).toBe(false);
    expect(os.spawned).toHaveLength(1);
  });

  it("uses the verified fallback after three supervisor creation refusals", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup(probeWindowsHelperLaunch, os.host);
    for (const code of ["UNKNOWN", "EACCES", "EPERM"]) {
      createProcess.mockImplementationOnce(() => {
        throw Object.assign(new Error("spawn refused"), { code, syscall: "spawn" });
      });
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      expect(result).toMatchObject({
        ok: true,
        sandboxAttestation: { isolation: "process-guard-unavailable" },
      });
      // The program ends by itself; without an exit the reconcile waits out its whole grace.
      os.child().emit("exit", 0);
      if (result?.ok) await setup.backend.reconcileTreeExit(result.tree);
    }
    expect(createProcess).toHaveBeenCalledTimes(3);
    expect(os.spawned).toHaveLength(3);
    expect(setup.spawnHelper).not.toHaveBeenCalled();
    expect(proofOf(setup, "runtime.process-guard.unavailable").line).toContain("spawn-refused");
  });

  it("observes errors on all five pipes while Windows reports a creation refusal", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup("started", os.host, true);
    const stdio = Array.from({ length: 5 }, () => new PassThrough());
    const child = Object.assign(new EventEmitter(), { stdio });
    const monitored: boolean[] = [];
    createProcess.mockImplementationOnce(() => {
      queueMicrotask(() => {
        for (const pipe of stdio) {
          monitored.push(pipe.listenerCount("error") > 0);
          if (pipe.listenerCount("error")) pipe.emit("error", new Error("read ENOTCONN"));
        }
        child.emit("error", Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" }));
      });
      return child;
    });
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok) await setup.backend.reconcileTreeExit(result.tree);
    expect(monitored).toEqual([true, true, true, true, true]);
    expect(os.spawned).toHaveLength(1);
  });

  it.each([
    ["throw", "UNKNOWN"],
    ["event", "UNKNOWN"],
    ["throw", "EFTYPE"],
    ["event", "EFTYPE"],
    ["throw", "FUTURE_OS_ERROR"],
  ] as const)(
    "rechecks admission when Windows refuses the actual helper after a successful probe via %s (%s)",
    async (channel, code) => {
      const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
      const setup = windowsSetup("started", os.host, true);
      const error = Object.assign(new Error("spawn"), {
        code,
        errno: -4094,
        syscall: "spawn helper.exe",
      });
      const child = new EventEmitter();
      // Observe the event independently so the red test cannot crash the test runner.
      child.on("error", vi.fn());
      createProcess.mockImplementationOnce(() => {
        if (channel === "throw") throw error;
        queueMicrotask(() => child.emit("error", error));
        return child;
      });
      const beforeSpawn = vi.fn();
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
        ...admission,
        beforeSpawn,
      });
      expect(result).toMatchObject({
        ok: true,
        sandboxAttestation: { isolation: "process-guard-unavailable" },
      });
      expect(beforeSpawn).toHaveBeenCalledTimes(2);
      expect(createProcess).toHaveBeenCalledTimes(1);
      expect(os.spawned).toHaveLength(1);
      if (result?.ok) await setup.backend.reconcileTreeExit(result.tree);
    },
  );

  it("does not remember a creation error after the probe passed", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup(probeWindowsHelperLaunch, os.host, true);
    const child = quietHelperProbe();
    createProcess
      .mockImplementationOnce(() => {
        child.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\r\n');
        return child;
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error("spawn refused"), { code: "UNKNOWN", syscall: "spawn" });
      });

    const first = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!first?.ok) throw new Error("expected fallback");
    expect(first.processGuardUnavailable).toBe(true);
    os.child().emit("exit", 0);
    await setup.backend.reconcileTreeExit(first.tree);
    expect(createProcess).toHaveBeenCalledTimes(2);

    createProcess.mockImplementationOnce(() => {
      throw Object.assign(new Error("spawn refused again"), { code: "UNKNOWN", syscall: "spawn" });
    });
    const next = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!next?.ok) throw new Error("expected fallback after the second creation failure");
    expect(next.processGuardUnavailable).toBe(true);
    expect(createProcess).toHaveBeenCalledTimes(3);
    expect(os.spawned).toHaveLength(2);
    os.child().emit("exit", 0);
    await setup.backend.reconcileTreeExit(next.tree);
  });

  it("waits for the real supervisor's launch record through a slow first folder grant", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const { controlOutput, packet, setup } = actualWindowsStart();
      let returned = false;
      const starting = setup.supervisor
        .spawnOwnedTreeAsync?.(setup.request, admission)
        .then((result) => {
          returned = true;
          return result;
        });
      await packet;
      await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_START_MS + 2_500);
      expect(returned).toBe(false);
      controlOutput.write(jobReply(1));
      expect(await starting).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps ownership of an actual silent start with no reap proof and ends neither foreign PID nor workspace", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const { controlInput, kill, packet, setup, os } = actualWindowsStart();
      const starting = setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      await packet;
      await vi.advanceTimersByTimeAsync(WINDOWS_SUPERVISOR_LAUNCH_MS + 2_000);
      const result = await starting;
      if (!result?.ok) throw new Error("expected recovery to retain the unconfirmed tree");
      expect(result.tree.windowsStartupUnconfirmed?.()).toBe(true);
      expect(controlInput.writableEnded).toBe(false);
      expect(os.spawned).toHaveLength(0);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { output: "", reason: "probe-silent-exit" },
    { output: "x", reason: "probe-mismatch" },
  ])(
    "retains a real supervisor that exits with $reason until cleanup can be proved",
    async ({ output, reason }) => {
      const { child, controlOutput, packet, setup, os } = actualWindowsStart();
      const starting = setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      await packet;
      controlOutput.end(output);
      child.emit("exit", 0);
      const result = await starting;
      if (!result?.ok) throw new Error("expected recovery to retain the unconfirmed tree");
      expect(result.tree.windowsStartupUnconfirmed?.()).toBe(true);
      expect(os.spawned).toHaveLength(0);
      expect(proofOf(setup, "runtime.confinement.failed").line).toContain(reason);
    },
  );

  it.each(["stop-before-launch", "stop-after-launch", "timeout"] as const)(
    "reaps the real job without fallback after %s",
    async (scenario) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        const { child, controlInput, controlOutput, packet, setup, os } = actualWindowsStart();
        const abort = new AbortController();
        const starting = setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
          ...admission,
          signal: abort.signal,
        });
        await packet;
        const stopped = once(controlInput, "data");
        if (scenario === "stop-after-launch") {
          controlOutput.write(jobReply(1));
          const result = await starting;
          if (!result?.ok) throw new Error("expected an admitted tree");
          setup.backend.signalTree(result.tree, "force");
        } else if (scenario === "timeout") {
          await vi.advanceTimersByTimeAsync(WINDOWS_SUPERVISOR_LAUNCH_MS);
        } else {
          abort.abort();
        }
        const control: unknown = (await stopped)[0];
        expect(control).toEqual(Buffer.from("4b5243310100030000000000", "hex"));
        expect(controlInput.writableEnded).toBe(false);
        if (scenario !== "stop-after-launch") controlOutput.write(jobReply(1));
        controlOutput.end(jobReply(2));
        child.emit("exit", 0);
        const result = await starting;
        if (!result?.ok) throw new Error("expected the original tree");
        expect(await setup.backend.waitForCompleteTreeExit(result.tree, 1_000)).toBe(true);
        expect(result.tree.windowsStartupUnconfirmed?.()).toBe(scenario !== "stop-after-launch");
        expect(result.processGuardUnavailable).toBeUndefined();
        expect(os.spawned).toHaveLength(0);
        expect(createProcess).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("never treats an admission error or a resource error as a refusal to create the process", async () => {
    const os = fakeHost([]);
    const setup = windowsSetup("started", os.host, true);
    const denied = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
      ...admission,
      beforeSpawn: vi.fn().mockImplementationOnce(() => {
        throw Object.assign(new Error("authority lost"), { code: "EPERM" });
      }),
    });
    expect(denied?.ok).toBe(false);
    expect(createProcess).not.toHaveBeenCalled();
    createProcess.mockImplementationOnce(() => {
      throw Object.assign(new Error("out of memory"), { code: "ENOMEM" });
    });
    const failed = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    expect(failed?.ok).toBe(false);
    expect(os.spawned).toEqual([]);
  });

  it("rejects a mismatched authority digest even if the helper is unavailable", async () => {
    const os = fakeHost([]);
    const setup = windowsSetup("spawn-refused", os.host);
    const request = { ...setup.request, authorityEnvelopeDigest: "c".repeat(64) };
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(request, admission);
    expect(result?.ok).toBe(false);
    expect(os.spawned).toEqual([]);
    expect(setup.spawnHelper).not.toHaveBeenCalled();
  });

  it("forwards the direct child and first observation through spawn admission", async () => {
    const os = fakeHost([{ pid: 100, parentPid: process.pid, createdAt: "100" }]);
    const setup = windowsSetup("spawn-refused", os.host);
    const onWindowsRoot = vi.fn();
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
      ...admission,
      onWindowsRoot,
    });
    if (!result?.ok) throw new Error("expected an unguarded child");
    await vi.waitFor(() => {
      expect(onWindowsRoot).toHaveBeenCalledTimes(2);
    });
    expect(onWindowsRoot).toHaveBeenNthCalledWith(1, { pid: 100 });
    expect(onWindowsRoot).toHaveBeenLastCalledWith(
      expect.objectContaining({ pid: 100, createdAt: "100" }),
    );
    expect((await setup.supervisor.reconcile(result.tree)).status).toBe("reaped");
  });

  it("starts the runtime as a plain child process and records the missing guard", async () => {
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 200, parentPid: 100, createdAt: "200" },
      { pid: 300, parentPid: 200, createdAt: "300" },
    ]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    expect(setup.spawnHelper).not.toHaveBeenCalled();
    expect(os.spawned).toEqual([
      { executable: setup.paths.runtime, args: ["serve"], cwd: setup.paths.workspace },
    ]);
    expect(result.processGuardUnavailable).toBe(true);
    expect(result.sandboxAttestation.isolation).toBe("process-guard-unavailable");
    expect(result.sandboxAttestation).toMatchObject({
      backend: "windows-process-tree",
      plannedBackend: "windows-wfp",
      networkEnforced: false,
    });
    const guard = proofOf(setup, "runtime.process-guard.unavailable");
    expect(guard.level).toBe("warn");
    expect(
      expectActivityLogProof("runtime.process-guard.unavailable.emitted-line", guard.line),
    ).toMatchObject({ correlationId: "run-4931", reason: "spawn-refused" });
    expect(JSON.stringify(setup.activityLog.events)).not.toContain(setup.paths.workspace);
    const output: string[] = [];
    result.tree.stdout.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    os.child().stdout.write("listening on http://127.0.0.1:4096\n");
    await vi.waitFor(() => {
      expect(output.join("")).toContain("listening");
    });
  });

  it("ends the root with the tree kill and sweeps a descendant the kill missed", async () => {
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 200, parentPid: 100, createdAt: "200" },
      { pid: 300, parentPid: 200, createdAt: "300" },
      MACHINE,
      // An unrelated process that reuses nothing of the tree: never touched.
      { pid: 900, parentPid: 1, createdAt: "900" },
    ]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    const exits: (number | null)[] = [];
    result.tree.onTreeExit((code) => exits.push(code));
    setup.backend.signalTree(result.tree, "graceful");
    await expect(setup.backend.waitForCompleteTreeExit(result.tree, 10_000)).resolves.toBe(true);
    expect(exits).toEqual([1]);
    expect(os.killed).toEqual([300]);
    expect(os.table.map((entry) => entry.pid)).toEqual([1, 900]);
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(true);
    const reaped = proofOf(setup, "runtime.process-guard.unguarded-reap").line;
    expect(
      expectActivityLogProof("runtime.process-guard.unguarded-reap.emitted-line", reaped),
    ).toMatchObject({
      correlationId: "run-4931",
      outcome: "proven",
      trackedDescendantCount: 2,
      killedDescendantCount: 1,
    });
  });

  // The parent started and ended between two lists, so no list links the process to the run.
  it.each([
    ["its parent is gone", []],
    ["a newer process has its parent's id", [{ pid: 250, parentPid: 1, createdAt: "400" }]],
    ["it has a child of its own", [{ pid: 310, parentPid: 300, createdAt: "310" }]],
  ] as const)(
    "does not report a complete end while an unlinked process is alive (%s)",
    async (_name, others) => {
      const os = fakeHost([MACHINE, { pid: 100, parentPid: 1, createdAt: "100" }]);
      const setup = windowsSetup("spawn-refused", os.host);
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (result?.ok !== true) throw new Error("expected the unguarded run to start");
      const left = [{ pid: 300, parentPid: 250, createdAt: "300" }, ...others];
      os.table.push(...left);
      const exit = await setup.supervisor.reconcile(result.tree);
      expect(os.table).toEqual([MACHINE, ...left]);
      expect(os.killed).toEqual([]);
      const reap = proofOf(setup, "runtime.process-guard.unguarded-reap");
      const line = expectActivityLogProof(
        "runtime.process-guard.unguarded-reap.emitted-line",
        reap.line,
      );
      expect(line).toMatchObject({
        outcome: "root-only",
        rootOnlyReason: "unlinked-process",
        correlationId: "run-4931",
      });
      // The run is released, never held for a process that may be someone else's.
      expect(exit.status).toBe("root-exited");
    },
  );

  it.each(["same child", "reused child PID", "parent seen only once"] as const)(
    "rechecks an orphan against the observed foreign lineage (%s)",
    async (scenario) => {
      const root = { pid: 100, parentPid: 1, createdAt: "100" };
      const otherParent = { pid: 250, parentPid: 1, createdAt: "200" };
      const orphan = { pid: 300, parentPid: otherParent.pid, createdAt: "300" };
      const live = [MACHINE, root, otherParent, orphan];
      const remaining = scenario === "reused child PID" ? { ...orphan, createdAt: "400" } : orphan;
      const os = fakeHost(live);
      os.setListing((call) => {
        if (call === 1 && scenario === "parent seen only once") return [MACHINE, root];
        if (call < 3) return live;
        os.table.splice(0, os.table.length, MACHINE, remaining);
        return [...os.table];
      });
      const setup = windowsSetup("spawn-refused", os.host);
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (result?.ok !== true) throw new Error("expected the unguarded run to start");
      const canExclude = scenario === "same child";
      expect((await setup.supervisor.reconcile(result.tree)).status).toBe(
        canExclude ? "reaped" : "root-exited",
      );
      expect(os.table).toEqual([MACHINE, remaining]);
      expect(os.killed).toEqual([]);
      const { line } = proofOf(setup, "runtime.process-guard.unguarded-reap");
      const evidence = expectActivityLogProof(
        "runtime.process-guard.unguarded-reap.emitted-line",
        line,
      );
      if (canExclude) expect(evidence).not.toHaveProperty("rootOnlyReason");
      else expect(evidence).toMatchObject({ rootOnlyReason: "unlinked-process" });
    },
  );

  it("takes one observation from the process table shared by graceful and force Stop", async () => {
    const root = { pid: 100, parentPid: 1, createdAt: "100" };
    const parent = { pid: 250, parentPid: 1, createdAt: "200" };
    const orphan = { pid: 300, parentPid: parent.pid, createdAt: "300" };
    const os = fakeHost([MACHINE, root, orphan]);
    const entered = deferred<undefined>();
    const shared = deferred<readonly UnguardedProcessEntry[]>();
    const listProcesses = vi.fn((): Promise<readonly UnguardedProcessEntry[]> =>
      Promise.resolve([MACHINE, orphan]),
    );
    listProcesses.mockResolvedValueOnce([MACHINE, root]).mockImplementationOnce(() => {
      entered.resolve(undefined);
      return shared.promise;
    });
    const setup = windowsSetup("spawn-refused", { ...os.host, listProcesses });
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    const stopping = setup.supervisor.reconcile(result.tree);
    await entered.promise;
    setup.supervisor.terminate(result.tree, "force");
    shared.resolve([MACHINE, root, parent, orphan]);
    expect((await stopping).status).toBe("root-exited");
    expect(listProcesses).toHaveBeenCalledTimes(4);
    expect(os.killed).toEqual([]);
    const { line } = proofOf(setup, "runtime.process-guard.unguarded-reap");
    expect(
      expectActivityLogProof("runtime.process-guard.unguarded-reap.emitted-line", line),
    ).toMatchObject({
      outcome: "root-only",
      rootOnlyReason: "unlinked-process",
    });
  });

  it("keeps a run descendant alive through a refused signal from proving cleanup", async () => {
    const child = { pid: 300, parentPid: 200, createdAt: "300" };
    const os = fakeHost([
      MACHINE,
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 200, parentPid: 100, createdAt: "200" },
      child,
    ]);
    const killProcess = vi.fn(() => Promise.reject(new Error("fixture refused signal")));
    const setup = windowsSetup("spawn-refused", { ...os.host, killProcess });
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    expect((await setup.supervisor.reconcile(result.tree)).status).toBe("recovery-required");
    expect(killProcess).toHaveBeenCalledExactlyOnceWith(child.pid);
    expect(os.table).toEqual([MACHINE, child]);
    expectReapReceipt(setup.activityLog, "unproven", "descendants-alive");
  });

  it("reports a complete end beside processes that cannot be the run's", async () => {
    const os = fakeHost([
      MACHINE,
      // Older than the run, its parent long gone.
      { pid: 50, parentPid: 40, createdAt: "50" },
      { pid: 100, parentPid: 1, createdAt: "100" },
    ]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    // Younger than the run, but its parent is alive and not of the run.
    os.table.push({ pid: 900, parentPid: 50, createdAt: "900" });
    expect((await setup.supervisor.reconcile(result.tree)).status).toBe("reaped");
    expectReapReceipt(setup.activityLog, "proven");
  });

  it("never kills a reused process id whose creation time differs", async () => {
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 300, parentPid: 100, createdAt: "300" },
    ]);
    const setup = windowsSetup("probe-waiting", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    // Pid 300 is tracked at the reap's first listing, then ends and the id is reused.
    os.setListing((call) => {
      if (call === 2) {
        os.table.splice(0, os.table.length, MACHINE, { pid: 300, parentPid: 1, createdAt: "107" });
      }
      return [...os.table];
    });
    setup.backend.signalTree(result.tree, "force");
    await expect(setup.backend.waitForCompleteTreeExit(result.tree, 10_000)).resolves.toBe(true);
    expect(os.killed).toEqual([]);
    expect(os.table).toEqual([MACHINE, { pid: 300, parentPid: 1, createdAt: "107" }]);
  });

  it("calls the tree unproven when the process table cannot be read", async () => {
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 200, parentPid: 100, createdAt: "200" },
    ]);
    const setup = windowsSetup("probe-failed", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    os.setListing((call) => (call === 1 ? [...os.table] : undefined));
    setup.backend.signalTree(result.tree, "force");
    await expect(setup.backend.waitForCompleteTreeExit(result.tree, 10_000)).resolves.toBe(false);
    const reap = proofOf(setup, "runtime.process-guard.unguarded-reap");
    expect(reap.level).toBe("warn");
    expect(
      expectActivityLogProof("runtime.process-guard.unguarded-reap.emitted-line", reap.line),
    ).toMatchObject({ outcome: "unproven", unprovenStage: "table-unreadable" });
  });

  it("requires a real exit after a child error on a live process", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    const exits: (number | null)[] = [];
    result.tree.onTreeExit((code) => exits.push(code));
    os.child().emit("error", new Error("failed IPC"));
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(true);
    expect(exits).toEqual([1]);
    expect(os.table).toHaveLength(0);
  });

  it("rejects a final table that still shows the original root", async () => {
    const root = { pid: 100, parentPid: 1, createdAt: "100" };
    const os = fakeHost([root]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    os.setListing(() => [root]);
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(false);
    expectReapReceipt(setup.activityLog, "unproven", "root-alive");
  });

  it("rejects a new descendant found only after the last known parent was killed", async () => {
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 300, parentPid: 100, createdAt: "300" },
    ]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    os.setListing(() => {
      if (os.killed.length === 1 && os.table.length === 0)
        os.table.push({ pid: 400, parentPid: 300, createdAt: "400" });
      return [...os.table];
    });
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(false);
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(false);
    expect(os.killed).toEqual([300]);
    os.setListing(() => []);
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(true);
    expect(os.killed).toEqual([300]);
  });

  it.each([
    [100, 1],
    [100, 2],
    [200, 1],
    [200, 2],
  ] as const)(
    "withholds cleanup for a child first seen after parent %i disappeared (snapshot %i)",
    async (pid, snapshot) => {
      const os = fakeHost([
        { pid: 100, parentPid: 1, createdAt: "100" },
        { pid: 200, parentPid: 100, createdAt: "200" },
      ]);
      const setup = windowsSetup("spawn-refused", os.host);
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!result?.ok) throw new Error("expected fallback");
      os.child().emit("exit", 0);
      // The old holder disappeared. A new holder could start and exit between snapshots.
      os.table.splice(0, os.table.length, MACHINE, { pid: 900, parentPid: 1, createdAt: "300" });
      os.setListing((call) => {
        if (call === snapshot) os.table.push({ pid: 400, parentPid: pid, createdAt: "400" });
        return [...os.table];
      });
      const proof = await setup.backend.reconcileTreeExit(result.tree);
      expect(os.killed).toEqual([]);
      expect(proof).toBe(false);
      expectReapReceipt(setup.activityLog, "unproven");
      await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(false);
      expect(os.killed).toEqual([]);
      os.table.pop();
      await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(true);
    },
  );

  it("sweeps an identified orphan but leaves an ambiguous branch intact", async () => {
    const orphan = { pid: 300, parentPid: 200, createdAt: "300" };
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 200, parentPid: 100, createdAt: "200" },
      orphan,
    ]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!result?.ok) throw new Error("expected fallback");
    os.child().emit("exit", 0);
    os.table.splice(0, os.table.length, orphan);
    os.setListing((call) => {
      if (call === 2)
        os.table.push(
          { pid: 500, parentPid: 400, createdAt: "500" },
          { pid: 400, parentPid: 200, createdAt: "400" },
        );
      return [...os.table];
    });
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(false);
    os.table.pop();
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(false);
    expect(os.killed).toEqual([300]);
    expect(os.table.map((row) => row.pid)).toEqual([500]);
    expectReapReceipt(setup.activityLog, "unproven");
  });

  it.each(["never observed", "failed read", "absent"] as const)(
    "stops only by child handle when the latest root identity is unavailable (%s)",
    async (reason) => {
      const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
      const killTree = vi.fn((pid: number) => os.host.killTree(pid));
      if (reason === "never observed") os.setListing(() => undefined);
      const setup = windowsSetup("spawn-refused", { ...os.host, killTree });
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!result?.ok) throw new Error("expected fallback");
      os.setListing((call) => (call === 1 && reason !== "absent" ? undefined : []));
      const stopRoot = os.child().stopRoot.mockImplementation(() => {
        os.child().emit("exit", 1);
      });
      const proof = await setup.backend.reconcileTreeExit(result.tree);
      expect(killTree).not.toHaveBeenCalled();
      expect(stopRoot).toHaveBeenCalledOnce();
      expect(proof).toBe(false);
      expectReapReceipt(
        setup.activityLog,
        "unproven",
        reason === "absent" ? "root-unverified" : undefined,
      );
    },
  );

  it.each([100, 200])(
    "retires a reused parent %i even after its replacement exits",
    async (pid) => {
      const os = fakeHost([
        { pid: 100, parentPid: 1, createdAt: "100" },
        { pid: 200, parentPid: 100, createdAt: "200" },
      ]);
      const setup = windowsSetup("spawn-refused", os.host);
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (result?.ok !== true) throw new Error("expected fallback");
      os.child().emit("exit", 0);
      os.setListing((call) =>
        call === 1
          ? [{ pid, parentPid: 1, createdAt: "350" }]
          : [{ pid: 400, parentPid: pid, createdAt: "400" }],
      );
      await setup.backend.reconcileTreeExit(result.tree);
      expect(os.killed).toEqual([]);
    },
  );

  it("refreshes the process list once before force stops a root with a newly spawned child", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const entered = deferred<undefined>();
    const release = deferred<undefined>();
    const setup = windowsSetup("spawn-refused", {
      ...os.host,
      killTree: () => {
        entered.resolve(undefined);
        return release.promise;
      },
    });
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!result?.ok) throw new Error("expected fallback");
    const observations: string[] = [];
    os.child().stopRoot.mockImplementation(() => {
      observations.push("stop");
      os.table.shift();
      os.child().emit("exit", null);
      release.resolve(undefined);
    });
    setup.backend.signalTree(result.tree, "graceful");
    await entered.promise;
    os.table.push({ pid: 400, parentPid: 100, createdAt: "400" });
    os.setListing(() => {
      observations.push("query");
      return [...os.table];
    });
    setup.backend.signalTree(result.tree, "force");
    setup.backend.signalTree(result.tree, "force");
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(true);
    expect(observations).toEqual(["query", "stop", "query", "query"]);
    expect(os.killed).toEqual([400]);
    expect(os.table).toEqual([]);
  });

  it("bounds a stalled force observation and never treats late rows as proof", async () => {
    vi.useFakeTimers();
    try {
      const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
      const inKill = deferred<undefined>();
      const done = deferred<undefined>();
      const stalled = deferred<readonly UnguardedProcessEntry[]>();
      const host = {
        ...os.host,
        killTree: (): Promise<undefined> => {
          inKill.resolve(undefined);
          return done.promise;
        },
        listProcesses: vi.fn(() => os.host.listProcesses()),
      };
      const tree = WindowsUnguardedRuntimeTree.start(
        { runId: "run-4931", executable: "opencode.exe", args: [], cwd: "workspace", env: {} },
        host,
        createBufferedServerLogSink(),
      );
      os.child().stopRoot.mockImplementation(() => {
        os.table.length = 0;
        os.child().emit("exit", null);
        done.resolve(undefined);
      });
      const result = tree.reconcile();
      await inKill.promise;
      host.listProcesses.mockImplementationOnce(() => stalled.promise);
      tree.terminate("force");
      expect(os.child().stopRoot).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(os.child().stopRoot).toHaveBeenCalledOnce();
      await expect(result).resolves.toBe(false);
      stalled.resolve([{ pid: 200, parentPid: 100, createdAt: "200" }]);
      expect(os.killed).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("force stops the owned child during a stalled initial poll and withholds proof", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    let release!: (value: readonly UnguardedProcessEntry[]) => void;
    const poll = new Promise<readonly UnguardedProcessEntry[]>((resolve) => {
      release = resolve;
    });
    const host = {
      ...os.host,
      listProcesses: vi.fn(() => os.host.listProcesses()).mockImplementationOnce(() => poll),
    };
    const setup = windowsSetup("spawn-refused", host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!result?.ok) throw new Error("expected fallback");
    const stopRoot = os.child().stopRoot.mockImplementation(() => {
      os.child().emit("exit", null);
      os.table.length = 0;
    });
    setup.backend.signalTree(result.tree, "graceful");
    setup.backend.signalTree(result.tree, "force");
    setup.backend.signalTree(result.tree, "force");
    const observed = stopRoot.mock.calls.length;
    release([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const proof = await setup.backend.reconcileTreeExit(result.tree);
    expect(observed).toBe(1);
    expect(proof).toBe(false);
  });

  it("does not count a failed descendant termination as a kill", async () => {
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 300, parentPid: 100, createdAt: "300" },
    ]);
    const setup = windowsSetup("spawn-refused", {
      ...os.host,
      killProcess: (): Promise<void> => Promise.reject(new Error("denied")),
    });
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!result?.ok) throw new Error("expected fallback");
    expect(await setup.backend.reconcileTreeExit(result.tree)).toBe(false);
    const event = proofOf(setup, "runtime.process-guard.unguarded-reap");
    expect(
      expectActivityLogProof("runtime.process-guard.unguarded-reap.emitted-line", event.line),
    ).toMatchObject({ outcome: "unproven", killedDescendantCount: 0 });
  });

  it("delays the final table and reap receipt until a sibling signal settles after a refusal", async () => {
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 300, parentPid: 100, createdAt: "300" },
      { pid: 400, parentPid: 100, createdAt: "400" },
    ]);
    const entered = deferred<undefined>();
    const release = deferred<undefined>();
    const reading = deferred<undefined>();
    const finish = deferred<undefined>();
    const order: string[] = [];
    const setup = windowsSetup("spawn-refused", {
      ...os.host,
      killProcess: async (pid): Promise<void> => {
        if (pid === 300) throw new Error("denied");
        entered.resolve(undefined);
        await release.promise;
        await os.host.killProcess(pid);
        order.push("settled");
      },
      listProcesses: async (final) => {
        if (final) {
          order.push("final");
          reading.resolve(undefined);
          await finish.promise;
        }
        return os.host.listProcesses(final);
      },
    });
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!result?.ok) throw new Error("expected fallback");
    const proof = setup.backend.reconcileTreeExit(result.tree);
    await entered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const receipts = (): number =>
      setup.activityLog.events.filter(({ op }) => op === "runtime.process-guard.unguarded-reap")
        .length;
    expect(receipts()).toBe(0);
    release.resolve(undefined);
    await reading.promise;
    expect(receipts()).toBe(0);
    finish.resolve(undefined);
    expect(await proof).toBe(false);
    expect(receipts()).toBe(1);
    expect(order).toEqual(["settled", "final"]);
    const event = proofOf(setup, "runtime.process-guard.unguarded-reap");
    expect(
      expectActivityLogProof("runtime.process-guard.unguarded-reap.emitted-line", event.line),
    ).toMatchObject({ outcome: "unproven", killedDescendantCount: 1 });
  });

  it("still sweeps siblings and checks for survivors after a synchronous refusal", async () => {
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 300, parentPid: 100, createdAt: "300" },
      { pid: 400, parentPid: 100, createdAt: "400" },
    ]);
    const setup = windowsSetup("spawn-refused", {
      ...os.host,
      killProcess: (pid): Promise<void> => {
        if (pid === 300) throw new Error("denied");
        return os.host.killProcess(pid);
      },
    });
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!result?.ok) throw new Error("expected fallback");
    expect(await setup.backend.reconcileTreeExit(result.tree)).toBe(false);
    expect(os.killed).toEqual([400]);
    expect(os.table.map((entry) => entry.pid)).toEqual([300]);
    const event = proofOf(setup, "runtime.process-guard.unguarded-reap");
    expect(
      expectActivityLogProof("runtime.process-guard.unguarded-reap.emitted-line", event.line),
    ).toMatchObject({ outcome: "unproven", killedDescendantCount: 1 });
  });

  it("waits for a poll that observed a transient parent before reporting cleanup", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    let release!: (value: readonly UnguardedProcessEntry[]) => void;
    const poll = new Promise<readonly UnguardedProcessEntry[]>((resolve) => {
      release = resolve;
    });
    const host = {
      ...os.host,
      listProcesses: vi.fn(() => os.host.listProcesses()).mockImplementationOnce(() => poll),
    };
    const setup = windowsSetup("spawn-refused", host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected fallback");
    os.table.push({ pid: 400, parentPid: 300, createdAt: "400" });
    const proof = setup.backend.reconcileTreeExit(result.tree);
    expect(host.listProcesses).toHaveBeenCalledTimes(1);
    release([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 300, parentPid: 100, createdAt: "300" },
      // The poll is the only evidence that 400 actually belonged to this holder of 300.
      { pid: 400, parentPid: 300, createdAt: "400" },
    ]);
    await expect(proof).resolves.toBe(true);
    expect(os.killed).toEqual([400]);
  });

  it("survives a pipe error and still ends the tree with the reap", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    const exits: (number | null)[] = [];
    result.tree.onTreeExit((code) => exits.push(code));
    result.tree.stdin?.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    // A pipe error proves nothing about the root: it still runs until the reap ends it.
    expect(exits).toEqual([]);
    setup.backend.signalTree(result.tree, "force");
    await expect(setup.backend.waitForCompleteTreeExit(result.tree, 10_000)).resolves.toBe(true);
    expect(exits).toEqual([1]);
  });

  it("never sweeps a process that reused the ended root's id, nor its children", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    await vi.waitFor(() => {
      expect(os.listings()).toBeGreaterThan(0);
    });
    // The root ends on its own; a new process takes its id and starts a child of its own.
    os.child().emit("exit", 0);
    os.table.splice(
      0,
      os.table.length,
      MACHINE,
      { pid: 100, parentPid: 1, createdAt: "105" },
      { pid: 700, parentPid: 100, createdAt: "106" },
    );
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(true);
    expect(os.killed).toEqual([]);
    expect(os.table).toHaveLength(3);
  });

  it("never calls a tree proven whose process table was never readable", async () => {
    const os = fakeHost([]);
    os.setListing(() => undefined);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    os.child().emit("exit", 0);
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(false);
    expect(os.killed).toEqual([]);
    // Once the table is readable again, a later reconciliation may prove the end.
    os.setListing(() => []);
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(false);
  });

  it("retries an unproven reap and keeps a proven one", async () => {
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup("spawn-refused", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (result?.ok !== true) throw new Error("expected the unguarded run to start");
    await vi.waitFor(() => {
      expect(os.listings()).toBeGreaterThan(0);
    });
    os.child().emit("exit", 0);
    os.setListing(() => undefined);
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(false);
    os.setListing(() => []);
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(true);
    os.setListing(() => undefined);
    await expect(setup.backend.reconcileTreeExit(result.tree)).resolves.toBe(true);
  });

  it("keeps the confined path when the supervisor starts", async () => {
    const os = fakeHost([]);
    const setup = windowsSetup("started", os.host);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    expect(result?.ok).toBe(true);
    if (result?.ok !== true) return;
    expect(setup.spawnHelper).toHaveBeenCalledOnce();
    expect(os.spawned).toEqual([]);
    expect(result.sandboxAttestation.isolation).toBeUndefined();
    expect(
      setup.activityLog.events.some((event) => event.op === "runtime.process-guard.unavailable"),
    ).toBe(false);
  });

  it("starts nothing when admission closes after the probe", async () => {
    const os = fakeHost([]);
    const setup = windowsSetup("spawn-refused", os.host);
    const refused = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
      signal: new AbortController().signal,
      beforeSpawn: (): never => {
        throw new Error("test-admission-closed");
      },
    });
    expect(refused?.ok).toBe(false);
    expect(os.spawned).toEqual([]);
    expect(setup.spawnHelper).not.toHaveBeenCalled();
  });
});

function jobReply(kind: 1 | 2, count = 0): Buffer {
  const size = kind === 1 ? 16 : 8;
  const packet = Buffer.alloc(12 + size);
  packet.write("KRS1");
  packet.writeUInt16LE(1, 4);
  packet.writeUInt16LE(kind, 6);
  packet.writeUInt32LE(size, 8);
  packet.writeUInt32LE(count, 16);
  return packet;
}

function actualWindowsStart(probe: Parameters<typeof windowsSetup>[0] = "started"): {
  readonly setup: WindowsSetup;
  readonly os: ReturnType<typeof fakeHost>;
  readonly child: EventEmitter;
  readonly controlInput: PassThrough;
  readonly controlOutput: PassThrough;
  readonly packet: Promise<unknown>;
  readonly kill: ReturnType<typeof vi.fn>;
} {
  const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
  const setup = windowsSetup(probe, os.host, true);
  const controlInput = new PassThrough();
  const controlOutput = new PassThrough();
  const kill = vi.fn();
  const child = Object.assign(new EventEmitter(), {
    pid: 151,
    stdio: [new PassThrough(), new PassThrough(), new PassThrough(), controlInput, controlOutput],
    kill,
    unref: vi.fn(),
  });
  const packet = once(controlInput, "data");
  createProcess.mockReturnValueOnce(child);
  return { setup, os, child, controlInput, controlOutput, packet, kill };
}

describe("loss of the Windows supervisor after launch", () => {
  async function started(): Promise<{
    setup: WindowsSetup;
    child: FakeHelper;
    tree: RuntimeProcessTree;
    os: ReturnType<typeof fakeHost>;
  }> {
    const os = fakeHost([]);
    const setup = windowsSetup("started", os.host);
    const child = new FakeHelper();
    setup.spawnHelper.mockReturnValueOnce(child);
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!result?.ok) throw new Error("launch failed");
    child.controlOutput.write(jobReply(1));
    return { setup, child, tree: result.tree, os };
  }

  async function lostJob(observed = true): Promise<{
    setup: WindowsSetup;
    os: FakeOs;
    tree: RuntimeProcessTree;
  }> {
    const os = fakeHost([
      { pid: 80, parentPid: process.pid, createdAt: "80" },
      { pid: 100, parentPid: 80, createdAt: "100" },
      { pid: 200, parentPid: 100, createdAt: "200" },
    ]);
    const setup = windowsSetup("started", os.host);
    if (!observed) os.setListing(() => undefined);
    const child = Object.assign(new FakeHelper(), { pid: 80 });
    setup.spawnHelper.mockReturnValueOnce(child);
    const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!launched?.ok) throw new Error("launch failed");
    child.controlOutput.write(jobReply(1));
    await Promise.resolve();
    child.emit("exit", null);
    child.controlOutput.end();
    return { setup, os, tree: launched.tree };
  }

  function verifierWithoutReceipt(setup: WindowsSetup, outcome: "refused" | "exited"): void {
    setup.spawnHelper.mockImplementationOnce(() => {
      if (outcome === "refused") throw Object.assign(new Error("blocked"), { code: "EACCES" });
      const verifier = new FakeHelper();
      queueMicrotask(() => {
        verifier.emit("exit", null);
        verifier.controlOutput.end();
      });
      return verifier;
    });
  }

  const otherProcess = { pid: 500, parentPid: 1, createdAt: "300" };

  async function interruptedLaunch(
    launched: boolean,
    firstListAvailable = true,
  ): Promise<{
    setup: WindowsSetup;
    os: FakeOs;
    tree: RuntimeProcessTree;
  }> {
    const os = fakeHost([otherProcess]);
    const initial = deferred<UnguardedProcessEntry[] | undefined>();
    const listProcesses = vi
      .fn(os.host.listProcesses.bind(os.host))
      .mockReturnValueOnce(initial.promise);
    const setup = windowsSetup("started", { ...os.host, listProcesses });
    const child = Object.assign(new FakeHelper(), { pid: 80 });
    setup.spawnHelper.mockReturnValueOnce(child);
    const runtime = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!runtime?.ok) throw new Error("launch failed");
    if (launched) child.controlOutput.write(jobReply(1));
    const drained = once(child.controlOutput, "end");
    child.emit("exit", null);
    child.controlOutput.end();
    await drained;
    initial.resolve(firstListAvailable ? [otherProcess] : undefined);
    return { setup, os, tree: runtime.tree };
  }

  it.each([
    { launched: false, verifier: "refused" },
    { launched: false, verifier: "exited" },
    { launched: true, verifier: "refused" },
    { launched: true, verifier: "exited" },
  ] as const)(
    "releases only the exited supervisor before its first list, launch $launched, verifier $verifier",
    async ({ launched, verifier }) => {
      const { setup, os, tree } = await interruptedLaunch(launched);
      verifierWithoutReceipt(setup, verifier);
      const result = await setup.supervisor.waitForCompleteTreeExit(tree, 1_000);
      if (result.status !== "root-exited") throw new Error("expected a root-only receipt");
      const { runId, treeBindingId } = setup.request;
      expect(verifyRuntimeRootExitReceipt(result.receipt, runId, treeBindingId)).toBe(true);
      expect(verifyRuntimeReapReceipt(result.receipt, runId, treeBindingId)).toBe(false);
      expect(await setup.supervisor.reconcile(tree)).toEqual(result);
      expect(tree.runtimeExitCode?.(0)).toBeNull();
      expect(os.listings()).toBe(1);
      expect(os.killed).toEqual([]);
      // The named reconciliation command may terminate a job. Only LAUNCHED binds its name.
      expect(setup.spawnHelper).toHaveBeenCalledTimes(launched ? 2 : 1);
      const proof = proofOf(setup, "runtime.confinement.job-reconciled");
      expect(proof.line).toContain("process-table");
      expect(proof.line).toContain("root-only");
    },
  );

  it("uses the bound family when the verifier exits with no receipt", async () => {
    const { setup, os, tree } = await lostJob();
    os.setListing(() => [otherProcess]);
    verifierWithoutReceipt(setup, "exited");
    const result = await setup.supervisor.waitForCompleteTreeExit(tree, 1_000);
    expect(result.status).toBe("reaped");
    expect(tree.runtimeExitCode?.(0)).toBeNull();
    expect(await setup.supervisor.reconcile(tree)).toEqual(result);
    expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
    expect(os.killed).toEqual([]);
    expect(proofOf(setup, "runtime.confinement.job-reconciled").line).toContain("process-table");
  });

  it.each([false, true])(
    "checks a fresh final list after a missing first sample at exit, launch %s",
    async (launched) => {
      const { setup, os, tree } = await interruptedLaunch(launched, false);
      verifierWithoutReceipt(setup, "exited");
      const result = await setup.supervisor.waitForCompleteTreeExit(tree, 1_000);
      expect(result.status).toBe("root-exited");
      expect(proofOf(setup, "runtime.confinement.job-reconciled").line).toContain("root-only");
      expect(os.listings()).toBe(1);
      expect(os.killed).toEqual([]);
    },
  );

  it.each(["unavailable", "root", "child"] as const)(
    "holds the slot after a missing first sample when the final list is %s",
    async (scenario) => {
      const { setup, os, tree } = await interruptedLaunch(false, false);
      const entry = scenario === "root" ? { pid: 80, parentPid: 1 } : { pid: 81, parentPid: 80 };
      os.setListing(() =>
        scenario === "unavailable" ? undefined : [{ ...entry, createdAt: "90" }],
      );
      const result = await setup.supervisor.waitForCompleteTreeExit(tree, 1_000);
      expect(result.status).toBe("recovery-required");
      expect(os.listings()).toBe(1);
      expect(os.killed).toEqual([]);
    },
  );

  it.each([false, true])(
    "keeps the slot for an ambiguous early family and rechecks without signals, launch %s",
    async (launched) => {
      const { setup, os, tree } = await interruptedLaunch(launched);
      verifierWithoutReceipt(setup, "exited");
      os.setListing(() => [{ pid: 80, parentPid: 5, createdAt: "1000" }]);
      const first = await setup.supervisor.waitForCompleteTreeExit(tree, 1_000);
      expect(first.status).toBe("recovery-required");
      os.setListing(() => [{ pid: 81, parentPid: 80, createdAt: "90" }]);
      expect((await setup.supervisor.reconcile(tree)).status).toBe("recovery-required");
      os.setListing(() => [{ pid: 82, parentPid: 81, createdAt: "92" }]);
      expect((await setup.supervisor.reconcile(tree)).status).toBe("recovery-required");
      os.setListing(() => undefined);
      expect((await setup.supervisor.reconcile(tree)).status).toBe("recovery-required");
      os.setListing(() => [otherProcess]);
      expect((await setup.supervisor.reconcile(tree)).status).toBe("root-exited");
      expect(setup.spawnHelper).toHaveBeenCalledTimes(launched ? 2 : 1);
      expect(os.killed).toEqual([]);
    },
  );

  it.each([false, true])(
    "excludes a child older than the original parent, later orphan %s",
    async (orphan) => {
      const { setup, os, tree } = await lostJob();
      verifierWithoutReceipt(setup, "exited");
      const older = { pid: 300, parentPid: 200, createdAt: "199" };
      const active = { pid: 200, parentPid: 100, createdAt: "200" };
      os.setListing(() => (orphan ? [older, active] : [older]));
      const first = await setup.supervisor.waitForCompleteTreeExit(tree, 1000);
      if (orphan) {
        expect(first.status).toBe("recovery-required");
        os.setListing(() => [{ pid: 400, parentPid: 300, createdAt: "401" }]);
        expect((await setup.supervisor.reconcile(tree)).status).toBe("reaped");
      } else expect(first.status).toBe("reaped");
      expect(os.killed).toEqual([]);
    },
  );

  it("tracks possible descendants across reuse of their parent PID during recovery", async () => {
    const { setup, os, tree } = await lostJob();
    verifierWithoutReceipt(setup, "exited");
    const replacement = { pid: 200, parentPid: 1, createdAt: "500" };
    const intermediate = { pid: 300, parentPid: 200, createdAt: "301" };
    const descendant = { pid: 400, parentPid: 300, createdAt: "401" };
    os.setListing(() => [replacement, intermediate]);
    const first = await setup.supervisor.waitForCompleteTreeExit(tree, 1000);
    expect(first.status).toBe("recovery-required");
    os.setListing(() => [replacement, descendant]);
    expect((await setup.supervisor.reconcile(tree)).status).toBe("recovery-required");
    os.setListing(() => [replacement]);
    expect((await setup.supervisor.reconcile(tree)).status).toBe("reaped");
    expect(os.killed).toEqual([]);
    expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
  });

  it("retains a late descendant through intermediate parent exit and a lost verifier", async () => {
    const os = fakeHost([
      { pid: 80, parentPid: process.pid, createdAt: "80" },
      { pid: 100, parentPid: 80, createdAt: "100" },
    ]);
    const setup = windowsSetup("started", os.host);
    const child = Object.assign(new FakeHelper(), { pid: 80 });
    setup.spawnHelper.mockReturnValueOnce(child);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!result?.ok) throw new Error("launch failed");
      child.controlOutput.write(jobReply(1));
      await vi.advanceTimersByTimeAsync(0);
      const later = { pid: 300, parentPid: 200, createdAt: "300" };
      os.table.push({ pid: 200, parentPid: 100, createdAt: "200" }, later);
      await vi.advanceTimersByTimeAsync(10_000);
      child.emit("exit", null);
      child.controlOutput.end();
      os.setListing(() => [later]);
      verifierWithoutReceipt(setup, "exited");
      const stopped = await setup.supervisor.waitForCompleteTreeExit(result.tree, 1_000);
      expect(stopped.status).toBe("recovery-required");
      expect(os.listings()).toBe(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(os.listings()).toBe(1);
      os.setListing(() => [otherProcess]);
      expect((await setup.supervisor.reconcile(result.tree)).status).toBe("reaped");
      expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
      expect(os.killed).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(preparationResults)(
    "reconciles by observation only if the verifier preparation never ran (%s)",
    async (verdict, canObserve) => {
      const { setup, os, tree } = await lostJob();
      os.setListing(() => [otherProcess]);
      const first = await withHelperPreparationFailure(verdict, () =>
        setup.supervisor.waitForCompleteTreeExit(tree, 1000),
      );
      expect(first.status).toBe(canObserve ? "reaped" : "recovery-required");
      expect(setup.spawnHelper).toHaveBeenCalledOnce();
      expect(os.killed).toEqual([]);
      expect(proofOf(setup, "runtime.confinement.job-reconciled").line).toContain(
        canObserve ? "process-table" : "helper",
      );
    },
  );

  it("recognizes a verifier with no PID without relying on a known Windows error code", async () => {
    const { setup, os, tree } = await lostJob();
    os.setListing(() => [otherProcess]);
    setup.spawnHelper.mockImplementationOnce(() => {
      throw new HelperNotCreated(
        Promise.resolve(
          Object.assign(new Error("not started"), {
            code: "EFTYPE",
            syscall: "spawn verifier.exe",
            errno: -4000,
          }),
        ),
      );
    });
    const first = await setup.supervisor.waitForCompleteTreeExit(tree, 1000);
    expect(first.status).toBe("reaped");
    expect(await setup.supervisor.reconcile(tree)).toEqual(first);
    expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
    expect(os.killed).toEqual([]);
  });

  it("uses a fresh process table after losing a helper that Windows will not start again", async () => {
    const { setup, os, tree } = await lostJob();
    os.table.splice(0, 3, { pid: 500, parentPid: 1, createdAt: "300" });
    setup.spawnHelper.mockImplementationOnce(() => {
      throw Object.assign(new Error("blocked"), { code: "EACCES" });
    });
    const first = await setup.supervisor.waitForCompleteTreeExit(tree, 1000);
    expect(first.status).toBe("reaped");
    expect(tree.runtimeExitCode?.(0)).toBeNull();
    expect(await setup.supervisor.reconcile(tree)).toEqual(first);
    expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
    expect(os.killed).toEqual([]);
    expect(proofOf(setup, "runtime.confinement.job-reconciled").line).toContain("process-table");
  });

  it("rechecks lost helper descendants on explicit reconcile without signalling stale ids", async () => {
    const { setup, os, tree } = await lostJob();
    os.table.splice(0, 2);
    setup.spawnHelper.mockImplementationOnce(() => {
      throw Object.assign(new Error("blocked"), { code: "UNKNOWN" });
    });
    const first = await setup.supervisor.waitForCompleteTreeExit(tree, 1000);
    expect(first.status).toBe("recovery-required");
    expect(await setup.backend.waitForCompleteTreeExit(tree, 1000)).toBe(false);
    os.setListing(() => undefined);
    expect(await setup.backend.reconcileTreeExit(tree)).toBe(false);
    os.setListing(() => [{ pid: 300, parentPid: 200, createdAt: "300" }]);
    expect(await setup.backend.reconcileTreeExit(tree)).toBe(false);
    os.setListing(() => [{ pid: 500, parentPid: 1, createdAt: "500" }]);
    const results = await Promise.all([
      setup.backend.reconcileTreeExit(tree),
      setup.backend.reconcileTreeExit(tree),
    ]);
    expect(results).toEqual([true, true]);
    expect(os.listings()).toBe(1);
    expect(os.killed).toEqual([]);
    expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
  });

  it("cannot infer an empty job from an unobserved launch and a later unrelated list", async () => {
    const { setup, os, tree } = await lostJob(false);
    os.setListing(() => [{ pid: 500, parentPid: 1, createdAt: "300" }]);
    setup.spawnHelper.mockImplementationOnce(() => {
      throw Object.assign(new Error("blocked"), { code: "EPERM" });
    });
    expect(await setup.backend.waitForCompleteTreeExit(tree, 1000)).toBe(false);
    expect(await setup.backend.reconcileTreeExit(tree)).toBe(false);
    expect(os.killed).toEqual([]);
  });

  it("does not substitute table evidence for a damaged reconciliation receipt", async () => {
    const { setup, os, tree } = await lostJob();
    os.table.splice(0, 3, { pid: 500, parentPid: 1, createdAt: "300" });
    setup.spawnHelper.mockImplementationOnce(() => {
      const verifier = new FakeHelper();
      queueMicrotask(() => {
        verifier.emit("exit", 0);
        verifier.controlOutput.end(jobReply(2).subarray(0, 7));
      });
      return verifier;
    });
    expect(await setup.backend.waitForCompleteTreeExit(tree, 1000)).toBe(false);
    expect(await setup.backend.reconcileTreeExit(tree)).toBe(false);
    expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
  });

  async function expectOriginalJobRecovery(
    setup: WindowsSetup,
    tree: RuntimeProcessTree,
  ): Promise<void> {
    setup.spawnHelper.mockImplementationOnce(() => {
      const verifier = new FakeHelper();
      queueMicrotask(() => {
        verifier.emit("exit", 0);
        verifier.controlOutput.end(jobReply(2));
      });
      return verifier;
    });
    const [recovered, joined] = await Promise.all([
      setup.supervisor.reconcile(tree),
      setup.backend.reconcileTreeExit(tree),
    ]);
    expect(joined).toBe(true);
    if (recovered.status !== "reaped") throw new Error("expected a complete job receipt");
    const { runId, treeBindingId, recoveryHandle } = setup.request;
    expect(verifyRuntimeReapReceipt(recovered.receipt, runId, treeBindingId)).toBe(true);
    expect(recovered.receipt.treeId).toBe(recoveryHandle);
    expect(tree.runtimeExitCode?.(0)).toBeNull();
    expect(await setup.supervisor.reconcile(tree)).toEqual(recovered);
    expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
    expect(setup.spawnHelper.mock.calls[1]?.[1]).toEqual(["--reconcile", recoveryHandle]);
    expect(setup.activityLog.events).toContainEqual(
      expect.objectContaining({
        op: "runtime.confinement.job-reconciled",
        correlationId: runId,
        extra: expect.objectContaining({ proofSource: "helper", outcome: "proven" }) as unknown,
      }),
    );
  }

  it.each(["missing", "damaged", "complete"] as const)(
    "reconciles an exited helper only after both waits and clean EOF with a %s original receipt",
    async (receipt) => {
      const { setup, child, tree, os } = await started();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        for (const signal of ["graceful", "force"] as const) {
          setup.supervisor.terminate(tree, signal);
          const waiting = setup.supervisor.waitForCompleteTreeExit(tree, 1_000);
          await vi.advanceTimersByTimeAsync(1_000);
          expect(await waiting).toEqual({ status: "recovery-required" });
        }
        expect(await setup.backend.reconcileTreeExit(tree)).toBe(false);
        const drained = once(child.controlOutput, "end");
        child.emit("exit", receipt === "complete" ? 0 : null);
        expect(await setup.backend.reconcileTreeExit(tree)).toBe(false);
        if (receipt === "complete") child.controlOutput.write(jobReply(2));
        if (receipt === "damaged") child.controlOutput.write(jobReply(2).subarray(0, 7));
        child.controlOutput.end();
        await drained;
        expect(setup.spawnHelper).toHaveBeenCalledOnce();
        if (receipt === "missing") await expectOriginalJobRecovery(setup, tree);
        else {
          const result = await setup.supervisor.reconcile(tree);
          expect(result.status).toBe(receipt === "complete" ? "reaped" : "recovery-required");
          expect(setup.spawnHelper).toHaveBeenCalledOnce();
        }
        expect(os.spawned).toEqual([]);
        expect(os.killed).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Use real source hashing, copy writes and cleanup on every host. Only the Windows security
  // boundary and the passage of time are controlled here.
  async function duringReconciliation(
    check: (setup: WindowsSetup, tree: RuntimeProcessTree) => Promise<void>,
    expiry: "before-dispatch" | "dispatched" = "dispatched",
  ): Promise<void> {
    const { setup, child, tree } = await started();
    const drained = once(child.controlOutput, "end");
    child.emit("exit", null);
    child.controlOutput.end();
    await drained;
    const platform = process.platform;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      vi.spyOn(custody, "windowsHelperCopyCustody").mockImplementation(() => {
        throw new Error("synchronous custody cannot honor the reconciliation deadline");
      });
      await check(setup, tree);
      expect(proofOf(setup, "runtime.confinement.job-reconciled").line).toContain("unproven");
      expect(setup.activityLog.events).toContainEqual(
        expect.objectContaining({
          op: "runtime.confinement.failed",
          correlationId: setup.request.runId,
          errorKind: "timeout",
        }),
      );
      expect(await setup.backend.waitForCompleteTreeExit(tree, 1_000)).toBe(false);
      if (expiry === "before-dispatch") {
        expect(setup.spawnHelper).toHaveBeenCalledOnce();
        vi.mocked(custody.prepareWindowsHelperCopyCustody).mockResolvedValue({
          root: dirname(setup.paths.helper),
          protect: () => Promise.resolve(),
          attest: () => Promise.resolve(),
        });
        await expectOriginalJobRecovery(setup, tree);
      } else {
        expect(await setup.backend.reconcileTreeExit(tree)).toBe(false);
        expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
      }
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  }

  async function expectDiscardedOnce(directory: string): Promise<void> {
    const removals = vi.mocked(rm).mock;
    const indexes = removals.calls.flatMap(([path], index) => (path === directory ? [index] : []));
    expect(indexes).toHaveLength(1);
    const [index] = indexes;
    if (index === undefined) throw new Error("helper copy was never discarded");
    const result = removals.results[index];
    if (result?.type !== "return") throw new Error("missing helper cleanup");
    await result.value;
    expect(existsSync(directory)).toBe(false);
  }

  type CheckPhase = "before-dispatch" | "after-dispatch" | "partial";
  const checkMs = 5_000;

  function stallVerifier(setup: WindowsSetup, phase: CheckPhase): Promise<undefined> {
    const entered = deferred<undefined>();
    vi.spyOn(custody, "prepareWindowsHelperCopyCustody").mockImplementation(async (signal) => {
      if (phase === "before-dispatch") {
        entered.resolve(undefined);
        await once(signal, "abort");
        signal.throwIfAborted();
      }
      return {
        root: dirname(setup.paths.helper),
        protect: (): Promise<void> => Promise.resolve(),
        attest: (): Promise<void> => Promise.resolve(),
      };
    });
    setup.spawnHelper.mockImplementationOnce(() => {
      const verifier = new FakeHelper();
      if (phase === "partial") verifier.controlOutput.write(jobReply(2).subarray(0, 7));
      entered.resolve(undefined);
      return Object.assign(verifier, {
        stopHelper(): void {
          verifier.emit("exit", null);
          verifier.controlOutput.end();
        },
      });
    });
    return entered.promise;
  }

  async function duringVerifierTimeout(
    { setup, tree, os }: Awaited<ReturnType<typeof lostJob>>,
    phase: CheckPhase,
    inspect: (
      pending: ReturnType<RuntimeProcessSupervisor["waitForCompleteTreeExit"]>,
    ) => Promise<void>,
    checkEvent = true,
  ): Promise<void> {
    const platform = process.platform;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      const entered = stallVerifier(setup, phase);
      const stopTree = vi.spyOn(os.host, "killTree");
      const pending = setup.supervisor.waitForCompleteTreeExit(tree, checkMs);
      void pending.catch(() => undefined);
      await Promise.race([entered, pending]);
      await vi.advanceTimersByTimeAsync(checkMs);
      await inspect(pending);
      expect(stopTree).not.toHaveBeenCalled();
      expect(os.killed).toEqual([]);
      expect(setup.spawnHelper).toHaveBeenCalledTimes(phase === "before-dispatch" ? 1 : 2);
      if (checkEvent)
        expect(setup.activityLog.events).toContainEqual(
          expect.objectContaining({
            op: "runtime.confinement.job-reconciled",
            correlationId: setup.request.runId,
            extra: expect.objectContaining({
              proofSource: "helper",
              outcome: "unproven",
              timeoutPhase: phase === "partial" ? "after-dispatch" : phase,
            }) as unknown,
          }),
        );
      if (phase !== "before-dispatch")
        await expectDiscardedOnce(dirname(String(setup.spawnHelper.mock.calls[1]?.[0])));
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  }

  it.each(["before-dispatch", "after-dispatch"] as const)(
    "gives the independent table a fresh existing wait after verifier timeout %s",
    async (phase) => {
      const job = await lostJob();
      const final = deferred<UnguardedProcessEntry[]>();
      const list = vi.spyOn(job.os.host, "listProcesses").mockReturnValueOnce(final.promise);
      await duringVerifierTimeout(job, phase, async (pending) => {
        expect(list).toHaveBeenCalledExactlyOnceWith(true);
        await vi.advanceTimersByTimeAsync(checkMs - 1);
        final.resolve([otherProcess]);
        const stopped = await pending;
        expect(stopped.status).toBe("reaped");
        expect(job.tree.runtimeExitCode?.(0)).toBeNull();
        expect(await job.setup.supervisor.reconcile(job.tree)).toEqual(stopped);
        expect(job.setup.activityLog.events).toContainEqual(
          expect.objectContaining({
            op: "runtime.confinement.job-reconciled",
            correlationId: job.setup.request.runId,
            extra: expect.objectContaining({
              proofSource: "process-table",
              outcome: "proven",
            }) as unknown,
          }),
        );
      });
    },
  );

  it("rechecks a surviving process only by observation after a dispatched verifier times out", async () => {
    const job = await lostJob();
    job.os.setListing(() => [{ pid: 200, parentPid: 100, createdAt: "200" }]);
    await duringVerifierTimeout(job, "after-dispatch", async (pending) => {
      expect((await pending).status).toBe("recovery-required");
      expect(job.os.listings()).toBe(1);
      job.os.setListing(() => undefined);
      expect((await job.setup.supervisor.reconcile(job.tree)).status).toBe("recovery-required");
      job.os.setListing(() => [otherProcess]);
      expect((await job.setup.supervisor.reconcile(job.tree)).status).toBe("reaped");
      expect(job.os.listings()).toBe(1);
    });
  });

  it("keeps a possible child when supervisor creation time is missing after verifier timeout", async () => {
    const job = await interruptedLaunch(true);
    job.os.setListing(() => [{ pid: 81, parentPid: 80, createdAt: "90" }]);
    await duringVerifierTimeout(job, "after-dispatch", async (pending) => {
      expect((await pending).status).toBe("recovery-required");
      expect(job.os.listings()).toBe(1);
      job.os.setListing(() => [otherProcess]);
      expect((await job.setup.supervisor.reconcile(job.tree)).status).toBe("root-exited");
    });
  });

  it("does not grant the independent table more than its own existing wait", async () => {
    const job = await lostJob();
    const final = deferred<UnguardedProcessEntry[]>();
    const list = vi.spyOn(job.os.host, "listProcesses").mockReturnValueOnce(final.promise);
    await duringVerifierTimeout(job, "after-dispatch", async (pending) => {
      expect(list).toHaveBeenCalledExactlyOnceWith(true);
      await vi.advanceTimersByTimeAsync(checkMs);
      expect(await Promise.race([pending, Promise.resolve("still waiting")])).toMatchObject({
        status: "recovery-required",
      });
      final.resolve([otherProcess]);
      expect(job.setup.activityLog.events).toContainEqual(
        expect.objectContaining({
          op: "runtime.confinement.job-reconciled",
          correlationId: job.setup.request.runId,
          extra: expect.objectContaining({
            proofSource: "process-table",
            outcome: "unproven",
            timeoutPhase: "process-table",
          }) as unknown,
        }),
      );
    });
  });

  it("does not turn a partial verifier packet into an empty reply at its deadline", async () => {
    const job = await lostJob();
    job.os.setListing(() => [otherProcess]);
    await duringVerifierTimeout(job, "partial", async (pending) => {
      expect((await pending).status).toBe("recovery-required");
      expect((await job.setup.supervisor.reconcile(job.tree)).status).toBe("recovery-required");
      expect(job.os.listings()).toBe(0);
    });
  });

  it("retains the independent proof when the job-check event cannot be written", async () => {
    const job = await lostJob();
    job.os.setListing(() => [otherProcess]);
    const sink = job.setup.activityLog;
    const write = sink.write.bind(sink);
    let rejected = 0;
    vi.spyOn(sink, "write").mockImplementation((event) => {
      if (event.op === "runtime.confinement.job-reconciled") {
        rejected += 1;
        throw new Error("job check event unavailable");
      }
      write(event);
    });
    await duringVerifierTimeout(
      job,
      "after-dispatch",
      async (pending) => {
        expect((await pending).status).toBe("reaped");
        expect(rejected).toBe(2);
        expect(job.os.listings()).toBe(1);
      },
      false,
    );
  });

  it("retains a dispatched verifier setup failure across a delayed deadline", async () => {
    const { setup, tree, os } = await lostJob();
    os.setListing(() => [otherProcess]);
    const platform = process.platform;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      vi.spyOn(custody, "prepareWindowsHelperCopyCustody").mockResolvedValue({
        root: dirname(setup.paths.helper),
        protect: (): Promise<void> => Promise.resolve(),
        attest: (): Promise<void> => Promise.resolve(),
      });
      setup.spawnHelper.mockImplementationOnce(() => {
        const elapsed = performance.now() + checkMs + 1;
        vi.spyOn(performance, "now").mockReturnValue(elapsed);
        throw new TypeError("native-runtime-helper-pipes-unavailable");
      });
      expect((await setup.supervisor.waitForCompleteTreeExit(tree, checkMs)).status).toBe(
        "recovery-required",
      );
      expect((await setup.supervisor.reconcile(tree)).status).toBe("recovery-required");
      expect(os.listings()).toBe(0);
      expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("aborts stalled reconciliation custody without waiting for the OS to return", async () => {
    await duringReconciliation(async (setup, tree) => {
      const entered = deferred<AbortSignal>();
      const release = deferred<undefined>();
      vi.spyOn(custody, "prepareWindowsHelperCopyCustody").mockImplementation(async (signal) => {
        entered.resolve(signal);
        await release.promise;
        signal.throwIfAborted();
        throw new Error("unexpected release before cancellation");
      });
      const pending = setup.backend.waitForCompleteTreeExit(tree, 1_000);
      try {
        const signal = await Promise.race([entered.promise, pending]);
        expect(signal).toBeInstanceOf(AbortSignal);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(signal).toMatchObject({ aborted: true });
        expect(await Promise.race([pending, Promise.resolve("still waiting")])).toBe(false);
        expect(setup.spawnHelper).toHaveBeenCalledOnce();
      } finally {
        release.resolve(undefined);
      }
    }, "before-dispatch");
  });

  it("discards a verified copy if elapsed time expires before reconciliation dispatch", async () => {
    await duringReconciliation(async (setup, tree) => {
      let elapsed = 0;
      let directory = "";
      vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      const root = dirname(setup.paths.helper);
      const expire = (): void => {
        // A delayed timer callback must never extend permission to launch.
        elapsed = 1_000;
      };
      vi.mocked(custody.windowsHelperCopyCustody).mockReturnValue({
        root,
        protect: () => undefined,
        attest: expire,
      });
      vi.spyOn(custody, "prepareWindowsHelperCopyCustody").mockResolvedValue({
        root,
        protect: () => Promise.resolve(),
        attest: (copy) => {
          directory = copy.path;
          expire();
          return Promise.resolve();
        },
      });
      expect(await setup.backend.waitForCompleteTreeExit(tree, 1_000)).toBe(false);
      expect(setup.spawnHelper).toHaveBeenCalledOnce();
      await expectDiscardedOnce(directory);
    }, "before-dispatch");
  });

  it.each(["control", "creation"] as const)(
    "shares one reconciliation budget through the %s wait and removes the copy once",
    async (stage) => {
      await duringReconciliation(async (setup, tree) => {
        vi.mocked(custody.windowsHelperCopyCustody).mockReturnValue({
          root: dirname(setup.paths.helper),
          protect: () => undefined,
          attest: () => {
            vi.advanceTimersByTime(800);
          },
        });
        vi.spyOn(custody, "prepareWindowsHelperCopyCustody").mockResolvedValue({
          root: dirname(setup.paths.helper),
          protect: () => Promise.resolve(),
          attest: () => vi.advanceTimersByTimeAsync(800).then(() => undefined),
        });
        const spawned = deferred<string>();
        const creation = deferred<Error>();
        const verifier = new FakeHelper();
        const stopHelper = vi.fn(() => {
          verifier.emit("exit", null);
          verifier.emit("error", new Error("pipe closed"));
        });
        setup.spawnHelper.mockImplementationOnce((path: string) => {
          spawned.resolve(dirname(path));
          if (stage === "creation") throw new HelperNotCreated(creation.promise);
          return Object.assign(verifier, { stopHelper });
        });
        const pending = setup.backend.waitForCompleteTreeExit(tree, 1_000);
        try {
          const directory = await Promise.race([spawned.promise, pending]);
          if (typeof directory !== "string") throw new Error("reconciliation never dispatched");
          await vi.advanceTimersByTimeAsync(200);
          expect(await Promise.race([pending, Promise.resolve("still waiting")])).toBe(false);
          expect(stopHelper).toHaveBeenCalledTimes(stage === "creation" ? 0 : 1);
          expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
          await expectDiscardedOnce(directory);
        } finally {
          creation.resolve(new Error("late creation error"));
        }
      });
    },
  );

  it("refuses a clean reconciliation receipt arriving after a delayed timeout callback", async () => {
    await duringReconciliation(async (setup, tree) => {
      let elapsed = 0;
      vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      const root = dirname(setup.paths.helper);
      vi.mocked(custody.windowsHelperCopyCustody).mockReturnValue({
        root,
        protect: () => undefined,
        attest: () => undefined,
      });
      vi.spyOn(custody, "prepareWindowsHelperCopyCustody").mockResolvedValue({
        root,
        protect: () => Promise.resolve(),
        attest: () => Promise.resolve(),
      });
      setup.spawnHelper.mockImplementationOnce(() => {
        const verifier = new FakeHelper();
        queueMicrotask(() => {
          elapsed = 1_001;
          verifier.emit("exit", 0);
          verifier.controlOutput.end(jobReply(2));
        });
        return verifier;
      });
      expect(await setup.backend.waitForCompleteTreeExit(tree, 1_000)).toBe(false);
      expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
      await expectDiscardedOnce(dirname(String(setup.spawnHelper.mock.calls[1]?.[0])));
    });
  });

  it.each(["proof", "partial", "active", "trailing", "failed", "refused"])(
    "requires one clean reconciliation of the original job after a killed helper (%s)",
    async (outcome) => {
      const { setup, child, tree, os } = await started();
      child.emit("exit", null);
      child.controlOutput.end();
      setup.spawnHelper.mockImplementationOnce(() => {
        if (outcome === "refused")
          throw Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" });
        const verifier = new FakeHelper();
        queueMicrotask(() => {
          const proof = jobReply(2, outcome === "active" ? 1 : 0);
          verifier.controlOutput.write(proof.subarray(0, 7));
          verifier.emit("exit", outcome === "failed" ? 1 : 0);
          if (outcome !== "partial") verifier.controlOutput.write(proof.subarray(7));
          if (outcome === "trailing") verifier.controlOutput.write(Buffer.from([0]));
          verifier.controlOutput.end();
        });
        return verifier;
      });
      const first = await setup.supervisor.waitForCompleteTreeExit(tree, 1000);
      const again = await setup.supervisor.reconcile(tree);
      expect(setup.spawnHelper).toHaveBeenCalledTimes(2);
      expect(setup.spawnHelper.mock.calls[1]?.[1]).toEqual([
        "--reconcile",
        setup.request.recoveryHandle,
      ]);
      expect(setup.spawnHelper.mock.calls[1]?.[0]).not.toBe(setup.spawnHelper.mock.calls[0]?.[0]);
      expect(first.status).toBe(outcome === "proof" ? "reaped" : "recovery-required");
      expect(again).toEqual(first);
      const event = proofOf(setup, "runtime.confinement.job-reconciled");
      expect(
        expectActivityLogProof("runtime.confinement.job-reconciled.emitted-line", event.line),
      ).toMatchObject({
        correlationId: "run-4931",
        outcome: outcome === "proof" ? "proven" : "unproven",
      });
      expect(os.spawned).toHaveLength(0);
    },
  );

  it("never tries to terminate a named job on a control error while the helper is alive", async () => {
    const { setup, child, tree } = await started();
    child.controlOutput.emit("error", new Error("read"));
    expect(await setup.backend.waitForCompleteTreeExit(tree, 1000)).toBe(false);
    expect(setup.spawnHelper).toHaveBeenCalledOnce();
    child.emit("exit", null);
  });

  it("uses a late native receipt without another launch", async () => {
    const { setup, child, tree } = await started();
    child.emit("exit", 0);
    const waiting = setup.backend.waitForCompleteTreeExit(tree, 1000);
    child.controlOutput.end(jobReply(2));
    expect(await waiting).toBe(true);
    expect(setup.spawnHelper).toHaveBeenCalledOnce();
  });
});

function quietHelperProbe(): EventEmitter & {
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly stdin: PassThrough;
  readonly kill: ReturnType<typeof vi.fn>;
  readonly unref: ReturnType<typeof vi.fn>;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr],
    kill: vi.fn(),
    unref: vi.fn(),
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  stdout.on("end", () => {
    if (!exited) child.emit("exit", 0);
  });
  return child;
}

describe("a start check that only needs time", () => {
  const ANSWER = '{"schemaVersion":1,"ownedStdio":"windows-job"}\n';

  async function lateStart(answerAfterMs: number | undefined): Promise<{
    setup: WindowsSetup;
    child: ReturnType<typeof quietHelperProbe>;
    started: Promise<unknown>;
  }> {
    const child = quietHelperProbe();
    createProcess.mockReturnValueOnce(child);
    const setup = windowsSetup(probeWindowsHelperLaunch, fakeHost([]).host);
    const started = Promise.resolve(
      setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission),
    );
    await vi.waitFor(() => {
      expect(createProcess).toHaveBeenCalled();
    });
    if (answerAfterMs !== undefined) {
      await vi.advanceTimersByTimeAsync(answerAfterMs);
      child.stdout.end(ANSWER);
    }
    return { setup, child, started };
  }

  const ops = (setup: WindowsSetup, op: string): number =>
    setup.activityLog.events.filter((event) => event.op === op).length;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts guarded when the answer comes after the first five seconds", async () => {
    const { setup, started } = await lateStart(WINDOWS_PROGRAM_START_MS + 1_000);
    await expect(started).resolves.toMatchObject({ ok: true });
    await expect(started).resolves.not.toHaveProperty("processGuardUnavailable");
    expect(setup.spawnHelper).toHaveBeenCalledOnce();
    expect(ops(setup, "runtime.process-guard.unavailable")).toBe(0);
  });

  it("goes on without the guard only after a minute of silence, and says why", async () => {
    const { setup, started } = await lateStart(undefined);
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS - 1_000);
    expect(ops(setup, "runtime.process-guard.unavailable")).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(started).resolves.toMatchObject({ ok: true, processGuardUnavailable: true });
    expect(windowsStartCheckUnanswered(setup.request.runId)).toBe(true);
  });

  it("keeps the refusal standing while a program that stayed silent is asked again", async () => {
    const first = quietHelperProbe();
    const second = quietHelperProbe();
    const spawn = vi
      .fn()
      .mockReturnValueOnce(first as unknown)
      .mockReturnValueOnce(second as unknown);
    const source = { path: "helper", identity: "silent-then-closed" };
    const probe = {
      program: "runtime-supervisor" as const,
      spawn,
      expected: [Buffer.from(ANSWER)],
    };
    const waited = probeWindowsProgram(probe, admission.signal, source);
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
    await expect(waited).resolves.toBe("probe-waiting");
    // A person closes the message program; a Workbench open asks again.
    first.emit("exit", 0);
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(0);
    reopenWindowsProgramProbes();
    let told: string | undefined;
    void probeWindowsProgram(probe, admission.signal, source).then((outcome) => (told = outcome));
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_START_MS - 1);
    expect(told).toBeUndefined();
    // After the short limit the earlier refusal answers: no second minute.
    await vi.advanceTimersByTimeAsync(1);
    expect(told).toBe("probe-silent-exit");
    await vi.advanceTimersByTimeAsync(3_000);
    second.stdout.end(ANSWER);
    await vi.advanceTimersByTimeAsync(0);
    await expect(probeWindowsProgram(probe, admission.signal, source)).resolves.toBe("started");
  });

  it("takes a quick answer over the earlier refusal when a silent program is asked again", async () => {
    const first = quietHelperProbe();
    const second = quietHelperProbe();
    const spawn = vi
      .fn()
      .mockReturnValueOnce(first as unknown)
      .mockReturnValueOnce(second as unknown);
    const source = { path: "helper", identity: "silent-then-quick" };
    const probe = {
      program: "runtime-supervisor" as const,
      spawn,
      expected: [Buffer.from(ANSWER)],
    };
    const waited = probeWindowsProgram(probe, admission.signal, source);
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
    await waited;
    first.emit("exit", 0);
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(0);
    reopenWindowsProgramProbes();
    const again = probeWindowsProgram(probe, admission.signal, source);
    await vi.advanceTimersByTimeAsync(100);
    second.stdout.end(ANSWER);
    await expect(again).resolves.toBe("started");
  });

  it.each([
    [
      "Keiko closes",
      (_child: EventEmitter): void => {
        releaseWindowsProgramProbes();
      },
    ],
    [
      "the start fails in transport",
      (child: EventEmitter): void => {
        child.emit("error", Object.assign(new Error("busy"), { code: "EBUSY" }));
      },
    ],
  ])("gives no old refusal to a waiting caller when %s", async (name, end) => {
    const first = quietHelperProbe();
    const second = quietHelperProbe();
    const spawn = vi
      .fn()
      .mockReturnValueOnce(first as unknown)
      .mockReturnValueOnce(second as unknown);
    const source = { path: "helper", identity: `silent-then-${name}` };
    const probe = {
      program: "runtime-supervisor" as const,
      spawn,
      expected: [Buffer.from(ANSWER)],
    };
    const waited = probeWindowsProgram(probe, admission.signal, source);
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
    await waited;
    first.emit("exit", 0);
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(0);
    reopenWindowsProgramProbes();
    const ended = expect(probeWindowsProgram(probe, admission.signal, source)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(100);
    end(second);
    await ended;
  });

  it("lets go of a program still being waited for when Keiko closes", async () => {
    const child = quietHelperProbe();
    const unref = vi.spyOn(child, "unref");
    const waited = probeWindowsProgram(
      {
        program: "runtime-supervisor" as const,
        spawn: () => child as never,
        expected: [Buffer.from(ANSWER)],
      },
      admission.signal,
      { path: "helper", identity: "still-asked-at-close" },
    );
    const ended = expect(waited).rejects.toThrow();
    releaseWindowsProgramProbes();
    await ended;
    expect(unref).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks a silent program again without a second one beside it or an unhandled failure", async () => {
    const first = quietHelperProbe();
    const second = quietHelperProbe();
    const spawn = vi
      .fn()
      .mockReturnValueOnce(first as unknown)
      .mockReturnValueOnce(second as unknown);
    const source = { path: "helper", identity: "silent-recheck-fails" };
    const probe = {
      program: "runtime-supervisor" as const,
      spawn,
      expected: [Buffer.from(ANSWER)],
    };
    const waited = probeWindowsProgram(probe, admission.signal, source);
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
    await expect(waited).resolves.toBe("probe-waiting");
    first.emit("exit", 0);
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(0);
    reopenWindowsProgramProbes();
    const again = probeWindowsProgram(probe, admission.signal, source);
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_START_MS);
    await expect(again).resolves.toBe("probe-silent-exit");
    // A further Workbench open while that one is still being asked starts nothing.
    reopenWindowsProgramProbes();
    await expect(
      probeWindowsProgram(probe, admission.signal, source, "workbench-open"),
    ).resolves.toBe("probe-silent-exit");
    expect(spawn).toHaveBeenCalledTimes(2);
    second.emit("error", Object.assign(new Error("busy"), { code: "EBUSY" }));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("records how long the check took until its verdict", async () => {
    const child = quietHelperProbe();
    const activityLog = createBufferedServerLogSink();
    const verdict = probeWindowsProgram(
      {
        program: "runtime-supervisor",
        activityLog,
        spawn: () => child as unknown as ChildProcessWithoutNullStreams,
        expected: [Buffer.from(ANSWER)],
      },
      admission.signal,
    );
    await vi.advanceTimersByTimeAsync(7_000);
    child.stdout.end(ANSWER);
    await expect(verdict).resolves.toBe("started");
    const line = activityLog.events.find(
      (event) => event.op === "runtime.windows-start-check.completed",
    );
    if (line === undefined) throw new Error("expected the timing line");
    expect(
      expectActivityLogProof(
        "runtime.windows-start-check.completed.emitted-line",
        formatActivityLogProofLine(line),
      ),
    ).toMatchObject({ program: "runtime-supervisor", outcome: "started", durationMs: 7_000 });
  });

  it("asks a silent program once and lets a late answer guard the next check", async () => {
    const child = quietHelperProbe();
    const spawn = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams);
    const source = { path: "helper", identity: "silent-then-late" };
    const probe = {
      program: "runtime-supervisor" as const,
      spawn,
      expected: [Buffer.from(ANSWER)],
    };
    const first = probeWindowsProgram(probe, admission.signal, source);
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
    await expect(first).resolves.toBe("probe-waiting");
    // The next task is told at once: no second minute.
    await expect(probeWindowsProgram(probe, admission.signal, source)).resolves.toBe(
      "probe-waiting",
    );
    child.stdout.end(ANSWER);
    await vi.advanceTimersByTimeAsync(0);
    await expect(probeWindowsProgram(probe, admission.signal, source)).resolves.toBe("started");
    expect(spawn).toHaveBeenCalledOnce();
  });
});

describe("the helper launch probe", () => {
  it.each([0, 1])(
    "remembers a supervisor probe that writes to stderr and exits %s without identifying itself",
    async (code) => {
      const child = quietHelperProbe();
      createProcess.mockReturnValueOnce(child);
      const source = { path: "helper", identity: `stderr-exit-${String(code)}` };
      const started = probeWindowsHelperLaunch("helper", admission.signal, source);
      child.stderr.end(
        code === 0 ? Buffer.from("private detail") : Buffer.alloc(2 * 1024 * 1024, 65),
      );
      child.emit("exit", code);
      child.stdout.end();
      await expect(started).resolves.toBe("probe-silent-exit");
      await expect(probeWindowsHelperLaunch("helper", admission.signal, source)).resolves.toBe(
        "probe-silent-exit",
      );
      expect(createProcess).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    },
  );

  it("leaves a silent live process alone when the native startup deadline ends", async () => {
    vi.useFakeTimers();
    try {
      const child = quietHelperProbe();
      createProcess.mockReturnValueOnce(child);
      const result = probeWindowsHelperLaunch("helper", admission.signal);
      await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
      await expect(result).resolves.toBe("probe-waiting");
      expect(createProcess).toHaveBeenCalledOnce();
      expect(child.kill).not.toHaveBeenCalled();
      expect(child.unref).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("remembers foreign output once the process exits", async () => {
    const child = quietHelperProbe();
    createProcess.mockReturnValueOnce(child);
    const started = probeWindowsHelperLaunch("helper", admission.signal);
    child.stdout.write("different application");
    child.emit("exit", 0);
    await expect(started).resolves.toBe("probe-mismatch");
    expect(child.kill).not.toHaveBeenCalled();
    expect(createProcess).toHaveBeenCalledOnce();
  });

  it("accepts a fragmented correct answer shortly before the deadline", async () => {
    vi.useFakeTimers();
    try {
      const child = quietHelperProbe();
      createProcess.mockReturnValueOnce(child);
      const started = probeWindowsHelperLaunch("helper", admission.signal);
      child.stdout.write('{"schemaVersion":1,');
      await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_START_MS - 1);
      child.stdout.write('"ownedStdio":"windows-job"}\r\n');
      await expect(started).resolves.toBe("started");
      expect(createProcess).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a late answer from the same probe on the next run and retains its copy until close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const child = quietHelperProbe();
      createProcess.mockReturnValueOnce(child);
      const { helper } = fixture();
      const source = { path: helper, identity: "late" };
      const first = probeWindowsHelperLaunch("slow-copy", admission.signal, source);
      await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
      await expect(first).resolves.toBe("probe-waiting");
      const remove = vi.fn(() => Promise.resolve());
      await releaseAfterWindowsProbe("slow-copy", remove);
      expect(remove).not.toHaveBeenCalled();
      await expect(probeWindowsHelperLaunch("other-copy", admission.signal, source)).resolves.toBe(
        "probe-waiting",
      );
      child.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
      await vi.advanceTimersByTimeAsync(0);
      await expect(probeWindowsHelperLaunch("next-copy", admission.signal, source)).resolves.toBe(
        "started",
      );
      expect(remove).not.toHaveBeenCalled();
      child.emit("close", 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(remove).toHaveBeenCalledOnce();
      expect(createProcess).toHaveBeenCalledOnce();
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a newer refusal even when the watched copy answers correctly", async () => {
    const child = quietHelperProbe();
    createProcess.mockReturnValueOnce(child);
    const { helper } = fixture();
    const source = { path: helper, identity: "newer-refusal" };
    const pending = probeWindowsHelperLaunch("old-copy", admission.signal, source);
    rememberWindowsProgramRefusal(source, "probe-silent-exit");
    child.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
    await expect(pending).resolves.toBe("started");
    await expect(probeWindowsHelperLaunch("new-copy", admission.signal, source)).resolves.toBe(
      "probe-silent-exit",
    );
    expect(createProcess).toHaveBeenCalledOnce();
  });

  it("asks a program anew once a launch met its refusal, and keeps a refusal it already knows", async () => {
    const good = '{"schemaVersion":1,"ownedStdio":"windows-job"}\n';
    const first = quietHelperProbe();
    createProcess.mockReturnValueOnce(first).mockImplementationOnce(() => {
      throw Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
    });
    const { helper } = fixture();
    const source = { path: helper, identity: "refused-at-launch" };
    const started = probeWindowsHelperLaunch("first-copy", admission.signal, source);
    first.stdout.end(good);
    await expect(started).resolves.toBe("started");
    forgetWindowsProgramStart(source);
    await expect(probeWindowsHelperLaunch("next-copy", admission.signal, source)).resolves.toBe(
      "spawn-refused",
    );
    rememberWindowsProgramRefusal(source, "probe-silent-exit");
    forgetWindowsProgramStart(source);
    await expect(probeWindowsHelperLaunch("last-copy", admission.signal, source)).resolves.toBe(
      "probe-silent-exit",
    );
    expect(createProcess).toHaveBeenCalledTimes(2);
  });

  // The start relies on the answer from the opening, so the launch is what meets a block since then:
  // everything here is the production path, only the operating system's process creation is not.
  it("starts nothing and asks when Windows blocks the helper between the opening and the launch", async () => {
    resetUnguardedChoice();
    const opening = quietHelperProbe();
    const refused = (): never => {
      throw Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
    };
    createProcess
      .mockReturnValueOnce(opening)
      .mockImplementationOnce(refused)
      .mockImplementationOnce(refused);
    opening.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
    const os = fakeHost([]);
    const setup = windowsSetup(probeWindowsHelperLaunch, os.host, true);
    const start = windowsStartChecks(
      setup.paths.helper,
      createHash("sha256").update("helper").digest("hex"),
    );
    start.warm("opening");
    await vi.waitFor(() => {
      expect(createProcess).toHaveBeenCalledOnce();
    });
    await expect(start.confirm(undefined, "follow-up")).resolves.toBeUndefined();
    await expect(setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission)).resolves.toEqual(
      { ok: false, failureCode: "unprotected-choice-required" },
    );
    expect(os.spawned).toEqual([]);
    expect(unguardedRunQuestion()).toBe("blocked");
    // The launch tried the real start of a copy of its own, not the one from the opening.
    const [probed, launched] = createProcess.mock.calls;
    expect(probed?.[1]).toEqual(["--probe-stdio-owner"]);
    expect(launched?.[1]).not.toEqual(["--probe-stdio-owner"]);
    expect(launched?.[0]).not.toBe(probed?.[0]);
    // The good answer from the opening is void now: the next start checks and asks by itself.
    await expect(start.confirm(undefined, "next")).rejects.toMatchObject({ reason: "blocked" });
    expect(createProcess).toHaveBeenCalledTimes(3);
  });

  // Some application control lets the process be created and keeps its program silent. The answer from
  // the opening must not send every later start into the same wait (ADR-0043 D21).
  it.each(["stays silent until the limit", "is stopped before it answered"])(
    "asks at the next start after a launch whose helper %s",
    async (ending) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        resetUnguardedChoice();
        const opening = quietHelperProbe();
        createProcess.mockReturnValueOnce(opening);
        opening.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
        const { packet, setup, os } = actualWindowsStart(probeWindowsHelperLaunch);
        const start = windowsStartChecks(
          setup.paths.helper,
          createHash("sha256").update("helper").digest("hex"),
        );
        await start.confirm(undefined, "first");
        const stop = new AbortController();
        const launching = setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
          ...admission,
          signal: stop.signal,
        });
        await packet;
        if (ending.startsWith("is stopped")) stop.abort();
        await vi.advanceTimersByTimeAsync(WINDOWS_SUPERVISOR_LAUNCH_MS + 2_000);
        expect((await launching)?.ok).toBe(true);
        expect(unguardedRunQuestion()).toBeUndefined();

        const silent = quietHelperProbe();
        createProcess.mockReturnValueOnce(silent);
        const next = start.confirm(undefined, "next");
        const asked = expect(next).rejects.toMatchObject({ reason: "unanswered" });
        await vi.waitFor(() => {
          expect(createProcess).toHaveBeenCalledTimes(3);
        });
        await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
        await asked;
        expect(unguardedRunQuestion()).toBe("unanswered");
        expect(os.spawned).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Given up before it could ask: no question is open, so only the void answer makes the next one ask.
  it("checks again after a refused launch that was given up before it asked", async () => {
    resetUnguardedChoice();
    const opening = quietHelperProbe();
    const refusal = Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
    const stop = new AbortController();
    createProcess
      .mockReturnValueOnce(opening)
      .mockImplementationOnce(() => {
        stop.abort();
        throw refusal;
      })
      .mockImplementationOnce(() => {
        throw refusal;
      });
    opening.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
    const setup = windowsSetup(probeWindowsHelperLaunch, fakeHost([]).host, true);
    const start = windowsStartChecks(
      setup.paths.helper,
      createHash("sha256").update("helper").digest("hex"),
    );
    await start.confirm(undefined, "first");
    const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, {
      ...admission,
      signal: stop.signal,
    });
    expect(launched?.ok).toBe(false);
    expect(createProcess).toHaveBeenCalledTimes(2);
    expect(unguardedRunQuestion()).toBeUndefined();
    await expect(start.confirm(undefined, "next")).rejects.toMatchObject({ reason: "blocked" });
  });

  it("checks the helper anew before the next start once its launch was refused", async () => {
    const answers = [quietHelperProbe(), quietHelperProbe()];
    for (const child of answers) {
      createProcess.mockReturnValueOnce(child);
      child.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
    }
    resetUnguardedChoice();
    const setup = windowsSetup(probeWindowsHelperLaunch, fakeHost([]).host);
    setup.spawnHelper.mockImplementation(() => {
      throw new HelperNotCreated(
        Promise.resolve(Object.assign(new Error("spawn EACCES"), { code: "EACCES" })),
      );
    });
    for (const _attempt of answers)
      await expect(
        setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission),
      ).resolves.toMatchObject({ failureCode: "unprotected-choice-required" });
    expect(createProcess).toHaveBeenCalledTimes(2);
  });

  it("tries a definite refusal again only when a Workbench opens", async () => {
    const first = quietHelperProbe();
    const second = quietHelperProbe();
    createProcess.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { helper } = fixture();
    const source = { path: helper, identity: "open-retry" };
    const refused = probeWindowsHelperLaunch(
      "first-copy",
      admission.signal,
      source,
      "workbench-open",
    );
    first.stdout.end();
    await expect(refused).resolves.toBe("probe-silent-exit");
    await expect(probeWindowsHelperLaunch("first-run", admission.signal, source)).resolves.toBe(
      "probe-silent-exit",
    );
    const opened = probeWindowsHelperLaunch(
      "opened-copy",
      admission.signal,
      source,
      "workbench-open",
    );
    const joined = probeWindowsHelperLaunch(
      "parallel-copy",
      admission.signal,
      source,
      "workbench-open",
    );
    second.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
    await expect(opened).resolves.toBe("started");
    await expect(joined).resolves.toBe("started");
    expect(createProcess).toHaveBeenCalledTimes(2);
  });

  // Without the system's code a refused start cannot be told apart: application control, a virus
  // scanner that took the copy away and a missing file all read as "spawn-refused".
  it.each(["EPERM", "EACCES", "ENOENT", "UNKNOWN", "EBUSY"])(
    "records the system code %s of a start Windows refused",
    async (code) => {
      createProcess.mockImplementationOnce(() => {
        throw Object.assign(new Error("refused"), { code });
      });
      const { helper } = fixture();
      const recorded = vi
        .spyOn(defaultServerDiagnosticSink, "record")
        .mockImplementation(() => undefined);
      try {
        await expect(
          probeWindowsHelperLaunch("copy", admission.signal, {
            path: helper,
            identity: `refused-${code}`,
          }),
        ).resolves.toBe("spawn-refused");
        expect(recorded.mock.calls.map(([record]) => record)).toContainEqual(
          expect.objectContaining({
            operation: "coding-runtime.windows-program-probe",
            code: `NOT_CREATED_${code}`,
          }),
        );
      } finally {
        recorded.mockRestore();
      }
    },
  );

  it.each(["EBUSY", "ENOENT", "EPIPE"])(
    "a transient %s never poisons the next probe",
    async (code) => {
      const first = quietHelperProbe();
      const second = quietHelperProbe();
      const { helper } = fixture();
      const source = { path: helper, identity: code };
      const error = Object.assign(new Error("transient error"), { code });
      if (code === "EPIPE") createProcess.mockReturnValueOnce(first);
      else
        createProcess.mockImplementationOnce(() => {
          throw error;
        });
      createProcess.mockReturnValueOnce(second);
      const attempt = probeWindowsHelperLaunch("first-copy", admission.signal, source);
      if (code === "EPIPE") first.stdin.emit("error", error);
      if (code === "EPIPE") await expect(attempt).rejects.toBe(error);
      else await expect(attempt).resolves.toBe("spawn-refused");
      const retry = probeWindowsHelperLaunch("retry-copy", admission.signal, source);
      second.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
      await expect(retry).resolves.toBe("started");
      expect(createProcess).toHaveBeenCalledTimes(2);
    },
  );

  it("uses the installed file identity across different copies and probes a changed file", async () => {
    const child = quietHelperProbe();
    const next = quietHelperProbe();
    createProcess.mockReturnValueOnce(child).mockReturnValueOnce(next);
    const { helper } = fixture();
    const source = { path: helper, identity: "approved-build:first-file" };
    const first = probeWindowsHelperLaunch("first-copy", admission.signal, source);
    child.stdout.end();
    await expect(first).resolves.toBe("probe-silent-exit");
    await expect(probeWindowsHelperLaunch("second-copy", admission.signal, source)).resolves.toBe(
      "probe-silent-exit",
    );
    expect(createProcess).toHaveBeenCalledOnce();
    writeFileSync(helper, "helper");
    const updated = probeWindowsHelperLaunch("updated-copy", admission.signal, {
      path: helper,
      identity: "approved-build:changed-file",
    });
    next.stdout.end('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
    await expect(updated).resolves.toBe("started");
    await expect(
      probeWindowsHelperLaunch("older-prepared-copy", admission.signal, source),
    ).resolves.toBe("probe-silent-exit");
    expect(createProcess).toHaveBeenCalledTimes(2);
  });

  it("does not accept an answer delivered after the deadline ahead of the timer", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const child = quietHelperProbe();
      createProcess.mockReturnValueOnce(child);
      const started = probeWindowsHelperLaunch("helper", admission.signal);
      clock.mockReturnValue(WINDOWS_PROGRAM_VERDICT_MS);
      child.stdout.write('{"schemaVersion":1,"ownedStdio":"windows-job"}\n');
      await expect(started).resolves.toBe("probe-waiting");
    } finally {
      clock.mockRestore();
    }
  });

  it.each([0, 1])(
    "stopping caller %s of a shared probe leaves the other caller and its verdict intact",
    async (stopped) => {
      const child = quietHelperProbe();
      createProcess.mockReturnValueOnce(child);
      const { helper } = fixture();
      const source = { path: helper, identity: "approved-build:file" };
      const callers = [new AbortController(), new AbortController()];
      const [first, second] = callers.map((owner) =>
        probeWindowsHelperLaunch("verified-copy", owner.signal, source),
      );
      const cancelled = stopped === 0 ? first : second;
      const active = stopped === 0 ? second : first;
      callers[stopped]?.abort();
      await expect(cancelled).rejects.toThrow();
      child.stdout.end();
      await expect(active).resolves.toBe("probe-silent-exit");
      await expect(probeWindowsHelperLaunch("next-copy", admission.signal, source)).resolves.toBe(
        "probe-silent-exit",
      );
      expect(createProcess).toHaveBeenCalledOnce();
      expect(child.kill).not.toHaveBeenCalled();
    },
  );

  it("uses the Workbench fallback without sending a frame to an unidentified program", async () => {
    const child = quietHelperProbe();
    const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
    const setup = windowsSetup(probeWindowsHelperLaunch, os.host);
    const secretEnv = {
      OPENCODE_SERVER_PASSWORD: "synthetic-password-for-start-test",
      KEIKO_MODEL_GATEWAY_CAPABILITY: "synthetic-model-capability-for-start-test",
      KEIKO_TOOL_FACADE_CAPABILITY: "synthetic-tool-capability-for-start-test",
    };
    const refusal = deferred<undefined>();
    createProcess.mockImplementationOnce(() => {
      refusal.resolve(undefined);
      return child;
    });
    const started = setup.supervisor.spawnOwnedTreeAsync?.(
      { ...setup.request, env: { ...setup.request.env, ...secretEnv } },
      admission,
    );
    await refusal.promise;
    child.stdout.end();
    const result = await started;
    expect(result).toMatchObject({
      ok: true,
      sandboxAttestation: { isolation: "process-guard-unavailable" },
    });
    expect(createProcess).toHaveBeenCalledOnce();
    expect(createProcess.mock.calls[0]?.[1]).toEqual(["--probe-stdio-owner"]);
    expect(child.stdin.readableLength).toBe(0);
    expect(child.kill).not.toHaveBeenCalled();
    expect(setup.spawnHelper).not.toHaveBeenCalled();
    expect(os.spawned).toHaveLength(1);
    const evidence = proofOf(setup, "runtime.process-guard.unavailable").line;
    expect(evidence).toContain("probe-silent-exit");
    for (const [name, value] of Object.entries(secretEnv)) {
      expect(evidence).not.toContain(name);
      expect(evidence).not.toContain(value);
    }
    if (result?.ok) await setup.backend.reconcileTreeExit(result.tree);
  });

  it.each(["EACCES", "EFTYPE", "FUTURE_OS_ERROR", "EBUSY", "ENOENT"])(
    "classifies creation error %s without retrying",
    async (code) => {
      const child = Object.assign(new EventEmitter(), { pid: undefined });
      createProcess.mockReturnValueOnce(child);
      const result = probeWindowsHelperLaunch("helper", admission.signal);
      child.emit("error", Object.assign(new Error("launch failed"), { code, syscall: "spawn" }));
      await expect(result).resolves.toBe("spawn-refused");
      expect(createProcess).toHaveBeenCalledOnce();
    },
  );

  it("does not mistake a transport error after creation for a refused start", async () => {
    const child = quietHelperProbe();
    const failure = Object.assign(new Error("post-launch"), { code: "UNKNOWN" });
    createProcess.mockReturnValueOnce(child);
    const result = probeWindowsHelperLaunch("helper", admission.signal);
    child.emit("error", failure);
    await expect(result).rejects.toBe(failure);
    expect(createProcess).toHaveBeenCalledOnce();
  });

  it.each(["ENOMEM", "EMFILE", "EAGAIN", "ENFILE"])(
    "propagates callback resource failure %s",
    async (code) => {
      const child = Object.assign(new EventEmitter(), { pid: undefined });
      const failure = Object.assign(new Error("unavailable resource"), { code });
      createProcess.mockReturnValueOnce(child);
      const result = probeWindowsHelperLaunch("helper", admission.signal);
      child.emit("error", failure);
      await expect(result).rejects.toBe(failure);
      expect(createProcess).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["UNKNOWN", "unknown", "runtime-supervisor-refused"],
    ["EACCES", "access-denied", "runtime-supervisor-refused"],
    ["ENOENT", "missing", "runtime-supervisor-refused"],
    ["ENOMEM", "resources-exhausted", "spawn-failed"],
    ["EAGAIN", "resources-exhausted", "spawn-failed"],
    ["private-creation-error", "other", "runtime-supervisor-refused"],
  ] as const)(
    "separates a refused OpenCode start from the missing helper (%s)",
    async (code, reason, failureCode) => {
      createProcess.mockImplementationOnce(() => {
        throw Object.assign(new Error("private runtime path"), { code, syscall: "spawn" });
      });
      const setup = windowsSetup("spawn-refused", windowsUnguardedProcessHost());
      const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      expect(result).toEqual({ ok: false, failureCode });
      expect(createProcess).toHaveBeenCalledOnce();
      expect(proofOf(setup, "runtime.process-guard.unavailable").line).toContain("spawn-refused");
      const failure = setup.activityLog.events.find(
        (event) => event.op === "runtime.confinement.failed",
      );
      expect(failure).toMatchObject({
        correlationId: setup.request.runId,
        errorKind: "unavailable",
        extra: { launchPhase: "process-spawn", windowsRuntimeSpawn: reason },
      });
      const line = proofOf(setup, "runtime.confinement.failed").line;
      expect(line).not.toContain("private");
      expect(line).toContain(reason);
    },
  );

  it("names the Windows start failure when the direct launch never acquired a pid", async () => {
    const child = new EventEmitter();
    createProcess.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.emit("error", Object.assign(new Error("private"), { code: "EPERM" }));
      });
      return child;
    });
    const setup = windowsSetup(
      "started",
      windowsUnguardedProcessHost(),
      false,
      "chosen-standalone",
    );
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    expect(result).toEqual({ ok: false, failureCode: "runtime-supervisor-refused" });
    expect(createProcess).toHaveBeenCalledOnce();
    expect(setup.spawnHelper).not.toHaveBeenCalled();
    expect(proofOf(setup, "runtime.confinement.failed").line).toContain("access-denied");
  });

  it("consumes a pending creation error when the runtime itself has no pid or pipes", async () => {
    const failure = Object.assign(new Error("out of files"), { code: "EMFILE" });
    const child = new EventEmitter();
    let observed = false;
    createProcess.mockImplementationOnce(() => {
      queueMicrotask(() => {
        observed = child.listenerCount("error") > 0;
        if (observed) child.emit("error", failure);
      });
      return child;
    });
    const setup = windowsSetup("spawn-refused", windowsUnguardedProcessHost());
    const result = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    expect(result?.ok).toBe(false);
    expect(observed).toBe(true);
    expect(createProcess).toHaveBeenCalledTimes(1);
    expect(proofOf(setup, "runtime.confinement.failed").line).toContain("resources-exhausted");
  });

  it("never attempts a probe on a cancelled admission", async () => {
    const signal = AbortSignal.abort(new Error("cancelled"));
    await expect(probeWindowsHelperLaunch("helper", signal)).rejects.toThrow("cancelled");
    expect(createProcess).not.toHaveBeenCalled();
  });

  it("does not turn a programming error into permission to run unguarded", async () => {
    createProcess.mockImplementationOnce(() => {
      throw new TypeError("invalid options");
    });
    await expect(probeWindowsHelperLaunch("helper", admission.signal)).rejects.toThrow(
      "invalid options",
    );
  });
});

describe("the process table", () => {
  it("never attributes an older process to a reused parent PID at any depth", () => {
    const table = [
      { pid: 100, parentPid: 1, createdAt: "133000000000000001" },
      { pid: 200, parentPid: 100, createdAt: "133000000000000000" },
      { pid: 300, parentPid: 100, createdAt: "133000000000000003" },
      { pid: 400, parentPid: 300, createdAt: "133000000000000002" },
    ];
    expect(
      descendantsOf(100, table, new Map([[100, "133000000000000001"]])).map((row) => row.pid),
    ).toEqual([300]);
  });

  it.each(["", "bad", "100 1 133\r\n200 100 bad", "100 1 133\n100 1 134"])(
    "never accepts a partial or empty process table as proof (%s)",
    (output) => {
      expect(parseProcessTable(output)).toBeUndefined();
    },
  );

  it("parses id, parent and creation time from a complete snapshot", () => {
    expect(parseProcessTable("100 1 133\r\n200 100 134\n")).toEqual([
      { pid: 100, parentPid: 1, createdAt: "133" },
      { pid: 200, parentPid: 100, createdAt: "134" },
    ]);
  });

  it("finds every descendant of the root, also through a known parent", () => {
    const table = [
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 300, parentPid: 200, createdAt: "102" },
      { pid: 200, parentPid: 100, createdAt: "101" },
      { pid: 400, parentPid: 250, createdAt: "103" },
      { pid: 500, parentPid: 1, createdAt: "104" },
    ];
    expect(descendantsOf(100, table, new Map()).map((entry) => entry.pid)).toEqual([200, 300]);
    expect(descendantsOf(100, table, new Map([[250, "101"]])).map((entry) => entry.pid)).toEqual([
      200, 400, 300,
    ]);
  });
});

describe("the unguarded tree's root exit", () => {
  it.each(["readable", "delayed", "denied"] as const)(
    "reports only the confirmed early exit with a %s first list",
    async (first) => {
      const os = fakeHost([{ pid: 900, parentPid: 1, createdAt: "900" }]);
      const pending = deferred<readonly UnguardedProcessEntry[] | undefined>();
      const listProcesses = vi.fn((final?: boolean) => os.host.listProcesses(final));
      if (first !== "readable") listProcesses.mockImplementationOnce(() => pending.promise);
      const setup = windowsSetup("spawn-refused", {
        ...os.host,
        listProcesses,
        onlyProcessTablePolicyRefusals: () => first === "denied",
      });
      const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!launched?.ok) throw new Error("expected fallback");
      os.child().emit("exit", 1);
      const settling = setup.supervisor.reconcile(launched.tree);
      pending.resolve(first === "denied" ? undefined : os.table);
      const result = await settling;
      expect(result.status).toBe("root-exited");
      if (result.status !== "root-exited") throw new Error("missing root exit");
      const { runId, treeBindingId } = setup.request;
      expect(verifyRuntimeRootExitReceipt(result.receipt, runId, treeBindingId)).toBe(true);
      expect(verifyRuntimeReapReceipt(result.receipt, runId, treeBindingId)).toBe(false);
      expect(await setup.supervisor.reconcile(launched.tree)).toEqual(result);
      if (first === "denied") expect(listProcesses).toHaveBeenCalledOnce();
      else expect(listProcesses).toHaveBeenLastCalledWith(true);
      expect(os.child().stopRoot).not.toHaveBeenCalled();
      expect(os.killed).toEqual([]);
      const event = proofOf(setup, "runtime.process-guard.unguarded-reap");
      expect(
        expectActivityLogProof("runtime.process-guard.unguarded-reap.emitted-line", event.line),
      ).toMatchObject({
        outcome: "root-only",
        rootOnlyReason: first === "denied" ? "table-denied" : "early-exit",
        correlationId: runId,
        trackedDescendantCount: 0,
        killedDescendantCount: 0,
      });
    },
  );

  it.each(["unknown", "late PID", "possible child", "failed sweep", "final child"] as const)(
    "keeps an uncertain early exit unresolved across fresh lists (%s)",
    async (reason) => {
      const os = fakeHost([{ pid: 900, parentPid: 1, createdAt: "900" }]);
      const first = deferred<readonly UnguardedProcessEntry[] | undefined>();
      const child = { pid: 200, parentPid: 100, createdAt: "200" };
      os.setListing((call) => {
        if (reason === "failed sweep" && call === 2) return undefined;
        if (reason === "final child" && call === 3) return [...os.table, child];
        return os.table;
      });
      const setup = windowsSetup("spawn-refused", {
        ...os.host,
        listProcesses: vi
          .fn(() => os.host.listProcesses())
          .mockImplementationOnce(() => first.promise),
      });
      const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!launched?.ok) throw new Error("expected fallback");
      os.child().emit("exit", 0);
      if (reason === "unknown") first.resolve(undefined);
      else if (reason === "late PID") first.resolve([{ pid: 100, parentPid: 1, createdAt: "100" }]);
      else if (reason === "possible child") first.resolve([child]);
      else first.resolve(os.table);
      const reconcile = (): ReturnType<RuntimeProcessSupervisor["reconcile"]> =>
        setup.supervisor.reconcile(launched.tree);
      await expect(reconcile()).resolves.toEqual({ status: "recovery-required" });
      os.setListing(() => os.table);
      await expect(reconcile()).resolves.toEqual({ status: "recovery-required" });
      expectReapReceipt(setup.activityLog, "unproven", "root-unidentified");
      expect(os.child().stopRoot).not.toHaveBeenCalled();
      expect(os.killed).toEqual([]);
    },
  );

  it("waits for a root that exits only after the tree kill returned", async () => {
    const child = new FakeChild(100);
    const table: UnguardedProcessEntry[] = [{ pid: 100, parentPid: 1, createdAt: "100" }];
    const host: UnguardedProcessHost = {
      startProcess: () => child,
      // The kill returns before Windows reports the root's exit, as taskkill does.
      killTree: () => {
        table.splice(0);
        setImmediate(() => child.emit("exit", 1));
        return Promise.resolve();
      },
      killProcess: () => Promise.resolve(),
      listProcesses: () => Promise.resolve([...table]),
    };
    const tree = WindowsUnguardedRuntimeTree.start(
      { runId: "run-4931", executable: "opencode.exe", args: [], cwd: "workspace", env: {} },
      host,
      createBufferedServerLogSink(),
    );
    await vi.waitFor(() => {
      expect(table).toHaveLength(1);
    });
    await expect(tree.waitForProof(10_000)).resolves.toBe(true);
  });
});

function readerProgram(): string {
  const args: unknown = createProcess.mock.calls[0]?.[1];
  if (!Array.isArray(args)) throw new Error("Missing reader program");
  return String(args.at(-1));
}

function expectConstrainedReader(query: string): void {
  expect(query).toMatch(/^\s*\$(?:global:)?PSModuleAutoLoadingPreference\s*=\s*["']None["']/iu);
  expect(query).toMatch(
    /Import-Module\b[^;]*\$PSHOME\\Modules\\Microsoft\.PowerShell\.Management/iu,
  );
  expect(query).not.toMatch(/(?:^|[^\\])(?:Get-WmiObject|Write-Output)\b/iu);
  expect(query).toContain(
    "Microsoft.PowerShell.Management\\Get-WmiObject -Class Win32_Process -Property ProcessId,ParentProcessId,CreationDate",
  );
  expect(query).toContain("$input | ForEach-Object");
  expect(query).not.toMatch(
    /Console|Convert|::|\[|\.\w+\s*\(|Invoke-Expression|Read-Host|PSModulePath/iu,
  );
}

class ProcessTableChild extends EventEmitter {
  public readonly pid = process.pid + 1;
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly stdio = [this.stdin, this.stdout, this.stderr];
  public readonly kill = vi.fn(() => this.emit("close", null));
  public readonly requests: string[] = [];
  public readonly self = `${String(this.pid)} ${String(process.pid)} 19700101053000.000002+330`;
  public readonly owner = `${String(process.pid)} 0 19700101000000.000001+000`;

  public constructor(reply: (sequence: number) => void, code: number | null = 0) {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.requests.push(chunk.toString("utf8"));
      reply(this.requests.length);
    });
    if (code !== null) {
      this.stdin.once("finish", () => {
        this.stderr.end();
        this.stdout.once("end", () => this.emit("close", code));
        this.stdout.end();
      });
    }
  }

  public frame(sequence: number, rows = [this.owner, this.self]): string {
    const tag = `${String(sequence)} ${String(rows.length)}`;
    return `snapshot ${tag}|${rows.join("|")}|done ${tag}\r\n`;
  }
}

function expectReapReceipt(
  log: BufferedServerLogSink,
  outcome: "proven" | "unproven",
  stage?: string,
): void {
  const event = log.events.at(-1);
  if (!event) throw new Error("expected a cleanup receipt");
  expect(
    expectActivityLogProof(
      "runtime.process-guard.unguarded-reap.emitted-line",
      formatActivityLogProofLine(event),
    ),
  ).toMatchObject({
    outcome,
    correlationId: "run-4931",
    ...(stage === undefined ? {} : { unprovenStage: stage }),
  });
  if (outcome === "proven") expect(event.extra).not.toHaveProperty("unprovenStage");
}

describe("an interrupted unguarded Windows root", () => {
  const pid = process.pid + 2;
  const root = { pid, createdAt: "116444736000000030", bootTime: "116444736000000000" };
  const entry = { pid, parentPid: 1, createdAt: root.createdAt };
  const unrelated = { pid: process.pid, parentPid: 0, createdAt: "116444736000000010" };
  const child = { pid: pid + 1, parentPid: pid, createdAt: "116444736000000040" };

  it.each([
    ["rebooted", "rebooted"],
    ["boot changed", "rebooted"],
    ["absent", "absent"],
    ["missing time", "identity-missing"],
    ["reused PID", "identity-mismatch"],
    ["duplicate", "ambiguous"],
    ["policy denied", "table-unavailable"],
    ["read error", "table-unavailable"],
  ] as const)("sends no signal for %s", async (scenario, reason) => {
    const rows: UnguardedProcessEntry[] = [unrelated];
    if (scenario !== "absent") rows.push(entry);
    if (scenario === "duplicate") rows.push(entry);
    const killTree = vi.fn(() => Promise.resolve());
    const releaseProcessTable = vi.fn();
    const creation = scenario === "reused PID" ? "116444736000000031" : root.createdAt;
    const incomplete = ["rebooted", "absent", "missing time"].includes(scenario);
    const result = await reconcileInterruptedWindowsRoot(
      {
        pid,
        createdAt: incomplete ? undefined : creation,
        bootTime: root.bootTime,
      },
      {
        readBootTime: () => (reason === "rebooted" ? "116444736000000001" : root.bootTime),
        listProcesses: () => {
          if (scenario === "read error") return Promise.reject(new Error("reader-failed"));
          return Promise.resolve(scenario === "policy denied" ? undefined : rows);
        },
        killTree,
        releaseProcessTable,
      },
    );
    expect(result).toBe(reason);
    expect(killTree).not.toHaveBeenCalled();
    expect(releaseProcessTable).toHaveBeenCalled();
  });

  it.each(["snapshot", "tree-stop", "job-capture"])(
    "reports a failed Windows %s without claiming a cleanup receipt",
    async (stage) => {
      const record = vi.fn();
      const context = { runId: "run-4931", diagnostics: { record } };
      const rejected = (): Promise<never> => Promise.reject(new TypeError("private-process-body"));
      const host = {
        ...fakeHost([unrelated, entry]).host,
        listProcesses:
          stage === "tree-stop"
            ? (): Promise<UnguardedProcessEntry[]> => Promise.resolve([unrelated, entry])
            : rejected,
        killTree: vi.fn(rejected),
        releaseProcessTable: vi.fn(),
      };
      if (stage === "job-capture") {
        const helper = Object.assign(new FakeHelper(), { pid });
        const observation = new WindowsJobObservation(helper, host, context);
        observation.launched();
        helper.emit("exit", 1);
        await expect(observation.absent()).resolves.toBe(false);
      } else {
        await expect(reconcileInterruptedWindowsRoot(root, host, context)).resolves.toBe(
          stage === "tree-stop" ? "stop-unconfirmed" : "table-unavailable",
        );
      }
      expect(host.killTree).toHaveBeenCalledTimes(stage === "tree-stop" ? 1 : 0);
      expect(host.releaseProcessTable).toHaveBeenCalledOnce();
      expect(record).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          correlationId: "run-4931",
          source: `coding-runtime.windows-${stage}`,
          errorClass: "TypeError",
        }),
      );
      expect(JSON.stringify(record.mock.calls)).not.toContain("private-process-body");
    },
  );

  it.each(["gone", "root alive", "child alive", "unknown", "no boot"] as const)(
    "rechecks the observed family after one matched tree stop (%s)",
    async (scenario) => {
      const remaining = [unrelated];
      if (scenario === "root alive") remaining.push(entry);
      if (scenario === "child alive") remaining.push(child);
      const order: string[] = [];
      const identity = scenario === "no boot" ? { pid, createdAt: root.createdAt } : root;
      const result = await reconcileInterruptedWindowsRoot(identity, {
        readBootTime: () => (scenario === "no boot" ? undefined : root.bootTime),
        listProcesses: () => {
          order.push("read");
          if (order.length === 1) return Promise.resolve([unrelated, entry, child]);
          return Promise.resolve(scenario === "unknown" ? undefined : remaining);
        },
        killTree: (id) => {
          order.push(`stop ${String(id)}`);
          return Promise.resolve();
        },
      });
      expect(order).toEqual(["read", `stop ${String(pid)}`, "read"]);
      const gone = scenario === "gone" || scenario === "no boot";
      expect(result).toBe(gone ? "stopped" : "stop-unconfirmed");
    },
  );
});

describe("the production Windows process table", () => {
  const originalSpawn = createProcess.getMockImplementation();
  beforeEach(forgetWindowsPowerShellForTest);
  afterEach(() => {
    createProcess.mockReset();
    if (originalSpawn !== undefined) createProcess.mockImplementation(originalSpawn);
  });

  it("distinguishes a missing reader program from an invalid system root", async () => {
    const missing = new WindowsProcessTable(() => {
      throw new WindowsSystemBinaryMissingError();
    }, false);
    await expect(missing.read(true)).resolves.toBeUndefined();
    expect(missing.policyRefused).toBe(true);
    const invalid = new WindowsProcessTable(() => {
      throw new WindowsSystemDirectoryError("invalid");
    }, false);
    await expect(invalid.read(true)).rejects.toBeInstanceOf(WindowsSystemDirectoryError);
    expect(invalid.policyRefused).toBe(false);
  });

  it("keeps a reader inconclusive when resource exhaustion prevents PowerShell inspection", async () => {
    const start = (): never => {
      resolveWindowsPowerShellExecutable(
        {},
        () => {
          throw Object.assign(new Error("PRIVATE_inspection_directory"), { code: "EMFILE" });
        },
        () => true,
      );
      throw new Error("Unproven PowerShell must never launch");
    };
    const reader = new WindowsProcessTable(start, false);
    await expect(reader.read(false)).rejects.toMatchObject({ inspectionResourceCode: "EMFILE" });
    expect(reader.policyRefused).toBe(false);
  });

  it.runIf(process.platform === "win32").each(["installed", "constrained"])(
    "runs the production process reader under the %s Windows PowerShell language mode",
    async (mode) => {
      const { spawn } =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      // Restrict only this disposable reader, leaving the machine policy untouched.
      createProcess.mockImplementation(
        (exe: string, args: string[], options: import("node:child_process").SpawnOptions) => {
          if (mode === "installed") return spawn(exe, args, options);
          const guard =
            "if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { $ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage' }; " +
            "if ($ExecutionContext.SessionState.LanguageMode -ne 'ConstrainedLanguage') { exit 7 }; ";
          return spawn(exe, [...args.slice(0, -1), guard + (args.at(-1) ?? "")], options);
        },
      );
      const host = windowsUnguardedProcessHost(true);
      try {
        const rows = await host.listProcesses(true);
        if (host.onlyProcessTablePolicyRefusals?.()) {
          expect(rows).toBeUndefined();
          return;
        }
        expect(rows?.some((row) => row.pid === process.pid)).toBe(true);
        const boot = host.readBootTime?.();
        if (boot !== undefined) expect(boot).toMatch(/^\d+$/u);
      } finally {
        host.releaseProcessTable?.();
      }
    },
  );

  it("uses one reader for live job samples and waits for close before a final independent table", async () => {
    const pid = process.pid + 2;
    const helper = Object.assign(new FakeHelper(), { pid });
    const polling = new ProcessTableChild((n) => {
      const rows = [
        polling.owner,
        polling.self,
        `${String(pid)} ${String(process.pid)} 19700101000000.000003+000`,
        `${String(pid + 1)} ${String(pid)} 19700101000000.000004+000`,
      ];
      polling.stdout.write(polling.frame(n, rows));
    }, null);
    polling.kill.mockReturnValue(false);
    const final = new ProcessTableChild((n) => {
      final.stdout.write(final.frame(n));
    });
    createProcess.mockReturnValueOnce(polling).mockReturnValueOnce(final);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const observation = new WindowsJobObservation(helper, windowsUnguardedProcessHost());
      observation.launched();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(polling.requests).toHaveLength(3);
      expect(createProcess).toHaveBeenCalledOnce();
      helper.emit("exit", null);
      const proof = observation.absent();
      await vi.advanceTimersByTimeAsync(0);
      expect(polling.kill).toHaveBeenCalledOnce();
      expect(createProcess).toHaveBeenCalledOnce();
      polling.emit("close", null);
      expect(await proof).toBe(true);
      expect(createProcess).toHaveBeenCalledTimes(2);
      expect(final.requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds the interrupted root to its live identity and boot in the first reader", async () => {
    const pid = process.pid + 2;
    const runtime = new FakeChild(pid);
    const reader = new ProcessTableChild((sequence) => {
      const rows = [reader.owner, reader.self];
      if (sequence === 1)
        rows.push(`${String(pid)} ${String(process.pid)} 19700101000000.000003+000`);
      const boot = sequence === 1 ? "boot 19700101053000.000000+330|" : "";
      reader.stdout.write(boot + reader.frame(sequence, rows));
    });
    createProcess.mockReturnValue(reader);
    const onRootIdentity = vi.fn();
    const host = windowsUnguardedProcessHost(true);
    const tree = WindowsUnguardedRuntimeTree.start(
      {
        runId: "run-4931",
        executable: "opencode.exe",
        args: [],
        cwd: "workspace",
        env: {},
        onRootIdentity,
      },
      { ...host, startProcess: () => runtime },
      createBufferedServerLogSink(),
    );
    expect(onRootIdentity).toHaveBeenNthCalledWith(1, { pid });
    const query = readerProgram();
    expectConstrainedReader(query);
    expect(query).toContain(
      "Microsoft.PowerShell.Management\\Get-WmiObject -Class Win32_OperatingSystem -Property LastBootUpTime",
    );
    await vi.waitFor(() => {
      expect(onRootIdentity).toHaveBeenCalledTimes(2);
    });
    expect(onRootIdentity).toHaveBeenLastCalledWith({
      pid,
      createdAt: "116444736000000030",
      bootTime: "116444736000000000",
    });
    runtime.emit("exit", 0);
    expect(await tree.reconcile()).toBe(true);
    expect(query).toContain("$global:keikoSnapshotSequence -eq 1");
    expect(reader.requests).toEqual(Array<string>(reader.requests.length).fill("snapshot\n"));
    expect(onRootIdentity).toHaveBeenCalledTimes(2);
  });

  it("uses one Windows host for the poll and three independent ordered cleanup reads", async () => {
    const root = new FakeChild(process.pid + 2);
    const descendant = process.pid + 3;
    const events: string[] = [];
    const reader = new ProcessTableChild((sequence) => {
      events.push("query");
      const rows = [reader.owner, reader.self];
      if (sequence <= 2) rows.push(`${String(root.pid)} 1 20240229233000.999998-060`);
      if (sequence === 2 || sequence === 3)
        rows.push(`${String(descendant)} ${String(root.pid)} 20240301013000.999999+060`);
      const output = reader.frame(sequence, rows);
      reader.stdout.write(output.slice(0, -1));
      reader.stdout.write(output.slice(-1));
    });
    createProcess.mockReturnValue(reader);
    // Let the old one-shot entry finish too, so the regression fails on the host count.
    execute.mockImplementation(
      (_file, _args, _options, callback: (error: null, stdout: string) => void) => {
        callback(null, `${String(root.pid)} 1 100\n`);
      },
    );
    const tree = WindowsUnguardedRuntimeTree.start(
      { runId: "run-4931", executable: "opencode.exe", args: [], cwd: "workspace", env: {} },
      {
        ...windowsUnguardedProcessHost(),
        startProcess: () => root,
        killTree: () => {
          events.push("root");
          root.emit("exit", 1);
          return Promise.resolve();
        },
        killProcess: (pid) => {
          events.push(`kill ${String(pid)}`);
          return Promise.resolve();
        },
      },
      createBufferedServerLogSink(),
    );
    const proven = await tree.reconcile();
    expect(createProcess).toHaveBeenCalledOnce();
    expect(createProcess).toHaveBeenCalledWith(
      expect.stringMatching(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-OutputFormat",
        "Text",
        "-Command",
        expect.stringContaining("$input | ForEach-Object"),
      ],
      expect.objectContaining({ shell: false, windowsHide: true }),
    );
    expect(execute).not.toHaveBeenCalled();
    const query = readerProgram();
    expect(query).toMatch(/^[^\r\n]+$/u);
    expectConstrainedReader(query);
    expect(reader.requests).toEqual(Array<string>(4).fill("snapshot\n"));
    expect(events).toEqual([
      "query",
      "query",
      "root",
      "query",
      `kill ${String(descendant)}`,
      "query",
    ]);
    expect(reader.stdin.writableFinished).toBe(true);
    expect(proven).toBe(true);
  });

  it.each([
    ["denied 1", 5, true],
    ["denied 2", 5, false],
    ["denied 1", 0, false],
    ["denied 1 extra", 5, false],
    // Nothing of our own program: application control put another one in its place.
    ["", 5, true],
    ["blocked by policy", 0, true],
  ] as const)(
    "identifies an explicit WMI refusal only on a matching frame and exit (%s, %i)",
    async (line, code, expected) => {
      const child = new ProcessTableChild(() => {
        child.stdout.write(line + "\r\n");
      }, code);
      createProcess.mockReturnValue(child);
      const host = windowsUnguardedProcessHost();
      await expect(host.listProcesses(true)).resolves.toBeUndefined();
      expect(host.onlyProcessTablePolicyRefusals?.()).toBe(expected);
    },
  );

  describe("a program that never says it is ours", () => {
    let programLines: Parameters<ServerLogSink["write"]>[] = [];
    beforeEach((): (() => void) => {
      programLines = [];
      const sink = vi.spyOn(processServerLogSink(), "write").mockImplementation((event) => {
        if (event.op === "security.windows-program.run") programLines.push([event]);
      });
      return () => {
        sink.mockRestore();
      };
    });
    const start = async (
      killTree?: UnguardedProcessHost["killTree"],
    ): Promise<{
      readonly setup: ReturnType<typeof windowsSetup>;
      readonly tree: Parameters<ReturnType<typeof windowsSetup>["supervisor"]["reconcile"]>[0];
      readonly root: () => FakeChild;
    }> => {
      const os = fakeHost([]);
      const setup = windowsSetup("spawn-refused", {
        ...windowsUnguardedProcessHost(false, { runId: "run-4931" }),
        startProcess: (...args) => os.host.startProcess(...args),
        ...(killTree === undefined ? {} : { killTree }),
      });
      const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!launched?.ok) throw new Error("expected fallback");
      os.child().stopRoot.mockImplementation(() => {
        os.child().emit("exit", 0);
      });
      return { setup, tree: launched.tree, root: os.child };
    };
    const silentReader = (code = 0): ProcessTableChild => {
      const reader = new ProcessTableChild(() => {
        // Node closes the input of an ended program before it reports the end.
        reader.emit("exit", code);
        reader.stdin.destroy();
        reader.stderr.end();
        reader.stdout.once("end", () => reader.emit("close", code));
        reader.stdout.end();
      }, null);
      return reader;
    };

    it.each([0, 1])("does not hold up the next run after a silent end with %i", async (code) => {
      createProcess.mockImplementation(() => silentReader(code));
      for (let run = 0; run < 2; run += 1) {
        const { setup, tree } = await start();
        await vi.waitFor(() => {
          expect(createProcess).toHaveBeenCalled();
        });
        expect((await setup.supervisor.reconcile(tree)).status).toBe("root-exited");
        expect(proofOf(setup, "runtime.process-guard.unguarded-reap").line).toContain(
          "table-denied",
        );
      }
      // Each further start would open another window.
      expect(createProcess).toHaveBeenCalledOnce();
      expect(
        programLines.map(([event]) => [event.correlationId, event.extra?.failureKind]),
      ).toEqual([
        ["run-4931", "host-ended"],
        ["run-4931", "refused-earlier"],
      ]);
    });

    it("lists the tree again once a slow PowerShell has answered", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
      });
      try {
        const late = Object.assign(new ProcessTableChild(() => undefined, null), {
          unref: vi.fn(),
        });
        createProcess
          .mockReturnValueOnce(new ProcessTableChild(() => undefined, null))
          .mockReturnValueOnce(late);
        let killed = false;
        const { setup, tree, root } = await start(() => {
          killed = true;
          root().emit("exit", 1);
          return Promise.resolve();
        });
        // The first reader reaches its limit, and every poll is refused while the answer is awaited.
        await vi.advanceTimersByTimeAsync(65_000);
        expect(programLines.map(([event]) => event.extra?.failureKind)).toEqual([
          "host-start-timeout",
          "not-answered-yet",
        ]);
        late.stdout.write("KEIKO_PROGRAM_STARTED\r\n");
        const child = "102 100 19700101000000.000004+000";
        const reader = new ProcessTableChild((n) => {
          const run = [`100 ${String(process.pid)} 19700101000000.000003+000`, child];
          const rows = [reader.owner, reader.self, ...(killed ? [] : run)];
          reader.stdout.write(reader.frame(n, rows));
        });
        createProcess.mockReturnValue(reader);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reader.requests).toHaveLength(1);
        const ended = setup.supervisor.reconcile(tree);
        await vi.advanceTimersByTimeAsync(10_000);
        // Seen, ended and gone: more than the exit of its root.
        expect((await ended).status).toBe("reaped");
        expectReapReceipt(setup.activityLog, "proven");
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks a PowerShell that has answered before again after one silent end", async () => {
      windowsPowerShellHost(resolveWindowsPowerShellExecutable()).answered = true;
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        createProcess.mockReturnValueOnce(silentReader(1));
        const { tree, setup } = await start();
        const reader = new ProcessTableChild((n) => reader.stdout.write(reader.frame(n)));
        createProcess.mockReturnValue(reader);
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reader.requests.length).toBeGreaterThan(0);
        await setup.supervisor.reconcile(tree);
      } finally {
        vi.useRealTimers();
      }
    });

    it("learns nothing from a reader that an outside signal ends", async () => {
      const reader = new ProcessTableChild(() => {
        reader.stderr.end();
        reader.stdout.once("end", () => reader.emit("close", null));
        reader.stdout.end();
      }, null);
      createProcess.mockReturnValue(reader);
      const host = windowsUnguardedProcessHost();
      await expect(host.listProcesses()).resolves.toBeUndefined();
      expect(host.onlyProcessTablePolicyRefusals?.()).toBe(false);
      expect(windowsPowerShellHost(resolveWindowsPowerShellExecutable()).refusal).toBeUndefined();
    });

    // A program in PowerShell's place may write its message to either output.
    it("settles a run whose reader only writes an error and ends, and starts no second one", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
      });
      try {
        const reader = new ProcessTableChild(() => {
          reader.stderr.write("This program was blocked.");
          reader.stderr.end();
          reader.stdout.once("end", () => reader.emit("close", 1));
          reader.stdout.end();
        }, null);
        createProcess.mockReturnValue(reader);
        const { setup, tree } = await start();
        await vi.advanceTimersByTimeAsync(45_000);
        expect(createProcess).toHaveBeenCalledTimes(1);
        const ended = setup.supervisor.reconcile(tree);
        await vi.advanceTimersByTimeAsync(1_000);
        expect((await ended).status).toBe("root-exited");
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(["before", "after"])(
      "trusts no process list whose reader writes an error %s it",
      async (when) => {
        const reader = new ProcessTableChild((n) => {
          if (when === "before") reader.stderr.write("Get-WmiObject : Quota violation");
          setImmediate(() => {
            reader.stdout.write(reader.frame(n));
            if (when === "after") reader.stderr.write("Get-WmiObject : Quota violation");
          });
        }, null);
        createProcess.mockReturnValue(reader);
        const host = windowsUnguardedProcessHost();
        await expect(host.listProcesses(true)).resolves.toBeUndefined();
        expect(host.onlyProcessTablePolicyRefusals?.()).toBe(false);
      },
    );

    it("starts no second reader while a slow PowerShell has yet to answer", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
      });
      try {
        const late = new ProcessTableChild(() => undefined, null);
        createProcess
          .mockReturnValueOnce(new ProcessTableChild(() => undefined, null))
          .mockReturnValueOnce(Object.assign(late, { unref: vi.fn() }));
        const { setup, tree } = await start();
        await vi.advanceTimersByTimeAsync(45_000);
        expect(createProcess).toHaveBeenCalledTimes(2);
        expect(late.kill).not.toHaveBeenCalled();
        const ended = setup.supervisor.reconcile(tree);
        await vi.advanceTimersByTimeAsync(1_000);
        expect((await ended).status).toBe("root-exited");
        late.stdout.write("KEIKO_PROGRAM_STARTED\r\n");
        await vi.advanceTimersByTimeAsync(0);
        const reader = new ProcessTableChild((n) => reader.stdout.write(reader.frame(n)));
        createProcess.mockReturnValue(reader);
        await expect(windowsUnguardedProcessHost().listProcesses(true)).resolves.toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it.each([1_000, 11_000])(
    "does not spend the stop budget restarting denied WMI readers after %i ms",
    async (elapsed) => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
      });
      try {
        let launches = 0;
        createProcess.mockImplementation(() => {
          launches++;
          const reader = new ProcessTableChild(() => {
            const deny = (): void => {
              reader.stdout.write("denied 1\r\n");
            };
            if (launches === 1) deny();
            else setTimeout(deny, 6_000);
          }, 5);
          return reader;
        });
        const os = fakeHost([]);
        const setup = windowsSetup("spawn-refused", {
          ...windowsUnguardedProcessHost(),
          startProcess: (...args) => os.host.startProcess(...args),
        });
        const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
        if (!launched?.ok) throw new Error("expected fallback");
        os.child().stopRoot.mockImplementation(() => {
          os.child().emit("exit", 0);
        });
        await vi.advanceTimersByTimeAsync(elapsed);
        setup.supervisor.terminate(launched.tree, "graceful");
        const stopped = setup.supervisor.waitForCompleteTreeExit(launched.tree, 5_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await stopped).status).toBe("root-exited");
        expect(launches).toBe(1);
        expect(os.child().stopRoot).toHaveBeenCalledOnce();
        expect(proofOf(setup, "runtime.process-guard.unguarded-reap").line).toContain("root-only");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("limits an explicit WMI refusal to root-only evidence on a plain run", async () => {
    createProcess.mockImplementation(() => {
      const reader = new ProcessTableChild(() => {
        reader.stdout.write("denied 1\r\n");
      }, 5);
      return reader;
    });
    const os = fakeHost([]);
    const setup = windowsSetup("spawn-refused", {
      ...windowsUnguardedProcessHost(),
      startProcess: (...args) => os.host.startProcess(...args),
    });
    const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!launched?.ok) throw new Error("expected fallback");
    os.child().stopRoot.mockImplementation(() => {
      os.child().emit("exit", 0);
    });
    expect((await setup.supervisor.reconcile(launched.tree)).status).toBe("root-exited");
    const event = proofOf(setup, "runtime.process-guard.unguarded-reap");
    expect(
      expectActivityLogProof("runtime.process-guard.unguarded-reap.emitted-line", event.line),
    ).toMatchObject({
      outcome: "root-only",
      rootOnlyReason: "table-denied",
      trackedDescendantCount: 0,
    });
  });

  it("normalizes offset and leap-day timestamps without merging adjacent microseconds", async () => {
    const child = new ProcessTableChild((n) => {
      const rows = [
        child.owner,
        child.self,
        "0 0 16010101000000.000000+000",
        `${String(process.pid + 2)} 1 20240229233000.999998-060`,
        `${String(process.pid + 3)} 1 20240301013000.999999+060`,
      ];
      child.stdout.write(child.frame(n, rows));
    });
    createProcess.mockReturnValue(child);
    await expect(windowsUnguardedProcessHost().listProcesses(true)).resolves.toEqual([
      { pid: process.pid, parentPid: 0, createdAt: "116444736000000010" },
      { pid: child.pid, parentPid: process.pid, createdAt: "116444736000000020" },
      { pid: 0, parentPid: 0, createdAt: "0" },
      { pid: process.pid + 2, parentPid: 1, createdAt: "133537266009999980" },
      { pid: process.pid + 3, parentPid: 1, createdAt: "133537266009999990" },
    ]);
  });

  it.each([
    "116444736000000010",
    "16010101000000.000000+001",
    "99991231235959.999999-001",
    "19000229000000.000000+000",
    "20240230000000.000000+000",
    "20241301000000.000000+000",
    "20240001000000.000000+000",
    "20241200000000.000000+000",
    "20241201240000.000000+000",
    "20241201006000.000000+000",
    "20241201000060.000000+000",
    "20241201000000.12345+000",
    "20241201000000.123456+***",
    "20241201000000.1234560000",
    "20241201000000.123456:000",
  ])("rejects a live table with an invalid DMTF timestamp %s", async (stamp) => {
    const child = new ProcessTableChild((n) => {
      child.stdout.write(child.frame(n, [child.owner, child.self, `0 0 ${stamp}`]));
    });
    createProcess.mockReturnValue(child);
    await expect(windowsUnguardedProcessHost().listProcesses(true)).resolves.toBeUndefined();
  });

  it.each([
    ["replay", (child: ProcessTableChild): string => child.frame(1)],
    ["future", (child: ProcessTableChild): string => child.frame(3)],
    ["count", (child: ProcessTableChild): string => child.frame(2).replaceAll("2 2", "2 3")],
    ["footer", (child: ProcessTableChild): string => child.frame(2).replace("done 2", "done 1")],
    [
      "duplicate",
      (child: ProcessTableChild): string => child.frame(2, [child.owner, child.self, child.self]),
    ],
    ["orphan", (child: ProcessTableChild): string => child.frame(2, [child.owner])],
    ["missing owner", (child: ProcessTableChild): string => child.frame(2, [child.self])],
    [
      "wrong parent",
      (child: ProcessTableChild): string =>
        child.frame(2, [child.owner, `${String(child.pid)} 0 19700101053000.000002+330`]),
    ],
    [
      "malformed",
      (child: ProcessTableChild): string => child.frame(2, [child.owner, child.self, "bad"]),
    ],
    [
      "invalid PID",
      (child: ProcessTableChild): string =>
        child.frame(2, [child.owner, child.self, "4294967296 1 19700101053000.000002+330"]),
    ],
    [
      "invalid time",
      (child: ProcessTableChild): string =>
        child.frame(2, [child.owner, child.self, "0 1 9223372036854775808"]),
    ],
    [
      "padded time",
      (child: ProcessTableChild): string => child.frame(2, [child.owner, child.self, "0 1 0001"]),
    ],
    ["partial", (child: ProcessTableChild): string => child.frame(2).slice(0, -1)],
    ["trailing", (child: ProcessTableChild): string => child.frame(2) + child.frame(3)],
  ] as const)("withholds a final table with a %s response", async (_reason, corrupt) => {
    const child = new ProcessTableChild((n) => {
      child.stdout.write(n === 1 ? child.frame(n) : corrupt(child));
    });
    createProcess.mockReturnValue(child);
    const host = windowsUnguardedProcessHost();
    await expect(host.listProcesses()).resolves.toHaveLength(2);
    await expect(host.listProcesses(true)).resolves.toBeUndefined();
    expect(createProcess).toHaveBeenCalledOnce();
  });

  it("discards unsolicited output between requests until a new attempt", async () => {
    const child = new ProcessTableChild((n) => {
      child.stdout.write(child.frame(n));
    });
    const next = new ProcessTableChild((n) => {
      next.stdout.write(next.frame(n));
    });
    createProcess.mockReturnValueOnce(child).mockReturnValueOnce(next);
    const host = windowsUnguardedProcessHost();
    await expect(host.listProcesses()).resolves.toHaveLength(2);
    child.stdout.write(child.frame(2));
    await expect(host.listProcesses(true)).resolves.toBeUndefined();
    expect(child.kill).toHaveBeenCalledOnce();
    host.releaseProcessTable?.();
    await expect(host.listProcesses(true)).resolves.toHaveLength(2);
    expect(next.requests).toHaveLength(1);
    expect(next.requests[0]).toBe(child.requests[0]);
  });

  it.each(["refused", "deferred error", "delayed close", "throw"] as const)(
    "keeps the failed reader until close when termination reports %s",
    async (result) => {
      const child = new ProcessTableChild(() => {
        child.stdout.write("snapshot damaged\r\n");
      });
      child.kill.mockImplementation(() => {
        if (result === "throw") throw new Error("signal rejected");
        if (result === "deferred error") queueMicrotask(() => child.emit("error", new Error()));
        return result === "delayed close";
      });
      const next = new ProcessTableChild((n) => {
        next.stdout.write(next.frame(n));
      });
      createProcess.mockReturnValueOnce(child).mockReturnValue(next);
      const host = windowsUnguardedProcessHost();
      await expect(host.listProcesses()).resolves.toBeUndefined();
      host.releaseProcessTable?.();
      await expect(host.listProcesses(true)).resolves.toBeUndefined();
      expect(createProcess).toHaveBeenCalledOnce();
      expect(child.kill).toHaveBeenCalledOnce();
      host.releaseProcessTable?.();
      child.emit("close", null);
      await expect(host.listProcesses(true)).resolves.toHaveLength(2);
      expect(createProcess).toHaveBeenCalledTimes(2);
    },
  );

  it("stops the runtime but withholds cleanup proof while a failed poll reader can still be alive", async () => {
    vi.useFakeTimers();
    try {
      const root = new FakeChild(process.pid + 2);
      const child = new ProcessTableChild((n) => {
        const rows = [child.owner, child.self, `${String(root.pid)} 1 20240229233000.999998-060`];
        child.stdout.write(n === 1 ? child.frame(n, rows) : "invalid\r\n");
      });
      child.kill.mockReturnValue(false);
      const next = new ProcessTableChild((n) => {
        next.stdout.write(next.frame(n));
      });
      createProcess.mockReturnValueOnce(child).mockReturnValue(next);
      const killTree = vi.fn(() => {
        root.emit("exit", 1);
        return Promise.resolve();
      });
      root.stopRoot.mockImplementation(() => {
        root.emit("exit", 1);
      });
      const log = createBufferedServerLogSink();
      const tree = WindowsUnguardedRuntimeTree.start(
        { runId: "run-4931", executable: "opencode.exe", args: [], cwd: "workspace", env: {} },
        { ...windowsUnguardedProcessHost(), startProcess: () => root, killTree },
        log,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(child.kill).toHaveBeenCalledOnce();
      expect(await tree.reconcile()).toBe(false);
      expect(killTree).not.toHaveBeenCalled();
      expect(root.stopRoot).toHaveBeenCalledOnce();
      expect(createProcess).toHaveBeenCalledOnce();
      expectReapReceipt(log, "unproven");
      child.emit("close", null);
      expect(await tree.reconcile()).toBe(true);
      expect(createProcess).toHaveBeenCalledTimes(2);
      expect(next.requests).toHaveLength(3);
      expectReapReceipt(log, "proven");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses even a complete final frame if the host exits unsuccessfully", async () => {
    const child = new ProcessTableChild((n) => {
      child.stdout.write(child.frame(n));
    }, 1);
    createProcess.mockReturnValue(child);
    await expect(windowsUnguardedProcessHost().listProcesses(true)).resolves.toBeUndefined();
  });

  function failFirstReader(code: string, delivery: "throw" | "deferred"): void {
    createProcess.mockImplementationOnce(() => {
      const error = Object.assign(new Error("PRIVATE_reader_path"), { code });
      if (delivery === "throw") throw error;
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("error", error));
      return child;
    });
  }

  it.each([
    ["EMFILE", "throw", false],
    ["EAGAIN", "deferred", false],
    ["ENOMEM", "throw", true],
    ["ENFILE", "deferred", true],
  ] as const)(
    "retries the reader at Stop after %s (%s) and checks the surviving child (still alive %s)",
    async (code, delivery, survives) => {
      const pid = process.pid + 2;
      const descendant = pid + 1;
      const root = new FakeChild(pid);
      root.stopRoot.mockImplementation(() => {
        root.emit("exit", 1);
      });
      const killTree = vi.fn<UnguardedProcessHost["killTree"]>(() => {
        root.emit("exit", 1);
        return Promise.resolve();
      });
      const killProcess = vi.fn<UnguardedProcessHost["killProcess"]>(() => Promise.resolve());
      const reader = new ProcessTableChild((n) => {
        const rows = [reader.owner, reader.self];
        if (n === 1) rows.push(`${String(pid)} ${String(process.pid)} 19700101000000.000003+000`);
        if (n <= 2 || survives)
          rows.push(`${String(descendant)} ${String(pid)} 19700101000000.000004+000`);
        reader.stdout.write(reader.frame(n, rows));
      });
      failFirstReader(code, delivery);
      createProcess.mockReturnValue(reader);
      const setup = windowsSetup("spawn-refused", {
        ...windowsUnguardedProcessHost(),
        startProcess: () => root,
        killTree,
        killProcess,
      });
      const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!launched?.ok) throw new Error("expected fallback");
      setup.supervisor.terminate(launched.tree, "graceful");
      const result = await setup.supervisor.waitForCompleteTreeExit(launched.tree, 5_000);
      expect(result.status).toBe(survives ? "recovery-required" : "reaped");
      expect(createProcess).toHaveBeenCalledTimes(2);
      expect(reader.requests).toHaveLength(3);
      expect(killTree).toHaveBeenCalledExactlyOnceWith(pid);
      expect(killProcess).toHaveBeenCalledExactlyOnceWith(descendant);
      expect(root.stopRoot).not.toHaveBeenCalled();
      expectReapReceipt(setup.activityLog, survives ? "unproven" : "proven");
      expect(JSON.stringify(setup.activityLog.events)).not.toContain("PRIVATE_");
    },
  );

  it.each(["EMFILE", "EPERM"])(
    "requires recovery when the reader still cannot start after resource exhaustion (%s)",
    async (code) => {
      failFirstReader("EAGAIN", "deferred");
      createProcess.mockImplementation(() => {
        throw Object.assign(new Error("PRIVATE_reader_path"), { code });
      });
      const os = fakeHost([]);
      const host = windowsUnguardedProcessHost();
      const setup = windowsSetup("spawn-refused", {
        ...host,
        startProcess: os.host.startProcess.bind(os.host),
        killTree: os.host.killTree.bind(os.host),
        killProcess: os.host.killProcess.bind(os.host),
      });
      const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!launched?.ok) throw new Error("expected fallback");
      os.child().stopRoot.mockImplementation(() => {
        os.child().emit("exit", 1);
      });
      await expect(setup.supervisor.reconcile(launched.tree)).resolves.toEqual({
        status: "recovery-required",
      });
      expect(createProcess).toHaveBeenCalledTimes(2);
      expect(host.onlyProcessTablePolicyRefusals?.()).toBe(false);
      expect(os.child().stopRoot).toHaveBeenCalledOnce();
      expect(os.killed).toEqual([]);
      expectReapReceipt(setup.activityLog, "unproven");
    },
  );

  it.each(["EACCES", "EPERM", "UNKNOWN", "EFTYPE", "ENOENT", "EIO", "EBUSY", "UNLISTED"])(
    "reports only the confirmed plain root exit when no reader was created (%s)",
    async (code) => {
      const failure = Object.assign(new Error("PRIVATE_reader_path"), { code });
      createProcess.mockImplementation(() => {
        if (code === "EPERM" || code === "EFTYPE") throw failure;
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("error", failure));
        return child;
      });
      const os = fakeHost([]);
      const setup = windowsSetup("spawn-refused", {
        ...windowsUnguardedProcessHost(),
        startProcess: (...args) => os.host.startProcess(...args),
      });
      const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!launched?.ok) throw new Error("expected fallback");
      os.child().stopRoot.mockImplementation(() => {
        os.child().emit("exit", null);
      });
      const result = await setup.supervisor.reconcile(launched.tree);
      expect(result.status).toBe("root-exited");
      if (result.status !== "root-exited") throw new Error("missing root exit");
      const { runId, treeBindingId } = setup.request;
      expect(verifyRuntimeReapReceipt(result.receipt, runId, treeBindingId)).toBe(false);
      expect(verifyRuntimeRootExitReceipt(result.receipt, runId, treeBindingId)).toBe(true);
      expect(verifyRuntimeRootExitReceipt({ ...result.receipt }, runId, treeBindingId)).toBe(false);
      expect(await setup.supervisor.reconcile(launched.tree)).toEqual(result);
      expect(os.child().stopRoot).toHaveBeenCalledOnce();
      const event = proofOf(setup, "runtime.process-guard.unguarded-reap");
      expect(
        expectActivityLogProof("runtime.process-guard.unguarded-reap.emitted-line", event.line),
      ).toMatchObject({
        outcome: "root-only",
        trackedDescendantCount: 0,
        killedDescendantCount: 0,
        correlationId: runId,
      });
      expect(event.level).toBe("info");
      expect(event.line).not.toContain("PRIVATE_");
    },
  );

  it.each(["ENOENT", "EIO", "EBUSY", "UNKNOWN", "EFTYPE"])(
    "never downgrades a reader error %s after PID allocation to a root exit",
    async (code) => {
      createProcess
        .mockImplementationOnce(() => {
          const reader = new ProcessTableChild(() => {
            reader.emit("error", Object.assign(new Error("first"), { code }));
          });
          return reader;
        })
        .mockImplementation(() => {
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        });
      const os = fakeHost([]);
      const setup = windowsSetup("spawn-refused", {
        ...windowsUnguardedProcessHost(),
        startProcess: (...args) => os.host.startProcess(...args),
      });
      const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
      if (!launched?.ok) throw new Error("expected fallback");
      os.child().stopRoot.mockImplementation(() => {
        os.child().emit("exit", 0);
      });
      await expect(setup.supervisor.reconcile(launched.tree)).resolves.toEqual({
        status: "recovery-required",
      });
      expectReapReceipt(setup.activityLog, "unproven");
    },
  );

  it("refuses a root-only result after previously observing a live descendant", async () => {
    const os = fakeHost([
      { pid: 100, parentPid: 1, createdAt: "100" },
      { pid: 300, parentPid: 100, createdAt: "300" },
    ]);
    const setup = windowsSetup("spawn-refused", {
      ...os.host,
      onlyProcessTablePolicyRefusals: () => true,
    });
    const launched = await setup.supervisor.spawnOwnedTreeAsync?.(setup.request, admission);
    if (!launched?.ok) throw new Error("expected fallback");
    os.setListing(() => undefined);
    os.child().stopRoot.mockImplementation(() => {
      os.child().emit("exit", 0);
    });
    await expect(setup.supervisor.reconcile(launched.tree)).resolves.toEqual({
      status: "recovery-required",
    });
    expect(os.killed).toEqual([]);
  });

  it("refuses a root-only result until the spawned child actually exits", async () => {
    vi.useFakeTimers();
    try {
      const os = fakeHost([]);
      os.setListing(() => undefined);
      const tree = WindowsUnguardedRuntimeTree.start(
        { runId: "run-4931", executable: "opencode.exe", args: [], cwd: "workspace", env: {} },
        { ...os.host, onlyProcessTablePolicyRefusals: () => true },
        createBufferedServerLogSink(),
      );
      os.child().stopRoot.mockImplementation(() => {
        os.child().emit("error", new Error("still running"));
      });
      const result = tree.reconcile();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await result).toBe(false);
      expect(tree.rootExitWithoutTable).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["throw", "deferred"] as const)(
    "accepts UNKNOWN only before reader creation, with a root exit and no tree proof (%s)",
    async (kind) => {
      const failure = Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" });
      const child = new EventEmitter();
      createProcess.mockImplementation(() => {
        if (kind === "throw") throw failure;
        queueMicrotask(() => child.emit("error", failure));
        return child;
      });
      const os = fakeHost([{ pid: 100, parentPid: 1, createdAt: "100" }]);
      const log = createBufferedServerLogSink();
      const tree = WindowsUnguardedRuntimeTree.start(
        { runId: "run-4931", executable: "opencode.exe", args: [], cwd: "workspace", env: {} },
        {
          ...windowsUnguardedProcessHost(),
          startProcess: (...args) => os.host.startProcess(...args),
          killTree: (pid) => os.host.killTree(pid),
        },
        log,
      );
      os.child().stopRoot.mockImplementation(() => {
        os.child().emit("exit", 1);
      });
      expect(await tree.reconcile()).toBe(false);
      expect(tree.rootExitWithoutTable).toBe(true);
      expect(os.child().stopRoot).toHaveBeenCalledOnce();
      expect(createProcess).toHaveBeenCalledOnce();
      expect(log.events.at(-1)).toMatchObject({
        op: "runtime.process-guard.unguarded-reap",
        correlationId: "run-4931",
        extra: { outcome: "root-only", killedDescendantCount: 0 },
      });
      expect(JSON.stringify(log.events)).not.toContain("UNKNOWN");
    },
  );

  it.each(["stdin", "stdout", "stderr"] as const)("aborts on premature %s close", async (pipe) => {
    const child = new ProcessTableChild(() => {
      child[pipe].destroy();
    });
    createProcess.mockReturnValue(child);
    await expect(windowsUnguardedProcessHost().listProcesses()).resolves.toBeUndefined();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it.each(["error", "stdin", "stdout", "stderr", "oversize"] as const)(
    "stops the reader on %s and never uses a stale snapshot",
    async (failure) => {
      const child = new ProcessTableChild(() => {
        if (failure === "oversize") child.stdout.write(Buffer.alloc(16 * 1024 * 1024 + 1));
        else if (failure === "error") child.emit("error", new Error("failed"));
        else child[failure].emit("error", new Error("pipe"));
      });
      createProcess.mockReturnValue(child);
      const host = windowsUnguardedProcessHost();
      await expect(host.listProcesses()).resolves.toBeUndefined();
      await expect(host.listProcesses(true)).resolves.toBeUndefined();
      expect(child.kill).toHaveBeenCalledOnce();
      expect(createProcess).toHaveBeenCalledOnce();
    },
  );

  it.each(["throw", "event", "deferred", "both"])(
    "reports a refused reader stop (%s) and keeps its handle until close",
    async (failure) => {
      const record = vi.fn();
      const child = new ProcessTableChild(() => {
        child.stderr.emit("error", new Error("pipe"));
      }, null);
      child.kill.mockImplementation(() => {
        const error = new TypeError("private-reader-body");
        if (failure === "deferred") {
          queueMicrotask(() => child.emit("error", error));
          return false;
        }
        if (failure !== "throw") child.emit("error", error);
        if (failure !== "event") throw error;
        return false;
      });
      createProcess.mockReturnValue(child);
      const host = windowsUnguardedProcessHost(false, {
        runId: "run-4931",
        diagnostics: { record },
      });
      await expect(host.listProcesses()).resolves.toBeUndefined();
      host.releaseProcessTable?.();
      await expect(host.listProcesses()).resolves.toBeUndefined();
      expect(createProcess).toHaveBeenCalledOnce();
      expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
      child.emit("close", null);
      expect(record).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          correlationId: "run-4931",
          source: "coding-runtime.windows-reader-stop",
          errorClass: "TypeError",
        }),
      );
      expect(JSON.stringify(record.mock.calls)).not.toContain("private-reader-body");
    },
  );

  it("bounds the final reply and reader exit together", async () => {
    vi.useFakeTimers();
    try {
      const child = new ProcessTableChild((n) => {
        child.stdout.write(child.frame(n));
      }, null);
      createProcess.mockReturnValue(child);
      const pending = windowsUnguardedProcessHost().listProcesses(true);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeUndefined();
      expect(child.kill).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the production process host", () => {
  it("starts a real child process with its pipes and reports its exit code", async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "keiko-unguarded-host-")));
    roots.push(workspace);
    const child = windowsUnguardedProcessHost().startProcess(
      process.execPath,
      ["-e", "process.exit(3)"],
      { cwd: workspace, env: {} },
    );
    expect(child.pid).toBeTypeOf("number");
    const code = await new Promise<number | null>((resolve) => {
      child.onExit(resolve);
    });
    expect(code).toBe(3);
  });

  it("rejects the kill of a process that has already ended", async () => {
    // A spy stands in for the operating system, so no released process id is ever signalled.
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    try {
      await expect(windowsUnguardedProcessHost().killProcess(4931)).rejects.toThrow("ESRCH");
      expect(kill).toHaveBeenCalledWith(4931, "SIGKILL");
    } finally {
      kill.mockRestore();
    }
  });
});
