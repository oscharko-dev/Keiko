import { mkdtempSync, realpathSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PARALLEL_SESSION_LIMIT_ENV,
  WORKBENCH_SLOT_HEADER,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import { buildCspHeader } from "./csp.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import { UI_HOST } from "./server.js";
import { startUiTestServer } from "./ui-test-server/_support.js";
import { createInMemoryUiStore } from "./store/db.js";
import { selectWorkbenchSlotDeps } from "./workbench-slots.js";

// Owner decision 2026-12-12: up to the parallel-session limit of Coding Workbenches, each today's
// Workbench again. These tests compose the real BFF graph and check that every further Workbench
// owns its own run services while sharing what the person's browser and the process own once.

const open: UiHandlerDeps[] = [];

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function compose(env: Record<string, string>, injectedStore = false): UiHandlerDeps {
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: tmp("ev-workbench-slots-"),
    env,
    ...(injectedStore
      ? { store: createInMemoryUiStore() }
      : { uiDbPath: join(tmp("ui-workbench-slots-"), "keiko-ui.db") }),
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

  it("shares the process-wide services instead of copying them", () => {
    const deps = compose({ [PARALLEL_SESSION_LIMIT_ENV]: "2" });
    const slot = deps.workbenchSlotDeps?.get(1);
    expect(slot).toBeDefined();
    expect(slot?.runtimeMutationLease).toBe(deps.runtimeMutationLease);
    expect(slot?.gatewayConfig).toBe(deps.gatewayConfig);
    expect(slot?.codingWorkbenchEvidenceStore).toBe(deps.codingWorkbenchEvidenceStore);
    expect(slot?.workspaceProvisioning).toBe(deps.workspaceProvisioning);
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
    expect(named("3")).toEqual({ kind: "unavailable" });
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
      const refused = await health("2");
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "WORKBENCH_SLOT_UNAVAILABLE" } });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
