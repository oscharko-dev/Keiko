import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as runtimeControl from "./coding-runtime/codingRuntimeControlPlane.js";
import { CodingRunAdmissionWindow } from "./coding-runtime/codingRunAdmissionWindow.js";
import { createOpenRevertRecords } from "./coding-runtime/interruptedRevert.js";
import { CodingRuntimeOrchestrator } from "./coding-runtime/codingRuntimeOrchestrator.js";
import type { CodingRuntimeManager } from "./coding-runtime/codingRuntimeManager.js";
import type { CodingRuntimeTaskOutcome } from "./coding-runtime/productionCodingRuntimeHost.js";
import { codingWorkbenchRunStartSelection } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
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
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import { CODING_APP_SESSION_MAX_LIVE_STREAMS } from "./coding-app-session/sessionChannel.js";
import { buildCspHeader } from "./csp.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import * as workspaceProvisioningFactory from "./task-workspace/provisioning.js";
import type { CodingRunOperations, ResolvedCodingRun } from "./coding-runtime/codingRunHost.js";
import { depsRoot } from "./request-deps-root.js";
import { UI_HOST } from "./server.js";
import { closeUiTestServer, startUiTestServer } from "./ui-test-server/_support.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { createInMemoryUiStore } from "./store/db.js";
import { handleDeleteProject } from "./store-handlers.js";
import { usesRunOrTaskScope, selectWorkbenchRequest } from "./workbench-selection.js";
import { isWorkspaceWriteGuarded } from "./workspace-write-guard.js";
import type {
  CodingRuntimeSnapshot,
  CodingRuntimeSnapshotStore,
} from "./coding-runtime/codingRuntimeSnapshotStore.js";
import type { CodingRuntimeProjectMemoryPort } from "./coding-runtime/codingRuntimeOrchestratorTypes.js";
import { runtimeWorkspaceBindingFacts } from "./coding-runtime/codingRuntimeWorkspaceBinding.js";
import { updateCodingHistory } from "./coding-runtime/codingHistoryRoutes.js";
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

function boundWorkbench(
  deps: UiHandlerDeps,
  root: string,
): {
  readonly bound: ReturnType<
    NonNullable<NonNullable<UiHandlerDeps["workspaceLifecycle"]>["selectFolder"]>
  >;
  readonly snapshots: NonNullable<UiHandlerDeps["codingRuntimeSnapshotStore"]>;
} {
  const view = deps.workbenchSelection?.(4);
  const bound = view?.workspaceLifecycle?.selectFolder?.({ root, requestedBy: "test-operator" });
  const snapshots = view?.codingRuntimeSnapshotStore;
  if (bound === undefined || snapshots === undefined) throw new Error("Expected a bound workspace");
  return { bound, snapshots };
}

async function seedInterruptedWorkbench(
  uiDbPath: string,
  runId: string,
  root = tmp("recovery-workspace-"),
): Promise<string> {
  const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "5" }, false, uiDbPath);
  deps.store.createProject(root);
  const { bound, snapshots } = boundWorkbench(deps, root);
  snapshots.create({ ...liveRun(runId), ...runtimeWorkspaceBindingFacts(bound) });
  deps.store.codingHistory?.begin({
    projectPath: root,
    title: "Interrupted task",
    modelId: "coding",
    workspaceId: bound.instance.workspaceId,
    taskId: `task-${runId}`,
    branch: "main",
    operatorDigest: createHash("sha256").update("test-operator").digest("hex"),
    runId,
    intent: "Change the files",
  });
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

interface RetiredLocalRunOptions {
  readonly retainHistory?: boolean;
  readonly retryAdmission?: boolean;
  readonly missingWindowsIdentity?: boolean;
}

function retainedRetryAdmission(
  root: string,
): Pick<
  CodingRuntimeSnapshot,
  "requestedMode" | "allowedMode" | "startSelection" | "admittedIdentities"
> {
  const request = {
    requestId: RETIRED_LOCAL_RUN,
    taskIntent: "Continue the interrupted Local task",
    requestedMode: "supervised-coding",
    expectedWorkspace: { root },
    mcpServers: [],
  } as const;
  return {
    requestedMode: request.requestedMode,
    allowedMode: request.requestedMode,
    startSelection: codingWorkbenchRunStartSelection(request),
    admittedIdentities: { mcpServers: {} },
  };
}

async function seedRetiredLocalRun(
  uiDbPath: string,
  roots: readonly [protectedCheckout: string, unrelatedCheckout: string],
  retainWorkspaceId: boolean,
  options: RetiredLocalRunOptions = {},
): Promise<string | undefined> {
  const env = { PATH: process.env.PATH ?? "", [PARALLEL_SESSION_LIMIT_ENV]: "5" };
  const initial = compose(env, false, uiDbPath);
  for (const root of roots) {
    initializeRepository(root);
    execFileSync("git", ["branch", "topic"], { cwd: root });
    initial.store.createProject(root);
  }
  const admission = options.retryAdmission === true ? retainedRetryAdmission(roots[0]) : {};
  const workspaceId = seedRetiredLocalSnapshot(initial, roots[0], retainWorkspaceId, admission);
  if (options.missingWindowsIdentity) {
    requireWorkbenchDeps(initial, 4).codingRuntimeSnapshotStore?.recordProcessGuardUnavailable?.(
      RETIRED_LOCAL_RUN,
      true,
    );
  }
  if (options.retainHistory === true) seedLegacyRemovalHistory(initial, roots[0]);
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
  admission: Partial<ReturnType<typeof retainedRetryAdmission>>,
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
    taskDigest: createHash("sha256").update(bound.instance.taskId).digest("hex"),
    ...(retainWorkspaceId ? { workspaceId } : {}),
    ...admission,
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
  readonly remove: (checkout: string) => Promise<Response>;
  readonly historyPresent: () => boolean;
}

