import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";
import {
  CODING_TASK_EXPORT_SCHEMA_VERSION,
  CODING_TASK_IMPORT_MAX_BYTES,
  type CodingTaskExportDocument,
  type CodingTaskImportResponse,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import type { UiHandlerDeps } from "../deps.js";
import type { RouteContext } from "../routes.js";
import { matchRoute } from "../routes.js";
import { createInMemoryUiStore, type UiStore } from "../store/index.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import { TaskWorkspaceError } from "../task-workspace/errors.js";
import { CodingRuntimeHistory } from "./codingRuntimeHistory.js";
import { createCodingRunAdmission } from "./codingRunAdmission.js";
import { OPENCODE_PINNED_VERSION } from "./opencodeRuntimeVersions.js";
import { privateJiraCustodyFixture } from "../../../../tests/support/jira-private-custody-fixture.js";
import { currentCodingJiraInput, type PendingCodingJiraInput } from "./codingJiraHumanInput.js";
import type { JiraHumanInputBinding } from "@oscharko-dev/keiko-connectors";
import type { CodingHistoryDetail } from "@oscharko-dev/keiko-contracts/bff-wire";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { jiraOperationForTool } from "../atlassian/jiraProviderComposition.js";
import {
  exportCodingHistory,
  importCodingHistory,
  listCodingHistory,
  readCodingHistory,
  updateCodingHistory,
} from "./codingHistoryRoutes.js";

let store: UiStore;
let root: string;
let id: string;
let cookie: string;
const CONFIGURED_KEY = "configured-provider-credential-0123456789";
let deps: UiHandlerDeps;
let history: CodingRuntimeHistory;
const executing = vi.fn(() => false);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "coding-history-route-"));
  store = createInMemoryUiStore();
  history = new CodingRuntimeHistory(store, () => "operator", undefined);
  const task = store.codingHistory?.create({
    projectPath: root,
    title: "Generate tests",
    modelId: "coding",
    workspaceId: "ws-one",
    taskId: "task-one",
    branch: "feature/tests",
    operatorDigest: createHash("sha256").update("operator").digest("hex"),
  });
  if (task === undefined) throw new Error("Missing history fixture");
  id = task.id;
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("Pairing failed");
  cookie = `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`;
  executing.mockReturnValue(false);
  deps = {
    codingAppSessionChannel: channel,
    codingHistory: history,
    codingHistoryCompletionBlocked: (): boolean => executing(),
    codingRuntimeOrchestrator: {
      getHistory: () => history,
      hasExecutingRun: executing,
    },
    env: { KEIKO_DEFAULT_API_KEY: CONFIGURED_KEY },
  } as unknown as UiHandlerDeps;
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function context(body = "{}", taskId = id, paired = true): RouteContext {
  const stream = new PassThrough();
  const req = stream as unknown as RouteContext["req"];
  req.headers = paired ? { cookie } : {};
  queueMicrotask(() => stream.end(body));
  return {
    req,
    res: new PassThrough() as unknown as RouteContext["res"],
    params: { id: taskId },
    url: new URL("http://localhost/api/coding-workbench/history"),
    correlationId: "history-route-test",
  };
}

function withHistory(
  routeDeps: UiHandlerDeps,
  operator: string,
  log?: ServerLogSink,
): UiHandlerDeps {
  return {
    ...routeDeps,
    codingHistory: new CodingRuntimeHistory(store, () => operator, log),
  };
}

