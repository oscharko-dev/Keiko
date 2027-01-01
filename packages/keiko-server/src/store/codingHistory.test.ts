import type { CodingHistoryStore } from "./codingHistory.js";
import { isolateCodingHistory } from "./codingHistoryIsolation.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInMemoryUiStore, type UiStore } from "./index.js";
import { CODING_HISTORY_MESSAGE_MAX_CHARS, codingHistoryChunkSourceId } from "./codingHistory.js";

let root: string;
let store: UiStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-coding-history-"));
  store = createInMemoryUiStore();
  store.createProject(root);
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function codingHistory(): NonNullable<UiStore["codingHistory"]> {
  const history = store.codingHistory;
  if (history === undefined) throw new Error("Coding History store missing");
  return history;
}

describe("Coding History of a long task", () => {
  const OPERATOR = "a".repeat(64);
  const importOf = (count: number): string =>
    codingHistory().importTask({
      projectPath: root,
      title: "Long task",
      modelId: "coding",
      workspaceId: "ws_long",
      taskId: "task_long",
      branch: "keiko/task/long",
      operatorDigest: OPERATOR,
      messages: Array.from({ length: count }, (_, index) => ({
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `message ${String(index)}`,
        timestamp: 1_000 + index,
        ...(index === 0 ? { taskType: "keiko-continuation" as const } : {}),
      })),
    }).id;

  afterEach(() => vi.restoreAllMocks());

  // Every imported message set its own statements and savepoints up again, so a file of many short
  // messages held the server for a minute.
  it("imports with statements that do not grow with the number of messages", () => {
    importOf(1);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    const setUp = (count: number): number => {
      prepare.mockClear();
      exec.mockClear();
      importOf(count);
      return prepare.mock.calls.length + exec.mock.calls.length;
    };
    expect(setUp(60)).toBe(setUp(6));
  });

  it("reads a task's bindings once for a walk over all its pages", () => {
    const id = importOf(450);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    const read = codingHistory().detailReader(id, OPERATOR);
    const pages = [read()];
    for (let before = pages[0]?.before; before !== undefined; before = pages.at(-1)?.before)
      pages.push(read(before));
    const contents = [...pages].reverse().flatMap((page) => page?.messages ?? []);
    expect(contents.map(({ content }) => content)).toEqual(
      Array.from({ length: 450 }, (_, index) => `message ${String(index)}`),
    );
    expect(contents[0]?.taskType).toBe("keiko-continuation");
    const bindingReads = prepare.mock.calls.filter(([sql]) =>
      sql.includes("SELECT b.message_id, b.run_id, b.source_id"),
    );
    expect(bindingReads).toHaveLength(1);
    expect(codingHistory().detailReader(id, "b".repeat(64))()).toBeUndefined();
  });
});

