import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type {
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
} from "@oscharko-dev/keiko-contracts";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { deferred } from "../_support.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import {
  createCodingAppSessionChannel,
  type CodingAppSessionContentSource,
} from "../coding-app-session/sessionChannel.js";
import {
  abortCodingRunSessionLeases,
  CODING_RUN_SESSION_LEASE_OBSERVATION_MS,
} from "../coding-app-session/codingRunSessionLease.js";
import {
  createSessionRegistry,
  type SessionApprovalBinding,
  type SessionRegistry,
} from "../coding-app-session/sessionRegistry.js";
import { NativeRuntimeStartupMemoryAdmission } from "./nativeRuntimeStartupMemoryAdmission.js";
import { buildCspHeader } from "../csp.js";
import { buildRedactor, type UiHandlerDeps } from "../deps.js";
import {
  createRepositoryCredentialRelay,
  repositoryRelayBaseUrl,
  type RepositoryCredentialRelay,
  type RepositoryRelayUpstream,
} from "../repository-relay/repositoryCredentialRelay.js";
import { createRunRegistry } from "../runs.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { UI_HOST } from "../server.js";
import { createInMemoryUiStore } from "../store/index.js";
import { runMigrations } from "../store/schema.js";
import { closeUiTestServer, startUiTestServer } from "../ui-test-server/_support.js";
import { validateCodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createCodingRuntimeEvidenceAggregator } from "./codingRuntimeEvidenceAggregator.js";
import { createCodingRuntimeControlPlane } from "./codingRuntimeControlPlane.js";
import { CODING_RUNTIME_ROUTE_GROUP } from "./codingRuntimeRoutes.js";
import {
  createCodingRuntimeRunStore,
  type CodingRuntimeSnapshot,
} from "./codingRuntimeSnapshotStore.js";
import {
  retainedCodingRunOperations,
  type CodingRunEvents,
  type CodingRunHost,
  type CodingRunOperations,
  type RunResolver,
} from "./codingRunHost.js";
import type {
  CodingRuntimeAdmissionAuthority,
  CodingRuntimeSettledFacts,
} from "./codingRuntimeOrchestratorTypes.js";
import type {
  CodingRuntimeEventHubSubscriber,
  CodingRuntimeEventHubSubscribeResult,
} from "./codingRuntimeEventHub.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";

const RUN_ID = "run-4688008";
const SNAPSHOT: CodingWorkbenchRuntimeSnapshot = {
  schemaVersion: "1",
  runId: RUN_ID,
  state: "running",
  revision: 3,
  updatedAt: "2026-12-12T08:00:00.000Z",
  requestedMode: "supervised-coding",
  runtimeSource: "keiko-sidecar",
  modelSource: "keiko-model-gateway",
};

afterEach(() => {
  resetServerLogger();
});

const RUN_LINKED_ROOT_ROUTES = [
  ["GET", "/api/coding-workbench/runtime/schedules?taskId=task-probe", 200],
  ["POST", "/api/coding-workbench/runtime/schedules/aut_probe/pause", 503],
  ["GET", "/api/coding-workbench/history", 404],
  ["GET", "/api/coding-workbench/history/task-probe", 404],
  ["PATCH", "/api/coding-workbench/history/task-probe", 404],
  ["GET", "/api/coding-workbench/history/task-probe/export", 404],
  ["GET", "/api/atlassian-connectors/human-inputs/input-probe", 404],
  ["POST", "/api/atlassian-connectors/human-inputs/input-probe", 404],
  ["DELETE", "/api/atlassian-connectors/human-inputs/input-probe", 404],
  ["POST", "/api/git-delivery/journey/refresh", 200],
] as const;

it.each(RUN_LINKED_ROOT_ROUTES)(
  "dispatches %s %s without selecting a Workbench",
  async (method, path, status) => {
    using db = new DatabaseSync(":memory:");
    const deps = observedWorkbenchLookups(db);
    await runThroughBff(
      streamingHost(capacityEvents.subscribe),
      async (base, cookie) => {
        const headers = {
          cookie,
          [WORKBENCH_SLOT_HEADER]: "15",
          "Content-Type": "application/json",
          "X-Keiko-CSRF": "1",
        };
        const result = await fetch(new URL(path, base), {
          method,
          headers,
          ...(method === "GET"
            ? {}
            : { body: JSON.stringify({ schemaVersion: "1", runId: RUN_ID }) }),
        });
        expect(deps.workbenchSelection).not.toHaveBeenCalled();
        expect(result.status).toBe(status);
        await result.text();
      },
      { deps },
    );
  },
);

interface RunBffOptions {
  readonly deps?: Pick<
    UiHandlerDeps,
    | "resolveCodingRun"
    | "workbenchSelection"
    | "codingRuntimeSnapshotStore"
    | "repositoryRelay"
    | "codingTurnGit"
  >;
  readonly contentSource?: CodingAppSessionContentSource;
  readonly sessionRegistry?: SessionRegistry;
  readonly sessionApproval?: SessionApprovalBinding | undefined;
}