describe("paired coding history routes", () => {
  it("mounts every history operation on the production route table", () => {
    for (const [method, path] of [
      ["GET", ""],
      ["GET", "/task"],
      ["PATCH", "/task"],
      ["GET", "/task/export"],
    ]) {
      expect(matchRoute(method ?? "", `/api/coding-workbench/history${path ?? ""}`)).toMatchObject({
        definition: { method },
      });
    }
  });

  it("conceals existence and never reads history for unpaired callers", async () => {
    const read = vi.spyOn(history, "detail");
    const list = vi.spyOn(history, "list");
    const results = [
      listCodingHistory(context("{}", id, false), deps),
      readCodingHistory(context("{}", id, false), deps),
      await updateCodingHistory(context('{"title":"changed"}', id, false), deps),
    ];
    expect(results.map((result) => result.status)).toEqual([404, 404, 404]);
    expect(new Set(results.map((result) => JSON.stringify(result.body))).size).toBe(1);
    expect(read).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it("reads stored task content only for the current local operator", () => {
    expect(listCodingHistory(context(), deps)).toMatchObject({
      status: 200,
      body: { tasks: [{ id }] },
    });
    expect(readCodingHistory(context(), deps)).toMatchObject({
      status: 200,
      body: { task: { id, title: "Generate tests" }, messages: [] },
    });
    const differentOperator = withHistory(deps, "different-operator");
    expect(listCodingHistory(context(), differentOperator)).toMatchObject({
      status: 200,
      body: { tasks: [] },
    });
    expect(readCodingHistory(context(), differentOperator).status).toBe(404);
  });

  it("does not fall back to the primary orchestrator history when no run resolver is available", () => {
    const list = vi.spyOn(history, "list");
    const legacyOnly = {
      ...deps,
      codingHistory: undefined,
      resolveCodingRun: (): undefined => undefined,
    };

    expect(listCodingHistory(context(), legacyOnly).status).toBe(404);
    expect(list).not.toHaveBeenCalled();
  });

  it("returns unavailable when composition or the task is missing", async () => {
    expect(listCodingHistory(context(), { ...deps, codingHistory: undefined }).status).toBe(404);
    expect(readCodingHistory(context("{}", "unknown"), deps).status).toBe(404);
    expect(readCodingHistory({ ...context(), params: {} }, deps).status).toBe(404);
    expect((await updateCodingHistory({ ...context(), params: {} }, deps)).status).toBe(404);
  });

  it("uses the earlier page cursor and records only counts under the read correlation", () => {
    const sink = createBufferedServerLogSink();
    const loggingDeps = withHistory(deps, "operator", sink);
    const saved = store.codingHistory;
    if (saved === undefined) throw new Error("Missing history store.");
    saved.bindRun(id, "paging-run");
    for (let index = 0; index < 201; index += 1) {
      saved.append(id, "paging-run", `m-${String(index)}`, "user", `saved note ${String(index)}`);
    }

    expect(listCodingHistory(context(), loggingDeps).status).toBe(200);
    const recent = loggingDeps.codingHistory?.detail(id, "recent-history");
    if (recent?.before === undefined) throw new Error("Missing earlier page cursor.");
    const read = context();
    read.url.searchParams.set("before", recent.before);
    expect(readCodingHistory(read, loggingDeps)).toMatchObject({
      status: 200,
      body: { truncated: false, messages: [expect.objectContaining({ content: "saved note 0" })] },
    });

    const lines = sink.events
      .filter((event) => event.correlationId === "history-route-test")
      .map(formatActivityLogProofLine);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ taskCount: 1 });
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({
      earlierPage: true,
      messageCount: 1,
      completeness: "complete",
      loss: "none",
    });
    expect(lines.join("\n")).not.toContain("saved note");
    expect(lines.join("\n")).not.toContain(recent.before);
  });

  it("logs each history refusal under the request's correlation id with a closed kind", async () => {
    const sink = createBufferedServerLogSink();
    const loggingDeps = withHistory(deps, "operator", sink);
    const refusals = (): Record<string, unknown>[] =>
      sink.events
        .filter((event) => event.correlationId === "history-route-test")
        .map((event) => JSON.parse(formatActivityLogProofLine(event)) as Record<string, unknown>);

    expect(readCodingHistory(context("{}", "unknown"), loggingDeps).status).toBe(404);
    expect(
      await updateCodingHistory(context('{"title":"x"}', "unknown"), loggingDeps),
    ).toMatchObject({ status: 404 });
    executing.mockReturnValue(true);
    expect((await updateCodingHistory(context('{"status":"completed"}'), loggingDeps)).status).toBe(
      409,
    );
    expect((await updateCodingHistory(context('{"extra":true}'), loggingDeps)).status).toBe(400);

    expect(refusals().map((line) => [line.op, line.errorKind])).toEqual([
      ["coding-runtime.history", "unavailable"],
      ["coding-runtime.history", "unavailable"],
      ["coding-runtime.history", "conflict"],
      ["coding-runtime.history", "invalid-request"],
    ]);
  });

  it("writes no history line for a caller that is not paired yet (#4068 W9)", async () => {
    const sink = createBufferedServerLogSink();
    const loggingDeps = withHistory(deps, "operator", sink);
    expect(listCodingHistory(context("{}", id, false), loggingDeps).status).toBe(404);
    expect(readCodingHistory(context("{}", id, false), loggingDeps).status).toBe(404);
    expect(
      (await updateCodingHistory(context('{"title":"x"}', id, false), loggingDeps)).status,
    ).toBe(404);
    expect(sink.events.filter((event) => event.op === "coding-runtime.history")).toEqual([]);
  });

  it("renames, completes and reopens the durable task", async () => {
    for (const patch of [{ title: "New title" }, { status: "completed" }, { status: "active" }]) {
      const result = await updateCodingHistory(context(JSON.stringify(patch)), deps);
      expect(result).toMatchObject({ status: 200, body: { task: { id, ...patch } } });
      expect(history.detail(id, "verify")?.task).toMatchObject(patch);
    }
  });

  it("closes the note of one ended run on its own and logs which run", async () => {
    const sink = createBufferedServerLogSink();
    const loggingDeps = withHistory(deps, "operator", sink);
    const saved = store.codingHistory;
    if (saved === undefined) throw new Error("this test needs the stored history");
    const update = vi.spyOn(saved, "update");
    const body = (patch: object): RouteContext => context(JSON.stringify(patch));

    for (const refused of [
      { closedRunNote: "run-1", title: "New title" },
      { closedRunNote: "run-1", status: "completed" },
      { closedRunNote: "" },
      { closedRunNote: "../run" },
      { closedRunNote: 3 },
      { closedRunNote: null },
    ])
      expect((await updateCodingHistory(body(refused), loggingDeps)).status).toBe(400);
    expect(update).not.toHaveBeenCalled();

    // A run that works does not hold the note of an ended one.
    executing.mockReturnValue(true);
    expect((await updateCodingHistory(body({ closedRunNote: "run-1" }), loggingDeps)).status).toBe(
      200,
    );
    expect(update).toHaveBeenCalledExactlyOnceWith(id, { closedRunNote: "run-1" });
    const lines = sink.events
      .map((event) => JSON.parse(formatActivityLogProofLine(event)) as Record<string, unknown>)
      .filter((line) => line.noteClosed === true);
    expect(lines).toMatchObject([
      { op: "coding-runtime.history", correlationId: "history-route-test", runId: "run-1" },
    ]);
  });

  it("completes a task whose latest run was interrupted", async () => {
    executing.mockReturnValue(false);
    expect(await updateCodingHistory(context('{"status":"completed"}'), deps)).toMatchObject({
      status: 200,
      body: { task: { id, status: "completed" } },
    });
  });

  it("blocks completion while execution is live without blocking a rename", async () => {
    executing.mockReturnValue(true);
    expect(await updateCodingHistory(context('{"status":"completed"}'), deps)).toMatchObject({
      status: 409,
      body: { error: { code: "ACTIVE_RUN_CONFLICT" } },
    });
    expect(history.detail(id, "verify")?.task.status).toBe("active");
    expect((await updateCodingHistory(context('{"title":"Still running"}'), deps)).status).toBe(
      200,
    );
  });

  it("completes an idle task while an unrelated Workbench run is executing", async () => {
    executing.mockReturnValue(true);
    const taskDeps = { ...deps, codingHistoryCompletionBlocked: (): boolean => false };

    expect(await updateCodingHistory(context('{"status":"completed"}'), taskDeps)).toMatchObject({
      status: 200,
      body: { task: { id, status: "completed" } },
    });
  });

  it("checks a task claim acquired while the completion request is reading its body", async () => {
    const admission = createCodingRunAdmission();
    const taskDeps = {
      ...deps,
      codingHistoryCompletionBlocked: (taskId: string): boolean =>
        admission.owner(taskId) !== undefined,
    };
    const completing = updateCodingHistory(context('{"status":"completed"}'), taskDeps);
    const release = admission.claim(id, "secondary-starting-run");
    if (release === undefined) throw new Error("Missing task admission");
    try {
      expect(await completing).toMatchObject({
        status: 409,
        body: { error: { code: "ACTIVE_RUN_CONFLICT" } },
      });
      expect(history.detail(id, "verify")?.task.status).toBe("active");
    } finally {
      release();
    }
    expect(await updateCodingHistory(context('{"status":"completed"}'), taskDeps)).toMatchObject({
      status: 200,
    });
  });

  it.each([
    "{}",
    "[]",
    "null",
    "42",
    "{",
    '{"title":" "}',
    '{"title":3}',
    '{"status":"deleted"}',
    '{"extra":true}',
    JSON.stringify({ title: "x".repeat(101) }),
  ])("rejects invalid patches without changing stored history: %s", async (body) => {
    expect((await updateCodingHistory(context(body), deps)).status).toBe(400);
    expect(history.detail(id, "verify")?.task).toMatchObject({
      title: "Generate tests",
      status: "active",
    });
  });

  it("enforces the request size boundary and accepts the maximum title length", async () => {
    expect(
      (await updateCodingHistory(context(JSON.stringify({ title: "x".repeat(4097) })), deps))
        .status,
    ).toBe(413);
    expect(
      (await updateCodingHistory(context(JSON.stringify({ title: "x".repeat(100) })), deps)).status,
    ).toBe(200);
  });
});

