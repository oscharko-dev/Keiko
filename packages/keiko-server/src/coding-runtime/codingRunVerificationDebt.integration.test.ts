import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import { describe, expect, it, vi } from "vitest";
import { buildCspHeader } from "../csp.js";
import { buildUiHandlerDeps } from "../deps.js";
import { UI_HOST } from "../server.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { closeUiTestServer, startUiTestServer } from "../ui-test-server/_support.js";
import * as runtimeControl from "./codingRuntimeControlPlane.js";
import type { CodingRuntimeOrchestrator } from "./codingRuntimeOrchestrator.js";
import type { CodingRuntimeManager, CodingRuntimeRunResult } from "./codingRuntimeManager.js";
import { codingVerificationTargetDigest } from "./productionManagedWorktreeTools.js";
import type { CodingRuntimeTaskOutcome } from "./productionCodingRuntimeHost.js";

const output = { byteCount: 0, lineCount: 0, sha256: "a".repeat(64), truncated: false };

function unexpectedManagerOperation(): never {
  throw new Error("Unexpected operation in the verification handoff fixture");
}

function fixtureManager(): CodingRuntimeManager {
  const results = new Map<string, CodingRuntimeRunResult["status"]>();
  return {
    start: ({ runId }) => ({ ok: true, runId, status: "ready" }),
    stop: (runId, status = "cancelled") => {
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
    result: (runId) => {
      const status = results.get(runId);
      return status === undefined ? undefined : { status, exitCode: null, output, error: output };
    },
  };
}

interface ActorRun {
  readonly actor: CodingRuntimeOrchestrator;
  readonly complete: PromiseWithResolvers<CodingRuntimeTaskOutcome>;
}

function fixtureRuntimeHost(
  register: (runId: string, complete: ActorRun["complete"]) => void,
): runtimeControl.CodingRuntimeHost {
  return {
    createManager: fixtureManager,
    launchResolver: {
      resolve: () => ({
        taskRef: "verification-fixture",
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
      dispatch: ({ runId, origin }) => {
        if (origin === "verification-continuation") return Promise.resolve({ ok: false });
        const complete = Promise.withResolvers<CodingRuntimeTaskOutcome>();
        register(runId, complete);
        return Promise.resolve({ ok: true, completion: complete.promise });
      },
    },
  };
}

function observeProductionActors(runs: Map<string, ActorRun>): () => void {
  const create = runtimeControl.createCodingRuntimeControlPlane;
  const spy = vi
    .spyOn(runtimeControl, "createCodingRuntimeControlPlane")
    .mockImplementation((input) => {
      // Keep the production Workbench graph and actor creation. Supply just the deterministic runtime
      // adapter at the end of those ports so starting a fixture does not launch a native process.
      let actor: CodingRuntimeOrchestrator | undefined;
      const runtimeHost = fixtureRuntimeHost((runId, complete) => {
        if (actor === undefined) throw new Error("The run did not have an owner");
        runs.set(runId, { actor, complete });
      });
      const plane = create({ ...input, runtimeHost });
      actor = plane.orchestrator;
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
  readonly start: (id: string, conversationId?: string) => Promise<Started>;
  readonly settle: (run: Started) => Promise<CodingWorkbenchRuntimeSnapshot>;
}

async function runThroughWorkbench(
  probe: (scenario: VerificationScenario) => Promise<void>,
): Promise<void> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "keiko-verification-handoff-")));
  const root = mkdtempSync(join(directory, "workspace-"));
  const actors = new Map<string, ActorRun>();
  const restore = observeProductionActors(actors);
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    env: { PATH: process.env.PATH ?? "", KEIKO_PARALLEL_SESSION_LIMIT: "2" },
    evidenceDir: join(directory, "evidence"),
    uiDbPath: join(directory, "keiko-ui.db"),
    codingRuntimeServerPrincipal: () => "verification-fixture-operator",
  });
  try {
    deps.store.createProject(root);
    expect(deps.workspaceLifecycle?.selectFolder?.({ root, requestedBy: "test" })).toBeDefined();
    const browser = createPairedBrowserFixture();
    const { server, port } = await startUiTestServer({
      staticRoot: root,
      csp: buildCspHeader([]),
      handlerDeps: { ...deps, codingAppSessionChannel: browser.channel },
    });
    const url = `http://${UI_HOST}:${String(port)}/api/coding-workbench/runtime/runs`;
    try {
      await probe({
        start: async (id, conversationId): Promise<Started> => {
          const response = await browser.fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
            body: JSON.stringify({
              requestId: id,
              taskIntent: "Check the fixture task",
              requestedMode: "supervised-coding",
              expectedWorkspace: { root },
              conversationId,
            }),
          });
          const snapshot = (await response.json()) as CodingWorkbenchRuntimeSnapshot;
          expect({ status: response.status, snapshot }).toMatchObject({
            status: 200,
            snapshot: { state: "running" },
          });
          const runId = snapshot.runId;
          const run = runId === undefined ? undefined : actors.get(runId);
          if (runId === undefined || run === undefined)
            throw new Error("Expected a dispatched run");
          return { runId, ...run };
        },
        settle: async ({ runId, complete }): Promise<CodingWorkbenchRuntimeSnapshot> => {
          complete.resolve("succeeded");
          await vi.waitFor(() => {
            expect(deps.codingRuntimeSnapshotStore?.get(runId)?.terminalAt).toBeDefined();
          });
          const response = await browser.fetch(`${url}/${runId}`);
          expect(response.status).toBe(200);
          return (await response.json()) as CodingWorkbenchRuntimeSnapshot;
        },
      });
    } finally {
      await closeUiTestServer(server);
    }
  } finally {
    restore();
    await deps.dispose?.();
    rmSync(directory, { recursive: true, force: true });
  }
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

const checks = [
  ["failed follow-up", true, "failed", "failed"],
  ["passing follow-up", true, "passed", "succeeded"],
  ["failed check in a new task", false, "failed", "succeeded"],
] as const;

describe("verification debt across Workbench run actors", () => {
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
        const task = first.actor.getHistory()?.forRun(first.runId)?.id;
        if (task === undefined) throw new Error("Expected the fixture's Coding History task");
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
