import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as runtimeControl from "./coding-runtime/codingRuntimeControlPlane.js";
import { CodingRunAdmissionWindow } from "./coding-runtime/codingRunAdmissionWindow.js";
import type { CodingRuntimeManager } from "./coding-runtime/codingRuntimeManager.js";
import type { CodingRuntimeTaskOutcome } from "./coding-runtime/productionCodingRuntimeHost.js";
import {
  PARALLEL_SESSION_LIMIT_ENV,
  WORKBENCH_SLOT_HEADER,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { buildCspHeader } from "./csp.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import { depsRoot } from "./request-deps-root.js";
import { UI_HOST } from "./server.js";
import { closeUiTestServer, startUiTestServer } from "./ui-test-server/_support.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { createInMemoryUiStore } from "./store/db.js";
import { handleDeleteProject } from "./store-handlers.js";
import { usesRunOrTaskScope, selectWorkbenchRequest } from "./workbench-selection.js";
import type {
  CodingRuntimeSnapshot,
  CodingRuntimeSnapshotStore,
} from "./coding-runtime/codingRuntimeSnapshotStore.js";
import { runtimeWorkspaceBindingFacts } from "./coding-runtime/codingRuntimeWorkspaceBinding.js";
import { updateCodingHistory } from "./coding-runtime/codingHistoryRoutes.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import { deferred, mockRequest, mockResponse } from "./_support.js";
import { handleSetActiveTaskWorkspace } from "./task-workspace/routes.js";
import type { RouteResult } from "./routes.js";

// Owner decision 2026-12-12: up to the parallel-session limit of Coding Workbenches, each today's
// Workbench again. These tests compose the real BFF graph and check that every further Workbench
// owns its own run services while sharing what the person's browser and the process own once.

const open: UiHandlerDeps[] = [];

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function compose(
  env: Record<string, string>,
  injectedStore = false,
  uiDbPath = join(tmp("ui-workbench-slots-"), "keiko-ui.db"),
  activityLog?: UiHandlerDeps["activityLog"],
): UiHandlerDeps {
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("ev-workbench-slots-"),
    env,
    activityLog,
    ...(injectedStore ? { store: createInMemoryUiStore() } : { uiDbPath }),
  });
  open.push(deps);
  return deps;
}

function request(
  headers: Record<string, string>,
  url = "/api/coding-workbench/runtime/status",
): IncomingMessage {
  return { headers, url } as unknown as IncomingMessage;
}

const digest = "a".repeat(64);
function liveRun(runId: string): CodingRuntimeSnapshot {
  const at = "2026-12-12T00:00:00.000Z";
  return {
    schemaVersion: "1",
    runId,
    state: "starting",
    revision: 0,
    requestedMode: "governed-assist",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: at,
    updatedAt: at,
    taskDigest: digest,
    workspaceDigest: digest,
    operatorDigest: digest,
    authorityDigest: digest,
    bindingDigest: digest,
    provenanceDigest: digest,
    patchByteCount: 0,
    modelRequestCount: 0,
  };
}

function historyCompletionGraph(): UiHandlerDeps {
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("history-run-ownership-evidence-"),
    env: { [PARALLEL_SESSION_LIMIT_ENV]: "2" },
    uiDbPath: join(tmp("history-run-ownership-db-"), "keiko-ui.db"),
    codingRuntimeServerPrincipal: () => "history-test-operator",
    sessionPairingPort: createFakeSessionPairingPort(),
  });
  open.push(deps);
  return deps;
}

function completeHistoryTask(
  deps: UiHandlerDeps,
  id: string,
  cookie: string,
): Promise<RouteResult> {
  const url = new URL(`http://localhost/api/coding-workbench/history/${id}`);
  const req = mockRequest({
    method: "PATCH",
    url: url.pathname,
    body: '{"status":"completed"}',
    headers: { cookie },
  });
  return updateCodingHistory(
    { req, res: mockResponse().res, params: { id }, url, correlationId: "history-completion-test" },
    deps,
  );
}

async function seedInterruptedWorkbench(uiDbPath: string, runId: string): Promise<string> {
  const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "5" }, false, uiDbPath);
  const root = tmp("recovery-workspace-");
  deps.store.createProject(root);
  const view = deps.workbenchSelection?.(4);
  const bound = view?.workspaceLifecycle?.selectFolder?.({ root, requestedBy: "test-operator" });
  const snapshots = view?.codingRuntimeSnapshotStore;
  if (bound === undefined || snapshots === undefined) throw new Error("Expected a bound workspace");
  snapshots.create({ ...liveRun(runId), ...runtimeWorkspaceBindingFacts(bound) });
  await deps.dispose?.();
  return bound.instance.workspaceId;
}

