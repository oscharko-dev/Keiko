// Issue #4212 acceptance on the real vault: what a person says replaces, confirms or leaves a learned
// fact. Every scripted model reply goes through the real extractor, the real admission and relation
// checks and the real store.

import { Socket } from "node:net";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import type { CodingWorkbenchMode, NormalizedResponse } from "@oscharko-dev/keiko-contracts";
import type {
  ConversationId,
  MemoryEdgeId,
  MemoryId,
  MemoryRecord,
  MemoryReviewerId,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  FACT_CHANGE_BASES,
  FACT_DROP_REASONS,
  FACT_RELATION_LABELS,
} from "@oscharko-dev/keiko-memory-capture";
import {
  planMemoryMaintenance,
  type MemoryMaintenancePlan,
} from "@oscharko-dev/keiko-memory-governance";
import { retrieveMemoryContext } from "@oscharko-dev/keiko-memory-retrieval";
import {
  createMemoryVault,
  type MemoryForgottenStatement,
  type MemoryVaultStore,
} from "@oscharko-dev/keiko-memory-vault";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import type { ConversationMemoryResultWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  buildMemoryResult,
  collectMemoryActions,
  recordConversationMemoryUse,
  type SendDesktopChatRequest,
} from "./chat-handlers.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import {
  conversationMemoryScopes,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import { withRetainedFactState } from "./memory-learned-facts.js";
import { handleRunMaintenance } from "./memory-maintenance-handlers.js";
import { applyMemoryRetention } from "./memory-retention.js";
import {
  MEMORY_LEARN_CHANGE_BASES,
  MEMORY_LEARN_CONFIRMING_SOURCE_OUTCOMES,
  MEMORY_LEARN_DROP_REASONS,
  MEMORY_LEARN_RELATION_LABELS,
  type ConfirmingSourceOutcome,
} from "./memory-learned-facts-log.js";
import { captureSalientFromTurn, learnStoredTurn } from "./memory-salience.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import type { RouteContext } from "./routes.js";
import { createInMemoryUiStore } from "./store/index.js";

const DAY_MS = 86_400_000;

interface ScriptedItem {
  readonly body: string;
  readonly evidence?: string;
  readonly about?: string;
  readonly type?: string;
  readonly relation?: string;
  readonly related?: number | null;
}

let vaults: MemoryVaultStore[] = [];
let directories: string[] = [];

afterEach(() => {
  for (const vault of vaults) vault.close();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  vaults = [];
  directories = [];
  resetServerLogger();
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-learned-facts-"));
  directories.push(directory);
  return directory;
}

function makeVault(): MemoryVaultStore {
  const vault = createMemoryVault({
    memoryDir: temporaryDirectory(),
    redactString: (value) => value,
  });
  vaults.push(vault);
  return vault;
}

function context(): ConversationMemoryRuntimeContext {
  const path = temporaryDirectory();
  return {
    userId: "local-operator" as UserId,
    workspaceId: path as WorkspaceId,
    projectId: path as ProjectId,
    conversationId: "chat-1" as ConversationId,
  };
}

function scriptedModel(items: readonly ScriptedItem[]): ModelPort {
  const content = JSON.stringify({
    items: items.map((item) => ({
      evidence: item.body,
      about: "self",
      type: "preference",
      relation: "new",
      related: null,
      ...item,
    })),
  });
  return {
    call(request): Promise<NormalizedResponse> {
      return Promise.resolve({
        modelId: request.modelId,
        content,
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "learned-facts-test",
          promptTokens: 1,
          completionTokens: 1,
          latencyMs: 1,
          costClass: "high",
        },
      });
    },
  };
}

// What an answer receives from memory: the memories retrieved for the question and the standing
// profile, which carries the person's preferences to every answer (#4228).
function suppliedMemoryText(result: ConversationMemoryResultWire): string {
  const profile = result.context.profile?.entries.map((entry) => entry.text) ?? [];
  return [result.context.text, ...profile].join("\n");
}

function makeDeps(
  vault: MemoryVaultStore,
  items: readonly ScriptedItem[],
  mode: CodingWorkbenchMode = "autonomous-delivery",
): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => scriptedModel(items),
    store: createInMemoryUiStore(),
    memoryVault: vault,
    codingRuntimeDeploymentCeiling: mode,
  };
}

function say(
  vault: MemoryVaultStore,
  ctx: ConversationMemoryRuntimeContext,
  content: string,
  items: readonly ScriptedItem[],
  mode?: CodingWorkbenchMode,
): Promise<unknown> {
  const request = { content, memory: { enabled: true } };
  return captureSalientFromTurn(makeDeps(vault, items, mode), request, ctx, "gpt-test", "ok");
}

function stated(body: string): ScriptedItem {
  return { body };
}

function recordsWith(
  vault: MemoryVaultStore,
  ctx: ConversationMemoryRuntimeContext,
  status: MemoryRecord["status"],
): readonly MemoryRecord[] {
  return conversationMemoryScopes(ctx).flatMap((scope) =>
    vault.listMemoriesByScope(scope, { status: [status], includeExpired: true }),
  );
}

function liveBodies(
  vault: MemoryVaultStore,
  ctx: ConversationMemoryRuntimeContext,
): readonly string[] {
  return recordsWith(vault, ctx, "accepted").map((record) => record.body);
}

function sourceLearner(
  vault: MemoryVaultStore,
  ctx: ConversationMemoryRuntimeContext,
  content: string,
  sourceMessageId: string,
): (items: readonly ScriptedItem[]) => ReturnType<typeof learnStoredTurn> {
  const sourcePosition = { timestamp: Date.now(), rowid: 1 };
  return (items) =>
    learnStoredTurn(
      makeDeps(vault, items),
      {
        request: { content, sourceMessageId, memory: { enabled: true } },
        context: ctx,
        modelId: "gpt-test",
        assistantText: "ok",
        surface: "desktop",
        correlationId: sourceMessageId,
        parentCorrelationId: "source-replay-pass",
        sourcePosition,
      },
      new AbortController().signal,
    );
}

function fillComparisonWindow(vault: MemoryVaultStore, older: MemoryRecord): void {
  for (let i = 0; i < 200; i += 1) {
    const body = `I use unrelated tool Item${String(i)}.`;
    vault.insertMemory({
      ...older,
      id: `source-window-${String(i)}` as MemoryId,
      body,
      payload: { kind: "string-list", items: [body] },
      tags: [],
      provenance: {
        ...older.provenance,
        evidenceSpan: body,
        sourceMessageIds: [`source-window-message-${String(i)}`],
      },
      createdAt: older.createdAt + i + 1,
      updatedAt: older.updatedAt + i + 1,
    });
  }
}

describe("a decision detail the Vault cannot store (#4684)", () => {
  it.each([
    [
      "I chose ash over oak",
      " because it stays\fstraight",
      "I chose cork over slate",
      " because it absorbs echoes",
    ],
    [
      "Ich wähle Esche statt Eiche",
      ", weil sie\fgerade bleibt",
      "Ich wähle Kork statt Schiefer",
      ", weil er den Schall dämpft",
    ],
  ])(
    "learns both decisions and leaves out the invalid reason (%s)",
    async (first, badReason, second, reason) => {
      const vault = makeVault();
      const ctx = context();
      const content = `${first}${badReason}. ${second}${reason}.`;
      await sourceLearner(vault, ctx, content, "control-character-reason")([]);
      const stored = recordsWith(vault, ctx, "accepted");
      expect(stored.map((record) => record.body).sort()).toEqual([first, second].sort());
      const firstRecord = stored.find((record) => record.body === first);
      expect(JSON.stringify(firstRecord?.payload ?? null)).not.toContain("\f");
      const secondRecord = stored.find((record) => record.body === second);
      expect(secondRecord?.payload).toMatchObject({
        entries: [
          { key: "decision" },
          { key: "reason", value: reason.replace(/^,? ?(?:because|weil) /u, "") },
        ],
      });
    },
  );
});

describe("durable source replay identity", () => {
  it("keeps a replay unique after its fact leaves the comparison window", async () => {
    const vault = makeVault();
    const ctx = context();
    const fact = "I use Vim.";
    const learn = sourceLearner(vault, ctx, fact, "source-window-replay");
    const item = { body: fact, type: "fact" };
    await learn([item]);
    const [original] = recordsWith(vault, ctx, "accepted");
    if (original === undefined) throw new Error("expected the first source fact");
    await learn([item]);
    expect(liveBodies(vault, ctx).filter((body) => body === fact)).toHaveLength(1);
    fillComparisonWindow(vault, original);
    await learn([item]);
    expect(recordsWith(vault, ctx, "accepted").filter((record) => record.body === fact)).toEqual([
      original,
    ]);
    expect(vault.getAccessStats([original.id]).get(original.id)?.accessCount ?? 0).toBe(0);
  });

  it("checks only source records for repeated candidates and keeps additional source facts", async () => {
    const vault = makeVault();
    const ctx = context();
    const first = "I use Vim.";
    const second = "I work with Rust.";
    const learn = sourceLearner(vault, ctx, `${first} ${second}`, "source-window-work");
    await learn([{ body: first, type: "fact" }]);
    const [original] = recordsWith(vault, ctx, "accepted");
    if (original === undefined) throw new Error("expected the first source fact");
    fillComparisonWindow(vault, original);
    const reads = vi.spyOn(vault, "getMemory");
    try {
      await learn([
        { body: first, type: "fact" },
        { body: second, type: "fact" },
      ]);
      expect(reads).not.toHaveBeenCalled();
      expect(liveBodies(vault, ctx).filter((body) => body === first || body === second)).toEqual(
        expect.arrayContaining([first, second]),
      );
      expect(liveBodies(vault, ctx).filter((body) => body === first)).toHaveLength(1);
    } finally {
      reads.mockRestore();
    }
  });

  it.each(["superseded", "expired", "rejected"] as const)(
    "does not recreate a source that was already %s",
    async (state) => {
      const vault = makeVault();
      const ctx = context();
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const fact = "I use Vim.";
      const learn = sourceLearner(vault, ctx, fact, `source-history-${state}`);
      const item = { body: fact, type: "fact" };
      await learn([item]);
      const [original] = recordsWith(vault, ctx, "accepted");
      if (original === undefined) throw new Error("expected the original source fact");
      const nowMs = original.validity.validFrom + 100;
      const clock = vi.spyOn(Date, "now").mockReturnValue(nowMs);
      try {
        vault.updateMemory(
          original.id,
          state === "expired"
            ? { validity: { ...original.validity, validUntil: nowMs - 50 } }
            : { status: state },
          nowMs,
        );
        await learn([item]);
        expect(
          vault
            .listMemoriesAcrossScopes(conversationMemoryScopes(ctx), { includeExpired: true })
            .filter((record) => record.body === fact)
            .map((record) => record.id),
        ).toEqual([original.id]);
        if (state === "rejected") {
          const relation = sink.events
            .filter((event) => event.op === "memory.learn.relation")
            .at(-1);
          if (relation === undefined) throw new Error("expected rejection evidence");
          expect(
            expectActivityLogProof(
              "memory.learn.relation.line",
              formatActivityLogProofLine(relation),
            ),
          ).toMatchObject({ decision: "refused" });
        }
      } finally {
        clock.mockRestore();
      }
    },
  );
});

describe("a changed fact replaces the older one", () => {
  it.each([
    ["a reversed preference", "I prefer tabs over spaces", "I prefer spaces over tabs"],
    [
      "a reversed German preference",
      "Ich bevorzuge Tabs über Spaces",
      "Ich bevorzuge Spaces über Tabs",
    ],
    ["a changed number", "I use PostgreSQL 14", "I use PostgreSQL 16"],
    ["a changed German number", "Ich nutze PostgreSQL 14", "Ich nutze PostgreSQL 16"],
    ["a changed polarity", "Ich mag Tabellen", "Ich mag keine Tabellen"],
  ])("supersedes on %s, with only the newer one retrievable", async (_name, older, newer) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, older, [stated(older)]);
    await say(vault, ctx, newer, [stated(newer)]);

    expect(liveBodies(vault, ctx)).toEqual([newer]);
    const [superseded] = recordsWith(vault, ctx, "superseded");
    expect(superseded?.body).toBe(older);
    expect(superseded?.validity.validUntil).toBeDefined();
    if (superseded === undefined) throw new Error("expected the older fact");
    expect(vault.listOutgoingEdges(superseded.id).map((edge) => edge.kind)).toEqual(["supersedes"]);

    const request = {
      content: newer,
      memory: { enabled: true, budgetTokens: 900, context: {} },
    } as unknown as SendDesktopChatRequest;
    const retrieved = await buildMemoryResult(request, makeDeps(vault, []), ctx);
    expect(suppliedMemoryText(retrieved)).toContain(newer);
    expect(suppliedMemoryText(retrieved)).not.toContain(older);
  });

  it.each([
    ["German", "Ich bevorzuge Tabellen", "Ab jetzt lieber Listen", "Lieber Listen"],
    ["German, normalized", "Ich bevorzuge Tabellen", "Ab jetzt lieber Listen", "Bevorzugt Listen"],
    ["English", "I prefer tables", "From now on I prefer lists", "I prefer lists"],
  ])(
    "replaces on a stated change in %s with the person's words",
    async (_language, older, said, body) => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, older, [stated(older)]);
      await say(vault, ctx, said, [{ body, evidence: said, relation: "update", related: 1 }]);

      expect(liveBodies(vault, ctx)).toEqual([said]);
      expect(recordsWith(vault, ctx, "superseded").map((record) => record.body)).toEqual([older]);
    },
  );

  it("leaves two alike statements about different things standing, whatever the model says", async () => {
    const vault = makeVault();
    const ctx = context();
    const numbers = "Ich bevorzuge Tabellen für Zahlen";
    const text = "Ich bevorzuge Listen für Texte";
    await say(vault, ctx, numbers, [stated(numbers)]);
    await say(vault, ctx, text, [{ body: text, relation: "contradiction", related: 1 }]);

    expect([...liveBodies(vault, ctx)].sort()).toEqual([numbers, text].sort());
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
  });

  it("does not take an unconfirmed relation for a change", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "Ich mag Tee", [stated("Ich mag Tee")]);
    await say(vault, ctx, "Ich fahre Fahrrad", [
      { body: "Ich fahre Fahrrad", relation: "contradiction", related: 1 },
    ]);

    expect(liveBodies(vault, ctx)).toHaveLength(2);
  });

  it("refuses a restricted fact and stores only the later eligible statement", async () => {
    const vault = makeVault();
    const ctx = context();
    const refused = await say(
      vault,
      ctx,
      "I use PostgreSQL 14",
      [stated("I use PostgreSQL 14")],
      "governed-assist",
    );
    expect(refused).toEqual([{ kind: "rejected", reason: "operator-restriction" }]);
    expect(vault.listMemoriesAcrossScopes(vault.listMemoryScopes())).toEqual([]);
    await say(vault, ctx, "I use PostgreSQL 16", [stated("I use PostgreSQL 16")]);
    expect(vault.listMemoriesAcrossScopes(vault.listMemoryScopes())).toMatchObject([
      { body: "I use PostgreSQL 16", status: "accepted" },
    ]);
  });

  it("lets a newer clear statement win over an older learned fact", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "Ich bevorzuge Tabs über Spaces", [
      stated("Ich bevorzuge Tabs über Spaces"),
    ]);

    const request = {
      content: "Merke dir: Ich bevorzuge Spaces über Tabs",
      memory: { enabled: true },
    } as unknown as SendDesktopChatRequest;
    await collectMemoryActions(makeDeps(vault, []), request, ctx);

    expect(recordsWith(vault, ctx, "superseded").map((record) => record.body)).toEqual([
      "Ich bevorzuge Tabs über Spaces",
    ]);
    expect(liveBodies(vault, ctx)).toEqual(["Ich bevorzuge Spaces über Tabs"]);
  });

  it("keeps an earlier clear statement when a later clear one only reads alike", async () => {
    const vault = makeVault();
    const ctx = context();
    const deps = makeDeps(vault, []);
    const say = (content: string): ReturnType<typeof collectMemoryActions> =>
      collectMemoryActions(
        deps,
        { content, memory: { enabled: true } } as unknown as SendDesktopChatRequest,
        ctx,
      );
    await say("Merke dir: Ich mag Tee");
    await say("Merke dir: Ich mag Kaffee");

    expect(liveBodies(vault, ctx)).toHaveLength(2);
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
  });
});

