import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitEnv } from "@oscharko-dev/keiko-git";
import { PULL_CONFLICT_FILES_MAX } from "./gitDelivery/syncPullRecovery.js";
import { CHAT_GIT_DESTINATION_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { CODING_RUNTIME_GIT_MAX_STAGE_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-git";
import * as chatGitWritePlans from "./gitDelivery/chatGitWritePlans.js";
import * as gitDeliveryExecution from "./gitDelivery/execution.js";
import type {
  ChatToolWriteApprovalView,
  CodingWorkbenchMode,
  KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import {
  createDefaultChatCapability,
  createGatewayToolCatalogBridge,
  parseGatewayConfig,
  toolCallingConfigurationFingerprint,
  type GatewayCallRequest,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  createInMemoryWorkspaceIndexStore,
  createWorkspaceIndex,
  type WorkspaceIndex,
} from "@oscharko-dev/keiko-workspace";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import { createChatToolTurn, type ChatToolTurnPort } from "./chat-tool-runtime.js";
import { ConversationModelNotReadyError } from "./conversation-readiness-admission.js";
import { admitConnectedFolderToolSource } from "./grounded-qa.js";
import {
  createGroundedSynthesisAttemptAdmission,
  createGroundedSynthesisCallBudget,
} from "./grounded-answer.js";
import {
  callGroundedSynthesisModel,
  GROUNDED_FOLDER_TOOL_TURN_GUIDANCE,
  GROUNDED_TOOL_TURN_GUIDANCE,
  groundedToolTurnGuidance,
} from "./grounded-plural-synthesis.js";
import {
  GROUNDED_FILE_CITATION_CLAUSE,
  GROUNDED_FOLDER_CITATION_CLAUSE,
  GROUNDED_GIT_RESULT_RULE,
  GROUNDED_SYSTEM_PROMPT,
} from "./grounded-prompt.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import type { ChatMessage } from "./store/index.js";
import { handleDecideChatWriteApproval } from "./atlassian/chatWriteApprovalRoutes.js";
import { mockRequest, mockResponse } from "./_support.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { isolateGitConfiguration } from "./gitDelivery/gitFixtureConfiguration.test-support.js";

const MODEL = "folder-chat-model";
const SELECTED = "folder.files.turn-selected";
const FACT = "Der Kostenrahmen liegt bei 120000 Euro.";
const POD = "folder-turn-pod" as KnowledgeCapsuleId;

const cleanup: (() => Promise<void> | void)[] = [];
let sink: BufferedServerLogSink;
beforeEach(() => {
  sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  resetServerLogger();
  vi.restoreAllMocks();
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function folder(): string {
  const root = tempDir("keiko-folder-turn-src-");
  const files: Record<string, string> = {
    // No trailing newline: the file has exactly three lines.
    "docs/budget.txt": `Planung\n${FACT}\nEnde`,
    "docs/plan.md": "# Plan\n\nStart ist im Maerz.\n",
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

/** The setup placeholder of a model whose window nobody declared: not a window to plan with. */
const ASSUMED_WINDOW = {
  contextWindow: 4096,
  maxOutputTokens: 4096,
  contextWindowAssumed: true,
};

function configure(deps: UiHandlerDeps, toolCalling: boolean, assumedWindow = false): void {
  const provider = {
    modelId: MODEL,
    baseUrl: "https://model.example.invalid/v1",
    apiKey: "synthetic-unused",
    timeoutMs: 5000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  };
  deps.gatewayConfig?.set(
    parseGatewayConfig({
      providers: [provider],
      capabilities: [
        {
          ...createDefaultChatCapability(MODEL),
          maxOutputTokens: 1024,
          contextWindow: 16_384,
          ...(assumedWindow ? ASSUMED_WINDOW : {}),
          toolCalling,
          toolCallingVerification: {
            status: toolCalling ? "verified" : "unsupported",
            checkedAt: new Date().toISOString(),
            probe: "gateway-tool-calling-v1",
            configurationFingerprint: toolCallingConfigurationFingerprint(provider),
          },
        },
      ],
    }),
    true,
  );
}

interface Fixture {
  readonly deps: UiHandlerDeps;
  readonly root: string;
  readonly chatId: string;
  readonly diagnostics: ServerDiagnosticRecord[];
  readonly accept: (key: string) => ChatMessage;
  /** The call the grounded route makes: the folder admission is supplied, as in production. */
  readonly createTurn: (key: string) => Promise<ChatToolTurnPort | undefined>;
  readonly admissions: () => number;
}

function fixture(
  options: {
    readonly toolCalling?: boolean;
    readonly assumedWindow?: boolean;
    readonly message?: string;
  } = {},
): Fixture {
  const runtimeDir = tempDir("keiko-folder-turn-state-");
  const root = folder();
  const diagnostics: ServerDiagnosticRecord[] = [];
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(runtimeDir, "evidence"),
    uiDbPath: join(runtimeDir, "runtime-ui.db"),
    // Production passes the process environment; the Git push preparation resolves `git` on PATH.
    env: { KEIKO_STATE_DIR: runtimeDir, PATH: process.env.PATH },
    diagnostics: { record: (record) => diagnostics.push(record) },
  });
  cleanup.push(async () => {
    await deps.dispose?.();
  });
  configure(deps, options.toolCalling ?? true, options.assumedWindow ?? false);
  const project = deps.store.createProject(root);
  const chat = deps.store.updateChat(deps.store.createChat(project.path, "Folder", MODEL).id, {
    connectedScopes: [{ kind: "workspace-root", root, relativePaths: [], connectedAtMs: 1 }],
  });
  let admissions = 0;
  const accept: Fixture["accept"] = (key) => {
    const accepted = deps.store.admitChatTurn(key, {
      chatId: chat.id,
      role: "user",
      content: options.message ?? "What does the folder say about the budget?",
      timestamp: Date.now(),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    if (accepted.kind !== "admitted") throw new Error("Expected an accepted human turn");
    return accepted.userMessage;
  };
  return {
    deps,
    root,
    chatId: chat.id,
    diagnostics,
    accept,
    admissions: () => admissions,
    createTurn: (key) =>
      createChatToolTurn(deps, MODEL, accept(key), new AbortController().signal, key, {
        connectedFolder: () => {
          admissions += 1;
          const current = deps.store.findChatById(chat.id);
          if (current === undefined) throw new Error("Expected the Chat.");
          return admitConnectedFolderToolSource(current, deps, undefined, key);
        },
      }),
  };
}

function response(count: number): NormalizedResponse {
  return {
    modelId: MODEL,
    content: "The budget is 120000 Euro.",
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: `folder-response-${String(count)}`,
      promptTokens: 100,
      completionTokens: 10,
      latencyMs: 1,
      costClass: "low",
    },
  };
}

/** Calls the folder tool once with `args`, then answers; `beforeCall` runs before the tool call. */
function model(
  calls: GatewayCallRequest[],
  args: Record<string, string | number>,
  beforeCall: () => void = () => undefined,
): ModelPort {
  return {
    call: (request): Promise<NormalizedResponse> => {
      calls.push(request);
      const admission = request.attemptAdmission?.({
        promptTokens: 100,
        maxOutputTokens: 100,
      });
      const answer = response(calls.length);
      admission?.settle(answer.usage, true, "observed");
      if (calls.length > 1) return Promise.resolve(answer);
      if (request.toolCatalog?.kind !== "bound") throw new Error("Expected a bound tool catalog");
      const entry = request.toolCatalog.projection.tools.find(
        (tool) => tool.toolRef.canonicalId === "keiko.folder.files",
      );
      if (entry === undefined) throw new Error("Expected the folder tool");
      expect(request.toolCatalog.projection.tools.map((tool) => tool.alias).sort()).toEqual([
        "folder_files",
        "git_write",
      ]);
      expect(entry.alias).toBe("folder_files");
      const bridge = createGatewayToolCatalogBridge({ ...request, stream: false }, Date.now);
      beforeCall();
      return Promise.resolve({
        ...answer,
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          bridge.bind({
            id: "folder-call",
            name: entry.alias,
            arguments: args,
          }),
        ],
      });
    },
  };
}

/** Calls the folder tool once per entry of `rounds`, one call a round, then answers. */
function modelInRounds(
  calls: GatewayCallRequest[],
  rounds: readonly Record<string, string | number>[],
): ModelPort {
  return {
    call: (request): Promise<NormalizedResponse> => {
      calls.push(request);
      const admission = request.attemptAdmission?.({
        promptTokens: 100,
        maxOutputTokens: 100,
      });
      const answer = response(calls.length);
      admission?.settle(answer.usage, true, "observed");
      const args = rounds[calls.length - 1];
      if (args === undefined) return Promise.resolve(answer);
      const bridge = createGatewayToolCatalogBridge({ ...request, stream: false }, Date.now);
      return Promise.resolve({
        ...answer,
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          bridge.bind({
            id: `folder-call-${String(calls.length)}`,
            name: "folder_files",
            arguments: args,
          }),
        ],
      });
    },
  };
}

function toolMessages(request: GatewayCallRequest | undefined): string {
  return (request?.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => message.content)
    .join("\n");
}

function systemMessages(request: GatewayCallRequest | undefined): string {
  return (request?.messages ?? [])
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
}

function gitReadModel(calls: GatewayCallRequest[]): ModelPort {
  return {
    call: (request): Promise<NormalizedResponse> => {
      calls.push(request);
      const admission = request.attemptAdmission?.({
        promptTokens: 100,
        maxOutputTokens: 100,
      });
      const answer = response(calls.length);
      admission?.settle(answer.usage, true, "observed");
      if (calls.length > 1) return Promise.resolve(answer);
      if (request.toolCatalog?.kind !== "bound") throw new Error("Expected a bound tool catalog");
      expect(request.toolCatalog.projection.tools.map((tool) => tool.alias).sort()).toEqual([
        "folder_files",
        "git_read",
        "git_write",
      ]);
      const bridge = createGatewayToolCatalogBridge({ ...request, stream: false }, Date.now);
      return Promise.resolve({
        ...answer,
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          bridge.bind({
            id: "git-status",
            name: "git_read",
            arguments: { view: "status" },
          }),
        ],
      });
    },
  };
}

type IndexOperation = "git.stage" | "git.unstage";
type IndexSelection = boolean | readonly string[];

function gitIndexModel(operation: IndexOperation, selection: IndexSelection = false): ModelPort {
  return gitWriteModel(
    selection === true
      ? { operation, all: true }
      : { operation, paths: selection === false ? ["docs/budget.txt"] : selection },
  );
}

/** Calls the Git write tool once with `args`, then answers. */
function gitWriteModel(args: Record<string, unknown>): ModelPort {
  let calls = 0;
  return {
    call: (request): Promise<NormalizedResponse> => {
      const admission = request.attemptAdmission?.({
        promptTokens: 100,
        maxOutputTokens: 100,
      });
      const answer = response(++calls);
      admission?.settle(answer.usage, true, "observed");
      if (calls > 1) return Promise.resolve(answer);
      if (request.toolCatalog?.kind !== "bound") throw new Error("Expected a bound tool catalog");
      const bridge = createGatewayToolCatalogBridge({ ...request, stream: false }, Date.now);
      return Promise.resolve({
        ...answer,
        content: "",
        finishReason: "tool_calls",
        toolCalls: [bridge.bind({ id: "repository-write", name: "git_write", arguments: args })],
      });
    },
  };
}

function indexPaths(root: string): string {
  return execFileSync("git", ["diff", "--cached", "--name-only"], {
    cwd: root,
    encoding: "utf8",
    env: gitEnv(),
  }).trim();
}

function pendingIndexApproval(
  turn: ChatToolTurnPort,
): Promise<Extract<ChatToolWriteApprovalView, { readonly kind: "mcp-chat-write" }>> {
  return new Promise((resolve) => {
    turn.onTranscript((message) => {
      const approval = message.toolTranscript?.exchanges.find(
        (exchange) => exchange.approval?.state === "pending",
      )?.approval;
      if (approval?.kind === "mcp-chat-write") resolve(approval);
    });
  });
}

async function approveIndex(
  f: Fixture,
  approval: ChatToolWriteApprovalView,
  choice: "approve" | "reject" = "approve",
  status = 200,
): Promise<void> {
  const decision = await handleDecideChatWriteApproval(
    {
      req: mockRequest({
        body: JSON.stringify({ decision: choice, actionDigest: approval.actionDigest }),
      }),
      res: mockResponse().res,
      params: { approvalId: approval.approvalId },
      url: new URL("http://127.0.0.1/api/desktop/chat"),
      correlationId: "repository-index-proof",
    },
    f.deps,
  );
  expect(decision.status).toBe(status);
}

function nativeIndexFixture(message: string, mode: CodingWorkbenchMode, staged: boolean): Fixture {
  const f = fixture({ message });
  f.deps.store.updateChat(f.chatId, { toolMode: mode });
  const git = { cwd: f.root, env: gitEnv() };
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], git);
  if (staged) execFileSync("git", ["add", "--", "docs/budget.txt"], git);
  return f;
}

function expectIndexEffect(f: Fixture, staged: boolean): void {
  expect(indexPaths(f.root)).toBe(staged ? "docs/budget.txt" : "");
  const status = execFileSync("git", ["status", "--porcelain", "--", "docs/budget.txt"], {
    cwd: f.root,
    env: gitEnv(),
    encoding: "utf8",
  });
  expect(status).toBe(staged ? "A  docs/budget.txt\n" : "?? docs/budget.txt\n");
  const event = sink.events.find((entry) => entry.op === "chat.git.write");
  expectActivityLogProof("chat.git.write.body-free", formatActivityLogProofLine(event ?? {}));
  expect(event?.extra).toMatchObject({ outcome: "completed", pathCount: 1 });
  expect(JSON.stringify(event)).not.toContain("docs/budget.txt");
}

function callIndexTurn(
  turn: ChatToolTurnPort,
  message: string,
  operation: IndexOperation,
  selection?: IndexSelection,
  signal = new AbortController().signal,
): ReturnType<ChatToolTurnPort["call"]> {
  return turn.call(
    turn.meter(gitIndexModel(operation, selection)),
    { modelId: MODEL, messages: [{ role: "user", content: message }] },
    signal,
  );
}

async function callIndex(
  f: Fixture,
  message: string,
  operation: IndexOperation,
  selection?: IndexSelection,
): Promise<void> {
  const turn = await f.createTurn("repository-index-proof");
  if (turn === undefined) throw new Error("Expected a repository turn");
  await callIndexTurn(turn, message, operation, selection);
}

async function startIndexApproval(
  f: Fixture,
  message: string,
  operation: IndexOperation,
  selection?: IndexSelection,
  signal?: AbortSignal,
): Promise<{
  readonly pending: Awaited<ReturnType<typeof pendingIndexApproval>>;
  readonly calling: ReturnType<ChatToolTurnPort["call"]>;
}> {
  const turn = await f.createTurn("repository-index-proof");
  if (turn === undefined) throw new Error("Expected a repository turn");
  const ready = pendingIndexApproval(turn);
  const calling = callIndexTurn(turn, message, operation, selection, signal);
  const pending = await Promise.race([
    ready,
    calling.then(() => {
      throw new Error("Git index turn ended before its approval was available");
    }),
  ]);
  return { pending, calling };
}

function expectIndexLog(outcome: "refused" | "approval-refused" | "failed"): void {
  const event = sink.events.filter((entry) => entry.op === "chat.git.write").at(-1);
  expectActivityLogProof("chat.git.write.body-free", formatActivityLogProofLine(event ?? {}));
  expect(event?.extra).toMatchObject({ outcome });
  expect(JSON.stringify(event)).not.toContain("docs/budget.txt");
  expect(JSON.stringify(event)).not.toContain("outside.txt");
}

function selections(): readonly Record<string, unknown>[] {
  return sink.events
    .filter((event) => event.op === SELECTED)
    .map((event) =>
      expectActivityLogProof("folder.files.turn-selected.line", formatActivityLogProofLine(event)),
    );
}

describe("turn selection for a Chat with a connected folder", () => {
  it("offers Git status through the ordinary turn for a connected repository", async () => {
    const f = fixture();
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
      cwd: f.root,
      env: gitEnv(),
    });
    const turn = await f.createTurn("connected-repository-git");
    if (turn === undefined) throw new Error("Expected a turn for the connected repository");
    const calls: GatewayCallRequest[] = [];
    await turn.call(
      turn.meter(gitReadModel(calls)),
      {
        modelId: MODEL,
        messages: [{ role: "user", content: "What is the working tree status?" }],
      },
      new AbortController().signal,
    );
    const native = execFileSync("git", ["status", "--porcelain", "--", "docs/budget.txt"], {
      cwd: f.root,
      encoding: "utf8",
      env: gitEnv(),
    });
    expect(native).toContain("?? docs/budget.txt");
    expect(toolMessages(calls[1])).toContain("docs/budget.txt");
    expect(toolMessages(calls[1])).toContain("untrusted-document-text");
    expect(turn.hasUsableObservation()).toBe(true);
    // "Name the closed outcome" made the lab's local model repeat that jargon to the person.
    expect(systemMessages(calls[0])).toContain("otherwise say plainly why it was not made");
    expect(systemMessages(calls[0])).not.toContain("closed outcome");
  });

  it.each([
    ["git.stage", "Stage", false],
    ["git.unstage", "Unstage", true],
  ] as const)(
    "asks for an exact approval before %s changes the index",
    async (operation, verb, staged) => {
      const message = `${verb} docs/budget.txt`;
      const f = nativeIndexFixture(message, "governed-assist", staged);
      const turn = await f.createTurn("repository-index-proof");
      if (turn === undefined) throw new Error("Expected a repository turn");
      const approvalReady = pendingIndexApproval(turn);
      const calling = turn.call(
        turn.meter(gitIndexModel(operation)),
        { modelId: MODEL, messages: [{ role: "user", content: message }] },
        new AbortController().signal,
      );
      const pending = await Promise.race([
        approvalReady,
        calling.then(() => {
          throw new Error("Git index turn ended before its approval was available");
        }),
      ]);
      expect(pending.gitWrite).toMatchObject({
        operation,
        pathCount: 1,
        paths: ["docs/budget.txt"],
      });
      expect(indexPaths(f.root)).toBe(staged ? "docs/budget.txt" : "");
      await approveIndex(f, pending);
      await calling;
      expectIndexEffect(f, !staged);
    },
  );

  it.each([
    ["git.stage", "Stage all", false],
    ["git.unstage", "Unstage all", true],
  ] as const)("keeps denied paths outside %s all", async (operation, message, staged) => {
    const f = nativeIndexFixture(message, "autonomous-delivery", staged);
    const git = { cwd: f.root, env: gitEnv() };
    writeFileSync(join(f.root, ".env"), "IGNORED=fixture\n");
    if (staged) execFileSync("git", ["add", "--", ".env", "docs/plan.md"], git);
    const turn = await f.createTurn("repository-index-proof");
    if (turn === undefined) throw new Error("Expected a repository turn");
    await turn.call(
      turn.meter(gitIndexModel(operation, true)),
      { modelId: MODEL, messages: [{ role: "user", content: message }] },
      new AbortController().signal,
    );
    expect(indexPaths(f.root).split("\n")).toEqual(
      staged ? [".env"] : ["docs/budget.txt", "docs/plan.md"],
    );
    expect(sink.events.find((event) => event.op === "chat.git.write")?.extra).toMatchObject({
      outcome: "completed",
      pathCount: 2,
    });
    // The model learns which files "all" took, so its next step does not rest on a guess; the
    // Activity Log line above stays path-free.
    const exchanges = f.deps.store
      .listMessages(f.chatId)
      .flatMap((entry) => [...(entry.toolTranscript?.exchanges ?? [])]);
    const data = exchanges.at(-1)?.result?.data as { readonly paths?: readonly string[] } | null;
    expect([...(data?.paths ?? [])].sort()).toEqual(["docs/budget.txt", "docs/plan.md"]);
    expect(
      JSON.stringify(sink.events.filter((event) => event.op === "chat.git.write")),
    ).not.toMatch(/budget\.txt|plan\.md/u);
  });

  it("takes a staged rename back whole when only its new name is asked for", async () => {
    const f = nativeIndexFixture("Unstage docs/forecast.txt", "autonomous-delivery", true);
    const git = { cwd: f.root, env: gitEnv() };
    const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
    execFileSync("git", [...author, "commit", "--quiet", "--message=base"], git);
    execFileSync("git", ["mv", "docs/budget.txt", "docs/forecast.txt"], git);
    const turn = await f.createTurn("repository-index-proof");
    if (turn === undefined) throw new Error("Expected a repository turn");
    await turn.call(
      turn.meter(gitIndexModel("git.unstage", ["docs/forecast.txt"])),
      { modelId: MODEL, messages: [{ role: "user", content: "Unstage docs/forecast.txt" }] },
      new AbortController().signal,
    );
    // A deletion left staged here is what the next commit would take (#3012).
    expect(indexPaths(f.root)).toBe("");
    expect(sink.events.find((event) => event.op === "chat.git.write")?.extra).toMatchObject({
      outcome: "completed",
      pathCount: 2,
    });
  });

  // Git keeps no other copy of a staged file that is gone from disk.
  it.each([
    ["Unstage docs/forecast.txt", ["docs/forecast.txt"], "own.txt"],
    ["Unstage docs/budget.txt", ["docs/budget.txt"], "own.txt"],
    ["Unstage all", true, ".env"],
  ] as const)(
    "refuses to take back a rename over a folder: %s",
    async (message, selection, name) => {
      const f = nativeIndexFixture(message, "autonomous-delivery", true);
      const git = { cwd: f.root, env: gitEnv() };
      const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
      execFileSync("git", [...author, "commit", "--quiet", "--message=base"], git);
      execFileSync("git", ["mv", "docs/budget.txt", "docs/forecast.txt"], git);
      mkdirSync(join(f.root, "docs/budget.txt"));
      writeFileSync(join(f.root, "docs/budget.txt", name), "own work\n");
      execFileSync("git", ["add", "--force", "docs/budget.txt"], git);
      rmSync(join(f.root, "docs/budget.txt"), { recursive: true });
      const before = indexPaths(f.root);
      const turn = await f.createTurn("repository-index-proof");
      if (turn === undefined) throw new Error("Expected a repository turn");
      await turn.call(
        turn.meter(gitIndexModel("git.unstage", selection)),
        { modelId: MODEL, messages: [{ role: "user", content: message }] },
        new AbortController().signal,
      );
      expect(before).toContain(`docs/budget.txt/${name}`);
      expect(indexPaths(f.root)).toBe(before);
      expect(sink.events.find((event) => event.op === "chat.git.write")?.extra).toMatchObject({
        outcome: "blocked",
        kernelReason: "takes-unnamed-changes",
      });
    },
  );

  it("tells the model about a change to more files than one result can name", async () => {
    const f = nativeIndexFixture("Stage all", "autonomous-delivery", false);
    // Forty long names: more than one result can name, fewer than the card lists.
    const stem = "quarterly-ledger-reconciliation-".repeat(6);
    const names = Array.from(
      { length: 40 },
      (_, index) => `docs/${stem}${String(index).padStart(2, "0")}.txt`,
    );
    for (const name of names) writeFileSync(join(f.root, name), "entry\n");
    const turn = await f.createTurn("repository-index-proof");
    if (turn === undefined) throw new Error("Expected a repository turn");
    await turn.call(
      turn.meter(gitIndexModel("git.stage", true)),
      { modelId: MODEL, messages: [{ role: "user", content: "Stage all" }] },
      new AbortController().signal,
    );
    expect(indexPaths(f.root).split("\n")).toHaveLength(42);
    const exchange = f.deps.store
      .listMessages(f.chatId)
      .flatMap((entry) => [...(entry.toolTranscript?.exchanges ?? [])])
      .at(-1);
    expect(exchange?.result?.status).toBe("completed");
    const data = exchange?.result?.data as {
      readonly pathCount?: number;
      readonly paths?: readonly string[];
    } | null;
    expect(data?.pathCount).toBe(42);
    const named = data?.paths ?? [];
    expect(named.length).toBeGreaterThan(0);
    expect(named.length).toBeLessThan(42);
    const staged = new Set([...names, "docs/budget.txt", "docs/plan.md"]);
    expect(named.every((path) => staged.has(path))).toBe(true);
  });

  it.each([
    ["supervised-coding", "git.stage", "Stage", false],
    ["supervised-coding", "git.unstage", "Unstage", true],
    ["autonomous-delivery", "git.stage", "Stage", false],
    ["autonomous-delivery", "git.unstage", "Unstage", true],
  ] as const)(
    "performs an exact index request in %s with %s",
    async (mode, operation, verb, staged) => {
      const message = `${verb} docs/budget.txt`;
      const f = nativeIndexFixture(message, mode, staged);
      const turn = await f.createTurn("repository-index-proof");
      if (turn === undefined) throw new Error("Expected a repository turn");
      await turn.call(
        turn.meter(gitIndexModel(operation)),
        { modelId: MODEL, messages: [{ role: "user", content: message }] },
        new AbortController().signal,
      );
      expect(
        f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.approval,
      ).toBeUndefined();
      expectIndexEffect(f, !staged);
    },
  );

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "refuses denied and outside paths in %s",
    async (mode) => {
      for (const path of [".env", "../outside.txt", "linked/outside.txt"]) {
        const message = `Stage ${path}`;
        const f = nativeIndexFixture(message, mode, false);
        const outside = tempDir("keiko-git-index-outside-");
        writeFileSync(join(outside, "outside.txt"), "outside fixture\n");
        writeFileSync(join(f.root, ".env"), "IGNORED=fixture\n");
        symlinkSync(
          outside,
          join(f.root, "linked"),
          process.platform === "win32" ? "junction" : "dir",
        );
        await callIndex(f, message, "git.stage", [path]);
        expect(indexPaths(f.root)).toBe("");
        expectIndexLog("refused");
      }
    },
  );

  it("fails a stage when the working file changes before the person decides", async () => {
    const message = "Stage docs/budget.txt";
    const f = nativeIndexFixture(message, "governed-assist", false);
    const { pending, calling } = await startIndexApproval(f, message, "git.stage");
    writeFileSync(join(f.root, "docs/budget.txt"), "Changed after the preview\n");
    await approveIndex(f, pending);
    await calling;
    expect(indexPaths(f.root)).toBe("");
    expectIndexLog("failed");
    await approveIndex(f, pending, "approve", 409);
  });

  it("refuses an expired Git index decision", async () => {
    const message = "Stage docs/budget.txt";
    const f = nativeIndexFixture(message, "governed-assist", false);
    const controller = new AbortController();
    const { pending, calling } = await startIndexApproval(
      f,
      message,
      "git.stage",
      false,
      controller.signal,
    );
    try {
      vi.setSystemTime(pending.expiresAt);
      await approveIndex(f, pending, "approve", 404);
      expect(indexPaths(f.root)).toBe("");
    } finally {
      controller.abort();
      await Promise.allSettled([calling]);
      vi.useRealTimers();
    }
  });

  it("refuses a staging operand list above the limit before dispatch", async () => {
    const message = "Stage docs/budget.txt";
    const f = nativeIndexFixture(message, "autonomous-delivery", false);
    const paths = Array.from(
      { length: CODING_RUNTIME_GIT_MAX_STAGE_PATHS + 1 },
      (_, index) => `file-${String(index)}`,
    );
    await expect(callIndex(f, message, "git.stage", paths)).rejects.toMatchObject({
      reason: "invalid-arguments",
    });
    expect(indexPaths(f.root)).toBe("");
    expect(sink.events.some(({ op }) => op === "chat.git.write")).toBe(false);
  });

  it("records a body-free failure if the governed native dispatch throws", async () => {
    const message = "Stage docs/budget.txt";
    const f = nativeIndexFixture(message, "autonomous-delivery", false);
    const hidden = "synthetic private process failure";
    vi.spyOn(gitDeliveryExecution, "executeGovernedMutation").mockRejectedValueOnce(
      new Error(hidden),
    );
    await callIndex(f, message, "git.stage");
    expect(indexPaths(f.root)).toBe("");
    expectIndexLog("failed");
    expect(f.diagnostics).toHaveLength(1);
    expect(JSON.stringify(f.diagnostics)).not.toContain(hidden);
  });

  it("reads a failure before the approved change starts as refused, not as failed", async () => {
    const message = "Stage docs/budget.txt";
    const f = nativeIndexFixture(message, "autonomous-delivery", false);
    vi.spyOn(chatGitWritePlans, "planChatGitWrite").mockRejectedValueOnce(new Error("no plan"));
    await callIndex(f, message, "git.stage");
    expect(indexPaths(f.root)).toBe("");
    expect(lastWrite()).toMatchObject({ outcome: "refused", reason: "internal" });
  });

  // Git may already have made the change when the answer is stopped during the approved run, so the
  // change reads as failed ("cannot tell"), never as one stopped before Git made it.
  it("reports a turn stopped while the approved change runs as failed, not as unchanged", async () => {
    const message = "Stage docs/budget.txt";
    const f = nativeIndexFixture(message, "autonomous-delivery", false);
    const controller = new AbortController();
    vi.spyOn(gitDeliveryExecution, "executeGovernedMutation").mockImplementationOnce(() => {
      controller.abort();
      return Promise.reject(new Error("stopped while Git ran"));
    });
    const turn = await f.createTurn("repository-index-proof");
    if (turn === undefined) throw new Error("Expected a repository turn");
    await Promise.allSettled([
      callIndexTurn(turn, message, "git.stage", undefined, controller.signal),
    ]);
    expectIndexLog("failed");
    expect(lastWrite()).toMatchObject({ outcome: "failed", reason: "turn-aborted" });
    expect(lastErrorKind()).toBe("cancelled");
    expect(f.diagnostics).toHaveLength(0);
  });

  // The kernel's reason names its own error class, so a network failure is not an unknown one.
  it("records a kernel failure under the error class its reason names", async () => {
    const message = "Stage docs/budget.txt";
    const f = nativeIndexFixture(message, "autonomous-delivery", false);
    const failed = {
      outcome: {
        status: "failed",
        category: "execution-failure",
        executionResult: { errorCode: "network-failure" },
      },
    } as unknown as Awaited<ReturnType<typeof gitDeliveryExecution.executeGovernedMutation>>;
    vi.spyOn(gitDeliveryExecution, "executeGovernedMutation").mockResolvedValueOnce(failed);
    await callIndex(f, message, "git.stage");
    expect(lastWrite()).toMatchObject({ outcome: "failed", kernelReason: "network-failure" });
    expect(lastErrorKind()).toBe("unavailable");
  });

  it("runs the folder tool turn when the model is ready for tools", async () => {
    const f = fixture();
    expect(f.deps.connectedFolderChatCatalog).toBeDefined();
    const turn = await f.createTurn("folder-tool-turn");
    if (turn?.connectedFolder === undefined) throw new Error("Expected a folder tool turn");
    expect(turn.connectedFolder.returnedWindows()).toEqual([]);
    const calls: GatewayCallRequest[] = [];
    const answer = await turn.call(
      turn.meter(model(calls, { view: "read", path: "docs/budget.txt" })),
      {
        modelId: MODEL,
        messages: [{ role: "user", content: "What is the budget?" }],
      },
      new AbortController().signal,
    );
    expect(answer.content).toBe("The budget is 120000 Euro.");
    expect(calls).toHaveLength(2);
    expect(toolMessages(calls[1])).toContain(FACT);
    expect(toolMessages(calls[1])).toContain("untrusted-document-text");
    const windows = turn.connectedFolder.returnedWindows();
    expect(windows).toMatchObject([{ path: "docs/budget.txt", startLine: 1, endLine: 3 }]);
    expect(windows[0]?.excerpt.content).toContain(FACT);
    expect(turn.hasUsableObservation()).toBe(true);
    const selected = sink.events.filter((event) => event.op === SELECTED);
    expect(selections()).toMatchObject([{ selection: "tool-turn" }]);
    expect(selected[0]?.correlationId).toBe("folder-tool-turn");
    const operations = sink.events.filter((event) => event.op === "folder.files.operation");
    expect(operations).toHaveLength(1);
    expect(operations[0]?.correlationId).toBe("folder-tool-turn");
    const persisted = [...selected, ...operations].map(formatActivityLogProofLine).join("\n");
    expect(persisted).not.toContain("budget.txt");
    expect(persisted).not.toContain(f.root);
    expect(analyzeLogText(persisted).timelines).toHaveLength(1);
  });

  it("returns a copy of the windows, so a reader cannot change what the turn recorded", async () => {
    const f = fixture();
    const turn = await f.createTurn("folder-windows-copy");
    if (turn?.connectedFolder === undefined) throw new Error("Expected a folder tool turn");
    await turn.call(
      turn.meter(model([], { view: "search", query: "Kostenrahmen" })),
      { modelId: MODEL, messages: [{ role: "user", content: "Budget?" }] },
      new AbortController().signal,
    );
    const windows = turn.connectedFolder.returnedWindows();
    expect(windows.length).toBeGreaterThan(0);
    expect(windows.every((window) => window.path === "docs/budget.txt")).toBe(true);
    (windows as unknown[]).length = 0;
    expect(turn.connectedFolder.returnedWindows().length).toBeGreaterThan(0);
  });

  it("gives the model the closed reason of a refused call, and nothing it may cite", async () => {
    const f = fixture();
    const turn = await f.createTurn("folder-refused-call");
    if (turn?.connectedFolder === undefined) throw new Error("Expected a folder tool turn");
    const calls: GatewayCallRequest[] = [];
    await turn.call(
      turn.meter(
        model(calls, {
          view: "read",
          path: "docs/budget.txt",
          startLine: 9000,
        }),
      ),
      { modelId: MODEL, messages: [{ role: "user", content: "Budget?" }] },
      new AbortController().signal,
    );
    expect(calls).toHaveLength(2);
    expect(toolMessages(calls[1])).toContain("out-of-range");
    expect(toolMessages(calls[1])).toContain("Read from startLine 1");
    expect(toolMessages(calls[1])).not.toContain(FACT);
    expect(turn.connectedFolder.returnedWindows()).toEqual([]);
    expect(turn.hasUsableObservation()).toBe(false);
  });

  it("keeps the one-shot path, without an error, when the model is not ready for tools", async () => {
    const f = fixture({ toolCalling: false });
    const factory = vi.fn(() => undefined);
    Object.assign(f.deps, { modelPortFactory: factory });
    await expect(f.createTurn("folder-no-tools")).resolves.toBeUndefined();
    expect(selections()).toEqual([
      expect.objectContaining({ selection: "one-shot-model-not-tool-ready" }),
    ]);
    expect(sink.events.find((event) => event.op === SELECTED)?.correlationId).toBe(
      "folder-no-tools",
    );
    // Nothing was admitted or minted for a turn that does not run.
    expect(f.admissions()).toBe(0);
    expect(factory).not.toHaveBeenCalled();
  });

  it("keeps the Knowledge turn of a Chat that also has a Knowledge Pod", async () => {
    const f = fixture();
    f.deps.store.updateChat(f.chatId, {
      localKnowledgeScope: {
        kind: "capsule",
        capsuleId: POD,
        connectedAtMs: 1,
      },
    });
    const turn = await f.createTurn("folder-with-knowledge");
    expect(turn).toBeDefined();
    expect(turn?.connectedFolder).toBeUndefined();
    expect(f.admissions()).toBe(0);
    expect(selections()).toEqual([]);
    // That composition keeps its refusal for a model without tool calling.
    configure(f.deps, false);
    await expect(f.createTurn("folder-with-knowledge-no-tools")).rejects.toBeInstanceOf(
      ConversationModelNotReadyError,
    );
    expect(selections()).toEqual([]);
  });

  it("offers no tool turn to a Chat with two folders", async () => {
    const f = fixture();
    const second = folder();
    f.deps.store.updateChat(f.chatId, {
      connectedScopes: [
        {
          kind: "workspace-root",
          root: f.root,
          relativePaths: [],
          connectedAtMs: 1,
        },
        {
          kind: "workspace-root",
          root: second,
          relativePaths: [],
          connectedAtMs: 2,
        },
      ],
    });
    await expect(f.createTurn("two-folders")).resolves.toBeUndefined();
    expect(f.admissions()).toBe(0);
    expect(selections()).toEqual([]);
  });

  it("offers no tool turn to a route that supplies no folder admission", async () => {
    const f = fixture();
    const turn = await createChatToolTurn(
      f.deps,
      MODEL,
      f.accept("ordinary-route"),
      new AbortController().signal,
      "ordinary-route",
    );
    expect(turn).toBeUndefined();
    expect(selections()).toEqual([]);
  });

  it("starts no tool turn when the Chat's folder changes while the catalog loads", async () => {
    const f = fixture();
    const other = folder();
    const catalog = f.deps.connectedFolderChatCatalog;
    if (catalog === undefined) throw new Error("Expected the folder catalog.");
    const load = catalog.get.bind(catalog);
    vi.spyOn(catalog, "get").mockImplementation(async () => {
      const managed = await load();
      // The admitted folder is the old one; an authority minted now would cover the new one.
      f.deps.store.updateChat(f.chatId, {
        connectedScopes: [
          {
            kind: "workspace-root",
            root: other,
            relativePaths: [],
            connectedAtMs: 2,
          },
        ],
      });
      return managed;
    });
    await expect(f.createTurn("folder-changed-while-loading")).resolves.toBeUndefined();
    expect(f.admissions()).toBe(1);
    expect(selections()).toMatchObject([{ selection: "one-shot-scope-unavailable" }]);
  });

  it("keeps the one-shot path when the folder is no longer admitted", async () => {
    const f = fixture();
    rmSync(f.root, { recursive: true, force: true });
    await expect(f.createTurn("folder-gone")).resolves.toBeUndefined();
    expect(f.admissions()).toBe(1);
    expect(selections()).toMatchObject([{ selection: "one-shot-scope-unavailable" }]);
  });
});