async function runThroughBff(
  host: CodingRunHost,
  probe: (base: string, cookie: string) => Promise<void>,
  options: RunBffOptions = {},
): Promise<void> {
  const staticRoot = await mkdtemp(join(tmpdir(), "keiko-async-run-host-"));
  const store = createInMemoryUiStore();
  try {
    await writeFile(join(staticRoot, "index.html"), "<html></html>");
    const registry = options.sessionRegistry ?? createSessionRegistry();
    const principal = "test-operator";
    const mint =
      options.sessionApproval === undefined
        ? registry.mint(principal)
        : registry.mintForApproval(principal, options.sessionApproval);
    const cookie = `${APP_SESSION_COOKIE_NAME}=${mint.cookieToken}`;
    const codingAppSessionChannel = createCodingAppSessionChannel({ registry });
    const codingRunReadChannel = createCodingAppSessionChannel({
      registry,
      contentSource: options.contentSource,
    });
    const { server, port } = await startUiTestServer({
      staticRoot,
      csp: buildCspHeader([]),
      handlerDeps: {
        env: {},
        store,
        config: undefined,
        configPresent: false,
        evidenceStore: {
          put: () => "",
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        redactor: buildRedactor({}),
        registry: createRunRegistry(),
        modelPortFactory: () => undefined,
        codingAppSessionChannel,
        codingRunHost: host,
        resolveCodingRun: () => ({ host, content: codingRunReadChannel }),
        ...options.deps,
      },
    });
    try {
      await probe(`http://${UI_HOST}:${String(port)}/api/coding-workbench/runtime`, cookie);
    } finally {
      abortCodingRunSessionLeases(codingAppSessionChannel);
      await closeUiTestServer(server);
    }
  } finally {
    store.close();
    await rm(staticRoot, { recursive: true, force: true });
  }
}

it("serves asynchronous status and snapshot reads on the existing Workbench routes", async () => {
  const getSnapshot = vi.fn((runId: string): Promise<CodingWorkbenchRuntimeSnapshot | undefined> =>
    Promise.resolve(runId === SNAPSHOT.runId ? SNAPSHOT : undefined),
  );
  const host: CodingRunHost = {
    operations: {
      status: () => Promise.resolve(SNAPSHOT),
      getSnapshot,
    } as unknown as CodingRunOperations,
    events: {
      subscribe: () => ({ ok: false, reason: "subscriber-capacity", snapshotNeeded: true }),
    },
  };
  await runThroughBff(host, async (base, cookie) => {
    const status = await fetch(`${base}/status`, { headers: { cookie } });
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual(SNAPSHOT);
    const snapshot = await fetch(`${base}/runs/${String(SNAPSHOT.runId)}`, { headers: { cookie } });
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toEqual(SNAPSHOT);
    const missing = await fetch(`${base}/runs/run-missing`, { headers: { cookie } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "CODING_RUNTIME_RUN_NOT_FOUND" } });
    expect((await fetch(`${base}/runs/${String(SNAPSHOT.runId)}`)).status).toBe(401);
    expect(getSnapshot.mock.calls).toEqual([[SNAPSHOT.runId], ["run-missing"]]);
  });
});

function observedWorkbenchLookups(db: DatabaseSync): NonNullable<RunBffOptions["deps"]> {
  runMigrations(db);
  return {
    codingRuntimeSnapshotStore: {
      ...createCodingRuntimeRunStore(db),
      workbenchSlotOf: vi.fn(() => 1),
    },
    workbenchSelection: vi.fn(() => undefined),
  };
}

const capacityEvents: CodingRunEvents = {
  subscribe: () => ({ ok: false, reason: "subscriber-capacity", snapshotNeeded: true }),
};

function postRuntimeControl(
  route: string,
  cookie: string,
  body: unknown = { requestId: "test-request" },
): Promise<Response> {
  return fetch(route, {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
    body: JSON.stringify(body),
  });
}