describe("what the person repeats and what the answer repeats", () => {
  it("stores a repeated fact once and records the confirmation", async () => {
    const vault = makeVault();
    const ctx = context();
    const fact = "Ich bevorzuge Tabellen";
    await say(vault, ctx, fact, [stated(fact)]);
    await say(vault, ctx, fact, [{ body: fact, relation: "same", related: 1 }]);

    const records = recordsWith(vault, ctx, "accepted");
    expect(records.map((record) => record.body)).toEqual([fact]);
    const [record] = records;
    if (record === undefined) throw new Error("expected the fact");
    expect(vault.getAccessStats([record.id]).get(record.id)?.accessCount).toBe(1);
  });

  // Review of #4285: a repeat with a new end date was taken for a plain confirmation, so the fact
  // kept holding without end.
  it("ends a known fact when the person repeats it with an end date", async () => {
    const vault = makeVault();
    const ctx = context();
    const fact = "Ich arbeite bei Acme";
    const bounded = "Ich arbeite bei Acme bis Dezember 2027.";
    await say(vault, ctx, fact, [stated(fact)]);
    const repeat = { body: fact, evidence: fact, relation: "update", related: 1 } as const;
    await say(vault, ctx, bounded, [repeat]);

    const [record] = recordsWith(vault, ctx, "accepted");
    const validUntil = record?.validity.validUntil;
    expect(validUntil).toBeDefined();
    expect(new Date(validUntil ?? 0).getUTCFullYear()).toBe(2027);
    expect(recordsWith(vault, ctx, "superseded").map((old) => old.body)).toEqual([fact]);

    // The same end date said again only confirms the fact.
    await say(vault, ctx, bounded, [repeat]);
    expect(recordsWith(vault, ctx, "accepted").map((kept) => kept.id)).toEqual([record?.id]);
    expect(recordsWith(vault, ctx, "superseded")).toHaveLength(1);
  });

  it.each([
    ["forgot", "forget"],
    ["edited", "edit"],
  ] as const)(
    "leaves alone a fact the person %s while the model was answering",
    async (_label, change) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const vault = makeVault();
      const ctx = context();
      const fact = "Ich bevorzuge Tabellen";
      await say(vault, ctx, fact, [stated(fact)]);
      const [record] = recordsWith(vault, ctx, "accepted");
      if (record === undefined) throw new Error("expected the fact");
      const deps = makeDeps(vault, []);
      const model = scriptedModel([{ body: fact, relation: "same", related: 1 }]);
      const changingModel: ModelPort = {
        call: (request, signal) => {
          if (change === "forget") {
            vault.deleteMemory(record.id, {
              tombstone: true,
              forgetterSurface: "test",
              nowMs: record.updatedAt + 1,
            });
          } else {
            vault.updateMemory(record.id, { body: "Ich bevorzuge Listen" }, record.updatedAt + 1);
          }
          return model.call(request, signal);
        },
      };

      await expect(
        captureSalientFromTurn(
          { ...deps, modelPortFactory: () => changingModel },
          { content: fact, memory: { enabled: true } },
          ctx,
          "gpt-test",
          "ok",
        ),
      ).resolves.toBeDefined();

      expect(vault.getAccessStats([record.id]).get(record.id)?.accessCount ?? 0).toBe(0);
      const relation = sink.events.filter((event) => event.op === "memory.learn.relation").at(-1);
      if (relation === undefined) throw new Error("expected a relation line");
      expect(
        expectActivityLogProof("memory.learn.relation.line", formatActivityLogProofLine(relation)),
      ).toMatchObject({ decision: "refused", label: "same" });
    },
  );

  it("does not strengthen a memory because an answer repeated it", async () => {
    const vault = makeVault();
    const ctx = context();
    const fact = "Ich bevorzuge Tabellen";
    await say(vault, ctx, fact, [stated(fact)]);
    const [record] = recordsWith(vault, ctx, "accepted");
    if (record === undefined) throw new Error("expected the fact");

    recordConversationMemoryUse(
      makeDeps(vault, []),
      { context: { memories: [{ memoryId: record.id, bodyExcerpt: fact }] } } as never,
      "Du bevorzugst Tabellen.",
      ctx,
    );

    const stats = vault.getAccessStats([record.id]).get(record.id);
    expect(stats?.accessCount ?? 0).toBe(0);
    expect(stats?.lastUsedAt).toBeGreaterThan(0);
  });

  it.each([
    ["a fresh", 1],
    ["an aged", 400],
  ])("leaves the retention of %s memory as it was when an answer used it", async (_l, days) => {
    const vault = makeVault();
    const ctx = context();
    const fact = "Ich bevorzuge Tabellen";
    await say(vault, ctx, fact, [stated(fact)]);
    const [record] = recordsWith(vault, ctx, "accepted");
    if (record === undefined) throw new Error("expected the fact");
    const nowMs = record.createdAt + days * DAY_MS;
    const plan = (): MemoryMaintenancePlan =>
      planMemoryMaintenance([record], vault.getAccessStats(), { nowMs });
    const before = plan();

    vault.recordUse([record.id], nowMs, ctx.conversationId);

    expect(vault.getAccessStats([record.id]).get(record.id)?.lastUsedAt).toBe(nowMs);
    expect(plan()).toEqual(before);
  });

  it("does change the retention of an aged memory the person recalled, as a control", async () => {
    const vault = makeVault();
    const ctx = context();
    const fact = "Ich bevorzuge Tabellen";
    await say(vault, ctx, fact, [stated(fact)]);
    const [record] = recordsWith(vault, ctx, "accepted");
    if (record === undefined) throw new Error("expected the fact");
    const nowMs = record.createdAt + 400 * DAY_MS;
    const plan = (): MemoryMaintenancePlan =>
      planMemoryMaintenance([record], vault.getAccessStats(), { nowMs });
    expect(plan().archive).toEqual([record.id]);

    vault.recordAccess([record.id], nowMs, ctx.conversationId);

    expect(plan().archive).toEqual([]);
  });
});

describe("nothing the person did not write is stored", () => {
  const SAID = "Heute war viel los. Ich arbeite gerne morgens.";

  it.each([
    ["invents a fact", { body: "Ich wohne in Hamburg", evidence: "Ich wohne in Hamburg" }],
    [
      "paraphrases the evidence",
      { body: "Ich arbeite gerne morgens", evidence: "Ich arbeite am liebsten früh" },
    ],
    ["returns evidence not in the text", { body: "Ich mag Tee", evidence: "Ich mag Tee" }],
    ["attributes it to someone else", { body: "Ich arbeite gerne morgens", about: "other" }],
  ])("stores nothing when the model %s", async (_name, item) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, SAID, [item]);
    expect(recordsWith(vault, ctx, "accepted")).toEqual([]);
    expect(recordsWith(vault, ctx, "proposed")).toEqual([]);
  });

  it("stores only the person's words when the model adds words to its statement", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, SAID, [
      { body: "Ich arbeite gerne morgens in Berlin", evidence: "Ich arbeite gerne morgens" },
    ]);

    expect(liveBodies(vault, ctx)).toEqual(["Ich arbeite gerne morgens"]);
    expect(JSON.stringify(recordsWith(vault, ctx, "accepted"))).not.toContain("Berlin");
  });

  it("keeps a genuine fact inside a longer sentence as one body with its exact words", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, SAID, [
      { body: "Ich arbeite gerne morgens", evidence: "Ich arbeite gerne morgens." },
    ]);

    const [record] = recordsWith(vault, ctx, "accepted");
    expect(record?.body).toBe("Ich arbeite gerne morgens.");
    expect(record?.provenance.evidenceSpan).toBe("Ich arbeite gerne morgens.");
    expect(record?.body).not.toContain("Heute");
  });

  it.each([
    ["a German phone number", "Meine Nummer ist 0171 2345678"],
    ["an international phone number", "My number is +1 415 555 0100"],
    ["a North American phone number", "My number is (415) 555-0100"],
    ["a German IBAN", "Meine IBAN ist DE89 3704 0044 0532 0130 00"],
    ["a foreign IBAN", "My IBAN is GB82 WEST 1234 5698 7654 32"],
    ["a customer number", "Meine Kundennummer ist 884213"],
    ["a customer id", "My customer id is 884213"],
    ["a credential", "My password=FAKE-TEST-PLACEHOLDER-VALUE"],
  ])("never stores %s", async (_name, said) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, said, [{ body: said, type: "fact" }]);
    expect(
      conversationMemoryScopes(ctx).flatMap((scope) => vault.listMemoriesByScope(scope)),
    ).toEqual([]);
  });
});

describe("what a fact keeps from the person's words", () => {
  // Lab regression (#4212): storing the model's paraphrase lost the words a later question uses,
  // so the answer received no memory and answer accuracy fell below the baseline.
  it.each([
    [
      "If I preferred tables, I would have told you. I actually like plain text.",
      "Prefers plain text.",
      "I actually like plain text",
      "How do I like my answers formatted?",
    ],
    [
      "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.",
      "Bevorzugt Tabellen bei Zahlen",
      "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst",
      "Wie sollst du mir Zahlen zeigen?",
    ],
  ])(
    "stores the person's words, never the model's paraphrase: %s",
    async (said, body, evidence, question) => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, said, [{ body, evidence, type: "preference" }]);

      expect(liveBodies(vault, ctx)).toEqual([evidence]);
      const request = {
        content: question,
        memory: { enabled: true, budgetTokens: 900, context: {} },
      } as unknown as SendDesktopChatRequest;
      const retrieved = await buildMemoryResult(request, makeDeps(vault, []), ctx);
      expect(suppliedMemoryText(retrieved)).toContain(evidence);
    },
  );

  it("carries a decision's reason in the payload", async () => {
    const vault = makeVault();
    const ctx = context();
    const said = "Ich habe mich für eine lokale Warteschlange entschieden, weil sie offline läuft.";
    await say(vault, ctx, said, [
      {
        body: "Ich habe mich für eine lokale Warteschlange entschieden",
        evidence: "Ich habe mich für eine lokale Warteschlange entschieden",
        type: "decision",
      },
    ]);

    const [record] = recordsWith(vault, ctx, "accepted");
    expect(record?.payload).toEqual({
      kind: "key-value",
      entries: [
        { key: "decision", value: "Ich habe mich für eine lokale Warteschlange entschieden" },
        { key: "reason", value: "sie offline läuft" },
      ],
    });
  });

  it.each(["Ich nutze bis März Tabellen", "I use tables until March"])(
    "closes the validity at a stated end: %s",
    async (said) => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, said, [stated(said)]);

      const [record] = recordsWith(vault, ctx, "accepted");
      expect(record?.validity.validUntil).toBeGreaterThan(Date.now());
    },
  );
});

describe("what stays out of the way of a learned fact", () => {
  it("admits the person's own clause beside someone else's", async () => {
    const vault = makeVault();
    const ctx = context();
    const clause = "ich führe meine Zahlen immer im Wiki";
    await say(vault, ctx, `Frau Ostrander rechnet alles in Excel, ${clause}.`, [stated(clause)]);

    expect(liveBodies(vault, ctx)).toEqual(["Ich führe meine Zahlen immer im Wiki"]);
  });

  it("keeps a fact in the person's own scope, whatever scope the model names", async () => {
    const vault = makeVault();
    const ctx = context();
    const fact = "Ich nutze Tabellen";
    const item = { ...stated(fact), scope: "project" } as ScriptedItem;
    await say(vault, ctx, fact, [item]);

    expect(recordsWith(vault, ctx, "accepted").map((record) => record.scope.kind)).toEqual([
      "user",
    ]);
  });

  it("accepts a thin fact at its actual confidence without replacing an earlier subject", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "Ich bevorzuge Tabellen", [stated("Ich bevorzuge Tabellen")]);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const change = "Ab jetzt lieber Listen in allen langen Berichten";
    await say(
      vault,
      ctx,
      change,
      [{ body: "Bevorzugt Listen", evidence: change, relation: "update", related: 1 }],
      "supervised-coding",
    );

    const accepted = recordsWith(vault, ctx, "accepted");
    expect(accepted).toHaveLength(2);
    expect(accepted.find((record) => record.body === change)?.provenance.confidence).toBe(0.4);
    expect(liveBodies(vault, ctx)).toContain("Ich bevorzuge Tabellen");
    expect(recordsWith(vault, ctx, "proposed")).toEqual([]);
    const request = {
      content: "Bevorzuge ich Tabellen oder Listen in langen Berichten?",
      memory: { enabled: true, budgetTokens: 900, context: {} },
    } as unknown as SendDesktopChatRequest;
    const retrieved = suppliedMemoryText(
      await buildMemoryResult(request, makeDeps(vault, []), ctx),
    );
    expect(retrieved).toContain("Ich bevorzuge Tabellen");
    expect(retrieved).not.toContain(change);
    const relation = sink.events.find((event) => event.op === "memory.learn.relation");
    if (relation === undefined) throw new Error("expected evidence for the independent record");
    expect(
      expectActivityLogProof("memory.learn.relation.line", formatActivityLogProofLine(relation)),
    ).toMatchObject({ label: "update", decision: "new" });
  });

  it("does not replace what the person stated clearly or what lies outside their scope", async () => {
    const vault = makeVault();
    const ctx = context();
    const deps = makeDeps(vault, []);
    await collectMemoryActions(
      deps,
      {
        chatId: "chat-1",
        content: "Merke dir, dass ich Jira nutze.",
        memory: { enabled: true },
      } as never,
      ctx,
    );
    const clear = liveBodies(vault, ctx);
    expect(clear).toHaveLength(1);
    await say(vault, ctx, "Ich nutze kein Jira", [stated("Ich nutze kein Jira")]);

    expect(liveBodies(vault, ctx)).toEqual(
      expect.arrayContaining([...clear, "Ich nutze kein Jira"]),
    );
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
  });

  it("does not learn a fact the person forgot while the capture was still running", async () => {
    const vault = makeVault();
    const ctx = context();
    const statement = "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.";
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
    await say(vault, ctx, statement, [
      { body: "Bevorzugt Tabellen", evidence: "Ich bevorzuge Tabellen" },
    ]);

    expect(liveBodies(vault, ctx)).toEqual([]);
  });

  it("keeps a correction and its link to the older fact together", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "Ich nutze PostgreSQL 14", [stated("Ich nutze PostgreSQL 14")]);
    const faulty: MemoryVaultStore = {
      ...vault,
      applyGraphMutation: (): never => {
        throw new Error("storage refused");
      },
    };
    await say(
      faulty,
      ctx,
      "Ich nutze PostgreSQL 16",
      [stated("Ich nutze PostgreSQL 16")],
      "governed-assist",
    ).catch(() => undefined);

    expect(recordsWith(vault, ctx, "proposed")).toEqual([]);
  });
});