async function restartRetiredLocalRun(
  state: string,
  retainWorkspaceId: boolean,
  options: RetiredLocalRunOptions,
  activityLog: UiHandlerDeps["activityLog"],
): Promise<{ root: string; unrelated: string; restarted: UiHandlerDeps }> {
  // Keiko's data folder sits beside the repositories, never around them (#4847).
  const uiDbPath = join(state, "data", "keiko-ui.db");
  const root = join(state, "protected");
  const unrelated = join(state, "unrelated");
  const workspaceId = await seedRetiredLocalRun(
    uiDbPath,
    [root, unrelated],
    retainWorkspaceId,
    options,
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
    { retainHistory },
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
    await probe(retiredLocalActions(fixture, base, browser));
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
    releaseApprovalReview: () => undefined,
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

function pauseFirstRetainedRetry(
  root: string,
  entered: () => void,
  release: Promise<void>,
): () => void {
  const create = runtimeControl.createCodingRuntimeControlPlane;
  let first = true;
  const spy = vi
    .spyOn(runtimeControl, "createCodingRuntimeControlPlane")
    .mockImplementation((input) => {
      const runtimeHost = repositoryRuntimeHost(
        input,
        "none",
        () => undefined,
        Promise.resolve(undefined),
      );
      return create({
        ...input,
        runtimeHost: {
          ...runtimeHost,
          launchResolver: {
            ...runtimeHost.launchResolver,
            prepare: ({ workspaceRoot }): Promise<void> => {
              if (workspaceRoot !== root || !first) return Promise.resolve();
              first = false;
              entered();
              return release;
            },
          },
        },
      });
    });
  return (): void => {
    spy.mockRestore();
  };
}

function startUnrelatedLocalRun(
  deps: UiHandlerDeps,
  root: string,
): ReturnType<NonNullable<UiHandlerDeps["codingRuntimeOrchestrator"]>["start"]> {
  const peer = deps.workbenchSelection?.(2);
  const selected = peer?.workspaceLifecycle?.selectLocal?.({
    root,
    branch: "main",
    requestedBy: TEST_OPERATOR,
  });
  if (selected === undefined || peer?.codingRuntimeOrchestrator === undefined)
    throw new Error("Missing the unrelated Workbench");
  return peer.codingRuntimeOrchestrator.start({
    requestId: "start-unrelated-during-retry",
    taskIntent: "Start the unrelated task",
    requestedMode: "supervised-coding",
    expectedWorkspace: { root },
  });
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

async function disposeComposedWorkbench(deps: UiHandlerDeps): Promise<void> {
  const index = open.indexOf(deps);
  if (index >= 0) open.splice(index, 1);
  await deps.dispose?.();
}

function requireWorkbenchDeps(deps: UiHandlerDeps, slot: number): UiHandlerDeps {
  const selected = deps.workbenchSelection?.(slot);
  if (selected === undefined) throw new Error(`Missing Workbench slot ${String(slot)}`);
  return selected;
}

function requireResolvedRun(deps: UiHandlerDeps, runId: string): ResolvedCodingRun {
  const resolved = deps.resolveCodingRun?.(runId);
  if (resolved === undefined) throw new Error(`Missing Coding run ${runId}`);
  return resolved;
}

function requireRunOperations(deps: UiHandlerDeps, runId: string): CodingRunOperations {
  return requireResolvedRun(deps, runId).host.operations;
}

type CodingTaskCompletion = ReturnType<typeof deferred<CodingRuntimeTaskOutcome>>;
type TestRuntimeStop = () => Promise<{ readonly ok: true; readonly status: "stopped" }>;
type TestRuntimeHold = () => Promise<{ readonly ok: true; readonly status: "held" }>;

interface UndoRetryRuntimeFixture {
  readonly stop: ReturnType<typeof vi.fn<TestRuntimeStop>>;
  readonly hold: ReturnType<typeof vi.fn<TestRuntimeHold>>;
  readonly restore: () => void;
}

function installUndoRetryRuntime(completion: CodingTaskCompletion): UndoRetryRuntimeFixture {
  const stop = vi.fn<TestRuntimeStop>(() => Promise.resolve({ ok: true, status: "stopped" }));
  const hold = vi.fn<TestRuntimeHold>(() => Promise.resolve({ ok: true, status: "held" }));
  const create = runtimeControl.createCodingRuntimeControlPlane;
  const runtime = vi
    .spyOn(runtimeControl, "createCodingRuntimeControlPlane")
    .mockImplementation((input) => {
      const base = repositoryRuntimeHost(
        input,
        "none",
        (): void => undefined,
        Promise.resolve(undefined),
      );
      return create({
        ...input,
        runtimeHost: {
          ...base,
          createManager: () => ({
            ...fixtureRepositoryManager(),
            stop,
            hold,
            result: (): ReturnType<ReturnType<typeof fixtureRepositoryManager>["result"]> =>
              hold.mock.calls.length > 0
                ? {
                    status: "succeeded",
                    exitCode: null,
                    output: { byteCount: 0, lineCount: 0, sha256: digest, truncated: false },
                    error: { byteCount: 0, lineCount: 0, sha256: digest, truncated: false },
                  }
                : undefined,
          }),
          taskDispatcher: {
            dispatch: () => Promise.resolve({ ok: true, completion: completion.promise }),
            abort: () => {
              completion.resolve("cancelled");
              return Promise.resolve(true);
            },
            commitRevert: () => Promise.resolve("none"),
            revertState: () =>
              Promise.resolve({ staged: false, fileCount: 1, additions: 1, deletions: 0 }),
          },
        },
      });
    });
  return {
    stop,
    hold,
    restore: (): void => {
      runtime.mockRestore();
    },
  };
}

interface RetainedRetryUndoState {
  readonly root: string;
  readonly restarted: UiHandlerDeps;
  readonly prior: CodingRunOperations;
  readonly unrelated: string;
  readonly unrelatedRunId: string;
}

async function prepareRetainedRetryUndoState(
  state: string,
  completion: CodingTaskCompletion,
  stop: UndoRetryRuntimeFixture["stop"],
): Promise<RetainedRetryUndoState> {
  const { root, unrelated, restarted } = await restartRetiredLocalRun(
    state,
    true,
    { retryAdmission: true },
    undefined,
  );
  const control = restarted.codingRuntimeOrchestrator;
  if (control === undefined) throw new Error("Missing retained recovery controller");
  const prior = requireRunOperations(restarted, RETIRED_LOCAL_RUN);
  expect(
    restarted.workspaceLifecycle?.selectLocal?.({
      root: unrelated,
      branch: "main",
      requestedBy: TEST_OPERATOR,
    }),
  ).toBeDefined();
  const started = await control.start({
    requestId: "start-before-retained-retry",
    taskIntent: "Finish the unrelated task",
    requestedMode: "supervised-coding",
    expectedWorkspace: { root: unrelated },
  });
  if (!started.ok || started.snapshot.runId === undefined) throw new Error(JSON.stringify(started));
  completion.resolve("succeeded");
  await vi.waitFor(() => {
    expect(control.scheduledWakeHost().blocked()).toBe("undo-window");
  });
  expect(stop).not.toHaveBeenCalled();
  return { root, restarted, prior, unrelated, unrelatedRunId: started.snapshot.runId };
}

function expectOnlyCommitsBesideUndo(state: RetainedRetryUndoState): void {
  const reserve = state.restarted.reserveCodingCheckoutMutation;
  expect(reserve?.(state.unrelated)).toBeUndefined();
  const release = reserve?.(state.unrelated, { leavesFiles: true });
  expect(release).toBeTypeOf("function");
  release?.();
}

async function assertRetainedRetrySuccessor(
  state: RetainedRetryUndoState,
  stop: UndoRetryRuntimeFixture["stop"],
): Promise<void> {
  const heldWorkspace = requireResolvedRun(state.restarted, state.unrelatedRunId).record
    ?.workspaceId;
  if (heldWorkspace === undefined) throw new Error("Missing Undo workspace");
  expect(state.restarted.workbenchWorkspaceHold?.(heldWorkspace)).toMatchObject({
    runId: state.unrelatedRunId,
    cause: "runtime-slot-held",
    undoWindowOpen: true,
  });
  // The offered Undo writes nothing, so it does not keep anyone from opening that workspace.
  expect(
    state.restarted.workbenchWorkspaceHold?.(heldWorkspace, undefined, { ignoreUndoWindow: true }),
  ).toBeUndefined();
  // A person commits and pushes a finished run's work now; what changes files waits for the Undo.
  expectOnlyCommitsBesideUndo(state);
  // While the window closes, its last write may still come: a commit waits as well.
  const closing = vi.fn();
  stop.mockImplementationOnce(() => {
    closing(
      state.restarted.reserveCodingCheckoutMutation?.(state.unrelated, { leavesFiles: true }),
    );
    return Promise.resolve({ ok: true, status: "stopped" });
  });
  const result = await state.prior.retry(RETIRED_LOCAL_RUN, {
    requestId: "retry-retained-from-undo",
    taskIntent: "Continue interrupted task",
    requestedMode: "supervised-coding",
    expectedWorkspace: { root: state.root },
  });
  if (!result.ok || result.snapshot.runId === undefined) throw new Error(JSON.stringify(result));
  expect(requireResolvedRun(state.restarted, result.snapshot.runId).record?.predecessorRunId).toBe(
    RETIRED_LOCAL_RUN,
  );
  expect(result.snapshot.startSelection).toEqual(retainedRetryAdmission(state.root).startSelection);
  expect(stop).toHaveBeenCalledWith(state.unrelatedRunId, "succeeded");
  expect(closing).toHaveBeenCalledExactlyOnceWith(undefined);
}

async function verifyClosedActivitySlotKeepsRunOwnership(uiDbPath: string): Promise<void> {
  const wide = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" }, false, uiDbPath);
  const slotTwo = requireWorkbenchDeps(wide, 2).codingRuntimeSnapshotStore;
  if (slotTwo === undefined) throw new Error("Missing slot-2 snapshot store");
  slotTwo.create(liveRun("run-in-slot-2"));
  wide.codingRuntimeSnapshotStore?.create(liveRun("run-in-slot-0"));
  await disposeComposedWorkbench(wide);

  for (const limit of ["2", "1"]) {
    const narrowed = compose({ [PARALLEL_SESSION_LIMIT_ENV]: limit }, false, uiDbPath);
    expect(selectWorkbenchRequest(narrowed, request({ [WORKBENCH_SLOT_HEADER]: "2" }))).toEqual({
      kind: "unavailable",
      reason: "not-open",
    });
    expect(requireResolvedRun(narrowed, "run-in-slot-2").record?.runId).toBe("run-in-slot-2");
    expect(requireResolvedRun(narrowed, "run-in-slot-0").record?.runId).toBe("run-in-slot-0");
    await disposeComposedWorkbench(narrowed);
  }
}

interface ExclusiveRetryFixture {
  readonly restarted: UiHandlerDeps;
  readonly prior: CodingRunOperations;
  readonly first: ReturnType<CodingRunOperations["retry"]>;
  readonly entered: ReturnType<typeof deferred<undefined>>;
  readonly release: ReturnType<typeof deferred<undefined>>;
  readonly restore: () => void;
  readonly root: string;
  readonly unrelated: string;
}

async function prepareExclusiveRetryFixture(uiDbPath: string): Promise<ExclusiveRetryFixture> {
  const root = join(uiDbPath, "protected");
  const unrelated = join(uiDbPath, "unrelated");
  await seedRetiredLocalRun(join(uiDbPath, "data", "keiko-ui.db"), [root, unrelated], true, {
    retryAdmission: true,
  });
  const entered = deferred<undefined>();
  const release = deferred<undefined>();
  const restore = pauseFirstRetainedRetry(
    root,
    () => {
      entered.resolve(undefined);
    },
    release.promise,
  );
  const restarted = compose(
    { PATH: process.env.PATH ?? "", [PARALLEL_SESSION_LIMIT_ENV]: "3" },
    false,
    join(uiDbPath, "data", "keiko-ui.db"),
  );
  const prior = requireRunOperations(restarted, RETIRED_LOCAL_RUN);
  const first = prior.retry(RETIRED_LOCAL_RUN, {
    taskIntent: "Continue interrupted task",
    requestedMode: "supervised-coding",
    expectedWorkspace: { root },
    requestId: "retry-first",
  });
  return { restarted, prior, first, entered, release, restore, root, unrelated };
}

async function assertRetryAdmissionIsExclusive(fixture: ExclusiveRetryFixture): Promise<void> {
  await expect(Promise.race([fixture.entered.promise, fixture.first])).resolves.toBeUndefined();
  expect(fixture.restarted.hasLiveCodingRun?.()).toBe(true);
  await expect(startUnrelatedLocalRun(fixture.restarted, fixture.unrelated)).resolves.toMatchObject(
    {
      ok: true,
    },
  );
  const duplicate = await fixture.prior.retry(RETIRED_LOCAL_RUN, {
    taskIntent: "Continue interrupted task",
    requestedMode: "supervised-coding",
    expectedWorkspace: { root: fixture.root },
    requestId: "retry-duplicate",
  });
  expect(duplicate).toMatchObject({ ok: false, failureCode: "active-run-conflict" });
}

async function finishExclusiveRetry(fixture: ExclusiveRetryFixture): Promise<void> {
  const successor = await fixture.first;
  if (!successor.ok || successor.snapshot.runId === undefined)
    throw new Error(JSON.stringify(successor));
  expect(
    requireResolvedRun(fixture.restarted, successor.snapshot.runId).record?.predecessorRunId,
  ).toBe(RETIRED_LOCAL_RUN);
  expect(successor.snapshot.state).toBe("running");
  await expect(
    fixture.prior.retry(RETIRED_LOCAL_RUN, {
      taskIntent: "Continue interrupted task",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: fixture.root },
      requestId: "retry-during-successor",
    }),
  ).resolves.toMatchObject({
    ok: false,
    failureCode: "active-run-conflict",
    slotHold: "task-held-elsewhere",
  });
}

async function verifyExclusiveRetainedRetryAdmission(state: string): Promise<void> {
  const fixture = await prepareExclusiveRetryFixture(state);
  try {
    await assertRetryAdmissionIsExclusive(fixture);
    fixture.release.resolve(undefined);
    await finishExclusiveRetry(fixture);
  } finally {
    fixture.release.resolve(undefined);
    try {
      await fixture.first;
    } finally {
      fixture.restore();
      await disposeComposedWorkbenches();
    }
  }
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

  it("hands every Workbench a lifecycle, repair and reconciliation service behind the one write guard", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    for (const graph of [deps, deps.workbenchSelection?.(1), deps.workbenchSelection?.(2)]) {
      if (graph === undefined) throw new Error("Missing configured Workbench");
      expect(isWorkspaceWriteGuarded(graph.workspaceLifecycle)).toBe(true);
      expect(isWorkspaceWriteGuarded(graph.workspaceRepair)).toBe(true);
      expect(isWorkspaceWriteGuarded(graph.workspaceReconciliation)).toBe(true);
    }
  });

  it("shares the process-wide services instead of copying them", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "2" });
    const slot = deps.workbenchSelection?.(1);
    expect(slot).toBeDefined();
    expect(slot?.runtimeMutationLease).toBe(deps.runtimeMutationLease);
    expect(slot?.gatewayConfig).toBe(deps.gatewayConfig);
    expect(slot?.codingWorkbenchEvidenceStore).toBe(deps.codingWorkbenchEvidenceStore);
    expect(slot?.workspaceProvisioning).toBe(deps.workspaceProvisioning);
    expect(slot === undefined ? undefined : depsRoot(slot)).toBe(deps);
    expect(slot?.workspaceReconciliation).toBe(deps.workspaceReconciliation);
  });

  it("gives every Workbench the one project memory port that mid-run recall records into", () => {
    // A run's "Memories used" list lives in the port. Mid-run recall writes into the one port it
    // was given, so a port per Workbench lost the recalls of every run outside the last one built.
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const graphs = [deps, deps.workbenchSelection?.(1), deps.workbenchSelection?.(2)].flatMap(
      (graph) => (graph === undefined ? [] : [graph]),
    );
    const ports = graphs.map(
      (graph) =>
        (graph.codingRuntimeOrchestrator as unknown as { deps: { projectMemory?: object } }).deps
          .projectMemory,
    );
    expect(graphs).toHaveLength(3);
    expect(ports[0]).toBeDefined();
    expect(new Set(ports).size).toBe(1);
  });

  it("retires the shared window sampler before closing the runtime database", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-quiet-window-"),
      env: { [PARALLEL_SESSION_LIMIT_ENV]: "2" },
      uiDbPath: join(tmp("ui-quiet-window-"), "keiko-ui.db"),
      sessionPairingPort: createFakeSessionPairingPort(),
    });
    open.push(deps);
    const primary = deps.codingAppSessionChannel;
    const peer = requireWorkbenchDeps(deps, 1).codingAppSessionChannel;
    const { x, y } = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({
      format: "jwk",
    });
    if (peer === undefined || x === undefined || y === undefined)
      throw new Error("Missing pairing fixture");
    expect(peer.browserApproval).toBe(primary?.browserApproval);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const session = peer.pair(fakePairingRequestBody(), undefined, {
        key: { x, y },
        origin: "http://127.0.0.1:1983",
      });
      expect(session.paired && session.windowRenewal !== undefined).toBe(true);
      await disposeComposedWorkbench(deps);
      expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the live activity streams of all Workbenches together, not per Workbench", () => {
    const content = { kind: "probe", body: "bounded-canary-payload" } as const;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-workbench-slots-"),
      env: { [PARALLEL_SESSION_LIMIT_ENV]: "2" },
      uiDbPath: join(tmp("ui-workbench-slots-"), "keiko-ui.db"),
      sessionPairingPort: createFakeSessionPairingPort(),
      codingAppSessionContentSource: {
        contentFor: () => content,
        subscribeContent: () => ({ admitted: true, detach: (): void => undefined }),
      },
    });
    open.push(deps);
    const first = deps.codingAppSessionChannel;
    const second = deps.workbenchSelection?.(1)?.codingAppSessionChannel;
    if (first === undefined || second === undefined) throw new Error("expected two channels");
    const paired = first.pair(fakePairingRequestBody());
    if (!paired.paired) throw new Error("expected pairing");
    const admitted = Array.from({ length: CODING_APP_SESSION_MAX_LIVE_STREAMS }, () =>
      first.subscribe(paired.cookieToken, () => true),
    );
    expect(admitted.every((subscription) => subscription.live)).toBe(true);

    expect(second.subscribe(paired.cookieToken, () => true).live).toBe(false);
    admitted[0]?.detach();
    expect(second.subscribe(paired.cookieToken, () => true).live).toBe(true);
    for (const subscription of admitted) subscription.detach();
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

  it("removes the repository of an interrupted run with its Coding History at once", async () => {
    await withRetiredLocalRun(
      false,
      async ({ root, unrelated, remove, historyPresent }) => {
        expect(historyPresent()).toBe(true);
        expect((await remove(unrelated)).status).toBe(204);
        expect(historyPresent()).toBe(true);
        expect((await remove(root)).status).toBe(204);
        expect(historyPresent()).toBe(false);
      },
      true,
    );
  });

  it("states what Git holds after a run of any Workbench", async () => {
    const root = join(tmp("turn-git-repository-"), "repository");
    initializeRepository(root);
    const restoreRuntime = installRepositoryRuntime(
      "none",
      () => undefined,
      Promise.resolve(undefined),
    );
    try {
      const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
      deps.store.createProject(root);
      const started = await startUnrelatedLocalRun(deps, root);
      const runId = started.ok ? started.snapshot.runId : undefined;
      if (runId === undefined) throw new Error("The run did not start");
      writeFileSync(join(root, "made-by-the-turn.txt"), "x\n");
      await expect(deps.codingTurnGit?.outcome(runId)).resolves.toEqual({
        state: "read",
        changed: true,
        uncommittedCount: 1,
        uncommittedBeforeCount: 0,
      });
    } finally {
      restoreRuntime();
    }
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
      const workspaceId = deps.workbenchSelection?.(1)?.workspaceLifecycle?.activeWorkspaceId();
      if (workspaceId === undefined) throw new Error("Missing starting workspace");
      expect(deps.workbenchWorkspaceHold?.(workspaceId)).toMatchObject({ cause: "run-starting" });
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
      expect(deps.workbenchWorkspaceHold?.(workspaceId)).toMatchObject({ cause: "run-executing" });
      // Only a settled run's Undo window lets a selection pass; a running run never does.
      expect(
        deps.workbenchWorkspaceHold?.(workspaceId, undefined, { ignoreUndoWindow: true }),
      ).toMatchObject({ cause: "run-executing" });
      expect(deps.reserveCodingCheckoutMutation?.(heldRoot, { leavesFiles: true })).toBeUndefined();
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
    const activated = deferred<undefined>();
    const finish = deferred<undefined>();
    let gatedWorkspaceId: string | undefined;
    const createProvisioning = workspaceProvisioningFactory.createWorkspaceProvisioningService;
    const factory = vi
      .spyOn(workspaceProvisioningFactory, "createWorkspaceProvisioningService")
      .mockImplementation((options) => {
        const service = createProvisioning(options);
        return {
          ...service,
          activate: async (request): Promise<Awaited<ReturnType<typeof service.activate>>> => {
            if (request.workspaceId === gatedWorkspaceId) {
              activated.resolve(undefined);
              await finish.promise;
            }
            return service.activate(request);
          },
        };
      });
    try {
      const deps = compose(
        { PATH: process.env.PATH ?? "", [PARALLEL_SESSION_LIMIT_ENV]: "5" },
        false,
        join(directory, "state", "keiko-ui.db"),
      );
      const root = join(directory, "removed");
      const id = await seedManagedRemovalSelection(deps, root);
      // A Workbench that has not selected it yet: repeating an active selection starts no activation.
      const secondary = deps.workbenchSelection?.(2);
      if (secondary === undefined) throw new Error("Missing fixture");
      const provisioning = deps.workspaceProvisioning;
      if (provisioning === undefined) throw new Error("Missing fixture");
      const priorInstance = provisioning.getInstance(id);
      gatedWorkspaceId = id;
      const selection = manageWorkspaceActivation(secondary, id);
      try {
        await Promise.race([
          activated.promise,
          selection.then((result) => {
            throw new Error(
              `Expected pending native activation, received ${JSON.stringify(result)}`,
            );
          }),
        ]);
        const removed = await removeFixtureProject(deps, root);
        expect(removed.status).toBe(204);
      } finally {
        finish.resolve(undefined);
      }
      expect(await selection).toMatchObject({
        status: 400,
        body: { error: { code: "MISSING_REPOSITORY" } },
      });
      expect(secondary.workspaceLifecycle?.activeWorkspaceId()).toBeUndefined();
      expect(provisioning.getInstance(id)).toEqual(priorInstance);
    } finally {
      finish.resolve(undefined);
      factory.mockRestore();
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
    const second = named("2");
    expect(second).toMatchObject({ kind: "selected", slot: 2 });
    if (second.kind !== "selected") throw new Error("Expected the second Workbench");
    const expectedSecond = deps.workbenchSelection?.(2);
    expect(expectedSecond).toBeDefined();
    expect(depsRoot(second.deps)).toBe(deps);
    expect(second.deps.codingRuntimeOrchestrator).toBe(expectedSecond?.codingRuntimeOrchestrator);
    const workspaceRoot = tmp("selected-workbench-slot-");
    deps.store.createProject(workspaceRoot);
    const selected = expectedSecond?.workspaceLifecycle?.selectFolder?.({
      root: workspaceRoot,
      requestedBy: "test-operator",
    });
    expect(selected).toBeDefined();
    expect(second.deps.workspaceLifecycle?.activeWorkspaceId()).toBe(
      selected?.instance.workspaceId,
    );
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
    expect(selection).toMatchObject({ kind: "selected", slot: 2 });
    if (selection.kind !== "selected") throw new Error("Expected the second Workbench");
    expect(depsRoot(selection.deps)).toBe(deps);
    expect(selection.deps.codingRuntimeOrchestrator).toBe(
      deps.workbenchSelection?.(2)?.codingRuntimeOrchestrator,
    );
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

  it.each([1, 5])("holds no workspace for an interrupted run with limit %i", async (limit) => {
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
      expect(boundWorkspaceInUse()).toBe(false);
      expect(after.workbenchWorkspaceHold?.(workspaceId)).toBeUndefined();
      expect(after.hasLiveCodingRun?.()).toBe(false);
    } finally {
      await closeUiTestServer(server);
    }
  });

  it.each([
    ["digest only", false],
    ["workspace ID and digest", true],
  ] as const)(
    "leaves the Local checkout of an interrupted run free with %s",
    async (_label, retainWorkspaceId) => {
      await withRetiredLocalRun(retainWorkspaceId, async ({ root, unrelated, select }) => {
        for (const checkout of [unrelated, root]) {
          expect((await select(checkout, "topic")).status).toBe(200);
          expect(localBranch(checkout)).toBe("topic");
        }
      });
    },
  );

  it("refuses closed activity slots while resolving durable runs by their exact run ID", async () => {
    await verifyClosedActivitySlotKeepsRunOwnership(
      join(tmp("ui-workbench-slots-lowered-"), "keiko-ui.db"),
    );
  });

  it("tells what a crash left of an undo of a detached run, and drops it when dismissed", async () => {
    const directory = tmp("keiko-interrupted-undo-");
    const uiDbPath = join(directory, "keiko-ui.db");
    const runId = "run-interrupted-undo";
    const project = tmp("keiko-interrupted-undo-project-");
    await seedInterruptedWorkbench(uiDbPath, runId, project);
    const content = "back\n";
    createOpenRevertRecords(directory, undefined, () => undefined).open({
      runId,
      workspaceRoot: project,
      action: "undo",
      files: [
        {
          path: "gone.txt",
          before: "absent",
          after: `sha256:${createHash("sha256").update(content).digest("hex")}`,
          patch: `--- /dev/null\n+++ b/gone.txt\n@@ -0,0 +1 @@\n+${content}`,
        },
        { path: "by-hand.txt", before: "absent" },
      ],
      staged: false,
    });
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "1" }, false, uiDbPath);
    try {
      const operations = requireRunOperations(deps, runId);
      await expect(operations.revertState(runId)).resolves.toMatchObject({
        interrupted: {
          action: "undo",
          outstanding: { paths: ["gone.txt"] },
          byHand: { paths: ["by-hand.txt"] },
        },
      });
      const revision = (await operations.getSnapshot(runId))?.revision ?? -1;
      await expect(
        operations.submitRevert(runId, {
          requestId: "request-dismiss",
          expectedRevision: revision,
          action: "dismiss",
        }),
      ).resolves.toMatchObject({ ok: true });
      expect((await operations.revertState(runId))?.interrupted).toBeUndefined();
    } finally {
      await disposeComposedWorkbenches();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("lets what a crash left of an undo go with its project", async () => {
    const directory = tmp("keiko-removed-undo-");
    const uiDbPath = join(directory, "keiko-ui.db");
    const runId = "run-removed-undo";
    const project = tmp("keiko-removed-undo-project-");
    await seedInterruptedWorkbench(uiDbPath, runId, project);
    createOpenRevertRecords(directory, undefined, () => undefined).open({
      runId,
      workspaceRoot: project,
      action: "undo",
      files: [{ path: "private.txt", before: "absent" }],
      staged: false,
    });
    const records = (): readonly string[] =>
      readdirSync(join(directory, "coding-runtime", "open-reverts"));
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "1" }, false, uiDbPath);
    try {
      // A folder that is away for now says nothing about its task.
      renameSync(project, `${project}-away`);
      deps.pruneOpenReverts?.();
      expect(records()).toEqual([`${runId}.json`]);
      renameSync(`${project}-away`, project);
      deps.store.deleteProject(project);
      deps.pruneOpenReverts?.();
      expect(records()).toEqual([]);
    } finally {
      await disposeComposedWorkbenches();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("answers a detached run without calling the primary controller", async () => {
    const directory = tmp("keiko-detached-run-control-");
    const uiDbPath = join(directory, "keiko-ui.db");
    const runId = "run-detached-control";
    await seedInterruptedWorkbench(uiDbPath, runId);
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "1" }, false, uiDbPath);
    const unrelated = "run-unrelated-active";
    const stop = vi.spyOn(CodingRuntimeOrchestrator.prototype, "stop");
    const listCommands = vi.spyOn(CodingRuntimeOrchestrator.prototype, "listCommands");
    try {
      deps.codingRuntimeSnapshotStore?.create(liveRun(unrelated));
      const resolved = deps.resolveCodingRun?.(runId);
      if (resolved === undefined) throw new Error("Missing detached run");
      expect(resolved.orchestrator).toBeUndefined();
      const { operations } = resolved.host;
      expect(await operations.getSnapshot(runId)).toMatchObject({
        runId,
        state: "recovery-required",
      });
      const stopped = await operations.stop(runId, { requestId: runId });
      const wrongStop = await operations.stop(runId, { requestId: unrelated });
      const commands = await operations.listCommands(runId);
      expect(stop).not.toHaveBeenCalled();
      expect(listCommands).not.toHaveBeenCalled();
      expect(stopped).toMatchObject({ ok: true, snapshot: { state: "idle" } });
      expect(wrongStop).toEqual({ ok: false, failureCode: "invalid-intent" });
      expect(commands).toBeUndefined();
      expect(await operations.getSnapshot(unrelated)).toBeUndefined();
    } finally {
      listCommands.mockRestore();
      stop.mockRestore();
      await disposeComposedWorkbenches();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // The shared run-memory ledger reaches a retained run through the run resolver, lists only that
  // run, and forgets the run once it leaves the run ledger.
  it("lists a retained run's memories from the shared ledger and forgets them with the run", async () => {
    const directory = tmp("keiko-retained-run-memories-");
    const uiDbPath = join(directory, "keiko-ui.db");
    const runId = "run-retained-memories";
    await seedInterruptedWorkbench(uiDbPath, runId);
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "2" }, false, uiDbPath);
    try {
      const orchestratorDeps = (
        deps.codingRuntimeOrchestrator as unknown as {
          deps: {
            projectMemory?: CodingRuntimeProjectMemoryPort;
            snapshots: { delete: (runId: string) => void };
          };
        }
      ).deps;
      const port = orchestratorDeps.projectMemory;
      if (port === undefined) throw new Error("Missing project memory port");
      const used = {
        memories: [{ memoryId: "memory-1", bodyExcerpt: "Use Prettier.", via: "start" as const }],
        partial: false,
        unavailable: false,
      };
      const listed = vi.spyOn(port, "memoriesUsedInRun").mockReturnValue(used);
      const forgotten = vi.spyOn(port, "runForgotten");
      const resolved = requireResolvedRun(deps, runId);
      expect(resolved.orchestrator).toBeUndefined();
      expect(await resolved.host.operations.memoriesUsed(runId)).toEqual(used);
      expect(await resolved.host.operations.memoriesUsed("run-other")).toEqual({
        memories: [],
        partial: false,
        unavailable: false,
      });
      expect(listed.mock.calls).toEqual([[runId]]);
      // The run ledger the orchestrator writes is the tracked one: leaving it forgets the run.
      orchestratorDeps.snapshots.delete(runId);
      expect(forgotten).toHaveBeenCalledWith(runId);
    } finally {
      await disposeComposedWorkbenches();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // #4966: a run left open in one window blocked every other window, a new one and a restart.
  it.each([false, true])(
    "starts in the folder of a peer's interrupted run at once, also after a restart (unproven end %s)",
    async (missingWindowsIdentity) => {
      const directory = tmp("peer-recovery-");
      const db = join(directory, "data", "keiko-ui.db");
      const root = join(directory, "interrupted");
      await seedRetiredLocalRun(db, [root, join(directory, "other")], true, {
        missingWindowsIdentity,
      });
      const env = { PATH: process.env.PATH ?? "", [PARALLEL_SESSION_LIMIT_ENV]: "3" };
      const restore = pauseFirstRetainedRetry(root, () => undefined, Promise.resolve());
      try {
        const first = compose(env, false, db);
        // ADR-0141 D2: held in the graph the server is given, before it can answer a first request.
        expect(first.codingAppSessionChannel?.pairingHeld?.()).toBe(missingWindowsIdentity);
        await vi.waitFor(() => {
          expect(first.codingAppSessionChannel?.pairingHeld?.()).toBe(false);
        });
        expect(first.hasLiveCodingRun?.()).toBe(false);
        await expect(startUnrelatedLocalRun(first, root)).resolves.toMatchObject({ ok: true });
        const interrupted = requireResolvedRun(first, RETIRED_LOCAL_RUN).record;
        expect(interrupted?.state).toBe("recovery-required");
        expect(interrupted?.terminalAt).toBeDefined();
        expect(interrupted?.processEnd).toBe(missingWindowsIdentity ? "unconfirmed" : undefined);
        await disposeComposedWorkbench(first);
        const restarted = compose(env, false, db);
        await expect(startUnrelatedLocalRun(restarted, root)).resolves.toMatchObject({ ok: true });
      } finally {
        restore();
        await disposeComposedWorkbenches();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("retries a retained run although the only window's own run was interrupted", async () => {
    const directory = tmp("retained-retry-reason-");
    const db = join(directory, "data", "keiko-ui.db");
    const root = join(directory, "protected");
    await seedRetiredLocalRun(db, [root, join(directory, "other")], true, { retryAdmission: true });
    const restore = pauseFirstRetainedRetry(root, () => undefined, Promise.resolve());
    const sink = createBufferedServerLogSink();
    const env = { PATH: process.env.PATH ?? "", [PARALLEL_SESSION_LIMIT_ENV]: "1" };
    const deps = compose(env, false, db, sink);
    deps.codingRuntimeSnapshotStore?.create(liveRun("lane-interrupted"));
    deps.codingRuntimeSnapshotStore?.closeInterruptedRuns("2026-12-12T00:01:00.000Z");
    const browser = createPairedBrowserFixture();
    const { server, port } = await startUiTestServer({
      staticRoot: tmp("retry-reason-static-"),
      csp: buildCspHeader([]),
      handlerDeps: { ...deps, codingAppSessionChannel: browser.channel },
    });
    try {
      const url = `http://${UI_HOST}:${String(port)}/api/coding-workbench/runtime/runs/${RETIRED_LOCAL_RUN}/retry`;
      const retry = (id: string): Promise<Response> =>
        browser.fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
          body: JSON.stringify({
            taskIntent: "Continue interrupted task",
            requestedMode: "supervised-coding",
            expectedWorkspace: { root },
            requestId: id,
          }),
        });
      expect((await retry("retry-admitted")).ok).toBe(true);
      expect(sink.events.some((event) => event.op === "coding-runtime.operation.refused")).toBe(
        false,
      );
    } finally {
      restore();
      await closeUiTestServer(server);
      await disposeComposedWorkbenches();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("allows explicit Retry of a retained recovery with only an Undo window occupying the sole lane", async () => {
    const state = tmp("keiko-retained-retry-undo-");
    const completion = deferred<CodingRuntimeTaskOutcome>();
    const runtime = installUndoRetryRuntime(completion);
    try {
      const retryState = await prepareRetainedRetryUndoState(state, completion, runtime.stop);
      await assertRetainedRetrySuccessor(retryState, runtime.stop);
    } finally {
      await disposeComposedWorkbenches();
      runtime.restore();
      rmSync(state, { recursive: true, force: true });
    }
  });

  it("admits only one explicit Retry of a retained recovery across available windows", async () => {
    const state = tmp("keiko-retained-retry-exclusive-");
    try {
      await verifyExclusiveRetainedRetryAdmission(state);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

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
    expect(usesRunOrTaskScope(`${channel}/sent-picture`)).toBe(true);
    expect(usesRunOrTaskScope(`${runtime}/runs`)).toBe(false);
    expect(usesRunOrTaskScope(`${runtime}/status`)).toBe(false);
    expect(usesRunOrTaskScope(channel)).toBe(false);
    expect(usesRunOrTaskScope(`${channel}/stream`)).toBe(false);
    expect(usesRunOrTaskScope("/api/runs/:runId")).toBe(false);
  });
});
