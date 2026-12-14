import { describe, expect, it } from "vitest";
import {
  type CodingSafeActivityContent,
  type CodingSafeActivityProjection,
  type CodingSafeActivitySignal,
} from "./codingSafeActivityProjection.js";
import { createCodingSafeActivityRunDirectory } from "./codingSafeActivityRunDirectory.js";

const NOW = "2026-07-18T17:00:00.000Z";
const ANSWER_ID = "msg_shared_answer";
const CALL_ID = "call_shared";

function directory(): ReturnType<typeof createCodingSafeActivityRunDirectory> {
  return createCodingSafeActivityRunDirectory({ now: () => Date.parse(NOW) });
}

function open(projection: CodingSafeActivityProjection, runId: string): void {
  projection.open({
    runId,
    workspaceId: `workspace-${runId}`,
    authorityExpiresAt: "2026-07-18T18:00:00.000Z",
    workspaceIsCurrent: () => true,
  });
}

function modelSignals(answer: string, command: string): readonly CodingSafeActivitySignal[] {
  return [
    { kind: "message", messageId: "msg_shared_prompt", role: "user", occurredAt: NOW },
    {
      kind: "message",
      messageId: ANSWER_ID,
      role: "assistant",
      parentMessageId: "msg_shared_prompt",
      occurredAt: NOW,
    },
    { kind: "text", messageId: ANSWER_ID, text: answer, occurredAt: NOW },
    {
      kind: "tool",
      messageId: ANSWER_ID,
      callId: CALL_ID,
      tool: "shell",
      state: "running",
      occurredAt: NOW,
      presentation: { command: { text: command, truncated: false } },
    },
  ];
}

describe("Coding safe-activity run directory", () => {
  it("isolates five runs' stream, answer pages and tool details even when native IDs overlap", () => {
    const host = directory();
    const feeds = ["one", "two", "three", "four", "five"].map((name) => {
      const runId = `coding-run-${name}`;
      const scope = host.forWorkbench();
      const updates: CodingSafeActivityContent[] = [];
      const subscription = scope.projection.subscribeContent((value) => {
        if (value !== null) updates.push(value);
      });
      expect(subscription.admitted).toBe(true);
      scope.bind(runId);
      open(host.projection, runId);
      return { runId, scope, updates, answer: `Answer for ${name}.`, command: `npm run ${name}` };
    });
    try {
      for (let index = 0; index < 4; index += 1) {
        for (const feed of feeds) {
          const signal = modelSignals(feed.answer, feed.command)[index];
          if (signal === undefined) throw new Error("Missing test signal.");
          expect(host.projection.ingest(feed.runId, signal)).toBe(true);
        }
      }
      for (const feed of feeds) {
        expect(feed.updates.map((update) => update.feed.runId)).toEqual(
          feed.updates.map(() => feed.runId),
        );
        expect(feed.updates.length).toBeGreaterThan(0);
        expect(
          host.projection.answerPage(feed.runId, {
            messageId: ANSWER_ID,
            part: "answer",
            offset: 0,
          })?.text,
        ).toBe(feed.answer);
        expect(host.projection.toolDetail(feed.runId, CALL_ID)?.command?.text).toBe(feed.command);
        const other = feeds.find(({ runId }) => runId !== feed.runId);
        if (other === undefined) throw new Error("Missing another feed.");
        expect(feed.scope.projection.answerText(other.runId, ANSWER_ID)).toBeUndefined();
        expect(feed.scope.projection.toolDetail(other.runId, CALL_ID)).toBeNull();
      }
    } finally {
      host.projection.purgeAll("shutdown");
    }
    expect(feeds.map(({ scope }) => scope.projection.currentContent())).toEqual(
      feeds.map(() => null),
    );
  });

  it("drops notifications addressed to a run with no Workbench binding", () => {
    const host = directory();
    const scope = host.forWorkbench();
    const live = "coding-run-owned";
    const absent = "coding-run-absent";
    scope.bind(live);
    open(host.projection, live);
    try {
      const before = scope.projection.currentContent();
      expect(before?.feed.runId).toBe(live);
      open(host.projection, absent);
      host.projection.markUnavailable(absent);
      host.projection.recordDrops(absent, "validation-rejected", 2);
      for (const signal of modelSignals("Foreign answer.", "npm run foreign")) {
        expect(host.projection.ingest(absent, signal)).toBe(false);
      }
      host.projection.interrupt(absent, "stop");
      host.projection.purge(absent, "stop");
      expect(host.projection.currentContent(absent)).toBeNull();
      expect(host.projection.toolDetail(absent, CALL_ID)).toBeNull();
      expect(scope.projection.currentContent()).toEqual(before);
    } finally {
      host.projection.purgeAll("shutdown");
    }
  });

  it("keeps an existing feed when another Workbench tries to claim or unbind it", () => {
    const host = directory();
    const owner = host.forWorkbench();
    const other = host.forWorkbench();
    const runId = "coding-run-owned";
    owner.bind(runId);
    open(host.projection, runId);
    try {
      expect(() => {
        other.bind(runId);
      }).toThrow("safe-activity-run-already-bound");
      other.unbind(runId);
      expect(host.projection.currentContent(runId)?.feed.runId).toBe(runId);
      expect(owner.projection.currentContent()?.feed.runId).toBe(runId);
      expect(other.projection.currentContent()).toBeNull();
    } finally {
      host.projection.purgeAll("shutdown");
    }
  });

  it("clips a run's retained answer at its memory bound while another can still retain its own", () => {
    const host = createCodingSafeActivityRunDirectory({
      now: () => Date.parse(NOW),
      limits: { maxRetainedAnswerChars: 32 },
    });
    const first = "coding-run-long";
    const second = "coding-run-short";
    for (const runId of [first, second]) {
      host.forWorkbench().bind(runId);
      open(host.projection, runId);
    }
    try {
      for (const signal of modelSignals("a".repeat(96), "npm run first")) {
        expect(host.projection.ingest(first, signal)).toBe(true);
      }
      const request = { messageId: ANSWER_ID, part: "answer", offset: 0 } as const;
      expect(host.projection.answerPage(first, request)).toMatchObject({
        text: "a".repeat(32),
        truncated: true,
      });
      for (const signal of modelSignals("Still independently retained.", "npm run second")) {
        expect(host.projection.ingest(second, signal)).toBe(true);
      }
      expect(host.projection.answerPage(second, request)).toMatchObject({
        text: "Still independently retained.",
        truncated: false,
      });
    } finally {
      host.projection.purgeAll("shutdown");
    }
  });

  it("stops serving retained answer text through a Workbench after that run is unbound", () => {
    const host = directory();
    const scope = host.forWorkbench();
    const runId = "coding-run-released";
    scope.bind(runId);
    open(host.projection, runId);
    try {
      for (const signal of modelSignals("Retained answer.", "npm run retained")) {
        expect(host.projection.ingest(runId, signal)).toBe(true);
      }
      expect(scope.projection.answerText(runId, ANSWER_ID)).toBe("Retained answer.");
      scope.unbind(runId);
      expect(host.projection.currentContent(runId)).toBeNull();
      expect(scope.projection.currentContent()).toBeNull();
      expect(scope.projection.answerText(runId, ANSWER_ID)).toBeUndefined();
    } finally {
      scope.projection.purgeAll("shutdown");
    }
  });
});
