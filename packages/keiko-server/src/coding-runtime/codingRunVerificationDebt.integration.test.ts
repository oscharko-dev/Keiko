import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CodingWorkbenchRuntimeSnapshot,
  WorkbenchDescriptionDraftReview,
} from "@oscharko-dev/keiko-contracts";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { describe, expect, it, vi } from "vitest";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../../tests/support/buffered-server-log.js";
import { deferred } from "../_support.js";
import { buildCspHeader } from "../csp.js";
import { buildUiHandlerDeps, type BuildHandlerDepsOptions, type UiHandlerDeps } from "../deps.js";
import { UI_HOST } from "../server.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { closeUiTestServer, startUiTestServer } from "../ui-test-server/_support.js";
import * as runtimeControl from "./codingRuntimeControlPlane.js";
import type { CodingRuntimeOrchestrator } from "./codingRuntimeOrchestrator.js";
import type {
  CodingRuntimeManager,
  CodingRuntimeRunResult,
  CodingRuntimeStopResult,
} from "./codingRuntimeManager.js";
import { codingVerificationTargetDigest } from "./productionManagedWorktreeTools.js";
import type {
  CodingRuntimeTaskDispatchResult,
  CodingRuntimeTaskOutcome,
} from "./productionCodingRuntimeHost.js";

const output = { byteCount: 0, lineCount: 0, sha256: "a".repeat(64), truncated: false };

function unexpectedManagerOperation(): never {
  throw new Error("Unexpected operation in the verification handoff fixture");
}

function fixtureManager(): CodingRuntimeManager {
  const results = new Map<string, CodingRuntimeRunResult["status"]>();
  return {
    start: ({ runId }) => ({ ok: true, runId, status: "ready" }),
    stop: (runId, status = "cancelled"): Promise<CodingRuntimeStopResult> => {
      results.set(runId, status);
      return Promise.resolve({ ok: true, status: "stopped" });
    },
    issueApproval: unexpectedManagerOperation,
    pause: unexpectedManagerOperation,
    resume: unexpectedManagerOperation,
    takeover: unexpectedManagerOperation,
    reconcile: unexpectedManagerOperation,
    health: () => ({ status: "stopped" }),
    pendingApprovalReview: () => undefined,
    result: (runId): CodingRuntimeRunResult | undefined => {
      const status = results.get(runId);
      return status === undefined ? undefined : { status, exitCode: null, output, error: output };
    },
  };
}

interface ActorRun {
  readonly manager: CodingRuntimeManager;
  readonly actor: CodingRuntimeOrchestrator;
  readonly complete: ReturnType<typeof deferred<CodingRuntimeTaskOutcome>>;
}

function fixtureRuntimeHost(
  register: (runId: string, complete: ActorRun["complete"], manager: CodingRuntimeManager) => void,
  taskRefFor: (workspaceId: string) => string,
  prepare?: () => Promise<void>,
): runtimeControl.CodingRuntimeHost {
  const pending = new Map<string, ActorRun["complete"]>();
  const manager = fixtureManager();
  return {
    createManager: () => manager,
    launchResolver: {
      ...(prepare === undefined ? {} : { prepare }),
      resolve: ({ workspaceId }) => ({
        taskRef: taskRefFor(workspaceId),
        treeBindingId: "fixture-tree",
        authorityEnvelopeDigest: "a".repeat(64),
        adapterKind: "codex-cli",
        runtimeSource: "codex-cli-adapter",
        modelSource: "keiko-model-gateway",
        effectiveMode: "supervised-coding",
        executablePath: "/managed/runtime",
        managedRoot: "/managed",
        gatewayUrl: "http://127.0.0.1:1",
        modelProfileId: "fixture-model",
        args: [],
        inheritedEnvAllowlist: [],
        shutdownTimeoutMs: 1_000,
        startTimeoutMs: 1_000,
      }),
    },
    approvalAuthority: { issue: unexpectedManagerOperation },
    cancellationRegistry: { signalFor: () => undefined },
    taskDispatcher: {
      dispatch: ({ runId, origin }): Promise<CodingRuntimeTaskDispatchResult> => {
        if (origin === "verification-continuation") return Promise.resolve({ ok: false });
        const complete = deferred<CodingRuntimeTaskOutcome>();
        pending.set(runId, complete);
        register(runId, complete, manager);
        const completion = complete.promise.finally(() => {
          pending.delete(runId);
        });
        return Promise.resolve({ ok: true, completion });
      },
      abort: ({ runId }): Promise<boolean> => {
        const complete = pending.get(runId);
        if (complete === undefined) return Promise.resolve(false);
        pending.delete(runId);
        complete.resolve("cancelled");
        return Promise.resolve(true);
      },
    },
  };
}