function storedRun(state: "running" | "succeeded"): CodingRuntimeSnapshot {
  const digest = "a".repeat(64);
  return {
    schemaVersion: "1",
    runId: RUN_ID,
    state,
    revision: SNAPSHOT.revision,
    requestedMode: "supervised-coding",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: SNAPSHOT.updatedAt,
    updatedAt: SNAPSHOT.updatedAt,
    ...(state === "succeeded" ? { terminalAt: SNAPSHOT.updatedAt } : {}),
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

async function interruptedWindowsHost(db: DatabaseSync): Promise<CodingRunHost> {
  runMigrations(db);
  const ledger = createCodingRuntimeRunStore(db);
  const owner = ledger.forWorkbench(1);
  owner.create(storedRun("running"));
  // Missing first identity yields a real unconfirmed outcome without touching host processes.
  owner.recordProcessGuardUnavailable?.(RUN_ID, true);
  db.exec(`CREATE TEMP TRIGGER fail_cleanup BEFORE UPDATE OF cleanup ON coding_windows_runtime_recovery
    WHEN NEW.cleanup <> 'pending' BEGIN SELECT RAISE(ABORT, 'cleanup write unavailable'); END`);
  return retainedHost(ledger);
}

/** The run as the server reads it once its own control has retired. */
async function retainedHost(
  ledger: ReturnType<typeof createCodingRuntimeRunStore>,
  settledFacts?: Map<string, CodingRuntimeSettledFacts>,
): Promise<CodingRunHost> {
  const { orchestrator, eventHub } = createCodingRuntimeControlPlane({
    snapshots: ledger,
    ...(settledFacts === undefined ? {} : { settledFacts }),
    startupReconciled: true,
    evidence: createCodingRuntimeEvidenceAggregator(createInMemoryEvidenceStore()),
    workspaceLifecycle: {
      list: () => [],
      listAll: () => [],
      getActive: () => undefined,
      activeWorkspaceId: () => undefined,
      activeRepositoryRoot: () => undefined,
      onBindingChange: () => vi.fn(),
      setActive: vi.fn(),
      clearActive: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      prepareHandoff: vi.fn(),
    },
    serverPrincipal: () => "test-operator",
  });
  await orchestrator.startupReconcile();
  return {
    events: eventHub,
    operations: retainedCodingRunOperations({
      runId: RUN_ID,
      read: () => ledger.get(RUN_ID),
      records: orchestrator.retainedRunRecords(),
      retry: vi.fn(),
      interruptedRevert: undefined,
    }),
  };
}

async function displayedInterruption(
  route: string,
  cookie: string,
): Promise<CodingWorkbenchRuntimeSnapshot> {
  const response = await fetch(route, { headers: { cookie } });
  expect(response.status).toBe(200);
  const snapshot = validateCodingWorkbenchRuntimeSnapshot(await response.json());
  if (!snapshot.ok) throw new Error(snapshot.errors.join(", "));
  expect(snapshot.value.state).toBe("recovery-required");
  return snapshot.value;
}

it("saves a late Windows result on the next HTTP read without a second process query", async () => {
  using db = new DatabaseSync(":memory:");
  const host = await interruptedWindowsHost(db);
  await runThroughBff(host, async (base, cookie) => {
    const route = `${base}/runs/${RUN_ID}`;
    const open = await displayedInterruption(route, cookie);
    expect(open.processEnd).toBe("unconfirmed");
    expect(createCodingRuntimeRunStore(db).listRecentActive()).toHaveLength(0);
  });
});

it.each([
  ["state-path-too-long", false, "state-path-too-long"],
  ["turn-not-recorded", false, "turn-not-recorded"],
  ["no-record-possible", true, "state-path-too-long"],
  ["no-record-possible", false, undefined],
] as const)(
  "answers why a finished run offers no Undo after its control retired (%s, files changed: %s)",
  async (undoUnavailable, changed, shown) => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    ledger.forWorkbench(1).create(storedRun("succeeded"));
    const facts = { acceptedMode: undefined, identity: undefined, undoUnavailable };
    const host = await retainedHost(ledger, new Map([[RUN_ID, facts]]));
    const git = {
      state: "read",
      changed,
      uncommittedCount: changed ? 1 : 0,
      uncommittedBeforeCount: 0,
    } as const;
    await runThroughBff(
      host,
      async (base, cookie) => {
        const response = await fetch(`${base}/runs/${RUN_ID}/revert`, { headers: { cookie } });
        expect(response.status).toBe(200);
        const none = { staged: false, fileCount: 0, additions: 0, deletions: 0 };
        expect(await response.json()).toEqual({
          session: "active",
          revert: shown === undefined ? none : { ...none, unavailable: shown },
          git,
        });
      },
      {
        deps: {
          codingTurnGit: {
            outcome: () => Promise.resolve(git),
          } as unknown as NonNullable<UiHandlerDeps["codingTurnGit"]>,
        },
      },
    );
  },
);

function retryOwners(): {
  readonly runs: readonly string[];
  readonly settled: Set<string>;
  readonly hostFor: (runId: string) => CodingRunHost | undefined;
} {
  const predecessors = new Map<string, CodingRunHost>();
  const runs: string[] = [];
  const settled = new Set<string>();
  for (let index = 0; index < 9; index++) {
    const predecessor = `run-predecessor-${String(index)}`;
    const successor = `run-successor-${String(index)}`;
    const before = { ...SNAPSHOT, runId: predecessor, state: "recovery-required" as const };
    const after = { ...SNAPSHOT, runId: successor };
    const host: CodingRunHost = {
      events: capacityEvents,
      operations: {
        getSnapshot: (runId: string): CodingWorkbenchRuntimeSnapshot | undefined => {
          if (runId === predecessor) return before;
          if (runId !== successor) return undefined;
          return settled.has(successor) ? { ...after, state: "succeeded" } : after;
        },
        retry: () => Promise.resolve({ ok: true as const, snapshot: after }),
      } as unknown as CodingRunOperations,
    };
    predecessors.set(predecessor, host);
    predecessors.set(successor, host);
    runs.push(predecessor);
  }
  return { runs, settled, hostFor: (runId) => predecessors.get(runId) };
}

it("keeps the ninth run-addressed Retry paired after its peers settle", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let now = Date.parse(SNAPSHOT.updatedAt);
  const idleTtlMs = 30 * 60_000;
  const registry = createSessionRegistry({ now: () => now, idleTtlMs });
  const owners = retryOwners();
  try {
    await runThroughBff(
      { events: capacityEvents, operations: {} as CodingRunOperations },
      async (base, cookie) => {
        const token = cookie.slice(APP_SESSION_COOKIE_NAME.length + 1);
        const successors: string[] = [];
        for (const id of owners.runs) {
          const response = await postRuntimeControl(`${base}/runs/${id}/retry`, cookie);
          expect(response.status).toBe(200);
          const run = (await response.json()) as CodingWorkbenchRuntimeSnapshot;
          if (run.runId === undefined) throw new Error("expected an admitted successor");
          successors.push(run.runId);
        }
        for (const id of successors.slice(0, -1)) owners.settled.add(id);
        await vi.advanceTimersByTimeAsync(CODING_RUN_SESSION_LEASE_OBSERVATION_MS);
        expect(registry.inspectOperationCount(token)).toBe(1);
        now += idleTtlMs + 1;
        const quiet = successors.at(-1);
        if (quiet === undefined) throw new Error("expected the ninth admitted successor");
        const response = await fetch(`${base}/runs/${quiet}`, { headers: { cookie } });
        expect(response.status).toBe(200);
        await response.json();
        owners.settled.add(quiet);
        await vi.advanceTimersByTimeAsync(CODING_RUN_SESSION_LEASE_OBSERVATION_MS);
        expect(registry.inspectOperationCount(token)).toBe(0);
      },
      { sessionRegistry: registry, deps: { resolveCodingRun: resolveHost(owners.hostFor) } },
    );
  } finally {
    vi.useRealTimers();
  }
});

