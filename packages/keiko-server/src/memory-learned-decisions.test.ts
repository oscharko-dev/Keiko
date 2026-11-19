// Diagnosis pins for the memory lab scenarios `two-memories-batch-en` and `two-memories-compare-en`
// (a decision and its reason; two decisions about two projects). Every scripted model reply goes
// through the real extractor, the real admission and relation checks, the real vault and the real
// recall. The model port is the only stub: it returns what a competent model would for the message.
//
// `it.fails` marks a loss that the deterministic layer causes for any model that proposes the obvious
// extraction. Each is a pin for the later fix: when the fix lands the test starts passing, vitest
// reports it, and the marker is flipped to a plain `it`. The plain `it` tests are positive controls
// and characterizations of what holds today.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CodingWorkbenchMode, NormalizedResponse } from "@oscharko-dev/keiko-contracts";
import type {
  ConversationId,
  MemoryRecord,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";
import type { ConversationMemoryResultWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { buildMemoryResult, type SendDesktopChatRequest } from "./chat-handlers.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import {
  conversationMemoryScopes,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import { captureSalientFromTurn } from "./memory-salience.js";
import { createInMemoryUiStore } from "./store/index.js";

// The exact turn texts of the two lab scenarios.
const DECISION = "I decided to set the batch window to 02:00.";
const REASON = "I keep the batch window because the nightly settlement feed finishes by 01:30.";
const ATLAS = "I chose PostgreSQL for the storage of project Atlas.";
const BOREALIS = "I chose MongoDB for the storage of project Borealis.";

interface ScriptedItem {
  readonly body: string;
  readonly evidence: string;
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
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-learned-decisions-"));
  directories.push(directory);
  return directory;
}

function makeVault(): MemoryVaultStore {
  const vault = createMemoryVault({ memoryDir: temporaryDirectory(), redactString: (v) => v });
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
      about: "self",
      type: "decision",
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
          requestId: "learned-decisions-test",
          promptTokens: 1,
          completionTokens: 1,
          latencyMs: 1,
          costClass: "high",
        },
      });
    },
  };
}

// Full access: the mode of the measured run.
function makeDeps(vault: MemoryVaultStore, items: readonly ScriptedItem[]): UiHandlerDeps {
  const mode: CodingWorkbenchMode = "autonomous-delivery";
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

async function say(
  vault: MemoryVaultStore,
  ctx: ConversationMemoryRuntimeContext,
  content: string,
  items: readonly ScriptedItem[],
): Promise<void> {
  const request = { content, memory: { enabled: true } };
  await captureSalientFromTurn(makeDeps(vault, items), request, ctx, "gpt-test", "ok");
}

function live(vault: MemoryVaultStore, ctx: ConversationMemoryRuntimeContext): MemoryRecord[] {
  return conversationMemoryScopes(ctx).flatMap((scope) =>
    vault.listMemoriesByScope(scope, { status: ["accepted"] }),
  );
}

// What an answer receives from memory for a question, the way the lab's probes ask.
async function recalled(
  vault: MemoryVaultStore,
  ctx: ConversationMemoryRuntimeContext,
  question: string,
): Promise<string> {
  const request = {
    content: question,
    memory: { enabled: true, budgetTokens: 900, context: {} },
  } as unknown as SendDesktopChatRequest;
  const result: ConversationMemoryResultWire = await buildMemoryResult(
    request,
    makeDeps(vault, []),
    ctx,
  );
  const profile = result.context.profile?.entries.map((entry) => entry.text) ?? [];
  return [result.context.text, ...profile].join("\n");
}

const DECISION_QUESTION = "Which batch window did I decide on?";
const REASON_QUESTION = "Why do I keep the batch window?";

describe("diagnosis: a decision and its reason (two-memories-batch-en)", () => {
  // Positive controls: with the person's whole sentence as evidence both statements are stored
  // completely and an answer receives them.
  it("stores the decision with its time and recalls it (control)", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, DECISION, [{ body: DECISION, evidence: DECISION }]);
    expect(live(vault, ctx).map((record) => record.body)).toEqual([DECISION]);
    expect(await recalled(vault, ctx, DECISION_QUESTION)).toContain("02:00");
  });

  it("stores the reason with its cause when the whole sentence is the evidence (control)", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, DECISION, [{ body: DECISION, evidence: DECISION }]);
    await say(vault, ctx, REASON, [{ body: REASON, evidence: REASON, type: "fact" }]);
    expect(live(vault, ctx)).toHaveLength(2);
    expect(await recalled(vault, ctx, REASON_QUESTION)).toContain("settlement");
  });

  // Characterization of the measured product record: the prompt asks for "one clause only", the
  // admission lets a span end where "because" begins, and the stored body is that span. The reason
  // survives only in the payload.
  const headClause = "I keep the batch window";
  it("stores the head clause as the body and the reason only in the payload (characterization)", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, REASON, [{ body: headClause, evidence: headClause }]);
    const [record] = live(vault, ctx);
    expect(record?.body).toBe(headClause);
    expect(record?.payload).toEqual({
      kind: "key-value",
      entries: [
        { key: "decision", value: headClause },
        { key: "reason", value: "the nightly settlement feed finishes by 01:30" },
      ],
    });
  });

  // Diagnosis D1: recall reads the body only (packages/keiko-memory-retrieval/src/context.ts), never
  // the payload, so the reason is stored and never reaches an answer.
  it.fails(
    "recalls the reason of a decision whose clause ended before 'because' (diagnosis D1)",
    async () => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, REASON, [{ body: headClause, evidence: headClause }]);
      expect(await recalled(vault, ctx, REASON_QUESTION)).toContain("settlement");
    },
  );

  // Diagnosis D2: a span that stops before "to 02:00" is dropped as `not-clause-boundary`, because only
  // punctuation and a few connectives may follow it. The decision is lost whole, not shortened.
  it.fails(
    "learns the decision when the model quotes only 'I decided to set the batch window' (diagnosis D2)",
    async () => {
      const vault = makeVault();
      const ctx = context();
      const evidence = "I decided to set the batch window";
      await say(vault, ctx, DECISION, [{ body: evidence, evidence }]);
      expect(await recalled(vault, ctx, DECISION_QUESTION)).toContain("02:00");
    },
  );

  // Diagnosis D3: with the decision already known, a "same" label on the reason (it shares "batch
  // window") makes the relation `same-unconfirmed`: nothing is stored unless an embedding finds a
  // duplicate, so the new cause is dropped silently.
  it.fails(
    "keeps a reason the model labels 'same' as the known decision (diagnosis D3)",
    async () => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, DECISION, [{ body: DECISION, evidence: DECISION }]);
      await say(vault, ctx, REASON, [
        { body: REASON, evidence: REASON, type: "fact", relation: "same", related: 1 },
      ]);
      expect(await recalled(vault, ctx, REASON_QUESTION)).toContain("settlement");
    },
  );
});