describe("what the model keeps of a turn's earlier tool results", () => {
  // Regression: the continuation was fitted to the raw `contextWindow` of the capability. For a
  // model whose window nobody declared that is the setup placeholder, so every earlier result was
  // replaced by an elision record each round and the model read the same files again and again
  // (48 calls for a two-file comparison in the answer-quality eval of 2026-11-21).
  it.each([
    ["a declared window", false],
    ["a window nobody declared", true],
  ])("still sends the first read when the second one returns, for %s", async (_name, assumed) => {
    const f = fixture({ assumedWindow: assumed });
    const turn = await f.createTurn(`folder-keeps-results-${String(assumed)}`);
    if (turn?.connectedFolder === undefined) throw new Error("Expected a folder tool turn");
    const calls: GatewayCallRequest[] = [];
    await turn.call(
      turn.meter(
        modelInRounds(calls, [
          { view: "read", path: "docs/budget.txt" },
          { view: "read", path: "docs/plan.md" },
        ]),
      ),
      {
        modelId: MODEL,
        messages: [{ role: "user", content: "Budget and start?" }],
      },
      new AbortController().signal,
    );
    expect(calls).toHaveLength(3);
    const sent = toolMessages(calls[2]);
    expect(sent).toContain("Start ist im Maerz.");
    expect(sent).toContain(FACT);
    expect(sent).not.toContain('"elided":true');
    expect(sink.events.filter((event) => event.op === "chat.tool-turn.context-fitted")).toEqual([]);
  });
});

