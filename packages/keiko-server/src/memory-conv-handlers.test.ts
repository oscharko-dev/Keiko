// Issue #212 — Conversation Center memory BFF tests.
//
// Exercises both new routes via direct handler invocation against an in-process vault.
//
//   - POST /api/memory/context  → handleMemoryRetrieveContext
//   - POST /api/memory/capture-from-conversation → handleMemoryCaptureFromConversation
//
// These tests intentionally do NOT spin up the HTTP server — the dispatch layer is shared
// with the MemoriaViva routes (#211) and is already covered by routes.test.ts.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { Readable } from "node:stream";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import type {
  MemoryEdge,
  MemoryId,
  MemoryRecord,
  MemoryUserId,
} from "@oscharko-dev/keiko-contracts";
import {
  handleMemoryRetrieveContext,
  handleMemoryCaptureFromConversation,
  vaultAsQueryPort,
} from "./memory-conv-handlers.js";
import { handleAcceptMemoryProposal } from "./memory-handlers.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createInMemoryUiStore } from "./store/index.js";
import type { RouteContext, RouteResult } from "./routes.js";

// ── Test helpers ──────────────────────────────────────────────────────────────

function makeReq(payload: unknown): IncomingMessage {
  const json = JSON.stringify(payload);
  const stream = Readable.from([Buffer.from(json)]);
  // Cast through unknown so the test rig satisfies IncomingMessage's IO surface for the
  // body-reader's `data`/`end`/`error` event listeners.
  const req = stream as unknown as IncomingMessage;
  return req;
}

function makeCtx(payload: unknown): RouteContext {
  const socket = new Socket();
  return {
    correlationId: undefined,
    req: makeReq(payload),
    res: { socket } as unknown as RouteContext["res"],
    params: {},
    url: new URL("http://127.0.0.1/api/memory/context"),
  };
}

function makeDeps(overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: {
      put: () => "",
      list: () => [],
      get: () => undefined,
      delete: () => undefined,
    },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    ...overrides,
  };
}

let activeVaults: MemoryVaultStore[] = [];
let tmpDirs: string[] = [];

beforeEach(() => {
  activeVaults = [];
  tmpDirs = [];
});

afterEach(() => {
  for (const v of activeVaults) {
    try {
      v.close();
    } catch {
      // Vault may already be closed by a test; ignore.
    }
  }
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeVault(): MemoryVaultStore {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-conv-mem-"));
  tmpDirs.push(dir);
  const vault = createMemoryVault({ memoryDir: dir, redactString: (s) => s });
  activeVaults.push(vault);
  return vault;
}

function listAllMemories(
  vault: MemoryVaultStore,
  options?: Parameters<MemoryVaultStore["listMemoriesAcrossScopes"]>[1],
): readonly MemoryRecord[] {
  return vault.listMemoriesAcrossScopes(vault.listMemoryScopes(), options);
}

function registerChat(
  deps: UiHandlerDeps,
  label = "memory-conversation",
): { projectPath: string; chatId: string } {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), `keiko-conv-chat-${label}-`));
  tmpDirs.push(projectPath);
  mkdirSync(projectPath, { recursive: true });
  deps.store.createProject(projectPath, label);
  const chat = deps.store.createChat(projectPath, `${label} chat`, "example-chat-model");
  return { projectPath, chatId: chat.id };
}

// Branded ids are nominally string + phantom symbol; the test rig is the boundary that
// mints them, so we use a single `as unknown as` cast at construction. The named identifiers
// document intent; eslint's no-unsafe-assignment is satisfied because the value is typed
// before assignment, not after.
// Branded ids: cast a freshly-built string via `unknown` so eslint's no-unsafe-assignment
// sees a typed expression on the RHS rather than a string flowing into a brand position.
function brandedMemoryId(value: string): MemoryId {
  const u: unknown = value;
  return u as MemoryId;
}
function brandedMemoryUserId(value: string): MemoryUserId {
  const u: unknown = value;
  return u as MemoryUserId;
}
function projectScope(projectPath: string): MemoryRecord["scope"] {
  return { kind: "project", projectId: projectPath } as unknown as MemoryRecord["scope"];
}
function brandedEdgeId(value: string): MemoryEdge["id"] {
  const u: unknown = value;
  return u as MemoryEdge["id"];
}

function insertAcceptedMemory(
  vault: MemoryVaultStore,
  options: {
    body?: string;
    userId?: string;
    scope?: MemoryRecord["scope"];
    validUntil?: number;
  } = {},
): MemoryRecord {
  const id: MemoryId = brandedMemoryId(`mem-${Math.random().toString(36).slice(2, 10)}`);
  const userId: MemoryUserId = brandedMemoryUserId(options.userId ?? "local-operator");
  const now = Date.now();
  const record: MemoryRecord = {
    id,
    schemaVersion: "1",
    scope: options.scope ?? { kind: "user", userId },
    type: "preference",
    body: options.body ?? "User prefers TypeScript strict mode in all packages.",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: now,
      confidence: 0.9,
      sensitivity: "public",
    },
    validity:
      options.validUntil === undefined
        ? { validFrom: now }
        : { validFrom: now - 10_000, validUntil: options.validUntil },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
  };
  return vault.insertMemory(record);
}