describe("diagnosis: one decision per project (two-memories-compare-en)", () => {
  it("stores both decisions and recalls both (control)", async () => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, ATLAS, [{ body: ATLAS, evidence: ATLAS }]);
    await say(vault, ctx, BOREALIS, [{ body: BOREALIS, evidence: BOREALIS }]);
    expect(live(vault, ctx)).toHaveLength(2);
    const text = await recalled(vault, ctx, "Which storage did I choose for Atlas and Borealis?");
    expect(text).toContain("PostgreSQL");
    expect(text).toContain("MongoDB");
  });

  // Whatever the model labels the second decision against the first, two projects stay two facts.
  it.each(["update", "contradiction"])(
    "does not let a '%s' label replace the other project's decision (control)",
    async (relation) => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, ATLAS, [{ body: ATLAS, evidence: ATLAS }]);
      await say(vault, ctx, BOREALIS, [
        { body: BOREALIS, evidence: BOREALIS, relation, related: 1 },
      ]);
      expect(live(vault, ctx)).toHaveLength(2);
    },
  );

  // Diagnosis D2 again: the model's minimal clause "I chose PostgreSQL" stops before "for the
  // storage of project Atlas", which is not a boundary, so the decision is dropped whole.
  it.fails.each([
    [ATLAS, "I chose PostgreSQL", "PostgreSQL"],
    [BOREALIS, "I chose MongoDB", "MongoDB"],
  ])("learns %s when the model quotes only '%s' (diagnosis D2)", async (text, evidence, term) => {
    const vault = makeVault();
    const ctx = context();
    await say(vault, ctx, text, [{ body: evidence, evidence }]);
    expect(
      live(vault, ctx)
        .map((record) => record.body)
        .join("\n"),
    ).toContain(term);
  });

  // Diagnosis D4: the prompt tells the model `about: "team"` is "their team or project as a whole". A
  // first-person decision about a named project fits that sentence, but admission accepts "team" only
  // with a "we"/"our team" marker and drops "I chose ..." as `not-self`. A private decision about a
  // project may be stored as the person's own; it needs no project memory.
  it.fails.each([
    [ATLAS, "PostgreSQL"],
    [BOREALIS, "MongoDB"],
  ])(
    "learns %s although the model says the project is the subject (diagnosis D4)",
    async (text, term) => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, text, [{ body: text, evidence: text, about: "team" }]);
      expect(
        live(vault, ctx)
          .map((record) => record.body)
          .join("\n"),
      ).toContain(term);
    },
  );

  // D3 on the compare scenario: eight near-topic project facts are shown to the model, whose "same"
  // label against one of them (shared "Atlas") silently drops the decision.
  it.fails(
    "keeps a decision the model labels 'same' as a known project fact (diagnosis D3)",
    async () => {
      const vault = makeVault();
      const ctx = context();
      await say(vault, ctx, "I use Atlas for the storage of data", [
        {
          body: "I use Atlas for the storage of data",
          evidence: "I use Atlas for the storage of data",
        },
      ]);
      await say(vault, ctx, ATLAS, [
        { body: ATLAS, evidence: ATLAS, relation: "same", related: 1 },
      ]);
      expect(
        live(vault, ctx)
          .map((record) => record.body)
          .join("\n"),
      ).toContain("PostgreSQL");
    },
  );
});