function workbenchLifecycle(
  deps: UiHandlerDeps,
  slot: number,
): NonNullable<UiHandlerDeps["workspaceLifecycle"]> {
  const lifecycle = deps.workbenchSelection?.(slot)?.workspaceLifecycle;
  if (lifecycle === undefined) throw new Error("Expected a Workbench lifecycle");
  return lifecycle;
}

function seedUnrelatedRemovalSelection(deps: UiHandlerDeps, root: string): string {
  mkdirSync(root);
  deps.store.createProject(root);
  const selection = workbenchLifecycle(deps, 2).selectFolder?.({
    root,
    requestedBy: "test-operator",
  });
  if (selection === undefined) throw new Error("Expected a selected folder");
  return selection.instance.workspaceId;
}

function initializeRepository(root: string): void {
  mkdirSync(root);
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
      "--allow-empty",
      "-m",
      "seed",
    ],
    { cwd: root },
  );
}

async function seedManagedRemovalSelection(deps: UiHandlerDeps, root: string): Promise<string> {
  initializeRepository(root);
  deps.store.createProject(root);
  const provisioned = await deps.workspaceProvisioning?.provision({
    repositoryRequestPath: root,
    taskId: "retained-task",
    baseBranch: "main",
    requestedBy: "test-operator",
  });
  if (provisioned === undefined) throw new Error("Expected a managed workspace");
  const { workspaceId } = provisioned.instance;
  for (const slot of [1, 4]) {
    await workbenchLifecycle(deps, slot).setActive({
      workspaceId,
      requestedBy: "test-operator",
      acquireLock: false,
    });
  }
  return workspaceId;
}

const RETIRED_LOCAL_RUN = "run-retired-local-checkout";
const TEST_OPERATOR = "test-operator";

async function seedRetiredLocalRun(
  uiDbPath: string,
  roots: readonly [protectedCheckout: string, unrelatedCheckout: string],
  retainWorkspaceId: boolean,
  retainHistory = false,
): Promise<string | undefined> {
  const env = { PATH: process.env.PATH ?? "", [PARALLEL_SESSION_LIMIT_ENV]: "5" };
  const initial = compose(env, false, uiDbPath);
  for (const root of roots) {
    initializeRepository(root);
    execFileSync("git", ["branch", "topic"], { cwd: root });
    initial.store.createProject(root);
  }
  const workspaceId = seedRetiredLocalSnapshot(initial, roots[0], retainWorkspaceId);
  if (retainHistory) seedLegacyRemovalHistory(initial, roots[0]);
  await initial.dispose?.();
  return workspaceId;
}

function seedLegacyRemovalHistory(deps: UiHandlerDeps, root: string): void {
  const instance = workbenchLifecycle(deps, 4).getActive()?.instance;
  const history = deps.store.codingHistory;
  if (instance === undefined || history === undefined)
    throw new Error("Missing Local history fixture");
  history.begin({
    projectPath: root,
    title: "Recover the interrupted Local task",
    modelId: "coding",
    workspaceId: instance.workspaceId,
    taskId: instance.taskId,
    branch: instance.taskBranch,
    operatorDigest: createHash("sha256").update(TEST_OPERATOR).digest("hex"),
    runId: RETIRED_LOCAL_RUN,
    intent: "Continue the selected task",
  });
}

function seedRetiredLocalSnapshot(
  initial: UiHandlerDeps,
  root: string,
  retainWorkspaceId: boolean,
): string | undefined {
  const view = initial.workbenchSelection?.(4);
  const bound = view?.workspaceLifecycle?.selectLocal?.({
    root,
    branch: "main",
    requestedBy: TEST_OPERATOR,
  });
  const snapshots = view?.codingRuntimeSnapshotStore;
  if (bound === undefined || snapshots === undefined) throw new Error("Expected a Local binding");
  const { workspaceId, ...binding } = runtimeWorkspaceBindingFacts(bound);
  snapshots.create({
    ...liveRun(RETIRED_LOCAL_RUN),
    ...binding,
    ...(retainWorkspaceId ? { workspaceId } : {}),
  });
  return retainWorkspaceId ? workspaceId : undefined;
}

function localBranch(root: string): string {
  return execFileSync("git", ["branch", "--show-current"], { cwd: root, encoding: "utf8" }).trim();
}

interface RetiredLocalProbe {
  readonly root: string;
  readonly unrelated: string;
  readonly select: (checkout: string, branch: string) => Promise<Response>;
  readonly acknowledge: () => Promise<Response>;
  readonly remove: (checkout: string) => Promise<Response>;
  readonly historyPresent: () => boolean;
}