describe("live private input is a current native history projection", () => {
  function heldInput(): {
    owner: import("../store/codingHistory.js").CodingHistoryStore;
    turn: { readonly chatId: string; readonly userMessageId: string; readonly turnRef: string };
    privateState: import("../../../../tests/support/jira-private-custody-fixture.js").PrivateJiraCustodyFixture;
    binding: JiraHumanInputBinding;
    view: import("@oscharko-dev/keiko-contracts/runtime/atlassian-connectors").JiraHumanInputView;
    pending: PendingCodingJiraInput;
    responseMessage: () => import("@oscharko-dev/keiko-contracts/bff-wire").ChatMessage | undefined;
    release: () => void;
  } {
    const owner = store.codingHistory;
    if (owner === undefined) throw new TypeError("Missing native history");
    const principal = sha256Hex("operator");
    owner.begin({
      conversationId: id,
      projectPath: root,
      title: "Private input",
      modelId: "coding",
      workspaceId: "ws-one",
      taskId: "task-one",
      branch: "feature/tests",
      operatorDigest: principal,
      runId: "private-history-run",
      intent: "Use Jira",
    });
    owner.bindNativeTurn("private-history-run", "msg_private_history", "Use Jira");
    const turn = owner.nativeTurn("private-history-run");
    if (turn === undefined) throw new TypeError("Missing native turn");
    const privateState = privateJiraCustodyFixture("jira.login", principal);
    const args = { expectedActorKey: "actor-key" };
    const binding: JiraHumanInputBinding = {
      ...privateState.binding,
      context: {
        kind: "coding",
        taskId: "task-one",
        runId: "private-history-run",
        callId: "mcp-private-history",
      },
      authority: { runId: "private-history-run", envelopeDigest: "d".repeat(64) },
      argumentsDigest: sha256Hex(canonicalise(args)),
    };
    const view = privateState.inputs.prepare(binding);
    const transcript = owner.nativeToolTranscript("private-history-run", turn);
    const contract = jiraOperationForTool("jira.login");
    if (contract === undefined) throw new TypeError("Missing login contract");
    const started = {
      kind: "started" as const,
      call: { id: binding.context.callId, name: "jira_login", arguments: args },
      operationBinding: contract.binding,
      nativeArgumentsDigest: binding.argumentsDigest,
    };
    transcript.humanInput(started, view, "history-route-test");
    let active = true;
    const pending: PendingCodingJiraInput = {
      binding,
      argumentsValue: args,
      requestId: view.requestId,
      selection: undefined,
      current: () =>
        active && owner.nativeTurn("private-history-run")?.userMessageId === turn.userMessageId,
      publish: (next) => {
        transcript.humanInput(started, next, "history-route-test");
      },
      release: () => undefined,
    };
    Object.assign(deps, {
      store,
      serverPrincipal: () => "operator",
      atlassianConnectorCredentials: { custody: privateState.custody },
      codingJiraInputContext: (selected: JiraHumanInputBinding, requestId: string) =>
        currentCodingJiraInput(pending, selected, requestId),
    });
    const responseMessage = ():
      import("@oscharko-dev/keiko-contracts/bff-wire").ChatMessage | undefined => {
      const result = readCodingHistory(context(), deps);
      expect(result.status).toBe(200);
      const detail = result.body as CodingHistoryDetail;
      return detail.messages.find((message) => message.id === turn.userMessageId);
    };
    return {
      owner,
      turn,
      privateState,
      binding,
      view,
      pending,
      responseMessage,
      release: (): void => {
        active = false;
      },
    };
  }

  it("reloads the held current form without persisting pending on an ordinary history row", () => {
    const f = heldInput();
    expect(f.responseMessage()).toMatchObject({
      turnState: "pending",
      toolTranscript: {
        exchanges: [{ call: { id: "mcp-private-history" }, humanInput: f.view }],
      },
    });
    expect(f.responseMessage()?.turnState).toBe("pending");
    expect(history.detail(id, "history-route-test")?.messages[0]?.turnState).toBeUndefined();
    const ready = f.privateState.inputs.submit(f.view.requestId, f.binding, f.view.revision, {
      password: "synthetic-private-history-secret",
    });
    f.pending.publish(ready);
    expect(f.responseMessage()?.turnState).toBe("pending");
    expect(JSON.stringify(f.responseMessage())).not.toContain("synthetic-private-history-secret");
    f.release();
    expect(f.responseMessage()?.turnState).toBeUndefined();
  });

  it.each(["cancelled", "expired", "consumed", "new-turn", "lost-owner"] as const)(
    "does not reactivate an input from retained history after %s",
    (reason) => {
      const f = heldInput();
      if (reason === "cancelled") {
        const cancelled = f.privateState.inputs.cancel(f.view.requestId, f.binding);
        if (cancelled === undefined) throw new TypeError("Missing cancelled input");
        f.pending.publish(cancelled);
      }
      if (reason === "expired") f.privateState.advance(60_001);
      if (reason === "consumed") {
        const ready = f.privateState.inputs.submit(f.view.requestId, f.binding, f.view.revision, {
          password: "synthetic-private-history-secret",
        });
        f.pending.publish(ready);
        f.privateState.privateInputs.claim(f.view.requestId, f.binding, ready.revision);
      }
      if (reason === "new-turn")
        f.owner.bindNativeTurn("private-history-run", "msg_next_history", "Another request");
      if (reason === "lost-owner") Object.assign(deps, { codingJiraInputContext: undefined });
      expect(f.responseMessage()?.turnState).toBeUndefined();
    },
  );
  it("withholds pending when retained call arguments disagree with the actual held input", () => {
    const f = heldInput();
    const detail = history.detail(id, "history-route-test");
    if (detail === undefined) throw new TypeError("Missing current detail");
    vi.spyOn(history, "detail").mockReturnValue({
      ...detail,
      messages: detail.messages.map((message) => {
        if (message.id !== f.turn.userMessageId || message.toolTranscript === undefined)
          return message;
        return {
          ...message,
          toolTranscript: {
            ...message.toolTranscript,
            exchanges: message.toolTranscript.exchanges.map((exchange) => ({
              ...exchange,
              call: { ...exchange.call, arguments: { expectedActorKey: "different-actor" } },
            })),
          },
        };
      }),
    });
    expect(f.responseMessage()?.turnState).toBeUndefined();
  });
});

