import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";

import { createOpenCodeV2HistoryProjection } from "./opencodeV2History.js";
import type { ActiveWorkspaceView } from "../task-workspace/types.js";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildUiStoreOverDatabase,
  createInMemoryUiStore,
  openNodeUiDatabase,
  type UiStore,
} from "../store/index.js";
import { CODING_HISTORY_MESSAGE_MAX_CHARS } from "../store/codingHistory.js";
import { CodingRuntimeHistory } from "./codingRuntimeHistory.js";
import { OPENCODE_RUNTIME_READINESS_PROMPT } from "./opencodeLaunchProfile.js";
import {
  codingSafeActivityTtlMs,
  createCodingSafeActivityProjection,
} from "./codingSafeActivityProjection.js";
import {
  DEFAULT_RUNTIME_MAX_DURATION_MINUTES,
  runtimeMaxDurationMs,
} from "./productionRuntimeWorkspaceAuthority.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

let store: UiStore;
let root: string;
const operator = "local-operator";
const operatorDigest = createHash("sha256").update(operator).digest("hex");
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-history-runtime-"));
  store = createInMemoryUiStore();
  store.createProject(root);
});
afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function activeWorkspace(): ActiveWorkspaceView {
  const at = "2026-09-20T00:00:00.000Z";
  return {
    instance: {
      schemaVersion: "1",
      workspaceId: "ws-1",
      taskId: "task-1",
      repositoryId: "repo-1",
      repositoryRoot: root,
      baseBranch: "dev",
      taskBranch: "keiko/task/one",
      managedWorktreePath: root,
      gitdirIdentity: "gitdir-1",
      lifecycleState: "active",
      health: "healthy",
      lock: null,
      createdAt: at,
      updatedAt: at,
      driftMarkers: [],
      recoveryHints: [],
      auditCorrelationId: "history-create-one",
    },
    binding: {
      schemaVersion: "1",
      workspaceId: "ws-1",
      taskId: "task-1",
      activeRoot: root,
      boundSurfaces: [],
      gitDeliveryRoot: root,
      editorProjectRoot: root,
    },
    pointer: { workspaceId: "ws-1", setBy: "operator", setAt: at, updatedAt: at },
  };
}

function fixture(): {
  readonly history: CodingRuntimeHistory;
  readonly id: string;
  readonly sink: ReturnType<typeof createBufferedServerLogSink>;
} {
  const sink = createBufferedServerLogSink();
  const history = new CodingRuntimeHistory(store, () => operator, sink);
  const task = store.codingHistory?.create({
    projectPath: root,
    title: "Task",
    modelId: "coding",
    workspaceId: "ws-1",
    taskId: "task-1",
    branch: "keiko/task/one",
    operatorDigest,
  });
  if (task === undefined) throw new Error("History unavailable");
  store.codingHistory?.bindRun(task.id, "b98ffdea-fc67-4e81-b1da-c5a987198123");
  store.codingHistory?.append(
    task.id,
    "b98ffdea-fc67-4e81-b1da-c5a987198123",
    "intent",
    "user",
    "Inspect a private source file",
  );
  return { history, id: task.id, sink };
}

describe("long Coding History tasks", () => {
  it("exports older messages when the complete task fits in the file budget", () => {
    const { history, id, sink } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    for (let index = 0; index < 205; index += 1) {
      store.codingHistory?.append(
        id,
        runId,
        `answer-${String(index)}`,
        "assistant",
        "Check complete.",
      );
    }

    const result = history.exportTask(
      { taskId: id, correlationId: "export-long", authenticated: true, requestedFormat: "json" },
      {
        keikoVersion: "1.6.0",
        opencodeRuntimePinnedVersion: "1.1.11",
        redactText: (text) => text,
        now: () => 0,
      },
    );
    if (result.kind !== "exported") throw new Error("Export failed.");
    expect(result.response).toMatchObject({ messageCount: 206, truncated: false });
    const document = JSON.parse(result.response.content) as {
      readonly omittedMessageCount: number;
      readonly messages: readonly { readonly text: string }[];
    };
    expect(document.omittedMessageCount).toBe(0);
    expect(document.messages.map(({ text }) => text)).toContain("Inspect a private source file");
    const line = sink.events
      .filter(
        ({ op, correlationId }) =>
          op === "coding-runtime.history.export" && correlationId === "export-long",
      )
      .at(-1);
    if (line === undefined) throw new Error("Missing export receipt.");
    expect(formatActivityLogProofLine(line)).not.toContain("Inspect a private source file");
  });

  it("counts every message of the task when the file budget cuts the export", () => {
    const { history, id } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    for (let index = 0; index < 205; index += 1) {
      store.codingHistory?.append(id, runId, `answer-${String(index)}`, "assistant", "Checked.");
    }
    const result = history.exportTask(
      { taskId: id, correlationId: "export-cut", authenticated: true, requestedFormat: "json" },
      {
        keikoVersion: "1.6.0",
        opencodeRuntimePinnedVersion: "1.1.11",
        redactText: (text) => text,
        now: () => 0,
        maxBytes: 5_000,
      },
    );
    if (result.kind !== "exported") throw new Error("Export failed.");
    const document = JSON.parse(result.response.content) as {
      readonly omittedMessageCount: number;
      readonly messageCount: number;
      readonly messages: readonly { readonly index: number }[];
    };
    expect(document.messageCount).toBeGreaterThan(0);
    expect(document.omittedMessageCount + document.messageCount).toBe(206);
    expect(document.messages.at(-1)?.index).toBe(206);
  });

  it("names no source count when the context stops before the earliest page", () => {
    const { history, id, sink } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    for (let index = 0; index < 205; index += 1) {
      store.codingHistory?.append(
        id,
        runId,
        `answer-${String(index)}`,
        "assistant",
        "x".repeat(1_000),
      );
    }
    store.codingHistory?.bindRun(id, "context-cut");

    expect(history.initialContext("context-cut")).toContain("Earlier context was truncated");
    const extra = sink.events.at(-1)?.extra;
    expect(extra).toMatchObject({ event: "context-restored", truncated: true });
    expect(extra).not.toHaveProperty("sourceMessageCount");
  });
});

