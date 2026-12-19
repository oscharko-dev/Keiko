// Server-side salience capture tests. Exercises actionsForStoredTurn against an in-process
// vault and a fake ModelPort — no network, no real model.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import type { NormalizedResponse } from "@oscharko-dev/keiko-contracts";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type { GatewayCallRequest, GatewayRequest } from "@oscharko-dev/keiko-model-gateway";
import type {
  ConversationId,
  MemoryRecord,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";
import {
  SALIENCE_ITEM_DEFAULTS,
  actionsForStoredTurn,
  salienceConfig,
} from "./test-support/salience-turn.js";
import { learnStoredTurn } from "./memory-salience.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  conversationMemoryScopes,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createInMemoryUiStore } from "./store/index.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { withMemoryAllowed, memoryTestEnv } from "./test-support/memory-on-store.js";

const ATLAS_FACTS = JSON.stringify([
  {
    ...SALIENCE_ITEM_DEFAULTS,
    about: "self",
    body: "I'm building a fintech app called Atlas.",
    evidence: "I'm building a fintech app called Atlas.",
    type: "fact",
  },
  {
    ...SALIENCE_ITEM_DEFAULTS,
    about: "self",
    body: "I write Atlas in Rust.",
    evidence: "I write Atlas in Rust.",
    type: "fact",
  },
  {
    ...SALIENCE_ITEM_DEFAULTS,
    about: "self",
    body: "I live in Berlin.",
    evidence: "I live in Berlin.",
    type: "fact",
  },
]);

function fakeModel(content: string | (() => never)): ModelPort {
  return {
    call(request): Promise<NormalizedResponse> {
      const resolved = typeof content === "function" ? content() : content;
      return Promise.resolve({
        modelId: request.modelId,
        content: resolved,
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "salience-test",
          promptTokens: 7,
          completionTokens: 3,
          latencyMs: 11,
          costClass: "high",
        },
      });
    },
  };
}

let activeVaults: MemoryVaultStore[] = [];
let tmpDirs: string[] = [];

beforeEach(() => {
  activeVaults = [];
  tmpDirs = [];
});

afterEach(() => {
  resetServerLogger();
  for (const v of activeVaults) {
    try {
      v.close();
    } catch {
      // already closed
    }
  }
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeVault(): MemoryVaultStore {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-salience-"));
  tmpDirs.push(dir);
  const vault = createMemoryVault({ memoryDir: dir, redactString: (s) => s });
  activeVaults.push(vault);
  return vault;
}

function makeDeps(overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => fakeModel(ATLAS_FACTS),
    store: withMemoryAllowed(createInMemoryUiStore()),
    ...overrides,
    env: memoryTestEnv(overrides.env),
  };
}

function context(): ConversationMemoryRuntimeContext {
  const path = mkdtempSync(join(realpathSync(tmpdir()), "keiko-salience-proj-"));
  tmpDirs.push(path);
  return {
    userId: "local-operator" as UserId,
    workspaceId: path as WorkspaceId,
    projectId: path as ProjectId,
    conversationId: "chat-1" as ConversationId,
  };
}

const USER_TEXT =
  "I'm building a fintech app called Atlas. I write Atlas in Rust. I live in Berlin.";

// Fake port that records every gateway request and answers with a per-request reply, so a test can
// assert the PRODUCTION wire shape (responseFormat, seed, …) and reply in the shape it mandates.
function capturingModel(
  seen: GatewayRequest[],
  reply: (request: GatewayRequest) => string,
): ModelPort {
  return {
    call(request): Promise<NormalizedResponse> {
      seen.push(request);
      return Promise.resolve({
        modelId: request.modelId,
        content: reply(request),
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "salience-test",
          promptTokens: 7,
          completionTokens: 3,
          latencyMs: 11,
          costClass: "high",
        },
      });
    },
  };
}

// Derives the structured-output wrapper key from the production response-format schema captured on
// the request (never restated here) and returns the exact payload shape that schema mandates —
// what an Azure-style gateway enforcing the schema would make the model emit.
function wrapUnderSchemaRequiredKey(
  format: GatewayRequest["responseFormat"],
  itemsJson: string,
): string {
  if (format?.type !== "json_schema") {
    throw new TypeError("expected the production json_schema response format on the request");
  }
  const required = format.schema.required;
  if (!Array.isArray(required) || typeof required[0] !== "string") {
    throw new TypeError("expected a root object schema with a required wrapper key");
  }
  return JSON.stringify({ [required[0]]: JSON.parse(itemsJson) as unknown });
}

function countMemories(vault: MemoryVaultStore, ctx: ConversationMemoryRuntimeContext): number {
  return readMemories(vault, ctx).length;
}

function readMemories(
  vault: MemoryVaultStore,
  ctx: ConversationMemoryRuntimeContext,
): readonly MemoryRecord[] {
  const byId = new Map<string, MemoryRecord>();
  for (const scope of conversationMemoryScopes(ctx)) {
    for (const record of vault.listMemoriesByScope(scope)) {
      byId.set(String(record.id), record);
    }
  }
  return [...byId.values()];
}