function observeProductionActors(
  runs: Map<string, ActorRun>,
  activityLog: BufferedServerLogSink,
  prepare?: () => Promise<void>,
): () => void {
  const create = runtimeControl.createCodingRuntimeControlPlane;
  const spy = vi
    .spyOn(runtimeControl, "createCodingRuntimeControlPlane")
    .mockImplementation((input) => {
      // Keep the production Workbench graph and actor creation. Supply just the deterministic runtime
      // adapter at the end of those ports so starting a fixture does not launch a native process.
      const runtimeHost = fixtureRuntimeHost(
        (runId, complete, manager) => {
          runs.set(runId, { actor: plane.orchestrator, complete, manager });
        },
        (workspaceId) => {
          const bound = input.workspaceLifecycle.getBoundWorkspace?.(workspaceId);
          if (bound === undefined) throw new Error("The run did not have a bound workspace");
          return bound.instance.taskId;
        },
        prepare,
      );
      const plane = create({ ...input, runtimeHost, activityLog });
      return plane;
    });
  return (): void => {
    spy.mockRestore();
  };
}

interface Started extends ActorRun {
  readonly runId: string;
}

interface VerificationScenario {
  readonly start: (id: string, conversationId?: string, slot?: number) => Promise<Started>;
  readonly retry: (runId: string, requestId: string) => Promise<Started>;
  readonly fork: (id: string, taskId: string) => Promise<Started>;
  readonly acknowledge: (runId: string) => Promise<CodingWorkbenchRuntimeSnapshot>;
  readonly read: (runId: string) => Promise<CodingWorkbenchRuntimeSnapshot>;
  readonly startResponse: (id: string, slot: number) => Promise<Response>;
  readonly selectBranch: (slot: number, branch: string) => void;
  readonly recoveryCarriedDebt: (runId: string) => boolean;
  readonly hasLiveController: (runId: string) => boolean;
  readonly recordVerifiedCommit: (runId: string) => void;
  readonly reviewDraft: (
    runId: string,
    proposalId: string,
    snapshotDigest: string,
  ) => Promise<Response>;
  readonly predecessor: (runId: string) => string | undefined;
  readonly settle: (run: Started) => Promise<CodingWorkbenchRuntimeSnapshot>;
}

interface VerificationStartSelection {
  readonly conversationId?: string | undefined;
  readonly fork?: { readonly taskId: string };
}