function completedFeed(): ReturnType<
  ReturnType<typeof createCodingSafeActivityProjection>["currentContent"]
> {
  const projection = createCodingSafeActivityProjection({ now: () => 1_721_323_200_000 });
  projection.open({
    runId: "b98ffdea-fc67-4e81-b1da-c5a987198123",
    workspaceId: "ws-1",
    authorityExpiresAt: "2026-07-18T18:00:00.000Z",
    workspaceIsCurrent: () => true,
  });
  const occurredAt = "2026-07-18T17:00:00.000Z";
  projection.ingest("b98ffdea-fc67-4e81-b1da-c5a987198123", {
    kind: "message",
    messageId: "user-one",
    role: "user",
    occurredAt,
  });
  projection.ingest("b98ffdea-fc67-4e81-b1da-c5a987198123", {
    kind: "text",
    messageId: "user-one",
    text: "Inspect a private source file",
    occurredAt,
  });
  projection.ingest("b98ffdea-fc67-4e81-b1da-c5a987198123", {
    kind: "message",
    messageId: "assistant-one",
    parentMessageId: "user-one",
    role: "assistant",
    occurredAt,
  });
  projection.ingest("b98ffdea-fc67-4e81-b1da-c5a987198123", {
    kind: "text",
    messageId: "assistant-one",
    text: "The private answer is retained locally.",
    occurredAt,
  });
  return projection.currentContent();
}