it.each(["start", "retry"] as const)(
  "keeps a queued %s paired before it hands off to the run lease",
  async (kind) => {
    let now = Date.parse(SNAPSHOT.updatedAt);
    const idleTtlMs = 30 * 60_000;
    const registry = createSessionRegistry({ now: () => now, idleTtlMs });
    const entered = deferred<undefined>();
    const canLaunch = deferred<undefined>();
    const start = async (): Promise<{ ok: true; snapshot: typeof SNAPSHOT }> => {
      entered.resolve(undefined);
      await canLaunch.promise;
      return { ok: true, snapshot: SNAPSHOT };
    };
    const stop = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        snapshot: { ...SNAPSHOT, state: "cancelled" as const },
      }),
    );
    const host: CodingRunHost = {
      events: capacityEvents,
      operations: {
        start,
        retry: start,
        stop,
        getSnapshot: () => SNAPSHOT,
      } as unknown as CodingRunOperations,
    };
    await runThroughBff(
      host,
      async (base, cookie) => {
        const route = kind === "start" ? `${base}/runs` : `${base}/runs/${RUN_ID}/retry`;
        const pending = postRuntimeControl(route, cookie);
        const token = cookie.slice(APP_SESSION_COOKIE_NAME.length + 1);
        try {
          await entered.promise;
          now += idleTtlMs + 1;
          expect(registry.inspectOperationCount(token)).toBe(1);
        } finally {
          canLaunch.resolve(undefined);
          const response = await pending;
          expect(response.status).toBe(200);
          await response.json();
        }
        expect(registry.inspectOperationCount(token)).toBe(1);
        const stopped = await postRuntimeControl(`${base}/runs/${RUN_ID}/stop`, cookie);
        expect(stopped.status).toBe(200);
        await stopped.json();
        expect(stop).toHaveBeenCalledOnce();
      },
      { sessionRegistry: registry },
    );
  },
);

it.each([
  ["start", "lifetime"],
  ["retry", "approval"],
  ["retry", "revoked"],
] as const)(
  "never launches a queued %s after its browser proof ends by %s",
  async (kind, expiry) => {
    let now = Date.parse(SNAPSHOT.updatedAt);
    const deadline = now + 60 * 60_000;
    const registry = createSessionRegistry({ now: () => now, absoluteTtlMs: deadline - now });
    const sessionApproval =
      expiry === "approval"
        ? { approvalId: `bra_${"a".repeat(32)}`, expiresAtMs: deadline - 10_000 }
        : undefined;
    const entered = deferred<CodingRuntimeAdmissionAuthority | undefined>();
    const available = deferred<undefined>();
    const launch = vi.fn();
    const start: CodingRunOperations["start"] = async (
      _body,
      _correlation,
      _abandoned,
      authority,
    ) => {
      entered.resolve(authority);
      await available.promise;
      if (authority?.isCurrent() === false)
        return { ok: false, failureCode: "authority-resolution-failed" };
      launch();
      return { ok: true, snapshot: SNAPSHOT };
    };
    const retry: CodingRunOperations["retry"] = (_runId, ...args) => start(...args);
    const host: CodingRunHost = {
      events: capacityEvents,
      operations: { start, retry, getSnapshot: () => SNAPSHOT } as unknown as CodingRunOperations,
    };
    await runThroughBff(
      host,
      async (base, cookie) => {
        const pending = postRuntimeControl(
          kind === "start" ? `${base}/runs` : `${base}/runs/${RUN_ID}/retry`,
          cookie,
        );
        const token = cookie.slice(APP_SESSION_COOKIE_NAME.length + 1);
        const proof = await entered.promise;
        try {
          if (expiry === "revoked") {
            const sessionId = registry.inspect(token)?.sessionId;
            if (sessionId === undefined) throw new Error("expected a paired session");
            registry.revoke(sessionId);
            expect(proof?.signal.aborted).toBe(true);
          } else {
            // Move only the registry clock. The synchronous launch witness must not depend on timers.
            now = sessionApproval?.expiresAtMs ?? deadline;
          }
        } finally {
          available.resolve(undefined);
          const response = await pending;
          expect(response.status).toBe(403);
          await response.json();
        }
        expect(launch).not.toHaveBeenCalled();
        expect(registry.inspectOperationCount(token)).toBeUndefined();
      },
      { sessionRegistry: registry, sessionApproval },
    );
  },
);

