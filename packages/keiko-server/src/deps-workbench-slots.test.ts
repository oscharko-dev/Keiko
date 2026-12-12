import { mkdtempSync, realpathSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
import { startUiTestServer } from "./ui-test-server/_support.js";
import { createInMemoryUiStore } from "./store/db.js";
import { selectWorkbenchRequest, workbenchRequestRunId } from "./workbench-selection.js";
import type {
  CodingRuntimeSnapshot,
  CodingRuntimeSnapshotStore,
} from "./coding-runtime/codingRuntimeSnapshotStore.js";
import { runtimeWorkspaceBindingFacts } from "./coding-runtime/codingRuntimeWorkspaceBinding.js";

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
): UiHandlerDeps {
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("ev-workbench-slots-"),
    env,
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

afterEach(async () => {
  await Promise.all(open.splice(0).map((deps) => deps.dispose?.() ?? Promise.resolve()));
});

describe("parallel Coding Workbench slots", () => {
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

  it("serves a request about one run with the Workbench that run lives in", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const second = deps.workbenchSelection?.(2);
    second?.codingRuntimeSnapshotStore?.create(liveRun("run-in-slot-2"));
    deps.codingRuntimeSnapshotStore?.create(liveRun("run-in-slot-0"));
    // The run decides, not a header naming another Workbench.
    expect(
      selectWorkbenchRequest(deps, request({ [WORKBENCH_SLOT_HEADER]: "1" }), "run-in-slot-2"),
    ).toEqual({ kind: "selected", deps: second, slot: 2 });
    expect(selectWorkbenchRequest(deps, request({}), "run-in-slot-0")).toEqual({
      kind: "selected",
      deps,
      slot: 0,
    });
    // An unknown run falls back to the named Workbench.
    expect(
      selectWorkbenchRequest(deps, request({ [WORKBENCH_SLOT_HEADER]: "1" }), "unknown"),
    ).toEqual({ kind: "selected", deps: deps.workbenchSelection?.(1), slot: 1 });
  });

  it.each([1, 5])(
    "holds a recovering workspace until acknowledgement with limit %i",
    async (limit) => {
      const uiDbPath = join(tmp("ui-workbench-lowered-"), "keiko-ui.db");
      const workspaceId = await seedInterruptedWorkbench(uiDbPath, "run-recovering");
      const after = compose({ [PARALLEL_SESSION_LIMIT_ENV]: String(limit) }, false, uiDbPath);
      const recovered = selectWorkbenchRequest(after, request({}), "run-recovering");
      if (recovered.kind !== "selected") throw new Error("Expected a recoverable run");
      const runtime = recovered.deps.codingRuntimeOrchestrator;
      expect(runtime?.getSnapshot("run-recovering")).toMatchObject({
        runId: "run-recovering",
        state: "recovery-required",
      });
      const boundWorkspaceInUse = (): boolean | undefined =>
        after.workbenchWorkspaceInUse?.((instance) => instance.workspaceId === workspaceId);
      expect(boundWorkspaceInUse()).toBe(true);
      expect(
        await runtime?.acknowledgeRecovery("run-recovering", {
          requestId: "run-recovering",
          acknowledged: true,
        }),
      ).toMatchObject({
        ok: true,
        snapshot: { runId: "run-recovering", state: "recovery-required" },
      });
      expect(boundWorkspaceInUse()).toBe(false);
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

  it("reads the run of a runtime run route and of a channel read, and nothing else", () => {
    const url = (path: string): URL => new URL(path, "http://127.0.0.1");
    expect(
      workbenchRequestRunId(url("/api/coding-workbench/runtime/runs/r1/stop"), { runId: "r1" }),
    ).toBe("r1");
    expect(
      workbenchRequestRunId(url("/api/coding-workbench/app-session/channel/answer?runId=r2"), {}),
    ).toBe("r2");
    expect(
      workbenchRequestRunId(
        url("/api/coding-workbench/app-session/channel/answer?runId=a&runId=b"),
        {},
      ),
    ).toBeUndefined();
    expect(workbenchRequestRunId(url("/api/runs/r3"), { runId: "r3" })).toBeUndefined();
  });
});