async function restartRetiredLocalRun(
  state: string,
  retainWorkspaceId: boolean,
  retainHistory: boolean,
  activityLog: UiHandlerDeps["activityLog"],
): Promise<{ root: string; unrelated: string; restarted: UiHandlerDeps }> {
  const uiDbPath = join(state, "keiko-ui.db");
  const root = join(state, "protected");
  const unrelated = join(state, "unrelated");
  const workspaceId = await seedRetiredLocalRun(
    uiDbPath,
    [root, unrelated],
    retainWorkspaceId,
    retainHistory,
  );
  const env = { PATH: process.env.PATH ?? "", [PARALLEL_SESSION_LIMIT_ENV]: "1" };
  const restarted = compose(env, false, uiDbPath, activityLog);
  expect(restarted.workbenchSelection).toBeUndefined();
  expect(restarted.codingRuntimeSnapshotStore?.get(RETIRED_LOCAL_RUN)?.workspaceId).toBe(
    workspaceId,
  );
  return { root, unrelated, restarted };
}

function retiredLocalActions(
  state: { root: string; unrelated: string; restarted: UiHandlerDeps },
  base: string,
  run: string,
  browser: ReturnType<typeof createPairedBrowserFixture>,
): RetiredLocalProbe {
  const headers = { "Content-Type": "application/json", "X-Keiko-CSRF": "1" };
  const post = (url: string, body: unknown): Promise<Response> =>
    browser.fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  return {
    root: state.root,
    unrelated: state.unrelated,
    select: (checkout, branch) =>
      post(`${base}/api/task-workspaces/local`, {
        root: checkout,
        branch,
        requestedBy: TEST_OPERATOR,
      }),
    acknowledge: () =>
      post(`${run}/recovery-ack`, { requestId: RETIRED_LOCAL_RUN, acknowledged: true }),
    remove: (checkout): Promise<Response> => {
      const url = new URL("/api/projects", base);
      url.searchParams.set("path", checkout);
      url.searchParams.set("removeCodingHistory", "true");
      return browser.fetch(url.href, { method: "DELETE", headers });
    },
    historyPresent: () =>
      state.restarted.store.codingHistory?.forRun(RETIRED_LOCAL_RUN) !== undefined,
  };
}

async function withRetiredLocalRun(
  retainWorkspaceId: boolean,
  probe: (scenario: RetiredLocalProbe) => Promise<void>,
  retainHistory = false,
  activityLog?: UiHandlerDeps["activityLog"],
): Promise<void> {
  const state = tmp("keiko-local-recovery-");
  const fixture = await restartRetiredLocalRun(
    state,
    retainWorkspaceId,
    retainHistory,
    activityLog,
  );
  const browser = createPairedBrowserFixture();
  const staticRoot = join(state, "static");
  mkdirSync(staticRoot);
  const { server, port } = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: { ...fixture.restarted, codingAppSessionChannel: browser.channel },
  });
  const base = `http://${UI_HOST}:${String(port)}`;
  const run = `${base}/api/coding-workbench/runtime/runs/${RETIRED_LOCAL_RUN}`;
  try {
    const recovery = await browser.fetch(run);
    expect(recovery.status).toBe(200);
    expect(await recovery.json()).toMatchObject({
      runId: RETIRED_LOCAL_RUN,
      state: "recovery-required",
    });
    await probe(retiredLocalActions(fixture, base, run, browser));
  } finally {
    await closeUiTestServer(server);
    await disposeComposedWorkbenches();
    rmSync(state, { recursive: true, force: true });
  }
}

function removeFixtureProject(deps: UiHandlerDeps, root: string): Promise<RouteResult> {
  const url = new URL("http://localhost/api/projects");
  url.searchParams.set("path", root);
  const req = mockRequest({ method: "DELETE", url: `${url.pathname}${url.search}` });
  return handleDeleteProject(
    { req, res: mockResponse().res, params: {}, url, correlationId: "workbench-removal" },
    deps,
  );
}

function fixtureRepositoryManager(): CodingRuntimeManager {
  const unused = (): never => {
    throw new Error("Unexpected operation in the repository removal fixture");
  };
  return {
    start: ({ runId }) => ({ ok: true, runId, status: "ready" }),
    stop: () => Promise.resolve({ ok: true, status: "stopped" }),
    health: () => ({ status: "stopped" }),
    result: () => undefined,
    pendingApprovalReview: () => undefined,
    issueApproval: unused,
    pause: unused,
    resume: unused,
    takeover: unused,
    reconcile: unused,
  };
}

function installRepositoryRuntime(
  heldRoot: string,
  entered: () => void,
  releaseLaunch: Promise<undefined>,
): () => void {
  const create = runtimeControl.createCodingRuntimeControlPlane;
  const spy = vi
    .spyOn(runtimeControl, "createCodingRuntimeControlPlane")
    .mockImplementation((input) =>
      create({
        ...input,
        runtimeHost: repositoryRuntimeHost(input, heldRoot, entered, releaseLaunch),
      }),
    );
  return (): void => {
    spy.mockRestore();
  };
}