function memoryWaitingHost(
  kind: "start" | "retry",
  queue: NativeRuntimeStartupMemoryAdmission,
  entered: ReturnType<typeof deferred<undefined>>,
): CodingRunHost {
  const prior =
    kind === "start"
      ? { ...SNAPSHOT, runId: undefined, state: "idle" as const }
      : { ...SNAPSHOT, state: "recovery-required" as const };
  let visible: CodingWorkbenchRuntimeSnapshot = prior;
  const start: CodingRunOperations["start"] = async (_body, _correlation, abandoned, authority) => {
    const ownerId = authority?.ownerId;
    const observation = ownerId === undefined ? undefined : { ownerId, requestId: "test-request" };
    const waiting = queue.acquire(RUN_ID, abandoned ?? new AbortController().signal, observation);
    entered.resolve(undefined);
    const release = await waiting;
    if (release === undefined) return { ok: false, failureCode: "runtime-unavailable" };
    visible = SNAPSHOT;
    release();
    return { ok: true, snapshot: SNAPSHOT };
  };
  const retry: CodingRunOperations["retry"] = (_runId, ...args) => start(...args);
  return {
    events: capacityEvents,
    operations: {
      status: (read?: { readonly ownerId: string; readonly requestId: string }) => {
        const startupMemoryWait = read === undefined ? undefined : queue.waitingReason(read);
        return startupMemoryWait === undefined ? visible : { ...visible, startupMemoryWait };
      },
      getSnapshot: () => visible,
      start,
      retry,
    } as unknown as CodingRunOperations,
  };
}

it.each(["start", "retry"] as const)(
  "projects the native %s memory wait only to its paired admission and removes it on resume",
  async (kind) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const registry = createSessionRegistry();
    // Below what this one start itself reserves; more than that admits it at once (#4936).
    const sample = vi.fn(() => 200);
    const queue = new NativeRuntimeStartupMemoryAdmission({
      physicalBytes: 6_400,
      availableBytes: sample,
      activityLog: { write: (): void => undefined },
    });
    const entered = deferred<undefined>();
    try {
      await runThroughBff(
        memoryWaitingHost(kind, queue, entered),
        async (base, cookie) => {
          const other = `${APP_SESSION_COOKIE_NAME}=${registry.mint("test-operator").cookieToken}`;
          const pending = postRuntimeControl(
            kind === "start" ? `${base}/runs` : `${base}/runs/${RUN_ID}/retry`,
            cookie,
          );
          const read = async (value: string, requestId = "test-request"): Promise<unknown> => {
            const response = await fetch(`${base}/status?admission=${requestId}`, {
              headers: { cookie: value },
            });
            return response.json();
          };
          try {
            await entered.promise;
            expect(await read(cookie)).toMatchObject({ startupMemoryWait: "memory-pressure" });
            expect(await read(other)).not.toHaveProperty("startupMemoryWait");
            expect(await read(cookie, "other-request")).not.toHaveProperty("startupMemoryWait");
            sample.mockImplementationOnce(() => {
              throw new Error("fixture sampler failed");
            });
            await vi.advanceTimersByTimeAsync(1_000);
            expect(await read(cookie)).toMatchObject({
              startupMemoryWait: "observation-unavailable",
            });
          } finally {
            sample.mockReturnValue(6_400);
            await vi.advanceTimersByTimeAsync(1_000);
            const response = await pending;
            expect(response.status).toBe(200);
            await response.json();
          }
          const resumed = await read(cookie);
          expect(resumed).toMatchObject({ state: "running" });
          expect(resumed).not.toHaveProperty("startupMemoryWait");
        },
        { sessionRegistry: registry },
      );
    } finally {
      vi.useRealTimers();
    }
  },
);

