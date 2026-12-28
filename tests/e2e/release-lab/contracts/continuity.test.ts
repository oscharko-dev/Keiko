import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createBufferedServerLogSink } from "../../../support/buffered-server-log.js";
import { formatActivityLogProofLine } from "../../../support/activity-log-proof.js";
import {
  createCodingSessionContinuity,
  type ContinuityIntent,
} from "../../../../packages/keiko-server/src/coding-runtime/codingSessionContinuity.js";
import { OPENCODE_PERSISTENCE_SCHEMAS } from "../../../../packages/keiko-server/src/coding-runtime/opencodePersistenceContract.js";
import { OPENCODE_PINNED_VERSION } from "../../../../packages/keiko-server/src/coding-runtime/opencodeRuntimeVersions.js";
import {
  retainSettledRun,
  runtimeDatabasePath,
  seedContinuation,
} from "../../../../packages/keiko-server/src/coding-runtime/opencodeSessionContinuation.js";
import { createRetainedSessionStore } from "../../../../packages/keiko-server/src/coding-runtime/opencodeSessionRetention.js";

const task = "task-lab-continuity";
const sessionId = "ses_lab_continuity";
const intents: readonly ContinuityIntent[] = [
  { kind: "resume", taskId: task },
  { kind: "fork", sourceTaskId: task, boundary: { kind: "end" } },
];

// Use the pinned runtime's persistence contract so an unusable session cannot pass the control.
function originalSession(root: string, directory: string): void {
  mkdirSync(join(root, "state"), { recursive: true });
  const db = new DatabaseSync(runtimeDatabasePath(root));
  try {
    const schema = OPENCODE_PERSISTENCE_SCHEMAS[OPENCODE_PINNED_VERSION];
    if (!schema) throw new Error("Missing runtime database contract");
    for (const [table, columns] of Object.entries(schema)) {
      const fields = columns.map((column) => `"${column}"`);
      if (table === "kv") fields.push('PRIMARY KEY ("key")');
      db.exec(`CREATE TABLE "${table}" (${fields.join(", ")})`);
    }
    db.prepare("INSERT INTO session_v2 (id, directory, version, doorbell) VALUES (?, ?, ?, 0)").run(
      sessionId,
      directory,
      OPENCODE_PINNED_VERSION,
    );
    db.prepare("INSERT INTO session_message (id, session_id, data) VALUES (?, ?, ?)").run(
      "msg_previous",
      sessionId,
      "original-message",
    );
  } finally {
    db.close();
  }
}

function exercise(root: string, intent: ContinuityIntent, freshReasoningHistory: boolean): void {
  const store = createRetainedSessionStore({ root: join(root, "retained") });
  const checkout = vi.spyOn(store, "checkout");
  const activityLog = createBufferedServerLogSink();
  const service = createCodingSessionContinuity({ store, taskOfRun: () => task });
  const context = {
    service,
    workspaceId: "workspace-lab",
    runtimeVersion: OPENCODE_PINNED_VERSION,
    maxInputTokens: 24_000,
    activityLog,
  };
  const original = {
    runId: "run-original",
    runRoot: join(root, "original"),
    workspaceRoot: root,
    sessionId,
  };
  originalSession(original.runRoot, root);
  retainSettledRun(context, original, "succeeded");
  expect(activityLog.events[0]?.extra).toMatchObject({ outcome: "retained", messageCount: 1 });
  const next = { runId: "run-next", runRoot: join(root, "next"), workspaceRoot: root };
  mkdirSync(join(next.runRoot, "state"), { recursive: true });
  service.declare(next.runId, intent);
  const result = seedContinuation({ ...context, freshReasoningHistory }, next);
  if (freshReasoningHistory) {
    expect(result).toBeUndefined();
    expect(checkout).not.toHaveBeenCalled();
    expect(activityLog.events.at(-1)?.extra).toMatchObject({
      action: intent.kind,
      outcome: "fresh",
      reason: "reasoning-history-unavailable",
    });
  } else {
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ intent, sessionId, messageCount: 1 });
  }
  const evidence = activityLog.events.map((event) => formatActivityLogProofLine(event)).join("\n");
  expect(evidence).not.toContain(task);
  expect(evidence).not.toContain("original-message");
  expect(existsSync(runtimeDatabasePath(next.runRoot))).toBe(!freshReasoningHistory);
}

function checkBothIntents(freshReasoningHistory: boolean): void {
  for (const intent of intents) {
    const root = mkdtempSync(join(tmpdir(), "keiko-lab-history-"));
    try {
      exercise(root, intent, freshReasoningHistory);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }
}

describe("retained native protocol state", () => {
  it("uses a retained session for ordinary resume and fork", () => {
    expect(() => {
      checkBothIntents(false);
    }).not.toThrow();
  });

  it("refuses even valid retained protocol state for a full-history provider", () => {
    expect(() => {
      checkBothIntents(true);
    }).not.toThrow();
  });
});