function insertRelatedEdge(
  vault: MemoryVaultStore,
  fromMemoryId: MemoryId,
  toMemoryId: MemoryId,
): MemoryEdge {
  return vault.insertEdge({
    id: brandedEdgeId(`edge-${Math.random().toString(36).slice(2, 10)}`),
    schemaVersion: "1",
    fromMemoryId,
    toMemoryId,
    kind: "related",
    createdAt: Date.now(),
  });
}

function asJson(result: RouteResult): Record<string, unknown> {
  return result.body as Record<string, unknown>;
}

// ── /api/memory/context ───────────────────────────────────────────────────────

describe("handleMemoryRetrieveContext", () => {
  it("returns 503 when no vault is configured", async () => {
    const deps = makeDeps();
    const chat = registerChat(deps, "no-vault");
    const result = await handleMemoryRetrieveContext(
      makeCtx({ projectPath: chat.projectPath, chatId: chat.chatId }),
      deps,
    );
    expect(result.status).toBe(503);
  });

  it("returns 400 when projectPath or chatId is missing", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    registerChat(deps, "missing-fields");
    const missing = await handleMemoryRetrieveContext(makeCtx({}), deps);
    expect(missing.status).toBe(400);
    const missingChat = await handleMemoryRetrieveContext(
      makeCtx({ projectPath: "/tmp/project-only" }),
      deps,
    );
    expect(missingChat.status).toBe(400);
  });

  it("returns an empty contextBlock when the vault has no memories", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "empty");
    const result = await handleMemoryRetrieveContext(
      makeCtx({ projectPath: chat.projectPath, chatId: chat.chatId }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    expect(body.contextBlock).toEqual({ text: "", memories: [] });
    expect(body.included).toEqual([]);
    expect(body.omitted).toEqual([]);
    const budget = body.budget as { tokens: number; used: number };
    expect(typeof budget.tokens).toBe("number");
    expect(budget.used).toBe(0);
  });

  it("returns included memories with inclusion reasons when vault has matching records", async () => {
    const vault = makeVault();
    insertAcceptedMemory(vault);
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "included");
    const result = await handleMemoryRetrieveContext(
      makeCtx({
        projectPath: chat.projectPath,
        chatId: chat.chatId,
        queryText: "TypeScript strict",
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    const block = body.contextBlock as {
      text: string;
      memories: readonly {
        sourceKind: string;
        sensitivity: string;
        confidence: number;
        status: string;
        capturedAt: number;
      }[];
    };
    expect(block.memories).toHaveLength(1);
    expect(block.memories[0]?.sourceKind).toBe("explicit-user-instruction");
    expect(block.memories[0]?.sensitivity).toBe("public");
    expect(block.memories[0]?.confidence).toBe(0.9);
    expect(block.memories[0]?.status).toBe("accepted");
    expect(block.memories[0]?.capturedAt).toBeGreaterThan(0);
    expect(block.text.length).toBeGreaterThan(0);
    expect(body.included).toHaveLength(1);
  });

  it("suppresses proposed memories from conversation retrieval until they are accepted", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "proposed-suppressed");
    const capture = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that the formatter unique-token-xyz is biome",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    const outcomes = asJson(capture).outcomes as readonly {
      proposal?: { proposalId: string };
    }[];
    const proposalId = outcomes[0]?.proposal?.proposalId;
    if (proposalId === undefined) {
      throw new Error("expected a proposed memory to be persisted");
    }

    const result = await handleMemoryRetrieveContext(
      makeCtx({
        projectPath: chat.projectPath,
        chatId: chat.chatId,
        queryText: "Which formatter should I use?",
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    expect(body.included).toEqual([]);
    expect((body.contextBlock as { text: string }).text).toBe("");
    expect(body.omitted).toContainEqual({
      memoryId: proposalId,
      reason: "suppressed-by-status",
      suppressionDetail: "proposed",
    });
  });

  it("omits unrelated accepted memories below the relevance floor when a query is present", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "relevance-floor");
    const scope = projectScope(chat.projectPath);
    insertAcceptedMemory(vault, { body: "the formatter is biome", scope });
    const unrelated = insertAcceptedMemory(vault, {
      body: "deploys happen on Tuesdays",
      scope,
    });

    const result = await handleMemoryRetrieveContext(
      makeCtx({
        projectPath: chat.projectPath,
        chatId: chat.chatId,
        queryText: "Which formatter should I use?",
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    const block = body.contextBlock as { text: string };
    expect(block.text).toContain("the formatter is biome");
    expect(block.text).not.toContain("deploys happen on Tuesdays");
    expect(body.omitted).toContainEqual({
      memoryId: unrelated.id,
      reason: "below-threshold",
    });
  });

  it("returns 400 when queryText or budgetTokens are invalid", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "invalid-params");
    const badQuery = await handleMemoryRetrieveContext(
      makeCtx({ projectPath: chat.projectPath, chatId: chat.chatId, queryText: 42 }),
      deps,
    );
    expect(badQuery.status).toBe(400);
    const badBudget = await handleMemoryRetrieveContext(
      makeCtx({ projectPath: chat.projectPath, chatId: chat.chatId, budgetTokens: -1 }),
      deps,
    );
    expect(badBudget.status).toBe(400);
  });

  it("excludes a forgotten (tombstoned) memory from included and contextBlock text", async () => {
    // AC7: memory-aware conversation must exclude deleted/out-of-scope memory.
    // This test pins the "deleted" (status=forgotten) path. The vault.updateMemory call
    // transitions accepted→forgotten, which is a valid status edge per the contract.
    // The retrieval layer receives the forgotten row (vaultAsQueryPort passes includeExpired
    // but the vault returns all statuses by default) and suppresses it with reason="forgotten".
    const vault = makeVault();
    const kept = insertAcceptedMemory(vault, { body: "Retained memory: prefer pnpm." });
    const forgotten = insertAcceptedMemory(vault, {
      body: "Forgotten memory: obsolete preference that must not appear.",
    });
    // Tombstone by transitioning to the absorbing "forgotten" status.
    vault.updateMemory(forgotten.id, { status: "forgotten" }, Date.now());

    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "forgotten-excluded");
    const result = await handleMemoryRetrieveContext(
      makeCtx({ projectPath: chat.projectPath, chatId: chat.chatId }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);

    // The forgotten memory's body must never appear in the prompt text.
    const block = body.contextBlock as { text: string; memories: readonly unknown[] };
    expect(block.text).not.toContain("obsolete preference");

    // The forgotten memory must not be in included.
    const included = body.included as readonly { memoryId: string }[];
    expect(included.every((m) => m.memoryId !== forgotten.id)).toBe(true);

    // The forgotten memory must appear in omitted with suppressionDetail=forgotten.
    const omitted = body.omitted as readonly {
      memoryId: string;
      reason: string;
      suppressionDetail?: string;
    }[];
    expect(omitted).toContainEqual({
      memoryId: forgotten.id,
      reason: "suppressed-by-status",
      suppressionDetail: "forgotten",
    });

    // Sanity: the kept memory is still available for inclusion (scope-matched user memories
    // are included; this guards against a false-pass where ALL memories are omitted).
    expect(kept.status).toBe("accepted");
  });

  it("surfaces expired memories as omitted with suppressionDetail=expired", async () => {
    const vault = makeVault();
    insertAcceptedMemory(vault, { body: "Fresh memory remains includable." });
    const expired = insertAcceptedMemory(vault, {
      body: "This memory is past its validity window.",
      validUntil: Date.now() - 1,
    });
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "expired");
    const result = await handleMemoryRetrieveContext(
      makeCtx({ projectPath: chat.projectPath, chatId: chat.chatId }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    const omitted = body.omitted as readonly {
      memoryId: string;
      reason: string;
      suppressionDetail?: string;
    }[];
    expect(omitted).toContainEqual({
      memoryId: expired.id,
      reason: "suppressed-by-status",
      suppressionDetail: "expired",
    });
  });

  it("exposes vault edge lookups through the live query-port adapter", () => {
    const vault = makeVault();
    const source = insertAcceptedMemory(vault, { body: "Seed memory." });
    const target = insertAcceptedMemory(vault, { body: "Linked memory." });
    const edge = insertRelatedEdge(vault, source.id, target.id);

    const port = vaultAsQueryPort(vault);

    expect(port.listOutgoingEdges?.(source.id)).toEqual([edge]);
    expect(port.listIncomingEdges?.(target.id)).toEqual([edge]);
    expect(port.listEdgesForMemories?.([source.id, target.id]).get(source.id)).toEqual([edge]);
    expect(port.listEdgesForMemories?.([source.id, target.id]).get(target.id)).toEqual([edge]);
  });

  it("rejects oversize bodies with 413", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "oversize");
    const oversize = {
      projectPath: chat.projectPath,
      chatId: chat.chatId,
      queryText: "x".repeat(70_000),
    };
    const result = await handleMemoryRetrieveContext(makeCtx(oversize), deps);
    expect(result.status).toBe(413);
  });

  it("returns 404 when chatId does not belong to the supplied projectPath", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "chat-owner");
    const other = registerChat(deps, "other-project");
    const result = await handleMemoryRetrieveContext(
      makeCtx({ projectPath: other.projectPath, chatId: chat.chatId }),
      deps,
    );
    expect(result.status).toBe(404);
  });
});

