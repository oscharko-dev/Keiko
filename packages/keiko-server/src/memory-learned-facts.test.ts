// Issue #4212 acceptance on the real vault: what a person says replaces, confirms or leaves a learned
// fact. Every scripted model reply goes through the real extractor, the real admission and relation
// checks and the real store.

import { Socket } from "node:net";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import {
  createMemoryVault,
  MemoryStoragePreconditionError,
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
import { handleRunMaintenance } from "./memory-maintenance-handlers.js";
import { applyMemoryRetention } from "./memory-retention.js";
import {
  applyLearnedSupersession,
  WeakRestatementError,
  type SeenFact,
} from "./memory-learned-facts.js";
import {
  MEMORY_LEARN_CHANGE_BASES,
  MEMORY_LEARN_DROP_REASONS,
  MEMORY_LEARN_RELATION_LABELS,
} from "./memory-learned-facts-log.js";
import { captureSalientFromTurn, learnStoredTurn } from "./memory-salience.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import type { RouteContext } from "./routes.js";
import { createInMemoryUiStore } from "./store/index.js";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";

const DAY_MS = 86_400_000;

interface OwnReason {
  readonly text: string;
  readonly by: "self";
  readonly mood: "stated";
  readonly polarity: "affirmed";
}

// A reason the model marks as the person's own, stated and affirmed (#4697).
function ownReason(text: string): OwnReason {
  return { text, by: "self", mood: "stated", polarity: "affirmed" };
}

interface ScriptedItem {
  readonly body: string;
  readonly evidence?: string;
  readonly about?: string;
  readonly type?: string;
  readonly relation?: string;
  readonly related?: number | null;
  readonly state?: string | null;
  readonly decision?: {
    readonly status: string;
    readonly option: string;
    readonly reason: OwnReason | null;
  } | null;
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
      decision: null,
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
    store: withMemoryAllowed(createInMemoryUiStore()),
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

  // #4792, through the vault: the person's own completed change ends the older home; an event that
  // merely names the same place leaves it, whatever the model states.
  it.each([
    ["a move", "I moved to Hamburg", true],
    ["a visit", "I visited Hamburg", false],
  ])("%s decides about the stored home", async (_name, said, replaces) => {
    const vault = makeVault();
    const ctx = context();
    const home = "I live in Berlin";
    await say(vault, ctx, home, [stated(home)]);
    await say(vault, ctx, said, [
      { body: said, type: "fact", relation: "update", related: 1, state: "I live in Hamburg" },
    ]);

    expect([...liveBodies(vault, ctx)].sort()).toEqual(replaces ? [said] : [home, said].sort());
    expect(recordsWith(vault, ctx, "superseded").map((record) => record.body)).toEqual(
      replaces ? [home] : [],
    );
  });

  // #4791, through the vault: names that hold a number are two facts, and a number reached ends only a
  // known record that names nothing the person left out.
  it.each([
    ["I play Final Fantasy Seven", "I play Final Fantasy Eight", null],
    [
      "My chess high score is 124 points",
      "I reached 132 points",
      "My chess high score is 132 points",
    ],
  ])("keeps %s beside %s", async (older, said, state) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, older, [stated(older)]);
    await say(vault, ctx, said, [{ body: said, relation: "update", related: 1, state }]);

    expect([...liveBodies(vault, ctx)].sort()).toEqual([older, said].sort());
    expect(recordsWith(vault, ctx, "superseded")).toEqual([]);
  });

  // A condition the model's quote leaves out and that the sentence limits further is never lost.
  it("stores no broader statement than the person's", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "I deploy when CI passes, and only to staging", [
      { body: "I deploy", evidence: "I deploy.", type: "constraint" },
    ]);
    expect(liveBodies(vault, ctx)).toEqual([]);
  });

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

  // #4791: the explicit path compares by the same rule as the ambient one.
  it.each([
    ["I have three cats", "I have four cats", ["I have three cats"]],
    ["I play Final Fantasy Seven", "I play Final Fantasy Eight", []],
  ])("a clear statement after the learned %s: %s", async (older, said, superseded) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, older, [stated(older)]);
    const request = {
      content: `Remember that ${said}`,
      memory: { enabled: true },
    } as unknown as SendDesktopChatRequest;
    await collectMemoryActions(makeDeps(vault, []), request, ctx);

    expect(liveBodies(vault, ctx)).toHaveLength(superseded.length === 0 ? 2 : 1);
    expect(recordsWith(vault, ctx, "superseded").map((record) => record.body)).toEqual(superseded);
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
        decision: {
          status: "chosen",
          option: "lokale Warteschlange",
          reason: ownReason("sie offline läuft"),
        },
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

  it("adds a reason given in the next message to the decision it explains (#4697)", async () => {
    const vault = makeVault();
    const ctx = context();
    const decided = "Ich nehme Kork für den Boden";
    await say(vault, ctx, `${decided}.`, [
      {
        body: decided,
        type: "decision",
        decision: { status: "chosen", option: "Kork", reason: null },
      },
    ]);
    const [first] = recordsWith(vault, ctx, "accepted");
    expect(first?.payload).toBeUndefined();

    await say(vault, ctx, "Weil Kork leiser ist.", [
      {
        body: decided,
        evidence: "Weil Kork leiser ist",
        type: "decision",
        relation: "update",
        related: 1,
        decision: { status: "chosen", option: "Kork", reason: ownReason("Kork leiser ist") },
      },
    ]);

    const [record, ...rest] = recordsWith(vault, ctx, "accepted");
    expect(rest).toEqual([]);
    expect(record?.body).toBe(decided);
    expect(record?.payload).toEqual({
      kind: "key-value",
      entries: [
        { key: "decision", value: decided },
        { key: "reason", value: "Kork leiser ist" },
      ],
    });
  });

  const decided = "Ich nehme Kork für den Boden";
  const decisionItem: ScriptedItem = {
    body: decided,
    type: "decision",
    decision: { status: "chosen", option: "Kork", reason: null },
  };
  const reasonFor = (option: string, said: string, reason: string): ScriptedItem => ({
    body: decided,
    evidence: said,
    type: "decision",
    relation: "update",
    related: 1,
    decision: { status: "chosen", option, reason: ownReason(reason) },
  });

  it("adds the reason in place: the decision keeps its record, pin and sources (#4697)", async () => {
    const vault = makeVault();
    const ctx = context();
    await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected the decision");
    vault.updateMemory(first.id, { pinned: true }, first.updatedAt + 1);

    await sourceLearner(
      vault,
      ctx,
      "Weil Kork leiser ist.",
      "m-2",
    )([reasonFor("Kork", "Weil Kork leiser ist", "Kork leiser ist")]);

    const [record, ...rest] = recordsWith(vault, ctx, "accepted");
    expect(rest).toEqual([]);
    expect(record).toMatchObject({
      id: first.id,
      body: decided,
      pinned: true,
      validity: first.validity,
      createdAt: first.createdAt,
    });
    expect(record?.provenance.evidenceSpan).toBe(first.provenance.evidenceSpan);
    expect(record?.provenance.sourceMessageIds).toEqual(["m-1", "m-2"]);
    expect(record?.payload).toEqual({
      kind: "key-value",
      entries: [
        { key: "decision", value: decided },
        { key: "reason", value: "Kork leiser ist" },
      ],
    });
    // Forgetting either message still finds the decision.
    for (const sourceMessageId of ["m-1", "m-2"]) {
      expect(
        vault
          .listMemoriesAcrossScopes(conversationMemoryScopes(ctx), {
            sourceMessageId,
            includeExpired: true,
          })
          .map((found) => found.id),
      ).toEqual([first.id]);
    }
  });

  it("answers a later why with the reason, after both turns left the conversation", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, `${decided}.`, [decisionItem]);
    await say(vault, ctx, "Weil Kork leiser ist.", [
      reasonFor("Kork", "Weil Kork leiser ist", "Kork leiser ist"),
    ]);
    const later = { ...ctx, conversationId: "chat-2" as ConversationId };
    const request = {
      content: "Warum habe ich Kork für den Boden genommen?",
      memory: { enabled: true, budgetTokens: 900, context: {} },
    } as unknown as SendDesktopChatRequest;
    const retrieved = await buildMemoryResult(request, makeDeps(vault, []), later);
    expect(suppliedMemoryText(retrieved)).toContain("Kork leiser ist");
  });

  it("explains the decision learned last in this conversation by a short reason alone", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, `${decided}.`, [decisionItem]);
    await say(vault, ctx, "Weil er leiser ist.", [
      reasonFor("Kork für den Boden", "Weil er leiser ist", "er leiser ist"),
    ]);
    const [record] = recordsWith(vault, ctx, "accepted");
    expect(record?.payload).toMatchObject({
      entries: [{ key: "decision" }, { key: "reason", value: "er leiser ist" }],
    });
  });

  it("leaves a decision alone that changed while its reason was classified", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, `${decided}.`, [decisionItem]);
    const items = [reasonFor("Kork", "Weil Kork leiser ist", "Kork leiser ist")];
    const deps: UiHandlerDeps = {
      ...makeDeps(vault, items),
      modelPortFactory: () =>
        changingDuringCall(scriptedModel(items), () => {
          changeWhileRunning(vault, ctx);
        }),
    };
    await captureSalientFromTurn(
      deps,
      { content: "Weil Kork leiser ist.", memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    const [record, ...rest] = recordsWith(vault, ctx, "accepted");
    expect(rest).toEqual([]);
    expect(record?.tags).toEqual(["edited"]);
    expect(record?.payload).toBeUndefined();
  });

  it("adds no short reason when one turn learned two decisions at the same time", async () => {
    const vault = makeVault();
    const ctx = context();
    const wall = "Ich nehme Filz für die Wand";
    await say(vault, ctx, `${decided}. ${wall}.`, [
      decisionItem,
      {
        body: wall,
        type: "decision",
        decision: { status: "chosen", option: "Filz", reason: null },
      },
    ]);
    const before = recordsWith(vault, ctx, "accepted");
    expect(before).toHaveLength(2);
    // Whichever of the two the model names, the short reason explains neither.
    for (const [option, related] of [
      ["Kork", 1],
      ["Kork", 2],
      ["Filz", 1],
      ["Filz", 2],
    ] as const) {
      await say(vault, ctx, "Weil es leiser ist.", [
        { ...reasonFor(option, "Weil es leiser ist", "es leiser ist"), related },
      ]);
    }
    for (const record of recordsWith(vault, ctx, "accepted")) {
      expect(record.payload).toBeUndefined();
    }
  });

  it("adds no reason in another conversation to a decision learned in an earlier one", async () => {
    const vault = makeVault();
    const ctx = context();
    await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
    const later = { ...ctx, conversationId: "chat-2" as ConversationId };
    await sourceLearner(
      vault,
      later,
      "Kork für den Boden, weil Kork leiser ist.",
      "m-2",
    )([
      reasonFor(
        "Kork für den Boden",
        "Kork für den Boden, weil Kork leiser ist",
        "Kork leiser ist",
      ),
    ]);
    const [record, ...rest] = recordsWith(vault, ctx, "accepted");
    expect(rest).toEqual([]);
    expect(record?.payload).toBeUndefined();
    expect(record?.provenance.sourceMessageIds).toEqual(["m-1"]);
  });

  it("adds no reason the person rejected before", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, `${decided}.`, [decisionItem]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected the decision");
    const refused = vault.insertMemory({
      ...first,
      id: "rejected-reason" as MemoryId,
      body: "Kork leiser ist",
    });
    vault.updateMemory(refused.id, { status: "rejected", staleReason: "no" }, Date.now());
    await say(vault, ctx, "Weil Kork leiser ist.", [
      reasonFor("Kork", "Weil Kork leiser ist", "Kork leiser ist"),
    ]);
    expect(vault.getMemory(first.id)?.payload).toBeUndefined();
  });

  it("learns no new decision whose reason the person rejected before", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, "Ich nehme Linoleum für den Flur.", [
      {
        body: "Ich nehme Linoleum für den Flur",
        type: "decision",
        decision: { status: "chosen", option: "Linoleum", reason: null },
      },
    ]);
    const [other] = recordsWith(vault, ctx, "accepted");
    if (other === undefined) throw new Error("expected a decision");
    const refused = vault.insertMemory({
      ...other,
      id: "rejected-reason" as MemoryId,
      body: "er leise ist",
    });
    vault.updateMemory(refused.id, { status: "rejected", staleReason: "no" }, Date.now());
    await say(vault, ctx, `${decided}, weil er leise ist.`, [
      {
        body: decided,
        evidence: `${decided}, weil er leise ist`,
        type: "decision",
        decision: { status: "chosen", option: "Kork", reason: ownReason("er leise ist") },
      },
    ]);
    expect(recordsWith(vault, ctx, "accepted").map((record) => record.body)).toEqual([
      "Ich nehme Linoleum für den Flur",
    ]);
  });

  it("keeps the reason and its message when only the decision's end date changes", async () => {
    const vault = makeVault();
    const ctx = context();
    await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
    await sourceLearner(
      vault,
      ctx,
      "Weil Kork leiser ist.",
      "m-2",
    )([reasonFor("Kork", "Weil Kork leiser ist", "Kork leiser ist")]);
    const dated = `${decided} bis zum 14. März 2099`;
    await sourceLearner(
      vault,
      ctx,
      `${dated}.`,
      "m-3",
    )([{ ...decisionItem, relation: "same", related: 1 }]);
    const [record, ...rest] = recordsWith(vault, ctx, "accepted");
    expect(rest).toEqual([]);
    expect(record?.validity.validUntil).toBeDefined();
    expect(record?.payload).toEqual({
      kind: "key-value",
      entries: [
        { key: "decision", value: decided },
        { key: "reason", value: "Kork leiser ist" },
      ],
    });
    expect(record?.provenance.sourceMessageIds).toEqual(["m-1", "m-2", "m-3"]);
  });

  it("keeps both the reason and the new end date when one sentence gives them together", async () => {
    const vault = makeVault();
    const ctx = context();
    await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
    const said = `${decided} bis zum 14. März 2099, weil Kork leiser ist`;
    await sourceLearner(
      vault,
      ctx,
      `${said}.`,
      "m-2",
    )([reasonFor("Kork", said, "Kork leiser ist")]);
    const [record, ...rest] = recordsWith(vault, ctx, "accepted");
    expect(rest).toEqual([]);
    expect(record?.validity.validUntil).toBeDefined();
    expect(record?.payload).toEqual({
      kind: "key-value",
      entries: [
        { key: "decision", value: decided },
        { key: "reason", value: "Kork leiser ist" },
      ],
    });
  });

  it("keeps the person's pin when a reason and a new end date replace the decision", async () => {
    const vault = makeVault();
    const ctx = context();
    await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected the decision");
    vault.updateMemory(first.id, { pinned: true }, first.updatedAt + 1);
    const said = `${decided} bis zum 14. März 2099, weil Kork leiser ist`;
    await sourceLearner(
      vault,
      ctx,
      `${said}.`,
      "m-2",
    )([reasonFor("Kork", said, "Kork leiser ist")]);
    const [record, ...rest] = recordsWith(vault, ctx, "accepted");
    expect(rest).toEqual([]);
    expect(record?.id).not.toBe(first.id);
    expect(record?.validity.validUntil).toBeDefined();
    expect(record?.pinned).toBe(true);
    // The pin moved: the replaced decision holds no second copy of it.
    expect(vault.getMemory(first.id)).toMatchObject({ status: "superseded", pinned: false });
  });

  it("recreates no decision that was archived while a reason and a new end date were learned", async () => {
    const vault = makeVault();
    const ctx = context();
    await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected the decision");
    const said = `${decided} bis zum 14. März 2099, weil Kork leiser ist`;
    const items = [reasonFor("Kork", said, "Kork leiser ist"), stated("Ich trinke gern Tee")];
    const learned = await learnStoredTurn(
      {
        ...makeDeps(vault, items),
        modelPortFactory: () =>
          changingDuringCall(scriptedModel(items), () => {
            vault.updateMemory(first.id, { status: "archived" }, first.updatedAt + 1);
          }),
      },
      {
        request: {
          content: `${said}. Ich trinke gern Tee.`,
          sourceMessageId: "m-2",
          memory: { enabled: true },
        },
        context: ctx,
        modelId: "gpt-test",
        assistantText: "ok",
        surface: "desktop",
        correlationId: "m-2",
        parentCorrelationId: "source-replay-pass",
        sourcePosition: { timestamp: Date.now(), rowid: 2 },
      },
      new AbortController().signal,
    );
    // Only the restatement is refused: the turn goes on and learns its unrelated fact.
    expect(learned.outcome).toBe("learned");
    expect(liveBodies(vault, ctx)).toEqual(["Ich trinke gern Tee"]);
    expect(vault.getMemory(first.id)?.status).toBe("archived");
  });

  it("settles a restatement alone when its predecessor is deleted inside the write window", async () => {
    const vault = makeVault();
    const ctx = context();
    await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected the decision");
    // Every read the learner makes still finds the decision; the row is gone when the write runs.
    const staleRead: MemoryVaultStore = {
      ...vault,
      getMemory: (id) => (id === first.id ? first : vault.getMemory(id)),
    };
    const said = `${decided} bis zum 14. März 2099, weil Kork leiser ist`;
    const items = [reasonFor("Kork", said, "Kork leiser ist"), stated("Ich trinke gern Tee")];
    const learned = await learnStoredTurn(
      {
        ...makeDeps(staleRead, items),
        modelPortFactory: () =>
          changingDuringCall(scriptedModel(items), () => {
            vault.deleteMemory(first.id, {
              tombstone: false,
              forgetterSurface: "test",
              nowMs: first.updatedAt + 1,
            });
          }),
      },
      {
        request: {
          content: `${said}. Ich trinke gern Tee.`,
          sourceMessageId: "m-2",
          memory: { enabled: true },
        },
        context: ctx,
        modelId: "gpt-test",
        assistantText: "ok",
        surface: "desktop",
        correlationId: "m-2",
        parentCorrelationId: "source-replay-pass",
        sourcePosition: { timestamp: Date.now(), rowid: 2 },
      },
      new AbortController().signal,
    );
    expect(learned.outcome).toBe("learned");
    expect(liveBodies(vault, ctx)).toEqual(["Ich trinke gern Tee"]);
    expect(vault.getMemory(first.id)).toBeUndefined();
  });

  it("restates only a live predecessor at the write itself, never beside one that is gone", async () => {
    const vault = makeVault();
    const ctx = context();
    await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected the decision");
    const seen = { status: first.status, updatedAt: first.updatedAt };
    const successor = (id: string, createdAt: number): MemoryRecord => ({
      ...first,
      id: id as MemoryId,
      createdAt,
      updatedAt: createdAt,
      validity: { ...first.validity, validUntil: createdAt + 86_400_000 },
    });
    const restate = (record: MemoryRecord, as: SeenFact): (() => unknown) => {
      return () => applyLearnedSupersession(vault, record, first.id, as, { restates: true });
    };
    // Ends after the candidate was built but before the write: the write's own clock decides.
    const ends = first.createdAt + 60_000;
    vault.updateMemory(
      first.id,
      { validity: { ...first.validity, validUntil: ends } },
      first.updatedAt + 1,
    );
    const endedNow = vault.getMemory(first.id);
    if (endedNow === undefined) throw new Error("expected the decision");
    const endedSeen = { status: endedNow.status, updatedAt: endedNow.updatedAt };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(ends + 60_000);
      expect(restate(successor("s-1", first.createdAt + 1), endedSeen)).toThrow(
        MemoryStoragePreconditionError,
      );
    } finally {
      vi.useRealTimers();
    }
    // Archived by another writer after the last check: the snapshot still says accepted. It fails
    // as the transaction's own precondition does, which the turn settles for this candidate alone.
    vault.updateMemory(first.id, { status: "archived" }, first.updatedAt + 2);
    expect(restate(successor("s-2", Date.now()), seen)).toThrow(MemoryStoragePreconditionError);
    expect(vault.getMemory("s-1" as MemoryId)).toBeUndefined();
    expect(vault.getMemory("s-2" as MemoryId)).toBeUndefined();
    expect(recordsWith(vault, ctx, "accepted")).toEqual([]);
  });

  it("writes nothing for a weak restatement, and keeps a weak ordinary update as unconfirmed", async () => {
    const vault = makeVault();
    const ctx = context();
    await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected the decision");
    const seen = { status: first.status, updatedAt: first.updatedAt };
    const now = Date.now();
    const weak = (id: string): MemoryRecord => ({
      ...first,
      id: id as MemoryId,
      createdAt: now,
      updatedAt: now,
      pinned: false,
      provenance: { ...first.provenance, confidence: 0.1 },
      validity: { ...first.validity, validUntil: now + 86_400_000 },
    });
    expect(() =>
      applyLearnedSupersession(vault, weak("w-1"), first.id, seen, { restates: true }),
    ).toThrow(WeakRestatementError);
    expect(vault.getMemory("w-1" as MemoryId)).toBeUndefined();
    expect(vault.getMemory(first.id)).toEqual(first);
    // Positive control: an ordinary weak update is still kept beside its predecessor, unconfirmed.
    const kept = applyLearnedSupersession(vault, weak("w-2"), first.id, seen);
    expect(kept.record.staleReason).toBeDefined();
    expect(vault.getMemory(first.id)?.status).toBe("accepted");
    // It replaces nothing, so an archive after the learner's last read does not refuse it.
    vault.updateMemory(first.id, { status: "archived" }, first.updatedAt + 1);
    const staleRead: MemoryVaultStore = {
      ...vault,
      getMemory: (id) => (id === first.id ? first : vault.getMemory(id)),
    };
    const independent = applyLearnedSupersession(staleRead, weak("w-3"), first.id, seen);
    expect(vault.getMemory(independent.record.id)?.staleReason).toBeDefined();
    expect(vault.getMemory(first.id)?.status).toBe("archived");
  });

  it("takes the end date only from the decision's own words, and repeats nothing already stored", async () => {
    const vault = makeVault();
    const ctx = context();
    const bounded = `${decided} bis zum 14. März 2099`;
    await sourceLearner(vault, ctx, `${bounded}.`, "m-1")([{ ...decisionItem, evidence: bounded }]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected the decision");
    const end = first.validity.validUntil;
    expect(end).toBeDefined();
    const said = "Weil Kork leiser ist, und ich miete die Wohnung bis zum 1. Januar 2098";
    await sourceLearner(
      vault,
      ctx,
      `${said}.`,
      "m-2",
    )([reasonFor("Kork", said, "Kork leiser ist")]);
    const [reasoned, ...rest] = recordsWith(vault, ctx, "accepted");
    expect(rest).toEqual([]);
    expect(reasoned?.id).toBe(first.id);
    expect(reasoned?.validity.validUntil).toBe(end);
    expect(reasoned?.payload).toEqual({
      kind: "key-value",
      entries: [
        { key: "decision", value: first.body },
        { key: "reason", value: "Kork leiser ist" },
      ],
    });
    const again = `${bounded}, weil Kork leiser ist`;
    await sourceLearner(
      vault,
      ctx,
      `${again}.`,
      "m-3",
    )([reasonFor("Kork", again, "Kork leiser ist")]);
    const [repeated, ...others] = recordsWith(vault, ctx, "accepted");
    expect(others).toEqual([]);
    expect(repeated?.id).toBe(first.id);
    expect(repeated?.validity.validUntil).toBe(end);
  });

  it("carries no rejected reason, and no reason across conversations, into a dated restatement", async () => {
    const dated = `${decided} bis zum 14. März 2099`;
    const learnWithReason = async (
      vault: MemoryVaultStore,
      ctx: ConversationMemoryRuntimeContext,
    ): Promise<void> => {
      await sourceLearner(vault, ctx, `${decided}.`, "m-1")([decisionItem]);
      await sourceLearner(
        vault,
        ctx,
        "Weil Kork leiser ist.",
        "m-2",
      )([reasonFor("Kork", "Weil Kork leiser ist", "Kork leiser ist")]);
    };
    const restate = (
      vault: MemoryVaultStore,
      ctx: ConversationMemoryRuntimeContext,
    ): Promise<unknown> =>
      sourceLearner(
        vault,
        ctx,
        `${dated}.`,
        "m-3",
      )([{ ...decisionItem, relation: "same", related: 1 }]);

    const rejectedVault = makeVault();
    const ctx = context();
    await learnWithReason(rejectedVault, ctx);
    const [stored] = recordsWith(rejectedVault, ctx, "accepted");
    if (stored === undefined) throw new Error("expected the decision");
    const { payload: _payload, ...withoutPayload } = stored;
    const refused = rejectedVault.insertMemory({
      ...withoutPayload,
      id: "rejected-reason" as MemoryId,
      body: "Kork leiser ist",
    });
    rejectedVault.updateMemory(refused.id, { status: "rejected", staleReason: "no" }, Date.now());
    await restate(rejectedVault, ctx);
    const [successor] = recordsWith(rejectedVault, ctx, "accepted").filter(
      (record) => record.validity.validUntil !== undefined,
    );
    expect(successor?.payload).toBeUndefined();

    const otherVault = makeVault();
    await learnWithReason(otherVault, ctx);
    await restate(otherVault, { ...ctx, conversationId: "chat-2" as ConversationId });
    for (const record of recordsWith(otherVault, ctx, "accepted")) {
      if (record.provenance.sourceConversationId === "chat-2") {
        expect(record.payload).toBeUndefined();
        expect(record.provenance.sourceMessageIds).toEqual(["m-3"]);
      }
    }
  });

  it("adds no reason to a decision whose validity ended while the reason was classified", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, `${decided}.`, [decisionItem]);
    const [first] = recordsWith(vault, ctx, "accepted");
    if (first === undefined) throw new Error("expected the decision");
    const endsAt = Date.now() + 60_000;
    vault.updateMemory(
      first.id,
      { validity: { validFrom: first.validity.validFrom, validUntil: endsAt } },
      first.updatedAt + 1,
    );
    const items = [reasonFor("Kork", "Weil Kork leiser ist", "Kork leiser ist")];
    const clock = vi.spyOn(Date, "now");
    try {
      const deps: UiHandlerDeps = {
        ...makeDeps(vault, items),
        modelPortFactory: () =>
          changingDuringCall(scriptedModel(items), () => {
            clock.mockReturnValue(endsAt + 1);
          }),
      };
      await captureSalientFromTurn(
        deps,
        { content: "Weil Kork leiser ist.", memory: { enabled: true } },
        ctx,
        "gpt-test",
        "ok",
      );
    } finally {
      clock.mockRestore();
    }
    const after = vault.getMemory(first.id);
    expect(after?.payload).toBeUndefined();
    expect(after?.provenance.sourceMessageIds).toEqual(first.provenance.sourceMessageIds);
  });

  it("asks the model the slow-gateway way: outage window, coding floors and the turn's signal", async () => {
    const vault = makeVault();
    const ctx = context();
    const requests: { readonly request: unknown; readonly signal: AbortSignal | undefined }[] = [];
    const scripted = scriptedModel([decisionItem]);
    const deps: UiHandlerDeps = {
      ...makeDeps(vault, [decisionItem]),
      modelPortFactory: () => ({
        call(request, signal): Promise<NormalizedResponse> {
          requests.push({ request, signal });
          return scripted.call(request, signal);
        },
      }),
    };
    await captureSalientFromTurn(
      deps,
      { content: `${decided}.`, memory: { enabled: true } },
      ctx,
      "gpt-test",
      "ok",
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.request).toMatchObject({
      latencyProfile: "coding-workbench",
      outagePolicy: "outage-window",
    });
    // Without a seeding capability the provider's own sampling stays untouched.
    expect(requests[0]?.request).not.toHaveProperty("temperature");
    expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("stores a team's decision in the project", async () => {
    const vault = makeVault();
    const ctx = context();
    const decision = "We decided as a team to release only on Tuesdays.";
    await say(vault, ctx, decision, [
      {
        body: decision,
        about: "team",
        type: "decision",
        decision: { status: "chosen", option: "Tuesdays", reason: null },
      },
    ]);

    expect(recordsWith(vault, ctx, "accepted").map((record) => record.scope.kind)).toEqual([
      "project",
    ]);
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

  it("counts a reason as stored only once the write succeeded", async () => {
    const decided = "Ich nehme Kork für den Boden";
    const decisionItem: ScriptedItem = {
      body: decided,
      type: "decision",
      decision: { status: "chosen", option: "Kork", reason: null },
    };
    const reasonItem: ScriptedItem = {
      body: decided,
      evidence: "Weil Kork leiser ist",
      type: "decision",
      relation: "update",
      related: 1,
      decision: { status: "chosen", option: "Kork", reason: ownReason("Kork leiser ist") },
    };
    const settled = (sink: ReturnType<typeof createBufferedServerLogSink>): unknown[] =>
      sink.events
        .filter((event) => event.op === "memory.learn.settled")
        .map((event) =>
          expectActivityLogProof("memory.learn.settled.line", formatActivityLogProofLine(event)),
        );

    const refusedSink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: refusedSink, level: "info" }));
    const refusedVault = makeVault();
    const refusedCtx = context();
    await say(refusedVault, refusedCtx, `${decided}.`, [decisionItem]);
    await captureSalientFromTurn(
      {
        ...makeDeps(refusedVault, [reasonItem]),
        modelPortFactory: () =>
          changingDuringCall(scriptedModel([reasonItem]), () => {
            changeWhileRunning(refusedVault, refusedCtx);
          }),
      },
      { content: "Weil Kork leiser ist.", memory: { enabled: true } },
      refusedCtx,
      "gpt-test",
      "ok",
    );
    expect(settled(refusedSink)).toEqual([
      expect.objectContaining({ decisionCount: 1, reasonAddedCount: 0 }),
      expect.objectContaining({ decisionCount: 0, reasonAddedCount: 0 }),
    ]);
    const extraction = refusedSink.events.filter((event) => event.op === "memory.learn.extraction");
    const reasonTurn = extraction[1];
    if (reasonTurn === undefined) throw new Error("expected the reason turn's extraction line");
    expect(
      expectActivityLogProof(
        "memory.learn.extraction.line",
        formatActivityLogProofLine(reasonTurn),
      ),
    ).toMatchObject({ reasonCandidateCount: 1 });

    const storedSink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: storedSink, level: "info" }));
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, `${decided}.`, [decisionItem]);
    await say(vault, ctx, "Weil Kork leiser ist.", [reasonItem]);
    expect(settled(storedSink)).toEqual([
      expect.objectContaining({ decisionCount: 1, reasonAddedCount: 0, sourceMessageCount: 0 }),
      expect.objectContaining({ decisionCount: 0, reasonAddedCount: 1, sourceMessageCount: 0 }),
    ]);

    // A first reason given with a new end date counts once; a later new end date that only carries
    // the reason on counts none.
    const datedSink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: datedSink, level: "info" }));
    const datedVault = makeVault();
    const datedCtx = context();
    const withEnd = `${decided} bis zum 14. März 2099, weil Kork leiser ist`;
    const laterEnd = `${decided} bis zum 1. Januar 2098`;
    await say(datedVault, datedCtx, `${decided}.`, [decisionItem]);
    await say(datedVault, datedCtx, `${withEnd}.`, [{ ...reasonItem, evidence: withEnd }]);
    await say(datedVault, datedCtx, `${laterEnd}.`, [
      { ...decisionItem, evidence: laterEnd, relation: "same", related: 1 },
    ]);
    const [, combined, restated] = settled(datedSink);
    expect(combined).toMatchObject({ reasonAddedCount: 1 });
    expect(restated).toMatchObject({ reasonAddedCount: 0 });
    // A "same" label the words do not prove keeps both facts (#4698): the dated restatement is a
    // fact of its own beside the decision, never a dropped value.
    const live = recordsWith(datedVault, datedCtx, "accepted");
    expect(live.map((record) => record.body).sort()).toEqual([decided, laterEnd].sort());
    expect(live.every((record) => record.validity.validUntil !== undefined)).toBe(true);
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
      schemaPath: "prompt",
      decisionCandidateCount: 0,
      reasonCandidateCount: 0,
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

