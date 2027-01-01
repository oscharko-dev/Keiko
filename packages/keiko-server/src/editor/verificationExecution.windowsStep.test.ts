import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sandbox from "@oscharko-dev/keiko-sandbox";
import type { VerificationPlan } from "@oscharko-dev/keiko-contracts";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { planDirectTargetedTests } from "@oscharko-dev/keiko-verification";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";

const notExercised = vi.hoisted(() => (): never => {
  throw new Error("no step runs in this test");
});

const resolvedSinks = vi.hoisted(() => [] as unknown[]);
const resolution = vi.hoisted(() => ({ calls: [] as (string | undefined)[] }));

// The private step copy is stubbed: no step in this file runs, so what is proven is that the run
// settles only after the copy's removal settled.
const cleanup = vi.hoisted((): { gate: Promise<void>; events: string[] } => ({
  gate: Promise.resolve(),
  events: [],
}));

vi.mock("./windowsStepWorkspace.js", () => ({
  privateStepWorkspace: (): unknown => ({
    prepare: (): never => notExercised(),
    workspace: (): never => notExercised(),
    dispose: async (): Promise<{ durationMs: number; retryCount: number }> => {
      cleanup.events.push("cleanup-started");
      await cleanup.gate;
      cleanup.events.push("cleanup-settled");
      return { durationMs: 12, retryCount: 2 };
    },
  }),
}));

vi.mock("./windowsStepSupervisor.js", () => ({
  attestWindowsStepSupervisor: (input: {
    activityLog: unknown;
    correlationId?: string | undefined;
  }): unknown => {
    resolvedSinks.push(input.activityLog);
    resolution.calls.push(input.correlationId);
    return Promise.resolve({
      supervisor: { acquire: (): never => notExercised() },
      attestation: { supervisorMs: 7, stepNodeMs: 3 },
    });
  },
  resolveWindowsStepSupervisorSync: (input: {
    activityLog: unknown;
    correlationId?: string | undefined;
  }): unknown => {
    resolvedSinks.push(input.activityLog);
    resolution.calls.push(input.correlationId);
    return { acquire: (): never => notExercised() };
  },
}));

import { verificationCompletionLogFields } from "./verificationExecutionLog.js";
import {
  executeVerificationEnforced,
  probeNetworkIsolation,
  probeNetworkIsolationServed,
  timedNetworkIsolationProbe,
  withGovernedWindowsStep,
  workflowVerificationStepScope,
} from "./verificationExecution.js";