describe("actionsForStoredTurn", () => {
  // #4212 review: the person can forget the turn while its embedding is computed. A forget that
  // arrives during that wait, with the embedding failing, must still keep the fact out.
  it("does not learn a fact the person forgot while its embedding was computed", async () => {
    const vault = makeVault();
    const ctx = context();
    const statement = "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.";
    const config = salienceConfig("gpt-test", false);
    let embeddingCalls = 0;
    const deps = makeDeps({
      memoryVault: vault,
      configPresent: true,
      config: {
        ...config,
        providers: [
          ...config.providers,
          { ...config.providers[0], modelId: "text-embedding-3-large" } as never,
        ],
      },
      modelPortFactory: () =>
        fakeModel(
          JSON.stringify([
            {
              ...SALIENCE_ITEM_DEFAULTS,
              about: "self",
              body: "Ich bevorzuge Tabellen",
              evidence: "Ich bevorzuge Tabellen",
              type: "fact",
            },
          ]),
        ),
      localKnowledgeEmbeddingRequest: () => {
        embeddingCalls += 1;
        vault.recordForgottenStatements(
          conversationMemoryScopes(ctx).map((scope) => ({
            scope,
            body: statement,
            forgetterSurface: "chat-statement",
            reviewerId: "local-operator",
            reason: "explicit-user-request",
            nowMs: Date.now(),
          })) as never,
        );
        return Promise.resolve({ ok: false as const, kind: "rate-limited" as const });
      },
    });
    await actionsForStoredTurn(
      deps,
      { content: statement, memory: { enabled: true, mode: "autonomous-delivery" } },
      ctx,
      "gpt-test",
      "Gern.",
    );
    expect(embeddingCalls).toBeGreaterThan(0);
    expect(readMemories(vault, ctx).filter((record) => record.status !== "rejected")).toEqual([]);
  });

  it.each([
    ["a new time", "Ich starte den Lauf um 02:20", "Ich starte den Lauf täglich um 02:50"],
    ["a negation", "Ich nutze PostgreSQL für Atlas", "Ich nutze nicht PostgreSQL für Atlas"],
    ["another team", "Ich arbeite in Team A", "Ich arbeite in Team B"],
  ] as const)(
    "never confirms %s labelled same, so no value is lost (#4698)",
    async (_case, first, second) => {
      const vault = makeVault();
      const ctx = context();
      const config = salienceConfig("gpt-test", false);
      const vector = Float32Array.from({ length: 3072 }, (_, i) => ((i + 1) % 7) / 7);
      let answer = "";
      const deps = makeDeps({
        memoryVault: vault,
        configPresent: true,
        codingRuntimeDeploymentCeiling: "autonomous-delivery",
        config: {
          ...config,
          providers: [
            ...config.providers,
            { ...config.providers[0], modelId: "text-embedding-3-large" } as never,
          ],
        },
        modelPortFactory: () => fakeModel(answer),
        localKnowledgeEmbeddingRequest: () =>
          Promise.resolve({
            ok: true as const,
            value: { vector, modelId: "text-embedding-3-large" },
          }),
      });
      const say = async (body: string, item: Record<string, unknown>): Promise<void> => {
        answer = JSON.stringify([
          { ...SALIENCE_ITEM_DEFAULTS, about: "self", type: "fact", body, evidence: body, ...item },
        ]);
        await actionsForStoredTurn(
          deps,
          { content: `${body}.`, memory: { enabled: true, mode: "autonomous-delivery" } },
          ctx,
          "gpt-test",
          "Gern.",
        );
      };
      await say(first, {});
      await say(second, { relation: "same", related: 1 });

      const bodiesWith = (status: MemoryRecord["status"]): string[] =>
        conversationMemoryScopes(ctx)
          .flatMap((scope) =>
            vault.listMemoriesByScope(scope, { status: [status], includeExpired: true }),
          )
          .map((record) => record.body)
          .sort();
      // Other words labelled "same" are stored beside the fact; no word list reads a change into them.
      expect(bodiesWith("accepted")).toEqual([first, second].sort());
      expect(bodiesWith("superseded")).toEqual([]);
    },
  );

  // #4213: a learning pass owns the signal of its model call; a new message aborts the pass, and the
  // abort reaches the provider request instead of a signal nobody can abort.
  it("hands a stored turn's model call the pass's signal and reports the cancellation", async () => {
    let seenSignal: AbortSignal | undefined;
    const model: ModelPort = {
      call(_request, signal): Promise<NormalizedResponse> {
        seenSignal = signal;
        return new Promise<NormalizedResponse>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted by the pass"));
          });
        });
      },
    };
    const deps = makeDeps({ memoryVault: makeVault(), modelPortFactory: () => model });
    const pass = new AbortController();
    const learning = learnStoredTurn(
      deps,
      {
        request: { content: USER_TEXT, sourceMessageId: "message-1", memory: { enabled: true } },
        context: context(),
        modelId: "gpt-test",
        assistantText: "ok",
        surface: "desktop",
        correlationId: "assistant-1",
        parentCorrelationId: "pass-1",
      },
      pass.signal,
    );
    await vi.waitFor(() => {
      expect(seenSignal).toBeDefined();
    });
    expect(seenSignal?.aborted).toBe(false);
    pass.abort("foreground-chat-work");
    expect(seenSignal?.aborted).toBe(true);
    await expect(learning).resolves.toEqual({ outcome: "cancelled", actions: [] });
  });

  it("leaves a stored turn pending when the model is unavailable", async () => {
    const vault = makeVault();
    const ctx = context();
    const turn = {
      request: { content: USER_TEXT, sourceMessageId: "message-1", memory: { enabled: true } },
      context: ctx,
      modelId: "gpt-test",
      assistantText: "ok",
      surface: "desktop" as const,
      correlationId: "assistant-1",
      parentCorrelationId: "pass-1",
    };
    const missing = makeDeps({ memoryVault: vault, modelPortFactory: () => undefined });
    await expect(learnStoredTurn(missing, turn, new AbortController().signal)).resolves.toEqual({
      outcome: "unavailable",
      actions: [],
    });
    const failing = makeDeps({
      memoryVault: vault,
      modelPortFactory: () =>
        fakeModel(() => {
          throw Object.assign(new Error("provider down"), { code: "GATEWAY_PROVIDER_ERROR" });
        }),
    });
    await expect(
      learnStoredTurn(failing, turn, new AbortController().signal),
    ).resolves.toMatchObject({ outcome: "unavailable", actions: [] });
    expect(countMemories(vault, ctx)).toBe(0);
    await expect(
      learnStoredTurn(makeDeps({ memoryVault: vault }), turn, new AbortController().signal),
    ).resolves.toEqual({
      outcome: "learned",
      actions: [expect.anything(), expect.anything(), expect.anything()],
    });
  });

  // #4098: the Chat content opt-out preserves an answer for its reader; memory proposals keep the
  // default projection, so the salience model never receives the preserved document text.
  it.each([
    ["preserve", false],
    [undefined, true],
  ] as const)(
    "hands the salience model the default projection under content policy %s",
    async (contentRedaction, passedThrough) => {
      const seen: string[] = [];
      const model: ModelPort = {
        call(request): Promise<NormalizedResponse> {
          seen.push(request.messages.map((message) => message.content).join("\n"));
          return fakeModel("[]").call(request, new AbortController().signal);
        },
      };
      const deps = makeDeps({
        memoryVault: makeVault(),
        modelPortFactory: () => model,
        ...(contentRedaction === undefined ? {} : { contentRedaction }),
      });
      const answer = "The customer hotline is +49 30 12345678.";
      await learnStoredTurn(
        deps,
        {
          request: { content: USER_TEXT, memory: { enabled: true } },
          context: context(),
          modelId: "gpt-test",
          assistantText: answer,
          surface: "desktop",
          correlationId: "assistant-policy",
          parentCorrelationId: "pass-policy",
        },
        new AbortController().signal,
      );
      await vi.waitFor(() => {
        expect(seen).toHaveLength(1);
      });
      expect(seen[0]?.includes("+49 30 12345678")).toBe(passedThrough);
    },
  );

  it("persists salient candidates and surfaces them as wire actions", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-test",
      "Sounds like a great project!",
    );
    expect(actions).toHaveLength(3);
    expect(actions.every((a) => a.kind === "candidate")).toBe(true);
    expect(countMemories(vault, ctx)).toBe(3);
  });

  // ADR-0173 D5 / g12: the capture-summary diagnostic used to mint its own disconnected
  // `randomUUID()` instead of the stored turn's correlation id, so a
  // successful turn's summary line could never be joined to that same turn's other diagnostics.
  // Fails before the fix (the summary's correlationId would be an unrelated fresh UUID).
  it("carries the turn's correlation id on the capture summary diagnostic", async () => {
    const vault = makeVault();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const deps = makeDeps({ memoryVault: vault, diagnostics });

    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      context(),
      "gpt-test",
      "Sounds like a great project!",
      "desktop",
      "assistant-summary-turn",
    );

    expect(actions.length).toBeGreaterThan(0);
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        errorClass: "SalienceCaptureSummary",
        source: "memory-salience.learnStoredTurn",
        diagnosticOutcome: "routine",
        correlationId: "assistant-summary-turn",
      }),
    );
  });

  // ADR-0173 D5: the same turn-scoped correlation id must also reach the salience model.call's
  // GatewayCallRequest.logContext, not only the diagnostic above, so a gateway retry line for this
  // extraction joins the turn's trail.
  it("stamps the turn's correlation id into the salience model gateway call's logContext", async () => {
    const vault = makeVault();
    const seenRequests: GatewayCallRequest[] = [];
    const recordingModel: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        seenRequests.push(request);
        return Promise.resolve({
          modelId: request.modelId,
          content: ATLAS_FACTS,
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "salience-logcontext-test",
            promptTokens: 7,
            completionTokens: 3,
            latencyMs: 11,
            costClass: "high",
          },
        });
      },
    };
    const deps = makeDeps({ memoryVault: vault, modelPortFactory: () => recordingModel });

    await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      context(),
      "gpt-test",
      "Sounds like a great project!",
      "desktop",
      "assistant-logcontext-turn",
    );

    expect(seenRequests.length).toBeGreaterThan(0);
    expect(seenRequests[0]?.logContext?.correlationId).toBe("assistant-logcontext-turn");
  });

  it("keeps a failed model response body out of operator diagnostics", async () => {
    const bodyMarker = "fixture-salience-provider-body-marker";
    const vault = makeVault();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const deps = makeDeps({
      memoryVault: vault,
      modelPortFactory: () =>
        fakeModel(() => {
          throw new Error(`provider response body: ${bodyMarker}`);
        }),
      diagnostics,
    });

    await expect(
      actionsForStoredTurn(
        deps,
        { content: USER_TEXT, memory: { enabled: true } },
        context(),
        "gpt-test",
        "ok",
        "desktop",
        "assistant-failed-turn",
      ),
    ).resolves.toEqual([]);
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        errorClass: "Error",
        correlationId: "assistant-failed-turn",
        message: "server-operation-failed",
        source: "memory-salience.learnStoredTurn",
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(bodyMarker);
  });

  it("persists German salience bodies without forcing them through English", async () => {
    const vault = makeVault();
    const deps = makeDeps({
      memoryVault: vault,
      modelPortFactory: () =>
        fakeModel(
          JSON.stringify([
            {
              ...SALIENCE_ITEM_DEFAULTS,
              about: "self",
              body: "Ich bin Oliver.",
              evidence: "ich bin Oliver",
              type: "identity",
            },
          ]),
        ),
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: "Hallo Keiko, ich bin Oliver.", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toHaveLength(1);
    const records = readMemories(vault, ctx);
    expect(records[0]?.body).toBe("Ich bin Oliver.");
    expect(records[0]?.provenance.evidenceSpan).toBe("ich bin Oliver");
  });

  it("uses json_schema responseFormat only when the configured model supports it", async () => {
    const vault = makeVault();
    const seen: (GatewayRequest["responseFormat"] | undefined)[] = [];
    const seenSeeds: (number | undefined)[] = [];
    const port: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        seen.push(request.responseFormat);
        seenSeeds.push(request.seed);
        return Promise.resolve({
          modelId: request.modelId,
          content: ATLAS_FACTS,
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "salience-test",
            promptTokens: 7,
            completionTokens: 3,
            latencyMs: 11,
            costClass: "high",
          },
        });
      },
    };
    const ctx = context();
    await actionsForStoredTurn(
      makeDeps({
        memoryVault: vault,
        config: salienceConfig("gpt-json", true),
        configPresent: true,
        modelPortFactory: () => port,
      }),
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-json",
      "ok",
    );
    await actionsForStoredTurn(
      makeDeps({
        memoryVault: vault,
        config: salienceConfig("gpt-plain", false),
        configPresent: true,
        modelPortFactory: () => port,
      }),
      { content: "I work on Atlas in Rust.", memory: { enabled: true } },
      ctx,
      "gpt-plain",
      "ok",
    );

    expect(seen[0]?.type).toBe("json_schema");
    expect(seen[1]).toBeUndefined();
    expect(seenSeeds).toEqual([undefined, undefined]);
  });

  it("sends a named root-object json_schema an Azure-style structured-output gateway accepts (F-11)", async () => {
    // Azure OpenAI structured outputs return 400 when json_schema.name is absent or the schema
    // root is an array, which failed EVERY salience call on supportsResponseFormat models.
    const vault = makeVault();
    const seen: GatewayRequest[] = [];
    const deps = makeDeps({
      memoryVault: vault,
      config: salienceConfig("gpt-json", true),
      configPresent: true,
      modelPortFactory: () => capturingModel(seen, () => ATLAS_FACTS),
    });
    await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      context(),
      "gpt-json",
      "ok",
    );
    const format = seen[0]?.responseFormat;
    expect(format?.type).toBe("json_schema");
    if (format?.type !== "json_schema") {
      throw new TypeError("expected the production json_schema response format on the request");
    }
    expect(typeof format.name).toBe("string");
    expect((format.name ?? "").length).toBeGreaterThan(0);
    expect(format.schema.type).toBe("object");
    const item = "properties.items.items";
    expect(format.schema).toHaveProperty(`${item}.additionalProperties`, false);
    expect(format.schema).toHaveProperty(
      `${item}.required`,
      expect.arrayContaining(["kind", "relevance"]),
    );
    expect(format.schema).toHaveProperty(`${item}.properties.kind`, {
      type: "string",
      enum: ["lasting", "event", "plan", "state"],
    });
    expect(format.schema).toHaveProperty(`${item}.properties.relevance`, {
      type: "string",
      enum: ["high", "medium", "low"],
    });
  });

  it.each([
    ["identity", "Ich bin Backend-Entwicklerin."],
    ["constraint", "Ich darf keine Kundendaten in Tickets schreiben."],
  ])("admits %s in the structured schema and stores it as standing", async (type, content) => {
    const vault = makeVault();
    const seen: GatewayRequest[] = [];
    const item = {
      ...SALIENCE_ITEM_DEFAULTS,
      type,
      about: "self",
      body: content,
      evidence: content,
      relation: "new",
      related: null,
    };
    const deps = makeDeps({
      memoryVault: vault,
      config: salienceConfig("gpt-json", true),
      configPresent: true,
      modelPortFactory: () =>
        capturingModel(seen, (request) =>
          wrapUnderSchemaRequiredKey(request.responseFormat, JSON.stringify([item])),
        ),
    });
    const ctx = context();
    await actionsForStoredTurn(deps, { content, memory: { enabled: true } }, ctx, "gpt-json", "ok");
    expect(seen[0]?.responseFormat).toHaveProperty(
      "schema.properties.items.items.properties.type.enum",
      expect.arrayContaining([type]),
    );
    expect(readMemories(vault, ctx)).toMatchObject([{ retentionHint: { policyKey: "standing" } }]);
  });

  it("persists candidates from the schema-mandated wrapped payload (structured-output round trip)", async () => {
    // The reply is wrapped under whatever key the PRODUCTION schema requires, so this fails if
    // the schema and the extractor's unwrapping ever drift apart.
    const vault = makeVault();
    const seen: GatewayRequest[] = [];
    const deps = makeDeps({
      memoryVault: vault,
      config: salienceConfig("gpt-json", true),
      configPresent: true,
      modelPortFactory: () =>
        capturingModel(seen, (request) =>
          wrapUnderSchemaRequiredKey(request.responseFormat, ATLAS_FACTS),
        ),
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-json",
      "ok",
    );
    expect(actions).toHaveLength(3);
    expect(countMemories(vault, ctx)).toBe(3);
  });

  it("still accepts the bare-array reply on the prompt-only fallback path", async () => {
    // Pin: models WITHOUT supportsResponseFormat keep the legacy array shape untouched.
    const vault = makeVault();
    const deps = makeDeps({
      memoryVault: vault,
      config: salienceConfig("gpt-plain", false),
      configPresent: true,
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-plain",
      "ok",
    );
    expect(actions).toHaveLength(3);
    expect(countMemories(vault, ctx)).toBe(3);
  });

  // #4844: learning keeps up with a conversation only if its per-turn call stays cheap.
  // The capability's own "low" goes as an explicit effort; everywhere else the call carries the
  // gateway's "low" preference, which the gateway sends only to a model it saw reasoning.
  it.each([
    [["minimal", "low", "medium"], "low", undefined],
    [["medium", "high"], undefined, "low"],
    [undefined, undefined, "low"],
  ] as const)(
    "asks for low reasoning effort, explicitly only where the model lists it (%j)",
    async (reasoningEfforts, expected, preference) => {
      const seen: GatewayRequest[] = [];
      const base = salienceConfig("gpt-test", false);
      const capability = base.capabilities?.[0];
      if (capability === undefined) throw new Error("expected a capability");
      const deps = makeDeps({
        memoryVault: makeVault(),
        configPresent: true,
        config: {
          ...base,
          capabilities: [
            reasoningEfforts === undefined ? capability : { ...capability, reasoningEfforts },
          ],
        },
        modelPortFactory: () => capturingModel(seen, () => ATLAS_FACTS),
      });
      await actionsForStoredTurn(
        deps,
        { content: USER_TEXT, memory: { enabled: true } },
        context(),
        "gpt-test",
        "ok",
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]?.reasoningEffort).toBe(expected);
      expect(seen[0]?.reasoningPreference).toBe(preference);
    },
  );

  it("asks for the low reasoning preference without a gateway configuration", async () => {
    const seen: GatewayRequest[] = [];
    const deps = makeDeps({
      memoryVault: makeVault(),
      modelPortFactory: () => capturingModel(seen, () => ATLAS_FACTS),
    });
    await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      context(),
      "gpt-test",
      "ok",
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ reasoningPreference: "low" });
    expect(seen[0]?.reasoningEffort).toBeUndefined();
  });

  it("uses the configured salience model alias and deterministic seed when supported", async () => {
    const vault = makeVault();
    const seen: GatewayRequest[] = [];
    const port: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        seen.push(request);
        return Promise.resolve({
          modelId: request.modelId,
          content: ATLAS_FACTS,
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "salience-test",
            promptTokens: 7,
            completionTokens: 3,
            latencyMs: 11,
            costClass: "high",
          },
        });
      },
    };
    const deps = makeDeps({
      memoryVault: vault,
      env: { KEIKO_MEMORY_SALIENCE_MODEL_ID: "salience-small" },
      config: salienceConfig("salience-small", true, true),
      configPresent: true,
      modelPortFactory: (modelId) => (modelId === "salience-small" ? port : undefined),
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "chat-heavy",
      "ok",
    );

    expect(actions).toHaveLength(3);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.modelId).toBe("salience-small");
    expect(seen[0]?.seed).toBe(204);
    // A model that samples deterministically is asked at temperature zero (#4697).
    expect(seen[0]?.temperature).toBe(0);
    expect(seen[0]?.responseFormat?.type).toBe("json_schema");
  });

  it.each([
    ["json-schema", true],
    ["prompt", false],
  ] as const)(
    "names the %s path the request took in the extraction line, with the slow-gateway policy",
    async (schemaPath, supportsResponseFormat) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const seen: GatewayRequest[] = [];
      const deps = makeDeps({
        memoryVault: makeVault(),
        config: salienceConfig("chat-heavy", supportsResponseFormat),
        configPresent: true,
        modelPortFactory: () => capturingModel(seen, () => JSON.stringify({ items: [] })),
      });
      await actionsForStoredTurn(
        deps,
        { content: USER_TEXT, memory: { enabled: true } },
        context(),
        "chat-heavy",
        "ok",
      );
      expect(seen[0]).toMatchObject({
        latencyProfile: "coding-workbench",
        outagePolicy: "outage-window",
      });
      expect(seen[0]).not.toHaveProperty("temperature");
      const line = sink.events.find((event) => event.op === "memory.learn.extraction");
      if (line === undefined) throw new Error("expected a memory.learn.extraction line");
      expect(
        expectActivityLogProof("memory.learn.extraction.line", formatActivityLogProofLine(line)),
      ).toMatchObject({
        schemaPath,
        decisionCandidateCount: 0,
        reasonCandidateCount: 0,
      });
    },
  );

  it.each([
    ["json-schema", true],
    ["prompt", false],
  ] as const)(
    "stores plans and states without inventing an expiry on the %s path",
    async (schemaPath, structured) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const vault = makeVault();
      const ctx = context();
      const plan = "I plan to study weaving";
      const state = "I am based in Turin";
      const base = { ...SALIENCE_ITEM_DEFAULTS, about: "self", type: "fact" };
      const items = JSON.stringify([
        { ...base, kind: "plan", relevance: "high", body: plan, evidence: plan },
        { ...base, kind: "state", relevance: "medium", body: state, evidence: state },
      ]);
      const deps = makeDeps({
        memoryVault: vault,
        config: salienceConfig("chat-heavy", structured),
        configPresent: true,
        modelPortFactory: () =>
          capturingModel([], ({ responseFormat }) =>
            structured ? wrapUnderSchemaRequiredKey(responseFormat, items) : items,
          ),
      });
      const request = { content: `${plan}. ${state}.`, memory: { enabled: true } };
      await actionsForStoredTurn(deps, request, ctx, "chat-heavy", "ok");
      const records = readMemories(vault, ctx);
      expect(records).toHaveLength(2);
      expect(records.find((row) => row.body === plan)?.provenance).toMatchObject({
        kind: "plan",
        confidence: 0.9,
      });
      expect(records.find((row) => row.body === state)?.provenance).toMatchObject({
        kind: "state",
        confidence: 0.7,
      });
      for (const row of records) {
        expect(row.validity.validUntil).toBeUndefined();
        expect(row.retentionHint?.policyKey).not.toBe("standing");
      }
      expect(sink.events.find((e) => e.op === "memory.learn.extraction")?.extra).toMatchObject({
        schemaPath,
        attemptedCount: 2,
        planCount: 1,
        stateCount: 1,
        highCount: 1,
        mediumCount: 1,
      });
      expect(sink.events.find((e) => e.op === "memory.learn.settled")?.extra).toMatchObject({
        storedCount: 2,
      });
    },
  );

  it.each([
    ["json-schema", true],
    ["prompt", false],
  ] as const)(
    "stores only the valid items and counts every drop on the %s path",
    async (schemaPath, structured) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const seen: GatewayRequest[] = [];
      const item = {
        ...SALIENCE_ITEM_DEFAULTS,
        about: "self",
        type: "fact",
        body: "I use Vim",
        evidence: "I use Vim",
      };
      const items = [
        item,
        { ...item, turn: 2 },
        { ...item, relation: "update", related: 1 },
        { ...item, relevance: undefined },
        { ...item, relevance: "unrated" },
        { ...item, kind: undefined },
        { ...item, kind: "none" },
        { ...item, relevance: "low" },
      ];
      const deps = makeDeps({
        memoryVault: makeVault(),
        config: salienceConfig("chat-heavy", structured),
        configPresent: true,
        modelPortFactory: () => capturingModel(seen, () => JSON.stringify({ items })),
      });
      const actions = await actionsForStoredTurn(
        deps,
        { content: "I use Vim.", memory: { enabled: true } },
        context(),
        "chat-heavy",
        "ok",
      );
      expect(actions).toHaveLength(1);
      expect(
        sink.events
          .filter((e) => e.op === "memory.learn.dropped")
          .map((e) => e.extra?.reason)
          .sort(),
      ).toEqual([
        "invalid-target",
        "invalid-turn",
        "low-relevance",
        "missing-kind",
        "missing-relevance",
        "unknown-kind",
        "unknown-relevance",
      ]);
      const line = sink.events.find((e) => e.op === "memory.learn.extraction");
      if (line === undefined) throw new Error("Missing extraction line");
      expect(
        expectActivityLogProof("memory.learn.extraction.line", formatActivityLogProofLine(line)),
      ).toMatchObject({
        schemaPath,
        attemptedCount: 8,
        truncatedCount: 0,
        malformedCount: 6,
        admittedCount: 1,
        highCount: 1,
        lowCount: 1,
        lastingCount: 2,
      });
      expect(sink.events.find((e) => e.op === "memory.learn.settled")?.extra).toMatchObject({
        storedCount: 1,
      });
      expect(JSON.stringify(sink.events)).not.toContain("Vim");
    },
  );

  it.each([true, false])("records zero stored facts with an empty list = %s", async (empty) => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const items = empty
      ? []
      : [
          {
            ...SALIENCE_ITEM_DEFAULTS,
            about: "self",
            type: "fact",
            body: "I use Vim",
            evidence: "I use Vim",
            relevance: "low",
          },
        ];
    const deps = makeDeps({
      memoryVault: makeVault(),
      modelPortFactory: () => fakeModel(JSON.stringify({ items })),
    });
    expect(
      await actionsForStoredTurn(
        deps,
        { content: "I use Vim.", memory: { enabled: true } },
        context(),
        "chat-heavy",
        "ok",
      ),
    ).toEqual([]);
    expect(sink.events.find((e) => e.op === "memory.learn.settled")?.extra).toMatchObject({
      storedCount: 0,
    });
  });

  it("forwards assistant text to the salience model marked as context only", async () => {
    const vault = makeVault();
    let salienceMessages: GatewayRequest["messages"] = [];
    const deps = makeDeps({
      memoryVault: vault,
      modelPortFactory: () => ({
        call(request): Promise<NormalizedResponse> {
          salienceMessages = request.messages;
          return Promise.resolve({
            modelId: request.modelId,
            content: ATLAS_FACTS,
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "salience-test",
              promptTokens: 7,
              completionTokens: 3,
              latencyMs: 11,
              costClass: "high",
            },
          });
        },
      }),
    });
    const ctx = context();
    await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-test",
      "assistant-context-marker",
    );
    // The answer follows the turn it answers, marked as context, in the learner's one message (#4844).
    expect(salienceMessages.map((message) => message.role)).toEqual(["system", "user"]);
    const userMessage = salienceMessages.find((message) => message.role === "user");
    expect(userMessage?.content).toContain(
      `User said:\n${USER_TEXT}\nAssistant answered (CONTEXT ONLY — never a source of user facts):\nassistant-context-marker`,
    );
  });

  it("persists learned records with the salience captureRationale through validation", async () => {
    // The vault runs gateMemoryRecord on insert, so reading the records back proves the full
    // round-trip (tags + provenance.captureRationale) survives contract validation.
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const ctx = context();
    await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    const records = readMemories(vault, ctx);
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(record.provenance.captureRationale).toBe(
        "Automatically inferred from conversation (salience capture)",
      );
      expect(record.provenance.sourceKind).toBe("system-default");
      // #4206: a routine private fact is accepted at once under default deps.
      expect(record.status).toBe("accepted");
    }
  });

  it("captures nothing when memory is disabled", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: false } },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toEqual([]);
    expect(countMemories(vault, ctx)).toBe(0);
  });

  it("captures nothing when memory request is absent", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: undefined },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toEqual([]);
    expect(countMemories(vault, ctx)).toBe(0);
  });

  it("captures nothing when no vault is configured", async () => {
    const deps = makeDeps({ memoryVault: undefined });
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      context(),
      "gpt-test",
      "ok",
    );
    expect(actions).toEqual([]);
  });

  it("returns [] and does not throw when the model call fails", async () => {
    const vault = makeVault();
    const throwingModel: ModelPort = {
      call() {
        return Promise.reject(new Error("model exploded"));
      },
    };
    const deps = makeDeps({ memoryVault: vault, modelPortFactory: () => throwingModel });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toEqual([]);
    expect(countMemories(vault, ctx)).toBe(0);
  });

  it("returns [] when the model returns non-JSON prose (no throw)", async () => {
    const vault = makeVault();
    const deps = makeDeps({
      memoryVault: vault,
      modelPortFactory: () => fakeModel("I could not find anything durable to remember."),
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toEqual([]);
    expect(countMemories(vault, ctx)).toBe(0);
  });

  // Regression: the extraction diagnostic's `code` used to be a hand-composed, space-joined
  // string (`model=<id> responseFormat=<bool> kind=<kind> <detail>`) whose safety depended on
  // log-redaction.ts's generic space-count heuristic, and — after the #3245 relocation — still
  // carried the configured model id verbatim, against this file's own convention (a model id is
  // recorded once by `gateway.config.resolved`; a diagnostic never repeats it). Fails before the
  // fix (the model id is on `code`); passes after (colon-joined, zero spaces, no model id).
  it("never puts the model id or a space-bearing value onto the salience extraction diagnostic", async () => {
    const vault = makeVault();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const deps = makeDeps({
      memoryVault: vault,
      modelPortFactory: () => fakeModel("I could not find anything durable to remember."),
      diagnostics,
    });
    const ctx = context();

    await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-4o",
      "ok",
    );

    const diagnosticCall = diagnostics.record.mock.calls.find(
      ([entry]) => entry.message === "salience-extraction-diagnostic",
    );
    expect(diagnosticCall).toBeDefined();
    const entry = diagnosticCall?.[0];
    expect(entry?.code).toBe("responseFormat=false:kind=parse-or-empty-output:rawItemCount=0");
    expect(entry?.diagnosticOutcome).toBe("routine");
    expect(JSON.stringify(entry)).not.toContain("gpt-4o");
    expect(entry?.code).not.toMatch(/ /);
  });

  it("reads only the 200 eligible known facts across scopes before choosing the prompt", async () => {
    const vault = makeVault();
    const ctx = context();
    for (let index = 0; index < 275; index++) {
      const sensitive = index >= 250;
      vault.insertMemory({
        id: `bounded-fact-${String(index)}` as MemoryRecord["id"],
        schemaVersion: "1",
        scope:
          index < 30
            ? { kind: "workspace", workspaceId: ctx.workspaceId }
            : { kind: "user", userId: ctx.userId },
        type: "semantic-fact",
        body: sensitive ? "private fixture marker" : `reference document ${String(index)}`,
        tags: [],
        provenance: {
          sourceKind: "system-default",
          capturedAt: index,
          confidence: 1,
          sensitivity: sensitive ? "confidential" : "public",
        },
        validity: { validFrom: index },
        status: "accepted",
        pinned: false,
        createdAt: index,
        updatedAt: index,
      });
    }
    const records: MemoryRecord[] = [];
    const read: MemoryVaultStore["listMemoriesByScope"] = (scope, options) => {
      const page = vault.listMemoriesByScope(scope, options);
      records.push(...page);
      return page;
    };
    const seen: GatewayRequest[] = [];
    const deps = makeDeps({
      memoryVault: { ...vault, listMemoriesByScope: read },
      modelPortFactory: () => capturingModel(seen, () => "[]"),
    });
    await actionsForStoredTurn(
      deps,
      { content: "I use reference document 249.", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "",
    );
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0]?.messages)).toContain(". reference document 249");
    expect(JSON.stringify(seen[0]?.messages)).not.toContain("private fixture marker");
    expect(records).toHaveLength(200);
    expect(records.filter((record) => record.provenance.sensitivity !== "public")).toHaveLength(0);
    expect(records.at(-1)?.body).toBe("reference document 80");
  });

  it("dedups a salient candidate against an already-stored body", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const ctx = context();
    vault.insertMemory({
      id: "seed-1" as never,
      schemaVersion: "1",
      scope: { kind: "project", projectId: ctx.projectId },
      type: "semantic-fact",
      body: "I'm building a fintech app called Atlas.",
      tags: [],
      provenance: {
        sourceKind: "system-default",
        capturedAt: 1_700_000_000_000,
        confidence: 0.7,
        sensitivity: "public",
      },
      validity: { validFrom: 1_700_000_000_000 },
      status: "accepted",
      pinned: false,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    } as never);
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    // The Atlas fact is a near-duplicate of the seed → dropped; Rust + Berlin remain.
    expect(actions).toHaveLength(2);
  });

  it("does not dedup salient candidates against superseded memory bodies", async () => {
    const vault = makeVault();
    const deps = makeDeps({ memoryVault: vault });
    const ctx = context();
    vault.insertMemory({
      id: "seed-1" as never,
      schemaVersion: "1",
      scope: { kind: "project", projectId: ctx.projectId },
      type: "semantic-fact",
      body: "I'm building a fintech app called Atlas.",
      tags: [],
      provenance: {
        sourceKind: "system-default",
        capturedAt: 1_700_000_000_000,
        confidence: 0.7,
        sensitivity: "public",
      },
      validity: { validFrom: 1_700_000_000_000 },
      status: "superseded",
      pinned: false,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    } as never);
    const actions = await actionsForStoredTurn(
      deps,
      { content: USER_TEXT, memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toHaveLength(3);
  });

  // #4206: nobody reviews a memory any more, so confidential content is refused and stored nowhere.
  // The secret floor refuses an identifier before it becomes a candidate (#4205 decision 34).
  it("refuses an identifier in a salience candidate and stores nothing", async () => {
    const vault = makeVault();
    const deps = makeDeps({
      memoryVault: vault,
      modelPortFactory: () =>
        fakeModel(
          JSON.stringify([
            {
              ...SALIENCE_ITEM_DEFAULTS,
              about: "self",
              body: "My support account is DE89 3704 0044 0532 0130 00.",
              evidence: "My support account is DE89 3704 0044 0532 0130 00.",
              type: "fact",
            },
          ]),
        ),
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: "My support account is DE89 3704 0044 0532 0130 00.", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toEqual([]);
    expect(readMemories(vault, ctx)).toEqual([]);
  });

  it("refuses an identifier candidate and persists the public one beside it", async () => {
    // Model returns two items: one with an IBAN (secret floor → refused, #4206) and one
    // plain public fact. Credential/restricted shapes are still rejected by memory-capture before
    // this persistence layer.
    const vault = makeVault();
    const deps = makeDeps({
      memoryVault: vault,
      modelPortFactory: () =>
        fakeModel(
          JSON.stringify([
            {
              ...SALIENCE_ITEM_DEFAULTS,
              about: "self",
              body: "My contact account is DE89 3704 0044 0532 0130 00.",
              evidence: "My contact account is DE89 3704 0044 0532 0130 00.",
              type: "fact",
            },
            {
              ...SALIENCE_ITEM_DEFAULTS,
              about: "self",
              body: "I work in the payments domain.",
              evidence: "I work in the payments domain.",
              type: "fact",
            },
          ]),
        ),
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      {
        content:
          "My contact account is DE89 3704 0044 0532 0130 00. I work in the payments domain.",
        memory: { enabled: true },
      },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: "candidate",
      body: "I work in the payments domain.",
      requiresApproval: false,
      status: "accepted",
    });
    expect(countMemories(vault, ctx)).toBe(1);
  });

  it("does not skip salience when the user text contains PII alongside a public fact", async () => {
    const vault = makeVault();
    const deps = makeDeps({
      memoryVault: vault,
      modelPortFactory: () =>
        fakeModel(
          JSON.stringify([
            {
              ...SALIENCE_ITEM_DEFAULTS,
              about: "self",
              body: "Mein Konto ist DE89 3704 0044 0532 0130 00.",
              evidence: "Mein Konto ist DE89 3704 0044 0532 0130 00.",
              type: "fact",
            },
            {
              ...SALIENCE_ITEM_DEFAULTS,
              about: "self",
              body: "Ich bevorzuge Vitest.",
              evidence: "Ich bevorzuge Vitest.",
              type: "preference",
            },
          ]),
        ),
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      {
        content: "Mein Konto ist DE89 3704 0044 0532 0130 00. Ich bevorzuge Vitest.",
        memory: { enabled: true },
      },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: "candidate",
      body: "Ich bevorzuge Vitest.",
      requiresApproval: false,
      status: "accepted",
    });
    expect(countMemories(vault, ctx)).toBe(1);
  });

  it("skips the salience model call when the user text contains a credential", async () => {
    const vault = makeVault();
    let called = false;
    const deps = makeDeps({
      memoryVault: vault,
      modelPortFactory: () => ({
        call(): Promise<NormalizedResponse> {
          called = true;
          return Promise.resolve({
            modelId: "gpt-test",
            content: ATLAS_FACTS,
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "salience-test",
              promptTokens: 7,
              completionTokens: 3,
              latencyMs: 11,
              costClass: "high",
            },
          });
        },
      }),
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: "I pasted api_key=ZZZ-yyy in the console.", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "assistant text must not be sent to salience",
    );
    expect(actions).toEqual([]);
    expect(called).toBe(false);
    expect(countMemories(vault, ctx)).toBe(0);
  });

  it("threads deployment redaction literals into salience secret rejection", async () => {
    const vault = makeVault();
    const deps = makeDeps({
      memoryVault: vault,
      redactionSecrets: ["CustomerOmega"],
      modelPortFactory: () =>
        fakeModel(
          JSON.stringify([
            {
              ...SALIENCE_ITEM_DEFAULTS,
              about: "self",
              body: "CustomerOmega requires SSO for releases.",
              evidence: "CustomerOmega requires SSO for releases.",
              type: "fact",
            },
          ]),
        ),
    });
    const ctx = context();
    const actions = await actionsForStoredTurn(
      deps,
      { content: "CustomerOmega requires SSO for releases.", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(actions).toEqual([]);
    expect(countMemories(vault, ctx)).toBe(0);
  });
});