function observeQueuedWorkbench(queued: () => void): () => void {
  const serial = Object.getOwnPropertyDescriptor(CodingRunAdmissionWindow.prototype, "serial")
    ?.value as CodingRunAdmissionWindow<unknown>["serial"];
  const spy = vi.spyOn(CodingRunAdmissionWindow.prototype, "serial").mockImplementation(function <
    T,
  >(this: CodingRunAdmissionWindow<unknown>, work: () => T | Promise<T>): Promise<T> {
    if (this.starting()) queued();
    return serial.call(this, work) as Promise<T>;
  });
  return (): void => {
    spy.mockRestore();
  };
}

function repositoryRuntimeHost(
  input: Parameters<typeof runtimeControl.createCodingRuntimeControlPlane>[0],
  heldRoot: string,
  entered: () => void,
  releaseLaunch: Promise<undefined>,
): runtimeControl.CodingRuntimeHost {
  const completion = deferred<CodingRuntimeTaskOutcome>();
  return {
    createManager: fixtureRepositoryManager,
    approvalAuthority: {
      issue: (): never => {
        throw new Error("Unexpected approval in the fixture");
      },
    },
    cancellationRegistry: { signalFor: () => undefined },
    taskDispatcher: {
      dispatch: () => Promise.resolve({ ok: true, completion: completion.promise }),
      abort: (): Promise<boolean> => {
        completion.resolve("cancelled");
        return Promise.resolve(true);
      },
    },
    launchResolver: {
      prepare: ({ workspaceRoot }): Promise<void> => {
        if (workspaceRoot !== heldRoot) return Promise.resolve();
        entered();
        return releaseLaunch;
      },
      resolve: ({
        workspaceId,
      }): ReturnType<runtimeControl.CodingRuntimeHost["launchResolver"]["resolve"]> => {
        const instance = input.workspaceLifecycle.getBoundWorkspace?.(workspaceId)?.instance;
        if (instance === undefined) throw new Error("Missing repository");
        return {
          taskRef: instance.taskId,
          treeBindingId: "repository-removal-fixture",
          authorityEnvelopeDigest: digest,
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
        };
      },
    },
  };
}

function startRemovalFixtureRun(
  deps: UiHandlerDeps,
  slot: number,
  root: string,
): ReturnType<NonNullable<UiHandlerDeps["codingRuntimeOrchestrator"]>["start"]> {
  const view = deps.workbenchSelection?.(slot);
  const selected = view?.workspaceLifecycle?.selectFolder?.({ root, requestedBy: TEST_OPERATOR });
  if (selected === undefined || view?.codingRuntimeOrchestrator === undefined)
    throw new Error("Missing a bound Workbench");
  return view.codingRuntimeOrchestrator.start({
    requestId: `start-removal-fixture-${String(slot)}`,
    taskIntent: "Keep the Workbench usable",
    requestedMode: "supervised-coding",
    expectedWorkspace: { root },
  });
}

function manageWorkspaceActivation(deps: UiHandlerDeps, workspaceId: string): Promise<RouteResult> {
  const url = new URL("http://localhost/api/task-workspaces/active");
  const req = mockRequest({
    method: "POST",
    url: url.pathname,
    body: JSON.stringify({ workspaceId, requestedBy: "test-operator" }),
  });
  return handleSetActiveTaskWorkspace(
    { req, res: mockResponse().res, params: {}, url, correlationId: "workbench-activation" },
    deps,
  );
}

async function disposeComposedWorkbenches(): Promise<void> {
  await Promise.all(open.splice(0).map((deps) => Promise.resolve(deps.dispose?.())));
}

afterEach(disposeComposedWorkbenches);