// #4698 review: a Chat forget by ID can remove the chosen record and the older versions with it. A
// live Coding run that received an older version keeps it, so the warning asks about every removed
// version, not the chosen one alone.
describe("the live-run warning of a Chat forget", () => {
  it("asks about every version the forget removed", async () => {
    const vault = makeVault();
    const ctx = context();
    const older = "I prefer tabs over spaces";
    const newer = "I prefer spaces over tabs";
    await say(vault, ctx, older, [stated(older)]);
    await say(vault, ctx, newer, [stated(newer)]);
    maintain(vault);
    const [old] = recordsWith(vault, ctx, "superseded");
    const [current] = recordsWith(vault, ctx, "accepted");
    if (old === undefined || current === undefined) throw new Error("expected both versions");
    const asked: string[] = [];
    const deps: UiHandlerDeps = {
      ...makeDeps(vault, []),
      // Only the older version reached a running task.
      memoryHeldByLiveCodingRun: (memoryIds) => {
        asked.push(...memoryIds);
        return memoryIds.includes(String(old.id)) ? "certain" : undefined;
      },
    };
    const actions = await collectMemoryActions(
      deps,
      {
        content: "Forget that I prefer spaces over tabs",
        memory: { enabled: true },
      } as SendDesktopChatRequest,
      ctx,
    );
    expect(actions).toEqual([
      {
        kind: "forget",
        memoryId: String(current.id),
        requiresConfirmation: false,
        forgotten: true,
        liveCodingSessionKeeps: "certain",
      },
    ]);
    expect([...asked].sort()).toEqual([String(current.id), String(old.id)].sort());
  });
});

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