describe("Coding History on the existing conversation store", () => {
  it.each(["", "   "])(
    "rolls back automatic project registration when title %j is invalid",
    (title) => {
      store.deleteProject(root);
      const projects = store.listProjects();
      const manifests = store.listWorkspaceManifestRecords();
      expect(() =>
        codingHistory().create({
          projectPath: root,
          title,
          modelId: "coding",
          workspaceId: "ws_new",
          taskId: "task_new",
          branch: "keiko/task/new",
          operatorDigest: "a".repeat(64),
        }),
      ).toThrow();
      expect(store.listProjects()).toEqual(projects);
      expect(store.listWorkspaceManifestRecords()).toEqual(manifests);
    },
  );

  // #4009 live qualification: a Coding Workbench run with a region-qualified gateway model failed
  // at `history-initialization` before any model call, because the task's chat rejected the id.
  it.each(["azure/gpt-6.1-sol@germanywestcentral", "vertex/claude-sonnet-4-6@europe-west1"])(
    "stores a coding task for the region-qualified gateway model %s",
    (modelId) => {
      const task = codingHistory().create({
        projectPath: root,
        title: "Rewrite the README",
        modelId,
        workspaceId: "ws_region",
        taskId: "task_region",
        branch: "keiko/task/region",
        operatorDigest: "a".repeat(64),
      });
      expect(codingHistory().get(task.id)?.modelId).toBe(modelId);
    },
  );

  it("stores a task of the repository's canonical root under its alias registration", () => {
    // The repository was registered through a symlinked parent, so the registration keeps that
    // spelling; a run names the canonical root, which must reach the same registration.
    const real = join(root, "real", "repo");
    mkdirSync(real, { recursive: true });
    symlinkSync(join(root, "real"), join(root, "link"));
    const registered = store.createProject(join(root, "link", "repo"));
    const canonical = realpathSync(real);
    const task = codingHistory().create({
      projectPath: canonical,
      title: "Alias task",
      modelId: "coding",
      workspaceId: "ws_alias",
      taskId: "task_alias",
      branch: "keiko/task/alias",
      operatorDigest: "a".repeat(64),
    });
    expect(task.projectPath).toBe(registered.path);
    expect(store.listProjects().filter((project) => project.path === registered.path)).toHaveLength(
      1,
    );
  });

  it("registers an accepted workspace repository before storing its first coding task", () => {
    store.deleteProject(root);
    const task = codingHistory().create({
      projectPath: root,
      title: "First task in a bound workspace",
      modelId: "coding",
      workspaceId: "ws_new",
      taskId: "task_new",
      branch: "keiko/task/new",
      operatorDigest: "a".repeat(64),
    });
    expect(codingHistory().get(task.id)?.projectPath).toBe(root);
    expect(store.listProjects().map((project) => project.path)).toContain(root);
  });

  it("counts a Coding-only operator's prompts as recall history", () => {
    const history = codingHistory();
    const task = history.create({
      projectPath: root,
      title: "Check code",
      modelId: "coding",
      workspaceId: "ws_code",
      taskId: "task_code",
      branch: "keiko/task/code",
      operatorDigest: "a".repeat(64),
    });
    history.bindRun(task.id, "run-history");
    for (let i = 0; i < 50; i += 1) {
      history.append(task.id, "run-history", "message-" + String(i), "user", "Check the patch.");
    }
    const counts = store.messageWordCounts();
    expect(counts.documentCount).toBe(50);
    expect(counts.documentsStating("patch")).toBe(50);
  });

  it("keeps coding tasks separate from ordinary chat history and retains their workspace", () => {
    const ordinary = store.createChat(root, "Conversation", "test-model");
    const task = codingHistory().create({
      projectPath: root,
      title: "Inspect the parser",
      modelId: "test-model",
      workspaceId: "ws_parser",
      taskId: "task_parser",
      branch: "keiko/task/parser",
      operatorDigest: "a".repeat(64),
    });
    expect(store.listChats(root).map(({ id }) => id)).toEqual([ordinary.id]);
    expect(codingHistory().list("a".repeat(64))).toEqual([task]);
    expect(codingHistory().list("b".repeat(64))).toEqual([]);
    expect(task).toMatchObject({
      workspaceId: "ws_parser",
      taskId: "task_parser",
      status: "active",
    });
  });

  it("can still list an active task after 200 newer tasks have been completed", () => {
    const history = codingHistory();
    const input = {
      projectPath: root,
      title: "Keep working",
      modelId: "test-model",
      workspaceId: "ws_parser",
      taskId: "task_parser",
      branch: "keiko/task/parser",
      operatorDigest: "a".repeat(64),
    };
    const active = history.create(input);
    for (let index = 0; index < 200; index += 1) {
      const task = history.create({ ...input, title: `Finished ${String(index)}` });
      history.update(task.id, { status: "completed" });
    }
    expect(history.list(input.operatorDigest).filter(({ status }) => status === "active")).toEqual([
      active,
    ]);
  });

  it("pages saved messages in insertion order at the same timestamp and rejects unowned cursors", () => {
    store.close();
    store = createInMemoryUiStore({ now: () => 1000 });
    store.createProject(root);
    const history = codingHistory();
    const input = {
      projectPath: root,
      title: "Long task",
      modelId: "test-model",
      workspaceId: "ws_parser",
      taskId: "task_parser",
      branch: "keiko/task/parser",
      operatorDigest: "a".repeat(64),
    };
    const task = history.create(input);
    history.bindRun(task.id, "run-long");
    for (let index = 0; index < 205; index += 1) {
      history.append(task.id, "run-long", `m-${String(index)}`, "user", `note ${String(index)}`);
    }

    const latest = history.detail(task.id, input.operatorDigest);
    if (latest?.before === undefined) throw new Error("Missing cursor for the earlier page.");
    const { before } = latest;
    expect(before).toBe(latest.messages[0]?.id);
    const older = history.detail(task.id, input.operatorDigest, before);
    if (older === undefined) throw new Error("Missing earlier page.");
    expect(older.truncated).toBe(false);
    expect(older.before).toBeUndefined();
    expect([...older.messages, ...latest.messages].map(({ content }) => content)).toEqual(
      Array.from({ length: 205 }, (_, index) => `note ${String(index)}`),
    );
    const other = history.create({ ...input, title: "Separate task" });
    expect(history.detail(other.id, input.operatorDigest, before)).toBeUndefined();
    expect(history.detail(task.id, "b".repeat(64), before)).toBeUndefined();
  });

  it("offers no earlier page when the conversation fills exactly one", () => {
    const history = codingHistory();
    const operatorDigest = "a".repeat(64);
    const task = history.create({
      projectPath: root,
      title: "One page",
      modelId: "test-model",
      workspaceId: "ws_parser",
      taskId: "task_parser",
      branch: "keiko/task/parser",
      operatorDigest,
    });
    history.bindRun(task.id, "run-page");
    for (let index = 0; index < 200; index += 1) {
      history.append(task.id, "run-page", `m-${String(index)}`, "user", `note ${String(index)}`);
    }
    const whole = history.detail(task.id, operatorDigest);
    expect(whole).toMatchObject({ truncated: false });
    expect(whole?.messages).toHaveLength(200);
    expect(whole?.before).toBeUndefined();

    history.append(task.id, "run-page", "m-200", "user", "note 200");
    const next = history.detail(task.id, operatorDigest);
    expect(next?.truncated).toBe(true);
    expect(next?.before).toBe(next?.messages[0]?.id);
  });

  it("keeps a native message whole when its chunks straddle the history page limit", () => {
    const history = codingHistory();
    const task = history.create({
      projectPath: root,
      title: "Long request",
      modelId: "test-model",
      workspaceId: "ws_parser",
      taskId: "task_parser",
      branch: "keiko/task/parser",
      operatorDigest: "a".repeat(64),
    });
    const head = "x".repeat(CODING_HISTORY_MESSAGE_MAX_CHARS);
    history.bindRun(task.id, "run-with-chunks");
    history.append(task.id, "run-with-chunks", "user-text", "user", head);
    history.append(
      task.id,
      "run-with-chunks",
      codingHistoryChunkSourceId("user-text", head.length),
      "user",
      "tail",
    );
    for (let index = 0; index < 199; index += 1) {
      history.append(task.id, "run-with-chunks", `answer-${String(index)}`, "assistant", "Done");
    }

    const page = history.detail(task.id, "a".repeat(64));
    expect(page?.messages[0]?.content).toBe(head + "tail");
    expect(page?.messages).toHaveLength(200);
    expect(page?.truncated).toBe(false);
  });

  it("reads no recorded question of a coding task through the chat store (#4885)", () => {
    const listCutQuestions = vi.fn(() => []);
    const isolated = isolateCodingHistory(
      { listCutQuestions } as unknown as UiStore,
      { get: (id: string) => (id === "coding" ? {} : undefined) } as unknown as CodingHistoryStore,
    );
    expect(isolated.listCutQuestions("coding", "row")).toEqual([]);
    expect(listCutQuestions).not.toHaveBeenCalled();
    isolated.listCutQuestions("chat", "row");
    expect(listCutQuestions).toHaveBeenCalledWith("chat", "row");
  });

  it("retains messages across completion and reopening without duplicating captured output", () => {
    const history = codingHistory();
    const task = history.create({
      projectPath: root,
      title: "Parser",
      modelId: "test-model",
      workspaceId: "ws_parser",
      taskId: "task_parser",
      branch: "keiko/task/parser",
      operatorDigest: "a".repeat(64),
    });
    history.bindRun(task.id, "run_parser");
    history.append(task.id, "run_parser", "user_1", "user", "Inspect the parser");
    history.append(
      task.id,
      "run_parser",
      "assistant_1",
      "assistant",
      "The parser is in src/parser.ts.",
    );
    history.append(
      task.id,
      "run_parser",
      "assistant_1",
      "assistant",
      "The parser is in src/parser.ts.",
    );
    expect(history.forRun("run_parser")?.id).toBe(task.id);
    expect(history.detail(task.id, "a".repeat(64))?.messages).toHaveLength(2);
    expect(store.listMessages(task.id)).toEqual([]);
    expect(store.listMessagePage(task.id, 200)).toBeUndefined();
    expect(store.findChatById(task.id)).toBeUndefined();
    const visit = vi.fn();
    store.visitGatewayMessageUnits(task.id, "", visit);
    expect(visit).not.toHaveBeenCalled();
    expect(() => store.chatHistoryRevision(task.id)).toThrow("Chat");
    const userMessageId = history.detail(task.id, "a".repeat(64))?.messages[0]?.id ?? "";
    expect(() => store.chatToolTranscriptSize(userMessageId)).toThrow("Chat");
    expect(history.update(task.id, { status: "completed" }).status).toBe("completed");
    expect(history.update(task.id, { status: "active" }).status).toBe("active");
    expect(history.detail(task.id, "a".repeat(64))?.messages[1]?.content).toBe(
      "The parser is in src/parser.ts.",
    );
  });

  // A continued run is handed the run just before it in the same task: the nearest one, never one
  // that another task started in between.
  it("names the run before a run within its own task", () => {
    const history = codingHistory();
    const create = (name: string): string =>
      history.create({
        projectPath: root,
        title: name,
        modelId: "coding",
        workspaceId: `ws_${name}`,
        taskId: `task_${name}`,
        branch: `keiko/task/${name}`,
        operatorDigest: "a".repeat(64),
      }).id;
    const first = create("first");
    const other = create("other");
    // Run numbers count per task, so both tasks have a first and a second run.
    history.bindRun(first, "run-1");
    history.bindRun(other, "run-other-1");
    history.bindRun(first, "run-2");
    history.bindRun(other, "run-other-2");
    history.bindRun(first, "run-3");

    expect(history.runBefore("run-3")).toBe("run-2");
    expect(history.runBefore("run-2")).toBe("run-1");
    expect(history.runBefore("run-other-2")).toBe("run-other-1");
    expect(history.runBefore("run-1")).toBeUndefined();
    expect(history.runBefore("run-other-1")).toBeUndefined();
    expect(history.runBefore("run-unknown")).toBeUndefined();
  });

  // #3610: 1.1.x stored every run's task prompt twice — once as the run's intent and once more
  // under the runtime's own message id. Reading such a task shows each question once, and the
  // context handed to a continued run carries it once, without rewriting the stored rows.
  it("reads a task prompt that a run stored twice only once", () => {
    const history = codingHistory();
    const task = history.create({
      projectPath: root,
      title: "Duplicated intent",
      modelId: "coding",
      workspaceId: "ws_dup",
      taskId: "task_dup",
      branch: "keiko/task/dup",
      operatorDigest: "a".repeat(64),
    });
    history.bindRun(task.id, "run-first");
    history.append(task.id, "run-first", "intent", "user", "Fix the failing test");
    history.append(task.id, "run-first", "msg_native_user", "user", "Fix the failing test");
    history.append(task.id, "run-first", "msg_native_answer", "assistant", "Fixed.");
    history.bindRun(task.id, "run-second");
    expect(history.runBefore("run-second")).toBe("run-first");
    expect(history.runBefore("run-first")).toBeUndefined();
    expect(history.runBefore("run-unknown")).toBeUndefined();
    history.append(task.id, "run-second", "intent", "user", "Now add a test");
    history.append(task.id, "run-second", "msg_second_user", "user", "Now add a test");
    // The words of ANOTHER run's intent, sent in this run, are the operator's own message.
    history.append(task.id, "run-first", "msg_repeat_elsewhere", "user", "Now add a test");

    const detail = history.detail(task.id, "a".repeat(64));
    expect(detail?.messages.map(({ role, content }) => [role, content])).toEqual([
      ["user", "Fix the failing test"],
      ["assistant", "Fixed."],
      ["user", "Now add a test"],
      ["user", "Now add a test"],
    ]);
    expect(
      detail?.messages.filter(({ content }) => content === "Fix the failing test"),
    ).toHaveLength(1);
    expect(
      [...history.messagesBeforeRun(task.id, "run-second")]
        .reverse()
        .flatMap(({ messages }) => messages)
        .map(({ role, content }) => [role, content]),
    ).toEqual([
      ["user", "Fix the failing test"],
      ["assistant", "Fixed."],
      ["user", "Now add a test"],
    ]);
  });

  // #4271: a scheduled wake's intent is the prompt the task's model scheduled, not the operator's.
  it("marks a scheduled wake's intent and shows it once beside the runtime's own copy", () => {
    const history = codingHistory();
    const task = history.create({
      projectPath: root,
      title: "Scheduled",
      modelId: "coding",
      workspaceId: "ws_sched",
      taskId: "task_sched",
      branch: "keiko/task/sched",
      operatorDigest: "a".repeat(64),
    });
    history.begin({
      projectPath: root,
      title: "Scheduled",
      modelId: "coding",
      workspaceId: "ws_sched",
      taskId: "task_sched",
      branch: "keiko/task/sched",
      operatorDigest: "a".repeat(64),
      conversationId: task.id,
      runId: "run-wake",
      intent: "Check the build",
      intentKind: "scheduled",
    });
    history.append(task.id, "run-wake", "msg_native_user", "user", "Check the build");
    history.append(task.id, "run-wake", "msg_native_answer", "assistant", "Green.");
    history.bindRun(task.id, "run-human");
    history.append(task.id, "run-human", "intent", "user", "Thanks");

    const messages = history.detail(task.id, "a".repeat(64))?.messages ?? [];
    expect(messages.map(({ role, content, taskType }) => [role, content, taskType])).toEqual([
      ["user", "Check the build", "scheduled-continuation"],
      ["assistant", "Green.", undefined],
      ["user", "Thanks", undefined],
    ]);
  });

  // #4491: a turn Keiko dispatched itself is stored as the user row it is, and read back as Keiko's,
  // so a restored transcript never labels it as the person's own message.
  it("reads a Keiko-dispatched turn back as Keiko's, whatever words it carries", () => {
    const history = codingHistory();
    const task = history.create({
      projectPath: root,
      title: "Continuation",
      modelId: "coding",
      workspaceId: "ws_keiko",
      taskId: "task_keiko",
      branch: "keiko/task/keiko",
      operatorDigest: "a".repeat(64),
    });
    history.bindRun(task.id, "run-keiko");
    history.append(task.id, "run-keiko", "intent", "user", "Fix the failing test");
    history.append(task.id, "run-keiko", "msg_answer", "assistant", "Done.");
    history.append(task.id, "run-keiko", "msg_keiko", "user", "Rerun the failed check.", "keiko");
    history.upsert(task.id, "run-keiko", "msg_keiko_2", "user", "Rerun it.", "keiko");
    history.upsert(task.id, "run-keiko", "msg_keiko_2", "user", "Rerun it.", "keiko");
    history.append(task.id, "run-keiko", "msg_person", "user", "Rerun the failed check.");

    const messages = history.detail(task.id, "a".repeat(64))?.messages ?? [];
    expect(messages.map(({ role, content, taskType }) => [role, content, taskType])).toEqual([
      ["user", "Fix the failing test", undefined],
      ["assistant", "Done.", undefined],
      ["user", "Rerun the failed check.", "keiko-continuation"],
      ["user", "Rerun it.", "keiko-continuation"],
      ["user", "Rerun the failed check.", undefined],
    ]);
  });

  it("keeps the person's message that repeats Keiko's words and the intent echo rule apart", () => {
    const history = codingHistory();
    const task = history.create({
      projectPath: root,
      title: "Echo",
      modelId: "coding",
      workspaceId: "ws_keiko_echo",
      taskId: "task_keiko_echo",
      branch: "keiko/task/echo",
      operatorDigest: "a".repeat(64),
    });
    history.bindRun(task.id, "run-echo");
    history.append(task.id, "run-echo", "intent", "user", "Run the check");
    // Keiko's own turn repeats the intent word for word before any answer: it is not the 1.1.x
    // echo, so it stays, and it stays Keiko's.
    history.append(task.id, "run-echo", "msg_keiko", "user", "Run the check", "keiko");

    const messages = history.detail(task.id, "a".repeat(64))?.messages ?? [];
    expect(messages.map(({ content, taskType }) => [content, taskType])).toEqual([
      ["Run the check", undefined],
      ["Run the check", "keiko-continuation"],
    ]);
  });

  // The 1.1.x echo is the first repeat of the intent, before the model answered in that run. The
  // operator sending the same words again after an answer (the model stalled, say) is a real
  // message and must stay in the transcript and in continuation context.
  it("keeps the operator's verbatim resend after an answer and hides only the 1.1.x echo", () => {
    const history = codingHistory();
    const task = history.create({
      projectPath: root,
      title: "Resend",
      modelId: "coding",
      workspaceId: "ws_resend",
      taskId: "task_resend",
      branch: "keiko/task/resend",
      operatorDigest: "a".repeat(64),
    });
    history.bindRun(task.id, "run-resend");
    history.append(task.id, "run-resend", "intent", "user", "Fix the failing test");
    history.append(task.id, "run-resend", "msg_echo", "user", "Fix the failing test");
    history.append(task.id, "run-resend", "msg_answer", "assistant", "Working on it.");
    history.append(task.id, "run-resend", "msg_resend", "user", "Fix the failing test");
    history.bindRun(task.id, "run-next");

    const expected = [
      ["user", "Fix the failing test"],
      ["assistant", "Working on it."],
      ["user", "Fix the failing test"],
    ];
    expect(
      history.detail(task.id, "a".repeat(64))?.messages.map(({ role, content }) => [role, content]),
    ).toEqual(expected);
    expect(
      [...history.messagesBeforeRun(task.id, "run-next")]
        .reverse()
        .flatMap(({ messages }) => messages)
        .map(({ role, content }) => [role, content]),
    ).toEqual(expected);
  });

  // #3611 review: only the newest 200 rows are listed. A run answered before that window must still
  // count as answered, or a later verbatim resend in the window would be read as the legacy echo.
  it("keeps a resend whose run was answered before the listed window", () => {
    const history = codingHistory();
    const task = history.create({
      projectPath: root,
      title: "Long task",
      modelId: "coding",
      workspaceId: "ws_long",
      taskId: "task_long",
      branch: "keiko/task/long",
      operatorDigest: "a".repeat(64),
    });
    history.bindRun(task.id, "run-old");
    history.append(task.id, "run-old", "intent", "user", "Fix the failing test");
    history.append(task.id, "run-old", "msg_echo", "user", "Fix the failing test");
    history.append(task.id, "run-old", "msg_answer", "assistant", "Done.");
    history.bindRun(task.id, "run-busy");
    for (let index = 0; index < 210; index += 1) {
      history.append(
        task.id,
        "run-busy",
        `msg_busy_${String(index)}`,
        "user",
        `note ${String(index)}`,
      );
    }
    history.append(task.id, "run-old", "msg_resend", "user", "Fix the failing test");

    const messages = history.detail(task.id, "a".repeat(64))?.messages ?? [];
    expect(messages.map(({ content }) => content)).not.toContain("Done.");
    expect(messages.at(-1)).toMatchObject({ role: "user", content: "Fix the failing test" });
  });

  it("refuses a run binding to a second task and cascades when its chat is removed", () => {
    const history = codingHistory();
    const input = {
      projectPath: root,
      title: "Parser",
      modelId: "test-model",
      workspaceId: "ws_parser",
      taskId: "task_parser",
      branch: "keiko/task/parser",
      operatorDigest: "a".repeat(64),
    };
    const first = history.create(input);
    const second = history.create(input);
    history.bindRun(first.id, "run_parser");
    expect(() => {
      history.bindRun(second.id, "run_parser");
    }).toThrow();
    expect(() => {
      store.deleteChat(first.id);
    }).toThrow();
    store.deleteProject(root);
    expect(history.forRun("run_parser")).toBeUndefined();
    expect(history.list("a".repeat(64))).toHaveLength(0);
  });
});