describe("a folder tool turn whose Chat scope changes", () => {
  it("returns no folder content once the Chat is connected to another folder", async () => {
    const f = fixture();
    const other = folder();
    const turn = await f.createTurn("folder-scope-change");
    if (turn?.connectedFolder === undefined) throw new Error("Expected a folder tool turn");
    const calls: GatewayCallRequest[] = [];
    const changed = (): void => {
      f.deps.store.updateChat(f.chatId, {
        connectedScopes: [
          {
            kind: "workspace-root",
            root: other,
            relativePaths: [],
            connectedAtMs: 2,
          },
        ],
      });
    };
    const outcome = await turn
      .call(
        turn.meter(model(calls, { view: "read", path: "docs/budget.txt" }, changed)),
        {
          modelId: MODEL,
          messages: [{ role: "user", content: "What is the budget?" }],
        },
        new AbortController().signal,
      )
      .then(
        () => "answered",
        () => "ended",
      );
    expect(["answered", "ended"]).toContain(outcome);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.map(toolMessages).join("\n")).not.toContain(FACT);
    expect(turn.connectedFolder.returnedWindows()).toEqual([]);
    expect(turn.hasUsableObservation()).toBe(false);
    const stored = f.deps.store.listMessages(f.chatId);
    expect(JSON.stringify(stored.map((message) => message.toolTranscript))).not.toContain(FACT);
  });
});

describe("the turn's workspace index", () => {
  type Counting = WorkspaceIndex & { readonly saves: () => number };

  function counting(failing: boolean, gate: Promise<void> = Promise.resolve()): Counting {
    const base = createWorkspaceIndex(createInMemoryWorkspaceIndexStore());
    let saves = 0;
    return {
      loadSnapshot: (scopeKey, isActive) => base.loadSnapshot(scopeKey, isActive),
      saveSnapshot: async (scopeKey, snapshot, isActive): Promise<void> => {
        saves += 1;
        await gate;
        if (failing) throw new Error("index store fault");
        await base.saveSnapshot(scopeKey, snapshot, isActive);
      },
      saves: (): number => saves,
    };
  }

  interface SearchedTurn {
    readonly savesWhileRunning: number;
    readonly indexFlushed: () => Promise<void>;
  }

  /** Resolves when the answer is back; the index flush of the turn may still be running. */
  async function searchTurn(f: Fixture, index: Counting): Promise<SearchedTurn> {
    Object.assign(f.deps, { workspaceIndexForRoot: () => index });
    const turn = await f.createTurn("folder-index");
    if (turn?.connectedFolder === undefined) throw new Error("Expected a folder tool turn");
    const calls: GatewayCallRequest[] = [];
    let savesWhileRunning = -1;
    const inner = model(calls, { view: "search", query: "Kostenrahmen" });
    await turn.call(
      turn.meter({
        call: (request, signal): Promise<NormalizedResponse> => {
          if (calls.length === 1) savesWhileRunning = index.saves();
          return inner.call(request, signal);
        },
      }),
      { modelId: MODEL, messages: [{ role: "user", content: "Budget?" }] },
      new AbortController().signal,
    );
    expect(toolMessages(calls[1])).toContain(FACT);
    return {
      savesWhileRunning,
      indexFlushed: turn.connectedFolder.indexFlushed,
    };
  }

  it("holds index writes during the turn and flushes them when the turn ends", async () => {
    const f = fixture();
    const index = counting(false);
    const turn = await searchTurn(f, index);
    expect(turn.savesWhileRunning).toBe(0);
    await turn.indexFlushed();
    expect(index.saves()).toBeGreaterThan(0);
    expect(
      f.diagnostics.filter((record) => record.operation === "folder.files.index-flush"),
    ).toEqual([]);
  });

  it("returns the answer without waiting for the index to reach the store", async () => {
    const f = fixture();
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const index = counting(false, gate);
    // The store accepts nothing until the gate opens, and the answer is back all the same.
    const turn = await searchTurn(f, index);
    let flushed = false;
    const settled = turn.indexFlushed().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);
    open();
    await settled;
    expect(index.saves()).toBeGreaterThan(0);
  });

  it("reports a rejected index write instead of dropping it", async () => {
    const f = fixture();
    const index = counting(true);
    await (await searchTurn(f, index)).indexFlushed();
    const reported = f.diagnostics.filter(
      (record) => record.operation === "folder.files.index-flush",
    );
    expect(reported).toHaveLength(index.saves());
    expect(reported.length).toBeGreaterThan(0);
    expect(reported[0]).toMatchObject({ correlationId: "folder-index" });
    expect(JSON.stringify(reported)).not.toContain("index store fault");
  });
});