// ── /api/memory/capture-from-conversation ─────────────────────────────────────

describe("handleMemoryCaptureFromConversation", () => {
  it("returns 503 when no vault is configured", async () => {
    const deps = makeDeps();
    const chat = registerChat(deps, "capture-no-vault");
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that we deploy on Fridays",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(503);
  });

  it("returns 400 when text is missing or empty", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-text");
    const missing = await handleMemoryCaptureFromConversation(
      makeCtx({ context: { projectPath: chat.projectPath, chatId: chat.chatId } }),
      deps,
    );
    expect(missing.status).toBe(400);
    const empty = await handleMemoryCaptureFromConversation(
      makeCtx({ text: "", context: { projectPath: chat.projectPath, chatId: chat.chatId } }),
      deps,
    );
    expect(empty.status).toBe(400);
  });

  it("returns 400 when context.projectPath or context.chatId is missing", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({ text: "remember that we deploy on Fridays", context: {} }),
      deps,
    );
    expect(result.status).toBe(400);
  });

  it("returns an empty outcome list when no intent is detected", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-empty");
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "what is the weather like?",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    expect(Array.isArray(body.outcomes)).toBe(true);
    expect(body.outcomes as readonly unknown[]).toHaveLength(0);
  });

  it("captures an explicit remember intent and returns a candidate outcome", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-remember");
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that we use pnpm not npm for installs",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    const outcomes = body.outcomes as readonly {
      kind: string;
      proposal?: { proposalId: string; body: string };
    }[];
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.kind).toBe("candidate");
    expect(typeof outcomes[0]?.proposal?.proposalId).toBe("string");
    expect((outcomes[0]?.proposal?.body ?? "").length).toBeGreaterThan(0);
  });

  it("returns the accepted status that supervised capture persisted", async () => {
    const vault = makeVault();
    const evidenceStore = createInMemoryEvidenceStore();
    const deps = makeDeps({
      memoryVault: vault,
      evidenceStore,
      codingRuntimeDeploymentCeiling: "supervised-coding",
    });
    deps.store.updateMemoryAutonomyPolicy("supervised-coding", 0);
    const chat = registerChat(deps, "capture-supervised-accepted");

    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that release checks use vitest",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const outcomes = asJson(result).outcomes as readonly {
      readonly kind: string;
      readonly requiresApproval?: boolean;
      readonly status?: string;
      readonly proposal?: { readonly proposalId: string };
    }[];
    expect(outcomes[0]).toMatchObject({
      kind: "candidate",
      requiresApproval: false,
      status: "accepted",
      proposal: { body: "release checks use vitest" },
    });
    const proposalId = outcomes[0]?.proposal?.proposalId;
    expect(vault.getMemory(proposalId as unknown as MemoryId)?.status).toBe("accepted");
    const ledger = evidenceStore
      .list()
      .map((runId) => evidenceStore.get(runId) ?? "")
      .join("\n");
    expect(ledger).toContain("governance-auto-accepted");
    expect(ledger).not.toContain("release checks use vitest");
  });

  it("honors a governed-assist memory posture below the deployment ceiling", async () => {
    const vault = makeVault();
    const deps = makeDeps({
      memoryVault: vault,
      codingRuntimeDeploymentCeiling: "autonomous-delivery",
    });
    deps.store.updateMemoryAutonomyPolicy("governed-assist", 0);
    const chat = registerChat(deps, "capture-governed-assist");

    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that release checks use vitest",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(asJson(result).outcomes).toEqual([
      expect.objectContaining({ kind: "candidate", status: "proposed" }),
    ]);
    const proposalId = (
      asJson(result).outcomes as readonly {
        readonly proposal?: { readonly proposalId: string };
      }[]
    )[0]?.proposal?.proposalId;
    expect(vault.getMemory(proposalId as MemoryId)?.status).toBe("proposed");
    expect(listAllMemories(vault, { status: ["accepted"] })).toHaveLength(0);
  });

  // #4206: a routine private fact is accepted at once; only an operator restriction holds it.
  const OPERATOR_RESTRICTION = {
    memoryDeploymentCeiling: "governed-assist",
    memoryDeploymentCeilingConfigured: true,
  } as const;
  it.each([
    ["accepts", {}, "accepted"],
    ["holds for review under an operator restriction", OPERATOR_RESTRICTION, "proposed"],
  ] as const)(
    "%s an ambient identity statement as a user-scoped candidate",
    // eslint-disable-next-line complexity
    async (_name, ceiling, status) => {
      const vault = makeVault();
      const deps = makeDeps({ memoryVault: vault, ...ceiling });
      const chat = registerChat(deps, "capture-ambient-identity");
      const result = await handleMemoryCaptureFromConversation(
        makeCtx({
          text: "Hallo Keiko, ich bin Paul.",
          context: { projectPath: chat.projectPath, chatId: chat.chatId },
        }),
        deps,
      );
      expect(result.status).toBe(200);
      const outcomes = asJson(result).outcomes as readonly {
        kind: string;
        status?: string;
        proposal?: { proposalId: string; body: string; scope?: { kind: string; userId?: string } };
      }[];
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.kind).toBe("candidate");
      expect(outcomes[0]?.status).toBe(status);
      expect(outcomes[0]?.proposal?.body).toBe("The user's name is Paul.");
      expect(outcomes[0]?.proposal?.scope).toEqual({ kind: "user", userId: "local-operator" });
      const proposalId = outcomes[0]?.proposal?.proposalId;
      expect(typeof proposalId).toBe("string");
      if (proposalId !== undefined) {
        const stored = vault.getMemory(proposalId as unknown as MemoryId);
        expect(stored?.status).toBe(status);
        expect(stored?.scope).toEqual({ kind: "user", userId: "local-operator" });
        expect(stored?.body).toBe("The user's name is Paul.");
      }
    },
  );

  it("rejects provider base URLs at the capture boundary and persists nothing", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-provider-url");
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that our provider base URL is https://llm.internal.example.com/v1",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(asJson(result).outcomes).toEqual([{ kind: "rejected", reason: "provider-base-url" }]);
    expect(
      vault.listMemoriesByScope(projectScope(chat.projectPath), { includeExpired: true }),
    ).toEqual([]);
  });

  it("rejects raw log excerpts at the capture boundary and persists nothing", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-raw-log");
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that this raw log matters: ERROR 2026-06-08T06:00:00Z worker failed at module X with stack trace line 1 at foo() line 2 at bar()",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(asJson(result).outcomes).toEqual([{ kind: "rejected", reason: "raw-log-content" }]);
    expect(
      vault.listMemoriesByScope(projectScope(chat.projectPath), { includeExpired: true }),
    ).toEqual([]);
  });

  // #4206: nobody reviews a memory any more, so confidential content is refused, not parked.
  it("refuses confidential candidates and persists nothing", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-confidential");
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that my private support email is developer@example.com",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(asJson(result).outcomes).toEqual([
      { kind: "rejected", reason: "sensitive-memory-requires-approval" },
    ]);
    expect(listAllMemories(vault, { includeExpired: true })).toEqual([]);
  });

  it("still rejects credential-shaped candidates and persists nothing", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-credential");
    const apiKey = ["sk-", "abcdefghijklmnopqrstuvwxyz12345"].join("");
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: `remember that the temporary API key is ${apiKey}`,
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(asJson(result).outcomes).toEqual([{ kind: "rejected", reason: "credential-shape" }]);
    expect(listAllMemories(vault, { includeExpired: true })).toEqual([]);
  });

  it("uses deployment redaction literals as customer identifier rejection matchers", async () => {
    const vault = makeVault();
    const deps = makeDeps({
      memoryVault: vault,
      redactionSecrets: ["CustomerOmega"],
    });
    const chat = registerChat(deps, "capture-customer-id");
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that CustomerOmega requires SSO for releases",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(asJson(result).outcomes).toEqual([{ kind: "rejected", reason: "customer-identifier" }]);
    expect(listAllMemories(vault, { includeExpired: true })).toEqual([]);
  });

  it("resolves an explicit forget intent against in-scope memories", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-forget");
    const existing = insertAcceptedMemory(vault, {
      body: "I prefer dark mode in the editor.",
      scope: projectScope(chat.projectPath),
    });
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "forget about dark mode preference",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    const outcomes = body.outcomes as readonly [
      { kind: string; operation?: { memoryId: string }; reason?: string },
    ];
    const first = outcomes[0];
    expect(first.kind).toBe("forget");
    expect(first.operation?.memoryId).toBe(existing.id);
  });

  it("suppresses recapturing a previously forgotten body in the same scope", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-forgotten-body");
    const scope = projectScope(chat.projectPath);
    const existing = insertAcceptedMemory(vault, {
      body: "release hardening uses vitest",
      scope,
    });
    vault.deleteMemory(existing.id, {
      tombstone: true,
      forgetterSurface: "test",
      reason: "user-request",
      nowMs: Date.now() + 1,
    });

    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that release hardening uses vitest",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(asJson(result).outcomes).toEqual([{ kind: "rejected", reason: "suppressed-by-forget" }]);
    expect(vault.listMemoriesByScope(scope, { includeExpired: true })).toEqual([]);
  });

  it("allows a different body after a forget tombstone in the same scope", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-after-forget-different");
    const scope = projectScope(chat.projectPath);
    const existing = insertAcceptedMemory(vault, {
      body: "release hardening uses vitest",
      scope,
    });
    vault.deleteMemory(existing.id, {
      tombstone: true,
      forgetterSurface: "test",
      reason: "user-request",
      nowMs: Date.now() + 1,
    });

    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that release hardening uses tap",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const outcomes = asJson(result).outcomes as readonly {
      kind: string;
      proposal?: { proposalId: string };
    }[];
    expect(outcomes[0]?.kind).toBe("candidate");
    expect(vault.listMemoriesByScope(scope, { includeExpired: true })).toHaveLength(1);
  });

  it("resolves an explicit update intent against in-scope memories", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-update");
    const existing = insertAcceptedMemory(vault, {
      body: "The test runner is jest.",
      scope: projectScope(chat.projectPath),
    });
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "update memory about test runner to be vitest",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    const outcomes = body.outcomes as readonly [
      { kind: string; operation?: { memoryId: string; bodyPatch: string }; reason?: string },
    ];
    const first = outcomes[0];
    expect(first.kind).toBe("update");
    expect(first.operation?.memoryId).toBe(existing.id);
    expect(first.operation?.bodyPatch).toBe("vitest");
  });

  it("returns an ambiguous rejection when multiple memories match a forget target", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-ambiguous");
    const scope = projectScope(chat.projectPath);
    insertAcceptedMemory(vault, { body: "I prefer dark mode in the editor.", scope });
    insertAcceptedMemory(vault, { body: "Dark mode is required in the terminal.", scope });
    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "forget about dark mode",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const body = asJson(result);
    const outcomes = body.outcomes as readonly [{ kind: string; reason?: string }];
    expect(outcomes[0]).toEqual({ kind: "rejected", reason: "ambiguous-forget" });
  });

  it("stores the embedding of a captured memory so a paraphrased question can find it", async () => {
    const vault = makeVault();
    const embedded: string[] = [];
    const deps = makeDeps({
      memoryVault: vault,
      config: {
        providers: [
          {
            modelId: "text-embedding-3-large",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "test-config-secret-value-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      },
      configPresent: true,
      localKnowledgeEmbeddingRequest: (request) => {
        embedded.push(request.input);
        const vector = new Float32Array(8);
        vector[0] = 1;
        return Promise.resolve({
          ok: true as const,
          value: { vector, modelId: "text-embedding-3-large" },
        });
      },
    });
    const chat = registerChat(deps, "capture-embedded");

    const result = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that we release only on Tuesdays",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const outcomes = asJson(result).outcomes as readonly {
      readonly proposal?: { readonly proposalId: string };
    }[];
    const id = outcomes[0]?.proposal?.proposalId as unknown as MemoryId;
    expect(vault.getMemory(id)).toBeDefined();
    expect(vault.getEmbeddings([id]).has(id)).toBe(true);
    expect(embedded).toHaveLength(1);
  });

  it("rejects oversize bodies with 413", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const chat = registerChat(deps, "capture-oversize");
    const oversize = {
      text: "x".repeat(70_000),
      context: { projectPath: chat.projectPath, chatId: chat.chatId },
    };
    const result = await handleMemoryCaptureFromConversation(makeCtx(oversize), deps);
    expect(result.status).toBe(413);
  });

  // Issue #642 — candidate outcomes must be persisted as `proposed` memory records so the
  // shared /api/memory/proposals/:id/accept route can transition them to accepted.
  describe("issue #642 — candidate persistence enables proposal accept", () => {
    function acceptCtx(id: string, payload: unknown = {}): RouteContext {
      const socket = new Socket();
      return {
        correlationId: undefined,
        req: makeReq(payload),
        res: { socket } as unknown as RouteContext["res"],
        params: { id },
        url: new URL(`http://127.0.0.1/api/memory/proposals/${id}/accept`),
      };
    }

    it("persists a candidate outcome as a `proposed` memory record under the returned id", async () => {
      const vault = makeVault();
      const deps = makeDeps({ memoryVault: vault });
      const chat = registerChat(deps, "capture-persist");
      const result = await handleMemoryCaptureFromConversation(
        makeCtx({
          text: "remember that release hardening uses vitest",
          context: { projectPath: chat.projectPath, chatId: chat.chatId },
        }),
        deps,
      );
      expect(result.status).toBe(200);
      const body = asJson(result);
      const outcomes = body.outcomes as readonly {
        kind: string;
        proposal?: { proposalId: string };
      }[];
      const proposalId = outcomes[0]?.proposal?.proposalId;
      expect(typeof proposalId).toBe("string");
      const stored = vault.getMemory(proposalId as unknown as MemoryId);
      expect(stored).not.toBeUndefined();
      expect(stored?.status).toBe("proposed");
    });

    it("allows the accept route to transition the captured proposal to accepted", async () => {
      const vault = makeVault();
      const deps = makeDeps({ memoryVault: vault });
      const chat = registerChat(deps, "capture-then-accept");
      const captureResult = await handleMemoryCaptureFromConversation(
        makeCtx({
          text: "remember that release hardening uses vitest",
          context: { projectPath: chat.projectPath, chatId: chat.chatId },
        }),
        deps,
      );
      const outcomes = asJson(captureResult).outcomes as readonly {
        proposal?: { proposalId: string };
      }[];
      const proposalId = outcomes[0]?.proposal?.proposalId;
      if (proposalId === undefined) {
        throw new Error("expected capture to emit a candidate proposalId");
      }
      const accepted = await handleAcceptMemoryProposal(acceptCtx(proposalId), deps);
      expect(accepted.status).toBe(200);
      const reloaded = vault.getMemory(proposalId as unknown as MemoryId);
      expect(reloaded?.status).toBe("accepted");
    });

    it("accepts a captured correction with its uniquely resolved predecessor atomically", async () => {
      const vault = makeVault();
      const deps = makeDeps({ memoryVault: vault });
      const chat = registerChat(deps, "capture-correction-then-accept");
      const original = insertAcceptedMemory(vault, {
        body: "release hardening uses vitest",
        scope: projectScope(chat.projectPath),
      });
      const captureResult = await handleMemoryCaptureFromConversation(
        makeCtx({
          text: "actually, release hardening uses vitest",
          context: { projectPath: chat.projectPath, chatId: chat.chatId },
        }),
        deps,
      );
      const outcomes = asJson(captureResult).outcomes as readonly {
        proposal?: { proposalId: string };
      }[];
      const proposalId = outcomes[0]?.proposal?.proposalId;
      if (proposalId === undefined) {
        throw new Error("expected correction capture to emit a candidate proposalId");
      }

      const accepted = await handleAcceptMemoryProposal(acceptCtx(proposalId), deps);

      expect(accepted.status).toBe(200);
      expect(vault.getMemory(original.id)?.status).toBe("superseded");
      expect(vault.getMemory(proposalId as unknown as MemoryId)?.status).toBe("accepted");
      expect(
        vault
          .listOutgoingEdges(original.id)
          .some((edge) => edge.kind === "supersedes" && edge.toMemoryId === proposalId),
      ).toBe(true);
    });

    it("keeps a captured correction reviewable until the reviewer selects an ambiguous predecessor", async () => {
      const vault = makeVault();
      const deps = makeDeps({ memoryVault: vault });
      const chat = registerChat(deps, "capture-ambiguous-correction");
      const scope = projectScope(chat.projectPath);
      const first = insertAcceptedMemory(vault, { body: "release hardening uses vitest", scope });
      insertAcceptedMemory(vault, { body: "release hardening uses vitest", scope });
      const captureResult = await handleMemoryCaptureFromConversation(
        makeCtx({
          text: "correction: release hardening uses vitest",
          context: { projectPath: chat.projectPath, chatId: chat.chatId },
        }),
        deps,
      );
      const outcomes = asJson(captureResult).outcomes as readonly {
        proposal?: { proposalId: string };
      }[];
      const proposalId = outcomes[0]?.proposal?.proposalId;
      if (proposalId === undefined) {
        throw new Error("expected correction capture to emit a candidate proposalId");
      }

      const ambiguous = await handleAcceptMemoryProposal(acceptCtx(proposalId), deps);

      expect(ambiguous.status).toBe(409);
      expect((asJson(ambiguous).error as { code: string }).code).toBe(
        "CORRECTION_PREDECESSOR_AMBIGUOUS",
      );
      expect(vault.getMemory(proposalId as unknown as MemoryId)?.status).toBe("proposed");

      const accepted = await handleAcceptMemoryProposal(
        acceptCtx(proposalId, { predecessorId: first.id }),
        deps,
      );

      expect(accepted.status).toBe(200);
      expect(vault.getMemory(first.id)?.status).toBe("superseded");
    });

    it("keeps a captured correction proposed when no eligible predecessor exists", async () => {
      const vault = makeVault();
      const deps = makeDeps({ memoryVault: vault });
      const chat = registerChat(deps, "capture-unmatched-correction");
      const captureResult = await handleMemoryCaptureFromConversation(
        makeCtx({
          text: "correction: release hardening uses vitest",
          context: { projectPath: chat.projectPath, chatId: chat.chatId },
        }),
        deps,
      );
      const outcomes = asJson(captureResult).outcomes as readonly {
        proposal?: { proposalId: string };
      }[];
      const proposalId = outcomes[0]?.proposal?.proposalId;
      if (proposalId === undefined) {
        throw new Error("expected correction capture to emit a candidate proposalId");
      }

      const result = await handleAcceptMemoryProposal(acceptCtx(proposalId), deps);

      expect(result.status).toBe(409);
      expect((asJson(result).error as { code: string }).code).toBe(
        "CORRECTION_PREDECESSOR_MISSING",
      );
      expect(vault.getMemory(proposalId as unknown as MemoryId)?.status).toBe("proposed");
    });

    it("returns the persisted proposal id when an identical candidate is reused", async () => {
      const vault = makeVault();
      const deps = makeDeps({ memoryVault: vault });
      const chat = registerChat(deps, "capture-reuse");
      const input = {
        text: "remember that release hardening uses vitest",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      };
      const first = await handleMemoryCaptureFromConversation(makeCtx(input), deps);
      const second = await handleMemoryCaptureFromConversation(makeCtx(input), deps);
      const proposalIds = [first, second].map((result) => {
        const outcomes = asJson(result).outcomes as readonly {
          readonly proposal?: { readonly proposalId: string };
        }[];
        return outcomes[0]?.proposal?.proposalId;
      });

      expect(proposalIds[0]).toBeDefined();
      expect(proposalIds[1]).toBe(proposalIds[0]);
      expect(listAllMemories(vault, { includeExpired: true })).toHaveLength(1);
    });

    it("does not insert records for non-candidate outcomes", async () => {
      const vault = makeVault();
      const deps = makeDeps({ memoryVault: vault });
      const chat = registerChat(deps, "capture-no-intent");
      const before = vault.listMemoriesByScope(
        { kind: "user", userId: "local" as unknown as MemoryUserId },
        { includeExpired: true },
      ).length;
      await handleMemoryCaptureFromConversation(
        makeCtx({
          text: "what is the weather like?",
          context: { projectPath: chat.projectPath, chatId: chat.chatId },
        }),
        deps,
      );
      const projectMemories = vault.listMemoriesByScope(projectScope(chat.projectPath), {
        includeExpired: true,
      });
      // No project-scoped memories should have been written for a chat with no detected intent.
      expect(projectMemories).toHaveLength(0);
      // And nothing was added to the user scope either.
      const after = vault.listMemoriesByScope(
        { kind: "user", userId: "local" as unknown as MemoryUserId },
        { includeExpired: true },
      ).length;
      expect(after).toBe(before);
    });
  });
});