describe("parallel Coding Workbench slots", () => {
  it("awaits every run's shutdown and retains its faults before closing MCP and the store", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("parallel-shutdown-ev-"),
      uiDbPath: join(tmp("parallel-shutdown-store-"), "keiko-ui.db"),
      env: { [PARALLEL_SESSION_LIMIT_ENV]: "2" },
    });
    if (deps.mcpConnections === undefined) throw new Error("Missing shared MCP connections");
    const closeMcp = vi.spyOn(deps.mcpConnections, "close");
    const first = new RangeError("first actor");
    const second = new TypeError("second actor");
    const entered = deferred<undefined>();
    const finish = deferred<undefined>();
    const actors = vi.spyOn(CodingRunAdmissionWindow.prototype, "close").mockReturnValueOnce([
      { shutdown: (): Promise<never> => Promise.reject(first) },
      {
        shutdown: async (): Promise<never> => {
          entered.resolve(undefined);
          await finish.promise;
          throw second;
        },
      },
    ]);
    const disposed = Promise.resolve(deps.dispose?.()).catch((error: unknown) => error);
    try {
      await entered.promise;
      await new Promise<void>((done) => setImmediate(done));
      expect(closeMcp).not.toHaveBeenCalled();
      expect(deps.store.listProjects()).toEqual([]);
      finish.resolve(undefined);
      expect(await disposed).toMatchObject({ errors: [first, second] });
      expect(closeMcp).toHaveBeenCalledOnce();
    } finally {
      finish.resolve(undefined);
      await disposed;
      actors.mockRestore();
      closeMcp.mockRestore();
    }
  });

  it.each([1, 16])("has a single bootstrap runtime while %i Workbenches remain idle", (limit) => {
    const construct = vi.spyOn(runtimeControl, "createCodingRuntimeControlPlane");
    try {
      const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: String(limit) });
      for (let index = 0; index < limit; index++) {
        const view = index === 0 ? deps : deps.workbenchSelection?.(index);
        expect(view?.codingRuntimeOrchestrator?.status().state).toBe("idle");
      }
      expect(construct).toHaveBeenCalledTimes(1);
    } finally {
      construct.mockRestore();
    }
  });

  it("composes one further Workbench per slot below the configured limit", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    expect([1, 2, 3].filter((slot) => deps.workbenchSelection?.(slot) !== undefined)).toEqual([
      1, 2,
    ]);
  });

  it("shares the run event hub while keeping distinct Workbench selection and admission", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const graphs = [deps, deps.workbenchSelection?.(1), deps.workbenchSelection?.(2)];
    expect(graphs.map((graph) => graph?.codingRuntimeEventHub)).toEqual([
      deps.codingRuntimeEventHub,
      deps.codingRuntimeEventHub,
      deps.codingRuntimeEventHub,
    ]);
    for (const key of [
      "codingRuntimeOrchestrator",
      "workspaceLifecycle",
      "codingRuntimeSnapshotStore",
      "codingAppSessionChannel",
    ] as const) {
      const values = graphs.map((graph) => graph?.[key]);
      expect(values.every((value) => value !== undefined)).toBe(true);
      expect(new Set(values).size).toBe(graphs.length);
    }
  });

  it.each(["starting", "running"] as const)(
    "keeps a task with a secondary %s run active when its browser completes it from History",
    async (state) => {
      const deps = historyCompletionGraph();
      const secondary = deps.workbenchSelection?.(1)?.codingRuntimeSnapshotStore;
      const taskStore = deps.store.codingHistory;
      const pairing = deps.codingAppSessionChannel?.pair(fakePairingRequestBody());
      if (secondary === undefined || taskStore === undefined || pairing?.paired !== true) {
        throw new Error("Missing secondary runtime or paired History");
      }
      const runId = "secondary-history-run";
      const operatorDigest = createHash("sha256").update("history-test-operator").digest("hex");
      const task = taskStore.begin({
        projectPath: tmp("secondary-history-workspace-"),
        title: "Secondary Workbench task",
        modelId: "coding",
        workspaceId: "history-completion-workspace",
        taskId: "history-completion-task",
        branch: "feature/history",
        operatorDigest,
        runId,
        intent: "Continue the selected task",
      });
      secondary.create({ ...liveRun(runId), state });
      const cookie = `${APP_SESSION_COOKIE_NAME}=${pairing.cookieToken}`;

      expect(await completeHistoryTask(deps, task.id, cookie)).toMatchObject({
        status: 409,
        body: { error: { code: "ACTIVE_RUN_CONFLICT" } },
      });
      expect(taskStore.get(task.id, operatorDigest)?.status).toBe("active");
    },
  );

  it("shares the process-wide services instead of copying them", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "2" });
    const slot = deps.workbenchSelection?.(1);
    expect(slot).toBeDefined();
    expect(slot?.runtimeMutationLease).toBe(deps.runtimeMutationLease);
    expect(slot?.gatewayConfig).toBe(deps.gatewayConfig);
    expect(slot?.codingWorkbenchEvidenceStore).toBe(deps.codingWorkbenchEvidenceStore);
    expect(slot?.workspaceProvisioning).toBe(deps.workspaceProvisioning);
    expect(slot === undefined ? undefined : depsRoot(slot)).toBe(deps);
  });

  it("starts every further Workbench idle, with no workspace and no run", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "2" });
    const slot = deps.workbenchSelection?.(1);
    expect(slot?.workspaceLifecycle?.activeWorkspaceId()).toBeUndefined();
    expect(slot?.codingRuntimeOrchestrator?.hasLiveRun()).toBe(false);
  });

  it("detaches only the removed repository's selections in open and retired Workbenches", async () => {
    const directory = tmp("workbench-removal-");
    mkdirSync(join(directory, "state"));
    const env = { PATH: process.env.PATH ?? "" };
    const uiDbPath = join(directory, "state", "keiko-ui.db");
    const removed = join(directory, "removed");
    const retained = join(directory, "retained");
    const initial = compose({ ...env, [PARALLEL_SESSION_LIMIT_ENV]: "5" }, false, uiDbPath);
    try {
      const workspaceId = await seedManagedRemovalSelection(initial, removed);
      const unrelatedId = seedUnrelatedRemovalSelection(initial, retained);
      expect(workbenchLifecycle(initial, 4).activeWorkspaceId()).toBe(workspaceId);
      await initial.dispose?.();

      const active = compose({ ...env, [PARALLEL_SESSION_LIMIT_ENV]: "3" }, false, uiDbPath);
      expect(active.workbenchSelection?.(4)).toBeUndefined();
      const secondary = workbenchLifecycle(active, 1);
      expect(secondary.getActive()?.instance.workspaceId).toBe(workspaceId);
      const result = await removeFixtureProject(active, removed);
      expect(result.status).toBe(204);
      expect(secondary.activeWorkspaceId()).toBeUndefined();
      expect(workbenchLifecycle(active, 2).activeWorkspaceId()).toBe(unrelatedId);
      expect(active.workspaceProvisioning?.getInstance(workspaceId)).toBeDefined();
      await active.dispose?.();

      const reopened = compose({ ...env, [PARALLEL_SESSION_LIMIT_ENV]: "5" }, false, uiDbPath);
      expect(workbenchLifecycle(reopened, 4).activeWorkspaceId()).toBeUndefined();
      await reopened.dispose?.();
    } finally {
      await disposeComposedWorkbenches();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("holds the repository of a retired legacy recovery with Coding History", async () => {
    const sink = createBufferedServerLogSink();
    await withRetiredLocalRun(
      false,
      async ({ root, unrelated, remove, acknowledge, historyPresent }) => {
        expect(historyPresent()).toBe(true);
        const refused = await remove(root);
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ error: { code: "ACTIVE_RUN_CONFLICT" } });
        const correlationId = refused.headers.get("x-keiko-correlation-id");
        const runRefusal = sink.events.find(
          (line) =>
            line.correlationId === correlationId &&
            line.op === "coding-runtime.workspace-selection.refused",
        );
        if (runRefusal === undefined) throw new Error("Missing the retired run's removal refusal");
        expect(
          expectActivityLogProof(
            "coding-runtime.workspace-selection.refused.emitted-line",
            formatActivityLogProofLine(runRefusal),
          ),
        ).toMatchObject({ blockedBy: "recovery-unacknowledged", runId: RETIRED_LOCAL_RUN });
        expect(historyPresent()).toBe(true);
        expect((await remove(unrelated)).status).toBe(204);
        expect((await acknowledge()).status).toBe(200);
        expect((await remove(root)).status).toBe(204);
        expect(historyPresent()).toBe(false);
      },
      true,
      sink,
    );
  });

  it("removes a repository while an unrelated Workbench waits to launch", async () => {
    const heldRoot = tmp("removal-held-repository-");
    const removableRoot = tmp("removal-unrelated-repository-");
    const freeRoot = tmp("removal-free-workbench-repository-");
    const entered = deferred<undefined>();
    const launch = deferred<undefined>();
    const queued = deferred<undefined>();
    const restoreRuntime = installRepositoryRuntime(
      heldRoot,
      () => {
        entered.resolve(undefined);
      },
      launch.promise,
    );
    const restoreWorkbenchLane = observeQueuedWorkbench(() => {
      queued.resolve(undefined);
    });
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    for (const root of [heldRoot, removableRoot, freeRoot]) deps.store.createProject(root);
    const held = startRemovalFixtureRun(deps, 1, heldRoot);
    try {
      await Promise.race([
        entered.promise,
        held.then(() => {
          throw new Error("The first Workbench never reached launch preparation");
        }),
      ]);
      const remove = (root: string): Promise<RouteResult | string> =>
        Promise.race([
          removeFixtureProject(deps, root),
          queued.promise.then((): string => "queued behind unrelated Workbench"),
        ]);
      expect(await remove(removableRoot)).toMatchObject({ status: 204 });
      expect(await remove(heldRoot)).toMatchObject({
        status: 409,
        body: { error: { code: "ACTIVE_RUN_CONFLICT" } },
      });
      expect(await startRemovalFixtureRun(deps, 2, freeRoot)).toMatchObject({
        ok: true,
        snapshot: { state: "running" },
      });
      launch.resolve(undefined);
      expect(await held).toMatchObject({ ok: true, snapshot: { state: "running" } });
    } finally {
      launch.resolve(undefined);
      await held;
      restoreWorkbenchLane();
      restoreRuntime();
    }
  });

  it("refuses to publish a managed selection after a concurrent repository removal", async () => {
    const directory = tmp("workbench-removal-activation-");
    mkdirSync(join(directory, "state"));
    const deps = compose(
      { PATH: process.env.PATH ?? "", [PARALLEL_SESSION_LIMIT_ENV]: "5" },
      false,
      join(directory, "state", "keiko-ui.db"),
    );
    const activated = deferred<undefined>();
    const finish = deferred<undefined>();
    try {
      const root = join(directory, "removed");
      const id = await seedManagedRemovalSelection(deps, root);
      const secondary = deps.workbenchSelection?.(1);
      const provisioning = deps.workspaceProvisioning;
      if (secondary === undefined || provisioning === undefined) throw new Error("Missing fixture");
      const activate = provisioning.activate;
      const gate = vi.spyOn(provisioning, "activate").mockImplementation(async (request) => {
        const result = await activate(request);
        activated.resolve(undefined);
        await finish.promise;
        return result;
      });
      const selection = manageWorkspaceActivation(secondary, id);
      try {
        await Promise.race([
          activated.promise,
          selection.then(() => {
            throw new Error("Expected pending native activation");
          }),
        ]);
        const removed = await removeFixtureProject(deps, root);
        expect(removed.status).toBe(204);
      } finally {
        finish.resolve(undefined);
        gate.mockRestore();
      }
      expect(await selection).toMatchObject({
        status: 400,
        body: { error: { code: "MISSING_REPOSITORY" } },
      });
      expect(secondary.workspaceLifecycle?.activeWorkspaceId()).toBeUndefined();
    } finally {
      await disposeComposedWorkbenches();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("holds only the one Workbench at a limit of 1 or with an injected store", () => {
    expect(compose({ [PARALLEL_SESSION_LIMIT_ENV]: "1" }).workbenchSelection).toBeUndefined();
    expect(compose({}, true).workbenchSelection).toBeUndefined();
  });

  it("defaults to five Workbenches", () => {
    const deps = compose({});
    expect(deps.workbenchSelection?.(4)).toBeDefined();
    expect(deps.workbenchSelection?.(5)).toBeUndefined();
  });

  it("serves each request with the Workbench it names and refuses one that is not open", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const named = (slot: string): ReturnType<typeof selectWorkbenchRequest> =>
      selectWorkbenchRequest(deps, request({ [WORKBENCH_SLOT_HEADER]: slot }));
    expect(named("2")).toEqual({ kind: "selected", deps: deps.workbenchSelection?.(2), slot: 2 });
    expect(named("0")).toEqual({ kind: "selected", deps, slot: 0 });
    expect(named("3")).toEqual({ kind: "unavailable", reason: "not-open" });
    expect(named("two")).toEqual({ kind: "unavailable", reason: "malformed" });
    expect(selectWorkbenchRequest(deps, request({}))).toEqual({ kind: "selected", deps, slot: 0 });
  });

  it("does not treat an unrelated bearer as Workbench selection authority", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const selection = selectWorkbenchRequest(
      deps,
      request({ authorization: "Bearer not-a-capability", [WORKBENCH_SLOT_HEADER]: "2" }),
    );
    expect(selection).toEqual({ kind: "selected", deps: deps.workbenchSelection?.(2), slot: 2 });
  });

  it("answers a request for a Workbench that is not open with a closed refusal", async () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "2" });
    const { port, server } = await startUiTestServer({
      staticRoot: tmp("static-workbench-slots-"),
      csp: buildCspHeader([]),
      handlerDeps: deps,
    });
    try {
      const health = (slot: string): Promise<Response> =>
        fetch(`http://${UI_HOST}:${String(port)}/api/health`, {
          headers: { [WORKBENCH_SLOT_HEADER]: slot },
        });
      expect((await health("1")).status).toBe(200);
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "debug" }));
      const refused = await health("2");
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "WORKBENCH_SLOT_UNAVAILABLE" } });
      const lines = sink.events
        .filter((event) => event.op === "coding-runtime.workbench-slot.refused")
        .map(formatActivityLogProofLine);
      expect(
        lines.map((line) =>
          expectActivityLogProof("coding-runtime.workbench-slot.refused.line", line),
        ),
      ).toMatchObject([{ reason: "not-open" }]);
    } finally {
      resetServerLogger();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it.each([1, 5])(
    "holds a recovering workspace until acknowledgement with limit %i",
    async (limit) => {
      const uiDbPath = join(tmp("ui-workbench-lowered-"), "keiko-ui.db");
      const workspaceId = await seedInterruptedWorkbench(uiDbPath, "run-recovering");
      const after = compose({ [PARALLEL_SESSION_LIMIT_ENV]: String(limit) }, false, uiDbPath);
      const browser = createPairedBrowserFixture();
      const { server, port } = await startUiTestServer({
        staticRoot: tmp("static-recovery-workbench-"),
        csp: buildCspHeader([]),
        handlerDeps: { ...after, codingAppSessionChannel: browser.channel },
      });
      const url = `http://${UI_HOST}:${String(port)}/api/coding-workbench/runtime/runs/run-recovering`;
      const headers = { [WORKBENCH_SLOT_HEADER]: "invalid" };
      const boundWorkspaceInUse = (): boolean | undefined =>
        after.workbenchWorkspaceInUse?.((instance) => instance.workspaceId === workspaceId);
      try {
        const recovered = await browser.fetch(url, { headers });
        expect(recovered.status).toBe(200);
        expect(await recovered.json()).toMatchObject({
          runId: "run-recovering",
          state: "recovery-required",
        });
        expect(boundWorkspaceInUse()).toBe(true);
        const acknowledged = await browser.fetch(`${url}/recovery-ack`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
          body: JSON.stringify({ requestId: "run-recovering", acknowledged: true }),
        });
        expect(acknowledged.status).toBe(200);
        expect(await acknowledged.json()).toMatchObject({
          runId: "run-recovering",
          state: "recovery-required",
        });
        expect(boundWorkspaceInUse()).toBe(false);
      } finally {
        await closeUiTestServer(server);
      }
    },
  );

  it.each([
    ["digest only", false],
    ["workspace ID and digest", true],
  ] as const)(
    "protects a retired run's Local checkout during recovery with %s",
    async (_label, retainWorkspaceId) => {
      await withRetiredLocalRun(
        retainWorkspaceId,
        async ({ root, unrelated, select, acknowledge }) => {
          expect((await select(root, "main")).status).toBe(200);
          expect(localBranch(root)).toBe("main");
          expect((await select(unrelated, "topic")).status).toBe(200);
          expect(localBranch(unrelated)).toBe("topic");

          const refused = await select(root, "topic");
          expect({ status: refused.status, branch: localBranch(root) }).toEqual({
            status: 409,
            branch: "main",
          });
          expect(await refused.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });

          expect((await acknowledge()).status).toBe(200);
          expect((await select(root, "topic")).status).toBe(200);
          expect(localBranch(root)).toBe("topic");
        },
      );
    },
  );

  it("keeps one live run per Workbench and never shows a run to another Workbench", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const storeOf = (view: UiHandlerDeps | undefined): CodingRuntimeSnapshotStore => {
      const store = view?.codingRuntimeSnapshotStore;
      if (store === undefined) throw new Error("Workbench without a live-run store");
      return store;
    };
    const first = storeOf(deps.workbenchSelection?.(1));
    const second = storeOf(deps.workbenchSelection?.(2));
    const primary = storeOf(deps);
    first.create(liveRun("run-a"));
    // Another Workbench may run at the same time, on its own slot.
    second.create(liveRun("run-b"));
    primary.create(liveRun("run-c"));
    const live = (store: CodingRuntimeSnapshotStore): readonly string[] =>
      store.listRecentActive().map((run) => run.runId);
    expect(live(first)).toEqual(["run-a"]);
    expect(live(second)).toEqual(["run-b"]);
    expect(live(primary)).toEqual(["run-c"]);
    // A second live run in the same Workbench is still refused, as before.
    expect(() => first.create(liveRun("run-a2"))).toThrow();
  });

  it("routes explicit run and content templates independently of Workbench selection", () => {
    const runtime = "/api/coding-workbench/runtime";
    const channel = "/api/coding-workbench/app-session/channel";
    expect(usesRunOrTaskScope(`${runtime}/runs/:runId`)).toBe(true);
    expect(usesRunOrTaskScope(`${runtime}/runs/:runId/stop`)).toBe(true);
    expect(usesRunOrTaskScope(`${channel}/answer`)).toBe(true);
    expect(usesRunOrTaskScope(`${channel}/tool-detail`)).toBe(true);
    expect(usesRunOrTaskScope(`${runtime}/runs`)).toBe(false);
    expect(usesRunOrTaskScope(`${runtime}/status`)).toBe(false);
    expect(usesRunOrTaskScope(channel)).toBe(false);
    expect(usesRunOrTaskScope(`${channel}/stream`)).toBe(false);
    expect(usesRunOrTaskScope("/api/runs/:runId")).toBe(false);
  });
});