function verificationScenario(
  deps: UiHandlerDeps,
  actors: Map<string, ActorRun>,
  browser: ReturnType<typeof createPairedBrowserFixture>,
  root: string,
  port: number,
  activityLog: BufferedServerLogSink,
): VerificationScenario {
  const url = `http://${UI_HOST}:${String(port)}/api/coding-workbench/runtime/runs`;
  function postStart(
    endpoint: string,
    requestId: string,
    selection: VerificationStartSelection = {},
    slot = 0,
  ): Promise<Response> {
    return browser.fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Keiko-CSRF": "1",
        [WORKBENCH_SLOT_HEADER]: String(slot),
      },
      body: JSON.stringify({
        requestId,
        taskIntent: "Check the fixture task",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root },
        ...selection,
      }),
    });
  }
  async function requestStart(
    endpoint: string,
    requestId: string,
    selection: VerificationStartSelection = {},
    slot = 0,
  ): Promise<Started> {
    const response = await postStart(endpoint, requestId, selection, slot);
    const snapshot = (await response.json()) as CodingWorkbenchRuntimeSnapshot;
    expect({ status: response.status, snapshot }).toMatchObject({
      status: 200,
      snapshot: { state: "running" },
    });
    const runId = snapshot.runId;
    const run = runId === undefined ? undefined : actors.get(runId);
    if (runId === undefined || run === undefined) throw new Error("Expected a dispatched run");
    return { runId, ...run };
  }
  const read: VerificationScenario["read"] = async (runId) => {
    const response = await browser.fetch(`${url}/${runId}`);
    expect(response.status).toBe(200);
    return (await response.json()) as CodingWorkbenchRuntimeSnapshot;
  };
  return {
    read,
    hasLiveController: (runId) => deps.resolveCodingRun?.(runId)?.orchestrator !== undefined,
    recordVerifiedCommit: (runId): void => {
      recordFixtureVerifiedCommit(deps, runId);
    },
    reviewDraft: (runId, proposalId, snapshotDigest): Promise<Response> => {
      const query = new URLSearchParams({ proposalId, snapshotDigest });
      return browser.fetch(`${url}/${runId}/description-draft?${query.toString()}`);
    },
    startResponse: (id, slot) => postStart(url, id, {}, slot),
    selectBranch: (slot, branch): void => {
      const view = slot === 0 ? deps : deps.workbenchSelection?.(slot);
      const selected = view?.workspaceLifecycle?.selectLocal?.({
        root,
        branch,
        requestedBy: "test",
      });
      expect(selected?.instance.taskBranch).toBe(branch);
    },
    predecessor: (runId) => deps.codingRuntimeSnapshotStore?.get(runId)?.predecessorRunId,
    recoveryCarriedDebt: (runId) =>
      activityLog.events.some(
        (entry) =>
          entry.op === "coding-runtime.run.settled" &&
          entry.correlationId === runId &&
          entry.extra?.state === "recovery-required" &&
          entry.extra.verificationDebtCarried === true,
      ),
    start: (id, conversationId, slot) => requestStart(url, id, { conversationId }, slot),
    retry: (runId, id) => requestStart(`${url}/${runId}/retry`, id),
    fork: (id, taskId) => requestStart(url, id, { fork: { taskId } }),
    async acknowledge(runId): Promise<CodingWorkbenchRuntimeSnapshot> {
      const response = await browser.fetch(`${url}/${runId}/recovery-ack`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
        body: JSON.stringify({ requestId: runId, acknowledged: true }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as CodingWorkbenchRuntimeSnapshot;
    },
    async settle({ runId, complete }): Promise<CodingWorkbenchRuntimeSnapshot> {
      complete.resolve("succeeded");
      await vi.waitFor(
        () => {
          expect(deps.codingRuntimeSnapshotStore?.get(runId)?.terminalAt).toBeDefined();
        },
        { interval: 1 },
      );
      return read(runId);
    },
  };
}

async function runThroughWorkbench(
  probe: (scenario: VerificationScenario) => Promise<void>,
  localCheckout = false,
  codingRuntimeDescriptionDispatcher?: BuildHandlerDepsOptions["codingRuntimeDescriptionDispatcher"],
  prepare?: () => Promise<void>,
): Promise<void> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "keiko-verification-handoff-")));
  const root = mkdtempSync(join(directory, "workspace-"));
  const actors = new Map<string, ActorRun>();
  const activityLog = createBufferedServerLogSink();
  const restore = observeProductionActors(actors, activityLog, prepare);
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    env: { PATH: process.env.PATH ?? "", KEIKO_PARALLEL_SESSION_LIMIT: "2" },
    evidenceDir: join(directory, "evidence"),
    uiDbPath: join(directory, "keiko-ui.db"),
    codingRuntimeServerPrincipal: () => "verification-fixture-operator",
    codingRuntimeDescriptionDispatcher,
  });
  try {
    deps.store.createProject(root);
    selectFixtureWorkspace(deps, root, localCheckout);
    const browser = createPairedBrowserFixture();
    const { server, port } = await startUiTestServer({
      staticRoot: root,
      csp: buildCspHeader([]),
      handlerDeps: {
        ...deps,
        codingAppSessionChannel: browser.channel,
        workbenchSelection: (slot) => {
          const view = deps.workbenchSelection?.(slot);
          return view === undefined
            ? undefined
            : { ...view, codingAppSessionChannel: browser.channel };
        },
      },
    });
    try {
      await probe(verificationScenario(deps, actors, browser, root, port, activityLog));
    } finally {
      await closeUiTestServer(server);
    }
  } finally {
    restore();
    await deps.dispose?.();
    rmSync(directory, { recursive: true, force: true });
  }
}