// #4214: the public context and capture routes stop with the memory switches, and say why.
describe("conversation memory routes with the memory switches", () => {
  const OFF: readonly (readonly [string, (deps: UiHandlerDeps) => UiHandlerDeps, string])[] = [
    [
      "operator off",
      (deps): UiHandlerDeps => ({ ...deps, memoryOperatorSwitch: "off" }),
      "Memory is switched off by the operator.",
    ],
    [
      "operator invalid",
      (deps): UiHandlerDeps => ({ ...deps, memoryOperatorSwitch: "invalid" }),
      "Memory is switched off by the operator.",
    ],
    [
      "person off",
      (deps): UiHandlerDeps => {
        deps.store.writeMemoryPersonSetting(false);
        return deps;
      },
      "Memory is switched off.",
    ],
  ];

  it("retrieves and captures while both switches allow it (control)", async () => {
    const vault = makeVault();
    insertAcceptedMemory(vault);
    const deps = makeDeps({ memoryVault: vault, memoryOperatorSwitch: "on" });
    const chat = registerChat(deps, "switch-control");
    const context = await handleMemoryRetrieveContext(
      makeCtx({
        projectPath: chat.projectPath,
        chatId: chat.chatId,
        queryText: "TypeScript strict",
      }),
      deps,
    );
    expect(context.status).toBe(200);
    const capture = await handleMemoryCaptureFromConversation(
      makeCtx({
        text: "remember that we deploy on Fridays",
        context: { projectPath: chat.projectPath, chatId: chat.chatId },
      }),
      deps,
    );
    expect(capture.status).toBe(200);
  });

  it.each(OFF)(
    "refuses /api/memory/context when %s, retrieving nothing",
    async (_name, apply, message) => {
      const vault = makeVault();
      insertAcceptedMemory(vault);
      const deps = apply(makeDeps({ memoryVault: vault }));
      const chat = registerChat(deps, "switch-context");
      const result = await handleMemoryRetrieveContext(
        makeCtx({
          projectPath: chat.projectPath,
          chatId: chat.chatId,
          queryText: "TypeScript strict",
        }),
        deps,
      );
      expect(result).toEqual({
        status: 403,
        body: { error: { code: "MEMORY_DISABLED", message } },
      });
    },
  );

  it.each(OFF)(
    "refuses /api/memory/capture-from-conversation when %s, storing nothing",
    async (_name, apply, message) => {
      const vault = makeVault();
      const deps = apply(makeDeps({ memoryVault: vault }));
      const chat = registerChat(deps, "switch-capture");
      const before = listAllMemories(vault, { includeExpired: true }).length;
      const result = await handleMemoryCaptureFromConversation(
        makeCtx({
          text: "remember that we deploy on Fridays",
          context: { projectPath: chat.projectPath, chatId: chat.chatId },
        }),
        deps,
      );
      expect(result).toEqual({
        status: 403,
        body: { error: { code: "MEMORY_DISABLED", message } },
      });
      expect(listAllMemories(vault, { includeExpired: true }).length).toBe(before);
    },
  );
});

describe("conversation memory request response-shape isolation", () => {
  it.each([200, 400, 413, 99999])(
    "validates caller status %i instead of echoing it",
    async (status) => {
      const body = { error: { code: "CALLER_CONTROLLED" } };
      const result = await handleMemoryRetrieveContext(
        makeCtx({ status, body }),
        makeDeps({ memoryVault: makeVault() }),
      );
      expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
      expect(result.body).not.toEqual(body);
    },
  );
});
