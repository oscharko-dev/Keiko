import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type {
  CodingWorkbenchMode,
  MemoryStatus,
  NormalizedResponse,
} from "@oscharko-dev/keiko-contracts";
import type {
  ConversationId,
  MemoryId,
  MemoryRecord,
  MemoryReviewerId,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import {
  createMemoryAuditDeleteCommitHandler,
  createMemoryAuditHandler,
  recordMemoryAudit,
} from "./memory-audit-handler.js";
import { buildMemoryCaptureDecisionAuditEvent } from "./memory-capture-projection.js";
import { handleForgetMemory, handleListMemories } from "./memory-handlers.js";
import type { ConversationMemoryRuntimeContext } from "./memory-conversation-context.js";
import { captureSalientFromTurn } from "./memory-salience.js";
import type { RouteContext } from "./routes.js";
import { createInMemoryUiStore } from "./store/index.js";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";

const SECRET_MARKER = "FAKE-JOURNAL-SECRET-PLACEHOLDER";
const SECRET_TURN = `The deployment login uses password=${SECRET_MARKER}.`;

interface RecentCaptureWire {
  readonly outcome: "captured" | "proposed" | "auto-accepted" | "rejected" | "forgotten";
  readonly scope: { readonly kind: string };
  readonly mode: CodingWorkbenchMode;
  readonly provenance: { readonly initiatorSurface: string; readonly sourceKind: string };
  readonly reason: string;
  readonly memoryId?: string;
  readonly bodyExcerpt?: string;
  readonly currentStatus?: MemoryStatus;
}

const temporaryDirectories: string[] = [];
const activeVaults: MemoryVaultStore[] = [];

afterEach(() => {
  for (const vault of activeVaults.splice(0)) vault.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fakeModel(content: string): ModelPort {
  return {
    call(request): Promise<NormalizedResponse> {
      return Promise.resolve({
        modelId: request.modelId,
        content,
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "capture-projection-journey",
          promptTokens: 4,
          completionTokens: 2,
          latencyMs: 1,
          costClass: "low",
        },
      });
    },
  };
}

function modelFact(body: string): string {
  return JSON.stringify([
    {
      about: "self",
      body,
      evidence: body,
      type: "fact",
    },
  ]);
}

function context(): ConversationMemoryRuntimeContext {
  return {
    userId: "local-operator" as UserId,
    workspaceId: "workspace-a" as WorkspaceId,
    projectId: "project-a" as ProjectId,
    conversationId: "conversation-a" as ConversationId,
  };
}

function makeRequest(content: string): {
  readonly content: string;
  readonly memory: { readonly enabled: boolean };
} {
  return { content, memory: { enabled: true } };
}

function makeRouteContext(path: string, payload: unknown, id?: string): RouteContext {
  return {
    correlationId: undefined,
    req: Readable.from([Buffer.from(JSON.stringify(payload))]) as unknown as IncomingMessage,
    res: { socket: new Socket() } as unknown as RouteContext["res"],
    params: id === undefined ? {} : { id },
    url: new URL(`http://127.0.0.1${path}`),
  };
}

function makeVault(
  evidenceStore: ReturnType<typeof createInMemoryEvidenceStore>,
): MemoryVaultStore {
  const memoryDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-capture-projection-"));
  temporaryDirectories.push(memoryDir);
  const redactString = (value: string): string => value;
  const postCommitAudit = createMemoryAuditHandler({ evidenceStore, redactString });
  const vault = createMemoryVault({
    memoryDir,
    redactString,
    onMemoryEvent: (event) => {
      if (event.kind !== "memory:deleted" && event.kind !== "memory:tombstoned") {
        postCommitAudit(event);
      }
    },
    onDeleteEventsBeforeCommit: createMemoryAuditDeleteCommitHandler({
      evidenceStore,
      redactString,
    }),
  });
  activeVaults.push(vault);
  return vault;
}

// The explicitly configured Ask for approval ceiling refuses routine private capture.
function depsFor(
  vault: MemoryVaultStore,
  evidenceStore: ReturnType<typeof createInMemoryEvidenceStore>,
  mode: CodingWorkbenchMode,
  modelOutput: string,
): UiHandlerDeps {
  const ctx = context();
  return {
    config: undefined,
    configPresent: false,
    evidenceStore,
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => fakeModel(modelOutput),
    store: withMemoryAllowed(createInMemoryUiStore()),
    memoryVault: vault,
    memoryAuthorization: {
      reviewerId: "local-operator" as MemoryReviewerId,
      authorizedScopes: () => [
        { kind: "project", projectId: ctx.projectId },
        { kind: "user", userId: ctx.userId },
      ],
    },
    codingRuntimeDeploymentCeiling: mode,
  };
}

function recentCaptures(deps: UiHandlerDeps, since: number): readonly RecentCaptureWire[] {
  const result = handleListMemories(
    makeRouteContext(`/api/memory?since=${String(since)}&order=desc`, {}),
    deps,
  );
  expect(result.status).toBe(200);
  return (result.body as { readonly captures: readonly RecentCaptureWire[] }).captures;
}

function seedLegacyProposal(
  vault: MemoryVaultStore,
  evidenceStore: ReturnType<typeof createInMemoryEvidenceStore>,
  body: string,
  surface: "desktop" | "voice",
): MemoryRecord {
  const record = vault.insertMemory({
    id: "legacy-proposal" as MemoryId,
    schemaVersion: "1",
    scope: { kind: "user", userId: context().userId },
    type: "semantic-fact",
    body,
    status: "proposed",
    pinned: false,
    tags: [],
    provenance: {
      sourceKind: "system-default",
      capturedAt: 1,
      confidence: 0.85,
      sensitivity: "public",
    },
    validity: { validFrom: 1 },
    createdAt: 1,
    updatedAt: 1,
  });
  recordMemoryAudit(
    { evidenceStore, redactString: (value) => value },
    buildMemoryCaptureDecisionAuditEvent({
      eventId: "legacy-proposal-decision",
      occurredAt: 1,
      outcome: "proposed",
      scope: record.scope,
      mode: "governed-assist",
      initiatorSurface: surface === "voice" ? "voice" : "conversation-center",
      sourceKind: "system-default",
      memoryId: record.id,
      reason: "operator-requires-approval",
    }),
  );
  return record;
}

describe("recent memory capture journey", () => {
  it("projects mode decisions, refuses secrets, and never resurrects a forgotten capture", async () => {
    const evidenceStore = createInMemoryEvidenceStore();
    const vault = makeVault(evidenceStore);
    const ctx = context();
    const since = 0;
    const withheldText = "I follow a two-week release cadence.";
    const acceptedText = "I use deterministic deployment windows.";
    const governed = depsFor(vault, evidenceStore, "governed-assist", modelFact(withheldText));
    const supervised = depsFor(
      vault,
      evidenceStore,
      "supervised-coding",
      modelFact("This output must not be reached for a refused turn."),
    );
    const autonomous = depsFor(
      vault,
      evidenceStore,
      "autonomous-delivery",
      modelFact(acceptedText),
    );
    const capture = (
      deps: UiHandlerDeps,
      body: string,
    ): ReturnType<typeof captureSalientFromTurn> =>
      captureSalientFromTurn(deps, makeRequest(body), ctx, "gpt-test", "ok");
    await capture(governed, withheldText);
    await capture(autonomous, acceptedText);
    await capture(supervised, SECRET_TURN);

    const initial = recentCaptures(autonomous, since);
    expect(initial.map(({ outcome, mode }) => [outcome, mode])).toEqual([
      ["rejected", "supervised-coding"],
      ["auto-accepted", "autonomous-delivery"],
      ["rejected", "governed-assist"],
    ]);
    expect(initial.map((capture) => capture.scope.kind)).toEqual(["user", "user", "user"]);
    expect(
      initial.every(
        (capture) =>
          capture.provenance.initiatorSurface === "conversation-center" &&
          capture.provenance.sourceKind === "system-default" &&
          capture.reason.length > 0,
      ),
    ).toBe(true);
    for (const rejected of initial.filter((entry) => entry.outcome === "rejected")) {
      expect(rejected).not.toHaveProperty("memoryId");
      expect(rejected).not.toHaveProperty("bodyExcerpt");
    }
    expect(JSON.stringify(initial)).not.toContain(SECRET_MARKER);
    expect(initial[2]?.reason).toBe("operator-restriction");

    const acceptedId = initial.find((entry) => entry.outcome === "auto-accepted")?.memoryId;
    if (acceptedId === undefined) throw new Error("expected an accepted record to forget");
    const forgotten = await handleForgetMemory(
      makeRouteContext(`/api/memory/${acceptedId}/forget`, { acknowledged: true }, acceptedId),
      governed,
    );
    expect(forgotten.status).toBe(200);

    const afterForget = recentCaptures(autonomous, since);
    expect(afterForget.map((entry) => entry.outcome)).toEqual([
      "forgotten",
      "rejected",
      "rejected",
    ]);
    expect(afterForget[0]).not.toHaveProperty("bodyExcerpt");
    expect(await capture(autonomous, acceptedText)).toContainEqual({
      kind: "rejected",
      reason: "suppressed-by-forget",
    });
    expect(vault.listMemoriesAcrossScopes(vault.listMemoryScopes())).toEqual([]);
  });

  it.each(["desktop", "voice"] as const)(
    "keeps a legacy proposal when the same fact is learned in a new %s turn",
    async (surface) => {
      const evidence = createInMemoryEvidenceStore();
      const vault = makeVault(evidence);
      const ctx = context();
      const body = "I review release notes every Friday.";
      const original = seedLegacyProposal(vault, evidence, body, surface);
      const autonomous = depsFor(vault, evidence, "autonomous-delivery", modelFact(body));
      expect(recentCaptures(autonomous, 0)).toMatchObject([
        { memoryId: original.id, outcome: "proposed", currentStatus: "proposed" },
      ]);
      await captureSalientFromTurn(autonomous, makeRequest(body), ctx, "gpt-test", "ok", surface);
      const after = recentCaptures(autonomous, 0);
      expect(after).toMatchObject([
        { outcome: "auto-accepted", currentStatus: "accepted" },
        { memoryId: original.id, outcome: "proposed", currentStatus: "proposed" },
      ]);
      expect(after[0]?.memoryId).toBeDefined();
      expect(after[0]?.memoryId).not.toBe(original.id);
      expect(vault.getMemory(original.id)).toEqual(original);
    },
  );
});

// #2550: the realtime-voice turn learns exactly as the desktop text turn does — same mode
// branching, same hard denials, same novelty gate — but is distinguishable in the Journal via the
// "voice" initiatorSurface tag. This is the voice-passive-capture journey the AC demands.
describe("voice-passive-capture journey", () => {
  it("attributes a voice turn to the voice surface, mode-branches, refuses secrets, and absorbs a repeat", async () => {
    const evidenceStore = createInMemoryEvidenceStore();
    const vault = makeVault(evidenceStore);
    const ctx = context();
    const since = 0;
    const governed = depsFor(
      vault,
      evidenceStore,
      "governed-assist",
      modelFact("I prefer stand-ups at 9am."),
    );
    const supervised = depsFor(
      vault,
      evidenceStore,
      "supervised-coding",
      modelFact("This output must not be reached for a refused turn."),
    );
    const autonomous = depsFor(
      vault,
      evidenceStore,
      "autonomous-delivery",
      modelFact("My timezone is UTC+1."),
    );

    await captureSalientFromTurn(
      governed,
      makeRequest("I prefer stand-ups at 9am."),
      ctx,
      "gpt-test",
      "ok",
      "voice",
    );
    await captureSalientFromTurn(
      autonomous,
      makeRequest("My timezone is UTC+1."),
      ctx,
      "gpt-test",
      "ok",
      "voice",
    );
    await captureSalientFromTurn(
      supervised,
      makeRequest(SECRET_TURN),
      ctx,
      "gpt-test",
      "ok",
      "voice",
    );

    const captured = recentCaptures(autonomous, since);
    expect(captured.map(({ outcome, mode }) => [outcome, mode])).toEqual([
      ["rejected", "supervised-coding"],
      ["auto-accepted", "autonomous-delivery"],
      ["rejected", "governed-assist"],
    ]);
    // Every voice-originated decision (captured or refused) carries the "voice" surface tag —
    // never the desktop "conversation-center" tag — so the Journal can tell them apart.
    expect(captured.every((capture) => capture.provenance.initiatorSurface === "voice")).toBe(true);
    expect(JSON.stringify(captured)).not.toContain(SECRET_MARKER);
    expect(captured[2]?.reason).toBe("operator-restriction");
    expect(captured[2]).not.toHaveProperty("memoryId");

    // A second, identical voice turn is absorbed by the novelty gate: the Journal count for the
    // autonomous-delivery fact does not double.
    await captureSalientFromTurn(
      autonomous,
      makeRequest("My timezone is UTC+1."),
      ctx,
      "gpt-test",
      "ok",
      "voice",
    );
    const afterRepeat = recentCaptures(autonomous, since);
    expect(afterRepeat).toHaveLength(captured.length);
    expect(afterRepeat.filter((capture) => capture.outcome === "auto-accepted")).toHaveLength(1);

    // The pre-existing desktop path is unaffected: an equivalent desktop-surface turn still tags
    // "conversation-center", proving the two surfaces stay distinguishable in both directions.
    const autonomousDesktop = depsFor(
      vault,
      evidenceStore,
      "autonomous-delivery",
      modelFact("I want a status bar in the desktop client."),
    );
    await captureSalientFromTurn(
      autonomousDesktop,
      makeRequest("I want a status bar in the desktop client."),
      ctx,
      "gpt-test",
      "ok",
    );
    const withDesktop = recentCaptures(autonomous, since);
    const desktopDecision = withDesktop.find(
      (capture) => capture.provenance.initiatorSurface === "conversation-center",
    );
    expect(desktopDecision).toBeDefined();
  });
});

describe("refused turn in the Journal", () => {
  it("shows a refused turn beside private memories under the default authorization", async () => {
    const evidenceStore = createInMemoryEvidenceStore();
    const vault = makeVault(evidenceStore);
    const { memoryAuthorization: _authorization, ...unscoped } = depsFor(
      vault,
      evidenceStore,
      "autonomous-delivery",
      modelFact("I use deterministic deployment windows."),
    );
    const deps: UiHandlerDeps = unscoped;
    const ctx = context();
    const since = Date.now() - 1_000;

    await captureSalientFromTurn(
      deps,
      makeRequest("I use deterministic deployment windows."),
      ctx,
      "gpt-test",
      "ok",
    );
    await captureSalientFromTurn(deps, makeRequest(SECRET_TURN), ctx, "gpt-test", "ok");

    // Only the person's private scope holds memory, so only that scope is listed by default.
    expect(vault.listMemoryScopes().map((scope) => scope.kind)).toEqual(["user"]);
    const captures = recentCaptures(deps, since);
    expect(captures.map(({ outcome, scope }) => [outcome, scope.kind])).toEqual([
      ["rejected", "user"],
      ["auto-accepted", "user"],
    ]);
    expect(captures[0]).not.toHaveProperty("bodyExcerpt");
    expect(JSON.stringify(captures)).not.toContain(SECRET_MARKER);
  });
});