const draftRemote = "d".repeat(64);
const draftBase = "1".repeat(40);
const draftHead = "2".repeat(40);
const draftSnapshot = "3".repeat(64);

const retainedDraft = {
  schemaVersion: "1",
  proposalId: "fixture-draft-proposal",
  expiresAt: "2099-01-01T00:00:00.000Z",
  artifact: {
    schemaVersion: "1",
    renderingVersion: "1",
    binding: {
      repositoryId: "fixture-repository",
      remoteDigest: draftRemote,
      baseRef: "main",
      headRef: "topic",
      baseSha: draftBase,
      headSha: draftHead,
      mergeBaseSha: draftBase,
      snapshotDigest: draftSnapshot,
    },
    language: "en",
    outcome: "complete",
    reason: "none",
    coverage: {
      snapshot: {
        totalFiles: 0,
        files: 0,
        hunks: 0,
        bytes: 0,
        omittedFiles: 0,
        omittedHunks: 0,
        truncatedFiles: 0,
        kinds: {
          add: 0,
          modify: 0,
          delete: 0,
          rename: 0,
          copy: 0,
          "mode-change": 0,
          binary: 0,
          submodule: 0,
        },
        omissions: [],
      },
      suppliedEvidenceCount: 0,
      processedEvidenceCount: 0,
      omittedEvidenceCount: 0,
    },
    candidate: { summary: [], keyChanges: [], risks: [], reviewerFocus: [] },
    markdown: "## Retained fixture draft",
    artifactDigest: "4".repeat(64),
  },
} as const satisfies WorkbenchDescriptionDraftReview;

function recordFixtureVerifiedCommit(deps: UiHandlerDeps, runId: string): void {
  const store = deps.codingRuntimeSnapshotStore;
  const run = store?.get(runId);
  if (store === undefined || run === undefined) throw new Error("Expected the fixture run");
  store.recordVerifiedCommit({
    schemaVersion: "1",
    status: "succeeded",
    reason: "completed",
    recordedAt: run.updatedAt,
    proposalId: "fixture-commit-proposal",
    runId,
    envelopeDigest: "6".repeat(64),
    runtimeAuthorityDigest: run.authorityDigest,
    workspaceDigest: run.workspaceDigest,
    repositoryDigest: draftRemote,
    baseSha: draftBase,
    parentSha: draftBase,
    stagedTreeDigest: "7".repeat(64),
    committedTreeDigest: "7".repeat(64),
    verificationEvidenceId: "fixture-verification-evidence",
    messageDigest: "8".repeat(64),
    headSha: draftHead,
  });
}

function selectFixtureWorkspace(deps: UiHandlerDeps, root: string, localCheckout: boolean): void {
  if (localCheckout) initializeCheckout(root);
  for (const view of [deps, deps.workbenchSelection?.(1)]) {
    const lifecycle = view?.workspaceLifecycle;
    const selected = localCheckout
      ? lifecycle?.selectLocal?.({ root, branch: "main", requestedBy: "test" })
      : lifecycle?.selectFolder?.({ root, requestedBy: "test" });
    expect(selected).toBeDefined();
  }
}

