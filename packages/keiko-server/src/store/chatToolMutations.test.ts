import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JiraMutationOutcome } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { requestGatewayGitHubWrite } from "@oscharko-dev/keiko-connector-runtime";
import { GitHubConnectionStorageError } from "@oscharko-dev/keiko-connectors";
import { NO_LOCAL_VAULT_KEYCHAIN } from "@oscharko-dev/keiko-security/secret-vault";
import {
  createGitHubRepositoryScope,
  publishGitHubReviewReply,
  type GitHubReviewSubmitPorts,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { createNodeUiStore, buildUiStoreOverDatabase, type UiStore } from "./index.js";
import { rewindSchemaFixture } from "./legacySchemaTestFixture.js";
import { runMigrations } from "./schema.js";
import { createChatToolMutationStore, readChatToolMutationTurn } from "./chatToolMutations.js";
import { observedChatToolMutationOutcome } from "./chatToolMutationState.js";
import { UiStoreError } from "./errors.js";
import { gitHubReviewJournal } from "../github/reviewJournal.js";
import { createGitHubConnectionRuntime } from "../github/wiring.js";
import type {
  JiraChatToolMutationIntent as ChatToolMutationIntent,
  ChatToolMutationStore,
} from "./chatToolMutationTypes.js";
const dispose: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of dispose.splice(0)) cleanup();
});
function journalOf(store: UiStore): ChatToolMutationStore {
  if (store.chatToolMutations === undefined)
    throw new Error("Expected production mutation journal");
  return store.chatToolMutations;
}
function intentFor(
  store: UiStore,
  chatId: string,
  clientTurnId = "synthetic-turn",
): ChatToolMutationIntent {
  const turn = store.admitChatTurn(clientTurnId, {
    chatId,
    role: "user",
    content: "synthetic-private-body",
    timestamp: 1000,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
  if (turn.kind !== "admitted" || turn.userMessage.canonicalTurnRef === undefined)
    throw new Error("Expected synthetic turn admission");
  return {
    invocationId: "invocation-one",
    chatId,
    userMessageId: turn.userMessage.id,
    turnRef: turn.userMessage.canonicalTurnRef,
    actorId: "actor-private",
    podId: "pod-private",
    bindingGeneration: 1,
    credentialGeneration: 1,
    authorityDigest: "a".repeat(64),
    actionDigest: "b".repeat(64),
    operation: "jira.create",
    correlationId: "correlation-one",
  };
}
interface Fixture {
  readonly db: DatabaseSync;
  readonly store: UiStore;
  readonly journal: ChatToolMutationStore;
  readonly intent: ChatToolMutationIntent;
  readonly logs: ReturnType<typeof createBufferedServerLogSink>;
}
function fixture(): Fixture {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  runMigrations(db);
  const store = buildUiStoreOverDatabase(db);
  dispose.push(() => {
    store.close();
  });
  const project = store.createProject(process.cwd());
  const chat = store.createChat(project.path, "Synthetic", "model");
  const logs = createBufferedServerLogSink();
  return {
    db,
    store,
    journal: createChatToolMutationStore(db, () => 1000, logs),
    intent: intentFor(store, chat.id),
    logs,
  };
}
function dispatch(f: Fixture): void {
  expect(f.journal.prepare(f.intent).kind).toBe("prepared");
  expect(f.journal.beginDispatch(f.intent.invocationId, () => true)).toBe(true);
}
it("upgrades schema 46 without rewriting existing chats or canonical user turns", () => {
  const f = fixture();
  const before = f.db.prepare("SELECT * FROM chat_messages").all();
  const chats = f.db.prepare("SELECT * FROM chats").all();
  rewindSchemaFixture(f.db, 46);
  runMigrations(f.db);
  expect(f.db.prepare("SELECT * FROM chat_messages").all()).toEqual(before);
  expect(f.db.prepare("SELECT * FROM chats").all()).toEqual(chats);
  expect(f.journal.prepare(f.intent).kind).toBe("prepared");
});
it("retains a dispatched action across restart and never dispatches it twice", () => {
  const directory = mkdtempSync(join(tmpdir(), "keiko-tool-journal-"));
  const path = join(directory, "ui.sqlite");
  let store: UiStore | undefined = createNodeUiStore(path);
  try {
    const project = store.createProject(process.cwd());
    const intent = intentFor(store, store.createChat(project.path, "Synthetic", "model").id);
    expect(journalOf(store).prepare(intent).kind).toBe("prepared");
    let effects = 0;
    if (journalOf(store).beginDispatch(intent.invocationId, () => true)) effects++;
    expect(effects).toBe(1);
    store.close();
    store = undefined;
    store = createNodeUiStore(path);
    expect(journalOf(store).find(intent.invocationId)).toMatchObject({
      phase: "dispatched",
      outcome: null,
    });
    if (journalOf(store).beginDispatch(intent.invocationId, () => true)) effects++;
    expect(effects).toBe(1);
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
describe("an unconfirmed earlier write of the same kind (#4905)", () => {
  function sent(
    f: Fixture,
    index: number,
    actionDigest: string,
    outcome: "unknown" | "succeeded",
    at: number,
    override: {
      readonly podId?: string;
      readonly batchDigest?: string;
      readonly operation?: "jira.create-issues";
    } = {},
  ): void {
    const journal = createChatToolMutationStore(f.db, () => at, f.logs);
    const turn = intentFor(f.store, f.intent.chatId, `turn-${String(index)}`);
    const invocationId = `invocation-${String(index)}`;
    expect(journal.prepare({ ...turn, ...override, invocationId, actionDigest }).kind).toBe(
      "prepared",
    );
    expect(journal.beginDispatch(invocationId, () => true)).toBe(true);
    if (outcome === "succeeded") journal.acknowledge(invocationId, 201);
    journal.settle(invocationId, outcome);
  }
  const SAME = "c".repeat(64);
  const OTHER = "d".repeat(64);
  const asks = (
    f: Fixture,
    actionDigest: string,
    operation = "jira.create",
    podId = f.intent.podId,
  ): boolean =>
    f.journal.unconfirmedEarlierWrite({
      chatId: f.intent.chatId,
      operation,
      actionDigest,
      podId,
      turnRef: f.intent.turnRef,
    });

  it("is said for the same write and for a reworded one of the same kind", () => {
    const f = fixture();
    expect(asks(f, SAME)).toBe(false);
    sent(f, 1, SAME, "unknown", 1_000);
    expect(asks(f, SAME)).toBe(true);
    expect(asks(f, OTHER)).toBe(true);
    expect(asks(f, SAME, "jira.comment")).toBe(false);
  });

  it("is not said within the turn that sent it, which is blocked anyway", () => {
    const f = fixture();
    dispatch(f);
    f.journal.settle(f.intent.invocationId, "unknown");
    expect(asks(f, f.intent.actionDigest)).toBe(false);
  });

  it("stays for the same write until that write is confirmed, and ends for others at any confirmation", () => {
    const f = fixture();
    sent(f, 1, SAME, "unknown", 1_000);
    sent(f, 2, OTHER, "succeeded", 2_000);
    expect(asks(f, SAME)).toBe(true);
    expect(asks(f, OTHER)).toBe(false);
    sent(f, 3, SAME, "succeeded", 3_000);
    expect(asks(f, SAME)).toBe(false);
  });

  // Keiko quit or crashed while the request was out: nothing settles that row later, and Jira may
  // well have applied it.
  it("is said for a write that left Keiko and was never settled", () => {
    for (const [index, acknowledged] of [false, true].entries()) {
      const f = fixture();
      const invocationId = `open-${String(index)}`;
      const turn = intentFor(f.store, f.intent.chatId, `turn-${invocationId}`);
      f.journal.prepare({ ...turn, invocationId, actionDigest: SAME });
      expect(asks(f, SAME)).toBe(false);
      expect(f.journal.beginDispatch(invocationId, () => true)).toBe(true);
      if (acknowledged) f.journal.acknowledge(invocationId, 201);
      expect(asks(f, SAME)).toBe(true);
    }
  });

  it("stays when only another connection confirmed the same content", () => {
    const f = fixture();
    sent(f, 1, SAME, "unknown", 1_000);
    sent(f, 2, SAME, "succeeded", 2_000, { podId: "pod-other" });
    expect(asks(f, SAME)).toBe(true);
  });

  // A draft writes its items as creates: running the draft again has to ask about those.
  it("is said for a draft when one of its items was not confirmed", () => {
    const f = fixture();
    const batchDigest = "e".repeat(64);
    sent(f, 1, SAME, "unknown", 1_000, { batchDigest });
    expect(asks(f, OTHER, "jira.draft")).toBe(true);
    sent(f, 2, OTHER, "succeeded", 2_000);
    expect(asks(f, OTHER, "jira.draft")).toBe(true);
    sent(f, 3, SAME, "succeeded", 3_000, { batchDigest });
    expect(asks(f, OTHER, "jira.draft")).toBe(false);
  });

  // Every way of creating a ticket asks about every other way: otherwise the second one is silent.
  it.each([
    [undefined, "jira.draft"],
    ["jira.create-issues", "jira.draft"],
    ["jira.create-issues", "jira.create"],
    [undefined, "jira.create-issues"],
  ] as const)("is said across the ways of creating tickets (%s, then %s)", (before, next) => {
    const f = fixture();
    sent(f, 1, SAME, "unknown", 1_000, before === undefined ? {} : { operation: before });
    expect(asks(f, OTHER, next)).toBe(true);
    expect(asks(f, OTHER, "jira.comment")).toBe(false);
    sent(f, 2, OTHER, "succeeded", 2_000);
    expect(asks(f, OTHER, next)).toBe(false);
  });

  // A draft's own digest is what its items carry as their batch: running it again is identical.
  it("keeps asking about the same draft after another draft was created", () => {
    const f = fixture();
    const draft = "e".repeat(64);
    sent(f, 1, SAME, "unknown", 1_000, { batchDigest: draft });
    sent(f, 2, OTHER, "succeeded", 2_000, { batchDigest: "1".repeat(64) });
    expect(asks(f, draft, "jira.draft")).toBe(true);
    expect(asks(f, "2".repeat(64), "jira.draft")).toBe(false);
  });

  it("ends on a replaced connection once a write there was confirmed", () => {
    const f = fixture();
    sent(f, 1, SAME, "unknown", 1_000);
    expect(asks(f, OTHER, "jira.create", "pod-new")).toBe(true);
    sent(f, 2, OTHER, "succeeded", 2_000, { podId: "pod-new" });
    expect(asks(f, OTHER, "jira.create", "pod-new")).toBe(false);
    expect(asks(f, OTHER)).toBe(true);
  });

  it("ends for a single write after a draft item once another create was confirmed", () => {
    const f = fixture();
    sent(f, 1, SAME, "unknown", 1_000, { batchDigest: "e".repeat(64) });
    sent(f, 2, OTHER, "succeeded", 2_000);
    expect(asks(f, OTHER)).toBe(false);
    expect(asks(f, SAME)).toBe(true);
    sent(f, 3, "f".repeat(64), "succeeded", 3_000, { batchDigest: "1".repeat(64) });
    expect(asks(f, OTHER, "jira.draft")).toBe(false);
  });
});
describe("durable mutation admission", () => {
  it("reads its durable outcome after an ended turn without admitting another effect", () => {
    const f = fixture();
    dispatch(f);
    f.journal.settle(f.intent.invocationId, "unknown");
    f.store.failChatTurn(f.intent.chatId, "synthetic-turn");
    expect(f.journal.prepare(f.intent)).toMatchObject({
      kind: "replayed",
      record: { outcome: "unknown" },
    });
    expect(
      f.journal.beginDispatch(f.intent.invocationId, () => {
        throw new TypeError("Must never dispatch a replay");
      }),
    ).toBe(false);
    expect(() => f.journal.prepare({ ...f.intent, actorId: "another-actor" })).toThrow();
    expect(() =>
      f.journal.prepare({ ...f.intent, invocationId: "new-action", actionDigest: "c".repeat(64) }),
    ).toThrow();
    expect(f.journal.find("new-action")).toBeUndefined();
  });
  it("deduplicates equivalent actions even when a model supplies a different call identity", () => {
    const f = fixture();
    dispatch(f);
    expect(f.journal.prepare({ ...f.intent, invocationId: "invocation-two" })).toMatchObject({
      kind: "replayed",
      record: { invocationId: "invocation-one", phase: "dispatched" },
    });
    expect(f.journal.find("invocation-two")).toBeUndefined();
    expect(
      f.journal.beginDispatch(f.intent.invocationId, () => {
        throw new Error("Must not reauthorize an already dispatched action");
      }),
    ).toBe(false);
  });
  // #4176: an attachment that was refused or never sent left no remote effect, and the model is told
  // to request it again; the retry in the same turn is a new attempt, not a replay of the refusal.
  describe("retrying an attachment in the same turn", () => {
    const attach = (f: Fixture): ChatToolMutationIntent => ({
      ...f.intent,
      operation: "jira.attach",
    });
    it.each(["rejected", "not-dispatched"] as const)(
      "does not replay a %s attachment",
      (outcome) => {
        const f = fixture();
        const first = attach(f);
        f.journal.prepare(first);
        f.journal.settle(first.invocationId, outcome);
        const retry = { ...first, invocationId: "invocation-retry" };
        expect(f.journal.prepare(retry)).toMatchObject({
          kind: "prepared",
          record: { invocationId: "invocation-retry", phase: "prepared" },
        });
        expect(f.journal.find(first.invocationId)).toMatchObject({ outcome, phase: "settled" });
        expect(
          f.journal.prepare({ ...retry, invocationId: "invocation-retry-again" }),
        ).toMatchObject({
          kind: "replayed",
          record: { invocationId: "invocation-retry" },
        });
      },
    );
    it.each(["succeeded", "succeeded-unconfirmed"] as const)(
      "still replays, or blocks after, a %s attachment",
      (outcome) => {
        const f = fixture();
        const first = attach(f);
        f.journal.prepare(first);
        f.journal.beginDispatch(first.invocationId, () => true);
        f.journal.acknowledge(first.invocationId, 200);
        f.journal.settle(first.invocationId, outcome);
        expect(f.journal.prepare({ ...first, invocationId: "invocation-retry" })).toMatchObject({
          kind: "replayed",
          record: { invocationId: first.invocationId, outcome },
        });
      },
    );
    it("does not retry any other refused operation", () => {
      const f = fixture();
      f.journal.prepare(f.intent);
      f.journal.settle(f.intent.invocationId, "rejected");
      expect(f.journal.prepare({ ...f.intent, invocationId: "invocation-retry" })).toMatchObject({
        kind: "replayed",
        record: { invocationId: f.intent.invocationId, outcome: "rejected" },
      });
    });
  });
  it.each([
    { actorId: "another-actor" },
    { podId: "another-pod" },
    { bindingGeneration: 2 },
    { credentialGeneration: 2 },
    { authorityDigest: "c".repeat(64) },
    { operation: "jira.edit" as const },
  ])("rejects changed context for an existing action: %j", (patch) => {
    const f = fixture();
    f.journal.prepare(f.intent);
    expect(() => f.journal.prepare({ ...f.intent, ...patch })).toThrow("conflicts");
  });
  it("requires the real pending user turn in its owning chat", () => {
    const f = fixture();
    expect(() => f.journal.prepare({ ...f.intent, turnRef: "synthetic-turn" })).toThrow(
      "conflicts",
    );
    const other = f.store.createChat(process.cwd(), "Other", "model");
    expect(() => f.journal.prepare({ ...f.intent, chatId: other.id })).toThrow("conflicts");
    f.store.failChatTurn(f.intent.chatId, "synthetic-turn", "cancelled");
    expect(() => f.journal.prepare(f.intent)).toThrow("conflicts");
  });
  it("rolls back guard-side approval claims when final authorization fails", () => {
    const f = fixture();
    f.db.exec(
      "CREATE TABLE synthetic_approval (consumed INTEGER); INSERT INTO synthetic_approval VALUES (0)",
    );
    f.journal.prepare(f.intent);
    expect(
      f.journal.beginDispatch(f.intent.invocationId, () => {
        f.db.exec("UPDATE synthetic_approval SET consumed = 1");
        return false;
      }),
    ).toBe(false);
    expect(f.db.prepare("SELECT consumed FROM synthetic_approval").get()?.consumed).toBe(0);
    expect(f.journal.find(f.intent.invocationId)?.phase).toBe("prepared");
  });
  it("refuses non-durable savepoints and weakened SQLite synchronization", () => {
    const f = fixture();
    f.db.exec("BEGIN");
    expect(() => f.journal.prepare(f.intent)).toThrow("conflicts");
    f.db.exec("ROLLBACK");
    f.db.exec("PRAGMA synchronous = NORMAL");
    expect(() => f.journal.prepare(f.intent)).toThrow("conflicts");
    expect(f.journal.find(f.intent.invocationId)).toBeUndefined();
  });
  it("does not authorize dispatch when persistence fails, and keeps SQL errors private", () => {
    const f = fixture();
    f.journal.prepare(f.intent);
    f.db.exec(
      "CREATE TRIGGER synthetic_failure BEFORE UPDATE ON chat_tool_mutations BEGIN SELECT RAISE(ABORT, 'synthetic-sensitive-detail'); END",
    );
    expect(() => f.journal.beginDispatch(f.intent.invocationId, () => true)).toThrow(
      "The mutation journal could not be persisted.",
    );
    expect(f.journal.find(f.intent.invocationId)?.phase).toBe("prepared");
    expect(f.logs.events.some((event) => event.extra?.event === "dispatched")).toBe(false);
    expect(JSON.stringify(f.logs.events)).not.toContain("synthetic-sensitive-detail");
  });
  it("retains deduplication tombstones when a user message is removed and recreated", () => {
    const f = fixture();
    dispatch(f);
    f.journal.settle(f.intent.invocationId, "unknown");
    f.db.prepare("DELETE FROM chat_messages WHERE id = ?").run(f.intent.userMessageId);
    expect(f.journal.find(f.intent.invocationId)?.userMessageId).toBeNull();
    const replacement = intentFor(f.store, f.intent.chatId);
    expect(f.journal.prepare({ ...replacement, invocationId: "replacement" })).toMatchObject({
      kind: "replayed",
      record: { outcome: "unknown" },
    });
    f.store.deleteChat(f.intent.chatId);
    expect(f.journal.find(f.intent.invocationId)).toBeUndefined();
  });
  it("does not count records that settled before anything was sent (#4175)", () => {
    const f = fixture();
    const prepare = (index: number): string => {
      const invocationId = `invocation-${String(index)}`;
      expect(
        f.journal.prepare({
          ...f.intent,
          invocationId,
          actionDigest: index.toString(16).padStart(64, "0"),
        }).kind,
      ).toBe("prepared");
      return invocationId;
    };
    for (let index = 0; index < 40; index++)
      f.journal.settle(prepare(index), index % 2 === 0 ? "not-dispatched" : "rejected");
    for (let index = 40; index < 72; index++) prepare(index);
    expect(f.journal.prepare(f.intent)).toEqual({ kind: "blocked", reason: "capacity" });
  });
  it("keeps counting writes the provider answered", () => {
    const f = fixture();
    for (let index = 0; index < 32; index++) {
      const invocationId = `invocation-${String(index)}`;
      f.journal.prepare({
        ...f.intent,
        invocationId,
        actionDigest: index.toString(16).padStart(64, "0"),
      });
      f.journal.beginDispatch(invocationId, () => true);
      f.journal.acknowledge(invocationId, 201);
      f.journal.settle(invocationId, "succeeded");
    }
    expect(f.journal.prepare(f.intent)).toEqual({ kind: "blocked", reason: "capacity" });
  });
  it("admits the items of one approved draft as their own bounded batch (#4178)", () => {
    const f = fixture();
    const batch = "d".repeat(64);
    const item = (index: number): ChatToolMutationIntent => ({
      ...f.intent,
      invocationId: `item-${String(index)}`,
      actionDigest: (index + 1).toString(16).padStart(64, "0"),
      batchDigest: batch,
    });
    // Far past the 32 single writes a turn admits: the approved draft authorizes its own items.
    for (let index = 0; index < 100; index++)
      expect(f.journal.prepare(item(index)).kind).toBe("prepared");
    expect(f.journal.find("item-0")).toMatchObject({ batchDigest: batch });
    // Single writes of the turn are still counted on their own.
    for (let index = 0; index < 32; index++)
      expect(
        f.journal.prepare({
          ...f.intent,
          invocationId: `single-${String(index)}`,
          actionDigest: `f${index.toString(16)}`.padStart(64, "0"),
        }).kind,
      ).toBe("prepared");
    expect(f.journal.prepare(f.intent)).toEqual({ kind: "blocked", reason: "capacity" });
  });
  it("has no item-count limit for a batch, and refuses a replay under another batch", () => {
    const f = fixture();
    const batch = "e".repeat(64);
    const item = (index: number): ChatToolMutationIntent => ({
      ...f.intent,
      invocationId: `item-${String(index)}`,
      actionDigest: (index + 1).toString(16).padStart(64, "0"),
      batchDigest: batch,
    });
    for (let index = 0; index < 1200; index++)
      expect(f.journal.prepare(item(index)).kind).toBe("prepared");
    expect(() => f.journal.prepare({ ...item(0), batchDigest: "f".repeat(64) })).toThrow();
    expect(() => f.journal.prepare({ ...item(0), batchDigest: "not-a-digest" })).toThrow();
  });
  it("keeps batch items out of the history projection's single-write window", () => {
    const f = fixture();
    const batch = "c".repeat(64);
    for (let index = 0; index < 40; index++)
      f.journal.prepare({
        ...f.intent,
        invocationId: `item-${String(index)}`,
        actionDigest: (index + 1).toString(16).padStart(64, "0"),
        batchDigest: batch,
      });
    const turn = readChatToolMutationTurn(f.db, f.intent.chatId, f.intent.turnRef);
    expect(turn).toHaveLength(0);
  });
  it("bounds intent growth within a canonical turn", () => {
    const f = fixture();
    for (let index = 0; index < 32; index++)
      expect(
        f.journal.prepare({
          ...f.intent,
          invocationId: `invocation-${String(index)}`,
          actionDigest: index.toString(16).padStart(64, "0"),
        }).kind,
      ).toBe("prepared");
    expect(f.journal.prepare(f.intent)).toEqual({ kind: "blocked", reason: "capacity" });
  });
});
it("stops before HTTP when pre-effect logging fails, without erasing the dispatch tombstone", () => {
  const f = fixture();
  f.journal.prepare(f.intent);
  const failing = createChatToolMutationStore(f.db, () => 1000, {
    write: () => {
      throw new Error("synthetic-private-sink-error");
    },
  });
  expect(() => failing.beginDispatch(f.intent.invocationId, () => true)).toThrow(
    "The mutation journal activity could not be recorded.",
  );
  expect(f.journal.find(f.intent.invocationId)?.phase).toBe("dispatched");
  expect(failing.beginDispatch(f.intent.invocationId, () => true)).toBe(false);
});
it("does not change an observed success when terminal logging fails", () => {
  const f = fixture();
  dispatch(f);
  f.journal.acknowledge(f.intent.invocationId, 200);
  const failing = createChatToolMutationStore(f.db, () => 1000, {
    write: () => {
      throw new Error("synthetic-private-sink-error");
    },
  });
  expect(failing.settle(f.intent.invocationId, "succeeded").outcome).toBe("succeeded");
});
describe("remote observation and terminal outcomes", () => {
  it("keeps a successful acknowledgement when body reading or confirmation later fails", () => {
    const f = fixture();
    dispatch(f);
    expect(f.journal.acknowledge(f.intent.invocationId, 204).phase).toBe("acknowledged");
    expect(() => f.journal.settle(f.intent.invocationId, "unknown")).toThrow("conflicts");
    expect(f.journal.settle(f.intent.invocationId, "succeeded-unconfirmed").outcome).toBe(
      "succeeded-unconfirmed",
    );
    f.journal.settle(f.intent.invocationId, "succeeded-unconfirmed");
    expect(f.logs.events.filter((event) => event.extra?.event === "settled")).toHaveLength(1);
  });
  it("does not invent success or rejection before a request is dispatched", () => {
    const f = fixture();
    f.journal.prepare(f.intent);
    expect(() => f.journal.settle(f.intent.invocationId, "succeeded")).toThrow("conflicts");
    expect(() => f.journal.acknowledge(f.intent.invocationId, 200)).toThrow("conflicts");
    expect(f.journal.settle(f.intent.invocationId, "not-dispatched").outcome).toBe(
      "not-dispatched",
    );
  });
  it.each([400, 401, 403, 404, 405, 409, 412, 413, 415, 422, 429])(
    "never treats HTTP %i alone as proof that no remote effect occurred",
    (status) => {
      const f = fixture();
      dispatch(f);
      f.journal.acknowledge(f.intent.invocationId, status);
      expect(() => f.journal.settle(f.intent.invocationId, "rejected")).toThrow("conflicts");
      expect(f.journal.settle(f.intent.invocationId, "unknown").httpStatus).toBe(status);
      expect(f.journal.beginDispatch(f.intent.invocationId, () => true)).toBe(false);
    },
  );
  it.each([302, 408, 418, 500, 502, 503])(
    "preserves unknown effects for ambiguous HTTP %i",
    (status) => {
      const f = fixture();
      dispatch(f);
      f.journal.acknowledge(f.intent.invocationId, status);
      expect(() => f.journal.settle(f.intent.invocationId, "rejected")).toThrow("conflicts");
      expect(f.journal.settle(f.intent.invocationId, "unknown").outcome).toBe("unknown");
    },
  );
  // #4176: Data Center validates a whole request before it applies anything, so a client error that
  // carries Jira's parsable error document is a definitive rejection. The proof comes from the
  // caller; the status alone (pinned above) never is one.
  describe("a rejection Jira proved with its own error document", () => {
    const EVIDENCE = { jiraErrorDocument: true } as const;

    it.each([400, 401, 403, 404, 405, 412, 413, 415, 422])(
      "settles HTTP %i as rejected, keeps the turn open and records a closed rejection",
      (status) => {
        const f = fixture();
        dispatch(f);
        f.journal.acknowledge(f.intent.invocationId, status);

        const settled = f.journal.settle(f.intent.invocationId, "rejected", undefined, EVIDENCE);

        expect(settled).toMatchObject({
          phase: "settled",
          outcome: "rejected",
          httpStatus: status,
        });
        expect(observedChatToolMutationOutcome(settled)).toBe("rejected");
        const next = { ...f.intent, invocationId: "corrected", actionDigest: "c".repeat(64) };
        expect(f.journal.prepare(next).kind).toBe("prepared");
        expect(f.journal.beginDispatch(next.invocationId, () => true)).toBe(true);
        const line = expectActivityLogProof(
          "chat.tool-mutation.emitted-line",
          formatActivityLogProofLine(
            f.logs.events.find((event) => event.extra?.event === "settled") ?? {},
          ),
        );
        expect(line).toMatchObject({ outcome: "rejected", rejection: "jira-error-document" });
        expect(JSON.stringify(f.logs.events)).not.toContain("synthetic-private-body");
      },
    );

    it.each([302, 408, 409, 429, 500, 502, 503])(
      "refuses the proof for the uncertain HTTP %i and keeps the turn blocked",
      (status) => {
        const f = fixture();
        dispatch(f);
        f.journal.acknowledge(f.intent.invocationId, status);

        expect(() =>
          f.journal.settle(f.intent.invocationId, "rejected", undefined, EVIDENCE),
        ).toThrow("conflicts");
        f.journal.settle(f.intent.invocationId, "unknown");
        expect(
          f.journal.prepare({ ...f.intent, invocationId: "next", actionDigest: "c".repeat(64) }),
        ).toEqual({ kind: "blocked", reason: "unknown-effect" });
      },
    );

    it("refuses the proof when no response was observed or the write was acknowledged", () => {
      const lost = fixture();
      dispatch(lost);
      expect(() =>
        lost.journal.settle(lost.intent.invocationId, "rejected", undefined, EVIDENCE),
      ).toThrow("conflicts");
      const applied = fixture();
      dispatch(applied);
      applied.journal.acknowledge(applied.intent.invocationId, 201);
      expect(() =>
        applied.journal.settle(applied.intent.invocationId, "rejected", undefined, EVIDENCE),
      ).toThrow("conflicts");
    });

    it("leaves a dispatched 4xx without a settlement unknown across a crash", () => {
      const f = fixture();
      dispatch(f);

      const record = f.journal.acknowledge(f.intent.invocationId, 400);

      expect(observedChatToolMutationOutcome(record)).toBe("unknown");
    });
  });
  it.each(["unknown", "succeeded-unconfirmed"] as const)(
    "blocks new and previously prepared mutations after %s in the same turn",
    (outcome) => {
      const f = fixture();
      f.journal.prepare(f.intent);
      const second = { ...f.intent, invocationId: "second", actionDigest: "c".repeat(64) };
      f.journal.prepare(second);
      expect(f.journal.beginDispatch(f.intent.invocationId, () => true)).toBe(true);
      expect(f.journal.beginDispatch(second.invocationId, () => true)).toBe(false);
      if (outcome === "succeeded-unconfirmed") f.journal.acknowledge(f.intent.invocationId, 201);
      f.journal.settle(f.intent.invocationId, outcome);
      expect(f.journal.beginDispatch(second.invocationId, () => true)).toBe(false);
      expect(
        f.journal.prepare({ ...second, invocationId: "third", actionDigest: "d".repeat(64) }),
      ).toEqual({ kind: "blocked", reason: "unknown-effect" });
      f.store.failChatTurn(f.intent.chatId, "synthetic-turn", "failed");
      const newTurn = {
        ...intentFor(f.store, f.intent.chatId, "explicit-new-turn"),
        invocationId: "new-turn-action",
      };
      expect(f.journal.prepare(newTurn).kind).toBe("prepared");
      expect(f.journal.beginDispatch(newTurn.invocationId, () => true)).toBe(true);
    },
  );
  it("emits reconstructible body-free state evidence from the actual store", () => {
    const f = fixture();
    dispatch(f);
    f.journal.settle(f.intent.invocationId, "unknown");
    const terminal = f.logs.events.find((event) => event.extra?.event === "settled");
    expectActivityLogProof(
      "chat.tool-mutation.emitted-line",
      formatActivityLogProofLine(terminal ?? {}),
    );
    expect(f.logs.events.map((event) => event.extra?.event)).toEqual([
      "prepared",
      "dispatched",
      "settled",
    ]);
    for (const privateValue of [
      "synthetic-private-body",
      f.intent.actorId,
      f.intent.podId,
      f.intent.chatId,
      f.intent.userMessageId,
      f.intent.authorityDigest,
    ])
      expect(JSON.stringify(f.logs.events)).not.toContain(privateValue);
  });
});

it("records a known local rejection only before possible dispatch", () => {
  const f = fixture();
  f.journal.prepare(f.intent);
  expect(f.journal.beginDispatch(f.intent.invocationId, () => false)).toBe(false);
  expect(f.journal.settle(f.intent.invocationId, "rejected")).toMatchObject({
    outcome: "rejected",
    httpStatus: null,
  });
  expect(f.journal.beginDispatch(f.intent.invocationId, () => true)).toBe(false);
});
it.each([400, 401, 403, 429])(
  "retains unknown effect and both queue barriers after committed HTTP %i across restart",
  (status) => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-tool-uncertainty-"));
    const path = join(directory, "ui.sqlite");
    let store: UiStore | undefined = createNodeUiStore(path);
    let effects = 0;
    try {
      const project = store.createProject(process.cwd());
      const intent = intentFor(store, store.createChat(project.path, "Synthetic", "model").id);
      let journal = journalOf(store);
      journal.prepare(intent);
      const queued = { ...intent, invocationId: "queued", actionDigest: "c".repeat(64) };
      journal.prepare(queued);
      if (journal.beginDispatch(intent.invocationId, () => true)) effects++;
      expect(effects).toBe(1); // Synthetic remote effect precedes the error response.
      journal.acknowledge(intent.invocationId, status);
      journal.settle(intent.invocationId, "unknown");
      expect(journal.beginDispatch(queued.invocationId, () => true)).toBe(false);
      store.close();
      store = undefined;
      store = createNodeUiStore(path);
      intentFor(store, intent.chatId); // Retry the same canonical turn after startup recovery.
      journal = journalOf(store);
      expect(journal.find(intent.invocationId)?.outcome).toBe("unknown");
      if (journal.beginDispatch(intent.invocationId, () => true)) effects++;
      if (journal.beginDispatch(queued.invocationId, () => true)) effects++;
      expect(effects).toBe(1);
      expect(
        journal.prepare({ ...intent, invocationId: "new-action", actionDigest: "d".repeat(64) }),
      ).toEqual({ kind: "blocked", reason: "unknown-effect" });
    } finally {
      store?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
it.each([400, 403, 429])(
  "repairs a schema-47 post-dispatch rejection for HTTP %i on upgrade",
  (status) => {
    const f = fixture();
    dispatch(f);
    f.journal.acknowledge(f.intent.invocationId, status);
    f.db
      .prepare(
        "UPDATE chat_tool_mutations SET phase = 'settled', outcome = 'rejected' WHERE invocation_id = ?",
      )
      .run(f.intent.invocationId);
    rewindSchemaFixture(f.db, 47);
    runMigrations(f.db);
    expect(f.journal.find(f.intent.invocationId)?.outcome).toBe("unknown");
    expect(
      f.journal.prepare({ ...f.intent, invocationId: "new-action", actionDigest: "d".repeat(64) }),
    ).toEqual({ kind: "blocked", reason: "unknown-effect" });
  },
);

it("does not allow the non-terminal pending projection to settle a journal record", () => {
  const f = fixture();
  f.journal.prepare(f.intent);
  expect(() => f.journal.settle(f.intent.invocationId, "pending" as JiraMutationOutcome)).toThrow();
  expect(f.journal.find(f.intent.invocationId)).toMatchObject({ phase: "prepared", outcome: null });
});

function mcpIntent(
  f: Pick<Fixture, "intent">,
): import("./chatToolMutationTypes.js").McpChatToolMutationIntent {
  return {
    ...f.intent,
    sourceKind: "configured-mcp",
    podId: null,
    bindingGeneration: null,
    credentialGeneration: null,
    configurationDigest: "c".repeat(64),
    serverName: "synthetic",
    toolName: "create_note",
    operation: "mcp_synthetic_create_note_1",
  };
}

function githubEffect(
  intent: ChatToolMutationIntent,
  operation = "github.submit-review",
): ReturnType<typeof mcpIntent> {
  return { ...mcpIntent({ intent }), serverName: "keiko-github", toolName: operation, operation };
}

it("archives a verified creation with its receipt before the next explicitly approved attempt", () => {
  const f = fixture();
  const first = githubEffect(f.intent, "github.create-issue");
  f.journal.prepareRetryableEffect(first);
  expect(f.journal.beginDispatch(first.invocationId, () => true)).toBe(true);
  f.journal.acknowledgeMcp(first.invocationId, true, 44, 8);
  f.journal.acknowledgeManagedReadback(first.invocationId, { id: 44, number: 8 });
  f.store.failChatTurn(f.intent.chatId, "synthetic-turn");
  const next = githubEffect(intentFor(f.store, f.intent.chatId, "second-turn"), first.operation);
  expect(f.journal.prepareRetryableEffect(next).kind).toBe("prepared");
  expect(f.journal.gitHubCreationReceipt(next.invocationId)).toBeUndefined();
  const row = f.db
    .prepare("SELECT invocation_id AS id FROM chat_tool_mutations WHERE turn_ref=?")
    .get(first.turnRef);
  if (typeof row?.id !== "string") throw new Error("Missing archived attempt");
  expect(f.journal.gitHubCreationReceipt(row.id)).toEqual({ id: 44, number: 8 });
  expect(f.journal.beginDispatch(next.invocationId, () => true)).toBe(true);
  f.journal.acknowledgeMcp(next.invocationId, true, 45, 9);
  expect(() => {
    f.journal.acknowledgeManagedReadback(next.invocationId, { id: 44, number: 8 });
  }).toThrow("conflicts");
  expect(f.journal.find(next.invocationId)?.phase).toBe("acknowledged");
  f.journal.acknowledgeManagedReadback(next.invocationId, { id: 45, number: 9 });
  expect(f.journal.find(next.invocationId)?.outcome).toBe("succeeded");
});

it.each(["rejected", "not-dispatched", "pending-reservation", "dispatched", "unknown"] as const)(
  "keeps a durable managed GitHub %s separate from a fresh human turn",
  (outcome) => {
    const f = fixture();
    const initial = githubEffect(f.intent);
    expect(f.journal.prepareRetryableEffect(initial).kind).toBe("prepared");
    expect(
      f.journal.beginDispatch(initial.invocationId, () => outcome !== "pending-reservation"),
    ).toBe(outcome !== "pending-reservation");
    if (outcome === "rejected")
      f.journal.settleManagedNonEffect(initial.invocationId, { kind: "rejected", status: 429 });
    if (outcome === "not-dispatched")
      f.journal.settleManagedNonEffect(initial.invocationId, { kind: "not-dispatched" });
    if (outcome === "unknown") f.journal.settle(initial.invocationId, "unknown");
    f.store.failChatTurn(f.intent.chatId, "synthetic-turn");
    const next = githubEffect(intentFor(f.store, f.intent.chatId, "fresh-approval"));
    if (outcome === "unknown" || outcome === "dispatched") {
      expect(() => f.journal.prepareRetryableEffect(next)).toThrow("conflicts");
      expect(f.journal.find(next.invocationId)?.turnRef).toBe(initial.turnRef);
      return;
    }
    expect(() =>
      f.journal.prepareRetryableEffect({ ...next, actionDigest: "d".repeat(64) }),
    ).toThrow("conflicts");
    expect(f.journal.prepareRetryableEffect(next).kind).toBe("prepared");
    expect(f.journal.find(next.invocationId)).toMatchObject({
      turnRef: next.turnRef,
      phase: "prepared",
    });
    expect(
      f.db
        .prepare("SELECT phase, outcome FROM chat_tool_mutations WHERE turn_ref=?")
        .get(initial.turnRef),
    ).toMatchObject({
      phase: "settled",
      outcome: outcome === "rejected" ? "rejected" : "not-dispatched",
    });
    expect(f.journal.beginDispatch(next.invocationId, () => true)).toBe(true);
    expect(f.journal.beginDispatch(next.invocationId, () => true)).toBe(false);
  },
);

it("keeps a native 429 terminal for the same turn and preserves the single active dispatch rule", () => {
  const f = fixture();
  const request = githubEffect(f.intent);
  expect(f.journal.prepareRetryableEffect(request).kind).toBe("prepared");
  const next = { ...request, invocationId: "second-effect", actionDigest: "d".repeat(64) };
  expect(f.journal.prepareRetryableEffect(next).kind).toBe("prepared");
  expect(f.journal.beginDispatch(request.invocationId, () => true)).toBe(true);
  expect(f.journal.beginDispatch(next.invocationId, () => true)).toBe(false);
  for (const status of [302, 408, 503]) {
    expect(() => {
      f.journal.settleManagedNonEffect(request.invocationId, { kind: "rejected", status });
    }).toThrow("conflicts");
  }
  f.journal.settleManagedNonEffect(request.invocationId, { kind: "rejected", status: 429 });
  expect(f.journal.prepareRetryableEffect(request).kind).toBe("replayed");
  expect(f.journal.beginDispatch(request.invocationId, () => true)).toBe(false);
  expect(f.journal.beginDispatch(next.invocationId, () => true)).toBe(true);
});

it("refuses the GitHub-only rejection proof for an external MCP record", () => {
  const f = fixture();
  const intent = mcpIntent(f);
  f.journal.prepare(intent);
  f.journal.beginDispatch(intent.invocationId, () => true);
  expect(() => {
    f.journal.settleManagedNonEffect(intent.invocationId, { kind: "rejected", status: 429 });
  }).toThrow("conflicts");
  expect(f.journal.find(intent.invocationId)?.phase).toBe("dispatched");
});

it("admits one exact reply body per target and human turn", () => {
  const f = fixture();
  const operation = "github.reply-to-review-comment";
  const target = "a".repeat(64);
  const original = "b".repeat(64);
  const revised = "c".repeat(64);
  const first = gitHubReviewJournal(f.journal, githubEffect(f.intent, operation));
  expect(first.begin(target, () => true, original)).toBeUndefined();
  first.settled(
    target,
    {
      outcome: "published",
      reviewId: 5,
      url: "https://example.invalid",
      reconciled: false,
    },
    original,
  );
  expect(first.state(target, revised)).toBe("fresh");
  expect(first.check(target, revised)).toBe("reply-already-attempted");
  expect(first.begin(target, () => true, revised)).toBe("reply-already-attempted");
  f.store.failChatTurn(f.intent.chatId, "synthetic-turn");
  const next = intentFor(f.store, f.intent.chatId, "next-reply");
  const second = gitHubReviewJournal(f.journal, githubEffect(next, operation));
  expect(second.state(target, original)).toBe("attempted");
  expect(second.begin(target, () => true, revised)).toBeUndefined();
  expect(second.state(target, revised)).toBe("attempted");
  expect(second.begin(target, () => true, original)).toBe("identity-conflict");
});

it("keeps the original GitHub creation acknowledgement through cross-Chat readback", () => {
  const f = fixture();
  const key = "a".repeat(64);
  const owner = gitHubReviewJournal(f.journal, githubEffect(f.intent));
  expect(owner.begin(key, () => false)).toBe("confirmation-required");
  expect(owner.receipt(key)).toBeUndefined();
  expect(f.journal.find(key)?.phase).toBe("prepared");
  expect(() => {
    owner.acknowledgeReceipt(key, 21);
  }).toThrow(UiStoreError);
  expect(owner.begin(key, () => true)).toBeUndefined();
  expect(f.journal.find(key)?.phase).toBe("dispatched");
  expect(owner.receipt(key)).toBeUndefined();
  owner.acknowledgeReceipt(key, 21);
  expect(() => {
    owner.acknowledgeReceipt(key, 22);
  }).toThrow(UiStoreError);
  owner.settled(key, { outcome: "refused", reason: "outcome-unknown" });
  expect(f.journal.find(key)?.outcome).toBe("succeeded-unconfirmed");
  expect(owner.owns(key)).toBe(true);
  const project = f.store.createProject(process.cwd());
  const other = intentFor(
    f.store,
    f.store.createChat(project.path, "Second synthetic chat", "model").id,
  );
  const readback = gitHubReviewJournal(f.journal, githubEffect(other));
  expect(readback.state(key)).toBe("attempted");
  expect(readback.receipt(key)).toBe(21);
  expect(readback.owns(key)).toBe(false);
  readback.settled(key, {
    outcome: "observed",
    reviewId: 21,
    url: "https://example.invalid",
    reconciled: true,
  });
  expect(f.journal.find(key)?.outcome).toBe("succeeded");
});

it("refuses a second review before confirmation when the first outcome is unknown", () => {
  const f = fixture();
  const reviews = gitHubReviewJournal(f.journal, githubEffect(f.intent));
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  expect(reviews.check(first)).toBeUndefined();
  expect(reviews.begin(first, () => true)).toBeUndefined();
  expect(reviews.check(second)).toBe("turn-blocked");
  expect(() => {
    reviews.settled(first, {
      outcome: "observed",
      reviewId: 5,
      url: "https://example.invalid",
      reconciled: true,
    });
  }).toThrow(UiStoreError);
  reviews.acknowledgeReceipt(first, 5);
  reviews.settled(first, { outcome: "refused", reason: "outcome-unknown" });
  expect(reviews.check(second)).toBe("turn-blocked");
  expect(f.journal.find(second)).toBeUndefined();
  expect(
    reviews.begin(second, () => {
      throw new Error("Confirmation must stay unconsumed");
    }),
  ).toBe("turn-blocked");
  expect(f.journal.find(second)).toBeUndefined();
  reviews.settled(first, {
    outcome: "observed",
    reviewId: 5,
    url: "https://example.invalid",
    reconciled: true,
  });
  expect(f.journal.find(first)?.outcome).toBe("succeeded");
  expect(reviews.check(second)).toBeUndefined();
});

const REPLY_TEST_REPOSITORY = { id: 8, owner: "team", name: "product" };
const REPLY_TEST_URL = "https://api.github.com/repos/team/product/pulls/2";
const REPLY_TEST_BODY = "A synthetic answer.";
const REPLY_TEST_PARENT = {
  id: 15,
  body: "A question",
  path: "README.md",
  user: { login: "reviewer" },
  pull_request_url: REPLY_TEST_URL,
};
const REPLY_TEST_PULL = {
  number: 2,
  state: "open",
  repository: REPLY_TEST_REPOSITORY,
  authorId: 8,
  files: 1,
  additions: 1,
  deletions: 1,
  merged: false,
  branch: "main",
  labels: [],
  snapshot: { head: "a".repeat(40), base: "b".repeat(40) },
} as const;

function replyTestResponse(
  value: unknown,
  status = 200,
): ReturnType<GitHubReviewSubmitPorts["read"]> {
  return Promise.resolve({ kind: "response", headers: new Headers(), status, body: value });
}

function replyTestRead(readVisible: () => boolean): GitHubReviewSubmitPorts["read"] {
  const { snapshot, number, branch, authorId, files, additions, deletions } = REPLY_TEST_PULL;
  const nativeReply = {
    id: 81,
    in_reply_to_id: REPLY_TEST_PARENT.id,
    body: REPLY_TEST_BODY,
    user: { id: 7 },
    pull_request_url: REPLY_TEST_URL,
  };
  return (request) => {
    if (request.kind !== "rest") throw new Error("Unexpected request");
    if (request.path.endsWith("/comments/15")) return replyTestResponse(REPLY_TEST_PARENT);
    if (request.path.endsWith("/comments/81"))
      return readVisible() ? replyTestResponse(nativeReply) : replyTestResponse({}, 404);
    if (request.path.endsWith("/comments"))
      return replyTestResponse(readVisible() ? [nativeReply] : []);
    return replyTestResponse({
      number,
      state: "open",
      head: { sha: snapshot.head },
      base: { sha: snapshot.base, ref: branch },
      user: { id: authorId },
      changed_files: files,
      additions,
      deletions,
    });
  };
}

type GitHubReviewReply = Parameters<typeof publishGitHubReviewReply>[1];

function replyReadbackFixture(): {
  readonly reply: GitHubReviewReply;
  readonly read: GitHubReviewSubmitPorts["read"];
  readonly write: GitHubReviewSubmitPorts["write"];
  readonly writes: () => number;
  readonly reveal: () => void;
} {
  let visible = false;
  let attempts = 0;
  const read = replyTestRead(() => visible);
  const repository = REPLY_TEST_REPOSITORY;
  const reply: GitHubReviewReply = {
    comment: REPLY_TEST_PARENT.id,
    body: REPLY_TEST_BODY,
    access: {
      args: {},
      read,
      pull: REPLY_TEST_PULL,
      binding: {
        accountId: 7,
        scope: createGitHubRepositoryScope([repository], repository.id, 1),
        endpoints: {
          webUrl: "https://github.com",
          restUrl: "https://api.github.com",
          graphqlUrl: "https://api.github.com/graphql",
          deployment: "github-com",
        },
      },
    },
  };
  return {
    reply,
    read,
    write: (): ReturnType<GitHubReviewSubmitPorts["write"]> => {
      attempts += 1;
      return replyTestResponse({ id: 81 }, 201);
    },
    writes: () => attempts,
    reveal: (): void => {
      visible = true;
    },
  };
}

it("keeps an uncertain reply read-only across Chats until exact native readback settles it", async () => {
  const f = fixture();
  const remote = replyReadbackFixture();
  const ports = (intent: ChatToolMutationIntent): GitHubReviewSubmitPorts => ({
    read: remote.read,
    write: remote.write,
    current: () => true,
    consume: () => true,
    journal: gitHubReviewJournal(f.journal, githubEffect(intent, "github.reply-to-review-comment")),
    failureLog: {
      record: (error): never => {
        throw error;
      },
    },
  });
  expect(await publishGitHubReviewReply(ports(f.intent), remote.reply)).toMatchObject({
    reason: "outcome-unknown",
  });
  const project = f.store.createProject(process.cwd());
  const second = intentFor(
    f.store,
    f.store.createChat(project.path, "Second synthetic chat", "model").id,
  );
  expect(await publishGitHubReviewReply(ports(second), remote.reply)).toMatchObject({
    reason: "outcome-unknown",
  });
  expect(remote.writes()).toBe(1);
  remote.reveal();
  expect(await publishGitHubReviewReply(ports(second), remote.reply)).toMatchObject({
    outcome: "observed",
    reviewId: 81,
  });
  expect(remote.writes()).toBe(1);
  expect(
    f.db
      .prepare("SELECT phase, outcome FROM chat_tool_mutations WHERE turn_ref=?")
      .get(f.intent.turnRef),
  ).toMatchObject({ phase: "settled", outcome: "succeeded" });
});

it("keeps a native write stopped during admission retryable only with a fresh approval", async () => {
  const f = fixture();
  const remote = replyReadbackFixture();
  const resolveToken = vi.fn(() => "synthetic-connection-token-only");
  const fetchImpl = vi.fn<typeof fetch>(() => {
    remote.reveal();
    return Promise.resolve(Response.json({ id: 81 }, { status: 201 }));
  });
  const consume = vi.fn(() => true);
  const ports = (
    intent: ChatToolMutationIntent,
    stop?: AbortController,
  ): GitHubReviewSubmitPorts => ({
    read: remote.read,
    write: (operation): ReturnType<GitHubReviewSubmitPorts["write"]> => {
      const request = requestGatewayGitHubWrite(
        {
          fetchImpl,
          resolveToken,
          gatewayLog: () => f.logs,
          ...(stop === undefined ? {} : { signal: stop.signal }),
        },
        { endpoints: remote.reply.access.binding.endpoints, addressClass: "public" },
        operation,
      );
      if (stop !== undefined)
        queueMicrotask(() => {
          stop.abort();
        });
      return request;
    },
    current: () => true,
    consume,
    journal: gitHubReviewJournal(f.journal, githubEffect(intent, "github.reply-to-review-comment")),
    failureLog: { record: vi.fn() },
  });
  const first = ports(f.intent, new AbortController());
  await expect(publishGitHubReviewReply(first, remote.reply)).resolves.toEqual({
    outcome: "refused",
    reason: "approval-stale",
    notDispatched: true,
  });
  const settlement = f.db.prepare(
    "SELECT phase, outcome FROM chat_tool_mutations WHERE turn_ref=?",
  );
  expect(settlement.get(f.intent.turnRef)).toEqual({ phase: "settled", outcome: "not-dispatched" });
  const terminal = f.logs.events.find((event) => event.extra?.event === "settled");
  expectActivityLogProof(
    "chat.tool-mutation.emitted-line",
    formatActivityLogProofLine(terminal ?? {}),
  );
  expect(terminal?.extra).toMatchObject({ outcome: "not-dispatched" });
  await expect(publishGitHubReviewReply(first, remote.reply)).resolves.toMatchObject({
    outcome: "refused",
    reason: "confirmation-required",
  });
  expect(resolveToken).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
  const second = intentFor(f.store, f.intent.chatId, "fresh-approval");
  await expect(publishGitHubReviewReply(ports(second), remote.reply)).resolves.toMatchObject({
    outcome: "published",
    reviewId: 81,
  });
  expect(settlement.get(second.turnRef)).toEqual({ phase: "settled", outcome: "succeeded" });
  expect(resolveToken).toHaveBeenCalledOnce();
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(consume).toHaveBeenCalledTimes(2);
});

async function replyStorageTransport(
  f: Fixture,
  onWrite: () => void,
): Promise<{
  readonly stateDir: string;
  readonly write: GitHubReviewSubmitPorts["write"];
  readonly fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;
}> {
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-review-storage-"));
  dispose.push(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
    if (init?.method !== "POST") return Promise.resolve(Response.json({ id: 7, login: "fixture" }));
    onWrite();
    return Promise.resolve(Response.json({ id: 81 }, { status: 201 }));
  });
  const runtime = createGitHubConnectionRuntime({
    configPath: join(stateDir, "keiko.config.json"),
    env: {},
    keychainAccess: NO_LOCAL_VAULT_KEYCHAIN,
    activityLog: f.logs,
    egress: () => undefined,
    fetchImpl,
  });
  const context = {
    correlationId: f.intent.correlationId,
    current: (): boolean => true,
    signal: new AbortController().signal,
  };
  const saved = await runtime.custody.save(
    "https://github.com",
    "synthetic-only",
    undefined,
    context,
  );
  const send = runtime.write;
  if (saved.status !== "saved" || send === undefined)
    throw new Error("Missing fixture write transport");
  fetchImpl.mockClear();
  return { stateDir, fetchImpl, write: (operation) => send(saved.connection, operation, context) };
}

it.each(["github-connections.metadata.json", "github-connector-credentials.vault"])(
  "records a durable non-effect for a GitHub write refused by %s",
  async (file) => {
    const f = fixture();
    const remote = replyReadbackFixture();
    const transport = await replyStorageTransport(f, remote.reveal);
    const consume = vi.fn(() => true);
    const record = vi.fn();
    const ports = (intent: ChatToolMutationIntent): GitHubReviewSubmitPorts => ({
      read: remote.read,
      write: transport.write,
      current: () => true,
      consume,
      journal: gitHubReviewJournal(
        f.journal,
        githubEffect(intent, "github.reply-to-review-comment"),
      ),
      failureLog: { record },
    });
    const path = join(transport.stateDir, "credentials", file);
    const bytes = readFileSync(path);
    writeFileSync(path, "invalid storage fixture", { mode: 0o600 });
    try {
      await expect(publishGitHubReviewReply(ports(f.intent), remote.reply)).resolves.toEqual({
        outcome: "refused",
        reason: "storage-unavailable",
        notDispatched: true,
      });
    } finally {
      writeFileSync(path, bytes, { mode: 0o600 });
    }
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.any(GitHubConnectionStorageError));
    const row = f.db.prepare("SELECT phase, outcome FROM chat_tool_mutations WHERE turn_ref=?");
    expect(row.get(f.intent.turnRef)).toEqual({ phase: "settled", outcome: "not-dispatched" });
    await expect(publishGitHubReviewReply(ports(f.intent), remote.reply)).resolves.toEqual({
      outcome: "refused",
      reason: "confirmation-required",
    });
    expect(transport.fetchImpl).not.toHaveBeenCalled();
    const next = intentFor(f.store, f.intent.chatId, "fresh-storage-approval");
    await expect(publishGitHubReviewReply(ports(next), remote.reply)).resolves.toMatchObject({
      outcome: "published",
      reviewId: 81,
    });
    expect(row.get(next.turnRef)).toEqual({ phase: "settled", outcome: "succeeded" });
    expect(transport.fetchImpl).toHaveBeenCalledOnce();
    expect(consume).toHaveBeenCalledTimes(2);
  },
);

it("distinguishes a full mutation turn from a storage failure", () => {
  const f = fixture();
  const reviews = gitHubReviewJournal(f.journal, githubEffect(f.intent));
  for (let index = 1; index <= 32; index += 1) {
    const key = index.toString(16).padStart(64, "0");
    expect(reviews.begin(key, () => true)).toBeUndefined();
    reviews.settled(key, {
      outcome: "published",
      reviewId: index,
      url: "https://example.invalid",
      reconciled: false,
    });
  }
  const full = "e".repeat(64);
  expect(reviews.check(full)).toBe("turn-capacity");
  expect(reviews.begin(full, () => true)).toBe("turn-capacity");
  expect(f.journal.find(full)).toBeUndefined();
});
it("journals a protocol success without a fabricated HTTP response or Jira binding", () => {
  const f = fixture();
  const intent = mcpIntent(f);
  expect(f.journal.prepare(intent).kind).toBe("prepared");
  expect(f.journal.beginDispatch(intent.invocationId, () => false)).toBe(false);
  expect(f.journal.find(intent.invocationId)?.phase).toBe("prepared");
  expect(f.journal.beginDispatch(intent.invocationId, () => true)).toBe(true);
  expect(() => f.journal.settle(intent.invocationId, "succeeded")).toThrow();
  f.journal.acknowledgeMcp(intent.invocationId, true);
  expect(f.journal.settle(intent.invocationId, "succeeded")).toMatchObject({
    sourceKind: "configured-mcp",
    podId: null,
    bindingGeneration: null,
    credentialGeneration: null,
    httpStatus: null,
    protocolOutcome: "success",
    outcome: "succeeded",
  });
  expect(f.journal.prepare({ ...intent, invocationId: "different-call" }).kind).toBe("replayed");
  expect(f.journal.beginDispatch(intent.invocationId, () => true)).toBe(false);
});
it.each([true, false])(
  "a missing or error MCP response blocks further writes (reply=%s)",
  (reply) => {
    const f = fixture();
    const intent = mcpIntent(f);
    f.journal.prepare(intent);
    expect(f.journal.beginDispatch(intent.invocationId, () => true)).toBe(true);
    if (reply) f.journal.acknowledgeMcp(intent.invocationId, false);
    expect(() => f.journal.settle(intent.invocationId, "rejected")).toThrow();
    expect(() => f.journal.settle(intent.invocationId, "succeeded")).toThrow();
    f.journal.settle(intent.invocationId, "unknown");
    const reopened = createChatToolMutationStore(f.db, () => 1001, f.logs);
    expect(
      reopened.prepare({ ...intent, invocationId: "another-write", actionDigest: "d".repeat(64) }),
    ).toEqual({ kind: "blocked", reason: "unknown-effect" });
    expect(reopened.beginDispatch(intent.invocationId, () => true)).toBe(false);
  },
);
it("refuses to mix protocol acknowledgements with Jira HTTP acknowledgements", () => {
  const f = fixture();
  const intent = mcpIntent(f);
  f.journal.prepare(intent);
  f.journal.beginDispatch(intent.invocationId, () => true);
  expect(() => f.journal.acknowledge(intent.invocationId, 200)).toThrow();
  f.journal.acknowledgeMcp(intent.invocationId, true);
  expect(() => f.journal.acknowledgeMcp(intent.invocationId, false)).toThrow();
});
it("SQL also refuses an unacknowledged MCP success", () => {
  const f = fixture();
  const intent = mcpIntent(f);
  f.journal.prepare(intent);
  f.journal.beginDispatch(intent.invocationId, () => true);
  expect(() =>
    f.db
      .prepare(
        "UPDATE chat_tool_mutations SET phase = 'settled', outcome = 'succeeded' WHERE invocation_id = ?",
      )
      .run(intent.invocationId),
  ).toThrow();
});

it.each(["missing", "error", "success"] as const)(
  "retains MCP dispatch and %s response across a real database close/reopen",
  (response) => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-mcp-restart-"));
    const path = join(directory, "ui.sqlite");
    let store: UiStore | undefined = createNodeUiStore(path);
    let effects = 0;
    try {
      const project = store.createProject(process.cwd());
      const intent = mcpIntent({
        intent: intentFor(store, store.createChat(project.path, "Synthetic", "model").id),
      });
      let journal = journalOf(store);
      journal.prepare(intent);
      if (journal.beginDispatch(intent.invocationId, () => true)) effects++;
      if (response !== "missing")
        journal.acknowledgeMcp(intent.invocationId, response === "success");
      store.close();
      store = undefined;
      store = createNodeUiStore(path);
      intentFor(store, intent.chatId);
      journal = journalOf(store);
      expect(journal.find(intent.invocationId)).toMatchObject({
        sourceKind: "configured-mcp",
        serverName: intent.serverName,
        toolName: intent.toolName,
        protocolOutcome: response === "missing" ? null : response,
        phase: response === "success" ? "acknowledged" : "dispatched",
      });
      expect(journal.prepare(intent).kind).toBe("replayed");
      if (journal.beginDispatch(intent.invocationId, () => true)) effects++;
      expect(effects).toBe(1);
      if (response !== "success") {
        expect(
          journal.prepare({ ...intent, invocationId: "next", actionDigest: "d".repeat(64) }),
        ).toEqual({ kind: "blocked", reason: "in-flight" });
      }
    } finally {
      store?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.each(["unknown", "succeeded"] as const)(
  "preserves an everyday GitHub %s when a new human turn requests the same effect",
  (outcome) => {
    const f = fixture();
    const first = githubEffect(f.intent, "github.update-issue");
    expect(f.journal.prepareRetryableEffect(first).kind).toBe("prepared");
    expect(f.journal.beginDispatch(first.invocationId, () => true)).toBe(true);
    if (outcome === "succeeded") f.journal.acknowledgeMcp(first.invocationId, true);
    f.journal.settle(first.invocationId, outcome);
    f.store.failChatTurn(f.intent.chatId, "synthetic-turn");
    const second = githubEffect(
      intentFor(f.store, f.intent.chatId, "second-change"),
      "github.update-issue",
    );
    if (outcome === "unknown") {
      expect(f.journal.checkRetryableEffect(second)).toBe("identity-conflict");
      expect(() => f.journal.prepareRetryableEffect(second)).toThrow("conflicts");
    } else {
      expect(f.journal.checkRetryableEffect(second)).toBeUndefined();
      expect(f.journal.prepareRetryableEffect(second).kind).toBe("prepared");
      expect(f.journal.beginDispatch(second.invocationId, () => true)).toBe(true);
    }
    expect(
      f.db
        .prepare("SELECT phase, outcome FROM chat_tool_mutations WHERE turn_ref=?")
        .get(first.turnRef),
    ).toMatchObject({ phase: "settled", outcome });
  },
);
