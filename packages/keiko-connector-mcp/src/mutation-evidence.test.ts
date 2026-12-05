import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createConnectorMutationStore,
  type JiraChatToolMutationIntent,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import { openConnectorState } from "./state.js";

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

function inState(test: (state: ReturnType<typeof openConnectorState>) => void): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-mutation-evidence-"));
  const state = openConnectorState(join(root, "state"));
  try {
    test(state);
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