function initializeCheckout(root: string): void {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Keiko Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-q",
      "--no-gpg-sign",
      "--allow-empty",
      "-m",
      "Fixture",
    ],
    { cwd: root },
  );
  execFileSync("git", ["branch", "topic"], { cwd: root });
}

async function leaveUncheckedEdit(
  scenario: VerificationScenario,
  requestId: string,
  slot = 0,
): Promise<{ runId: string; taskId: string }> {
  const run = await scenario.start(requestId, undefined, slot);
  run.actor.observeEditOutcome(run.runId, { kind: "applied", changedPaths: ["src/fixture.ts"] });
  expect(await scenario.settle(run)).toMatchObject({ state: "succeeded" });
  return { runId: run.runId, taskId: historyTaskId(run) };
}

function historyTaskId(run: Started): string {
  const taskId = run.actor.getHistory()?.forRun(run.runId)?.id;
  if (taskId === undefined) throw new Error("Expected the fixture's Coding History task");
  return taskId;
}

async function verify(run: Started, status: "passed" | "failed"): Promise<void> {
  await run.actor.ingest({
    schemaVersion: "1",
    eventId: `verification-${run.runId}`,
    runId: run.runId,
    occurredAt: "2026-12-12T00:00:00.000Z",
    kind: "verification-summarized",
    verificationKind: "targeted-test",
    verificationStatus: status,
    passedCount: status === "passed" ? 1 : 0,
    failedCount: status === "failed" ? 1 : 0,
    skippedCount: 0,
    verificationEditRevision: run.actor.verificationRevision(run.runId),
    verificationTargetDigest: codingVerificationTargetDigest("fixture-check"),
  });
}

async function enterRecovery(scenario: VerificationScenario, run: Started): Promise<void> {
  const result = await run.actor.ingest({
    schemaVersion: "1",
    eventId: `recovery-${run.runId}`,
    runId: run.runId,
    occurredAt: "2026-12-12T00:00:00.000Z",
    kind: "failure-redacted",
    failureCode: "recovery-required",
  });
  expect(result).toMatchObject({ ok: true, snapshot: { state: "recovery-required" } });
  expect(await scenario.read(run.runId)).toMatchObject({
    runId: run.runId,
    state: "recovery-required",
  });
}

async function stopWithLateRollback(scenario: VerificationScenario): Promise<Started> {
  const run = await scenario.start("verified-before-stop");
  const { actor, runId, manager } = run;
  actor.observeEditOutcome(runId, { kind: "applied", changedPaths: ["src/fixture.ts"] });
  await verify(run, "passed");
  const stop = vi.spyOn(manager, "stop").mockResolvedValueOnce({
    ok: false,
    failureCode: "runtime-reap-unproven",
    retryable: false,
  });
  try {
    expect(await actor.stop(runId, { requestId: runId })).toMatchObject({
      ok: true,
      snapshot: { state: "recovery-required" },
    });
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    stop.mockRestore();
  }
  // The passing check paid the earlier edit. Only the late receipt invalidates that check.
  expect(scenario.recoveryCarriedDebt(runId)).toBe(false);
  actor.observeEditOutcome(runId, { kind: "refused", reasonCode: "EDIT_ROLLBACK_INCOMPLETE" });
  expect(await scenario.acknowledge(runId)).toMatchObject({
    runId,
    recoveryAcknowledged: true,
    rollbackIncomplete: true,
  });
  return run;
}

async function requireRecovery(scenario: VerificationScenario, run: Started): Promise<void> {
  await enterRecovery(scenario, run);
  expect(await scenario.acknowledge(run.runId)).toMatchObject({
    runId: run.runId,
    state: "recovery-required",
    recoveryAcknowledged: true,
  });
}