function npmRelayRun(
  relay: RepositoryCredentialRelay,
  origin: string,
  runId: string,
): { readonly route: string; readonly authorization: string; readonly tarballPath: string } {
  const binding = relay.bind({
    runId,
    ecosystem: "npm",
    // The test transport answers locally and never connects to this authority.
    upstreamBaseUrl: `http://127.0.0.1:1/${runId}/`,
    secrets: [],
    ownOrigin: origin,
  });
  if (binding === undefined) throw new Error("expected a run-owned npm relay binding");
  const tarballPath = `/${runId}/fixture/-/fixture-1.0.0.tgz`;
  return {
    route: `${repositoryRelayBaseUrl(origin, binding.relayId)}${tarballPath.slice(1)}`,
    authorization: `Bearer ${binding.capability}`,
    tarballPath,
  };
}

it("refuses a run's npm bearer on another run's relay and requires pairing on Workbench routes", async () => {
  const peer = { ...SNAPSHOT, runId: "run-4688009" };
  const getSnapshot = vi.fn((runId: string) =>
    [SNAPSHOT, peer].find((candidate) => candidate.runId === runId),
  );
  const host: CodingRunHost = {
    events: capacityEvents,
    operations: { getSnapshot } as unknown as CodingRunOperations,
  };
  const relay = createRepositoryCredentialRelay({ activityLog: () => undefined });
  const upstream = vi.fn<RepositoryRelayUpstream>((url) =>
    Promise.resolve(new Response(new URL(url).pathname)),
  );
  await runThroughBff(
    host,
    async (base, cookie) => {
      const origin = new URL(base).origin;
      const first = npmRelayRun(relay, origin, RUN_ID);
      const second = npmRelayRun(relay, origin, peer.runId);
      for (const [own, foreign] of [
        [first, second],
        [second, first],
      ] as const) {
        const allowed = await fetch(own.route, { headers: { authorization: own.authorization } });
        expect(allowed.status).toBe(200);
        expect(await allowed.text()).toBe(own.tarballPath);
        const refused = await fetch(foreign.route, {
          headers: { authorization: own.authorization },
        });
        expect(refused.status).toBe(401);
        expect(await refused.text()).toBe("");
      }
      expect(upstream.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        first.tarballPath,
        second.tarballPath,
      ]);
      for (const runId of [RUN_ID, peer.runId]) {
        const route = `${base}/runs/${runId}`;
        for (const { authorization } of [first, second]) {
          expect((await fetch(route, { headers: { authorization } })).status).toBe(401);
        }
        const paired = await fetch(route, { headers: { cookie } });
        expect(paired.status).toBe(200);
        expect(await paired.json()).toMatchObject({ runId });
      }
      expect(getSnapshot.mock.calls).toEqual([[RUN_ID], [peer.runId]]);
    },
    { deps: { repositoryRelay: { relay, upstream } } },
  );
});

function resolveHost(hostFor: (runId: string) => CodingRunHost | undefined): RunResolver {
  return (runId) => {
    const host = hostFor(runId);
    return host === undefined ? undefined : { host };
  };
}

it("addresses live runtime reads, replay and mutations directly by run id", async () => {
  using db = new DatabaseSync(":memory:");
  const deps = observedWorkbenchLookups(db);
  const stop = vi.fn(() => Promise.resolve({ ok: true as const, snapshot: SNAPSHOT }));
  const rootGetSnapshot = vi.fn(() => SNAPSHOT);
  const rootHost: CodingRunHost = {
    events: capacityEvents,
    operations: { getSnapshot: rootGetSnapshot } as unknown as CodingRunOperations,
  };
  const host: CodingRunHost = {
    ...rootHost,
    operations: { getSnapshot: () => SNAPSHOT, stop } as unknown as CodingRunOperations,
  };
  const resolveCodingRun = vi.fn(resolveHost((id) => (id === RUN_ID ? host : undefined)));
  await runThroughBff(
    rootHost,
    async (base, cookie) => {
      const headers = { cookie, [WORKBENCH_SLOT_HEADER]: "2" };
      const run = `${base}/runs/${RUN_ID}`;
      expect((await fetch(run, { headers: { [WORKBENCH_SLOT_HEADER]: "2" } })).status).toBe(401);
      expect(resolveCodingRun).not.toHaveBeenCalled();
      const snapshot = await fetch(run, { headers });
      expect(snapshot.status).toBe(200);
      expect(await snapshot.json()).toEqual(SNAPSHOT);
      expect(resolveCodingRun).toHaveBeenCalledExactlyOnceWith(RUN_ID);
      const replay = await fetch(`${run}/events`, { headers });
      expect(replay.status).toBe(200);
      expect(await replay.text()).toContain('"reason":"subscriber-capacity"');
      const stopped = await fetch(`${run}/stop`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
        body: JSON.stringify({ requestId: RUN_ID }),
      });
      expect(stopped.status).toBe(200);
      expect(stop).toHaveBeenCalledExactlyOnceWith(RUN_ID, { requestId: RUN_ID });
      const missing = await fetch(`${base}/runs/run-missing`, { headers });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({
        error: { code: "CODING_RUNTIME_RUN_NOT_FOUND" },
      });
      expect(resolveCodingRun.mock.calls).toEqual([[RUN_ID], [RUN_ID], [RUN_ID], ["run-missing"]]);
    },
    { deps: { ...deps, resolveCodingRun } },
  );
  expect(rootGetSnapshot).not.toHaveBeenCalled();
  expect(deps.codingRuntimeSnapshotStore?.workbenchSlotOf).not.toHaveBeenCalled();
  expect(deps.workbenchSelection).not.toHaveBeenCalled();
});