// #4491: a verification execution resolves its Windows step supervisor ONCE, for the isolation probe
// and for the run, and remembers nothing for the next execution.

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-step-resolution-")));
  resolution.calls = [];
  resolvedSinks.length = 0;
  cleanup.gate = Promise.resolve();
  cleanup.events = [];
  vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
  // Neither container runtime is installed, so the supervisor's step backend takes the run.
  vi.spyOn(sandbox, "probeBackends").mockReturnValue({
    bubblewrap: false,
    unshare: false,
    seatbelt: false,
    docker: false,
    podman: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function emptyPlan(): VerificationPlan {
  return { workspaceRoot: root, steps: [] };
}

function buildStep(): VerificationPlan["steps"][number] {
  writeFileSync(join(root, "a.test.js"), "");
  const [step] = planDirectTargetedTests({ root, testFramework: "node-test" } as WorkspaceInfo, [
    "a.test.js",
  ]);
  if (step === undefined) throw new Error("no step was planned");
  return step;
}

function workspace(): WorkspaceInfo {
  return { root } as WorkspaceInfo;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Occupies the workspace as a running check does, until `free` is called. */
async function heldWorkspace(): Promise<{ readonly free: () => Promise<void> }> {
  const gate = deferred();
  const entered = deferred();
  const holder = withGovernedWindowsStep({ workspace: workspace() }, async () => {
    entered.resolve();
    await gate.promise;
  });
  await entered.promise;
  return {
    free: async (): Promise<void> => {
      gate.resolve();
      await holder;
    },
  };
}

describe("a caller cancelled while another check holds the workspace", () => {
  it("settles a check as cancelled without waiting for the holder or asking the host", async () => {
    const held = await heldWorkspace();
    resolution.calls = [];
    resolvedSinks.length = 0;
    const controller = new AbortController();
    const lines: ServerLogEvent[] = [];
    const step = buildStep();
    const onPlanStart = vi.fn();
    const waiting = executeVerificationEnforced({
      plan: { workspaceRoot: root, steps: [step] },
      workspace: workspace(),
      signal: controller.signal,
      correlationId: "queued-check",
      onPlanStart,
      activityLog: { write: (line): void => void lines.push(line) },
    });
    controller.abort();
    const { report } = await waiting;
    expect(report.overallStatus).toBe("cancelled");
    expect(report.results.map(({ status }) => status)).toEqual(["cancelled"]);
    expect(onPlanStart).not.toHaveBeenCalled();
    expect(resolution.calls).toEqual([]);
    expect(lines.map(({ correlationId, extra }) => [correlationId, extra?.state])).toEqual([
      ["queued-check", "waiting"],
      ["queued-check", "abandoned"],
    ]);
    await held.free();
  });

  it("ends a governed command's wait and starts nothing", async () => {
    const held = await heldWorkspace();
    const controller = new AbortController();
    const run = vi.fn(() => Promise.resolve());
    const waiting = withGovernedWindowsStep(
      { workspace: workspace(), signal: controller.signal },
      run,
    );
    controller.abort(new Error("stopped"));
    await expect(waiting).rejects.toThrow("stopped");
    expect(run).not.toHaveBeenCalled();
    await held.free();
  });

  it("ends the wait of a workflow's verify stage and starts nothing", async () => {
    const held = await heldWorkspace();
    const controller = new AbortController();
    const run = vi.fn(() => Promise.resolve());
    const scope = workflowVerificationStepScope("queued-stage", controller.signal);
    const waiting = scope(workspace(), run);
    controller.abort(new Error("stopped"));
    await expect(waiting).rejects.toThrow("stopped");
    expect(run).not.toHaveBeenCalled();
    await held.free();
  });
});

describe("the Windows step supervisor of one verification execution (#4491)", () => {
  it("tells the caller once, after the probe, that its plan starts", async () => {
    const onPlanStart = vi.fn(() => {
      expect(resolution.calls).toEqual(["run-0"]);
    });
    await executeVerificationEnforced({
      plan: emptyPlan(),
      workspace: workspace(),
      signal: new AbortController().signal,
      correlationId: "run-0",
      onPlanStart,
    });
    expect(onPlanStart).toHaveBeenCalledOnce();
  });

  it("is resolved once when the run probes for itself", async () => {
    await executeVerificationEnforced({
      plan: emptyPlan(),
      workspace: workspace(),
      signal: new AbortController().signal,
      correlationId: "run-1",
    });
    expect(resolution.calls).toEqual(["run-1"]);
  });

  it("is resolved once for a probe taken first and the run that executes under it", async () => {
    const isolation = await timedNetworkIsolationProbe(root, undefined, "run-2");
    await executeVerificationEnforced({
      plan: emptyPlan(),
      workspace: workspace(),
      signal: new AbortController().signal,
      correlationId: "run-2",
      isolation,
    });
    expect(resolution.calls).toEqual(["run-2"]);
  });

  it("is resolved again by the next execution that reuses the same correlation id", async () => {
    for (let execution = 0; execution < 2; execution += 1) {
      await executeVerificationEnforced({
        plan: emptyPlan(),
        workspace: workspace(),
        signal: new AbortController().signal,
        correlationId: "coding-run-7",
      });
    }
    expect(resolution.calls).toEqual(["coding-run-7", "coding-run-7"]);
  });

  it("is resolved once by the run for a probe handed in without one", async () => {
    await executeVerificationEnforced({
      plan: emptyPlan(),
      workspace: workspace(),
      signal: new AbortController().signal,
      correlationId: "run-3",
      isolation: { probe: { available: true, backend: "windows-appcontainer" }, durationMs: 1 },
    });
    expect(resolution.calls).toEqual(["run-3"]);
  });

  it("scans the host for backends once per execution, for the probe and the run alike", async () => {
    const scan = vi.spyOn(sandbox, "probeBackends");
    await executeVerificationEnforced({
      plan: emptyPlan(),
      workspace: workspace(),
      signal: new AbortController().signal,
      correlationId: "run-4",
    });
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("reports the supervisor and step Node.js attestation durations apart from the probe", async () => {
    const result = await executeVerificationEnforced({
      plan: emptyPlan(),
      workspace: workspace(),
      signal: new AbortController().signal,
      correlationId: "run-5",
    });
    expect(result).toMatchObject({ supervisorAttestationMs: 7, stepNodeAttestationMs: 3 });
    expect(verificationCompletionLogFields(result)).toMatchObject({
      supervisorAttestationMs: 7,
      stepNodeAttestationMs: 3,
    });
  });

  it("settles the run only after its step copy is removed, and reports the cleanup", async () => {
    let release: () => void = () => undefined;
    cleanup.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let settled = false;
    const execution = executeVerificationEnforced({
      plan: emptyPlan(),
      workspace: workspace(),
      signal: new AbortController().signal,
      correlationId: "run-6",
    }).then((result) => {
      settled = true;
      return result;
    });

    await vi.waitFor(() => {
      expect(cleanup.events).toEqual(["cleanup-started"]);
    });
    expect(settled).toBe(false);

    release();
    const result = await execution;
    expect(cleanup.events).toEqual(["cleanup-started", "cleanup-settled"]);
    expect(result).toMatchObject({ stepCopyCleanupMs: 12, stepCopyCleanupRetryCount: 2 });
    expect(verificationCompletionLogFields(result)).toMatchObject({
      stepCopyCleanupMs: 12,
      stepCopyCleanupRetryCount: 2,
    });
  });
});

// #4878: every governed spawn outside the verifier (a Coding run's package-script command, a
// workflow's verify stage) takes the verifier's own Windows step scope.
describe("the Windows step scope of a governed command (#4878)", () => {
  it("gives the command the step supervisor and the private copy, and removes the copy after it", async () => {
    const seen = await withGovernedWindowsStep(
      { workspace: workspace(), correlationId: "cmd-1" },
      (step) => {
        cleanup.events.push("command-ran");
        return Promise.resolve({
          supervised: step?.runDeps.windowsStepSupervisor !== undefined,
          backends: step?.runDeps.sandboxAvailability,
          hasCopy: typeof step?.workspace === "function",
        });
      },
    );
    expect(seen.supervised).toBe(true);
    expect(seen.hasCopy).toBe(true);
    expect(seen.backends).toMatchObject({
      docker: false,
      podman: false,
      windowsAppContainer: true,
    });
    expect(cleanup.events).toEqual(["command-ran", "cleanup-started", "cleanup-settled"]);
    expect(resolution.calls).toEqual(["cmd-1"]);
  });

  it("removes the copy when the command fails, and rethrows the command's own error", async () => {
    const failure = new Error("command failed");
    await expect(
      withGovernedWindowsStep({ workspace: workspace() }, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(cleanup.events).toEqual(["cleanup-started", "cleanup-settled"]);
  });

  it.each([
    ["a container runtime serves", "container-podman"],
    ["the step stands in", "windows-appcontainer"],
  ])("hands on the engine that did not answer where %s", async (_, backend) => {
    const named = await withGovernedWindowsStep(
      {
        workspace: workspace(),
        isolation: {
          probe: { available: true, backend },
          durationMs: 1,
          passedOverEngines: ["docker"],
        },
      },
      (step, host) => Promise.resolve((step ?? host)?.passedOverEngines),
    );
    expect(named).toEqual(["docker"]);
  });

  it("leaves a host with a served container runtime on its container path", async () => {
    const seen = await withGovernedWindowsStep(
      {
        workspace: workspace(),
        isolation: { probe: { available: true, backend: "container-docker" }, durationMs: 1 },
      },
      (step) => Promise.resolve(step),
    );
    expect(seen).toBeUndefined();
    expect(resolution.calls).toEqual([]);
    expect(cleanup.events).toEqual([]);
  });

  it("leaves a host without any backend to the spawn's own fail-closed refusal", async () => {
    const seen = await withGovernedWindowsStep(
      {
        workspace: workspace(),
        isolation: { probe: { available: false, backend: "none" }, durationMs: 1 },
      },
      (step) => Promise.resolve(step),
    );
    expect(seen).toBeUndefined();
    expect(cleanup.events).toEqual([]);
  });

  const DOCKER_INSTALLED = {
    docker: true,
    podman: false,
    bubblewrap: false,
    unshare: false,
    seatbelt: false,
  };

  it("refuses a command instead of failing inside a stopped Docker's client (#4947)", async () => {
    const isolation = {
      probe: { available: false, backend: "container-docker" },
      durationMs: 1,
      installed: DOCKER_INSTALLED,
    };
    const seen = await withGovernedWindowsStep(
      { workspace: workspace(), isolation },
      (step, host) => Promise.resolve({ step, host }),
    );
    expect(seen.step).toBeUndefined();
    expect(seen.host?.containerEngineStopped).toBe(true);
    expect(seen.host?.sandboxAvailability).toMatchObject({
      docker: false,
      podman: false,
      windowsAppContainer: false,
    });
  });

  it("gives a command whose changes must last no step, no copy and no wait for a check", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const check = withGovernedWindowsStep({ workspace: workspace() }, () => held);
    const seen = await withGovernedWindowsStep(
      { workspace: workspace(), keepsFileChanges: true },
      (step, host) => Promise.resolve({ step, host }),
    );
    expect(seen.step).toBeUndefined();
    expect(seen.host?.sandboxAvailability).toMatchObject({
      docker: false,
      windowsAppContainer: false,
    });
    expect(cleanup.events).toEqual([]);
    release();
    await check;
  });

  it("says that a kept command misses the stopped engine the step backend stands in for", async () => {
    const isolation = {
      probe: { available: true, backend: "windows-appcontainer" },
      durationMs: 1,
      installed: { ...DOCKER_INSTALLED, windowsAppContainer: true },
    };
    const seen = await withGovernedWindowsStep(
      { workspace: workspace(), keepsFileChanges: true, isolation },
      (_step, host) => Promise.resolve(host),
    );
    expect(seen?.containerEngineStopped).toBe(true);
    expect(seen?.sandboxAvailability).toMatchObject({ docker: false, windowsAppContainer: false });
  });

  it("asks for the backend once the workspace is free, and runs beside others on a container", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const check = withGovernedWindowsStep({ workspace: workspace() }, () => {
      entered();
      return held;
    });
    await inside;
    const scan = vi.spyOn(sandbox, "probeBackends");
    scan.mockClear();
    const waiting = withGovernedWindowsStep({ workspace: workspace() }, () => Promise.resolve());
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(scan).not.toHaveBeenCalled();
    release();
    await Promise.all([check, waiting]);
    expect(scan).toHaveBeenCalled();

    const isolation = {
      probe: { available: true, backend: "container-docker" },
      durationMs: 1,
      installed: DOCKER_INSTALLED,
    };
    // The second ends inside the first: neither holds the workspace.
    await withGovernedWindowsStep({ workspace: workspace(), isolation }, () =>
      withGovernedWindowsStep({ workspace: workspace(), isolation }, () => Promise.resolve()),
    );
  });

  it("gives no Windows step off Windows, and a served host runtime keeps its own plan", async () => {
    const seen = await withGovernedWindowsStep(
      {
        workspace: workspace(),
        platform: "darwin",
        isolation: {
          probe: { available: true, backend: "container-docker" },
          durationMs: 1,
          installed: DOCKER_INSTALLED,
        },
      },
      (step, host) => Promise.resolve({ step, host }),
    );
    expect(seen.step).toBeUndefined();
    // Always named, so the planner does not scan and ask a second time.
    expect(seen.host).toEqual({
      sandboxAvailability: DOCKER_INSTALLED,
      enforcedNetworkAvailable: true,
    });
    expect(resolution.calls).toEqual([]);
  });

  // Review of the combined #4878/#4877 PR: on a Mac whose Docker is installed but not running, the
  // command runner and a workflow verify stage planned again, found the installed Docker and failed
  // inside its client; only the verifier fell back to Seatbelt.
  it("hands a Mac with a stopped Docker the verifier's Seatbelt backends off Windows", async () => {
    const isolation = {
      probe: { available: true, backend: "seatbelt" as const },
      durationMs: 1,
      installed: {
        docker: true,
        podman: false,
        bubblewrap: false,
        unshare: false,
        seatbelt: true,
        windowsAppContainer: false,
      },
    };
    const seen = await withGovernedWindowsStep(
      { workspace: workspace(), platform: "darwin", isolation },
      (step, host) => Promise.resolve({ step, host }),
    );
    expect(seen.step).toBeUndefined();
    expect(seen.host).toEqual({
      sandboxAvailability: { ...isolation.installed, docker: false },
      stepsShareHostTree: true,
      enforcedNetworkAvailable: true,
    });
  });

  it("routes supervisor diagnostics to the injected sink for every probe", async () => {
    const sink = { write: vi.fn() };
    probeNetworkIsolation(root, undefined, "sync", sink);
    await probeNetworkIsolationServed(
      root,
      undefined,
      "served",
      undefined,
      undefined,
      undefined,
      sink,
    );
    await timedNetworkIsolationProbe(root, undefined, "timed", undefined, sink);
    await workflowVerificationStepScope(
      "stage",
      undefined,
      sink,
    )(workspace(), () => Promise.resolve());
    expect(resolution.calls).toEqual(["sync", "served", "timed", "stage"]);
    expect(resolvedSinks.map((target) => target === sink)).toEqual([true, true, true, true]);
  });

  it("records the workflow sweep under the stage correlation", async () => {
    const events: ServerLogEvent[] = [];
    const scope = workflowVerificationStepScope("wf-sweep", undefined, {
      write: (event): void => void events.push(event),
    });
    await scope(workspace(), (deps) => {
      if (deps === undefined) throw new Error("Missing workflow verification scope.");
      deps.onDescendantsSwept(
        { outcome: "clean", roundCount: 0, checkCount: 1, identityProofCount: 0, memberCount: 0 },
        5,
      );
      return Promise.resolve();
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "coding-runtime.descendants.swept",
        correlationId: "wf-sweep",
      }),
    );
    expect(
      events.find((event) => event.op === "coding-runtime.descendants.swept")?.extra,
    ).toMatchObject({ outcome: "clean" });
  });

  it("hands a workflow verify stage the supervisor, the backends and the step copy", async () => {
    const scope = workflowVerificationStepScope("wf-1");
    const seen = await scope(workspace(), (deps) =>
      Promise.resolve({
        supervised: deps?.windowsStepSupervisor !== undefined,
        copyFs: deps?.stepFs === nodeWorkspaceFs,
        stepWorkspace: typeof deps?.stepWorkspace === "function",
        prepared: typeof deps?.prepareStepWorkspace === "function",
        appContainer: deps?.sandboxAvailability?.windowsAppContainer,
      }),
    );
    expect(seen).toEqual({
      supervised: true,
      copyFs: true,
      stepWorkspace: true,
      prepared: true,
      appContainer: true,
    });
    expect(resolution.calls).toEqual(["wf-1"]);
  });

  // A Docker running Windows containers was passed over without a word as soon as the helper served.
  it("says that the step stands in for an installed engine that is not served (#4947)", async () => {
    const isolation = {
      probe: { available: true, backend: "windows-appcontainer" },
      durationMs: 1,
      installed: { ...DOCKER_INSTALLED, windowsAppContainer: true },
    };
    const seen = await withGovernedWindowsStep({ workspace: workspace(), isolation }, (step) =>
      Promise.resolve(step),
    );
    expect(seen?.containerEngineStopped).toBe(true);
  });

  it("hands that to a workflow's verify stage, which is what keiko verify reads (#4947)", async () => {
    vi.mocked(sandbox.probeBackends).mockReturnValue(DOCKER_INSTALLED);
    // An engine on another computer is never asked and never used, so no socket is touched.
    vi.stubEnv("DOCKER_HOST", "tcp://192.0.2.1:2375");
    vi.stubEnv("DOCKER_CONTEXT", "");
    const stopped = await workflowVerificationStepScope("wf-3")(workspace(), (deps) =>
      Promise.resolve(deps?.containerEngineStopped),
    );
    expect(stopped).toBe(true);
  });

  it("says nothing about an engine on a host that has none installed (#4947)", async () => {
    const plain = await workflowVerificationStepScope("wf-4")(workspace(), (deps) =>
      Promise.resolve(deps?.containerEngineStopped),
    );
    expect(plain).toBeUndefined();
  });

  // FU-1218-04.3: a verify stage took its network availability from a second, synchronous probe,
  // which can disagree with the served one that chose the backend.
  it("states the network availability of the backend it chose", async () => {
    const scope = workflowVerificationStepScope("wf-2");
    const step = await scope(workspace(), (deps) =>
      Promise.resolve(deps?.enforcedNetworkAvailable),
    );
    expect(step).toBe(true);

    const refused = await withGovernedWindowsStep(
      {
        workspace: workspace(),
        isolation: {
          probe: { available: false, backend: "container-docker" },
          durationMs: 1,
          installed: DOCKER_INSTALLED,
        },
      },
      (_step, host) => Promise.resolve(host?.enforcedNetworkAvailable),
    );
    expect(refused).toBe(false);
  });
});