describe("checkout admission across Workbench selections", () => {
  it("keeps a Local branch stable during another Workbench's pre-durable admission", async () => {
    const entered = deferred<undefined>();
    const resume = deferred<undefined>();
    await runThroughWorkbench(
      async (scenario) => {
        const start = scenario.startResponse("pre-durable-checkout-owner", 0);
        await entered.promise;
        try {
          expect(() => {
            scenario.selectBranch(1, "topic");
          }).toThrow(expect.objectContaining({ code: "RUN_ACTIVE" }));
        } finally {
          resume.resolve(undefined);
          await start;
        }
        expect((await start).status).toBe(200);
      },
      true,
      undefined,
      () => {
        entered.resolve(undefined);
        return resume.promise;
      },
    );
  });

  it("refuses a stale Local selection after a peer switches its checkout", async () => {
    await runThroughWorkbench(async (scenario) => {
      scenario.selectBranch(1, "topic");
      const refused = await scenario.startResponse("stale-main", 0);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        error: { code: "CODING_RUNTIME_WORKSPACE_SELECTION_MISMATCH" },
      });
      scenario.selectBranch(0, "topic");
      const run = await scenario.start("selected-topic");
      expect(await scenario.settle(run)).toMatchObject({ state: "succeeded" });
    }, true);
  });

  it("keeps a peer recovery's checkout closed to an unrelated task until acknowledgement", async () => {
    await runThroughWorkbench(async (scenario) => {
      const interrupted = await scenario.start("recovery-peer", undefined, 1);
      await enterRecovery(scenario, interrupted);
      const refused = await scenario.startResponse("unrelated-task", 0);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        error: { code: "CODING_RUNTIME_ACTIVE_RUN_CONFLICT" },
      });
      await scenario.acknowledge(interrupted.runId);
      const run = await scenario.start("unrelated-after-acknowledgement");
      expect(await scenario.settle(run)).toMatchObject({ state: "succeeded" });
    }, true);
  });
});

const recoveryChecks = [
  ["continues a task with its unpaid recovery debt", false, "start", "failed"],
  ["keeps unpaid recovery debt on an explicit Retry", false, "retry", "failed"],
  ["keeps a passing check paid across recovery and Retry", true, "retry", "succeeded"],
  ["keeps a fork of a recovery task independent", false, "fork", "succeeded"],
] as const;

async function recoverThroughWorkbench(
  scenario: VerificationScenario,
  passed: boolean,
  next: "start" | "retry" | "fork",
): Promise<Started> {
  const original = await leaveUncheckedEdit(scenario, "unchecked-before-recovery");
  const interrupted = await scenario.start("interrupt-follow-up", original.taskId);
  expect(historyTaskId(interrupted)).toBe(original.taskId);
  if (passed) await verify(interrupted, "passed");
  await requireRecovery(scenario, interrupted);
  expect(scenario.recoveryCarriedDebt(interrupted.runId)).toBe(!passed);
  let replacement: Started;
  switch (next) {
    case "start":
      replacement = await scenario.start("continue-from-recovery", original.taskId);
      expect(historyTaskId(replacement)).toBe(original.taskId);
      break;
    case "retry":
      replacement = await scenario.retry(interrupted.runId, "retry-from-recovery");
      expect(scenario.predecessor(replacement.runId)).toBe(interrupted.runId);
      break;
    case "fork":
      replacement = await scenario.fork("fork-from-recovery", original.taskId);
      expect(historyTaskId(replacement)).not.toBe(original.taskId);
      break;
  }
  expect(replacement.actor).not.toBe(interrupted.actor);
  return replacement;
}

const checks = [
  ["failed follow-up", true, "failed", "failed"],
  ["passing follow-up", true, "passed", "succeeded"],
  ["failed check in a new task", false, "failed", "succeeded"],
] as const;

const ownEditRecoveryChecks = [
  ["Start", false, "failed"],
  ["Retry", false, "failed"],
  ["Retry", false, "passed"],
  ["Retry", true, "failed"],
] as const;