it("reads retained answers and tools from the shared run content source", async () => {
  using db = new DatabaseSync(":memory:");
  const deps = observedWorkbenchLookups(db);
  const contentSource: CodingAppSessionContentSource = {
    contentFor: () => null,
    answerPageFor: (request) =>
      request.runId === RUN_ID
        ? { schemaVersion: "1", ...request, text: "answer", length: 6, truncated: false }
        : null,
    toolDetailFor: (request) =>
      request.runId === RUN_ID
        ? { schemaVersion: "1", ...request, command: { text: "npm test", truncated: false } }
        : null,
  };
  await runThroughBff(
    streamingHost(capacityEvents.subscribe),
    async (runtimeBase, cookie) => {
      const base = new URL("/api/coding-workbench/app-session/channel", runtimeBase).href;
      const headers = { cookie, [WORKBENCH_SLOT_HEADER]: "invalid" };
      const answer = `${base}/answer?runId=${RUN_ID}&messageId=msg-1&offset=0`;
      const tool = `${base}/tool-detail?runId=${RUN_ID}&callId=call-1`;
      for (const [url, expected] of [
        [answer, { page: { runId: RUN_ID, messageId: "msg-1", text: "answer" } }],
        [tool, { detail: { runId: RUN_ID, callId: "call-1", command: { text: "npm test" } } }],
        [`${answer}&runId=other-run`, { page: null }],
        [`${tool}&runId=other-run`, { detail: null }],
        [answer.replace(RUN_ID, "run-missing"), { page: null }],
        [tool.replace(RUN_ID, "run-missing"), { detail: null }],
      ] as const) {
        const response = await fetch(url, { headers });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject(expected);
      }
      expect((await fetch(answer)).status).toBe(401);
      expect((await fetch(tool)).status).toBe(401);
    },
    { deps, contentSource },
  );
  expect(deps.codingRuntimeSnapshotStore?.workbenchSlotOf).not.toHaveBeenCalled();
  expect(deps.workbenchSelection).not.toHaveBeenCalled();
});

