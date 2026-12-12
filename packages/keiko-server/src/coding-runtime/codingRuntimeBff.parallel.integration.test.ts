/* eslint-disable @typescript-eslint/explicit-function-return-type -- Integration fixtures are contextually typed. */
// Parallel Coding Workbenches (owner decision 2026-12-12), through the assembled BFF: two
// Workbenches, each on its own workspace binding and its own qualified runtime, run overlapping
// tasks. Each run is minted for its own workspace only, dispatched to its own runtime only and read
// back through its own Workbench; stopping one leaves the other running. Every run's task stays held
// open (its runtime never answers) until it is stopped, so the overlap is deterministic.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import { buildCspHeader } from "../csp.js";
import type { UiHandlerDeps } from "../deps.js";
import { UI_HOST } from "../server.js";
import { createInMemoryUiStore } from "../store/index.js";
import { runMigrations } from "../store/schema.js";
import { startUiTestServer } from "../ui-test-server/_support.js";
import { createCodingRuntimeControlPlane } from "./codingRuntimeControlPlane.js";
import { createCodingRuntimeEvidenceAggregator } from "./codingRuntimeEvidenceAggregator.js";
import { createCodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import {
  createProductionCodingRuntimeHost,
  type CodingRuntimeTaskOutcome,
  type QualifiedProductionCodingRuntime,
} from "./productionCodingRuntimeHost.js";

const servers: Server[] = [];
const roots: string[] = [];
const databases: DatabaseSync[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
  for (const db of databases.splice(0)) db.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** One Workbench's runtime: it records what it was asked and holds every task until stopped. */
interface SlotRuntime {
  readonly runtime: QualifiedProductionCodingRuntime;
  readonly calls: string[];
}

/** The capability a run's sidecar presents; valid only while the run is live in its own runtime. */
function runCapability(runId: string): string {
  return `capability-${runId}`;
}

function slotRuntime(managedRoot: string): SlotRuntime {
  const calls: string[] = [];
  const completions = new Map<string, (outcome: CodingRuntimeTaskOutcome) => void>();
  const live = new Set<string>();
  const authenticate = (capability: string) => {
    const runId = [...live].find((candidate) => runCapability(candidate) === capability);
    return runId === undefined ? { ok: false } : { ok: true, binding: { runId } };
  };
  const runtime: QualifiedProductionCodingRuntime = {
    runtimeCapabilityAuthenticator: { authenticate },
    toolFacadeBridge: {
      resolve: () => ({
        requestDeadlineMs: 5_000,
        handle: ({ headers }) => {
          const bearer = headers.get("authorization")?.slice("Bearer ".length) ?? "";
          const outcome = authenticate(bearer);
          if (!outcome.ok) return Promise.resolve({ status: 401, body: "{}" });
          calls.push(`tool:${outcome.binding.runId}`);
          return Promise.resolve({ status: 200, body: JSON.stringify({ workspace: managedRoot }) });
        },
      }),
    },
    createManager: (onRuntimeEvent) => ({
      start: (request) => {
        calls.push(`ready:${request.runId}`);
        return { ok: true, runId: request.runId, status: "ready" };
      },
      issueApproval: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
      pause: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
      resume: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
      stop: (runId) => {
        calls.push(`reaped:${runId}`);
        live.delete(runId);
        completions.get(runId)?.("cancelled");
        onRuntimeEvent({
          schemaVersion: "1",
          eventId: `stopped-${runId}`,
          runId,
          occurredAt: "2026-12-12T00:00:00.000Z",
          kind: "runtime-stopped",
          runtimeSource: "codex-cli-adapter",
          modelSource: "chatgpt-codex-subscription-profile",
          effectiveMode: "governed-assist",
          health: "stopped",
        });
        return Promise.resolve({ ok: true, status: "stopped" });
      },
      takeover: () => Promise.resolve({ ok: true, status: "stopped" }),
      reconcile: () => Promise.resolve({ ok: true, status: "stopped" }),
      health: () => ({ status: "stopped" }),
      pendingApprovalReview: () => undefined,
      result: () => undefined,
    }),
    mintLaunch: {
      resolve: (input) => {
        // A Workbench's authority is minted for its own workspace binding only.
        if (input.workspaceRoot !== managedRoot) throw new Error("authority mint rejected");
        calls.push(`mint:${input.requestId}`);
        return launch(managedRoot);
      },
    },
    approvalAuthority: {
      issue: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
    },
    taskDispatcher: {
      dispatch: (request) => {
        calls.push(`dispatch:${request.runId}`);
        live.add(request.runId);
        const completion = new Promise<CodingRuntimeTaskOutcome>((resolve) => {
          completions.set(request.runId, resolve);
        });
        return Promise.resolve({ ok: true, completion });
      },
      abort: (request) => {
        calls.push(`aborted:${request.runId}`);
        completions.get(request.runId)?.("cancelled");
        return Promise.resolve(true);
      },
    },
    cancellationRegistry: { signalFor: () => undefined },
  };
  return { runtime, calls };
}

function workbenchDeps(
  db: DatabaseSync,
  slot: number,
  binding: { readonly repositoryRoot: string; readonly managedRoot: string },
  runtime: QualifiedProductionCodingRuntime,
): Partial<UiHandlerDeps> {
  const evidenceBodies = new Map<string, string>();
  const host = createProductionCodingRuntimeHost({ resolve: () => runtime });
  if (host === undefined) throw new Error("expected qualified runtime host");
  const control = createCodingRuntimeControlPlane({
    snapshots: createCodingRuntimeSnapshotStore(db, slot),
    evidence: createCodingRuntimeEvidenceAggregator({
      put: (id, body) => (evidenceBodies.set(id, body), id),
      get: (id) => evidenceBodies.get(id),
      list: () => [],
      delete: (id) => void evidenceBodies.delete(id),
    }),
    workspaceLifecycle: {
      getActive: () => ({
        instance: {
          workspaceId: `workspace-${String(slot)}`,
          repositoryRoot: binding.repositoryRoot,
        },
        binding: { activeRoot: binding.managedRoot },
      }),
    } as never,
    serverPrincipal: () => "local-operator",
    runtimeHost: host,
    workbenchSlot: slot,
  });
  return {
    codingRuntimeOrchestrator: control.orchestrator,
    codingRuntimeEventHub: control.eventHub,
    codingRuntimeHostQualified: control.runtimeHostQualified,
    codingRuntimeSnapshotStore: createCodingRuntimeSnapshotStore(db, slot),
    ...(control.runtimeCapabilityAuthenticator === undefined
      ? {}
      : { runtimeCapabilityAuthenticator: control.runtimeCapabilityAuthenticator }),
    ...(control.toolFacadeBridge === undefined
      ? {}
      : { toolFacadeBridge: control.toolFacadeBridge }),
  };
}

async function startTwoWorkbenches(): Promise<{
  readonly port: number;
  readonly cookie: string;
  readonly first: SlotRuntime;
  readonly second: SlotRuntime;
}> {
  const staticRoot = await mkdtemp(join(tmpdir(), "keiko-runtime-bff-parallel-"));
  roots.push(staticRoot);
  await writeFile(join(staticRoot, "index.html"), "<html></html>", "utf8");
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  runMigrations(db);
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("expected paired app session");
  const first = slotRuntime("/managed/workspace-a");
  const second = slotRuntime("/managed/workspace-b");
  const shared = { env: {}, store: createInMemoryUiStore(), codingAppSessionChannel: channel };
  const slot0 = {
    ...shared,
    ...workbenchDeps(
      db,
      0,
      { repositoryRoot: "/repository-a", managedRoot: "/managed/workspace-a" },
      first.runtime,
    ),
  } as UiHandlerDeps;
  const slot1 = {
    ...shared,
    ...workbenchDeps(
      db,
      1,
      { repositoryRoot: "/repository-b", managedRoot: "/managed/workspace-b" },
      second.runtime,
    ),
  } as UiHandlerDeps;
  const roster = (): readonly UiHandlerDeps[] => [slot0, slot1];
  Object.assign(slot1, { workbenchSlotRoster: roster });
  Object.assign(slot0, { workbenchSlotDeps: new Map([[1, slot1]]), workbenchSlotRoster: roster });
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: slot0,
  });
  servers.push(started.server);
  return {
    port: started.port,
    cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`,
    first,
    second,
  };
}

function runtimeUrl(port: number, path: string): string {
  return `http://${UI_HOST}:${String(port)}/api/coding-workbench/runtime${path}`;
}

function mutate(
  port: number,
  path: string,
  body: unknown,
  cookie: string,
  slot?: number,
): Promise<Response> {
  return fetch(runtimeUrl(port, path), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Keiko-CSRF": "1",
      Origin: `http://${UI_HOST}:${String(port)}`,
      cookie,
      ...(slot === undefined ? {} : { [WORKBENCH_SLOT_HEADER]: String(slot) }),
    },
    body: JSON.stringify(body),
  });
}