describe("verification debt across Workbench run actors", () => {
  it("releases a reaped run's controller while its settled snapshot remains addressable", async () => {
    await runThroughWorkbench(async (scenario) => {
      const run = await scenario.start("controller-lifetime");
      expect(scenario.hasLiveController(run.runId)).toBe(true);
      const settled = await scenario.settle(run);

      expect(scenario.hasLiveController(run.runId)).toBe(false);
      expect(await scenario.read(run.runId)).toEqual(settled);
    });
  });

  it("releases sequential controllers and keeps a retained draft readable", async () => {
    const generated = deferred<undefined>();
    const entered = deferred<undefined>();
    const knownProposal = (id: string, digest: string): boolean =>
      id === retainedDraft.proposalId && digest === draftSnapshot;
    await runThroughWorkbench(
      async (scenario) => {
        const first = await scenario.start("draft-controller");
        scenario.recordVerifiedCommit(first.runId);
        const settled = await scenario.settle(first);
        await entered.promise;
        expect(scenario.hasLiveController(first.runId)).toBe(true);

        for (let index = 0; index < 17; index += 1) {
          const peer = await scenario.start(`controller-peer-${String(index)}`);
          expect(scenario.hasLiveController(peer.runId)).toBe(true);
          await scenario.settle(peer);
          expect(scenario.hasLiveController(peer.runId)).toBe(false);
        }
        generated.resolve(undefined);
        await vi.waitFor(() => {
          expect(scenario.hasLiveController(first.runId)).toBe(false);
        });
        expect(await scenario.read(first.runId)).toMatchObject({
          conversationId: settled.conversationId,
          agent: settled.agent,
          descriptionStatus: { state: "current", proposalId: retainedDraft.proposalId },
        });
        const draft = await scenario.reviewDraft(
          first.runId,
          retainedDraft.proposalId,
          draftSnapshot,
        );
        expect(draft.status).toBe(200);
        expect(await draft.json()).toEqual({ outcome: "draft", draft: retainedDraft });
      },
      false,
      {
        generate: async (scope) => {
          entered.resolve(undefined);
          expect(scope.acceptedMode).toBe("supervised-coding");
          await generated.promise;
          return {
            reason: "generated",
            snapshotDigest: draftSnapshot,
            draftDigest: retainedDraft.artifact.artifactDigest,
            artifactOutcome: "complete",
            proposalId: retainedDraft.proposalId,
          };
        },
        hasProposal: (_scope, id, digest) => knownProposal(id, digest),
        reviewDraft: (_scope, id, digest) =>
          knownProposal(id, digest) ? retainedDraft : undefined,
      },
    );
  });

  it.each(["Start", "Retry", "Fork"] as const)(
    "attributes a late rollback after failed Stop to the exact predecessor on %s",
    async (next) => {
      await runThroughWorkbench(async (scenario) => {
        const prior = await stopWithLateRollback(scenario);
        const taskId = historyTaskId(prior);
        const run =
          next === "Retry"
            ? await scenario.retry(prior.runId, "retry-late-rollback")
            : next === "Start"
              ? await scenario.start("continue-late-rollback", taskId)
              : await scenario.fork("fork-late-rollback", taskId);
        expect(run.actor).not.toBe(prior.actor);
        if (next === "Fork") expect(historyTaskId(run)).not.toBe(taskId);
        else expect(scenario.predecessor(run.runId)).toBe(prior.runId);
        await verify(run, "failed");
        const settled = await scenario.settle(run);
        expect(settled).toMatchObject(
          next === "Fork"
            ? { state: "succeeded" }
            : {
                state: "failed",
                failureCode: "verification-not-evidenced",
                verificationGap: "check-failed",
              },
        );
        expect(settled).not.toHaveProperty("rollbackIncomplete");
        expect(await scenario.read(prior.runId)).toMatchObject({ rollbackIncomplete: true });
      });
    },
  );

  it.each(ownEditRecoveryChecks)(
    "settles %s after the interrupted run's own edit (predecessor verified: %s, successor check: %s)",
    async (next, predecessorVerified, successorCheck) => {
      await runThroughWorkbench(async (scenario) => {
        const interrupted = await scenario.start("own-edit-before-recovery");
        const taskId = historyTaskId(interrupted);
        interrupted.actor.observeEditOutcome(interrupted.runId, {
          kind: "applied",
          changedPaths: ["src/fixture.ts"],
        });
        if (predecessorVerified) await verify(interrupted, "passed");
        await requireRecovery(scenario, interrupted);

        const replacement =
          next === "Start"
            ? await scenario.start("start-after-own-edit", taskId)
            : await scenario.retry(interrupted.runId, "retry-after-own-edit");
        expect(replacement.actor).not.toBe(interrupted.actor);
        expect(scenario.predecessor(replacement.runId)).toBe(interrupted.runId);
        await verify(replacement, successorCheck);
        const failed = !predecessorVerified && successorCheck === "failed";
        expect(await scenario.settle(replacement)).toMatchObject(
          failed
            ? {
                state: "failed",
                failureCode: "verification-not-evidenced",
                verificationGap: "check-failed",
              }
            : { state: "succeeded" },
        );
        expect(scenario.recoveryCarriedDebt(interrupted.runId)).toBe(!predecessorVerified);
      });
    },
  );

  it("keeps a retained predecessor's verification debt after 65 unrelated runs", async () => {
    await runThroughWorkbench(async (scenario) => {
      const first = await leaveUncheckedEdit(scenario, "retained-unchecked-edit");
      const unrelatedTaskIds = new Set<string>();
      for (let index = 0; index < 65; index += 1) {
        const run = await leaveUncheckedEdit(scenario, `peer-unchecked-edit-${String(index)}`, 1);
        unrelatedTaskIds.add(run.taskId);
      }
      expect(unrelatedTaskIds.size).toBe(65);
      expect(unrelatedTaskIds.has(first.taskId)).toBe(false);
      expect(await scenario.read(first.runId)).toMatchObject({
        runId: first.runId,
        state: "succeeded",
      });

      const followUp = await scenario.start("check-retained-predecessor", first.taskId);
      expect(historyTaskId(followUp)).toBe(first.taskId);
      await verify(followUp, "failed");
      expect(await scenario.settle(followUp)).toMatchObject({
        state: "failed",
        failureCode: "verification-not-evidenced",
        verificationGap: "check-failed",
      });
    });
  }, 20_000);

  it.each(recoveryChecks)("%s", async (_label, passed, next, expected) => {
    await runThroughWorkbench(async (scenario) => {
      const replacement = await recoverThroughWorkbench(scenario, passed, next);
      await verify(replacement, "failed");
      expect(await scenario.settle(replacement)).toMatchObject(
        expected === "failed"
          ? {
              state: "failed",
              failureCode: "verification-not-evidenced",
              verificationGap: "check-failed",
            }
          : { state: "succeeded" },
      );
    });
  });

  it.each(checks)(
    "settles a %s from the exact predecessor task",
    async (_label, continued, check, expected) => {
      await runThroughWorkbench(async ({ start, settle }) => {
        const first = await start("unchecked-fixture-edit");
        first.actor.observeEditOutcome(first.runId, {
          kind: "applied",
          changedPaths: ["src/fixture.ts"],
        });
        expect(await settle(first)).toMatchObject({ state: "succeeded" });
        const task = historyTaskId(first);
        const second = await start("verification-follow-up", continued ? task : undefined);
        expect(second.actor).not.toBe(first.actor);
        const nextTask = second.actor.getHistory()?.forRun(second.runId)?.id;
        if (continued) expect(nextTask).toBe(task);
        else expect(nextTask).not.toBe(task);
        await verify(second, check);
        expect(await settle(second)).toMatchObject(
          expected === "failed"
            ? {
                state: "failed",
                failureCode: "verification-not-evidenced",
                verificationGap: "check-failed",
              }
            : { state: "succeeded" },
        );
        if (check === "passed") {
          // The successful predecessor paid the debt, so a later diagnostic is ordinary read-only work.
          const third = await start("read-only-check-after-payment", task);
          await verify(third, "failed");
          expect(await settle(third)).toMatchObject({ state: "succeeded" });
        }
      });
    },
  );
});