describe("paired coding conversation history", () => {
  it.each(["native", "display"])(
    "keeps the first human follow-up after a wake in %s history",
    (source) => {
      const { history, id } = fixture();
      const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
      const display = createCodingSafeActivityProjection({ now: () => 1_721_323_200_000 });
      display.open({
        runId,
        workspaceId: "ws-1",
        authorityExpiresAt: "2030-01-01T00:00:00.000Z",
        workspaceIsCurrent: () => true,
      });
      const native = createOpenCodeV2HistoryProjection({
        runId,
        activityLog: undefined,
        captureMessages:
          source === "native"
            ? (messages): boolean => history.captureNative(runId, messages)
            : undefined,
      });
      const messages = [
        {
          id: "msg_wake",
          type: "synthetic",
          time: { created: 1 },
          text: "PRIVATE_WAKE",
          metadata: { source: "automation", automation: { id: "aut_1" } },
        },
        {
          id: "msg_reply",
          type: "assistant",
          time: { created: 2 },
          content: [{ type: "text", text: "Done." }],
        },
        { id: "msg_next", type: "user", time: { created: 3 }, text: "Now add tests." },
      ];
      for (const event of native.project("ses_wake", messages, undefined)) {
        const signal = native.takeSignal(event);
        if (signal !== undefined) display.ingest(runId, signal);
      }
      if (source === "display") history.capture(runId, display.currentContent());
      expect(history.detail(id, "after-wake")?.messages.map((message) => message.content)).toEqual([
        "Inspect a private source file",
        "Done.",
        "Now add tests.",
      ]);
    },
  );

  it("persists the canonical native history beyond display turn/byte limits and expiry", () => {
    const { history, id, sink } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    let now = 1_000;
    const display = createCodingSafeActivityProjection({ now: () => now });
    display.open({
      runId,
      workspaceId: "ws-1",
      authorityExpiresAt: "2030-01-01T00:00:00.000Z",
      workspaceIsCurrent: () => true,
    });
    const native = createOpenCodeV2HistoryProjection({
      runId,
      activityLog: sink,
      captureMessages: (messages) => history.captureNative(runId, messages),
    });
    const messages = Array.from({ length: 40 }, (_, index) => [
      {
        id: `msg_user_${String(index)}`,
        type: "user",
        time: { created: now },
        text: `Turn ${String(index)}`,
      },
      {
        id: `msg_assistant_${String(index)}`,
        type: "assistant",
        time: { created: now },
        content: [{ type: "text", text: `${String(index)}:${"z".repeat(2_000)}` }],
      },
    ]).flat();
    const events = native.project("ses_durable", messages, undefined);
    for (const event of events) {
      const signal = native.takeSignal(event);
      if (signal !== undefined) display.ingest(runId, signal);
    }
    // The display's default retention follows the default Authority Envelope duration plus its
    // margin (#3873); derived from the producers rather than restated, so the pin keeps proving
    // that display expiry never erases the native history whatever the default becomes.
    now += codingSafeActivityTtlMs(runtimeMaxDurationMs(DEFAULT_RUNTIME_MAX_DURATION_MINUTES));
    expect(display.currentContent()?.feed.availability).not.toBe("available");
    const retained = history.detail(id, "read-native-history");
    expect(retained?.messages).toHaveLength(80);
    expect(
      retained?.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.content),
    ).toEqual(
      messages
        .filter((message) => message.type === "assistant")
        .map((message) => message.content?.[0]?.text),
    );
    const event = sink.events.find((item) => item.extra?.captureSource === "native-history");
    const line = formatActivityLogProofLine(event ?? {});
    expect(expectActivityLogProof("coding-runtime.history.emitted-line", line)).toMatchObject({
      correlationId: runId,
      event: "captured",
      captureSource: "native-history",
      sourceMessageCount: 80,
      messageCount: 79,
      truncated: false,
    });
    // "z" is no hexadecimal digit, so no digest or id on the line can contain the marker by chance.
    expect(line).not.toContain("zzzzz");
  });

  it("updates streamed native text idempotently, chunks long responses and rejects rewritten prefixes", () => {
    const { history, id, sink } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    const message = { messageId: "msg_stream", role: "assistant" as const, content: "Hello" };
    expect(history.captureNative(runId, [message])).toBe(true);
    expect(history.captureNative(runId, [{ ...message, content: "Hello world" }])).toBe(true);
    expect(history.captureNative(runId, [{ ...message, content: "Hello world" }])).toBe(true);
    const captures = sink.events
      .filter((item) => item.extra?.event === "captured")
      .map((item) =>
        expectActivityLogProof(
          "coding-runtime.history.emitted-line",
          formatActivityLogProofLine(item),
        ),
      );
    expect(captures).toHaveLength(2);
    expect(captures[0]?.contextDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(captures[1]?.contextDigest).not.toBe(captures[0]?.contextDigest);
    const long = { ...message, messageId: `msg_${"a".repeat(251)}`, content: "x".repeat(90_000) };
    expect(history.captureNative(runId, [long])).toBe(true);
    // Stored as two chunks, read back as the one answer the model wrote.
    expect(history.detail(id, "read-stream")?.messages.map((item) => item.content)).toEqual([
      "Inspect a private source file",
      "Hello world",
      "x".repeat(90_000),
    ]);
    expect(history.captureNative(runId, [{ ...message, content: "Different" }])).toBe(false);
    const line = formatActivityLogProofLine(sink.events.at(-1) ?? {});
    expect(expectActivityLogProof("coding-runtime.history.emitted-line", line)).toMatchObject({
      correlationId: runId,
      captureSource: "native-history",
      event: "failed",
      errorKind: "internal",
      loss: "event-dropped",
    });
    expect(history.captureNative("unknown-native-run", [message])).toBe(false);
    expect(
      expectActivityLogProof(
        "coding-runtime.history.emitted-line",
        formatActivityLogProofLine(sink.events.at(-1) ?? {}),
      ),
    ).toMatchObject({
      correlationId: "unknown-native-run",
      runId: "unknown-native-run",
      event: "unavailable",
      errorKind: "unavailable",
      captureSource: "native-history",
      completeness: "partial",
      loss: "event-dropped",
    });
  });

  // #3610: every OpenCode session starts with the runtime readiness handshake — a user message with
  // the fixed handshake prompt and an empty assistant answer — before the operator's task prompt.
  // Skipping "the first user message" skipped the handshake and stored the task prompt a second
  // time next to the run's intent, so the transcript showed every question twice.
  it("never stores the readiness handshake and stores the task prompt only once, as the intent", () => {
    const { history, id } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    const session = [
      {
        messageId: "msg_handshake",
        role: "user" as const,
        content: OPENCODE_RUNTIME_READINESS_PROMPT,
      },
      { messageId: "msg_handshake_answer", role: "assistant" as const, content: "" },
      { messageId: "msg_task", role: "user" as const, content: "Inspect a private source file" },
      { messageId: "msg_answer", role: "assistant" as const, content: "The file is fine." },
      { messageId: "msg_follow_up", role: "user" as const, content: "And the tests?" },
      { messageId: "msg_follow_up_answer", role: "assistant" as const, content: "They pass." },
    ];
    expect(history.captureNative(runId, session)).toBe(true);
    expect(
      history.detail(id, "read-handshake")?.messages.map(({ role, content }) => [role, content]),
    ).toEqual([
      ["user", "Inspect a private source file"],
      ["assistant", "The file is fine."],
      ["user", "And the tests?"],
      ["assistant", "They pass."],
    ]);
  });

  it("skips the handshake turn and the intent echo on the display projection as well", () => {
    const { history, id } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    const projection = createCodingSafeActivityProjection({ now: () => 1_721_323_200_000 });
    projection.open({
      runId,
      workspaceId: "ws-1",
      authorityExpiresAt: "2026-07-18T18:00:00.000Z",
      workspaceIsCurrent: () => true,
    });
    const occurredAt = "2026-07-18T17:00:00.000Z";
    const say = (
      messageId: string,
      role: "user" | "assistant",
      text: string,
      parent?: string,
    ): void => {
      projection.ingest(runId, {
        kind: "message",
        messageId,
        role,
        occurredAt,
        ...(parent === undefined ? {} : { parentMessageId: parent }),
      });
      if (text.length > 0) projection.ingest(runId, { kind: "text", messageId, text, occurredAt });
    };
    say("handshake", "user", OPENCODE_RUNTIME_READINESS_PROMPT);
    say("handshake-answer", "assistant", "", "handshake");
    say("task", "user", "Inspect a private source file");
    say("answer", "assistant", "The file is fine.", "task");
    history.capture(runId, projection.currentContent());
    expect(
      history.detail(id, "read-display")?.messages.map(({ role, content }) => [role, content]),
    ).toEqual([
      ["user", "Inspect a private source file"],
      ["assistant", "The file is fine."],
    ]);
  });

  // A long answer outgrows the bounded display feed; Coding History still stores it whole, in the
  // same chunks the native capture writes, and reads it back as the one answer the model wrote.
  it("stores a display-feed answer beyond the feed's budget whole, never the feed's part", () => {
    const { history, id } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    const projection = createCodingSafeActivityProjection({ now: () => 1_721_323_200_000 });
    projection.open({
      runId,
      workspaceId: "ws-1",
      authorityExpiresAt: "2026-07-18T18:00:00.000Z",
      workspaceIsCurrent: () => true,
    });
    const occurredAt = "2026-07-18T17:00:00.000Z";
    const answer = "## Finding\n\nDetails ".repeat(7_000);
    projection.ingest(runId, { kind: "message", messageId: "task", role: "user", occurredAt });
    projection.ingest(runId, { kind: "text", messageId: "task", text: "Review it", occurredAt });
    projection.ingest(runId, {
      kind: "message",
      messageId: "answer",
      role: "assistant",
      parentMessageId: "task",
      occurredAt,
    });
    const capture = (): void => {
      history.capture(runId, projection.currentContent(), (messageId) =>
        projection.answerText(runId, messageId),
      );
    };
    for (let offset = 0; offset < answer.length; offset += 4_000) {
      projection.ingest(runId, {
        kind: "text",
        messageId: "answer",
        text: answer.slice(offset, offset + 4_000),
        occurredAt,
      });
      // A capture mid-stream stores a short last chunk; the next capture must extend it, never
      // leave it behind beside the grown one.
      if (offset === 68_000) capture();
    }
    expect(answer.length).toBeGreaterThan(100 * 1_024);
    history.capture(runId, projection.currentContent(), (messageId) =>
      projection.answerText(runId, messageId),
    );
    expect(
      history.detail(id, "read-long-display")?.messages.map(({ role, content }) => [role, content]),
    ).toEqual([
      ["user", "Inspect a private source file"],
      ["assistant", answer],
    ]);
  });

  // #3611 review: the display feed drops its oldest turns when it outgrows its bounds. The task
  // prompt's turn goes first, so a truncated feed no longer holds the intent echo, and its first
  // remaining operator message is a follow-up that must be stored, not skipped as the echo.
  it("keeps the first remaining follow-up of a truncated display feed", () => {
    const { history, id } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    const projection = createCodingSafeActivityProjection({
      now: () => 1_721_323_200_000,
      limits: { maxTurns: 2 },
    });
    projection.open({
      runId,
      workspaceId: "ws-1",
      authorityExpiresAt: "2026-07-18T18:00:00.000Z",
      workspaceIsCurrent: () => true,
    });
    const occurredAt = "2026-07-18T17:00:00.000Z";
    const say = (
      messageId: string,
      role: "user" | "assistant",
      text: string,
      parent?: string,
    ): void => {
      projection.ingest(runId, {
        kind: "message",
        messageId,
        role,
        occurredAt,
        ...(parent === undefined ? {} : { parentMessageId: parent }),
      });
      projection.ingest(runId, { kind: "text", messageId, text, occurredAt });
    };
    say("task", "user", "Inspect a private source file");
    say("answer", "assistant", "The file is fine.", "task");
    say("follow-up", "user", "Now add a test");
    say("follow-up-answer", "assistant", "Added.", "follow-up");
    say("second", "user", "And document it");
    say("second-answer", "assistant", "Documented.", "second");
    const content = projection.currentContent();
    const feed = content?.feed;
    if (feed?.availability !== "available") throw new Error("expected an available feed");
    expect(feed.truncated).toBe(true);

    history.capture(runId, content);

    expect(
      history.detail(id, "read-display")?.messages.map(({ role, content: text }) => [role, text]),
    ).toContainEqual(["user", "Now add a test"]);
  });

  it("preserves astral text across chunk boundaries through SQLite and replay", () => {
    const { history, id } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    const content = "a".repeat(65_535) + "😀z";
    const message = { messageId: "msg_astral", role: "assistant" as const, content };
    expect(history.captureNative(runId, [message])).toBe(true);
    expect(history.captureNative(runId, [message])).toBe(true);
    const messages = history.detail(id, "read-unicode")?.messages.slice(1);
    expect(messages?.map((item) => item.content)).toEqual([content]);
    expect(history.captureNative(runId, [{ ...message, content: content + " next" }])).toBe(true);
    expect(
      history
        .detail(id, "read-unicode-update")
        ?.messages.slice(1)
        .map((item) => item.content)
        .join(""),
    ).toBe(content + " next");
  });

  it.each(["coding_history_runs", "coding_history_message_bindings"])(
    "rolls back the complete history initialization when SQLite rejects %s",
    (table) => {
      store.close();
      const db = openNodeUiDatabase(join(root, "history.sqlite"));
      store = buildUiStoreOverDatabase(db);
      const history = new CodingRuntimeHistory(store, () => operator, undefined);
      db.exec(
        `CREATE TEMP TRIGGER reject_history_write BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected history write failure'); END`,
      );
      const request = {
        requestId: "atomic-history-start",
        taskIntent: "Keep this intent",
        requestedMode: "governed-assist" as const,
        expectedWorkspace: { root: "/workspace" },
      };
      expect(() => {
        history.begin(request, activeWorkspace(), "atomic-history-run");
      }).toThrow("injected history write failure");
      expect(store.listProjects()).toEqual([]);
      expect(store.listWorkspaceManifestRecords()).toEqual([]);
      expect(history.list("atomic-read")).toEqual([]);
      expect(history.forRun("atomic-history-run")).toBeUndefined();
      expect(db.prepare("SELECT COUNT(*) AS count FROM chats").get()?.count).toBe(0);
      expect(db.prepare("SELECT COUNT(*) AS count FROM chat_messages").get()?.count).toBe(0);
      db.exec("DROP TRIGGER reject_history_write");
      history.begin(request, activeWorkspace(), "atomic-history-run");
      const task = history.forRun("atomic-history-run");
      expect(task).toBeDefined();
      expect(
        history
          .detail(task?.id ?? "missing", "atomic-read")
          ?.messages.map((message) => message.content),
      ).toEqual(["Keep this intent"]);
    },
  );

  it("titles a task with one clean line cut at 100 code points, never inside a surrogate pair", () => {
    const history = new CodingRuntimeHistory(store, () => operator, undefined);
    const intent = `Fix\n\n  the\tbug \u202Eevil ${"a".repeat(80)}${"\u{1F600}".repeat(20)}`;
    history.begin(
      {
        requestId: "title-request",
        taskIntent: intent,
        requestedMode: "governed-assist" as const,
        expectedWorkspace: { root: "/workspace" },
      },
      activeWorkspace(),
      "title-run",
    );
    const title = history.forRun("title-run")?.title ?? "";
    expect(title).not.toMatch(/[\n\r\t\u202E]/u);
    expect(title.startsWith("Fix the bug evil a")).toBe(true);
    expect(Array.from(title)).toHaveLength(100);
    // No word ends in the second half, so the cut falls inside the emoji run, on a whole one.
    expect(title.endsWith("\u{1F600}…")).toBe(true);
    expect(title).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  // 2026-11-29 matrix walk: a task started by a bare `/review` carries no text after the command
  // (ADR-0137 D10); the history refused its empty first message and the run failed before any turn.
  it.each([
    ["", "/review"],
    ["  main  ", "/review main"],
  ])("begins a task started by a command with text %j as its command line", (taskIntent, line) => {
    const history = new CodingRuntimeHistory(store, () => operator, undefined);
    const runId = `command-run-${String(line.length)}`;
    history.begin(
      {
        requestId: `${runId}-request`,
        taskIntent,
        command: { name: "review" },
        requestedMode: "governed-assist" as const,
        expectedWorkspace: { root: "/workspace" },
      },
      activeWorkspace(),
      runId,
    );
    const task = history.forRun(runId);
    expect(task?.title).toBe(line);
    expect(
      history.detail(task?.id ?? "", "read-command")?.messages.map(({ content }) => content),
    ).toEqual([line]);
  });

  it("keeps a command start's text at the message bound in its own form", () => {
    const history = new CodingRuntimeHistory(store, () => operator, undefined);
    const taskIntent = "x".repeat(CODING_HISTORY_MESSAGE_MAX_CHARS);
    history.begin(
      {
        requestId: "bound-command-request",
        taskIntent,
        command: { name: "review" },
        requestedMode: "governed-assist" as const,
        expectedWorkspace: { root: "/workspace" },
      },
      activeWorkspace(),
      "bound-command-run",
    );
    const task = history.forRun("bound-command-run");
    expect(
      history.detail(task?.id ?? "", "read-bound")?.messages.map(({ content }) => content),
    ).toEqual([taskIntent]);
  });

  // #4491 lab: a title cut at the limit read as a sentence that simply stopped in Coding History.
  it("cuts a long title on its last word and marks the cut", () => {
    const history = new CodingRuntimeHistory(store, () => operator, undefined);
    const begin = (runId: string, taskIntent: string): string => {
      history.begin(
        {
          requestId: `${runId}-request`,
          taskIntent,
          requestedMode: "governed-assist" as const,
          expectedWorkspace: { root: "/workspace" },
        },
        activeWorkspace(),
        runId,
      );
      return history.forRun(runId)?.title ?? "";
    };
    const long =
      "Die Funktion sum in src/sum.js liefert falsche Ergebnisse. Bitte korrigiere sie und prüfe es mit den Tests.";
    expect(begin("word-cut-run", long)).toBe(
      "Die Funktion sum in src/sum.js liefert falsche Ergebnisse. Bitte korrigiere sie und prüfe es mit…",
    );
    const exact = "x".repeat(100);
    expect(begin("exact-run", exact)).toBe(exact);
  });

  it("preserves a completed conversation when a continuation's intent cannot be written", () => {
    store.close();
    const db = openNodeUiDatabase(join(root, "history.sqlite"));
    store = buildUiStoreOverDatabase(db);
    const history = new CodingRuntimeHistory(store, () => operator, undefined);
    const request = {
      requestId: "atomic-history-start",
      taskIntent: "Original intent",
      requestedMode: "governed-assist" as const,
      expectedWorkspace: { root: "/workspace" },
    };
    history.begin(request, activeWorkspace(), "atomic-first-run");
    const task = history.forRun("atomic-first-run");
    if (task === undefined) throw new Error("Missing task");
    history.update(task.id, { status: "completed" }, "complete-first");
    const before = history.detail(task.id, "before-continuation");
    db.exec(
      "CREATE TEMP TRIGGER reject_history_write BEFORE INSERT ON coding_history_message_bindings BEGIN SELECT RAISE(ABORT, 'injected history write failure'); END",
    );
    expect(() => {
      history.begin(
        { ...request, conversationId: task.id, taskIntent: "Continue" },
        activeWorkspace(),
        "atomic-second-run",
      );
    }).toThrow("injected history write failure");
    expect(history.detail(task.id, "after-continuation")).toEqual(before);
    expect(history.forRun("atomic-second-run")).toBeUndefined();
  });

  it.each([false, true])("records automatic repository registration: existing=%s", (existing) => {
    if (!existing) store.deleteProject(root);
    const sink = createBufferedServerLogSink();
    const history = new CodingRuntimeHistory(store, () => operator, sink);
    history.begin(
      {
        requestId: "history-start-one",
        taskIntent: "PRIVATE_TASK",
        requestedMode: "governed-assist",
        expectedWorkspace: { root: "/workspace" },
      },
      activeWorkspace(),
      "history-run-one",
    );
    const event = sink.events.at(-1);
    if (event === undefined) throw new Error("Missing event");
    const line = formatActivityLogProofLine(event);
    expect(JSON.parse(line)).toMatchObject({
      op: "coding-runtime.history",
      correlationId: "history-run-one",
      event: "created",
      projectRegistered: !existing,
      projectDigest: createHash("sha256").update(root).digest("hex"),
    });
    expect(line).not.toContain(root);
    expect(line).not.toContain("PRIVATE_TASK");
  });

  it("captures the production safe projection once, isolates ordinary chats and scopes the local operator", () => {
    const { history, id } = fixture();
    history.capture("b98ffdea-fc67-4e81-b1da-c5a987198123", completedFeed());
    history.capture("b98ffdea-fc67-4e81-b1da-c5a987198123", completedFeed());
    expect(history.detail(id, "read-one")?.messages.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
    ]);
    expect(store.listChats(root)).toEqual([]);
    const other = new CodingRuntimeHistory(store, () => "another-operator", undefined);
    expect(other.detail(id, "read-other")).toBeUndefined();
    expect(other.list("list-other")).toEqual([]);
    store.codingHistory?.bindRun(id, "history-run-two");
    store.codingHistory?.append(id, "history-run-two", "intent", "user", "Continue now");
    expect(history.initialContext("history-run-two")).toContain("The private answer");
    expect(history.initialContext("history-run-two")).not.toContain("Continue now");
  });

  it("persists body-free loss evidence when the projection is unavailable", () => {
    const { history, sink } = fixture();
    history.capture("b98ffdea-fc67-4e81-b1da-c5a987198123", null);
    const record = sink.events.find((entry) => entry.op === "coding-runtime.history");
    if (record === undefined) throw new Error("Missing history activity");
    const line = formatActivityLogProofLine(record);
    expectActivityLogProof("coding-runtime.history.emitted-line", line);
    expect(JSON.parse(line)).toMatchObject({
      op: "coding-runtime.history",
      correlationId: "b98ffdea-fc67-4e81-b1da-c5a987198123",
      errorKind: "unavailable",
      event: "unavailable",
      completeness: "partial",
      loss: "event-dropped",
    });
    expect(line).not.toContain("private");
    expect(line).not.toContain(root);
  });

  it("records capture errors with their class, safe frames and cause", () => {
    const { history, sink } = fixture();
    const error = new TypeError("PRIVATE_FAILURE", { cause: new RangeError("PRIVATE_CAUSE") });
    error.stack =
      "TypeError: PRIVATE_FAILURE\n    at capture (/app/packages/keiko-server/dist/store/codingHistory.js:25:3)";
    if (store.codingHistory === undefined) throw new Error("Missing store");
    vi.spyOn(store.codingHistory, "forRun").mockImplementationOnce(() => {
      throw error;
    });
    history.capture("b98ffdea-fc67-4e81-b1da-c5a987198123", completedFeed());
    const event = sink.events.at(-1);
    if (event === undefined) throw new Error("Missing event");
    const line = formatActivityLogProofLine(event);
    expect(JSON.parse(line)).toMatchObject({
      op: "coding-runtime.history",
      correlationId: "b98ffdea-fc67-4e81-b1da-c5a987198123",
      event: "failed",
      errorKind: "internal",
      errorClass: "TypeError",
      frames: ["packages/keiko-server/dist/store/codingHistory.js:25:3"],
      causeChain: ["RangeError"],
    });
    expect(line).not.toContain("PRIVATE_");
  });

  it("distinguishes completion, reopening and rename without exposing a title", () => {
    const { history, id, sink } = fixture();
    history.update(id, { status: "completed" }, "update-one");
    history.update(id, { status: "active" }, "update-two");
    history.update(id, { title: "PRIVATE_TITLE" }, "update-three");
    expect(
      sink.events.filter((event) => event.extra?.event === "updated").map((event) => event.extra),
    ).toMatchObject([
      { previousStatus: "active", status: "completed", titleChanged: false },
      { previousStatus: "completed", status: "active", titleChanged: false },
      { previousStatus: "active", status: "active", titleChanged: true },
    ]);
    expect(JSON.stringify(sink.events)).not.toContain("PRIVATE_TITLE");
  });

  // Seen in the 1.5.9 release walk (#4491): a Full access run created its own task branch, the
  // workspace adopted it, and the task's next message was refused as `conversation-not-admitted`.
  it("admits the next message on the task branch a run moved its task onto, logging no branch name", () => {
    const { history, id, sink } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    const moved = activeWorkspace();
    const adopted: ActiveWorkspaceView = {
      ...moved,
      instance: { ...moved.instance, baseBranch: "keiko/task/one", taskBranch: "fix/sum-private" },
    };
    expect(history.admits(id, activeWorkspace())).toBe(true);
    expect(history.admits(id, adopted)).toBe(false);

    history.followTaskBranch(runId, "fix/sum-private");
    history.followTaskBranch(runId, "fix/sum-private");
    history.followTaskBranch("unknown-run", "fix/other");

    expect(history.admits(id, adopted)).toBe(true);
    expect(history.admits(id, activeWorkspace())).toBe(false);
    const updates = sink.events.filter((event) => event.extra?.event === "updated");
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      op: "coding-runtime.history",
      correlationId: runId,
      extra: { runId, conversationId: id, branchChanged: true },
    });
    expect(JSON.stringify(sink.events)).not.toContain("fix/sum-private");
  });

  it("logs a task branch that could not be followed and never throws", () => {
    const { history, sink } = fixture();
    const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    const codingHistory = store.codingHistory;
    if (codingHistory === undefined) throw new Error("History unavailable");
    vi.spyOn(codingHistory, "update").mockImplementation(() => {
      throw new TypeError("store closed");
    });

    expect(() => {
      history.followTaskBranch(runId, "fix/sum-private");
    }).not.toThrow();

    expect(sink.events.at(-1)).toMatchObject({
      op: "coding-runtime.history",
      level: "warn",
      correlationId: runId,
      errorKind: "internal",
      extra: { event: "failed", runId, errorClass: "TypeError" },
    });
  });

  it("updates a task without reading its whole conversation, and logs a missing run capture", () => {
    const { history, id, sink } = fixture();
    history.update(id, { status: "completed" }, "update-no-read");
    const events = sink.events.filter((event) => event.correlationId === "update-no-read");
    expect(events.map((event) => event.extra?.event)).toEqual(["updated"]);

    history.capture("run-without-task", completedFeed());
    const missing = sink.events.at(-1);
    if (missing === undefined) throw new Error("Missing event");
    expect(JSON.parse(formatActivityLogProofLine(missing))).toMatchObject({
      op: "coding-runtime.history",
      correlationId: "run-without-task",
      event: "unavailable",
      errorKind: "unavailable",
    });
  });

  it.each(["unavailable", "conflict", "invalid-request"] as const)(
    "records a refused history request with the closed kind %s",
    (kind) => {
      const { history, id, sink } = fixture();
      history.refuse("refusal-correlation", kind, id);
      const event = sink.events.at(-1);
      if (event === undefined) throw new Error("Missing event");
      expect(
        expectActivityLogProof(
          "coding-runtime.history.emitted-line",
          formatActivityLogProofLine(event),
        ),
      ).toMatchObject({
        correlationId: "refusal-correlation",
        errorKind: kind,
        conversationId: id,
      });
    },
  );

  it.each(["a b/../c", "/etc/passwd", "me@example.com", "x".repeat(200), "unknown-task"])(
    "records a refusal for the unknown id %s without the id and without event loss",
    (unknown) => {
      const { history, sink } = fixture();
      history.refuse("unknown-refusal", "unavailable", unknown);
      const lines = sink.events.filter((event) => event.correlationId === "unknown-refusal");
      expect(lines.map((event) => [event.op, event.extra?.event])).toEqual([
        ["coding-runtime.history", "refused"],
      ]);
      expect(sink.events.map((event) => event.op)).not.toContain("server-log.write-failed");
      expect(JSON.stringify(sink.events)).not.toContain(unknown);
    },
  );

  describe("a message longer than the context budget", () => {
    const firstRun = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    const HISTORY_CONTEXT_BYTES = 24_000;

    /** The context a run that follows the given conversation starts with, and its JSON part. */
    function restored(messages: readonly { role: "user" | "assistant"; content: string }[]): {
      readonly context: string;
      readonly json: string;
      readonly entries: readonly Record<string, unknown>[];
      readonly id: string;
      readonly extra: unknown;
    } {
      const { history, id, sink } = fixture();
      messages.forEach(({ role, content }, index) => {
        const captured = { messageId: `m-${String(index)}`, role, content };
        // The first operator message a capture sees is the run's intent, which is stored already.
        const intent = { messageId: "echo", role: "user" as const, content: "intent" };
        expect(history.captureNative(firstRun, [intent, captured])).toBe(true);
      });
      store.codingHistory?.bindRun(id, "history-run-two");
      const context = history.initialContext("history-run-two") ?? "";
      const json = context.split("\n").at(-1) ?? "";
      const entries = JSON.parse(json) as readonly Record<string, unknown>[];
      const line = sink.events.at(-1);
      expect(line).toMatchObject({
        op: "coding-runtime.history",
        correlationId: "history-run-two",
      });
      return { context, json, entries, id, extra: line?.extra };
    }

    it("restores its marked end and records the cut without its content", () => {
      const { context, json, entries, id, extra } = restored([
        { role: "assistant", content: `${"x".repeat(25_000)} The decision: keep the parser.` },
      ]);

      expect(context).toContain("Earlier context was truncated");
      expect(context).toContain('"startOmitted":true');
      expect(entries).toEqual([
        {
          role: "assistant",
          startOmitted: true,
          content: expect.stringMatching(/^x+ The decision: keep the parser\.$/u) as unknown,
        },
      ]);
      expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(HISTORY_CONTEXT_BYTES);
      expect(Buffer.byteLength(json, "utf8")).toBeGreaterThan(HISTORY_CONTEXT_BYTES - 10);
      expect(extra).toMatchObject({
        event: "context-restored",
        conversationId: id,
        sourceMessageCount: 2,
        messageCount: 1,
        cutMessageCount: 1,
        truncated: true,
        contextByteCount: Buffer.byteLength(json, "utf8"),
        contextDigest: createHash("sha256").update(json).digest("hex"),
      });
      expect(JSON.stringify(extra)).not.toContain("The decision");
    });

    it("restores the end of a message stored as several joined chunks", () => {
      const { entries } = restored([
        {
          role: "assistant",
          content: `${"x".repeat(CODING_HISTORY_MESSAGE_MAX_CHARS)}${"y".repeat(100)}END`,
        },
      ]);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.content).toMatch(/^x+y{100}END$/u);
    });

    it("keeps the newer messages whole and fills the rest with the long one's end", () => {
      const { entries } = restored([
        { role: "assistant", content: `${"x".repeat(30_000)}END` },
        { role: "user", content: "Go on with step two" },
      ]);
      expect(entries).toEqual([
        {
          role: "assistant",
          startOmitted: true,
          content: expect.stringMatching(/^x+END$/u) as unknown,
        },
        { role: "user", content: "Go on with step two" },
      ]);
    });

    it.each([
      ["three-byte characters", "\u6f22"],
      ["surrogate pairs", "\u{1f600}"],
      ["characters JSON escapes", '"\\\n'],
    ])("bounds %s by their bytes and splits none", (_name, unit) => {
      const { json, entries } = restored([
        { role: "assistant", content: `${unit.repeat(25_000)}END` },
      ]);
      // The runtime refuses a prompt by its UTF-8 size, so a cut message is measured in bytes.
      expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(HISTORY_CONTEXT_BYTES);
      const content = String(entries[0]?.content);
      expect(content.endsWith(`${unit}END`)).toBe(true);
      expect(content).not.toMatch(/\p{Surrogate}/u);
    });

    it("counts the UTF-8 bytes of a message whose character count fits", () => {
      const { json, entries, extra } = restored([
        { role: "assistant", content: `${"\u6f22".repeat(22_000)}END` },
      ]);

      expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(HISTORY_CONTEXT_BYTES);
      expect(entries).toEqual([
        {
          role: "assistant",
          startOmitted: true,
          content: expect.stringMatching(/^\u6f22+END$/u) as unknown,
        },
      ]);
      expect(extra).toMatchObject({
        contextByteCount: Buffer.byteLength(json, "utf8"),
        cutMessageCount: 1,
        truncated: true,
      });
    });

    it("leaves a message out when the newer ones hold the whole budget", () => {
      const newer = "\u6f22".repeat(7_990);
      const { context, json, entries, extra } = restored([
        { role: "assistant", content: "x".repeat(25_000) },
        { role: "user", content: newer },
      ]);
      expect(context).toContain("Earlier context was truncated");
      expect(Buffer.byteLength(json, "utf8")).toBe(HISTORY_CONTEXT_BYTES);
      expect(entries).toEqual([{ role: "user", content: newer }]);
      expect(extra).toMatchObject({ messageCount: 1, cutMessageCount: 0, truncated: true });
    });
  });

  it("uses the context budget across pages and retains automatic authors", () => {
    const { history, id, sink } = fixture();
    const firstRun = "b98ffdea-fc67-4e81-b1da-c5a987198123";
    history.captureNative(firstRun, [
      { messageId: "automatic", role: "user", content: "Check progress", origin: "keiko" },
      ...Array.from({ length: 205 }, (_, i) => ({
        messageId: `answer-${String(i)}`,
        role: "assistant" as const,
        content: `Result ${String(i)}`,
      })),
    ]);
    store.codingHistory?.bindRun(id, "context-after-page");

    const context = history.initialContext("context-after-page");
    const entries = JSON.parse(context?.split("\n").at(-1) ?? "null") as readonly unknown[];
    expect(entries).toContainEqual({
      role: "user",
      content: "Check progress",
      taskType: "keiko-continuation",
    });
    expect(entries).toHaveLength(207);
    expect(sink.events.at(-1)?.extra).toMatchObject({
      truncated: false,
      sourceMessageCount: 207,
      messageCount: 207,
      cutMessageCount: 0,
    });
  });
});