describe("what a pronoun and a team's decision become", () => {
  function userMessage(
    deps: UiHandlerDeps,
    chatId: string,
    content: string,
    at: number,
  ): ReturnType<UiHandlerDeps["store"]["createMessage"]> {
    return deps.store.createMessage({
      chatId,
      role: "user",
      content,
      timestamp: at,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
  }

  it.each([false, true])(
    "binds delayed confirmation to its source before Forget (unrelated later turn: %s)",
    async (unrelatedLaterTurn) => {
      const start = Date.UTC(2026, 0, 1);
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      try {
        const vault = makeVault();
        const base = context();
        const fact = "Ich nutze Vim.";
        let items: readonly ScriptedItem[] = [{ body: fact, type: "fact" }];
        const deps = {
          ...makeDeps(vault, []),
          modelPortFactory: (): ModelPort => scriptedModel(items),
        };
        deps.store.createProject(base.projectId, "Fixture");
        const chatId = deps.store.createChat(base.projectId, "Fixture", "gpt-test").id;
        const ctx = { ...base, conversationId: chatId as ConversationId };
        const first = userMessage(deps, chatId, fact, start);
        await captureSalientFromTurn(
          deps,
          { content: fact, sourceMessageId: first.id, memory: { enabled: true } },
          ctx,
          "gpt-test",
          "ok",
        );
        const repeat = userMessage(deps, chatId, fact, start + 100);
        deps.store.memoryLearning?.markMessage(repeat.id, { surface: "desktop" });
        if (unrelatedLaterTurn) {
          userMessage(deps, chatId, "Was ist zwei plus zwei?", start + 200);
        }
        const position = deps.store.memoryLearning
          ?.listPending(chatId, 10)
          .find((message) => message.id === repeat.id)?.position;
        if (position === undefined) throw new Error("expected the repeated source position");
        items = [{ body: fact, type: "fact", relation: "same", related: 1 }];
        clock.mockReturnValue(start + 300);
        await expect(
          learnStoredTurn(
            deps,
            {
              request: { content: fact, sourceMessageId: repeat.id, memory: { enabled: true } },
              context: ctx,
              modelId: "gpt-test",
              assistantText: "ok",
              surface: "desktop",
              correlationId: "delayed-confirmation",
              parentCorrelationId: "delayed-pass",
              sourcePosition: position,
            },
            new AbortController().signal,
          ),
        ).resolves.toMatchObject({ outcome: "learned" });
        clock.mockReturnValue(start + 400);
        const forget = "Please forget that.";
        userMessage(deps, chatId, forget, start + 400);
        await collectMemoryActions(
          deps,
          { chatId, content: forget, memory: { enabled: true } } as SendDesktopChatRequest,
          ctx,
        );
        expect(liveBodies(vault, ctx)).toEqual(unrelatedLaterTurn ? [fact] : []);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each([
    [
      "German",
      "Ich habe eine neue Regel fuer meine Berichte.",
      "Sie beginnen immer mit einer Zusammenfassung in drei Saetzen.",
      "Meine Berichte beginnen immer mit einer Zusammenfassung in drei Saetzen.",
    ],
    [
      "English",
      "I have a new rule for my reports.",
      "They always begin with a summary in three sentences.",
      "My reports always begin with a summary in three sentences.",
    ],
    [
      "German topic first",
      "Für meine Übergaben habe ich eine neue Regel.",
      "Sie enden immer mit einer Inventarliste.",
      "Meine Übergaben enden immer mit einer Inventarliste.",
    ],
    [
      "English contracted possession",
      "I’ve got a new rule for my packing lists.",
      "They always start with the crate number.",
      "My packing lists always start with the crate number.",
    ],
  ])(
    "drops a bare %s rule announcement while keeping it as pronoun context",
    async (_language, announcement, evidence, body) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const vault = makeVault();
      const base = context();
      let items: readonly ScriptedItem[] = [
        { body: announcement, evidence: announcement, type: "procedural" },
      ];
      const deps = {
        ...makeDeps(vault, []),
        modelPortFactory: (): ModelPort => scriptedModel(items),
      };
      deps.store.createProject(base.projectId, "Fixture");
      const chatId = deps.store.createChat(base.projectId, "Fixture", "gpt-test").id;
      const ctx = { ...base, conversationId: chatId as ConversationId };
      const previous = userMessage(deps, chatId, announcement, 1);
      expect(deps.store.memoryLearning?.markMessage(previous.id, { surface: "desktop" })).toBe(
        true,
      );
      await captureSalientFromTurn(
        deps,
        { content: announcement, sourceMessageId: previous.id, memory: { enabled: true } },
        ctx,
        "gpt-test",
        "ok",
      );

      expect(liveBodies(vault, ctx)).toEqual([]);
      const dropped = sink.events.find((event) => event.op === "memory.learn.dropped");
      if (dropped === undefined) throw new Error("expected announcement drop evidence");
      expect(
        expectActivityLogProof(
          "memory.learn.dropped.line",
          formatActivityLogProofLine(dropped as unknown as Record<string, unknown>),
        ),
      ).toMatchObject({ reason: "not-entailed", count: 1 });
      expect(JSON.stringify(sink.events)).not.toContain(announcement);

      items = [{ body, evidence, type: "procedural" }];
      const current = userMessage(deps, chatId, evidence, 2);
      await captureSalientFromTurn(
        deps,
        { content: evidence, sourceMessageId: current.id, memory: { enabled: true } },
        ctx,
        "gpt-test",
        "ok",
      );
      expect(liveBodies(vault, ctx)).toEqual([body]);
    },
  );

  const pronounClause = "Sie beginnen immer mit einer Zusammenfassung";
  it.each([
    { body: "I use Vim.", evidence: "I use Vim.", content: "I use Vim.", type: "fact", reads: 0 },
    {
      body: "Meine Berichte beginnen immer mit einer Zusammenfassung",
      evidence: pronounClause,
      content: `Vielen Dank. ${pronounClause}.`,
      type: "procedural",
      reads: 1,
    },
  ])(
    "reads the previous turn only for a resolvable clause ($content)",
    async ({ body, evidence, content, type, reads }) => {
      const vault = makeVault();
      const base = context();
      const model = scriptedModel([{ body, evidence, type }]);
      const call = vi.spyOn(model, "call");
      const deps = { ...makeDeps(vault, []), modelPortFactory: (): ModelPort => model };
      const learning = deps.store.memoryLearning;
      if (learning === undefined) throw new Error("missing memory-learning fixture");
      const read = vi.spyOn(learning, "readPreviousUserText");
      deps.store.createProject(base.projectId, "Fixture");
      const chatId = deps.store.createChat(base.projectId, "Fixture", "gpt-test").id;
      const ctx = { ...base, conversationId: chatId as ConversationId };
      const earlier = userMessage(
        deps,
        chatId,
        `${"A ".repeat(4000)}eine Regel fuer meine Berichte.`,
        1,
      );
      expect(learning.markMessage(earlier.id, { surface: "desktop" })).toBe(true);
      const current = userMessage(deps, chatId, content, 2);
      await captureSalientFromTurn(
        deps,
        { content, sourceMessageId: current.id, memory: { enabled: true } },
        ctx,
        "gpt-test",
        "ok",
      );
      const prompt = call.mock.calls[0]?.[0].messages.find(({ role }) => role === "user")?.content;
      expect(liveBodies(vault, ctx)).toEqual([body]);
      expect([
        read.mock.calls.length,
        typeof prompt === "string" ? Buffer.byteLength(prompt) : 0,
      ]).toEqual([
        reads,
        Buffer.byteLength(
          reads === 1
            ? `The person said before (context for pronouns, not a source):\n${earlier.content}\n\nUser said:\n${content}`
            : `User said:\n${content}`,
        ),
      ]);
    },
  );

  it("resolves a pronoun from the person's previous message in the same chat", async () => {
    const vault = makeVault();
    const base = context();
    const body = "Meine Berichte beginnen immer mit einer Zusammenfassung";
    const evidence = "Sie beginnen immer mit einer Zusammenfassung";
    const deps = makeDeps(vault, [{ body, evidence, type: "procedural" }]);
    deps.store.createProject(base.projectId, "Fixture");
    const chatId = deps.store.createChat(base.projectId, "Fixture", "gpt-test").id;
    const ctx = { ...base, conversationId: chatId as ConversationId };
    const previous = userMessage(deps, chatId, "Ich habe eine neue Regel fuer meine Berichte.", 1);
    expect(deps.store.memoryLearning?.markMessage(previous.id, { surface: "desktop" })).toBe(true);
    const current = userMessage(deps, chatId, `${evidence}.`, 2);
    const request = {
      content: current.content,
      sourceMessageId: current.id,
      memory: { enabled: true },
    };
    await captureSalientFromTurn(deps, request, ctx, "gpt-test", "ok");

    expect(liveBodies(vault, ctx)).toEqual([body]);
  });

  it.each([
    [
      "I have a new rule for my invoices.",
      "They must show the currency",
      "My invoices must show the currency",
    ],
    [
      "Für meine Rechnungen habe ich eine neue Regel.",
      "Sie müssen die Währung ausweisen",
      "Meine Rechnungen müssen die Währung ausweisen",
    ],
  ])(
    "learns an unresolved rule after a marked user turn and keeps it once on replay (%s)",
    async (topic, evidence, body) => {
      const vault = makeVault();
      const base = context();
      const deps = makeDeps(vault, [{ body: evidence, evidence, type: "procedural" }]);
      deps.store.createProject(base.projectId, "Fixture");
      const chatId = deps.store.createChat(base.projectId, "Fixture", "gpt-test").id;
      const ctx = { ...base, conversationId: chatId as ConversationId };
      const previous = userMessage(deps, chatId, topic, 1);
      const current = userMessage(deps, chatId, `${evidence}.`, 2);
      const request = {
        content: current.content,
        sourceMessageId: current.id,
        memory: { enabled: true },
      };
      await captureSalientFromTurn(deps, request, ctx, "gpt-test", "ok");
      expect(liveBodies(vault, ctx)).toEqual([]);
      expect(deps.store.memoryLearning?.markMessage(previous.id, { surface: "desktop" })).toBe(
        true,
      );
      await captureSalientFromTurn(deps, request, ctx, "gpt-test", "ok");
      await captureSalientFromTurn(deps, request, ctx, "gpt-test", "ok");
      expect(liveBodies(vault, ctx)).toEqual([body]);
    },
  );

  it("stores a team's decision in the project", async () => {
    const vault = makeVault();
    const ctx = context();
    const decision = "We decided as a team to release only on Tuesdays.";
    await say(vault, ctx, decision, [{ body: decision, about: "team", type: "decision" }]);

    expect(recordsWith(vault, ctx, "accepted").map((record) => record.scope.kind)).toEqual([
      "project",
    ]);
  });

  async function decideThenExplain(
    decision: string,
    explanation: string,
    secondTurn: (decision: string, explanation: string) => readonly ScriptedItem[],
    storedBody = decision,
  ): Promise<{ vault: MemoryVaultStore; ctx: ConversationMemoryRuntimeContext }> {
    const vault = makeVault();
    const base = context();
    let items: readonly ScriptedItem[] = [
      { body: storedBody, evidence: decision, type: "decision" },
    ];
    const deps = {
      ...makeDeps(vault, []),
      modelPortFactory: (): ModelPort => scriptedModel(items),
    };
    deps.store.createProject(base.projectId, "Fixture");
    const chatId = deps.store.createChat(base.projectId, "Fixture", "gpt-test").id;
    const ctx = { ...base, conversationId: chatId as ConversationId };
    const turns = [`${decision}.`, explanation].map((content, index) => {
      const message = userMessage(deps, chatId, content, index + 1);
      deps.store.memoryLearning?.markMessage(message.id, { surface: "desktop" });
      return message;
    });
    for (const [index, message] of turns.entries()) {
      if (index === 1) items = secondTurn(decision, explanation);
      await captureSalientFromTurn(
        deps,
        { content: message.content, sourceMessageId: message.id, memory: { enabled: true } },
        ctx,
        "gpt-test",
        "ok",
      );
    }
    return { vault, ctx };
  }

  const reasonTurns = [
    ["I chose cork for the walls", "Because it absorbs echoes.", "it absorbs echoes"],
    ["I chose cork for the walls", "The reason is that it absorbs echoes.", "it absorbs echoes"],
    ["Ich wähle Kork für die Wände", "Weil er Echos schluckt.", "er Echos schluckt"],
    ["Ich wähle Kork für die Wände", "Der Grund ist, dass er Echos schluckt.", "er Echos schluckt"],
  ] as const;
  // What a model may answer for the reason alone: nothing, or the reason as an update of the decision.
  const modelAnswers = [
    ["nothing", (): readonly ScriptedItem[] => []],
    [
      "an update",
      (decision: string, explanation: string): readonly ScriptedItem[] => [
        {
          body: `${decision} because of the acoustics`,
          evidence: explanation.slice(0, -1),
          type: "decision",
          relation: "update",
          related: 1,
        },
      ],
    ],
  ] as const;

  it.each(
    reasonTurns.flatMap((turn) => modelAnswers.map((answer) => [...turn, ...answer] as const)),
  )(
    "adds the reason given in the next message to the decision before it (%s / %s / %s / model: %s)",
    async (decision, explanation, reason, _model, answer) => {
      const { vault, ctx } = await decideThenExplain(decision, explanation, answer);
      const [stored, ...others] = recordsWith(vault, ctx, "accepted");
      expect(others).toEqual([]);
      expect(stored?.body).toBe(decision);
      expect(stored?.payload).toEqual({
        kind: "key-value",
        entries: [
          { key: "decision", value: decision },
          { key: "reason", value: reason },
        ],
      });
      const [first, second] = stored?.provenance.sourceMessageIds ?? [];
      expect(stored?.provenance.detailSources).toEqual([
        { detail: "reason", sourceMessageId: second },
      ]);
      expect([first, second].every((id) => typeof id === "string")).toBe(true);
      expect(recordsWith(vault, ctx, "superseded")).toHaveLength(1);
    },
  );

  // A lab trace of a decision said again with its reason: the model split the message into the
  // decision, called the "same" as the stored one and labelled the person's or a team's, and the
  // reason as a team's fact.
  const restatedAnswers = [
    ["nothing", (): readonly ScriptedItem[] => []],
    ...(["self", "team"] as const).map(
      (about) =>
        [
          `the decision about ${about}`,
          (decision: string, explanation: string): readonly ScriptedItem[] => [
            {
              body: explanation.split(/,? (?:because|weil) /u)[0] ?? explanation,
              evidence: explanation.split(/,? (?:because|weil) /u)[0] ?? explanation,
              about,
              type: "decision",
              relation: "same",
              related: 1,
            },
            { body: `${decision} is quiet`, evidence: explanation.slice(0, -1), about: "team" },
          ],
        ] as const,
    ),
    [
      "the decision and its reason, both about a team",
      (_decision: string, explanation: string): readonly ScriptedItem[] => [
        {
          body: explanation.split(/,? (?:because|weil) /u)[0] ?? explanation,
          evidence: explanation.split(/,? (?:because|weil) /u)[0] ?? explanation,
          about: "team",
          type: "decision",
        },
        {
          body: explanation.split(/,? (?:because|weil) /u)[1]?.slice(0, -1) ?? explanation,
          evidence: explanation.slice(0, -1),
          about: "team",
        },
      ],
    ],
  ] as const;
  const restatedTurns = [
    [
      "I chose cork for the walls",
      "I keep cork for the walls because it absorbs echoes.",
      "it absorbs echoes",
    ],
    [
      "Ich wähle Kork für die Wände",
      "Ich bleibe bei Kork für die Wände, weil er Echos schluckt.",
      "er Echos schluckt",
    ],
    [
      "I decided to set the review interval to two weeks",
      "I keep the review interval because short cycles catch bugs early.",
      "short cycles catch bugs early",
    ],
    [
      "I decided to set the review interval to two weeks",
      "I decided to set the review interval to two weeks because short cycles catch bugs early.",
      "short cycles catch bugs early",
    ],
    [
      "Ich habe entschieden, das Review-Intervall auf zwei Wochen zu setzen",
      "Ich behalte das Review-Intervall, weil kurze Zyklen Fehler früh finden.",
      "kurze Zyklen Fehler früh finden",
    ],
    [
      "I decided to set the review interval to two weeks",
      "I keep the review interval at two weeks because short cycles catch bugs early.",
      "short cycles catch bugs early",
    ],
    [
      "Ich habe entschieden, das Review-Intervall auf zwei Wochen zu setzen",
      "Ich behalte das Review-Intervall bei zwei Wochen, weil kurze Zyklen Fehler früh finden.",
      "kurze Zyklen Fehler früh finden",
    ],
  ] as const;

  it.each(
    restatedTurns.flatMap((turn) => restatedAnswers.map((answer) => [...turn, ...answer] as const)),
  )(
    "adds the reason of a decision said again in other words (%s / %s / %s / model: %s)",
    async (decision, explanation, reason, _model, answer) => {
      const { vault, ctx } = await decideThenExplain(decision, explanation, answer);
      const [stored, ...others] = recordsWith(vault, ctx, "accepted");
      expect(others).toEqual([]);
      expect(stored?.payload).toEqual({
        kind: "key-value",
        entries: [
          { key: "decision", value: decision },
          { key: "reason", value: reason },
        ],
      });
      const second = stored?.provenance.sourceMessageIds?.[1];
      expect(stored?.provenance.detailSources).toEqual([
        { detail: "reason", sourceMessageId: second },
      ]);
    },
  );

  it.each([
    [
      "I decided to set the review interval to two weeks",
      "Set the review interval to two weeks",
      "I keep the review interval because short cycles catch bugs early.",
      "short cycles catch bugs early",
    ],
    [
      "Ich habe entschieden, das Review-Intervall auf zwei Wochen zu setzen",
      "Review-Intervall auf zwei Wochen setzen",
      "Ich behalte das Review-Intervall, weil kurze Zyklen Fehler früh finden.",
      "kurze Zyklen Fehler früh finden",
    ],
  ])(
    "adds the reason when the model worded the stored decision its own way (%s)",
    async (decision, storedBody, explanation, reason) => {
      const answer = restatedAnswers.at(-1)?.[1];
      if (answer === undefined) throw new Error("expected a model answer");
      const { vault, ctx } = await decideThenExplain(decision, explanation, answer, storedBody);
      const [stored, ...others] = recordsWith(vault, ctx, "accepted");
      expect(others).toEqual([]);
      expect(stored?.payload).toEqual({
        kind: "key-value",
        entries: [
          { key: "decision", value: stored?.body },
          { key: "reason", value: reason },
        ],
      });
    },
  );

  it.each([
    [
      "I decided to set the review interval to two weeks",
      "I don't keep the review interval because it slows us down.",
    ],
    [
      "I decided to set the review interval to two weeks",
      "I keep the review interval short because short cycles catch bugs early.",
    ],
    [
      "Ich habe entschieden, das Review-Intervall auf zwei Wochen zu setzen",
      "Ich behalte das Review-Intervall nicht, weil es uns bremst.",
    ],
    [
      "I decided to remove notes tied to the trip",
      "I keep notes tied to the trip because they record the route.",
    ],
    [
      "Ich habe entschieden, die Notizen auf dem Tablet zu löschen",
      "Ich behalte die Notizen auf dem Tablet, weil sie den Ablauf festhalten.",
    ],
  ])(
    "adds no reason to a decision the next message does not say again (%s / %s)",
    async (decision, explanation) => {
      const { vault, ctx } = await decideThenExplain(decision, explanation, () => []);
      const live = recordsWith(vault, ctx, "accepted").filter((record) => record.body === decision);
      expect(live.map((record) => record.payload ?? null)).toEqual([null]);
      expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
    },
  );

  it.each([
    ["I chose cork for the walls", "Because it was on sale, I chose oak for the floor."],
    ["I chose cork for the walls", "Because of you?"],
    ["I chose cork for the walls", "Cork because it absorbs echoes."],
    ["Ich wähle Kork für die Wände", "Weil es billig war, habe ich Eiche gewählt."],
    ["Ich wähle Kork für die Wände", "Da habe ich noch nichts gekauft."],
  ])(
    "keeps a decision as it is when the next message is not only its reason (%s / %s)",
    async (decision, explanation) => {
      const { vault, ctx } = await decideThenExplain(decision, explanation, () => []);
      const live = recordsWith(vault, ctx, "accepted").filter((record) => record.body === decision);
      expect(live.map((record) => record.payload ?? null)).toEqual([null]);
      expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
    },
  );

  it.each([
    [
      "I decided to enable automatic updates",
      "I decided to disable automatic updates because the restarts interrupt meetings.",
      "the restarts interrupt meetings",
    ],
    [
      "Ich habe entschieden, automatische Updates zu aktivieren",
      "Ich habe entschieden, automatische Updates zu deaktivieren, weil die Neustarts Meetings stören.",
      "die Neustarts Meetings stören",
    ],
  ])(
    "keeps the reason of an opposite decision off the earlier one (%s / %s)",
    async (decision, explanation, reason) => {
      const changed = explanation.split(/,? (?:because|weil) /u)[0] ?? explanation;
      const { vault, ctx } = await decideThenExplain(decision, explanation, () => [
        { body: changed, evidence: changed, type: "decision", relation: "update", related: 1 },
      ]);
      const records = [
        ...recordsWith(vault, ctx, "accepted"),
        ...recordsWith(vault, ctx, "superseded"),
      ];
      const reasonOf = (body: string): readonly string[] =>
        records
          .filter((record) => record.body === body)
          .flatMap((record) =>
            record.payload?.kind === "key-value"
              ? record.payload.entries
                  .filter(({ key }) => key === "reason")
                  .map(({ value }) => value)
              : [],
          );
      expect(reasonOf(decision)).toEqual([]);
      expect(reasonOf(changed)).toEqual([reason]);
    },
  );

  it.each([
    [
      ["I chose cork for the walls", "I chose cork for the floor"],
      "I keep cork because it absorbs noise.",
    ],
    [
      ["Ich wähle Kork für die Wände", "Ich wähle Kork für den Boden"],
      "Ich behalte Kork, weil er Lärm schluckt.",
    ],
  ])(
    "changes neither of two decisions a model calls the same as a restatement fits both (%j)",
    async (decisions, explanation) => {
      const vault = makeVault();
      const base = context();
      const pair = decisions.map((decision) => `${decision}.`).join(" ");
      const head = explanation.split(/,? (?:because|weil) /u)[0] ?? explanation;
      let items: readonly ScriptedItem[] = decisions.map((body) => ({
        body,
        evidence: body,
        type: "decision",
      }));
      const deps = {
        ...makeDeps(vault, []),
        modelPortFactory: (): ModelPort => scriptedModel(items),
      };
      deps.store.createProject(base.projectId, "Fixture");
      const chatId = deps.store.createChat(base.projectId, "Fixture", "gpt-test").id;
      const ctx = { ...base, conversationId: chatId as ConversationId };
      for (const [index, content] of [pair, explanation].entries()) {
        const message = userMessage(deps, chatId, content, index + 1);
        deps.store.memoryLearning?.markMessage(message.id, { surface: "desktop" });
        if (index === 1) {
          items = [{ body: head, evidence: head, type: "decision", relation: "same", related: 1 }];
        }
        await captureSalientFromTurn(
          deps,
          { content, sourceMessageId: message.id, memory: { enabled: true } },
          ctx,
          "gpt-test",
          "ok",
        );
      }
      const stored = recordsWith(vault, ctx, "accepted").filter((record) =>
        decisions.includes(record.body),
      );
      expect(stored.map((record) => record.payload ?? null)).toEqual([null, null]);
      expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
    },
  );

  it("ties a reason only to the one decision the previous message states", async () => {
    const vault = makeVault();
    const base = context();
    const pair = "I chose cork for the walls and I chose oak for the floor";
    let items: readonly ScriptedItem[] = [
      { body: "I chose cork for the walls", type: "decision" },
      { body: "I chose oak for the floor", type: "decision" },
    ];
    const deps = {
      ...makeDeps(vault, []),
      modelPortFactory: (): ModelPort => scriptedModel(items),
    };
    deps.store.createProject(base.projectId, "Fixture");
    const chatId = deps.store.createChat(base.projectId, "Fixture", "gpt-test").id;
    const ctx = { ...base, conversationId: chatId as ConversationId };
    for (const [index, content] of [`${pair}.`, "Because it is quiet."].entries()) {
      const message = userMessage(deps, chatId, content, index + 1);
      deps.store.memoryLearning?.markMessage(message.id, { surface: "desktop" });
      if (index === 1) items = [];
      await captureSalientFromTurn(
        deps,
        { content, sourceMessageId: message.id, memory: { enabled: true } },
        ctx,
        "gpt-test",
        "ok",
      );
    }
    const stored = recordsWith(vault, ctx, "accepted");
    expect(stored).toHaveLength(2);
    expect(stored.map((record) => record.payload ?? null)).toEqual([null, null]);
  });
});

// The person changes a stored fact while the model call of a capture is still running.
function changingDuringCall(model: ModelPort, change: () => void): ModelPort {
  let changed = false;
  return {
    call(request, signal): Promise<NormalizedResponse> {
      if (!changed) {
        changed = true;
        change();
      }
      return model.call(request, signal);
    },
  };
}

function changeWhileRunning(vault: MemoryVaultStore, ctx: ConversationMemoryRuntimeContext): void {
  const [older] = recordsWith(vault, ctx, "accepted");
  if (older === undefined) throw new Error("expected a stored fact");
  vault.updateMemory(older.id, { tags: ["edited"] }, older.updatedAt + 1);
}

describe("a replacement that cannot complete", () => {
  async function replaceWith(
    fault: (vault: MemoryVaultStore) => MemoryVaultStore,
  ): Promise<{ vault: MemoryVaultStore; ctx: ConversationMemoryRuntimeContext; failures: number }> {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "Ich nutze PostgreSQL 14", [stated("Ich nutze PostgreSQL 14")]);
    let failures = 0;
    const deps: UiHandlerDeps = {
      ...makeDeps(fault(vault), [stated("Ich nutze PostgreSQL 16")]),
      diagnostics: {
        record: (): void => {
          failures += 1;
        },
      },
    };
    await captureSalientFromTurn(
      deps,
      { content: "Ich nutze PostgreSQL 16", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    return { vault, ctx, failures };
  }

  it("keeps the older fact and reports the failure when the transaction throws", async () => {
    const { vault, ctx, failures } = await replaceWith((real) => ({
      ...real,
      applyGraphMutation: (): never => {
        throw new Error("storage refused");
      },
    }));

    expect(liveBodies(vault, ctx)).toEqual(["Ich nutze PostgreSQL 14"]);
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
    expect(failures).toBeGreaterThan(0);
  });

  it("keeps the fact the person changed while the capture was still running", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "Ich nutze PostgreSQL 14", [stated("Ich nutze PostgreSQL 14")]);
    let failures = 0;
    const deps: UiHandlerDeps = {
      ...makeDeps(vault, [stated("Ich nutze PostgreSQL 16")]),
      modelPortFactory: () =>
        changingDuringCall(scriptedModel([stated("Ich nutze PostgreSQL 16")]), () => {
          changeWhileRunning(vault, ctx);
        }),
      diagnostics: {
        record: (diagnostic): void => {
          if (diagnostic.source === "memory-salience.settleCandidate") failures += 1;
        },
      },
    };
    await captureSalientFromTurn(
      deps,
      { content: "Ich nutze PostgreSQL 16", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );

    expect(liveBodies(vault, ctx)).toEqual(["Ich nutze PostgreSQL 14"]);
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
    expect(failures).toBe(1);
  });

  it("still settles the turn's other facts when one replacement lost its race", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "Ich nutze PostgreSQL 14", [stated("Ich nutze PostgreSQL 14")]);
    const items = [stated("Ich nutze PostgreSQL 16"), stated("Ich trinke gern Tee")];
    let failures = 0;
    const deps: UiHandlerDeps = {
      ...makeDeps(vault, items),
      modelPortFactory: () =>
        changingDuringCall(scriptedModel(items), () => {
          changeWhileRunning(vault, ctx);
        }),
      diagnostics: {
        record: (diagnostic): void => {
          if (diagnostic.source === "memory-salience.settleCandidate") failures += 1;
        },
      },
    };
    await captureSalientFromTurn(
      deps,
      { content: "Ich nutze PostgreSQL 16. Ich trinke gern Tee.", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );

    expect([...liveBodies(vault, ctx)].sort()).toEqual([
      "Ich nutze PostgreSQL 14",
      "Ich trinke gern Tee",
    ]);
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
    expect(failures).toBe(1);
  });
});

describe("learning leaves body-free evidence", () => {
  it("counts reasons retained with related decisions without recording their words", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const vault = makeVault();
    const first = "I chose cork for the walls";
    const second = "I chose slate for the floor";
    const correlationId = "reason-capture-fixture";
    await captureSalientFromTurn(
      makeDeps(
        vault,
        [first, second].map((claim) => ({ ...stated(claim), type: "decision" })),
      ),
      {
        content: `${first} because it absorbs echoes; ${second} because it handles spills.`,
        memory: { enabled: true },
      },
      context(),
      "gpt-test",
      "ok",
      "desktop",
      correlationId,
    );

    const event = sink.events.find((line) => line.op === "memory.learn.extraction");
    if (event === undefined) throw new Error("expected an extraction line");
    expect(event).toMatchObject({ correlationId });
    expect(event.errorKind).toBeUndefined();
    const line = formatActivityLogProofLine(event);
    // The model proposed both decisions; the stated text only completes their evidence, so both
    // count as the model's and none as a fallback-only fact (#4684).
    const proof = expectActivityLogProof("memory.learn.extraction.line", line);
    expect(proof).toMatchObject({ admittedCount: 2, decisionReasonCount: 2 });
    expect(proof).not.toHaveProperty("statedFactCount");
    expect(line).not.toContain("absorbs echoes");
    expect(line).not.toContain("handles spills");
  });

  it("reports rendered decision details without recording the reason", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const vault = makeVault();
    const ctx = context();
    const body = "I chose cork for the walls";
    const reason = "it absorbs echoes";
    await say(vault, ctx, `${body} because ${reason}.`, [{ ...stated(body), type: "decision" }]);
    const request = {
      content: "Why did I choose cork?",
      memory: { enabled: true, budgetTokens: 200, context: {} },
    } as unknown as SendDesktopChatRequest;
    const correlationId = "decision-recall-fixture";
    const result = await buildMemoryResult(
      request,
      makeDeps(vault, []),
      ctx,
      undefined,
      correlationId,
    );
    expect(suppliedMemoryText(result)).toContain(reason);
    const event = sink.events.find((line) => line.op === "memory.retrieval.decision-details");
    if (event === undefined) throw new Error("expected a retrieval line");
    expect(event.correlationId).toBe(correlationId);
    expect(event.errorKind).toBeUndefined();
    const line = formatActivityLogProofLine(event);
    expect(expectActivityLogProof("memory.retrieval.decision-details.line", line)).toMatchObject({
      count: 1,
    });
    expect(line).not.toContain(reason);
  });

  it.each([
    ["I chose cork for the walls", "the supplier quote is confidential", "Why did I choose cork?"],
    ["Ich wähle Kork für die Wände", "das Angebot vertraulich ist", "Warum habe ich Kork gewählt?"],
  ])(
    "keeps a stored reason more sensitive than its record out of recall (%s)",
    async (body, reason, question) => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, `${body}, weil es leicht ist; ${body} because it is light.`, [
        { ...stated(body), type: "decision" },
      ]);
      const [learned] = recordsWith(vault, ctx, "accepted");
      if (learned === undefined) throw new Error("expected a learned decision");
      expect(learned.provenance.sensitivity).toBe("public");
      // A record learned before details were classified keeps its public label.
      vault.updateMemory(
        learned.id,
        {
          payload: {
            kind: "key-value",
            entries: [
              { key: "decision", value: learned.body },
              { key: "reason", value: reason },
            ],
          },
        },
        learned.updatedAt + 1,
      );
      const request = {
        content: question,
        memory: { enabled: true, budgetTokens: 200, context: {} },
      } as unknown as SendDesktopChatRequest;
      const result = await buildMemoryResult(request, makeDeps(vault, []), ctx);
      expect(suppliedMemoryText(result)).toContain(learned.body);
      expect(suppliedMemoryText(result)).not.toContain(reason);
      // The learner compares known details itself and never shows them to the model.
      const prompts: string[] = [];
      const model = scriptedModel([]);
      const deps = {
        ...makeDeps(vault, []),
        modelPortFactory: (): ModelPort => ({
          call: (call, signal): Promise<NormalizedResponse> => {
            prompts.push(JSON.stringify(call.messages));
            return model.call(call, signal);
          },
        }),
      };
      await captureSalientFromTurn(
        deps,
        { content: question, memory: { enabled: true } },
        ctx,
        "gpt-test",
        "ok",
      );
      expect(prompts.join("\n")).toContain(learned.body);
      expect(prompts.join("\n")).not.toContain(reason);
    },
  );

  it.each([
    {
      choice: "I chose ash",
      reasoned: "I chose ash because it stays straight.",
      reason: "it stays straight",
      compared: "I compared oak and ash for the handles. I chose ash.",
      comparison: "I compared oak and ash for the handles",
    },
    {
      choice: "Ich wähle Esche",
      reasoned: "Ich wähle Esche, weil sie gerade bleibt.",
      reason: "sie gerade bleibt",
      compared: "Ich habe Eiche und Esche für die Griffe verglichen. Ich wähle Esche.",
      comparison: "Ich habe Eiche und Esche für die Griffe verglichen",
    },
  ])("adds newly stated details to a known decision ($choice)", async (row) => {
    const vault = makeVault();
    const ctx = context();
    const decision = { ...stated(row.choice), type: "decision" };
    await say(vault, ctx, `${row.choice}.`, [decision]);
    expect(recordsWith(vault, ctx, "accepted").map((record) => record.payload)).toEqual([
      undefined,
    ]);
    const detailsOf = (): readonly unknown[] =>
      recordsWith(vault, ctx, "accepted").map((record) => record.payload);

    await say(vault, ctx, row.reasoned, [decision]);
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    expect(detailsOf()).toEqual([
      {
        kind: "key-value",
        entries: [
          { key: "decision", value: row.choice },
          { key: "reason", value: row.reason },
        ],
      },
    ]);

    // A later comparison joins the reason already known instead of replacing it.
    await say(vault, ctx, row.compared, []);
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    expect(detailsOf()).toEqual([
      {
        kind: "key-value",
        entries: [
          { key: "decision", value: row.choice },
          { key: "reason", value: row.reason },
          { key: "comparison", value: row.comparison },
        ],
      },
    ]);

    // Saying it again with nothing new only confirms it.
    const before = recordsWith(vault, ctx, "accepted").map((record) => record.id);
    await say(vault, ctx, row.reasoned, [decision]);
    expect(recordsWith(vault, ctx, "accepted").map((record) => record.id)).toEqual(before);
  });

  it.each([
    {
      choice: "I chose ash",
      reasoned: "I chose ash because it stays straight.",
      reason: "it stays straight",
      badReason: "I compared oak and ash for the handles. I chose ash because it\fbends.",
      comparison: "I compared oak and ash for the handles",
    },
    {
      choice: "Ich wähle Esche",
      reasoned: "Ich wähle Esche, weil sie gerade bleibt.",
      reason: "sie gerade bleibt",
      badReason:
        "Ich habe Eiche und Esche für die Griffe verglichen. Ich wähle Esche, weil sie\fbiegt.",
      comparison: "Ich habe Eiche und Esche für die Griffe verglichen",
    },
  ])("keeps what the person set on a decision that gains details ($choice)", async (row) => {
    const vault = makeVault();
    const ctx = context();
    const decision = { ...stated(row.choice), type: "decision" };
    await say(vault, ctx, `${row.choice}.`, [decision]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected a learned decision");
    const validUntil = first.validity.validFrom + 30 * 24 * 60 * 60 * 1000;
    vault.updateMemory(
      first.id,
      {
        pinned: true,
        tags: ["workshop"],
        validity: { ...first.validity, validUntil },
      },
      first.updatedAt + 1,
    );

    await say(vault, ctx, row.reasoned, [decision]);
    const [reasoned] = recordsWith(vault, ctx, "accepted");
    expect(reasoned?.id).not.toBe(first.id);
    expect(reasoned).toMatchObject({
      pinned: true,
      tags: ["workshop"],
      validity: { validUntil },
    });
    expect(reasoned?.payload).toMatchObject({
      entries: [{}, { key: "reason", value: row.reason }],
    });

    // A comparison with an invalid new reason keeps the stored reason.
    await say(vault, ctx, row.badReason, []);
    const [compared] = recordsWith(vault, ctx, "accepted");
    expect(compared?.id).not.toBe(reasoned?.id);
    expect(compared?.payload).toEqual({
      kind: "key-value",
      entries: [
        { key: "decision", value: row.choice },
        { key: "reason", value: row.reason },
        { key: "comparison", value: row.comparison },
      ],
    });
    expect(compared).toMatchObject({ pinned: true, tags: ["workshop"], validity: { validUntil } });
  });

  it.each([
    ["Ich arbeite bei Acme", "Ich arbeite bei Acme bis Dezember 2027."],
    ["I work at Acme", "I work at Acme until December 2027."],
  ])("keeps the pin and tags of a fact restated with an end date (%s)", async (fact, bounded) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, fact, [stated(fact)]);
    const [original] = recordsWith(vault, ctx, "accepted");
    if (original === undefined) throw new Error("expected a learned fact");
    vault.updateMemory(original.id, { pinned: true, tags: ["work"] }, original.updatedAt + 1);

    const repeat = { body: fact, evidence: fact, relation: "update", related: 1 } as const;
    await say(vault, ctx, bounded, [repeat]);
    const [restated] = recordsWith(vault, ctx, "accepted");
    expect(restated?.id).not.toBe(original.id);
    expect(new Date(restated?.validity.validUntil ?? 0).getUTCFullYear()).toBe(2027);
    expect(restated).toMatchObject({ pinned: true, tags: ["work"] });
  });

  it.each([
    {
      choice: "I chose cork for the walls",
      compared:
        "I compared cork and felt for the walls. I chose cork for the walls. I chose slate for the floor.",
      companion: "I chose slate for the floor",
      reason: (index: number): string =>
        `I chose cork for the walls because of quote ${String(index)}.`,
      updates: 18,
      ask: "Besides cork, what else did I choose?",
    },
    {
      // A healthy history longer than any fixed walk bound.
      choice: "I chose cork for the walls",
      compared:
        "I compared cork and felt for the walls. I chose cork for the walls. I chose slate for the floor.",
      companion: "I chose slate for the floor",
      reason: (index: number): string =>
        `I chose cork for the walls because of quote ${String(index)}.`,
      updates: 70,
      ask: "Besides cork, what else did I choose?",
    },
    {
      choice: "Ich wähle Kork für die Wände",
      compared:
        "Ich habe Kork und Filz für die Wände verglichen. Ich wähle Kork für die Wände. Ich wähle Schiefer für den Boden.",
      companion: "Ich wähle Schiefer für den Boden",
      reason: (index: number): string =>
        `Ich wähle Kork für die Wände, weil Angebot ${String(index)} passt.`,
      updates: 18,
      ask: "Was habe ich außer Kork sonst gewählt?",
    },
  ])(
    "keeps the message of a later comparison past the source cap ($choice)",
    // Twenty learned turns through the real capture path take longer than one.
    { timeout: 120_000 },
    async (row) => {
      const vault = makeVault();
      const ctx = context();
      let turn = 0;
      const sayIn = (content: string): Promise<unknown> => {
        turn += 1;
        const request = {
          content,
          memory: { enabled: true },
          sourceMessageId: `turn-${String(turn)}`,
        };
        return captureSalientFromTurn(makeDeps(vault, []), request, ctx, "gpt-test", "ok");
      };
      await sayIn(`${row.choice}.`);
      await sayIn(row.compared);
      const live = (): readonly MemoryRecord[] => recordsWith(vault, ctx, "accepted");
      const companion = live().find((record) => record.body === row.companion);
      const comparisonSource = companion?.provenance.sourceMessageIds?.[0];
      expect(comparisonSource).toBeDefined();
      for (let index = 0; index < row.updates; index += 1) await sayIn(row.reason(index));
      const decision = live().find((record) => record.body === row.choice);
      const sources = decision?.provenance.sourceMessageIds ?? [];
      expect(sources).toHaveLength(16);
      expect(sources).toContain(comparisonSource);
      expect(JSON.stringify(decision?.payload)).toContain('"comparison"');
      const recalled = retrieveMemoryContext(
        {
          scopes: conversationMemoryScopes(ctx),
          nowMs: Date.now() + 1000,
          queryText: row.ask,
          strictRelevanceFloor: true,
        },
        { listByScope: () => live() },
      );
      expect(recalled.included.map(({ memoryId }) => memoryId)).toContain(companion?.id);
    },
  );

  it.each([
    {
      together: "I chose cork for the walls because it is light. I chose slate for the floor.",
      changed: "I chose wool instead for the walls because it is light.",
      choice: "I chose wool instead for the walls",
      companion: "I chose slate for the floor",
      ask: "Besides wool, what else did I choose in that message?",
    },
    {
      together:
        "Ich wähle Kork für die Wände, weil das Material leicht ist. Ich wähle Schiefer für den Boden.",
      changed: "Ich wähle stattdessen Wolle für die Wände, weil das Material leicht ist.",
      choice: "Ich wähle stattdessen Wolle für die Wände",
      companion: "Ich wähle Schiefer für den Boden",
      ask: "Was habe ich in dieser Nachricht außer Wolle sonst gewählt?",
    },
  ])(
    "ties a changed decision only to its own message, even with the same reason ($choice)",
    async (row) => {
      const vault = makeVault();
      const ctx = context();
      let turn = 0;
      const sayIn = (content: string, items: readonly ScriptedItem[]): Promise<unknown> => {
        turn += 1;
        const request = {
          content,
          memory: { enabled: true },
          sourceMessageId: `turn-${String(turn)}`,
        };
        return captureSalientFromTurn(makeDeps(vault, items), request, ctx, "gpt-test", "ok");
      };
      await sayIn(row.together, []);
      const live = (): readonly MemoryRecord[] => recordsWith(vault, ctx, "accepted");
      const before = live().map((record) => record.id);
      // The model reads the new choice as a change of the first one.
      const change = { body: row.choice, evidence: row.choice, type: "decision" } as const;
      await sayIn(row.changed, [{ ...change, relation: "update", related: 1 }]);
      expect(live()).toHaveLength(2);
      expect(live().filter((record) => before.includes(record.id))).toHaveLength(1);
      const decision = live().find((record) => record.body.includes(row.choice));
      const companion = live().find((record) => record.body === row.companion);
      expect(companion).toBeDefined();
      // The reason is stated again in the new message, so the changed decision rests on it alone.
      expect(decision?.provenance.sourceMessageIds).toEqual(["turn-2"]);
      expect(decision?.provenance.detailSources).toEqual([
        { detail: "reason", sourceMessageId: "turn-2" },
      ]);
      const recalled = retrieveMemoryContext(
        {
          scopes: conversationMemoryScopes(ctx),
          nowMs: Date.now() + 1000,
          queryText: row.ask,
          strictRelevanceFloor: true,
        },
        { listByScope: () => live() },
      );
      const included = recalled.included.map(({ memoryId }) => memoryId);
      expect(included).toContain(decision?.id);
      expect(included).not.toContain(companion?.id);
    },
  );

  it.each([
    {
      choice: "I chose cork for the walls",
      together: "I chose cork for the walls. I chose slate for the floor.",
      companion: "I chose slate for the floor",
      path: "confirmed",
      again: (): string => "I chose cork for the walls.",
      ask: "Besides cork, what else did I choose?",
    },
    {
      choice: "I chose cork for the walls",
      together: "I chose cork for the walls. I chose slate for the floor.",
      companion: "I chose slate for the floor",
      path: "reason updated",
      again: (index: number): string =>
        `I chose cork for the walls because of quote ${String(index)}.`,
      ask: "Besides cork, what else did I choose?",
    },
    {
      choice: "Ich wähle Kork für die Wände",
      together: "Ich wähle Kork für die Wände. Ich wähle Schiefer für den Boden.",
      companion: "Ich wähle Schiefer für den Boden",
      path: "confirmed",
      again: (): string => "Ich wähle Kork für die Wände.",
      ask: "Was habe ich außer Kork sonst gewählt?",
    },
  ])(
    "keeps the message a companion was stated in past the source cap ($companion, $path)",
    // Twenty learned turns through the real capture path take longer than one.
    { timeout: 120_000 },
    async (row) => {
      const vault = makeVault();
      const ctx = context();
      let turn = 0;
      const sayIn = (content: string): Promise<unknown> => {
        turn += 1;
        const request = {
          content,
          memory: { enabled: true },
          sourceMessageId: `turn-${String(turn)}`,
        };
        return captureSalientFromTurn(makeDeps(vault, []), request, ctx, "gpt-test", "ok");
      };
      await sayIn(`${row.choice}.`);
      await sayIn(row.together);
      const live = (): readonly MemoryRecord[] => recordsWith(vault, ctx, "accepted");
      const companion = live().find((record) => record.body === row.companion);
      expect(companion?.provenance.sourceMessageIds).toEqual(["turn-2"]);
      for (let index = 0; index < 20; index += 1) await sayIn(row.again(index));
      const decision = live().find((record) => record.body === row.choice);
      const sources = decision?.provenance.sourceMessageIds ?? [];
      expect(sources).toHaveLength(16);
      expect(sources).toContain("turn-2");
      const recalled = retrieveMemoryContext(
        {
          scopes: conversationMemoryScopes(ctx),
          nowMs: Date.now() + 1000,
          queryText: row.ask,
          strictRelevanceFloor: true,
        },
        { listByScope: () => live() },
      );
      expect(recalled.included.map(({ memoryId }) => memoryId)).toContain(companion?.id);
    },
  );
  it(
    "reads which messages link a decision only when one must give way, and survives a failed read",
    {
      timeout: 120_000,
    },
    async () => {
      const vault = makeVault();
      const ctx = context();
      let reads = 0;
      let broken = false;
      const store: MemoryVaultStore = {
        ...vault,
        listSharedSourceMessageIds: (scope, sources, excluded) => {
          reads += 1;
          if (broken) throw new Error("unreadable source index");
          return vault.listSharedSourceMessageIds(scope, sources, excluded);
        },
      };
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      let turn = 0;
      const sayIn = (content: string): Promise<unknown> => {
        turn += 1;
        const request = {
          content,
          memory: { enabled: true },
          sourceMessageId: `turn-${String(turn)}`,
        };
        const deps = { ...makeDeps(store, []), diagnostics };
        return captureSalientFromTurn(deps, request, ctx, "gpt-test", "ok");
      };
      const choice = "I chose cork for the walls";
      await sayIn(`${choice}.`);
      await sayIn(`${choice}. I chose slate for the floor.`);
      for (let index = 0; index < 14; index += 1) {
        await sayIn(`${choice} because of quote ${String(index)}.`);
      }
      const live = (): readonly MemoryRecord[] => recordsWith(vault, ctx, "accepted");
      const sources = (): readonly string[] =>
        live().find((record) => record.body === choice)?.provenance.sourceMessageIds ?? [];
      // Sixteen sources fit, so no message had to give way and nothing was read.
      expect(sources()).toHaveLength(16);
      expect(reads).toBe(0);
      broken = true;
      await sayIn(`${choice} because of quote 99. I chose wool for the roof.`);
      expect(reads).toBeGreaterThan(0);
      expect(sources()).toHaveLength(16);
      expect(sources()[0]).toBe("turn-1");
      expect(sources().at(-1)).toBe(`turn-${String(turn)}`);
      expect(live().map((record) => record.body)).toContain("I chose wool for the roof");
      expect(diagnostics.record).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "memory.salience.capture",
          source: "memory-salience.sharedSourceReader",
        }),
      );
    },
  );

  it.each([
    {
      first: "I chose cork for the walls.",
      reason: "I chose cork for the walls because it is quiet.",
      next: "I compared cork and felt for the walls. I chose cork for the walls. I chose slate for the floor.",
      companion: "I chose slate for the floor",
    },
    {
      first: "Ich wähle Kork für die Wände.",
      reason: "Ich wähle Kork für die Wände, weil er leise ist.",
      next: "Ich habe Kork und Filz für die Wände verglichen. Ich wähle Kork für die Wände. Ich wähle Schiefer für den Boden.",
      companion: "Ich wähle Schiefer für den Boden",
    },
  ])(
    "learns a detail update without reading the decision's history ($companion)",
    { timeout: 30_000 },
    async (row) => {
      const vault = makeVault();
      const ctx = context();
      const sayIn = (store: MemoryVaultStore, content: string, id: string): Promise<unknown> =>
        captureSalientFromTurn(
          makeDeps(store, []),
          { content, memory: { enabled: true }, sourceMessageId: id },
          ctx,
          "gpt-test",
          "ok",
        );
      await sayIn(vault, row.first, "turn-1");
      const [original] = recordsWith(vault, ctx, "accepted");
      await sayIn(vault, row.reason, "turn-2");
      const [withReason] = recordsWith(vault, ctx, "accepted");
      expect(withReason?.id).not.toBe(original?.id);
      // The history is unreadable, record and edge alike: the write reads neither.
      const broken: MemoryVaultStore = {
        ...vault,
        getMemory: (id, scopes) => {
          if (id === original?.id) throw new Error("unreadable record");
          return vault.getMemory(id, scopes);
        },
        listIncomingEdges: (id) => {
          if (id === withReason?.id) throw new Error("unreadable edge");
          return vault.listIncomingEdges(id);
        },
      };
      await sayIn(broken, row.next, "turn-3");
      const live = recordsWith(vault, ctx, "accepted");
      expect(live.map((record) => record.body)).toContain(row.companion);
      const decision = live.find(
        (record) => record.type === "decision" && record.body !== row.companion,
      );
      expect(JSON.stringify(decision?.payload)).toContain('"comparison"');
      // Each detail names the message it came from, so no earlier record has to tell.
      expect(decision?.provenance.sourceMessageIds).toEqual(["turn-1", "turn-2", "turn-3"]);
      expect(decision?.provenance.detailSources).toEqual([
        { detail: "comparison", sourceMessageId: "turn-3" },
        { detail: "reason", sourceMessageId: "turn-2" },
      ]);
    },
  );

  it.each([
    {
      body: "I chose ash",
      said: "I chose ash because it stays straight.",
      reason: "it stays straight",
    },
    {
      body: "Ich wähle Esche",
      said: "Ich wähle Esche, weil sie gerade bleibt.",
      reason: "sie gerade bleibt",
    },
  ])(
    "adds a new reason to a decision the model did not know but the Vault holds ($body)",
    async (row) => {
      const vault = makeVault();
      const ctx = context();
      const sayIn = (store: MemoryVaultStore, content: string, id: string): Promise<unknown> =>
        captureSalientFromTurn(
          makeDeps(store, [{ body: row.body, evidence: content.slice(0, -1), type: "decision" }]),
          { content, memory: { enabled: true }, sourceMessageId: id },
          ctx,
          "gpt-test",
          "ok",
        );
      await sayIn(vault, `${row.body}.`, "turn-1");
      // The learner's bounded snapshot misses the decision; only the Vault's duplicate check finds it.
      await sayIn({ ...vault, listMemoriesByScope: () => [] }, row.said, "turn-2");
      const [decision, ...others] = recordsWith(vault, ctx, "accepted");
      expect(others).toEqual([]);
      expect(decision?.body).toBe(row.body);
      expect(decision?.payload).toMatchObject({
        kind: "key-value",
        entries: expect.arrayContaining([{ key: "reason", value: row.reason }]) as unknown,
      });
      expect(decision?.provenance.sourceMessageIds).toEqual(["turn-1", "turn-2"]);
      expect(decision?.provenance.detailSources).toEqual([
        { detail: "reason", sourceMessageId: "turn-2" },
      ]);
      expect(recordsWith(vault, ctx, "superseded")).toHaveLength(1);
    },
  );

  it("only confirms a decision outside the snapshot that changed after the learner started", async () => {
    const vault = makeVault();
    const ctx = context();
    const body = "I chose ash";
    const sayIn = (store: MemoryVaultStore, content: string, id: string): Promise<unknown> =>
      captureSalientFromTurn(
        makeDeps(store, [{ body, evidence: content.slice(0, -1), type: "decision" }]),
        { content, memory: { enabled: true }, sourceMessageId: id },
        ctx,
        "gpt-test",
        "ok",
      );
    await sayIn(vault, `${body}.`, "turn-1");
    // The stored decision reads as written after the learner read its snapshot.
    const later = (id: MemoryId): MemoryRecord | undefined => {
      const record = vault.getMemory(id);
      return record === undefined ? undefined : { ...record, updatedAt: Date.now() + 60_000 };
    };
    const store = {
      ...vault,
      listMemoriesByScope: (): readonly MemoryRecord[] => [],
      getMemory: later,
    };
    await sayIn(store, "I chose ash because it stays straight.", "turn-2");
    const [decision] = recordsWith(vault, ctx, "accepted");
    expect(JSON.stringify(decision?.payload ?? null)).not.toContain("stays straight");
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
  });

  it("adds the message to a decision the model did not know but the Vault already holds", async () => {
    const vault = makeVault();
    const ctx = context();
    const body = "I chose cork for the walls";
    const item = { body, evidence: body, type: "decision" as const, relation: "new" as const };
    const sayIn = (store: MemoryVaultStore, id: string): Promise<unknown> =>
      captureSalientFromTurn(
        makeDeps(store, [{ ...item, related: null }]),
        { content: `${body}.`, memory: { enabled: true }, sourceMessageId: id },
        ctx,
        "gpt-test",
        "ok",
      );
    await sayIn(vault, "turn-1");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    // The learner's snapshot misses the decision, so only the Vault's duplicate check finds it.
    await sayIn({ ...vault, listMemoriesByScope: () => [] }, "turn-2");
    const [decision] = recordsWith(vault, ctx, "accepted");
    expect(decision?.provenance.sourceMessageIds).toEqual(["turn-1", "turn-2"]);
    const relations = sink.events.filter((event) => event.op === "memory.learn.relation");
    expect(relations.map((event) => event.extra?.confirmingSource)).toContain("recorded");
  });

  it.each([
    {
      choice: "I chose cork for the walls.",
      repeated: "I chose cork for the walls. I chose slate for the floor.",
      companion: "I chose slate for the floor",
      ask: "Besides cork, what else did I choose in that message?",
    },
    {
      choice: "Ich wähle Kork für die Wände.",
      repeated: "Ich wähle Kork für die Wände. Ich wähle Schiefer für den Boden.",
      companion: "Ich wähle Schiefer für den Boden",
      ask: "Was habe ich außer Kork in derselben Nachricht noch gewählt?",
    },
  ])(
    "recalls a decision stated beside one whose sources are full ($companion)",
    { timeout: 60_000 },
    async (row) => {
      const vault = makeVault();
      const ctx = context();
      let turn = 0;
      const sayIn = (content: string): Promise<unknown> => {
        turn += 1;
        const request = {
          content,
          memory: { enabled: true },
          sourceMessageId: `turn-${String(turn)}`,
        };
        return captureSalientFromTurn(makeDeps(vault, []), request, ctx, "gpt-test", "ok");
      };
      for (let index = 0; index < 16; index += 1) await sayIn(row.choice);
      const live = (): readonly MemoryRecord[] => recordsWith(vault, ctx, "accepted");
      expect(live()[0]?.provenance.sourceMessageIds).toHaveLength(16);
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      await sayIn(row.repeated);
      // The relation says that the message joined only after the oldest source gave way.
      const relations = sink.events.filter((event) => event.op === "memory.learn.relation");
      expect(relations.map((event) => event.extra?.confirmingSource)).toContain(
        "recorded-evicting",
      );
      const named = live().find((record) => record.body !== row.companion);
      const companion = live().find((record) => record.body === row.companion);
      const sources = named?.provenance.sourceMessageIds ?? [];
      expect(sources).toHaveLength(16);
      expect(sources[0]).toBe("turn-1");
      expect(sources.at(-1)).toBe("turn-17");
      const recalled = retrieveMemoryContext(
        {
          scopes: conversationMemoryScopes(ctx),
          nowMs: Date.now() + 1000,
          queryText: row.ask,
          strictRelevanceFloor: true,
        },
        { listByScope: () => live() },
      );
      expect(recalled.included.map(({ memoryId }) => memoryId)).toEqual([named?.id, companion?.id]);
    },
  );

  it(
    "keeps the message of a reason past repeats that joined the sources later",
    { timeout: 60_000 },
    async () => {
      const vault = makeVault();
      const ctx = context();
      let turn = 0;
      const sayIn = (content: string): Promise<unknown> => {
        turn += 1;
        const request = {
          content,
          memory: { enabled: true },
          sourceMessageId: `turn-${String(turn)}`,
        };
        return captureSalientFromTurn(makeDeps(vault, []), request, ctx, "gpt-test", "ok");
      };
      await sayIn("I chose cork.");
      await sayIn("I chose cork because it is quiet.");
      for (let index = 0; index < 14; index += 1) await sayIn("I chose cork.");
      const live = (): readonly MemoryRecord[] => recordsWith(vault, ctx, "accepted");
      expect(live()[0]?.provenance.sourceMessageIds).toHaveLength(16);
      await sayIn("I compared cork and felt. I chose cork.");
      const [decision] = live();
      expect(JSON.stringify(decision?.payload)).toContain('"comparison"');
      expect(JSON.stringify(decision?.payload)).toContain("it is quiet");
      expect(decision?.provenance.sourceMessageIds).toContain("turn-2");
      expect(decision?.provenance.sourceMessageIds).toContain("turn-17");
    },
  );

  it.each([
    {
      first: "I chose cork for the walls.",
      repeated: "I chose cork for the walls. I chose slate for the floor.",
      companion: "I chose slate for the floor",
      ask: "Besides cork, what else did I choose in that message?",
    },
    {
      first: "Ich wähle Kork für die Wände.",
      repeated: "Ich wähle Kork für die Wände. Ich wähle Schiefer für den Boden.",
      companion: "Ich wähle Schiefer für den Boden",
      ask: "Was habe ich außer Kork in derselben Nachricht noch gewählt?",
    },
  ])(
    "recalls a decision stated beside a repeated one ($companion)",
    { timeout: 30_000 },
    async (row) => {
      const vault = makeVault();
      const ctx = context();
      const sayIn = (content: string, sourceMessageId: string): Promise<unknown> =>
        captureSalientFromTurn(
          makeDeps(vault, []),
          { content, memory: { enabled: true }, sourceMessageId },
          ctx,
          "gpt-test",
          "ok",
        );
      await sayIn(row.first, "turn-1");
      await sayIn(row.repeated, "turn-2");
      const live = recordsWith(vault, ctx, "accepted");
      const named = live.find((record) => record.body !== row.companion);
      const companion = live.find((record) => record.body === row.companion);
      expect(live).toHaveLength(2);
      expect(named?.provenance.sourceMessageIds).toEqual(["turn-1", "turn-2"]);
      const recalled = retrieveMemoryContext(
        {
          scopes: conversationMemoryScopes(ctx),
          nowMs: Date.now() + 1000,
          queryText: row.ask,
          strictRelevanceFloor: true,
        },
        { listByScope: () => live },
      );
      expect(recalled.included.map(({ memoryId }) => memoryId)).toEqual([named?.id, companion?.id]);
      // Learning the same message again adds nothing.
      await sayIn(row.repeated, "turn-2");
      const again = recordsWith(vault, ctx, "accepted").find((record) => record.id === named?.id);
      expect(again?.provenance.sourceMessageIds).toEqual(["turn-1", "turn-2"]);
    },
  );

  it.each([
    [
      "I chose the blue mug this time. I chose cork for the walls.",
      [],
      ["I chose cork for the walls"],
    ],
    ["Ich wähle diesmal die blaue Tasse statt der roten Tasse.", [], []],
    [
      "Nur dieses eine Mal wähle ich die blaue Tasse.",
      [{ ...stated("Nur dieses eine Mal wähle ich die blaue Tasse"), type: "decision" }],
      [],
    ],
  ] as const)(
    "stores no one-time choice in the Vault on any path (%s)",
    async (text, items, kept) => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, text, items);
      expect(recordsWith(vault, ctx, "accepted").map((record) => record.body)).toEqual(kept);
    },
  );

  it("carries the first and the newest source messages the contract admits and the end only with details", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "I chose ash.", [{ ...stated("I chose ash"), type: "decision" }]);
    const [base] = recordsWith(vault, ctx, "accepted");
    if (base === undefined) throw new Error("expected a learned decision");
    const ids = (prefix: string): readonly string[] =>
      Array.from({ length: 10 }, (_, index) => `${prefix}-${String(index)}`);
    const validFrom = base.validity.validFrom;
    const predecessor = {
      ...base,
      validity: { validFrom, validUntil: validFrom + 1000 },
      provenance: { ...base.provenance, sourceMessageIds: ids("old") },
    };
    const record = {
      ...base,
      validity: { validFrom: validFrom + 10 },
      provenance: { ...base.provenance, sourceMessageIds: ids("new") },
    };
    const kept = withRetainedFactState(record, predecessor, "details-added");
    const sources = kept.provenance.sourceMessageIds ?? [];
    expect(sources).toHaveLength(16);
    expect(sources.slice(-10)).toEqual(ids("new"));
    // The message the decision was learned from stays, then the newest of the older ones.
    expect(sources.slice(0, 6)).toEqual(["old-0", "old-5", "old-6", "old-7", "old-8", "old-9"]);
    // So a decision stated in that same message is still recalled with it.
    const companion = {
      ...base,
      id: "companion" as MemoryId,
      body: "I chose slate for the floor",
      provenance: { ...base.provenance, sourceMessageIds: ["old-0"] },
    };
    const recalled = retrieveMemoryContext(
      {
        scopes: [base.scope],
        nowMs: validFrom + 20,
        queryText: "Besides ash, what else did I choose?",
        strictRelevanceFloor: true,
      },
      { listByScope: () => [kept, companion] },
    );
    expect(recalled.included.map(({ memoryId }) => memoryId)).toEqual([kept.id, companion.id]);
    expect(kept.validity.validUntil).toBe(validFrom + 1000);
    // A message the new statement cites again counts at its newest place.
    const recited = withRetainedFactState(
      {
        ...record,
        provenance: { ...record.provenance, sourceMessageIds: ["old-1", ...ids("new")] },
      },
      predecessor,
      "details-added",
    );
    expect(recited.provenance.sourceMessageIds?.slice(0, 6)).toEqual([
      "old-0",
      "old-6",
      "old-7",
      "old-8",
      "old-9",
      "old-1",
    ]);
    // A new end date is the change itself: the old one never comes back.
    const changed = withRetainedFactState(record, predecessor, "validity-changed");
    expect(changed.validity.validUntil).toBeUndefined();
  });

  it("logs every outcome the Vault reports for a confirming source", () => {
    expectTypeOf<
      (typeof MEMORY_LEARN_CONFIRMING_SOURCE_OUTCOMES)[number]
    >().toEqualTypeOf<ConfirmingSourceOutcome>();
    expect(new Set(MEMORY_LEARN_CONFIRMING_SOURCE_OUTCOMES).size).toBe(
      MEMORY_LEARN_CONFIRMING_SOURCE_OUTCOMES.length,
    );
  });

  it.each([
    { reason: "because it is quiet", source: "old-3" },
    { reason: "weil er leise ist", source: "old-3" },
  ])(
    "keeps the new message at the source cap beside a decision stored before detail sources ($reason)",
    async ({ reason, source }) => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, "I chose ash.", [{ ...stated("I chose ash"), type: "decision" }]);
      const [base] = recordsWith(vault, ctx, "accepted");
      if (base === undefined) throw new Error("expected a learned decision");
      const old = Array.from({ length: 16 }, (_, index) => `old-${String(index)}`);
      const payload = (
        details: Readonly<Record<string, string>>,
      ): NonNullable<MemoryRecord["payload"]> => ({
        kind: "key-value",
        entries: [
          { key: "decision", value: base.body },
          ...Object.entries(details).map(([key, value]) => ({ key, value })),
        ],
      });
      // A record stored before detail sources learned its reason from its first message.
      const predecessor = {
        ...base,
        payload: payload({ reason }),
        provenance: { ...base.provenance, sourceMessageIds: old },
      };
      const record = {
        ...base,
        payload: payload({ comparison: "ash or oak", reason }),
        provenance: {
          ...base.provenance,
          sourceMessageIds: ["new-1"],
          detailSources: [
            { detail: "comparison", sourceMessageId: "new-1" },
            { detail: "reason", sourceMessageId: "new-1" },
          ],
        },
      };
      const kept = withRetainedFactState(record, predecessor, "details-added");
      const sources = kept.provenance.sourceMessageIds ?? [];
      expect(sources).toHaveLength(16);
      expect(sources[0]).toBe("old-0");
      expect(sources.at(-1)).toBe("new-1");
      expect(sources).toContain(source);
      expect(kept.provenance.detailSources).toEqual([
        { detail: "comparison", sourceMessageId: "new-1" },
        { detail: "reason", sourceMessageId: "old-0" },
      ]);
      // A restatement that keeps every detail names their messages, never the one it rests on.
      const restated = withRetainedFactState(
        { ...record, payload: payload({ reason }) },
        predecessor,
        "validity-changed",
      );
      expect(restated.provenance.detailSources).toEqual([
        { detail: "reason", sourceMessageId: "old-0" },
      ]);
    },
  );

  it("counts the person's message the fact came from", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const vault = makeVault();
    const ctx = context();
    const fact = "Ich nutze Tabellen";
    await captureSalientFromTurn(
      makeDeps(vault, [stated(fact)]),
      { content: fact, sourceMessageId: "message-7", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );

    const extraction = sink.events.find((event) => event.op === "memory.learn.extraction");
    if (extraction === undefined) throw new Error("expected an extraction line");
    expect(
      expectActivityLogProof(
        "memory.learn.extraction.line",
        formatActivityLogProofLine(extraction),
      ),
    ).toMatchObject({ sourceMessageCount: 1 });
    const [record] = recordsWith(vault, ctx, "accepted");
    expect(record?.provenance.sourceMessageIds).toEqual(["message-7"]);
  });

  it("counts a preference learned from the person's own words when the model returned none", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const vault = makeVault();
    const ctx = context();
    await captureSalientFromTurn(
      makeDeps(vault, []),
      { content: "Thanks! Ich bevorzuge Tabellen.", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );

    const extraction = sink.events.find((event) => event.op === "memory.learn.extraction");
    if (extraction === undefined) throw new Error("expected an extraction line");
    const line = formatActivityLogProofLine(extraction);
    expect(expectActivityLogProof("memory.learn.extraction.line", line)).toMatchObject({
      rawItemCount: 0,
      admittedCount: 0,
      statedPreferenceCount: 1,
    });
    expect(line).not.toContain("Tabellen");
    expect([...liveBodies(vault, ctx)]).toEqual(["Ich bevorzuge Tabellen"]);
  });

  it("logs every reason capture can report", () => {
    expect(MEMORY_LEARN_DROP_REASONS).toEqual(expect.arrayContaining([...FACT_DROP_REASONS]));
    expect(MEMORY_LEARN_RELATION_LABELS).toEqual([...FACT_RELATION_LABELS]);
    expect(MEMORY_LEARN_CHANGE_BASES).toEqual([...FACT_CHANGE_BASES]);
  });

  it("records extraction, drops and the relation with closed values only", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "Ich nutze PostgreSQL 14", [stated("Ich nutze PostgreSQL 14")]);
    await say(vault, ctx, "Ich nutze PostgreSQL 16", [
      stated("Ich nutze PostgreSQL 16"),
      { body: "Ich wohne in Hamburg", evidence: "Ich wohne in Hamburg" },
    ]);

    const event = (op: string, index = 0): Record<string, unknown> => {
      const found = sink.events.filter((candidate) => candidate.op === op)[index];
      if (found === undefined) throw new Error(`expected a ${op} line`);
      return found as unknown as Record<string, unknown>;
    };

    expect(
      expectActivityLogProof(
        "memory.learn.extraction.line",
        formatActivityLogProofLine(event("memory.learn.extraction", 1)),
      ),
    ).toMatchObject({
      rawItemCount: 2,
      admittedCount: 1,
      knownFactCount: 1,
      sourceMessageCount: 0,
    });
    expect(
      expectActivityLogProof(
        "memory.learn.dropped.line",
        formatActivityLogProofLine(event("memory.learn.dropped")),
      ),
    ).toMatchObject({
      reason: "evidence-not-verbatim",
      count: 1,
    });
    expect(
      expectActivityLogProof(
        "memory.learn.relation.line",
        formatActivityLogProofLine(event("memory.learn.relation", 1)),
      ),
    ).toMatchObject({
      label: "new",
      decision: "superseded",
      basis: "number-changed",
    });
    const text = sink.lines().join("\n");
    for (const word of ["PostgreSQL", "Hamburg"]) expect(text).not.toContain(word);
  });
});