describe("history request response-shape isolation", () => {
  it.each([200, 400, 413, 99999])(
    "validates caller status %i instead of echoing it",
    async (status) => {
      const body = { error: { code: "CALLER_CONTROLLED" } };
      const update = vi.spyOn(history, "update");
      const result = await updateCodingHistory(context(JSON.stringify({ status, body })), deps);
      expect(result).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
      expect(result.body).not.toEqual(body);
      expect(update).not.toHaveBeenCalled();
    },
  );
});

describe("paired coding history export", () => {
  const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";

  function exportContext(format: string | undefined, taskId = id, paired = true): RouteContext {
    const query = format === undefined ? "" : `?format=${encodeURIComponent(format)}`;
    return {
      ...context("", taskId, paired),
      url: new URL(`http://localhost/api/coding-workbench/history/${taskId}/export${query}`),
    };
  }

  function seed(): void {
    const history = store.codingHistory;
    if (history === undefined) throw new Error("Missing history fixture");
    history.bindRun(id, runId);
    history.append(id, runId, "intent", "user", `Rotate ${CONFIGURED_KEY} in ${root}/config.json`);
    history.append(
      id,
      runId,
      "answer",
      "assistant",
      `Done. Look at ${root}/src/a.ts and /Users/alice/.ssh/config now. Key sk-abcdefghijklmnopqrstuvwxyz012345.`,
    );
  }

  function exported(
    format?: string,
    routeDeps = deps,
  ): {
    readonly status: number;
    readonly body: Record<string, unknown>;
    readonly headers?: Readonly<Record<string, string | readonly string[]>> | undefined;
  } {
    const result = exportCodingHistory(exportContext(format), routeDeps);
    return { ...result, body: result.body as Record<string, unknown> };
  }

  it("answers unpaired callers and unknown tasks exactly like an unavailable task", () => {
    const detail = store.codingHistory ? vi.spyOn(store.codingHistory, "detailReader") : undefined;
    const unpaired = exportCodingHistory(exportContext("json", id, false), deps);
    const unknown = exportCodingHistory(exportContext("json", "unknown"), deps);
    const noRuntime = exportCodingHistory(exportContext("json"), {
      ...deps,
      codingHistory: undefined,
    });
    expect([unpaired.status, unknown.status, noRuntime.status]).toEqual([404, 404, 404]);
    expect(new Set([unpaired, unknown, noRuntime].map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(detail).toHaveBeenCalledTimes(1);
  });

  it("never exports another operator's task", () => {
    seed();
    const differentOperator = withHistory(deps, "different-operator");
    expect(exported("json", differentOperator).status).toBe(404);
  });

  it("returns the versioned JSON file with redacted text and the build's version facts", () => {
    seed();
    const result = exported();
    expect(result.status).toBe(200);
    expect(result.headers).toEqual({ "Cache-Control": "no-store" });
    expect(result.body).toMatchObject({
      format: "json",
      mediaType: "application/json",
      messageCount: 2,
      truncated: false,
    });
    const content = String(result.body.content);
    expect(result.body.byteCount).toBe(Buffer.byteLength(content));
    expect(String(result.body.fileName)).toMatch(/^keiko-coding-task-.+\.json$/u);
    const document = JSON.parse(content) as CodingTaskExportDocument;
    expect(document).toMatchObject({
      schema: "keiko-coding-task-export",
      schemaVersion: CODING_TASK_EXPORT_SCHEMA_VERSION,
      generator: {
        keikoVersion: SDK_VERSION,
        opencodeRuntimePinnedVersion: OPENCODE_PINNED_VERSION,
      },
      task: { id, title: "Generate tests", branch: "feature/tests", runIds: [runId] },
    });
    expect(document.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(document.messages[0]?.text).toBe("Rotate [REDACTED] in config.json");
    expect(document.messages[1]?.text).toContain("Done. Look at src/a.ts and [REDACTED_PATH]");
    for (const leaked of [CONFIGURED_KEY, "sk-abcdefghijklmnop", "alice", root, "projectPath"]) {
      expect(content).not.toContain(leaked);
    }
  });

  it("returns the Markdown rendering on request", () => {
    seed();
    const result = exported("markdown");
    expect(result.body).toMatchObject({ format: "markdown", mediaType: "text/markdown" });
    expect(String(result.body.fileName)).toMatch(/\.md$/u);
    const content = String(result.body.content);
    expect(content).toContain("# Keiko coding task export");
    expect(content).not.toContain(CONFIGURED_KEY);
    expect(content).not.toContain(root);
  });

  it("refuses an unknown format before reading any history", () => {
    const detail = store.codingHistory ? vi.spyOn(store.codingHistory, "detailReader") : undefined;
    expect(exported("docx")).toMatchObject({
      status: 400,
      body: { error: { code: "INVALID_REQUEST", correlationId: "history-route-test" } },
    });
    expect(detail).not.toHaveBeenCalled();
  });

  it("turns an unexpected storage failure into an opaque, correlated 500", () => {
    seed();
    if (store.codingHistory === undefined) throw new Error("Missing history fixture");
    vi.spyOn(store.codingHistory, "detailReader").mockImplementation(() => {
      throw new Error(`database said no at ${root}`);
    });
    const result = exported("json");
    expect(result).toMatchObject({
      status: 500,
      body: { error: { code: "INTERNAL", correlationId: "history-route-test" } },
    });
    expect(JSON.stringify(result.body)).not.toContain(root);
  });

  it("records the request, its outcome and the counts under the request's correlation", () => {
    seed();
    const sink = createBufferedServerLogSink();
    const loggingDeps = withHistory(deps, "operator", sink);
    expect(exported("markdown", loggingDeps).status).toBe(200);
    expect(exported("docx", loggingDeps).status).toBe(400);
    const lines = sink.events.map((event) =>
      expectActivityLogProof(
        "coding-runtime.history.export.emitted-line",
        formatActivityLogProofLine(event),
      ),
    );
    expect(lines.map((line) => [line.correlationId, line.event, line.format, line.reason])).toEqual(
      [
        ["history-route-test", "requested", "markdown", undefined],
        ["history-route-test", "completed", "markdown", undefined],
        ["history-route-test", "requested", undefined, undefined],
        ["history-route-test", "refused", undefined, "invalid-format"],
      ],
    );
    expect(lines[1]).toMatchObject({
      conversationId: id,
      messageCount: 2,
      redactedMessageCount: 2,
      omittedMessageCount: 0,
    });
    const logged = JSON.stringify(sink.events);
    for (const body of [CONFIGURED_KEY, "Generate tests", "alice", root]) {
      expect(logged).not.toContain(body);
    }
  });
});

describe("paired coding history import", () => {
  const runId = "c5a98719-8123-4e81-b1da-b98ffdeafc67";
  const workspace = {
    instance: {
      repositoryRoot: "",
      workspaceId: "ws-import",
      taskId: "task-import",
      taskBranch: "feature/imported",
    },
  };
  let importDeps: UiHandlerDeps;

  beforeEach(() => {
    workspace.instance.repositoryRoot = root;
    importDeps = {
      ...deps,
      workspaceLifecycle: { getActive: () => workspace },
    } as unknown as UiHandlerDeps;
  });

  function importContext(body: string, paired = true): RouteContext {
    return {
      ...context(body, id, paired),
      url: new URL("http://localhost/api/coding-workbench/history/import"),
    };
  }

  function exportedFile(): string {
    const history = store.codingHistory;
    if (history === undefined) throw new Error("Missing history fixture");
    history.bindRun(id, runId);
    history.append(id, runId, "intent", "user", "Generate the parser tests");
    history.append(id, runId, "answer", "assistant", `Done with ${CONFIGURED_KEY}.`);
    const result = exportCodingHistory(
      {
        ...context("", id),
        url: new URL(`http://localhost/api/coding-workbench/history/${id}/export?format=json`),
      },
      deps,
    );
    return String((result.body as Record<string, unknown>).content);
  }

  function taskCount(): number {
    return history.list("operator").length;
  }

  it("mounts the import on the production route table ahead of the task routes", () => {
    expect(matchRoute("POST", "/api/coding-workbench/history/import")).toMatchObject({
      definition: { method: "POST", handler: importCodingHistory },
    });
  });

  it("answers an unpaired caller like an unavailable history and stores nothing", async () => {
    const before = taskCount();
    const unpaired = await importCodingHistory(importContext(exportedFile(), false), importDeps);
    const noRuntime = await importCodingHistory(importContext(exportedFile()), {
      ...importDeps,
      codingHistory: undefined,
    });
    const unknown = readCodingHistory(context("{}", "unknown"), deps);
    expect([unpaired.status, noRuntime.status]).toEqual([404, 404]);
    expect(JSON.stringify(unpaired.body)).toBe(JSON.stringify(unknown.body));
    expect(JSON.stringify(noRuntime.body)).toBe(JSON.stringify(unknown.body));
    expect(taskCount()).toBe(before);
  });

  it("refuses with 409 when there is no workspace whose identity is proven", async () => {
    const file = exportedFile();
    const proofFailure = new TaskWorkspaceError("IDENTITY_PROOF_FAILED", "proof failed");
    for (const lifecycle of [
      undefined,
      { getActive: (): undefined => undefined },
      {
        getActive: (): never => {
          throw proofFailure;
        },
      },
    ]) {
      const result = await importCodingHistory(importContext(file), {
        ...deps,
        workspaceLifecycle: lifecycle,
      } as unknown as UiHandlerDeps);
      expect(result).toMatchObject({
        status: 409,
        body: { error: { code: "CODING_HISTORY_IMPORT_NO_WORKSPACE" } },
      });
    }
    expect(taskCount()).toBe(1);
  });

  it("does not hide an unexpected workspace failure", async () => {
    const failing = {
      ...deps,
      workspaceLifecycle: {
        getActive: () => {
          throw new Error("lifecycle broke");
        },
      },
    } as unknown as UiHandlerDeps;
    await expect(importCodingHistory(importContext("{}"), failing)).rejects.toThrow(
      "lifecycle broke",
    );
  });

  it("stores an exported task as a new imported task in the active workspace", async () => {
    const result = await importCodingHistory(importContext(exportedFile()), importDeps);
    expect(result.status).toBe(201);
    expect(result.headers).toEqual({ "Cache-Control": "no-store" });
    const body = result.body as CodingTaskImportResponse;
    expect(body).toMatchObject({
      source: "keiko-task-export",
      messageCount: 2,
      omittedMessageCount: 0,
      skippedMessageCount: 0,
      task: { title: "Generate tests", origin: "imported", status: "active" },
    });
    expect(body.task.id).not.toBe(id);
    const detail = history.detail(body.task.id, "verify");
    expect(detail?.task).toMatchObject({ branch: "feature/imported", origin: "imported" });
    expect(detail?.messages.map((message) => [message.role, message.content])).toEqual([
      ["user", "Generate the parser tests"],
      ["assistant", "Done with [REDACTED]."],
    ]);
    expect(body.task.projectPath).toBe(root);
  });

  it.each([
    ["not JSON", "{", 400, "CODING_HISTORY_IMPORT_INVALID"],
    ["another document", '{"kind":"unrelated"}', 400, "CODING_HISTORY_IMPORT_INVALID"],
    [
      "a newer export",
      JSON.stringify({
        schema: "keiko-coding-task-export",
        schemaVersion: CODING_TASK_EXPORT_SCHEMA_VERSION + 1,
      }),
      400,
      "CODING_HISTORY_IMPORT_UNSUPPORTED_VERSION",
    ],
    [
      "a transcript without text",
      JSON.stringify({ info: { title: "t" }, messages: [] }),
      400,
      "CODING_HISTORY_IMPORT_EMPTY",
    ],
  ])("refuses %s without storing a task", async (_name, file, status, code) => {
    const result = await importCodingHistory(importContext(file), importDeps);
    expect(result).toMatchObject({
      status,
      body: { error: { code, correlationId: "history-route-test" } },
    });
    expect(taskCount()).toBe(1);
  });

  it("refuses a file above the import bound with 413", async () => {
    const result = await importCodingHistory(
      importContext("x".repeat(CODING_TASK_IMPORT_MAX_BYTES + 1)),
      importDeps,
    );
    expect(result).toMatchObject({
      status: 413,
      body: { error: { code: "CODING_HISTORY_IMPORT_TOO_LARGE" } },
    });
    expect(taskCount()).toBe(1);
  });

  it("records the import under the request's correlation without any file content", async () => {
    const file = JSON.stringify({
      info: { title: "Generate tests" },
      messages: [
        {
          info: { role: "user", time: { created: 1 } },
          parts: [{ type: "text", text: "parser tests" }],
        },
        {
          info: { role: "assistant", time: { created: 2 } },
          parts: [{ type: "text", text: `Rotated ${CONFIGURED_KEY} in ${root}/a.ts` }],
        },
      ],
    });
    const sink = createBufferedServerLogSink();
    const loggingDeps = withHistory(importDeps, "operator", sink);
    expect((await importCodingHistory(importContext(file), loggingDeps)).status).toBe(201);
    expect((await importCodingHistory(importContext("{"), loggingDeps)).status).toBe(400);
    const lines = sink.events.map((event) =>
      expectActivityLogProof(
        "coding-runtime.history.import.emitted-line",
        formatActivityLogProofLine(event),
      ),
    );
    expect(lines.map((line) => [line.correlationId, line.event, line.source, line.reason])).toEqual(
      [
        ["history-route-test", "requested", undefined, undefined],
        ["history-route-test", "completed", "opencode-session", undefined],
        ["history-route-test", "requested", undefined, undefined],
        ["history-route-test", "refused", undefined, "invalid-document"],
      ],
    );
    expect(lines[1]).toMatchObject({ messageCount: 2, redactedMessageCount: 1 });
    const logged = JSON.stringify(sink.events);
    for (const content of [CONFIGURED_KEY, "Generate tests", "parser tests", root]) {
      expect(logged).not.toContain(content);
    }
  });
});
