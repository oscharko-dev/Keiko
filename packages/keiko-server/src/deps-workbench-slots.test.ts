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
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import { CODING_APP_SESSION_MAX_LIVE_STREAMS } from "./coding-app-session/sessionChannel.js";
import { buildCspHeader } from "./csp.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import { UI_HOST } from "./server.js";
import { startUiTestServer } from "./ui-test-server/_support.js";
import { createInMemoryUiStore } from "./store/db.js";
import { selectWorkbenchSlotDeps, workbenchRequestRunId } from "./workbench-slots.js";
import { isWorkspaceWriteGuarded } from "./workspace-write-guard.js";
import type {
  CodingRuntimeSnapshot,
  CodingRuntimeSnapshotStore,
} from "./coding-runtime/codingRuntimeSnapshotStore.js";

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

afterEach(async () => {
  await Promise.all(open.splice(0).map((deps) => deps.dispose?.() ?? Promise.resolve()));
});

describe("parallel Coding Workbench slots", () => {
  it("composes one further Workbench per slot below the configured limit", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    expect([...(deps.workbenchSlotDeps?.keys() ?? [])]).toEqual([1, 2]);
  });

  it("gives every Workbench its own orchestrator, event hub, lifecycle and live-run store", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const graphs = [deps, ...(deps.workbenchSlotDeps?.values() ?? [])];
    for (const key of [
      "codingRuntimeOrchestrator",
      "codingRuntimeEventHub",
      "workspaceLifecycle",
      "codingRuntimeSnapshotStore",
      "codingAppSessionChannel",
    ] as const) {
      const values = graphs.map((graph) => graph[key]);
      expect(values.every((value) => value !== undefined)).toBe(true);
      expect(new Set(values).size).toBe(graphs.length);
    }
  });

  it("hands every Workbench a lifecycle, repair and reconciliation service behind the one write guard", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    for (const graph of [deps, ...(deps.workbenchSlotDeps?.values() ?? [])]) {
      expect(isWorkspaceWriteGuarded(graph.workspaceLifecycle)).toBe(true);
      expect(isWorkspaceWriteGuarded(graph.workspaceRepair)).toBe(true);
      expect(isWorkspaceWriteGuarded(graph.workspaceReconciliation)).toBe(true);
    }
  });

  it("shares the process-wide services instead of copying them", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "2" });
    const slot = deps.workbenchSlotDeps?.get(1);
    expect(slot).toBeDefined();
    expect(slot?.runtimeMutationLease).toBe(deps.runtimeMutationLease);
    expect(slot?.gatewayConfig).toBe(deps.gatewayConfig);
    expect(slot?.codingWorkbenchEvidenceStore).toBe(deps.codingWorkbenchEvidenceStore);
    expect(slot?.workspaceProvisioning).toBe(deps.workspaceProvisioning);
    expect(slot?.workspaceReconciliation).toBe(deps.workspaceReconciliation);
  });

  it("gives every Workbench the one project memory port that mid-run recall records into", () => {
    // A run's "Memories used" list lives in the port. Mid-run recall writes into the one port it
    // was given, so a port per Workbench lost the recalls of every run outside the last one built.
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const graphs = [deps, ...(deps.workbenchSlotDeps?.values() ?? [])];
    const ports = graphs.map(
      (graph) =>
        (graph.codingRuntimeOrchestrator as unknown as { deps: { projectMemory?: object } }).deps
          .projectMemory,
    );
    expect(graphs).toHaveLength(3);
    expect(ports[0]).toBeDefined();
    expect(new Set(ports).size).toBe(1);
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
    const second = deps.workbenchSlotDeps?.get(1)?.codingAppSessionChannel;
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
    const slot = deps.workbenchSlotDeps?.get(1);
    expect(slot?.workspaceLifecycle?.activeWorkspaceId()).toBeUndefined();
    expect(slot?.codingRuntimeOrchestrator?.hasLiveRun()).toBe(false);
  });

  it("holds only the one Workbench at a limit of 1 or with an injected store", () => {
    expect(compose({ [PARALLEL_SESSION_LIMIT_ENV]: "1" }).workbenchSlotDeps).toBeUndefined();
    expect(compose({}, true).workbenchSlotDeps).toBeUndefined();
  });

  it("defaults to five Workbenches", () => {
    expect(compose({}).workbenchSlotDeps?.size).toBe(4);
  });

  it("serves each request with the Workbench it names and refuses one that is not open", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const named = (slot: string): ReturnType<typeof selectWorkbenchSlotDeps> =>
      selectWorkbenchSlotDeps(deps, request({ [WORKBENCH_SLOT_HEADER]: slot }));
    expect(named("2")).toEqual({ kind: "selected", deps: deps.workbenchSlotDeps?.get(2), slot: 2 });
    expect(named("0")).toEqual({ kind: "selected", deps, slot: 0 });
    expect(named("3")).toEqual({ kind: "unavailable", reason: "not-open" });
    expect(named("two")).toEqual({ kind: "unavailable", reason: "malformed" });
    expect(selectWorkbenchSlotDeps(deps, request({}))).toEqual({ kind: "selected", deps, slot: 0 });
  });

  it("never lets a run's capability pick a Workbench by naming one", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const selection = selectWorkbenchSlotDeps(
      deps,
      request({ authorization: "Bearer not-a-capability", [WORKBENCH_SLOT_HEADER]: "2" }),
    );
    // No Workbench minted this capability, so it reaches slot 0, whose authority refuses it.
    expect(selection).toEqual({ kind: "selected", deps, slot: 0 });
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
    const second = deps.workbenchSlotDeps?.get(2);
    second?.codingRuntimeSnapshotStore?.create(liveRun("run-in-slot-2"));
    deps.codingRuntimeSnapshotStore?.create(liveRun("run-in-slot-0"));
    // The run decides, not a header naming another Workbench.
    expect(
      selectWorkbenchSlotDeps(deps, request({ [WORKBENCH_SLOT_HEADER]: "1" }), "run-in-slot-2"),
    ).toEqual({ kind: "selected", deps: second, slot: 2 });
    expect(selectWorkbenchSlotDeps(deps, request({}), "run-in-slot-0")).toEqual({
      kind: "selected",
      deps,
      slot: 0,
    });
    // An unknown run falls back to the named Workbench.
    expect(
      selectWorkbenchSlotDeps(deps, request({ [WORKBENCH_SLOT_HEADER]: "1" }), "unknown"),
    ).toEqual({ kind: "selected", deps: deps.workbenchSlotDeps?.get(1), slot: 1 });
  });

  // Codex review of #4681: with the limit lowered to one there is no slot map, and a persisted run
  // of a closed Workbench was served by the first one instead of being refused.
  it("refuses a run whose Workbench a lowered limit closed, down to a limit of one", async () => {
    const uiDbPath = join(tmp("ui-workbench-slots-lowered-"), "keiko-ui.db");
    const wide = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" }, false, uiDbPath);
    wide.workbenchSlotDeps?.get(2)?.codingRuntimeSnapshotStore?.create(liveRun("run-in-slot-2"));
    wide.codingRuntimeSnapshotStore?.create(liveRun("run-in-slot-0"));
    await open.splice(open.indexOf(wide), 1)[0]?.dispose?.();
    for (const limit of ["2", "1"]) {
      const narrowed = compose({ [PARALLEL_SESSION_LIMIT_ENV]: limit }, false, uiDbPath);
      expect(selectWorkbenchSlotDeps(narrowed, request({}), "run-in-slot-2")).toEqual({
        kind: "unavailable",
        reason: "run-owner-closed",
      });
      expect(selectWorkbenchSlotDeps(narrowed, request({}), "run-in-slot-0")).toEqual({
        kind: "selected",
        deps: narrowed,
        slot: 0,
      });
      await open.splice(open.indexOf(narrowed), 1)[0]?.dispose?.();
    }
  });

  it("keeps one live run per Workbench and never shows a run to another Workbench", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "3" });
    const storeOf = (view: UiHandlerDeps | undefined): CodingRuntimeSnapshotStore => {
      const store = view?.codingRuntimeSnapshotStore;
      if (store === undefined) throw new Error("Workbench without a live-run store");
      return store;
    };
    const first = storeOf(deps.workbenchSlotDeps?.get(1));
    const second = storeOf(deps.workbenchSlotDeps?.get(2));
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