async function start(
  port: number,
  cookie: string,
  requestId: string,
  repositoryRoot: string,
  slot?: number,
): Promise<{ readonly runId: string; readonly state: string }> {
  const response = await mutate(
    port,
    "/runs",
    {
      requestId,
      taskIntent: "private task",
      requestedMode: "governed-assist",
      expectedWorkspace: { root: repositoryRoot },
    },
    cookie,
    slot,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { runId: string; state: string };
}

async function status(port: number, cookie: string, slot?: number): Promise<unknown> {
  const response = await fetch(runtimeUrl(port, "/status"), {
    headers: {
      cookie,
      ...(slot === undefined ? {} : { [WORKBENCH_SLOT_HEADER]: String(slot) }),
    },
  });
  expect(response.status).toBe(200);
  return response.json();
}

/** A run's sidecar calling its tool facade with its own capability, as the sandboxed runtime does. */
function toolCall(port: number, runId: string): Promise<Response> {
  return fetch(`http://${UI_HOST}:${String(port)}/api/coding-sidecar/tool`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${runCapability(runId)}`,
    },
    body: JSON.stringify({ action: "workspace-discover" }),
  });
}

/** One run's event stream, read as text until a frame the test waits for arrived. */
interface EventStream {
  readonly until: (needle: string) => Promise<string>;
  readonly close: () => Promise<void>;
}

async function openEvents(port: number, cookie: string, runId: string): Promise<EventStream> {
  const controller = new AbortController();
  const response = await fetch(runtimeUrl(port, `/runs/${runId}/events`), {
    headers: { cookie, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const body = response.body;
  if (body === null) throw new Error("expected an event stream body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return {
    until: async (needle) => {
      while (!text.includes(needle)) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`event stream ended before ${needle}`);
        text += decoder.decode(chunk.value, { stream: true });
      }
      return text;
    },
    close: async () => {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    },
  };
}

describe("parallel Coding Workbenches through the assembled BFF", () => {
  it("runs two overlapping tasks apart and stops one without touching the other", async () => {
    const { port, cookie, first, second } = await startTwoWorkbenches();

    const a = await start(port, cookie, "request-a", "/repository-a");
    const b = await start(port, cookie, "request-b", "/repository-b", 1);
    expect([a.state, b.state]).toEqual(["running", "running"]);
    expect(a.runId).not.toBe(b.runId);

    // Each runtime was asked for its own run only, minted for its own workspace.
    expect(first.calls).toEqual(["mint:request-a", `ready:${a.runId}`, `dispatch:${a.runId}`]);
    expect(second.calls).toEqual(["mint:request-b", `ready:${b.runId}`, `dispatch:${b.runId}`]);

    // Each Workbench reports its own live run.
    expect(await status(port, cookie)).toMatchObject({ runId: a.runId, state: "running" });
    expect(await status(port, cookie, 1)).toMatchObject({ runId: b.runId, state: "running" });

    // A run-scoped stop reaches the Workbench that owns the run, whatever the request names.
    const stopped = await mutate(port, `/runs/${a.runId}/stop`, { requestId: a.runId }, cookie, 1);
    expect(stopped.status).toBe(200);
    await expect(stopped.json()).resolves.toMatchObject({ runId: a.runId, state: "cancelled" });
    expect(first.calls.at(-1)).toBe(`reaped:${a.runId}`);
    expect(second.calls).not.toContain(`reaped:${b.runId}`);
    expect(second.calls).not.toContain(`aborted:${b.runId}`);
    expect(await status(port, cookie, 1)).toMatchObject({ runId: b.runId, state: "running" });

    // The second run ends on its own stop, in its own runtime.
    const secondStopped = await mutate(
      port,
      `/runs/${b.runId}/stop`,
      { requestId: b.runId },
      cookie,
    );
    expect(secondStopped.status).toBe(200);
    await expect(secondStopped.json()).resolves.toMatchObject({
      runId: b.runId,
      state: "cancelled",
    });
    expect(second.calls.at(-1)).toBe(`reaped:${b.runId}`);
    expect(first.calls.filter((call) => call.startsWith("reaped:"))).toEqual([`reaped:${a.runId}`]);
  });
  // Codex review of #4681: each Workbench's live channels -- its run's event stream and its run's
  // runtime capability -- stay its own; stopping one run leaves the other's stream and capability
  // working.
  it("keeps the other Workbench's event stream and runtime capability usable after a stop", async () => {
    const { port, cookie, first, second } = await startTwoWorkbenches();
    const a = await start(port, cookie, "request-a", "/repository-a");
    const b = await start(port, cookie, "request-b", "/repository-b", 1);
    const streamA = await openEvents(port, cookie, a.runId);
    const streamB = await openEvents(port, cookie, b.runId);
    try {
      // Each capability reaches its own Workbench's tool facade only.
      for (const runId of [a.runId, b.runId]) {
        const response = await toolCall(port, runId);
        expect(response.status).toBe(200);
      }
      expect(first.calls).toContain(`tool:${a.runId}`);
      expect(second.calls).toContain(`tool:${b.runId}`);
      expect(first.calls).not.toContain(`tool:${b.runId}`);
      expect(second.calls).not.toContain(`tool:${a.runId}`);

      const stopped = await mutate(port, `/runs/${a.runId}/stop`, { requestId: a.runId }, cookie);
      expect(stopped.status).toBe(200);
      await streamA.until("cancelled");

      // The stopped run's capability is gone; the other run's still works, in its own Workbench.
      expect((await toolCall(port, a.runId)).status).toBe(401);
      expect((await toolCall(port, b.runId)).status).toBe(200);
      expect(second.calls.filter((call) => call === `tool:${b.runId}`)).toHaveLength(2);

      // The other run's stream is still open and still delivers its own run's events.
      const secondStopped = await mutate(
        port,
        `/runs/${b.runId}/stop`,
        { requestId: b.runId },
        cookie,
      );
      expect(secondStopped.status).toBe(200);
      const framesB = await streamB.until("cancelled");
      expect(framesB).toContain(b.runId);
      expect(framesB).not.toContain(a.runId);
    } finally {
      await streamA.close();
      await streamB.close();
    }
  });
});

function launch(managedRoot: string) {
  return {
    recoveryHandle: "d".repeat(32),
    treeBindingId: "tree-binding",
    authorityEnvelopeDigest: "a".repeat(64),
    taskRef: "task-ref",
    adapterKind: "codex-cli" as const,
    runtimeSource: "codex-cli-adapter" as const,
    modelSource: "chatgpt-codex-subscription-profile" as const,
    effectiveMode: "governed-assist" as const,
    executablePath: "/managed/runtime",
    managedRoot,
    gatewayUrl: "http://127.0.0.1:4317",
    modelProfileId: "qualified-profile",
    args: [],
    inheritedEnvAllowlist: [],
    shutdownTimeoutMs: 1_000,
    startTimeoutMs: 1_000,
  };
}
