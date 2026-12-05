import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  createConnectorMutationStore,
  executeJournaledJiraMutation,
  type JiraChatToolMutationIntent,
  type JiraMutationExecution,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import { openConnectorState } from "./state.js";
import { journalEvidence } from "./activity.js";

const digest = "a".repeat(64);
const intent: JiraChatToolMutationIntent = {
  invocationId: "example-invocation",
  chatId: "test-chat",
  userMessageId: "test-message",
  turnRef: "test-turn",
  actorId: "test-actor",
  authorityDigest: digest,
  actionDigest: digest,
  operation: "jira.create",
  podId: "standalone",
  bindingGeneration: 1,
  credentialGeneration: 1,
  correlationId: "test-correlation",
};

function inState(
  test: (state: ReturnType<typeof openConnectorState>, directory: string) => void,
): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-mutation-evidence-"));
  const directory = join(root, "state");
  const state = openConnectorState(directory, "jira");
  try {
    test(state, directory);
  } finally {
    state.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it("refuses preparation when the real Activity Log filters the mandatory event", () => {
  inState((state) => {
    vi.stubEnv("KEIKO_LOG_LEVEL", "warn");
    try {
      const journal = state.journal(() => true);
      expect(() => journal.prepare(intent)).toThrow(/journal could not be persisted/u);
      expect(journal.find(intent.invocationId)).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it("refuses unpublished version-one state while retaining its unsettled effect evidence", () => {
  inState((state, directory) => {
    const journal = state.journal(() => true);
    expect(journal.prepare(intent)).toMatchObject({ kind: "prepared" });
    expect(journal.beginDispatch(intent.invocationId, () => true)).toBe(true);
    journal.settle(intent.invocationId, "unknown");
    state.db.exec("PRAGMA user_version=1");
    state.close();
    expect(() => openConnectorState(directory, "jira")).toThrow(/unsupported version/u);
    const stored = new DatabaseSync(join(directory, "jira.sqlite"), { readOnly: true });
    try {
      expect(stored.prepare("SELECT phase, outcome FROM chat_tool_mutations").get()).toEqual({
        phase: "settled",
        outcome: "unknown",
      });
    } finally {
      stored.close();
    }
  });
});

it.each([
  [false, "unknown"],
  [true, "succeeded-unconfirmed"],
] as const)(
  "projects a standalone replay without dispatch or settlement (acknowledged: %s)",
  async (acknowledged, outcome) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-mutation-replay-"));
    const state = openConnectorState(join(root, "state"), "jira");
    try {
      const journal = state.journal(() => true);
      expect(journal.prepare(intent)).toMatchObject({ kind: "prepared" });
      expect(journal.beginDispatch(intent.invocationId, () => true)).toBe(true);
      if (acknowledged) journal.acknowledge(intent.invocationId, 201);
      const execute = vi.fn<JiraMutationExecution["execute"]>();
      const input: JiraMutationExecution = {
        journal,
        intent,
        beforeEffect: () => true,
        beforeMutation: () => true,
        recordFailure: vi.fn(),
        recordAttempt: vi.fn(),
        execute,
        httpPortFactory: () => {
          throw new Error("Replay reached provider transport");
        },
      };
      expect(await executeJournaledJiraMutation(input)).toMatchObject({
        data: { outcome: "pending", replayed: true },
      });
      expect(
        await executeJournaledJiraMutation({ ...input, reportUnsettledOutcome: true }),
      ).toMatchObject({
        data: { outcome, replayed: true },
      });
      expect(execute).not.toHaveBeenCalled();
      expect(journal.find(intent.invocationId)?.outcome).toBeNull();
    } finally {
      state.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("rolls back both dispatch and the transactional guard if its evidence write fails", () => {
  inState(({ db }) => {
    db.exec("CREATE TABLE fixture_approvals (id TEXT PRIMARY KEY NOT NULL) STRICT");
    const journal = createConnectorMutationStore(
      db,
      () => 1,
      vi.fn(),
      () => true,
      (_row, phase) => {
        if (phase === "dispatched") throw new Error("Synthetic evidence rejection");
      },
    );
    expect(journal.prepare(intent)).toMatchObject({ kind: "prepared" });
    expect(() =>
      journal.beginDispatch(intent.invocationId, () => {
        db.prepare("INSERT INTO fixture_approvals(id) VALUES (?)").run("approval");
        return true;
      }),
    ).toThrow(/journal could not be persisted/u);
    expect(journal.find(intent.invocationId)).toMatchObject({ phase: "prepared" });
    expect(db.prepare("SELECT id FROM fixture_approvals").all()).toEqual([]);
  });
});

it.each([
  [null, "ready", "info"],
  ["not-dispatched", "not-dispatched", "warn"],
  ["rejected", "refused", "warn"],
  ["succeeded", "ready", "info"],
  ["succeeded-unconfirmed", "failed", "error"],
  ["unknown", "failed", "error"],
] as const)("projects journal outcome %s to %s at %s", (outcome, lifecycle, level) => {
  inState((state) => {
    const journal = state.journal(() => true);
    const prepared = journal.prepare(intent);
    if (prepared.kind !== "prepared") throw new Error("Missing journal record");
    const write = vi.fn();
    journalEvidence({ write })({ ...prepared.record, outcome }, "settled");
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.lastCall?.[0] as unknown).toMatchObject({
      level,
      extra: { outcome: lifecycle, journalOutcome: outcome ?? "none" },
    });
  });
});