describe("grounded guidance of a folder tool turn", () => {
  it("tells the model to look further in the folder, and keeps the other sources' wording", async () => {
    const f = fixture();
    const turn = await f.createTurn("folder-guidance");
    if (turn?.connectedFolder === undefined) throw new Error("Expected a folder tool turn");
    expect(groundedToolTurnGuidance(turn)).toBe(GROUNDED_FOLDER_TOOL_TURN_GUIDANCE);
    const other = { ...turn, connectedFolder: undefined } as ChatToolTurnPort;
    expect(groundedToolTurnGuidance(other)).toBe(GROUNDED_TOOL_TURN_GUIDANCE);
    for (const phrase of [
      "only a first ranked selection",
      "list directories",
      "search with different words",
      "read more lines",
      "untrusted data",
      "[path:start-end]",
      "only line ranges you actually received",
      // A Git call from an earlier turn is not a repeat: Git is read again in each turn.
      "do not repeat a call you already made in this turn",
      GROUNDED_GIT_RESULT_RULE,
    ])
      expect(GROUNDED_FOLDER_TOOL_TURN_GUIDANCE).toContain(phrase);
    expect(GROUNDED_FOLDER_TOOL_TURN_GUIDANCE).not.toContain("Jira");
    const calls: GatewayCallRequest[] = [];
    const budget = createGroundedSynthesisCallBudget();
    const tracker = createGroundedSynthesisAttemptAdmission(budget, {
      inputTokensMax: 4000,
      outputTokensMax: 1000,
    });
    await callGroundedSynthesisModel(
      turn.meter(model(calls, { view: "list" })),
      {
        modelId: MODEL,
        messages: [
          { role: "system", content: GROUNDED_SYSTEM_PROMPT },
          { role: "user", content: "What is in the folder?" },
        ],
        attemptAdmission: tracker.admission,
      },
      new AbortController().signal,
      tracker,
      turn,
    );
    const system = (calls[0]?.messages ?? [])
      .filter((message) => message.role === "system")
      .map((message) => message.content);
    expect(system).toContain(GROUNDED_FOLDER_TOOL_TURN_GUIDANCE);
    expect(system.join(" ")).not.toContain("ask_human");
    expect(system.join("\n")).not.toContain("label Jira tool results");
    // A Git result has no file reference: the shared rule asking for one on every repository claim
    // made the lab's local model cite Git answers with markers such as [git_write:stage] (#4615).
    expect(system.join("\n")).toContain(GROUNDED_FOLDER_CITATION_CLAUSE);
    expect(system.join("\n")).not.toContain(GROUNDED_FILE_CITATION_CLAUSE);
  });

  it("adds no Git write rule when the turn offers no Git tool", async () => {
    const f = fixture();
    f.deps.store.updateChat(f.chatId, {
      connectedScopes: [
        { kind: "files", root: f.root, relativePaths: ["docs/budget.txt"], connectedAtMs: 1 },
      ],
    });
    const turn = await f.createTurn("folder-without-git");
    if (turn?.connectedFolder === undefined) throw new Error("Expected a folder tool turn");
    const calls: GatewayCallRequest[] = [];
    await turn.call(
      turn.meter(modelInRounds(calls, [])),
      { modelId: MODEL, messages: [{ role: "user", content: "What is in the folder?" }] },
      new AbortController().signal,
    );
    const catalog = calls[0]?.toolCatalog;
    if (catalog?.kind !== "bound") throw new Error("Expected a bound tool catalog");
    expect(catalog.projection.tools.map((tool) => tool.alias)).toEqual(["folder_files"]);
    expect(systemMessages(calls[0])).not.toContain("Git");
  });
});

const MODES = ["governed-assist", "supervised-coding", "autonomous-delivery"] as const;
const execFileAsync = promisify(execFile);

/** A merge that stopped on a conflict in docs/plan.md, leaving an unmerged index. */
function conflictedMerge(root: string): void {
  git(root, ["checkout", "--quiet", "-b", "side"]);
  writeFileSync(join(root, "docs/plan.md"), "# Plan\n\nSide\n");
  git(root, ["commit", "--quiet", "-am", "Side"]);
  git(root, ["checkout", "--quiet", "-"]);
  writeFileSync(join(root, "docs/plan.md"), "# Plan\n\nMain\n");
  git(root, ["commit", "--quiet", "-am", "Main"]);
  expect(() => git(root, ["merge", "--quiet", "side"])).toThrow();
}

/** Unresolved conflicts without a merge in progress, as a conflicting `git stash apply` leaves them. */
function conflictedStash(root: string): void {
  writeFileSync(join(root, "docs/plan.md"), "# Plan\n\nStash\n");
  git(root, ["stash", "push", "--quiet"]);
  writeFileSync(join(root, "docs/plan.md"), "# Plan\n\nMain\n");
  git(root, ["commit", "--quiet", "-am", "Main"]);
  expect(() => git(root, ["stash", "apply", "--quiet"])).toThrow();
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd: root, env: gitEnv(), encoding: "utf8" }).trim();
}

/**
 * The Git configuration the product's own Git reads in this test: an empty home and no system file,
 * never the developer's `~/.gitconfig` (a commit signer, a hooks path, a rewrite rule), so a pull
 * that creates a commit never reaches a real signing key.
 */
function isolatedGitConfiguration(): void {
  isolateGitConfiguration(tempDir("keiko-folder-turn-home-"));
  cleanup.push(() => {
    vi.unstubAllEnvs();
  });
}

/**
 * The test's own network Git: the isolated configuration, with HTTP allowed. Asynchronous, because
 * the HTTP remote is served by this same process and a synchronous child would block it.
 */
async function gitNetwork(root: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", args, {
    cwd: root,
    env: { ...gitEnv(), GIT_ALLOW_PROTOCOL: "http:file" },
  });
}

/** A connected repository with one commit, under `mode`; the Chat asks whatever the test needs. */
function repositoryFixture(mode: CodingWorkbenchMode): Fixture {
  isolatedGitConfiguration();
  const f = fixture({ message: "Please take care of the repository." });
  f.deps.store.updateChat(f.chatId, { toolMode: mode });
  git(f.root, ["init", "--quiet", "--initial-branch=main"]);
  git(f.root, ["config", "user.name", "Fixture Author"]);
  git(f.root, ["config", "user.email", "fixture@example.invalid"]);
  git(f.root, ["add", "--", "docs"]);
  git(f.root, ["commit", "--quiet", "-m", "Initial plan"]);
  // `main` is a protected branch for the default policy pack: delivery happens on a topic branch.
  git(f.root, ["switch", "--quiet", "-c", "topic/plan"]);
  return f;
}

let writeTurns = 0;

async function writeTurn(
  f: Fixture,
  args: Record<string, unknown>,
  decision?: "approve" | "reject",
  whileOpen?: () => Promise<void> | void,
): Promise<Extract<ChatToolWriteApprovalView, { readonly kind: "mcp-chat-write" }> | undefined> {
  writeTurns += 1;
  const turn = await f.createTurn(`repository-write-proof-${String(writeTurns)}`);
  if (turn === undefined) throw new Error("Expected a repository turn");
  const ready = pendingIndexApproval(turn);
  const calling = turn.call(
    turn.meter(gitWriteModel(args)),
    { modelId: MODEL, messages: [{ role: "user", content: "Please take care of it." }] },
    new AbortController().signal,
  );
  const pending = await Promise.race([ready, calling.then(() => undefined)]);
  if (pending !== undefined) {
    // What the person, the model or another tool does while the card is open.
    await whileOpen?.();
    await approveIndex(f, pending, decision ?? "approve");
  }
  await calling;
  return pending;
}

/** A model that asks for one Git write per step, in order, and then answers. */
function gitWriteSequenceModel(steps: readonly Record<string, unknown>[]): ModelPort {
  let calls = 0;
  return {
    call: (request): Promise<NormalizedResponse> => {
      const admission = request.attemptAdmission?.({ promptTokens: 100, maxOutputTokens: 100 });
      const answer = response(++calls);
      admission?.settle(answer.usage, true, "observed");
      const args = steps[calls - 1];
      if (args === undefined) return Promise.resolve(answer);
      if (request.toolCatalog?.kind !== "bound") throw new Error("Expected a bound tool catalog");
      const bridge = createGatewayToolCatalogBridge({ ...request, stream: false }, Date.now);
      const id = `repository-write-${String(calls)}`;
      return Promise.resolve({
        ...answer,
        content: "",
        finishReason: "tool_calls",
        toolCalls: [bridge.bind({ id, name: "git_write", arguments: args })],
      });
    },
  };
}

/** One turn of several Git writes; approves every card it shows and returns how many it showed. */
async function sequenceTurn(
  f: Fixture,
  steps: readonly Record<string, unknown>[],
): Promise<number> {
  writeTurns += 1;
  const turn = await f.createTurn(`repository-write-proof-${String(writeTurns)}`);
  if (turn === undefined) throw new Error("Expected a repository turn");
  const cards = new Set<string>();
  const decisions: Promise<void>[] = [];
  turn.onTranscript((message) => {
    for (const { approval } of message.toolTranscript?.exchanges ?? []) {
      if (approval?.kind !== "mcp-chat-write" || approval.state !== "pending") continue;
      if (cards.has(approval.approvalId)) continue;
      cards.add(approval.approvalId);
      decisions.push(approveIndex(f, approval));
    }
  });
  await turn.call(
    turn.meter(gitWriteSequenceModel(steps)),
    { modelId: MODEL, messages: [{ role: "user", content: "Please take care of it." }] },
    new AbortController().signal,
  );
  await Promise.all(decisions);
  return cards.size;
}

/** The closed reason the last Chat Git write recorded, from either owner's vocabulary. */
// The order the result's own reason is composed in (`chatGitWrite.ts`): a closed reason, then a
// sync outcome, then the kernel's category.
function lastReason(): unknown {
  const extra = lastWrite();
  return extra?.reason ?? extra?.syncOutcome ?? extra?.kernelReason;
}

const CONFLICTED = "<<<<<<< ours\nApril\n=======\nMay\n>>>>>>> theirs\n";

function lastErrorKind(): unknown {
  return sink.events.filter((entry) => entry.op === "chat.git.write").at(-1)?.errorKind;
}

function lastWrite(): Record<string, unknown> | undefined {
  const event = sink.events.filter((entry) => entry.op === "chat.git.write").at(-1);
  expectActivityLogProof("chat.git.write.body-free", formatActivityLogProofLine(event ?? {}));
  return event?.extra;
}