it("signals the exact run host when the browser cancels a pending retry", async () => {
  const entered = deferred<readonly [runId: string, signal: AbortSignal | undefined]>();
  const abandoned = deferred<undefined>();
  const settle = deferred<{ readonly ok: false; readonly failureCode: "runtime-unavailable" }>();
  const retry = (
    runId: string,
    _body: unknown,
    _correlationId?: string,
    signal?: AbortSignal,
  ): typeof settle.promise => {
    entered.resolve([runId, signal]);
    signal?.addEventListener(
      "abort",
      () => {
        abandoned.resolve(undefined);
      },
      { once: true },
    );
    return settle.promise;
  };
  const host: CodingRunHost = {
    operations: { getSnapshot: () => SNAPSHOT, retry } as unknown as CodingRunOperations,
    events: capacityEvents,
  };
  await runThroughBff(host, async (base, cookie) => {
    const client = new AbortController();
    const request = fetch(`${base}/runs/${RUN_ID}/retry`, {
      method: "POST",
      headers: { cookie, "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
      body: "{}",
      signal: client.signal,
    }).then(
      () => "response",
      () => "disconnect",
    );
    try {
      const [runId, signal] = await entered.promise;
      expect(runId).toBe(RUN_ID);
      expect(signal?.aborted).toBe(false);
      client.abort();
      await abandoned.promise;
      expect(signal?.aborted).toBe(true);
      expect(await request).toBe("disconnect");
    } finally {
      client.abort();
      settle.resolve({ ok: false, failureCode: "runtime-unavailable" });
      await request;
    }
  });
});

function streamingHost(subscribe: CodingRunEvents["subscribe"]): CodingRunHost {
  return {
    operations: { getSnapshot: () => Promise.resolve(SNAPSHOT) } as unknown as CodingRunOperations,
    events: { subscribe },
  };
}

it("keeps the existing reset frame after delayed subscription admission", async () => {
  const admission = deferred<CodingRuntimeEventHubSubscribeResult>();
  const subscribe = vi.fn<CodingRunEvents["subscribe"]>(() => admission.promise);
  await runThroughBff(streamingHost(subscribe), async (base, cookie) => {
    const response = await fetch(`${base}/runs/${String(SNAPSHOT.runId)}/events`, {
      headers: { cookie, "Last-Event-ID": "foreign-run:0" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    admission.resolve({ ok: false, reason: "cursor-foreign", snapshotNeeded: true });
    expect(await response.text()).toBe(
      ': open\n\nevent: reset\ndata: {"reason":"cursor-foreign","snapshotNeeded":true}\n\n',
    );
    expect(subscribe).toHaveBeenCalledWith(
      SNAPSHOT.runId,
      "foreign-run:0",
      expect.any(Object),
      expect.any(AbortSignal),
    );
  });
});

it("keeps the opened stream keyed to the admitted run after a delayed subscription", async () => {
  const admission = deferred<CodingRuntimeEventHubSubscribeResult>();
  const opened = deferred<CodingRuntimeEventHubSubscriber>();
  const detach = vi.fn();
  const host = streamingHost((_runId, _cursor, subscriber) => {
    opened.resolve(subscriber);
    return admission.promise;
  });
  await runThroughBff(host, async (base, cookie) => {
    const response = await fetch(`${base}/runs/${RUN_ID}/events`, { headers: { cookie } });
    expect(response.status).toBe(200);
    const subscriber = await opened.promise;
    admission.resolve({ ok: true, detach });
    await admission.promise;
    const event: CodingWorkbenchRuntimeSseEvent = {
      schemaVersion: "1",
      kind: "status",
      runId: RUN_ID,
      revision: 3,
      state: "running",
      cursor: `${RUN_ID}:1`,
      sequence: 1,
      occurredAt: SNAPSHOT.updatedAt,
    };
    expect(subscriber.write({ ...event, runId: "foreign-run", cursor: "foreign-run:1" })).toBe(
      false,
    );
    expect(subscriber.write(event)).toBe(true);
    subscriber.close();
    expect(await response.text()).toBe(
      `: open\n\nid: ${event.cursor}\nevent: status\ndata: ${JSON.stringify(event)}\n\n`,
    );
    expect(detach).toHaveBeenCalledOnce();
  });
});

it("cancels the admission and detaches a late subscriber after the browser disconnects", async () => {
  const log = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink: log, level: "info" }));
  const admission = deferred<CodingRuntimeEventHubSubscribeResult>();
  const entered = deferred<AbortSignal>();
  const aborted = deferred<undefined>();
  const detached = deferred<undefined>();
  const detach = vi.fn(() => {
    detached.resolve(undefined);
  });
  const subscribe = vi.fn<CodingRunEvents["subscribe"]>((_runId, _cursor, subscriber, signal) => {
    if (signal === undefined) throw new Error("missing stream cancellation signal");
    signal.addEventListener(
      "abort",
      () => {
        subscriber.close();
        aborted.resolve(undefined);
      },
      { once: true },
    );
    entered.resolve(signal);
    return admission.promise;
  });
  await runThroughBff(streamingHost(subscribe), async (base, cookie) => {
    const response = await fetch(`${base}/runs/${String(SNAPSHOT.runId)}/events`, {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    const signal = await entered.promise;
    try {
      expect(signal.aborted).toBe(false);
      await response.body?.cancel();
      await aborted.promise;
      expect(signal.aborted).toBe(true);
    } finally {
      admission.resolve({ ok: true, detach });
    }
    await detached.promise;
    expect(detach).toHaveBeenCalledOnce();
  });
  expect(log.events.find((event) => event.op === "sse.stream.closed")).toMatchObject({
    correlationId: RUN_ID,
    extra: { reason: "client-disconnected", frameCount: 1 },
  });
});

const runAddressedRoutes = CODING_RUNTIME_ROUTE_GROUP.filter(({ pattern }) =>
  pattern.includes("/:runId"),
).map(({ method, pattern }) => [`${method} ${pattern}`, method, pattern] as const);

it.each(runAddressedRoutes)(
  "resolves %s by run before touching any Workbench",
  async (_label, method, pattern) => {
    const rootLookup = vi.fn((): undefined => undefined);
    const resolveCodingRun = vi.fn((): undefined => undefined);
    const rootHost: CodingRunHost = {
      events: capacityEvents,
      operations: {
        getSnapshot: rootLookup,
        reviewDescriptionDraft: rootLookup,
      } as unknown as CodingRunOperations,
    };
    await runThroughBff(
      rootHost,
      async (base, cookie) => {
        const path = pattern.replace(":runId", RUN_ID);
        const request = new URL(path, base);
        if (path.endsWith("/description-draft")) {
          request.searchParams.set("proposalId", "draft-1");
          request.searchParams.set("snapshotDigest", "a".repeat(64));
        }
        const headers = { cookie, [WORKBENCH_SLOT_HEADER]: "unavailable-workbench" };
        const response = await fetch(
          request,
          method === "GET"
            ? { headers }
            : {
                method,
                headers: { ...headers, "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
                body: JSON.stringify({ requestId: RUN_ID }),
              },
        );
        expect(resolveCodingRun).toHaveBeenCalledExactlyOnceWith(RUN_ID);
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({
          error: { code: "CODING_RUNTIME_RUN_NOT_FOUND" },
        });
      },
      { deps: { resolveCodingRun } },
    );
    expect(rootLookup).not.toHaveBeenCalled();
  },
);