describe("the skill a coding run's task turn is bound to (#4025)", () => {
  const task = {
    projectPath: "",
    title: "Audit receipt",
    modelId: "coding",
    workspaceId: "ws_skill",
    taskId: "task_skill",
    branch: "keiko/task/skill",
    operatorDigest: "a".repeat(64),
  };
  const upload = (body: string): { fileName: string; contentBase64: string } => ({
    fileName: "audit.md",
    contentBase64: Buffer.from(body).toString("base64"),
  });

  it("names each run's intent message, bound to the conversation's selection when the run began", () => {
    const history = codingHistory();
    const created = history.create({ ...task, projectPath: root });
    const skill = store.markdownSkills.import(upload("# Method\nBound to the first run.\n"));
    const selection = store.markdownSkills.select(created.id, skill, 0);
    history.begin({
      ...task,
      projectPath: root,
      conversationId: created.id,
      runId: "run-a",
      intent: "First.",
    });
    store.markdownSkills.select(created.id, null, selection.revision);
    history.begin({
      ...task,
      projectPath: root,
      conversationId: created.id,
      runId: "run-b",
      intent: "Second.",
    });

    const first = history.intentMessageId("run-a");
    const second = history.intentMessageId("run-b");
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(store.markdownSkills.forTurn(first ?? "")?.digest).toBe(skill.digest);
    expect(store.markdownSkills.forTurn(second ?? "")).toBeUndefined();
    expect(history.intentMessageId("run-unknown")).toBeUndefined();
  });

  // A long message is stored as consecutive chunks; the conversation shows it as one message, and
  // a chunk joins only the start its own source id names.
  describe("long messages stored as chunks", () => {
    const MAX = CODING_HISTORY_MESSAGE_MAX_CHARS;

    function chunkedTask(): {
      readonly history: ReturnType<typeof codingHistory>;
      readonly id: string;
    } {
      const history = codingHistory();
      const task = history.create({
        projectPath: root,
        title: "Long answer",
        modelId: "coding",
        workspaceId: "ws_long",
        taskId: "task_long",
        branch: "keiko/task/long",
        operatorDigest: "a".repeat(64),
      });
      history.bindRun(task.id, "run-long");
      history.append(task.id, "run-long", "intent", "user", "Review it");
      return { history, id: task.id };
    }

    function shown(history: ReturnType<typeof codingHistory>, id: string): string[][] {
      return (history.detail(id, "a".repeat(64))?.messages ?? []).map(({ role, content }) => [
        role,
        content,
      ]);
    }

    it("joins the chunks of one answer back into the answer", () => {
      const { history, id } = chunkedTask();
      const answer = "x".repeat(MAX) + "y".repeat(MAX) + "z".repeat(10);
      for (let offset = 0; offset < answer.length; offset += MAX) {
        history.upsert(
          id,
          "run-long",
          codingHistoryChunkSourceId("msg_answer", offset),
          "assistant",
          answer.slice(offset, offset + MAX),
        );
      }
      expect(shown(history, id)).toEqual([
        ["user", "Review it"],
        ["assistant", answer],
      ]);
    });

    it("never joins a chunk to another message that happens to end at its offset", () => {
      const { history, id } = chunkedTask();
      history.upsert(id, "run-long", "msg_a", "assistant", "a".repeat(MAX));
      // Chunk 1 of a different message whose first chunk the store does not hold.
      history.upsert(
        id,
        "run-long",
        codingHistoryChunkSourceId("msg_b", MAX),
        "assistant",
        "b".repeat(5),
      );
      expect(shown(history, id)).toEqual([
        ["user", "Review it"],
        ["assistant", "a".repeat(MAX)],
        ["assistant", "b".repeat(5)],
      ]);
    });

    it("grows a stored chunk in place when a later capture extends it", () => {
      const { history, id } = chunkedTask();
      const source = codingHistoryChunkSourceId("msg_answer", 0);
      expect(history.upsert(id, "run-long", source, "assistant", "Partial")).toBe(true);
      expect(history.upsert(id, "run-long", source, "assistant", "Partial answer.")).toBe(true);
      expect(history.upsert(id, "run-long", source, "assistant", "Partial answer.")).toBe(false);
      expect(shown(history, id)).toEqual([
        ["user", "Review it"],
        ["assistant", "Partial answer."],
      ]);
    });
  });
});