// S03 (#3904): a run that forks a task begins a NEW task that shows the source's conversation ahead
// of the fork point and then the run's own intent, in the same workspace and for the same operator.
describe("forking a task through Coding History", () => {
  const request = {
    requestId: "history-fork-start",
    taskIntent: "PRIVATE_FORK_INTENT",
    requestedMode: "governed-assist" as const,
    expectedWorkspace: { root: "/workspace" },
  };

  function sourceWithTurns(history: CodingRuntimeHistory): string {
    history.begin(
      { ...request, taskIntent: "First question" },
      activeWorkspace(),
      "fork-source-run-1",
    );
    const task = history.forRun("fork-source-run-1");
    if (task === undefined) throw new Error("Missing task");
    store.codingHistory?.append(task.id, "fork-source-run-1", "answer-1", "assistant", "Answer");
    history.begin(
      { ...request, taskIntent: "Second question", conversationId: task.id },
      activeWorkspace(),
      "fork-source-run-2",
    );
    return task.id;
  }

  it("plans and begins a fork of the whole task, recording counts and digests only", () => {
    const sink = createBufferedServerLogSink();
    const history = new CodingRuntimeHistory(store, () => operator, sink);
    const source = sourceWithTurns(history);

    const plan = history.planFork({ taskId: source }, activeWorkspace());
    const fork = history.beginFork(
      { ...request, fork: { taskId: source } },
      activeWorkspace(),
      "fork-run-1",
    );

    expect(plan).toEqual({ boundary: { kind: "end" }, inheritedCount: 3, sourceCount: 3 });
    expect(fork).toMatchObject({ boundary: { kind: "end" }, inheritedCount: 3 });
    expect(fork.task.id).not.toBe(source);
    expect(history.forRun("fork-run-1")?.id).toBe(fork.task.id);
    expect(
      history.detail(fork.task.id, "read-fork")?.messages.map((message) => message.content),
    ).toEqual(["First question", "Answer", "Second question", "PRIVATE_FORK_INTENT"]);
    const event = sink.events.find((entry) => entry.extra?.event === "forked");
    if (event === undefined) throw new Error("Missing event");
    const line = formatActivityLogProofLine(event);
    expect(JSON.parse(line)).toMatchObject({
      op: "coding-runtime.history",
      correlationId: "fork-run-1",
      event: "forked",
      conversationId: fork.task.id,
      messageCount: 4,
      sourceMessageCount: 3,
      projectDigest: createHash("sha256").update(root).digest("hex"),
    });
    expect(line).not.toContain("PRIVATE_FORK_INTENT");
    expect(line).not.toContain(root);
    expectActivityLogProof("coding-runtime.history.emitted-line", line);
  });

  it("forks just before a user turn, and names the turns the runtime has to count the same way", () => {
    const history = new CodingRuntimeHistory(store, () => operator, undefined);
    const source = sourceWithTurns(history);
    const second = history
      .detail(source, "read-source")
      ?.messages.find((message) => message.content === "Second question");

    const plan = history.planFork(
      { taskId: source, beforeMessageId: second?.id ?? "" },
      activeWorkspace(),
    );

    expect(plan).toEqual({
      boundary: { kind: "turn", ordinal: 1, userTurnCount: 2 },
      inheritedCount: 2,
      sourceCount: 3,
    });
  });

  it("does not plan a fork of another operator's task, of another workspace's, or for no operator", () => {
    const history = new CodingRuntimeHistory(store, () => operator, undefined);
    const source = sourceWithTurns(history);

    const stranger = new CodingRuntimeHistory(store, () => "someone-else", undefined);
    const anonymous = new CodingRuntimeHistory(store, () => undefined, undefined);
    const elsewhere = {
      ...activeWorkspace(),
      instance: { ...activeWorkspace().instance, workspaceId: "ws-other" },
    };

    expect(stranger.planFork({ taskId: source }, activeWorkspace())).toBeUndefined();
    expect(anonymous.planFork({ taskId: source }, activeWorkspace())).toBeUndefined();
    expect(history.planFork({ taskId: source }, elsewhere)).toBeUndefined();
    expect(() =>
      anonymous.beginFork(
        { ...request, fork: { taskId: source } },
        activeWorkspace(),
        "fork-run-x",
      ),
    ).toThrow("Coding History unavailable.");
    expect(() => history.beginFork(request, activeWorkspace(), "fork-run-y")).toThrow(
      "Coding History unavailable.",
    );
  });
});