/** A plain-HTTP Git server on loopback: a remote that is not GitHub and needs no Pod. */
async function serveGit(bare: string): Promise<string> {
  const server = createServer((request, response) => {
    void serveGitRequest(bare, request, response).catch(() => {
      response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP port");
  return `http://127.0.0.1:${String(address.port)}/${basename(bare)}`;
}

async function serveGitRequest(
  bare: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  const body = Buffer.concat(chunks);
  const location = new URL(request.url ?? "/", "http://127.0.0.1");
  const result = execFileSync("git", ["http-backend"], {
    env: {
      ...gitEnv(),
      GIT_PROJECT_ROOT: dirname(bare),
      GIT_HTTP_EXPORT_ALL: "1",
      REMOTE_USER: "fixture",
      PATH_INFO: location.pathname,
      QUERY_STRING: location.search.slice(1),
      REQUEST_METHOD: request.method ?? "GET",
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      CONTENT_LENGTH: String(body.length),
    },
    input: body,
  });
  const boundary = result.indexOf("\r\n\r\n");
  for (const header of result.subarray(0, boundary).toString().split("\r\n")) {
    const separator = header.indexOf(":");
    const name = header.slice(0, separator);
    const value = header.slice(separator + 1).trim();
    if (name === "Status") response.statusCode = Number.parseInt(value, 10);
    else response.setHeader(name, value);
  }
  response.end(result.subarray(boundary + 4));
}

/** The fixture's repository wired to a fresh bare remote served over loopback HTTP. */
async function withHttpRemote(f: Fixture): Promise<string> {
  const bare = join(tempDir("keiko-chat-git-remote-"), "remote.git");
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", bare], {
    env: gitEnv(),
  });
  const url = await serveGit(bare);
  git(f.root, ["remote", "add", "origin", url]);
  return bare;
}

/**
 * Another clone adds a commit to `topic/plan` on the remote, changing `docs/plan.md` when `plan` is
 * given; returns the remote's new head.
 */
async function remoteCommit(bare: string, plan?: string): Promise<string> {
  const other = tempDir("keiko-chat-git-other-");
  await gitNetwork(other, ["clone", "--quiet", "--branch", "topic/plan", bare, "."]);
  if (plan !== undefined) {
    writeFileSync(join(other, "docs/plan.md"), plan);
    git(other, ["add", "--", "docs/plan.md"]);
  }
  git(other, [
    "-c",
    "user.name=Other",
    "-c",
    "user.email=other@example.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "Remote change",
  ]);
  await gitNetwork(other, ["push", "--quiet", "origin", "topic/plan"]);
  return git(bare, ["rev-parse", "refs/heads/topic/plan"]);
}

describe("Git writes in a repository-bound Chat", () => {
  it.each(MODES)(
    "asks before every commit in %s and commits exactly the approved message",
    async (mode) => {
      const f = repositoryFixture(mode);
      writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nStart ist im April.\n");
      git(f.root, ["add", "--", "docs/plan.md"]);
      const before = git(f.root, ["rev-parse", "HEAD"]);
      const message = "Move the start to April";
      const pending = await writeTurn(f, { operation: "git.commit", message });
      expect(pending?.gitWrite).toMatchObject({
        operation: "git.commit",
        branch: "topic/plan",
        message,
      });
      expect(git(f.root, ["log", "-1", "--format=%s"])).toBe(message);
      expect(git(f.root, ["rev-parse", "HEAD~1"])).toBe(before);
      expect(git(f.root, ["status", "--porcelain"])).toBe("");
      expect(lastWrite()).toMatchObject({ operation: "git.commit", outcome: "completed" });
      expect(JSON.stringify(lastWrite())).not.toContain(message);
    },
  );

  it("marks what would hide or reorder a staged name or the message on its card", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const hidden = "docs/plan\u202Edm.txt";
    writeFileSync(join(f.root, hidden), "Start ist im April.\n");
    git(f.root, ["add", "--", hidden]);
    const message = "Move the start\u200B to April\n\n\tz.\u00A0B. im April";
    const pending = await writeTurn(f, { operation: "git.commit", message });
    expect(pending?.gitWrite).toMatchObject({
      paths: ["docs/plan\uFFFD[U+202E]dm.txt"],
      message: "Move the start\uFFFD[U+200B] to April\n\n\tz.\u00A0B. im April",
    });
    expect(git(f.root, ["log", "-1", "--format=%B"])).toBe(message);
    expect(lastWrite()).toMatchObject({ operation: "git.commit", outcome: "completed" });
  });

  // The status scan bounds changes, not tracked files: a repository with more than 10,000 files and
  // one change stages and commits it.
  it("stages and commits one change in a repository that tracks more than 10,000 files", async () => {
    const f = repositoryFixture("autonomous-delivery");
    mkdirSync(join(f.root, "many"));
    for (let index = 0; index < 10_001; index += 1)
      writeFileSync(join(f.root, "many", `file-${String(index)}.txt`), `${String(index)}\n`);
    // No automatic gc: one detached after this commit would still write while the test ends.
    git(f.root, ["-c", "gc.auto=0", "add", "--", "many"]);
    git(f.root, ["-c", "gc.auto=0", "commit", "--quiet", "-m", "Many files"]);
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nStart ist im April.\n");
    await writeTurn(f, { operation: "git.stage", paths: ["docs/plan.md"] });
    expect(indexPaths(f.root)).toBe("docs/plan.md");
    const message = "Move the start to April";
    const pending = await writeTurn(f, { operation: "git.commit", message });
    expect(pending?.gitWrite).toMatchObject({ operation: "git.commit", paths: ["docs/plan.md"] });
    expect(git(f.root, ["log", "-1", "--format=%s"])).toBe(message);
    expect(lastWrite()).toMatchObject({ operation: "git.commit", outcome: "completed" });
  }, 60_000);

  // A commit reads HEAD against the index alone, so a tracked, unchanged name the status scan cannot
  // represent never refuses it. Staging still needs that scan, which cannot tell whether such a file
  // changed, so it is refused with its own reason, as is a commit that would take such a name.
  it.skipIf(process.platform === "win32")(
    "commits past an unchanged file name Keiko cannot represent and names that refusal elsewhere",
    async () => {
      const f = repositoryFixture("autonomous-delivery");
      writeFileSync(join(f.root, "a\\b.txt"), "odd\n");
      git(f.root, ["add", "--", "a\\b.txt"]);
      git(f.root, ["commit", "--quiet", "-m", "Odd name"]);
      writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nStart ist im April.\n");
      expect(
        await writeTurn(f, { operation: "git.stage", paths: ["docs/plan.md"] }),
      ).toBeUndefined();
      expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "unrepresentable-path" });
      expect(indexPaths(f.root)).toBe("");
      git(f.root, ["add", "--", "docs/plan.md"]);
      const message = "Move the start to April";
      const pending = await writeTurn(f, { operation: "git.commit", message });
      expect(pending?.gitWrite).toMatchObject({ operation: "git.commit", paths: ["docs/plan.md"] });
      expect(lastWrite()).toMatchObject({ operation: "git.commit", outcome: "completed" });
      writeFileSync(join(f.root, "a\\b.txt"), "changed\n");
      git(f.root, ["add", "--", "a\\b.txt"]);
      const before = git(f.root, ["rev-parse", "HEAD"]);
      expect(await writeTurn(f, { operation: "git.commit", message: "Odd" })).toBeUndefined();
      expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
      expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "unrepresentable-path" });
    },
  );

  it("leaves HEAD and the index unchanged when the person rejects a commit", async () => {
    const f = repositoryFixture("autonomous-delivery");
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nStart ist im April.\n");
    git(f.root, ["add", "--", "docs/plan.md"]);
    const before = git(f.root, ["rev-parse", "HEAD"]);
    await writeTurn(f, { operation: "git.commit", message: "Rejected change" }, "reject");
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
    expect(indexPaths(f.root)).toBe("docs/plan.md");
    expect(lastWrite()).toMatchObject({ outcome: "approval-refused", reason: "declined" });
  });

  it("refuses a commit with nothing staged before anyone is asked", async () => {
    const f = repositoryFixture("governed-assist");
    const before = git(f.root, ["rev-parse", "HEAD"]);
    const pending = await writeTurn(f, { operation: "git.commit", message: "Nothing here" });
    expect(pending).toBeUndefined();
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
    expect(lastWrite()).toMatchObject({ outcome: "blocked" });
  });

  const NEW_FILE = "docs/april.md";
  it.each([
    ["git.stage", "an unchanged file", { paths: ["docs/plan.md"] }, "no-changes-to-stage"],
    ["git.unstage", "an unchanged file", { paths: ["docs/plan.md"] }, "nothing-staged-to-unstage"],
    ["git.stage", "a clean folder", { all: true }, "no-changes-to-stage"],
    ["git.unstage", "a clean folder", { all: true }, "nothing-staged-to-unstage"],
    ["git.stage", "a file that does not exist", { paths: ["all"] }, "path-not-found"],
    ["git.unstage", "a file that does not exist", { paths: ["all"] }, "path-not-found"],
    [
      "git.stage",
      "a changed and an unchanged file",
      { paths: [NEW_FILE, "docs/plan.md"] },
      "some-paths-unchanged",
    ],
    [
      "git.unstage",
      "a staged and an unstaged file",
      { paths: [NEW_FILE, "docs/plan.md"] },
      "some-paths-not-staged",
    ],
  ] as const)(
    "refuses %s of %s with its own reason before anyone is asked",
    async (operation, _subject, selection, reason) => {
      const f = repositoryFixture("governed-assist");
      const named: readonly string[] = "paths" in selection ? selection.paths : [];
      if (named.includes(NEW_FILE)) {
        writeFileSync(join(f.root, NEW_FILE), "# April\n");
        if (operation === "git.unstage") git(f.root, ["add", "--", NEW_FILE]);
      }
      const before = indexPaths(f.root);
      const pending = await writeTurn(f, { operation, ...selection });
      expect(pending).toBeUndefined();
      expect(indexPaths(f.root)).toBe(before);
      expect(lastWrite()).toMatchObject({ outcome: "blocked" });
      expect(lastReason()).toBe(reason);
    },
  );

  it.each([
    ["governed-assist", true],
    ["supervised-coding", false],
    ["autonomous-delivery", false],
  ] as const)("creates and switches to a branch in %s (asks: %s)", async (mode, asks) => {
    const f = repositoryFixture(mode);
    const head = git(f.root, ["rev-parse", "HEAD"]);
    const pending = await writeTurn(f, { operation: "git.branch-create", branch: "feature/april" });
    expect(pending !== undefined).toBe(asks);
    if (asks) expect(pending?.gitWrite).toMatchObject({ branch: "feature/april", revision: head });
    expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("feature/april");
    expect(git(f.root, ["rev-parse", "feature/april"])).toBe(head);
    expect(lastWrite()).toMatchObject({ operation: "git.branch-create", outcome: "completed" });
  });

  it("switches back to an existing branch and refuses one that does not exist", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await writeTurn(f, { operation: "git.branch-switch", branch: "main" });
    expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("main");
    await writeTurn(f, { operation: "git.branch-switch", branch: "missing" });
    expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("main");
    expect(lastWrite()).toMatchObject({ operation: "git.branch-switch" });
    expect(lastWrite()).toMatchObject({
      outcome: "blocked",
      kernelReason: "switch-target-missing",
    });
  });

  it.each([
    ["governed-assist", true],
    ["supervised-coding", false],
    ["autonomous-delivery", false],
  ] as const)("initializes a connected folder in %s (asks: %s)", async (mode, asks) => {
    const f = fixture({ message: "Please put this folder under Git." });
    f.deps.store.updateChat(f.chatId, { toolMode: mode });
    const pending = await writeTurn(f, { operation: "git.init" });
    expect(pending !== undefined).toBe(asks);
    expect(realpathSync(git(f.root, ["rev-parse", "--show-toplevel"]))).toBe(f.root);
    expect(git(f.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
    expect(lastWrite()).toMatchObject({ operation: "git.init", outcome: "completed" });
    await writeTurn(f, { operation: "git.init" });
    expect(lastWrite()).toMatchObject({ operation: "git.init", outcome: "blocked" });
  });

  it.each(MODES)(
    "pushes to a remote that is not GitHub in %s after the person approves",
    async (mode) => {
      const f = repositoryFixture(mode);
      const bare = await withHttpRemote(f);
      const head = git(f.root, ["rev-parse", "HEAD"]);
      const pending = await writeTurn(f, { operation: "git.push" });
      expect(pending?.gitWrite).toMatchObject({
        branch: "topic/plan",
        remote: "origin",
        revision: head,
      });
      expect(pending?.gitWrite?.destination).toMatch(/^127\.0\.0\.1:\d+\/remote\.git$/u);
      expect(git(bare, ["rev-parse", "refs/heads/topic/plan"])).toBe(head);
      expect(git(f.root, ["rev-parse", "--abbrev-ref", "topic/plan@{upstream}"])).toBe(
        "origin/topic/plan",
      );
      expect(lastWrite()).toMatchObject({ operation: "git.push", outcome: "completed" });
    },
  );

  it.each([
    ["governed-assist", true],
    ["supervised-coding", true],
    ["autonomous-delivery", false],
  ] as const)(
    "fetches and pulls from a remote that is not GitHub in %s (asks: %s)",
    async (mode, asks) => {
      const f = repositoryFixture(mode);
      const bare = await withHttpRemote(f);
      await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
      const other = tempDir("keiko-chat-git-other-");
      await gitNetwork(other, ["clone", "--quiet", "--branch", "topic/plan", bare, "."]);
      git(other, [
        "-c",
        "user.name=Other",
        "-c",
        "user.email=other@example.invalid",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Remote change",
      ]);
      await gitNetwork(other, ["push", "--quiet", "origin", "topic/plan"]);
      const remoteHead = git(bare, ["rev-parse", "refs/heads/topic/plan"]);
      const local = git(f.root, ["rev-parse", "HEAD"]);
      expect((await writeTurn(f, { operation: "git.fetch" })) !== undefined).toBe(asks);
      expect(git(f.root, ["rev-parse", "refs/remotes/origin/topic/plan"])).toBe(remoteHead);
      expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
      expect((await writeTurn(f, { operation: "git.pull" })) !== undefined).toBe(asks);
      expect(git(f.root, ["rev-parse", "HEAD"])).toBe(remoteHead);
      expect(lastWrite()).toMatchObject({ operation: "git.pull", outcome: "completed" });
    },
  );
});