// #4223: a corrected fact stays as history; maintenance never forgets it and the person's own later
// statement of it is never refused.
function maintain(vault: MemoryVaultStore): void {
  const ctx = {
    req: {} as RouteContext["req"],
    res: { socket: new Socket() } as unknown as RouteContext["res"],
    params: {},
    url: new URL("http://127.0.0.1/api/memory/maintenance"),
    correlationId: undefined,
  } as RouteContext;
  expect(handleRunMaintenance(ctx, makeDeps(vault, [])).status).toBe(200);
}

function seedTombstone(
  vault: MemoryVaultStore,
  ctx: ConversationMemoryRuntimeContext,
  body: string,
  forgetterSurface: string,
  reason: string,
): void {
  const statements: MemoryForgottenStatement[] = conversationMemoryScopes(ctx).map((scope) => ({
    scope,
    body,
    forgetterSurface,
    reviewerId: "local-operator" as MemoryReviewerId,
    reason,
    nowMs: Date.now(),
  }));
  vault.recordForgottenStatements(statements);
}

describe("a corrected fact stays as history (#4223)", () => {
  const first = "Ich bevorzuge Tabs über Spaces";
  const second = "Ich bevorzuge Spaces über Tabs";

  it("keeps the superseded record and its edge through a maintenance pass", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, first, [stated(first)]);
    await say(vault, ctx, second, [stated(second)]);
    const [before] = recordsWith(vault, ctx, "superseded");
    if (before === undefined) throw new Error("expected the superseded fact");

    maintain(vault);

    const after = vault.getMemory(before.id);
    expect(after?.status).toBe("superseded");
    expect(after?.validity.validUntil).toBeDefined();
    expect(vault.listOutgoingEdges(before.id).map((edge) => edge.kind)).toEqual(["supersedes"]);
    const tombstones = conversationMemoryScopes(ctx).flatMap((scope) =>
      vault.listTombstonesByScope(scope),
    );
    expect(tombstones).toEqual([]);
  });

  it("learns an earlier value again when the person returns to it in the same words", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, first, [stated(first)]);
    await say(vault, ctx, second, [stated(second)]);
    maintain(vault);

    await say(vault, ctx, first, [stated(first)]);

    expect(liveBodies(vault, ctx)).toEqual([first]);
    expect(recordsWith(vault, ctx, "superseded").map((record) => record.body)).toContain(second);
  });

  it("is not refused by a maintenance tombstone left by an earlier version", async () => {
    const vault = makeVault();
    const ctx = context();
    // What the earlier maintenance pass did: it deleted the superseded record itself, so its
    // tombstone records the removed record's status (deleteMemory has written it since schema v4).
    await say(vault, ctx, first, [stated(first)]);
    await say(vault, ctx, second, [stated(second)]);
    const [superseded] = recordsWith(vault, ctx, "superseded");
    if (superseded === undefined) throw new Error("expected the superseded fact");
    vault.deleteMemory(superseded.id, {
      tombstone: true,
      forgetterSurface: "memory-maintenance",
      reason: "validity-expired",
      nowMs: Date.now(),
    });
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);

    await say(vault, ctx, first, [stated(first)]);
    expect(liveBodies(vault, ctx)).toEqual([first]);
  });

  it("is still refused by an unattended tombstone that records no status", async () => {
    const vault = makeVault();
    const ctx = context();
    // A row from before vault schema v4 carries no status of the removed record. A rejection can
    // no longer be ruled out for it, so the refusal fails closed.
    seedTombstone(vault, ctx, first, "memory-maintenance", "validity-expired");
    await say(vault, ctx, first, [stated(first)]);
    expect(liveBodies(vault, ctx)).toEqual([]);
  });

  it("is still refused by a tombstone the person's own forget wrote", async () => {
    const vault = makeVault();
    const ctx = context();
    seedTombstone(vault, ctx, first, "memory-center", "user-request");
    await say(vault, ctx, first, [stated(first)]);
    expect(liveBodies(vault, ctx)).toEqual([]);
  });

  it("is not refused after operator retention removed the record, and is still refused for an unknown surface", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, first, [stated(first)]);
    applyMemoryRetention({
      vault,
      scopes: conversationMemoryScopes(ctx),
      policy: { maxAgeMs: 30 * DAY_MS },
      nowMs: Date.now() + 400 * DAY_MS,
    });
    expect(liveBodies(vault, ctx)).toEqual([]);
    const surfaces = conversationMemoryScopes(ctx).flatMap((scope) =>
      vault.listTombstonesByScope(scope).map((tombstone) => tombstone.forgetterSurface),
    );
    expect(surfaces).toContain("retention");

    await say(vault, ctx, first, [stated(first)]);
    expect(liveBodies(vault, ctx)).toEqual([first]);

    const other = makeVault();
    const otherCtx = context();
    seedTombstone(other, otherCtx, first, "a-surface-nobody-classified", "user-request");
    await say(other, otherCtx, first, [stated(first)]);
    expect(liveBodies(other, otherCtx)).toEqual([]);
  });

  it("still refuses a statement the person rejected after retention removed the rejected record", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, first, [stated(first)]);
    const [live] = recordsWith(vault, ctx, "accepted");
    if (live === undefined) throw new Error("expected the learned fact");
    vault.updateMemory(live.id, { status: "rejected" }, Date.now());
    applyMemoryRetention({
      vault,
      scopes: conversationMemoryScopes(ctx),
      policy: { maxAgeMs: 30 * DAY_MS },
      nowMs: Date.now() + 400 * DAY_MS,
    });
    expect(vault.getMemory(live.id)).toBeUndefined();
    await say(vault, ctx, first, [stated(first)]);
    expect(liveBodies(vault, ctx)).toEqual([]);
  });

  it("does not refuse a statement after retention removed superseded history", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, first, [stated(first)]);
    await say(vault, ctx, second, [stated(second)]);
    applyMemoryRetention({
      vault,
      scopes: conversationMemoryScopes(ctx),
      policy: { maxAgeMs: 30 * DAY_MS },
      nowMs: Date.now() + 400 * DAY_MS,
    });
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
    await say(vault, ctx, first, [stated(first)]);
    expect(liveBodies(vault, ctx)).toEqual([first]);
  });

  it("still refuses a rejected statement after maintenance removed it for a stated end", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, first, [stated(first)]);
    const [live] = recordsWith(vault, ctx, "accepted");
    if (live === undefined) throw new Error("expected the learned fact");
    const endedAt = live.validity.validFrom + 1;
    vault.updateMemory(
      live.id,
      { status: "rejected", validity: { ...live.validity, validUntil: endedAt } },
      endedAt,
    );
    maintain(vault);
    expect(vault.getMemory(live.id)).toBeUndefined();
    await say(vault, ctx, first, [stated(first)]);
    expect(liveBodies(vault, ctx)).toEqual([]);
  });

  it("chains old-A, B and new-A after a return, with recall supplying A once", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, first, [stated(first)]);
    await say(vault, ctx, second, [stated(second)]);
    maintain(vault);
    await say(vault, ctx, first, [stated(first)]);

    const live = recordsWith(vault, ctx, "accepted");
    expect(live.map((record) => record.body)).toEqual([first]);
    const superseded = recordsWith(vault, ctx, "superseded");
    const oldA = superseded.find((record) => record.body === first);
    const b = superseded.find((record) => record.body === second);
    const newA = live[0];
    if (oldA === undefined || b === undefined || newA === undefined) {
      throw new Error("expected old-A, B and new-A");
    }
    expect(newA.id).not.toBe(oldA.id);
    const edgeTargets = (id: MemoryId): readonly MemoryId[] =>
      vault
        .listOutgoingEdges(id)
        .filter((edge) => edge.kind === "supersedes")
        .map((edge) => edge.toMemoryId);
    expect(edgeTargets(oldA.id)).toEqual([b.id]);
    expect(edgeTargets(b.id)).toEqual([newA.id]);

    const request = {
      content: "Was bevorzuge ich bei Tabs und Spaces?",
      memory: { enabled: true, budgetTokens: 900, context: {} },
    } as unknown as SendDesktopChatRequest;
    const text = suppliedMemoryText(await buildMemoryResult(request, makeDeps(vault, []), ctx));
    expect(text.split(first)).toHaveLength(2);
    expect(text).not.toContain(second);
  });

  it("leaves one live record and no duplicate live body after flip-flopping twice", async () => {
    const vault = makeVault();
    const ctx = context();
    for (const body of [first, second, first, second]) {
      await say(vault, ctx, body, [stated(body)]);
      maintain(vault);
    }
    expect(liveBodies(vault, ctx)).toEqual([second]);
    expect(recordsWith(vault, ctx, "accepted")).toHaveLength(1);
    expect(
      recordsWith(vault, ctx, "superseded")
        .map((record) => record.body)
        .sort(),
    ).toEqual([first, first, second].sort());
  });

  it("never sends the earlier value to an answer once the fact changed", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, first, [stated(first)]);
    await say(vault, ctx, second, [stated(second)]);
    maintain(vault);

    const request = {
      content: "Was bevorzuge ich bei Tabs und Spaces?",
      memory: { enabled: true, budgetTokens: 900, context: {} },
    } as unknown as SendDesktopChatRequest;
    const text = suppliedMemoryText(await buildMemoryResult(request, makeDeps(vault, []), ctx));
    expect(text).toContain(second);
    expect(text).not.toContain(first);
  });
});