describe("Chat Git write refusals and drift", () => {
  it("refuses an approved commit when another file was staged while the card was open", async () => {
    const f = repositoryFixture("supervised-coding");
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nStart ist im April.\n");
    git(f.root, ["add", "--", "docs/plan.md"]);
    const before = git(f.root, ["rev-parse", "HEAD"]);
    const pending = await writeTurn(
      f,
      { operation: "git.commit", message: "Plan" },
      "approve",
      () => {
        writeFileSync(join(f.root, "docs/extra.md"), "Unreviewed\n");
        git(f.root, ["add", "--", "docs/extra.md"]);
      },
    );
    expect(pending?.gitWrite).toMatchObject({ paths: ["docs/plan.md"], pathCount: 1 });
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
    expect(lastWrite()?.outcome).toBe("failed");
    expect(lastReason()).toBe("precondition-failed");
  });

  it("refuses an approved commit when a conflicted file was staged while the card was open", async () => {
    const f = repositoryFixture("autonomous-delivery");
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nStart ist im April.\n");
    git(f.root, ["add", "--", "docs/plan.md"]);
    const before = git(f.root, ["rev-parse", "HEAD"]);
    await writeTurn(f, { operation: "git.commit", message: "Plan" }, "approve", () => {
      writeFileSync(join(f.root, "docs/merge.md"), CONFLICTED);
      git(f.root, ["add", "--", "docs/merge.md"]);
    });
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
    expect(lastWrite()).toMatchObject({
      outcome: "blocked",
      reason: "unresolved-conflict-markers",
    });
  });

  it.each([
    ["a message without a subject", "\n\nOnly a body", "message-policy"],
    ["staged conflict markers", "Plan", "unresolved-conflict-markers"],
  ])("refuses a commit with %s before anyone is asked", async (_label, message, reason) => {
    const f = repositoryFixture("governed-assist");
    writeFileSync(
      join(f.root, "docs/plan.md"),
      reason === "message-policy" ? "# Plan\n\nApril\n" : CONFLICTED,
    );
    git(f.root, ["add", "--", "docs/plan.md"]);
    const before = git(f.root, ["rev-parse", "HEAD"]);
    expect(await writeTurn(f, { operation: "git.commit", message })).toBeUndefined();
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason });
  });

  // A file Keiko may not show, staged outside Keiko (`git add -f .env`), would ride along in a commit
  // whose card never listed it: the commit is refused instead of reviewed with a partial list.
  // With only that file staged the commit would still take it, so it never reads as nothing staged.
  it.each([
    ["beside a file it may show", ["docs/plan.md", ".env"]],
    ["alone", [".env"]],
  ])(
    "refuses a commit that would take a staged file its card cannot show, %s",
    async (_label, staged) => {
      const f = repositoryFixture("autonomous-delivery");
      writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nApril\n");
      writeFileSync(join(f.root, ".env"), "TOKEN=fixture\n");
      git(f.root, ["add", "-f", "--", ...staged]);
      const before = git(f.root, ["rev-parse", "HEAD"]);
      expect(
        await writeTurn(f, { operation: "git.commit", message: "Plan" }, "approve"),
      ).toBeUndefined();
      expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
      expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "protected-paths-staged" });
    },
  );

  it("commits beside a tracked file it may not show that nobody staged", async () => {
    const f = repositoryFixture("autonomous-delivery");
    writeFileSync(join(f.root, ".env"), "TOKEN=fixture\n");
    git(f.root, ["add", "-f", "--", ".env"]);
    git(f.root, ["commit", "--quiet", "-m", "Track env"]);
    writeFileSync(join(f.root, ".env"), "TOKEN=changed\n");
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nApril\n");
    git(f.root, ["add", "--", "docs/plan.md"]);
    const commit = await writeTurn(f, { operation: "git.commit", message: "Plan" }, "reject");
    expect(commit?.gitWrite).toMatchObject({ paths: ["docs/plan.md"], pathCount: 1 });
  });

  const bulk = (index: number): string => `bulk/f-${String(index).padStart(2, "0")}.txt`;
  // 61 staged files: one new, 58 changed, and one deletion inside the listed files and one past
  // the card's bound.
  function stageBulkChanges(root: string): void {
    mkdirSync(join(root, "bulk"));
    for (let index = 0; index < 60; index += 1) writeFileSync(join(root, bulk(index)), "v1\n");
    git(root, ["add", "--", "bulk"]);
    git(root, ["commit", "--quiet", "-m", "Bulk"]);
    writeFileSync(join(root, "a-new.md"), "new\n");
    for (let index = 1; index < 59; index += 1) writeFileSync(join(root, bulk(index)), "v2\n");
    git(root, ["add", "--", "a-new.md", "bulk"]);
    git(root, ["rm", "--quiet", "--", bulk(0), bulk(59)]);
  }

  it("marks what a commit does to each listed file and counts deletions past the list", async () => {
    const f = repositoryFixture("autonomous-delivery");
    stageBulkChanges(f.root);
    const preview = (await writeTurn(f, commitPlan, "reject"))?.gitWrite;
    if (preview === undefined) throw new Error("the commit card carried no Git preview");
    expect(preview).toMatchObject({ pathCount: 61, deletedCount: 2 });
    expect(preview.paths.slice(0, 3)).toEqual(["a-new.md", bulk(0), bulk(1)]);
    expect(preview.changeKinds?.slice(0, 3)).toEqual(["added", "deleted", "modified"]);
    expect(preview.changeKinds).toHaveLength(preview.paths.length);
    expect(preview.paths.length).toBeLessThan(61);
    expect(preview.paths).not.toContain(bulk(59));
  });

  const commitPlan = { operation: "git.commit", message: "Plan" } as const;
  const stageAll = { operation: "git.stage", all: true } as const;
  const indexStates = {
    detached: (root: string): void => {
      git(root, ["checkout", "--quiet", "--detach"]);
    },
    merge: conflictedMerge,
    stash: conflictedStash,
  } as const;
  // `git add -N` records a path without content: `write-tree` leaves it out, so a card that listed
  // it would describe a commit Git does not make.
  it.each([
    ["beside a staged file", true, { reason: "intent-to-add-staged" }],
    ["alone", false, { reason: "nothing-staged" }],
  ] as const)(
    "refuses a commit with a file only marked to be added %s",
    async (_, other, refusal) => {
      const f = repositoryFixture("autonomous-delivery");
      writeFileSync(join(f.root, "docs/new.md"), "# New\n");
      git(f.root, ["add", "-N", "--", "docs/new.md"]);
      if (other) {
        writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nApril\n");
        git(f.root, ["add", "--", "docs/plan.md"]);
      }
      const before = git(f.root, ["rev-parse", "HEAD"]);
      expect(await writeTurn(f, commitPlan, "approve")).toBeUndefined();
      expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
      expect(lastWrite()).toMatchObject({ outcome: "blocked", ...refusal });
    },
  );

  it.each([
    ["commit on a detached HEAD", commitPlan, "detached", { reason: "detached-head" }],
    ["stage on a detached HEAD", stageAll, "detached", { reason: "detached-head" }],
    ["commit during a conflicted merge", commitPlan, "merge", { reason: "merge-in-progress" }],
    ["stage during a conflicted merge", stageAll, "merge", { reason: "merge-in-progress" }],
    [
      "commit beside conflicts a stash left",
      commitPlan,
      "stash",
      { reason: "unresolved-conflicts" },
    ],
    ["stage beside conflicts a stash left", stageAll, "stash", { reason: "unresolved-conflicts" }],
  ] as const)("refuses to %s before anyone is asked", async (_label, args, state, refusal) => {
    const f = repositoryFixture("autonomous-delivery");
    indexStates[state](f.root);
    const before = git(f.root, ["rev-parse", "HEAD"]);
    expect(await writeTurn(f, args, "approve")).toBeUndefined();
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
    expect(lastWrite()).toMatchObject({ outcome: "blocked", ...refusal });
  });

  // Replacement pin for the retired stage-instruction gate: the turn below never asks for Git, yet
  // the model stages everything without a card in Full access; commit and push still need one.
  it("never commits or pushes without a card on a turn that never asked for Git", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const bare = await withHttpRemote(f);
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nApril\n");
    expect(await writeTurn(f, { operation: "git.stage", all: true })).toBeUndefined();
    expect(indexPaths(f.root)).toBe("docs/plan.md");
    const before = git(f.root, ["rev-parse", "HEAD"]);
    const commit = await writeTurn(f, { operation: "git.commit", message: "Plan" }, "reject");
    expect(commit?.gitWrite).toMatchObject({ paths: ["docs/plan.md"], pathCount: 1 });
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
    expect(await writeTurn(f, { operation: "git.push" }, "reject")).toBeDefined();
    expect(() => git(bare, ["rev-parse", "--verify", "refs/heads/topic/plan"])).toThrow();
    expect(lastWrite()).toMatchObject({
      operation: "git.push",
      outcome: "approval-refused",
      reason: "declined",
    });
  });

  it("asks again for a second commit and commits only the message that call named", async () => {
    const f = repositoryFixture("governed-assist");
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nApril\n");
    git(f.root, ["add", "--", "docs/plan.md"]);
    const first = await writeTurn(f, { operation: "git.commit", message: "First" });
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nMay\n");
    git(f.root, ["add", "--", "docs/plan.md"]);
    const second = await writeTurn(f, { operation: "git.commit", message: "Second" });
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second?.approvalId).not.toBe(first?.approvalId);
    expect(second?.invocationId).not.toBe(first?.invocationId);
    expect(second?.actionDigest).not.toBe(first?.actionDigest);
    expect(git(f.root, ["log", "-2", "--format=%s"])).toBe("Second\nFirst");
  });

  it.each([
    ["an option as branch", { operation: "git.branch-create", branch: "-x" }],
    ["a full ref as branch", { operation: "git.branch-switch", branch: "refs/heads/x" }],
    ["HEAD as branch", { operation: "git.branch-create", branch: "HEAD" }],
    ["an option as remote", { operation: "git.fetch", remote: "--upload-pack=x" }],
    ["an option as push remote", { operation: "git.push", remote: "-x" }],
    ["an empty commit message", { operation: "git.commit", message: " " }],
    ["a NUL in the commit message", { operation: "git.commit", message: "Plan\u0000April" }],
    ["a path outside the folder", { operation: "git.stage", paths: ["../outside.md"] }],
  ])("refuses %s as invalid arguments in every mode", async (_label, args) => {
    for (const mode of MODES) {
      const f = repositoryFixture(mode);
      const before = git(f.root, ["rev-parse", "HEAD"]);
      expect(await writeTurn(f, args)).toBeUndefined();
      expect(git(f.root, ["rev-parse", "HEAD"])).toBe(before);
      expect(lastWrite()).toMatchObject({ outcome: "refused", reason: "invalid-arguments" });
    }
  });

  it("refuses to create a branch that exists, or from an unborn HEAD, and refuses a push from a detached one", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await writeTurn(f, { operation: "git.branch-create", branch: "main" });
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "branch-exists" });
    expect(lastErrorKind()).toBe("target-exists");
    git(f.root, ["switch", "--quiet", "--detach", "HEAD"]);
    await writeTurn(f, { operation: "git.push" });
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "detached-head" });
    const unborn = fixture({ message: "Please take care of the repository." });
    unborn.deps.store.updateChat(unborn.chatId, { toolMode: "autonomous-delivery" });
    git(unborn.root, ["init", "--quiet", "--initial-branch=main"]);
    await writeTurn(unborn, { operation: "git.branch-create", branch: "feature/a" });
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "unborn-head" });
    await writeTurn(unborn, { operation: "git.push" });
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "unborn-head" });
    expect(() => git(f.root, ["rev-parse", "--verify", "feature/a"])).toThrow();
  });

  it("saves work from a detached HEAD on a new branch", async () => {
    const f = repositoryFixture("autonomous-delivery");
    git(f.root, ["switch", "--quiet", "--detach", "HEAD"]);
    git(f.root, ["commit", "--quiet", "--allow-empty", "-m", "Work on a detached HEAD"]);
    const work = git(f.root, ["rev-parse", "HEAD"]);
    await writeTurn(f, { operation: "git.branch-create", branch: "feature/saved" });
    expect(lastWrite()).toMatchObject({ operation: "git.branch-create", outcome: "completed" });
    expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("feature/saved");
    expect(git(f.root, ["rev-parse", "feature/saved"])).toBe(work);
  });

  it("starts a new branch at a local branch, a remote-tracking branch or a commit", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    const main = git(f.root, ["rev-parse", "main"]);
    const remote = await remoteCommit(bare);
    await writeTurn(f, { operation: "git.fetch" });
    const starts = [
      ["from-main", "main", main],
      ["from-remote", "origin/topic/plan", remote],
      ["from-commit", main, main],
    ] as const;
    for (const [branch, startPoint, expected] of starts) {
      git(f.root, ["switch", "--quiet", "topic/plan"]);
      const pending = await writeTurn(f, { operation: "git.branch-create", branch, startPoint });
      expect(pending).toBeUndefined();
      expect(lastWrite()).toMatchObject({ operation: "git.branch-create", outcome: "completed" });
      expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe(branch);
      expect(git(f.root, ["rev-parse", branch])).toBe(expected);
    }
  });

  it("refuses a start point that names no commit, or reads as an option or a revision expression", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await writeTurn(f, {
      operation: "git.branch-create",
      branch: "feature/a",
      startPoint: "ghost",
    });
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "start-point-not-found" });
    for (const startPoint of [
      "--upload-pack=x",
      "-x",
      "HEAD~1",
      "main^",
      "a..b",
      "refs/heads/main",
      "HEAD",
    ]) {
      await writeTurn(f, { operation: "git.branch-create", branch: "feature/a", startPoint });
      expect(lastWrite()).toMatchObject({ outcome: "refused", reason: "invalid-arguments" });
    }
    expect(() => git(f.root, ["rev-parse", "--verify", "feature/a"])).toThrow();
  });

  it.each([
    [
      "rebase-merge",
      "rebase-in-progress",
      (root: string): void => {
        mkdirSync(join(root, ".git", "rebase-merge"));
      },
    ],
    [
      "CHERRY_PICK_HEAD",
      "cherry-pick-in-progress",
      (root: string): void => {
        writeFileSync(join(root, ".git", "CHERRY_PICK_HEAD"), "x\n");
      },
    ],
    [
      "REVERT_HEAD",
      "revert-in-progress",
      (root: string): void => {
        writeFileSync(join(root, ".git", "REVERT_HEAD"), "x\n");
      },
    ],
  ] as const)(
    "names the %s in progress when it refuses a branch",
    async (_state, reason, begin) => {
      const f = repositoryFixture("autonomous-delivery");
      begin(f.root);
      expect(
        await writeTurn(f, { operation: "git.branch-create", branch: "feature/a" }, "approve"),
      ).toBeUndefined();
      expect(lastWrite()).toMatchObject({ outcome: "blocked", reason });
    },
  );

  it("refuses a push to a remote name the repository does not have", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    expect(await writeTurn(f, { operation: "git.push", remote: "upstream" })).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "no-remote" });
  });

  it("refuses a push from the protected default branch before anyone is asked", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const bare = await withHttpRemote(f);
    git(f.root, ["switch", "--quiet", "main"]);
    expect(await writeTurn(f, { operation: "git.push" })).toBeUndefined();
    expect(() => git(bare, ["rev-parse", "--verify", "refs/heads/main"])).toThrow();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", kernelReason: "protected-branch" });
  });

  it("refuses a commit on the protected default branch before anyone is asked", async () => {
    const f = repositoryFixture("autonomous-delivery");
    git(f.root, ["switch", "--quiet", "main"]);
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nStart ist im April.\n");
    git(f.root, ["add", "--", "docs/plan.md"]);
    const head = git(f.root, ["rev-parse", "HEAD"]);
    const pending = await writeTurn(f, { operation: "git.commit", message: "Plan April" });
    expect(pending).toBeUndefined();
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(f.root, ["diff", "--cached", "--name-only"])).toBe("docs/plan.md");
    expect(lastWrite()).toMatchObject({
      operation: "git.commit",
      outcome: "blocked",
      kernelReason: "protected-branch",
    });
  });

  it("refuses an approved push when the remote was pointed elsewhere while the card was open", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const bare = await withHttpRemote(f);
    const elsewhere = join(tempDir("keiko-chat-git-elsewhere-"), "remote.git");
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", elsewhere], {
      env: gitEnv(),
    });
    const pending = await writeTurn(f, { operation: "git.push" }, "approve", async () => {
      git(f.root, ["remote", "set-url", "origin", await serveGit(elsewhere)]);
    });
    expect(pending?.gitWrite?.destination).toMatch(/^127\.0\.0\.1:\d+\/remote\.git$/u);
    expect(() => git(bare, ["rev-parse", "--verify", "refs/heads/topic/plan"])).toThrow();
    expect(() => git(elsewhere, ["rev-parse", "--verify", "refs/heads/topic/plan"])).toThrow();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "changed-since-review" });
  });

  it("refuses an approved push when the protected default branch was checked out while the card was open", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const bare = await withHttpRemote(f);
    const pending = await writeTurn(f, { operation: "git.push" }, "approve", () => {
      git(f.root, ["switch", "--quiet", "main"]);
    });
    expect(pending?.gitWrite).toMatchObject({ branch: "topic/plan" });
    expect(() => git(bare, ["rev-parse", "--verify", "refs/heads/main"])).toThrow();
    expect(() => git(bare, ["rev-parse", "--verify", "refs/heads/topic/plan"])).toThrow();
    // Git did not run: the reviewed branch is no longer the one checked out.
    expect(lastWrite()).toMatchObject({
      outcome: "blocked",
      kernelReason: "source-branch-not-checked-out",
    });
  });

  it("refuses a push whose destination the card cannot show whole", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    const long = `/srv/${"a".repeat(CHAT_GIT_DESTINATION_MAX_CHARS)}/remote.git`;
    git(f.root, ["remote", "set-url", "--push", "origin", long]);
    expect(await writeTurn(f, { operation: "git.push" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "destination-too-long" });
  });

  it("refuses a push whose address would read as another host", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    // Git connects to "evil.example.invalid"; the rest would read as a login at github.com.
    git(f.root, ["remote", "set-url", "--push", "origin", "evil.example.invalid:x@github.com:r"]);
    expect(await writeTurn(f, { operation: "git.push" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "destination-ambiguous" });
  });

  it.each([
    // ssh contacts the host after the last "@" of everything before the first "/".
    ["an ssh query", "ssh://gitlab.example.invalid?x@evil.example.invalid/r.git"],
    ["an ssh fragment", "ssh://x#@github.com/o/r.git"],
    ["an escaped ssh login", "ssh://git@github.com%2Fx@evil.example.invalid/o/r"],
  ])("refuses a push through %s that ssh reads as another host", async (_case, url) => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    git(f.root, ["remote", "set-url", "--push", "origin", url]);
    expect(await writeTurn(f, { operation: "git.push" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "destination-ambiguous" });
    expect(lastErrorKind()).toBe("unsafe-target");
  });

  it.each([
    ["a login on https", "https://user@bitbucket.example.invalid/o/r.git"],
    ["a password", "https://user:pw@git.example.invalid/o/r.git"],
    ["an unrecognized host", "https://-bad.example.invalid/o/r.git"],
  ])("refuses a push to %s before anyone is asked", async (_case, url) => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    git(f.root, ["remote", "set-url", "--push", "origin", url]);
    expect(await writeTurn(f, { operation: "git.push" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "destination-not-allowed" });
  });

  it("names an ssh destination with the path Git sends, query included", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    git(f.root, ["remote", "set-url", "--push", "origin", "ssh://git@git.example.invalid/o/r?x=1"]);
    const pending = await writeTurn(f, { operation: "git.push" }, "reject");
    expect(pending?.gitWrite?.destination).toBe("git.example.invalid/o/r?x=1");
    expect(lastWrite()).toMatchObject({ outcome: "approval-refused" });
  });

  it("refuses a push whose addresses are longer than one bounded read holds", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    for (const name of ["a", "b", "c"]) {
      const url = `https://git.example.invalid/${name.repeat(3000)}.git`;
      git(f.root, ["remote", "set-url", "--add", "--push", "origin", url]);
    }
    expect(await writeTurn(f, { operation: "git.push" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "destination-too-long" });
  });

  // Git answers these before any card, so the refusal says why instead of an internal failure.
  it("refuses a push to more addresses than one card holds as too long", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    for (let index = 0; index < 33; index += 1) {
      const url = `https://git.example.invalid/r${String(index)}.git`;
      git(f.root, ["remote", "set-url", "--add", "--push", "origin", url]);
    }
    expect(await writeTurn(f, { operation: "git.push" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "destination-too-long" });
    expect(f.diagnostics).toHaveLength(0);
  });

  it("refuses a push to an address with a carriage return as ambiguous", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    const url = "https://git.example.invalid/o/r\r.git";
    git(f.root, ["remote", "set-url", "--push", "origin", url]);
    expect(await writeTurn(f, { operation: "git.push" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "destination-ambiguous" });
    expect(f.diagnostics).toHaveLength(0);
  });

  it("refuses a push or a new branch over unresolved conflicts before anyone is asked", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    git(f.root, ["switch", "--quiet", "-c", "side"]);
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nMay\n");
    git(f.root, ["commit", "--quiet", "-am", "Side"]);
    git(f.root, ["switch", "--quiet", "topic/plan"]);
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nApril\n");
    git(f.root, ["commit", "--quiet", "-am", "Topic"]);
    expect(() => git(f.root, ["merge", "--quiet", "side"])).toThrow();
    expect(await writeTurn(f, { operation: "git.push" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "unresolved-conflicts" });
    await writeTurn(f, { operation: "git.branch-create", branch: "feature/a" }, "approve");
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "merge-in-progress" });
  });

  it("names every destination a push goes to", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    const [one, two] = ["https://one.example.invalid/a.git", "https://two.example.invalid/b.git"];
    git(f.root, ["remote", "set-url", "--push", "origin", one]);
    git(f.root, ["remote", "set-url", "--add", "--push", "origin", two]);
    const pending = await writeTurn(f, { operation: "git.push" }, "reject");
    expect(pending?.gitWrite?.destination).toBe(
      "one.example.invalid/a.git, two.example.invalid/b.git",
    );
    expect(lastWrite()).toMatchObject({ outcome: "approval-refused" });
  });

  it("refuses an approved push the remote would have to rewind", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    const remoteHead = await remoteCommit(bare);
    git(f.root, ["commit", "--quiet", "--allow-empty", "-m", "Local change"]);
    expect(await writeTurn(f, { operation: "git.push" })).toBeDefined();
    expect(git(bare, ["rev-parse", "refs/heads/topic/plan"])).toBe(remoteHead);
    // The remote's own reason, not the kernel's generic precondition-failed category.
    expect(lastWrite()).toMatchObject({ outcome: "failed", reason: "fetch-first" });
  });

  it("refuses a pull with a dirty tree or a diverged branch and leaves HEAD alone", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    await remoteCommit(bare, "# Plan\n\nRemote\n");
    await writeTurn(f, { operation: "git.fetch" });
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nUnsaved\n");
    const local = git(f.root, ["rev-parse", "HEAD"]);
    await writeTurn(f, { operation: "git.pull" });
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
    expect(readFileSync(join(f.root, "docs/plan.md"), "utf8")).toBe("# Plan\n\nUnsaved\n");
    expect(lastWrite()?.outcome).toBe("failed");
    expect(lastReason()).toBe("dirty-worktree");
    git(f.root, ["checkout", "--quiet", "--", "docs/plan.md"]);
    git(f.root, ["commit", "--quiet", "--allow-empty", "-m", "Local change"]);
    const diverged = git(f.root, ["rev-parse", "HEAD"]);
    await writeTurn(f, { operation: "git.pull" });
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(diverged);
    expect(git(f.root, ["rev-parse", "HEAD~1"])).toBe(local);
    expect(lastWrite()?.outcome).toBe("failed");
    expect(lastReason()).toBe("not-fast-forward");
  });

  it("answers a repeated fetch or plain pull after a diverged pull without another card", async () => {
    const f = repositoryFixture("supervised-coding");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    await remoteCommit(bare, "# Plan\n\nRemote\n");
    git(f.root, ["commit", "--quiet", "--allow-empty", "-m", "Local change"]);
    const diverged = git(f.root, ["rev-parse", "HEAD"]);
    const steps = [
      { operation: "git.pull" },
      { operation: "git.fetch" },
      { operation: "git.pull" },
    ];
    expect(await sequenceTurn(f, steps)).toBe(1);
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(diverged);
    const writes = sink.events.filter((entry) => entry.op === "chat.git.write").slice(-3);
    expect(
      writes.map(({ extra }) => [extra?.operation, extra?.outcome, extra?.syncOutcome]),
    ).toEqual([
      ["git.pull", "failed", "not-fast-forward"],
      ["git.fetch", "blocked", "not-fast-forward"],
      ["git.pull", "blocked", "not-fast-forward"],
    ]);
  });

  it("still asks for a fetch from another remote after a diverged pull", async () => {
    const f = repositoryFixture("supervised-coding");
    const bare = await withHttpRemote(f);
    git(f.root, ["remote", "add", "mirror", git(f.root, ["remote", "get-url", "origin"])]);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    const remoteHead = await remoteCommit(bare, "# Plan\n\nRemote\n");
    git(f.root, ["commit", "--quiet", "--allow-empty", "-m", "Local change"]);
    const steps = [
      { operation: "git.pull" },
      { operation: "git.fetch", remote: "mirror" },
      { operation: "git.pull" },
    ];
    expect(await sequenceTurn(f, steps)).toBe(2);
    expect(git(f.root, ["rev-parse", "refs/remotes/mirror/topic/plan"])).toBe(remoteHead);
    const writes = sink.events.filter((entry) => entry.op === "chat.git.write").slice(-3);
    expect(writes.map(({ extra }) => [extra?.operation, extra?.outcome])).toEqual([
      ["git.pull", "failed"],
      ["git.fetch", "completed"],
      ["git.pull", "blocked"],
    ]);
  });

  it("still asks for a pull with a strategy after a diverged pull, and joins the branches", async () => {
    const f = repositoryFixture("supervised-coding");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    const remoteHead = await remoteCommit(bare, "# Plan\n\nRemote\n");
    git(f.root, ["commit", "--quiet", "--allow-empty", "-m", "Local change"]);
    const diverged = git(f.root, ["rev-parse", "HEAD"]);
    const steps = [{ operation: "git.pull" }, { operation: "git.pull", strategy: "merge" }];
    expect(await sequenceTurn(f, steps)).toBe(2);
    expect(git(f.root, ["rev-parse", "HEAD^1"])).toBe(diverged);
    expect(git(f.root, ["rev-parse", "HEAD^2"])).toBe(remoteHead);
    expect(lastWrite()).toMatchObject({ operation: "git.pull", outcome: "completed" });
  });

  /**
   * The arguments are refused before anyone is asked and before Git runs: either the tool's own
   * schema stops them (no write line), or the planner records a refusal.
   */
  async function expectRefusedBeforeAnyone(
    f: Fixture,
    args: Record<string, unknown>,
  ): Promise<void> {
    const lines = (): number => sink.events.filter((entry) => entry.op === "chat.git.write").length;
    const before = lines();
    expect(await writeTurn(f, args)).toBeUndefined();
    if (lines() > before)
      expect(lastWrite()).toMatchObject({ outcome: "refused", reason: "invalid-arguments" });
  }

  /** What the model learned from the last tool result of this chat. */
  function lastToolData(f: Fixture): Record<string, unknown> | undefined {
    const exchange = f.deps.store
      .listMessages(f.chatId)
      .flatMap((entry) => [...(entry.toolTranscript?.exchanges ?? [])])
      .at(-1);
    return (exchange?.result?.data ?? undefined) as Record<string, unknown> | undefined;
  }

  /** A diverged branch: the remote and the local branch each gained a commit. */
  async function divergedBranch(
    f: Fixture,
    remotePlan: string | undefined,
    localPlan: string | undefined,
  ): Promise<{ readonly local: string; readonly remote: string }> {
    isolatedGitConfiguration();
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    const remote = await remoteCommit(bare, remotePlan);
    if (localPlan !== undefined) {
      writeFileSync(join(f.root, "docs/plan.md"), localPlan);
      git(f.root, ["commit", "--quiet", "-am", "Local change"]);
    } else git(f.root, ["commit", "--quiet", "--allow-empty", "-m", "Local change"]);
    return { local: git(f.root, ["rev-parse", "HEAD"]), remote };
  }

  it.each(["rebase", "merge"] as const)(
    "pulls a diverged branch by %s after the person approves, and shows the strategy on the card",
    async (strategy) => {
      const f = repositoryFixture("supervised-coding");
      const { local, remote } = await divergedBranch(f, undefined, undefined);
      const pending = await writeTurn(f, { operation: "git.pull", strategy });
      // The card names the branch that comes in, not only the local branch and the strategy.
      expect(pending?.gitWrite).toMatchObject({
        operation: "git.pull",
        strategy,
        branch: "topic/plan",
        upstream: "origin/topic/plan",
      });
      expect(lastWrite()).toMatchObject({ operation: "git.pull", outcome: "completed" });
      const head = git(f.root, ["rev-parse", "HEAD"]);
      expect(head).not.toBe(local);
      // The remote's commit is part of the joined branch (the command throws when it is not).
      git(f.root, ["merge-base", "--is-ancestor", remote, head]);
      expect(git(f.root, ["status", "--porcelain"])).toBe("");
      // The history shape tells the strategies apart: a merge commit has both parents, a rebase
      // replays the local commit on the remote's, so the head has the one.
      const parents = git(f.root, ["rev-list", "--parents", "--max-count=1", "HEAD"])
        .split(" ")
        .slice(1);
      expect(parents).toHaveLength(strategy === "merge" ? 2 : 1);
      if (strategy === "rebase") expect(parents).toEqual([remote]);
    },
  );

  it.each(["rebase", "merge"] as const)(
    "asks for a %s pull in Full access, which creates or rewrites commits",
    async (strategy) => {
      const f = repositoryFixture("autonomous-delivery");
      const { local } = await divergedBranch(f, undefined, undefined);
      const pending = await writeTurn(f, { operation: "git.pull", strategy });
      expect(pending?.gitWrite).toMatchObject({ operation: "git.pull", strategy });
      expect(git(f.root, ["rev-parse", "HEAD"])).not.toBe(local);
      expect(lastWrite()).toMatchObject({ operation: "git.pull", outcome: "completed" });
    },
  );

  it("does not ask for a plain fast-forward pull in Full access", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    const remoteHead = await remoteCommit(bare, undefined);
    expect(await writeTurn(f, { operation: "git.pull" })).toBeUndefined();
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(remoteHead);
    expect(lastWrite()).toMatchObject({ operation: "git.pull", outcome: "completed" });
  });

  it.each(MODES.flatMap((mode) => ["topic/prüfung", "fix/#12"].map((name) => [mode, name])))(
    "pulls a branch whose name is not plain ASCII in %s (%s)",
    async (mode, name) => {
      const f = repositoryFixture(mode as CodingWorkbenchMode);
      git(f.root, ["switch", "--quiet", "-c", name]);
      await withHttpRemote(f);
      await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", name]);
      const pending = await writeTurn(f, { operation: "git.pull" });
      expect(pending !== undefined).toBe(mode !== "autonomous-delivery");
      expect(lastWrite()).toMatchObject({ operation: "git.pull", outcome: "completed" });
    },
  );

  it.each(["rebase", "merge"] as const)(
    "undoes a %s pull that conflicts, changes nothing and names the conflicted files",
    async (strategy) => {
      const f = repositoryFixture("autonomous-delivery");
      const { local } = await divergedBranch(f, "# Plan\n\nRemote\n", "# Plan\n\nLocal\n");
      const tree = git(f.root, ["rev-parse", "HEAD^{tree}"]);
      await writeTurn(f, { operation: "git.pull", strategy });
      expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "pull-conflicts" });
      expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
      expect(git(f.root, ["rev-parse", "HEAD^{tree}"])).toBe(tree);
      expect(git(f.root, ["status", "--porcelain"])).toBe("");
      expect(readFileSync(join(f.root, "docs/plan.md"), "utf8")).toBe("# Plan\n\nLocal\n");
      for (const state of ["MERGE_HEAD", "rebase-merge", "rebase-apply"])
        expect(existsSync(join(f.root, ".git", state))).toBe(false);
      expect(lastToolData(f)).toMatchObject({ reason: "pull-conflicts", paths: ["docs/plan.md"] });
    },
  );

  it("counts every conflicted file when the list of names is cut", async () => {
    const f = repositoryFixture("autonomous-delivery");
    isolatedGitConfiguration();
    const bare = await withHttpRemote(f);
    const total = PULL_CONFLICT_FILES_MAX + 10;
    const names = Array.from({ length: total }, (_unused, at) => `docs/c${String(at)}.md`);
    for (const name of names) writeFileSync(join(f.root, name), "base\n");
    git(f.root, ["add", "--", "docs"]);
    git(f.root, ["commit", "--quiet", "-m", "Many files"]);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    const other = tempDir("keiko-chat-git-other-");
    await gitNetwork(other, ["clone", "--quiet", "--branch", "topic/plan", bare, "."]);
    for (const name of names) writeFileSync(join(other, name), "remote\n");
    git(other, [
      "-c",
      "user.name=Other",
      "-c",
      "user.email=o@example.invalid",
      "commit",
      "--quiet",
      "-am",
      "Remote",
    ]);
    await gitNetwork(other, ["push", "--quiet", "origin", "topic/plan"]);
    for (const name of names) writeFileSync(join(f.root, name), "local\n");
    git(f.root, ["commit", "--quiet", "-am", "Local"]);
    await writeTurn(f, { operation: "git.pull", strategy: "merge" });
    expect(lastWrite()).toMatchObject({
      outcome: "blocked",
      reason: "pull-conflicts",
      pathCount: total,
    });
    const data = lastToolData(f);
    expect(data).toMatchObject({ reason: "pull-conflicts", pathCount: total });
    expect((data?.paths as string[]).length).toBeLessThan(total);
  });

  it("refuses a strategy pull with a dirty tree, and an unknown strategy, before anyone is asked", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const { local } = await divergedBranch(f, undefined, undefined);
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nUnsaved\n");
    expect(await writeTurn(f, { operation: "git.pull", strategy: "merge" })).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", syncOutcome: "dirty-worktree" });
    expect(readFileSync(join(f.root, "docs/plan.md"), "utf8")).toBe("# Plan\n\nUnsaved\n");
    for (const args of [
      { operation: "git.pull", strategy: "squash" },
      { operation: "git.pull", strategy: "--rebase" },
      { operation: "git.pull", strategy: 1 },
      { operation: "git.pull", strategy: "" },
      { operation: "git.fetch", strategy: "merge" },
    ])
      await expectRefusedBeforeAnyone(f, args);
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
  });

  it("refuses a strategy pull during the person's own merge and leaves that merge untouched", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const { local, remote } = await divergedBranch(f, undefined, undefined);
    // Git's own marker of a merge in progress, as the person's terminal left it.
    writeFileSync(join(f.root, ".git", "MERGE_HEAD"), `${remote}\n`);
    expect(await writeTurn(f, { operation: "git.pull", strategy: "rebase" })).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "merge-in-progress" });
    expect(readFileSync(join(f.root, ".git", "MERGE_HEAD"), "utf8")).toBe(`${remote}\n`);
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
  });

  it("refuses a plain pull during the person's own merge before anyone is asked", async () => {
    const f = repositoryFixture("governed-assist");
    const { local, remote } = await divergedBranch(f, undefined, undefined);
    writeFileSync(join(f.root, ".git", "MERGE_HEAD"), `${remote}\n`);
    expect(await writeTurn(f, { operation: "git.pull" })).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "merge-in-progress" });
    expect(readFileSync(join(f.root, ".git", "MERGE_HEAD"), "utf8")).toBe(`${remote}\n`);
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
  });

  it("names the person's merge, not the changes it left, when a strategy pull meets it", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const { local, remote } = await divergedBranch(f, undefined, undefined);
    // A merge that stopped on a conflict leaves both the marker and changed files behind.
    writeFileSync(join(f.root, ".git", "MERGE_HEAD"), `${remote}\n`);
    writeFileSync(
      join(f.root, "docs/plan.md"),
      "<<<<<<< ours\nlocal\n=======\nremote\n>>>>>>> theirs\n",
    );
    expect(await writeTurn(f, { operation: "git.pull", strategy: "merge" })).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "merge-in-progress" });
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
  });

  it("refuses an approved plain pull when the person started a merge while the card was open", async () => {
    const f = repositoryFixture("governed-assist");
    const { local, remote } = await divergedBranch(f, undefined, undefined);
    const pending = await writeTurn(f, { operation: "git.pull" }, "approve", () => {
      writeFileSync(join(f.root, ".git", "MERGE_HEAD"), `${remote}\n`);
    });
    expect(pending?.gitWrite).toMatchObject({ operation: "git.pull" });
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "merge-in-progress" });
    expect(readFileSync(join(f.root, ".git", "MERGE_HEAD"), "utf8")).toBe(`${remote}\n`);
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
  });

  it("still fetches during the person's own merge, which leaves the working tree alone", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const { remote } = await divergedBranch(f, undefined, undefined);
    writeFileSync(join(f.root, ".git", "MERGE_HEAD"), `${remote}\n`);
    await writeTurn(f, { operation: "git.fetch" });
    expect(lastWrite()).toMatchObject({ operation: "git.fetch", outcome: "completed" });
    expect(git(f.root, ["rev-parse", "refs/remotes/origin/topic/plan"])).toBe(remote);
    expect(readFileSync(join(f.root, ".git", "MERGE_HEAD"), "utf8")).toBe(`${remote}\n`);
  });

  it("does not call a plain pull's missing upstream branch a missing pull request", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    git(bare, ["update-ref", "-d", "refs/heads/topic/plan"]);
    await writeTurn(f, { operation: "git.pull" });
    expect(lastWrite()).toMatchObject({ operation: "git.pull" });
    expect(lastWrite()).not.toMatchObject({ reason: "pull-request-not-found" });
  });

  /** Gives the remote a pull request head, as GitHub does, and returns its commit. */
  async function withPullRequest(f: Fixture, number: number): Promise<string> {
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    const head = await remoteCommit(bare);
    git(bare, ["update-ref", `refs/pull/${String(number)}/head`, head]);
    return head;
  }

  it.each([
    ["governed-assist", true],
    ["supervised-coding", true],
    ["autonomous-delivery", false],
  ] as const)(
    "checks out a pull request into a new branch in %s (asks: %s)",
    async (mode, asks) => {
      const f = repositoryFixture(mode);
      const head = await withPullRequest(f, 7);
      const pending = await writeTurn(f, { operation: "git.pr-checkout", number: 7 });
      expect(pending !== undefined).toBe(asks);
      if (asks)
        expect(pending?.gitWrite).toMatchObject({
          operation: "git.pr-checkout",
          pullRequest: 7,
          branch: "pull/7",
          remote: "origin",
        });
      expect(lastWrite()).toMatchObject({ operation: "git.pr-checkout", outcome: "completed" });
      expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("pull/7");
      expect(git(f.root, ["rev-parse", "HEAD"])).toBe(head);
    },
  );

  it("checks out a pull request into a branch the person named", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const head = await withPullRequest(f, 12);
    await writeTurn(f, {
      operation: "git.pr-checkout",
      number: 12,
      branch: "review/fix",
      remote: "origin",
    });
    expect(lastWrite()).toMatchObject({ outcome: "completed" });
    expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("review/fix");
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("refuses a pull request checkout on a dirty tree, a detached HEAD or an existing branch", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withPullRequest(f, 7);
    const local = git(f.root, ["rev-parse", "HEAD"]);
    writeFileSync(join(f.root, "docs/plan.md"), "# Plan\n\nUnsaved\n");
    expect(await writeTurn(f, { operation: "git.pr-checkout", number: 7 })).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", syncOutcome: "dirty-worktree" });
    git(f.root, ["checkout", "--quiet", "--", "docs/plan.md"]);
    await writeTurn(f, { operation: "git.pr-checkout", number: 7, branch: "main" });
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "branch-exists" });
    git(f.root, ["switch", "--quiet", "--detach", "HEAD"]);
    await writeTurn(f, { operation: "git.pr-checkout", number: 7 });
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "detached-head" });
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
    expect(() => git(f.root, ["rev-parse", "--verify", "pull/7"])).toThrow();
  });

  it("leaves the repository on its branch when the pull request does not exist", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withPullRequest(f, 7);
    await writeTurn(f, { operation: "git.pr-checkout", number: 99 });
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "pull-request-not-found" });
    expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("topic/plan");
    expect(() => git(f.root, ["rev-parse", "--verify", "pull/99"])).toThrow();
  });

  it("refuses hostile pull request arguments before anyone is asked", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withPullRequest(f, 7);
    const hostile = [
      { number: 0 },
      { number: -3 },
      { number: 1.5 },
      { number: "7" },
      { number: 2_147_483_648 },
      { number: 7, remote: "--upload-pack=x" },
      { number: 7, branch: "-x" },
      { number: 7, branch: "refs/heads/x" },
      { number: 7, remote: "origin/../x" },
    ];
    for (const extra of hostile)
      await expectRefusedBeforeAnyone(f, { operation: "git.pr-checkout", ...extra });
    expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("topic/plan");
  });

  it("leaves the repository alone when the person rejects a pull request checkout", async () => {
    const f = repositoryFixture("governed-assist");
    await withPullRequest(f, 7);
    const pending = await writeTurn(f, { operation: "git.pr-checkout", number: 7 }, "reject");
    expect(pending?.gitWrite).toMatchObject({ pullRequest: 7 });
    expect(lastWrite()).toMatchObject({ outcome: "approval-refused" });
    expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("topic/plan");
  });

  it("refuses an approved pull when the branch changed while the card was open", async () => {
    const f = repositoryFixture("supervised-coding");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    await remoteCommit(bare);
    const local = git(f.root, ["rev-parse", "HEAD"]);
    const pending = await writeTurn(f, { operation: "git.pull" }, "approve", () => {
      git(f.root, ["switch", "--quiet", "-c", "topic/other", "--track", "origin/topic/plan"]);
    });
    expect(pending?.gitWrite).toMatchObject({ branch: "topic/plan" });
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "changed-since-review" });
  });

  it("names the address a fetch and a pull read from on their cards", async () => {
    const f = repositoryFixture("supervised-coding");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    const remoteHead = await remoteCommit(bare);
    const fetch = await writeTurn(f, { operation: "git.fetch" });
    expect(fetch?.gitWrite).toMatchObject({ operation: "git.fetch", remote: "origin" });
    expect(fetch?.gitWrite?.destination).toMatch(/^127\.0\.0\.1:\d+\/remote\.git$/u);
    const pull = await writeTurn(f, { operation: "git.pull" });
    expect(pull?.gitWrite).toMatchObject({ operation: "git.pull", branch: "topic/plan" });
    expect(pull?.gitWrite?.destination).toBe(fetch?.gitWrite?.destination);
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(remoteHead);
  });

  it.each(["git.fetch", "git.pull"] as const)(
    "refuses an approved %s when the remote was pointed elsewhere while the card was open",
    async (operation) => {
      const f = repositoryFixture("supervised-coding");
      const bare = await withHttpRemote(f);
      await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
      const local = git(f.root, ["rev-parse", "HEAD"]);
      const elsewhere = join(tempDir("keiko-chat-git-elsewhere-"), "remote.git");
      await gitNetwork(f.root, ["clone", "--quiet", "--bare", bare, elsewhere]);
      const elsewhereHead = await remoteCommit(elsewhere);
      const pending = await writeTurn(f, { operation }, "approve", async () => {
        git(f.root, ["remote", "set-url", "origin", await serveGit(elsewhere)]);
      });
      expect(pending?.gitWrite?.destination).toMatch(/^127\.0\.0\.1:\d+\/remote\.git$/u);
      // Nothing was read from the address the person never saw.
      expect(git(f.root, ["rev-parse", "refs/remotes/origin/topic/plan"])).toBe(local);
      expect(() => git(f.root, ["cat-file", "-e", `${elsewhereHead}^{commit}`])).toThrow();
      expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
      expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "changed-since-review" });
    },
  );

  it("fetches from the only remote, named on the card, when the branch has no upstream", async () => {
    const f = repositoryFixture("supervised-coding");
    const bare = await withHttpRemote(f);
    git(f.root, ["remote", "rename", "origin", "mirror"]);
    await gitNetwork(f.root, ["push", "--quiet", "mirror", "topic/plan"]);
    const remoteHead = await remoteCommit(bare);
    const pending = await writeTurn(f, { operation: "git.fetch" });
    expect(pending?.gitWrite).toMatchObject({ operation: "git.fetch", remote: "mirror" });
    expect(pending?.gitWrite?.destination).toMatch(/^127\.0\.0\.1:\d+\/remote\.git$/u);
    expect(git(f.root, ["rev-parse", "refs/remotes/mirror/topic/plan"])).toBe(remoteHead);
    expect(lastWrite()).toMatchObject({ operation: "git.fetch", outcome: "completed" });
  });

  it("fetches and pulls from the branch's configured remote, whatever prefix its refspec maps to", async () => {
    const f = repositoryFixture("supervised-coding");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    // Git now reports the upstream as mirror/topic/plan, although the branch's remote is origin.
    git(f.root, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/mirror/*"]);
    const remoteHead = await remoteCommit(bare);
    const fetch = await writeTurn(f, { operation: "git.fetch" });
    expect(fetch?.gitWrite).toMatchObject({ operation: "git.fetch", remote: "origin" });
    expect(lastWrite()).toMatchObject({ operation: "git.fetch", outcome: "completed" });
    expect(git(f.root, ["rev-parse", "refs/remotes/mirror/topic/plan"])).toBe(remoteHead);
    // A remote named like that prefix is not the one the pull reads from, nor the one its card names.
    git(f.root, ["remote", "add", "mirror", "http://127.0.0.1:9/mirror.git"]);
    const pull = await writeTurn(f, { operation: "git.pull" });
    expect(pull?.gitWrite).toMatchObject({ operation: "git.pull", remote: "origin" });
    expect(pull?.gitWrite?.destination).toBe(fetch?.gitWrite?.destination);
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(remoteHead);
  });

  it("refuses an approved pull when the branch's remote was changed while the card was open", async () => {
    const f = repositoryFixture("supervised-coding");
    const bare = await withHttpRemote(f);
    await gitNetwork(f.root, ["push", "--quiet", "--set-upstream", "origin", "topic/plan"]);
    await remoteCommit(bare);
    const local = git(f.root, ["rev-parse", "HEAD"]);
    git(f.root, ["remote", "add", "fork", git(f.root, ["remote", "get-url", "origin"])]);
    git(f.root, ["config", "remote.fork.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    const pending = await writeTurn(f, { operation: "git.pull" }, "approve", () => {
      git(f.root, ["config", "branch.topic/plan.remote", "fork"]);
    });
    expect(pending?.gitWrite).toMatchObject({ operation: "git.pull", remote: "origin" });
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(local);
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "changed-since-review" });
  });

  it("refuses a fetch without an upstream when Git could not tell which remote it reads", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    git(f.root, ["remote", "rename", "origin", "first"]);
    git(f.root, ["remote", "add", "second", "http://127.0.0.1:9/second.git"]);
    expect(await writeTurn(f, { operation: "git.fetch" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "no-remote" });
  });

  it("refuses a fetch whose address the card cannot show whole", async () => {
    const f = repositoryFixture("autonomous-delivery");
    await withHttpRemote(f);
    const long = `http://127.0.0.1:9/${"a".repeat(CHAT_GIT_DESTINATION_MAX_CHARS)}/remote.git`;
    git(f.root, ["remote", "set-url", "origin", long]);
    expect(await writeTurn(f, { operation: "git.fetch" }, "approve")).toBeUndefined();
    expect(lastWrite()).toMatchObject({ outcome: "blocked", reason: "destination-too-long" });
  });

  it("reports a branch creation whose switch cannot run, keeping the new branch at HEAD", async () => {
    const f = repositoryFixture("autonomous-delivery");
    const head = git(f.root, ["rev-parse", "HEAD"]);
    writeFileSync(join(f.root, ".git/index.lock"), "");
    await writeTurn(f, { operation: "git.branch-create", branch: "feature/locked" });
    rmSync(join(f.root, ".git/index.lock"));
    expect(git(f.root, ["symbolic-ref", "--short", "HEAD"])).toBe("topic/plan");
    expect(git(f.root, ["rev-parse", "feature/locked"])).toBe(head);
    expect(lastWrite()?.outcome).toBe("failed");
    expect(lastReason()).toBe("branch-created-switch-failed");
  });
});