// #4223: what a forget covers. A fact and the values it replaced are one fact.
function forgetByWords(
  vault: MemoryVaultStore,
  ctx: ConversationMemoryRuntimeContext,
  content: string,
): ReturnType<typeof collectMemoryActions> {
  return collectMemoryActions(
    makeDeps(vault, []),
    { content, memory: { enabled: true } } as SendDesktopChatRequest,
    ctx,
  );
}

describe("what a forget covers (#4223)", () => {
  const first = "Ich bevorzuge Tabs über Spaces";

  it("keeps a pinned fact the person's words resolved to", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, first, [stated(first)]);
    const [live] = recordsWith(vault, ctx, "accepted");
    if (live === undefined) throw new Error("expected the learned fact");
    vault.updateMemory(live.id, { pinned: true }, Date.now());

    const actions = await forgetByWords(vault, ctx, "Vergiss, dass ich Tabs über Spaces bevorzuge");

    expect(actions).toEqual([
      { kind: "rejected", reason: "forget-not-applied", explicitStatement: true },
    ]);
    expect(liveBodies(vault, ctx)).toEqual([first]);
  });

  function tombstonedSurfaces(
    vault: MemoryVaultStore,
    ctx: ConversationMemoryRuntimeContext,
  ): readonly string[] {
    return conversationMemoryScopes(ctx).flatMap((scope) =>
      vault.listTombstonesByScope(scope).map((tombstone) => tombstone.forgetterSurface),
    );
  }

  // A corrected fact stays as history, so its name occurs in the live record and in every earlier
  // value. Naming it forgets all of them: the fact and what it replaced are one fact.
  it.each([
    [
      "German",
      "Ich bevorzuge Tabs über Spaces",
      "Ich bevorzuge Spaces über Tabs",
      "Vergiss, dass ich Spaces über Tabs bevorzuge",
    ],
    [
      "English",
      "I prefer tabs over spaces",
      "I prefer spaces over tabs",
      "Forget that I prefer spaces over tabs",
    ],
    [
      "a changed number, named by the topic",
      "I use PostgreSQL 14",
      "I use PostgreSQL 16",
      "Forget that I use PostgreSQL",
    ],
  ])(
    "forgets a corrected fact and every earlier value when its name is said (%s)",
    async (_name, older, newer, forget) => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, older, [stated(older)]);
      await say(vault, ctx, newer, [stated(newer)]);
      maintain(vault);
      expect(recordsWith(vault, ctx, "superseded").map((record) => record.body)).toEqual([older]);

      const actions = await forgetByWords(vault, ctx, forget);

      expect(actions).toEqual([
        {
          kind: "forget",
          memoryId: expect.any(String) as string,
          requiresConfirmation: false,
          forgotten: true,
        },
      ]);
      expect(liveBodies(vault, ctx)).toEqual([]);
      expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
      expect(tombstonedSurfaces(vault, ctx)).toEqual(["chat-statement", "chat-statement"]);
      // Neither value is learned again unattended.
      await say(vault, ctx, older, [stated(older)]);
      await say(vault, ctx, newer, [stated(newer)]);
      expect(liveBodies(vault, ctx)).toEqual([]);
    },
  );

  it.each([
    {
      comparison: "I compared oak and ash for the handles",
      choice: "I chose ash",
      forget: "Forget that I compared oak",
      question: "What about oak?",
      other: ["I compared oak and pine for the lid", "I chose pine"],
    },
    {
      comparison: "Ich habe Eiche und Esche für die Griffe verglichen",
      choice: "Ich wähle Esche",
      forget: "Vergiss, dass ich Eiche verglichen habe",
      question: "Was war mit Eiche?",
      other: ["Ich habe Eiche und Kiefer für den Deckel verglichen", "Ich wähle Kiefer"],
    },
  ])("forgets a decision named by its stored comparison ($choice)", async (row) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, `${row.comparison}. ${row.choice}.`, []);
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    const ask = async (): Promise<string> =>
      suppliedMemoryText(
        await buildMemoryResult(
          {
            content: row.question,
            memory: { enabled: true, budgetTokens: 200, context: {} },
          } as unknown as SendDesktopChatRequest,
          makeDeps(vault, []),
          ctx,
        ),
      );
    expect(await ask()).toContain(row.comparison);

    expect(await forgetByWords(vault, ctx, row.forget)).toEqual([
      {
        kind: "forget",
        memoryId: expect.any(String) as string,
        requiresConfirmation: false,
        forgotten: true,
      },
    ]);
    expect(liveBodies(vault, ctx)).toEqual([]);
    expect(await ask()).not.toContain(row.comparison);

    // Two decisions whose comparisons both name it still make the person choose.
    const [otherComparison = "", otherChoice = ""] = row.other;
    const both = makeVault();
    await say(both, ctx, `${row.comparison}. ${row.choice}.`, []);
    await say(both, ctx, `${otherComparison}. ${otherChoice}.`, []);
    expect(liveBodies(both, ctx)).toHaveLength(2);
    expect(await forgetByWords(both, ctx, row.forget)).toEqual([
      { kind: "rejected", reason: "ambiguous-forget", explicitStatement: true },
    ]);
    expect(liveBodies(both, ctx)).toHaveLength(2);
  });

  it.each([
    {
      text: "I compared cork and felt for the walls. I chose cork because it absorbs echoes.",
      choice: "I chose cork",
      opposite: "Forget that I chose felt",
      byReason: "Forget that it absorbs echoes",
      singleDetailWord: "Forget echoes",
    },
    {
      text: "Ich habe Kork und Filz für die Wände verglichen. Ich wähle Kork, weil er den Schall dämpft.",
      choice: "Ich wähle Kork",
      opposite: "Vergiss, dass ich Filz wähle",
      byReason: "Vergiss, dass er den Schall dämpft",
      singleDetailWord: "Vergiss Schall",
    },
  ])("keeps a decision the person did not name by one of its statements ($choice)", async (row) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, row.text, []);
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    const opposite = await forgetByWords(vault, ctx, row.opposite);
    expect(opposite).not.toContainEqual(expect.objectContaining({ kind: "forget" }));
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    // One word that a stored detail happens to contain does not name the decision.
    const single = await forgetByWords(vault, ctx, row.singleDetailWord);
    expect(single).not.toContainEqual(expect.objectContaining({ kind: "forget" }));
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    expect(await forgetByWords(vault, ctx, row.byReason)).toEqual([
      {
        kind: "forget",
        memoryId: expect.any(String) as string,
        requiresConfirmation: false,
        forgotten: true,
      },
    ]);
    expect(liveBodies(vault, ctx)).toEqual([]);
  });

  it.each([
    {
      text: "I chose cork because it is light.",
      choice: "I chose cork",
      stored: "the room is not loud",
      opposite: "Forget that the room is loud",
      same: "Forget that the room is not loud",
    },
    {
      text: "Ich wähle Kork, weil er leicht ist.",
      choice: "Ich wähle Kork",
      stored: "er nicht laut ist",
      opposite: "Vergiss, dass er laut ist",
      same: "Vergiss, dass er nicht laut ist",
    },
  ])("names a decision by its reason only with the same negation ($choice)", async (row) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, row.text, [{ ...stated(row.choice), type: "decision" }]);
    const [learned] = recordsWith(vault, ctx, "accepted");
    if (learned === undefined) throw new Error("expected a learned decision");
    expect(learned.body).toBe(row.choice);
    vault.updateMemory(
      learned.id,
      {
        payload: {
          kind: "key-value",
          entries: [
            { key: "decision", value: learned.body },
            { key: "reason", value: row.stored },
          ],
        },
      },
      learned.updatedAt + 1,
    );
    const opposite = await forgetByWords(vault, ctx, row.opposite);
    expect(opposite).not.toContainEqual(expect.objectContaining({ kind: "forget" }));
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    expect(await forgetByWords(vault, ctx, row.same)).toEqual([
      {
        kind: "forget",
        memoryId: expect.any(String) as string,
        requiresConfirmation: false,
        forgotten: true,
      },
    ]);
    expect(liveBodies(vault, ctx)).toEqual([]);
  });

  it.each([
    {
      text: "I chose cork because it is light.",
      choice: "I chose cork",
      stored: "the floor stays quiet without rugs",
      unrelatedNegation: "Forget that the floor stays quiet",
      otherClause: "the panels are not heavy but the room is loud",
      negatedElsewhere: "Forget that the room is not loud",
    },
    {
      text: "Ich wähle Kork, weil er leicht ist.",
      choice: "Ich wähle Kork",
      stored: "der Boden ruhig bleibt, auch ohne Teppich",
      unrelatedNegation: "Vergiss, dass der Boden ruhig bleibt",
      otherClause: "die Platten nicht schwer sind und der Raum laut ist",
      negatedElsewhere: "Vergiss, dass der Raum nicht laut ist",
    },
  ])("compares negation word by word in a stored reason ($choice)", async (row) => {
    const setReason = async (reason: string): Promise<MemoryVaultStore> => {
      const vault = makeVault();
      await say(vault, context(), row.text, [{ ...stated(row.choice), type: "decision" }]);
      const [learned] = recordsWith(vault, context(), "accepted");
      if (learned === undefined) throw new Error("expected a learned decision");
      vault.updateMemory(
        learned.id,
        {
          payload: {
            kind: "key-value",
            entries: [
              { key: "decision", value: learned.body },
              { key: "reason", value: reason },
            ],
          },
        },
        learned.updatedAt + 1,
      );
      return vault;
    };
    // A negation elsewhere in the reason does not hide the clause the person names.
    const unrelated = await setReason(row.stored);
    expect(await forgetByWords(unrelated, context(), row.unrelatedNegation)).toContainEqual(
      expect.objectContaining({ kind: "forget", forgotten: true }),
    );
    // A negation of another clause does not make the person's negated words match.
    const other = await setReason(row.otherClause);
    const refused = await forgetByWords(other, context(), row.negatedElsewhere);
    expect(refused).not.toContainEqual(expect.objectContaining({ kind: "forget" }));
    expect(liveBodies(other, context())).toEqual([row.choice]);
  });

  it.each([
    {
      choice: "I chose cork over felt",
      rejected: "Forget that I chose felt",
      named: "Forget that I chose cork over felt",
    },
    {
      choice: "Ich wähle Kork statt Filz",
      rejected: "Vergiss, dass ich Filz wähle",
      named: "Vergiss, dass ich Kork statt Filz wähle",
    },
    {
      choice: "I chose cork over felt and IT support",
      rejected: "Forget that I chose IT support",
      named: "Forget that I chose cork over felt and IT support",
    },
    {
      choice: "Ich wähle Kork statt Filz und ES Leisten",
      rejected: "Vergiss, dass ich ES Leisten wähle",
      named: "Vergiss, dass ich Kork statt Filz und ES Leisten wähle",
    },
    {
      choice: "Instead of felt for the walls, I chose wool",
      rejected: "Forget that I chose felt for the walls",
      named: "Forget that instead of felt for the walls, I chose wool",
    },
    {
      choice: "Instead of felt I chose wool",
      rejected: "Forget that I chose felt",
      named: "Forget that instead of felt I chose wool",
    },
    {
      choice: "Statt Filz für die Wände nehme ich Wolle",
      rejected: "Vergiss, dass ich Filz für die Wände nehme",
      named: "Vergiss, dass ich statt Filz für die Wände Wolle nehme",
    },
    {
      choice: "I prefer spaces over tabs",
      rejected: "Forget that I prefer tabs",
      named: "Forget that I prefer spaces over tabs",
      type: "preference",
    },
    {
      choice: "Ich bevorzuge Kork statt Filz",
      rejected: "Vergiss, dass ich Filz bevorzuge",
      named: "Vergiss, dass ich Kork statt Filz bevorzuge",
      type: "preference",
    },
  ])("does not name a memory by its rejected option ($choice)", async (row) => {
    const vault = makeVault();
    const ctx = context();
    const type = "type" in row ? row.type : "decision";
    await say(vault, ctx, `${row.choice}.`, [{ ...stated(row.choice), type }]);
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    const rejected = await forgetByWords(vault, ctx, row.rejected);
    expect(rejected).not.toContainEqual(expect.objectContaining({ kind: "forget" }));
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    expect(await forgetByWords(vault, ctx, row.named)).toContainEqual(
      expect.objectContaining({ kind: "forget", forgotten: true }),
    );
    expect(liveBodies(vault, ctx)).toEqual([]);
  });

  // A clause that makes its own choice after the rejected list chooses: "cork over felt, I chose
  // wool" does not name a memory that rejected wool. (Capture stores such a clause as a decision of
  // its own, so the reverse direction is pinned on the polarity reader.)
  it.each([
    {
      choice: "I chose cork over felt and wool",
      target: "Forget that I chose cork over felt, I chose wool",
    },
    {
      choice: "Ich wähle Kork statt Filz und Wolle",
      target: "Vergiss, dass ich Kork statt Filz wähle, ich wähle Wolle",
    },
  ])("does not forget a memory that rejects what the words choose ($choice)", async (row) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, `${row.choice}.`, [{ ...stated(row.choice), type: "decision" }]);
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    const actions = await forgetByWords(vault, ctx, row.target);
    expect(actions).not.toContainEqual(expect.objectContaining({ kind: "forget" }));
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
  });

  // A German perfect puts the choosing verb at the clause's end: "…, ich habe Wolle gewählt" still
  // chooses wool, so a target that rejects wool names another memory; the matching target forgets.
  // (Capture splits the English form into two decisions, so it is pinned on the polarity reader.)
  it.each([
    {
      choice: "Ich habe Kork statt Filz gewählt, ich habe Wolle gewählt",
      wrong: "Vergiss, dass ich Kork statt Wolle gewählt habe",
      named: "Vergiss, dass ich Kork statt Filz gewählt habe",
    },
  ])("forgets a perfect-tense choice only by its own options ($choice)", async (row) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, `${row.choice}.`, [{ ...stated(row.choice), type: "decision" }]);
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    const wrong = await forgetByWords(vault, ctx, row.wrong);
    expect(wrong).not.toContainEqual(expect.objectContaining({ kind: "forget" }));
    expect(liveBodies(vault, ctx)).toEqual([row.choice]);
    expect(await forgetByWords(vault, ctx, row.named)).toContainEqual(
      expect.objectContaining({ kind: "forget", forgotten: true }),
    );
    expect(liveBodies(vault, ctx)).toEqual([]);
  });

  it("forgets only the old value when the person's words name only the old value", async () => {
    const vault = makeVault();
    const ctx = context();
    const older = "I use PostgreSQL 14";
    const newer = "I use PostgreSQL 16";
    await say(vault, ctx, older, [stated(older)]);
    await say(vault, ctx, newer, [stated(newer)]);
    maintain(vault);

    const actions = await forgetByWords(vault, ctx, "Forget that I use PostgreSQL 14");

    expect(actions).toEqual([
      {
        kind: "forget",
        memoryId: expect.any(String) as string,
        requiresConfirmation: false,
        forgotten: true,
      },
    ]);
    expect(liveBodies(vault, ctx)).toEqual([newer]);
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
    expect(tombstonedSurfaces(vault, ctx)).toEqual(["chat-statement"]);
  });

  // The vault stores edges one at a time, so a lineage can hold a cycle. Its members cover each other
  // and must still compete: the forget must not fall to an unrelated match the person did not mean.
  it("asks rather than forgetting an unrelated match when a lineage holds a cycle", async () => {
    const vault = makeVault();
    const ctx = context();
    const older = "I use PostgreSQL 14";
    const newer = "I use PostgreSQL 16";
    await say(vault, ctx, older, [stated(older)]);
    await say(vault, ctx, newer, [stated(newer)]);
    await say(vault, ctx, "I use PostgreSQL extensions", [stated("I use PostgreSQL extensions")]);
    maintain(vault);
    const [oldRecord] = recordsWith(vault, ctx, "superseded");
    const live = recordsWith(vault, ctx, "accepted").find((record) => record.body === newer);
    if (oldRecord === undefined || live === undefined) throw new Error("lineage not stored");
    vault.insertEdge({
      id: "cycle-edge" as MemoryEdgeId,
      schemaVersion: "1",
      fromMemoryId: live.id,
      toMemoryId: oldRecord.id,
      kind: "supersedes",
      createdAt: Date.now(),
    });

    const actions = await forgetByWords(vault, ctx, "Forget that I use PostgreSQL");

    expect(actions).toEqual([
      { kind: "rejected", reason: "ambiguous-forget", explicitStatement: true },
    ]);
    expect(liveBodies(vault, ctx)).toHaveLength(2);
  });

  it("still asks when two different facts match, each with its own history", async () => {
    const vault = makeVault();
    const ctx = context();
    for (const [older, newer] of [
      ["I use Vim 8", "I use Vim 9"],
      ["I use Vim plugins 2", "I use Vim plugins 3"],
    ] as const) {
      await say(vault, ctx, older, [stated(older)]);
      await say(vault, ctx, newer, [stated(newer)]);
    }
    maintain(vault);
    expect(recordsWith(vault, ctx, "superseded")).toHaveLength(2);

    const actions = await forgetByWords(vault, ctx, "Forget that I use Vim");

    expect(actions).toEqual([
      { kind: "rejected", reason: "ambiguous-forget", explicitStatement: true },
    ]);
    expect(liveBodies(vault, ctx)).toHaveLength(2);
    expect(recordsWith(vault, ctx, "superseded")).toHaveLength(2);
  });
});

// An unattended removal (maintenance, retention) must not make a rejection stronger than it was while
// the rejected record existed: the person's own "Merke dir" outranks it, learned capture does not.
describe("a statement after an unattended removal (#4223)", () => {
  const first = "Ich bevorzuge Tabs über Spaces";

  function remember(
    vault: MemoryVaultStore,
    ctx: ConversationMemoryRuntimeContext,
  ): ReturnType<typeof collectMemoryActions> {
    return collectMemoryActions(
      makeDeps(vault, []),
      { content: `Merke dir: ${first}`, memory: { enabled: true } } as SendDesktopChatRequest,
      ctx,
    );
  }

  async function rejectAndRetain(
    vault: MemoryVaultStore,
    ctx: ConversationMemoryRuntimeContext,
  ): Promise<void> {
    await say(vault, ctx, first, [stated(first)]);
    const [live] = recordsWith(vault, ctx, "accepted");
    if (live === undefined) throw new Error("expected the learned fact");
    vault.updateMemory(live.id, { status: "rejected" }, Date.now());
    applyMemoryRetention({
      vault,
      scopes: conversationMemoryScopes(ctx),
      policy: { maxAgeMs: 30 * DAY_MS },
      nowMs: Date.now() + 400 * DAY_MS,
    });
    expect(vault.getMemory(live.id)).toBeUndefined();
  }

  it("admits the person's statement after retention removed a rejected record, and still refuses learning it", async () => {
    const vault = makeVault();
    const ctx = context();
    await rejectAndRetain(vault, ctx);

    await say(vault, ctx, first, [stated(first)]);
    expect(liveBodies(vault, ctx)).toEqual([]);

    await remember(vault, ctx);
    expect(liveBodies(vault, ctx)).toEqual([first]);
  });

  it("admits the person's statement after an unattended tombstone that records no status, and still refuses learning it", async () => {
    const vault = makeVault();
    const ctx = context();
    seedTombstone(vault, ctx, first, "memory-maintenance", "validity-expired");

    await say(vault, ctx, first, [stated(first)]);
    expect(liveBodies(vault, ctx)).toEqual([]);

    await remember(vault, ctx);
    expect(liveBodies(vault, ctx)).toEqual([first]);
  });

  it.each(["memory-center", "chat-statement", "a-surface-nobody-classified"])(
    "still refuses the person's statement after a tombstone %s wrote",
    async (surface) => {
      const vault = makeVault();
      const ctx = context();
      seedTombstone(vault, ctx, first, surface, "user-request");

      const actions = await remember(vault, ctx);

      expect(actions).toEqual([
        { kind: "rejected", reason: "suppressed-by-forget", explicitStatement: true },
      ]);
      expect(liveBodies(vault, ctx)).toEqual([]);
    },
  );
});
