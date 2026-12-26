import { ATLASSIAN_ACTION_APPROVAL_TTL_MS } from "../atlassian/actionApprovalLimits.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDefaultChatCapability,
  createGatewayToolCatalogBridge,
  parseGatewayConfig,
  toolCallingConfigurationFingerprint,
  type GatewayCallRequest,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import type { ChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type {
  ExternalMcpConnection,
  ManagedMcpInvocationContext,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import { handleRegenerateDesktopChat, handleSendDesktopChat } from "../chat-handlers.js";
import { deferred, mockRequest, mockResponse } from "../_support.js";
import type { RouteContext } from "../routes.js";
import { handleDecideChatWriteApproval } from "../atlassian/chatWriteApprovalRoutes.js";
import { installJiraChatCatalogRuntime } from "../atlassian/jiraChatCatalogRuntime.js";
import { installMcpChatCatalogRuntime } from "./mcpChatCatalogRuntime.js";
import { isCurrentMcpChatReadGrant } from "./mcpChatAuthority.js";
import { mcpServerConfirmationApprovalDigest } from "./mcpServerConfirmationDigest.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});
const MODEL = "synthetic-mcp-chat";
function context(body: Record<string, unknown>, params: Record<string, string> = {}): RouteContext {
  return {
    req: mockRequest({ body: JSON.stringify(body) }),
    res: mockResponse().res,
    params,
    url: new URL("http://127.0.0.1/api/desktop/chat"),
    correlationId: "mcp-chat-test",
  };
}
function configure(deps: UiHandlerDeps): void {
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
          toolCalling: true,
          toolCallingVerification: {
            status: "verified",
            checkedAt: new Date().toISOString(),
            probe: "gateway-tool-calling-v1",
            configurationFingerprint: toolCallingConfigurationFingerprint(provider),
          },
        },
      ],
    }),
    true,
  );
  deps.gatewayConfig?.recordVerifiedCapability(
    MODEL,
    { conversationReady: true },
    new Date().toISOString(),
    deps.gatewayConfig.generation(),
  );
}
function model(calls: GatewayCallRequest[], write: boolean): ModelPort {
  return {
    call: (request): Promise<NormalizedResponse> => {
      calls.push(request);
      const admission = request.attemptAdmission?.({ promptTokens: 100, maxOutputTokens: 100 });
      const response: NormalizedResponse = {
        modelId: MODEL,
        content: "Observed MCP result.",
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "synthetic-response",
          promptTokens: 100,
          completionTokens: 10,
          latencyMs: 1,
          costClass: "low",
        },
      };
      admission?.settle(response.usage, true, "observed");
      if (calls.length > 1) return Promise.resolve(response);
      if (request.toolCatalog?.kind !== "bound") throw new Error("Expected real bound MCP catalog");
      const tool = request.toolCatalog.projection.tools.find((entry) =>
        entry.alias.includes(write ? "create_note" : "get_status"),
      );
      if (tool === undefined) throw new Error("Expected discovered MCP tool");
      const bridge = createGatewayToolCatalogBridge({ ...request, stream: false }, Date.now);
      return Promise.resolve({
        ...response,
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          bridge.bind({
            id: "mcp-call-1",
            name: tool.alias,
            arguments: write ? { text: "synthetic note" } : {},
          }),
        ],
      });
    },
  };
}
type ServerAsks =
  boolean | "unshowable" | "unanswered" | "declined-then-closed" | "after-mode-change";
/** The synthetic server's question: a yes lets it write; a form Keiko cannot show is declined. */
async function serverQuestionAnswered(
  asks: ServerAsks,
  invocation: ManagedMcpInvocationContext,
): Promise<boolean> {
  if (asks === false) return true;
  if (asks === "declined-then-closed") {
    // The person said no, then the server closed without a tools/call result.
    invocation.serverRequestUnconfirmed?.("declined");
    throw new Error("Synthetic server closed after the declined question");
  }
  if (asks === "unshowable" || asks === "unanswered") {
    // The client declined a form it cannot show, or the server replied before the person answered;
    // either way the server replies without an error.
    invocation.serverRequestUnconfirmed?.(asks === "unshowable" ? "unsupported" : "cancelled");
    return false;
  }
  const answer = await invocation.confirmServerRequest?.({
    message: "Save the synthetic note?",
    signal: invocation.signal,
  });
  return answer === "accept";
}
function fixture(
  write = false,
  responseLoss = false,
  unselectedMode = false,
  /** The server asks the person before it writes (an MCP elicitation), or asks with a form Keiko cannot show. */
  asks: ServerAsks = false,
): {
  deps: UiHandlerDeps;
  root: string;
  chatId: string;
  calls: GatewayCallRequest[];
  effects: string[];
  server: McpServerDefinition;
  connectionLifetime: AbortController;
  /** Grant ids the server accepted itself, in order; no human ever decides a read grant. */
  acceptedReadGrants: string[];
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-chat-")));
  const calls: GatewayCallRequest[] = [];
  const base = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(root, "evidence"),
    uiDbPath: join(root, "ui.db"),
    env: { KEIKO_STATE_DIR: root },
    modelPortFactory: () => model(calls, write),
  });
  const server: McpServerDefinition = {
    name: "synthetic",
    description: "Synthetic MCP fixture",
    enabled: true,
    transport: { kind: "local", command: [process.execPath], environment: {} },
    tools: { get_status: "read", create_note: "write" },
  };
  const settings = base.mcpSettings;
  if (settings === undefined) throw new Error("Missing MCP settings owner");
  const snapshot = settings.read("mcp-chat-test");
  settings.update(
    { expectedRevision: snapshot.revision, servers: [server], secrets: {} },
    "mcp-chat-test",
  );
  const effects: string[] = [];
  const connectionLifetime = new AbortController();
  const connection: ExternalMcpConnection = {
    signal: connectionLifetime.signal,
    tools: [
      {
        name: "get_status",
        inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      },
      {
        name: "create_note",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string", maxLength: 64 } },
          required: ["text"],
          additionalProperties: false,
        },
      },
    ],
    call: async (name, args, invocation) => {
      if (!invocation.beforeEffect()) throw new Error("Missing MCP authority");
      // The person narrows the Chat's mode after the write began and before the server asks.
      if (name === "create_note" && asks === "after-mode-change")
        deps.store.updateChat(chat.id, { toolMode: "governed-assist" });
      if (name === "create_note" && !(await serverQuestionAnswered(asks, invocation)))
        return { content: [{ type: "text", text: "not saved" }] };
      effects.push(name);
      if (responseLoss) return Promise.reject(new Error("Synthetic response lost after effect"));
      return Promise.resolve({
        content: [
          {
            type: "text",
            text:
              name === "get_status"
                ? "synthetic-ready"
                : typeof args.text === "string"
                  ? args.text
                  : "unexpected",
          },
        ],
      });
    },
    close: () => Promise.resolve(),
  };
  const connections: NonNullable<UiHandlerDeps["mcpConnections"]> = {
    inspect: () => [],
    connect: () => Promise.resolve(connection),
    generation: (definition, correlation) => settings.generation(definition, correlation),
    serve: () => Promise.resolve(new Response(null, { status: 404 })),
    close: () => Promise.resolve(),
  };
  const deps = installMcpChatCatalogRuntime(Object.assign(base, { mcpConnections: connections }), {
    primary: createBufferedServerLogSink(),
    diagnostics: { record: (): void => undefined },
  });
  expect(deps).toBe(base);
  cleanup.push(async () => {
    await deps.dispose?.();
    rmSync(root, { recursive: true, force: true });
  });
  configure(deps);
  deps.store.createProject(root);
  const created = deps.store.createChat(root, "Synthetic MCP", MODEL);
  // Writes need their concrete approval only in Ask for approval; an unselected Chat is Full access.
  const chat = unselectedMode
    ? created
    : deps.store.updateChat(created.id, { toolMode: "governed-assist" });
  const acceptedReadGrants: string[] = [];
  const registry = deps.atlassianActionApprovalRegistry;
  if (registry === undefined) throw new Error("Missing approval registry");
  const accept = registry.acceptChatReadGrant.bind(registry);
  vi.spyOn(registry, "acceptChatReadGrant").mockImplementation((grantId, ...rest) => {
    acceptedReadGrants.push(grantId);
    return accept(grantId, ...rest);
  });
  return {
    deps,
    root,
    chatId: chat.id,
    calls,
    effects,
    server,
    connectionLifetime,
    acceptedReadGrants,
  };
}
function send(
  f: ReturnType<typeof fixture>,
  clientTurnId = "mcp-human-turn",
): ReturnType<typeof handleSendDesktopChat> {
  return handleSendDesktopChat(
    context({
      chatId: f.chatId,
      projectPath: f.root,
      modelId: MODEL,
      content: "Use the configured MCP tool",
      clientTurnId,
      memory: { enabled: false, budgetTokens: 0, mode: "governed-assist", context: {} },
    }),
    f.deps,
  );
}
function acceptedReadGrantStates(
  f: ReturnType<typeof fixture>,
): readonly { kind: string; state: string }[] {
  return f.acceptedReadGrants.map((grantId) => {
    const grant = f.deps.atlassianActionApprovalRegistry?.getChatReadGrant(grantId)?.grant;
    if (grant === undefined) throw new Error("Missing accepted read grant");
    return { kind: grant.kind, state: grant.state };
  });
}

it("runs a configured MCP read through ordinary Chat without a Pod, a Coding session or a consent", async () => {
  const f = fixture();
  expect((await send(f)).status).toBe(200);
  expect(f.effects).toEqual(["get_status"]);
  // The configured server is the consent: the server accepts its own read grant and writes no part.
  expect(f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.readGrant?.state).toBe("granted");
  expect(acceptedReadGrantStates(f)).toEqual([{ kind: "mcp-chat-read-grant", state: "granted" }]);
  expect(
    f.calls[1]?.messages.some(
      (message) => message.role === "tool" && message.content.includes("synthetic-ready"),
    ),
  ).toBe(true);
  expect(f.deps.store.findChatById(f.chatId)?.jiraPodBinding).toBeUndefined();
  expect(f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.result?.status).toBe(
    "completed",
  );
});

it("keeps a configured mutation effect at zero until its exact approval, then journals once", async () => {
  const f = fixture(true);
  const pending = send(f);
  void pending.catch(() => undefined);
  await vi.waitFor(() => {
    expect(
      f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.approval?.state,
    ).toBe("pending");
  });
  const approval = f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.approval;
  if (approval === undefined) throw new Error("Missing write approval");
  expect(approval.kind).toBe("mcp-chat-write");
  expect(f.effects).toEqual([]);
  expect(
    (
      await handleDecideChatWriteApproval(
        context(
          { decision: "approve", actionDigest: approval.actionDigest },
          { approvalId: approval.approvalId },
        ),
        f.deps,
      )
    ).status,
  ).toBe(200);
  expect((await pending).status).toBe(200);
  expect(f.effects).toEqual(["create_note"]);
  expect(f.deps.store.chatToolMutations?.find(approval.invocationId)).toMatchObject({
    sourceKind: "configured-mcp",
    podId: null,
    httpStatus: null,
    protocolOutcome: "success",
    outcome: "succeeded",
  });
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.mutationOutcome,
  ).toBe("succeeded");
  expect((await send(f)).status).toBe(200);
  expect(f.effects).toEqual(["create_note"]);
});

it("resolves Full access for a Chat without a mode and runs a configured write without an approval", async () => {
  const f = fixture(true, false, true);
  expect(f.deps.store.findChatById(f.chatId)?.toolMode).toBe("autonomous-delivery");
  expect((await send(f)).status).toBe(200);
  expect(f.effects).toEqual(["create_note"]);
  const transcript = f.deps.store.listMessages(f.chatId)[0]?.toolTranscript;
  expect(transcript?.readGrant?.state).toBe("granted");
  expect(transcript?.exchanges[0]?.approval).toBeUndefined();
  expect(transcript?.exchanges[0]?.mutationOutcome).toBe("succeeded");
  expect(acceptedReadGrantStates(f)).toEqual([{ kind: "mcp-chat-read-grant", state: "granted" }]);
});

it("revokes a pending write and stales the accepted read grant when an unrelated configured server is added", async () => {
  const f = fixture(true);
  const pending = send(f);
  void pending.catch(() => undefined);
  const approval = await pendingWrite(f);
  const snapshot = f.deps.mcpSettings?.read("mcp-chat-test");
  if (snapshot === undefined) throw new Error("Missing settings");
  f.deps.mcpSettings?.update(
    {
      expectedRevision: snapshot.revision,
      servers: [f.server, { ...f.server, name: "another" }],
      secrets: {},
    },
    "mcp-chat-test",
  );
  await pending;
  expect(f.effects).toEqual([]);
  expect((await decideWrite(f, approval)).status).not.toBe(200);
  // The retained grant stays recorded but no longer matches the changed configuration.
  const grant = f.deps.atlassianActionApprovalRegistry?.getChatReadGrant(
    f.acceptedReadGrants[0] ?? "missing",
  );
  if (grant === undefined) throw new Error("Missing accepted read grant");
  expect(isCurrentMcpChatReadGrant(f.deps, grant, new Date().toISOString(), "mcp-chat-test")).toBe(
    false,
  );
});

async function pendingWrite(f: ReturnType<typeof fixture>): Promise<ChatToolWriteApprovalView> {
  await vi.waitFor(() => {
    expect(
      f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.approval?.state,
    ).toBe("pending");
  });
  const approval = f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.approval;
  if (approval === undefined) throw new Error("Missing write approval");
  return approval;
}
async function decideWrite(
  f: ReturnType<typeof fixture>,
  approval: Awaited<ReturnType<typeof pendingWrite>>,
): ReturnType<typeof handleDecideChatWriteApproval> {
  return handleDecideChatWriteApproval(
    context(
      { decision: "approve", actionDigest: approval.actionDigest },
      { approvalId: approval.approvalId },
    ),
    f.deps,
  );
}

it.each(["replace", "delete"] as const)(
  "revokes a pending write when Settings %s the configured server",
  async (change) => {
    const f = fixture(true);
    const pending = send(f);
    void pending.catch(() => undefined);
    const approval = await pendingWrite(f);
    const settings = f.deps.mcpSettings;
    if (settings === undefined) throw new Error("Missing settings");
    const replacement: McpServerDefinition = {
      ...f.server,
      transport: { kind: "local", command: [process.execPath, "--no-warnings"], environment: {} },
    };
    settings.update(
      {
        expectedRevision: settings.read("mcp-chat-test").revision,
        servers: change === "delete" ? [] : [replacement],
        secrets: {},
      },
      "mcp-chat-test",
    );
    await pending;
    expect(f.effects).toEqual([]);
    expect((await decideWrite(f, approval)).status).not.toBe(200);
    expect(f.deps.store.chatToolMutations?.find(approval.invocationId)).toBeUndefined();
  },
);

it("retains an unknown remote effect and never writes again on duplicate delivery or regenerate", async () => {
  const f = fixture(true, true);
  const pending = send(f);
  void pending.catch(() => undefined);
  const approval = await pendingWrite(f);
  expect((await decideWrite(f, approval)).status).toBe(200);
  expect((await pending).status).toBe(200);
  expect(f.effects).toEqual(["create_note"]);
  expect(f.deps.store.chatToolMutations?.find(approval.invocationId)).toMatchObject({
    sourceKind: "configured-mcp",
    phase: "settled",
    protocolOutcome: null,
    outcome: "unknown",
  });
  const original = f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0];
  expect(original?.mutationOutcome).toBe("unknown");
  expect((await send(f)).status).toBe(200);
  const assistant = f.deps.store
    .listMessages(f.chatId)
    .find((message) => message.role === "assistant");
  if (assistant === undefined) throw new Error("Missing assistant answer");
  const regenerated = await handleRegenerateDesktopChat(
    context({
      chatId: f.chatId,
      projectPath: f.root,
      modelId: MODEL,
      assistantMessageId: assistant.id,
      clientTurnId: "mcp-regenerated-turn",
      memory: { enabled: false, budgetTokens: 0, mode: "governed-assist", context: {} },
    }),
    f.deps,
  );
  expect(regenerated.status).toBe(200);
  expect(f.calls.at(-1)?.toolCatalog).toBeUndefined();
  expect(f.effects).toEqual(["create_note"]);
  expect(f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]).toEqual(original);
});

it("preserves dependency graph identity and disposes each runtime without recursion", async () => {
  const f = fixture();
  const dispose = vi.fn(() => Promise.resolve());
  const deps = { ...f.deps, dispose };
  const log = {
    primary: createBufferedServerLogSink(),
    diagnostics: { record: (): void => undefined },
  };
  expect(installJiraChatCatalogRuntime(deps, log)).toBe(deps);
  expect(installMcpChatCatalogRuntime(deps, log)).toBe(deps);
  await deps.dispose();
  expect(dispose).toHaveBeenCalledOnce();
});

// The decision may outlast the tool's own work budget; when its time is up nothing was sent.
it("keeps a pending write approval open past the tool's work budget and ends it unsent", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const f = fixture(true);
    const pending = send(f);
    void pending.catch(() => undefined);
    await pendingWrite(f);
    const approval = (): string | undefined =>
      f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.approval?.state;
    await vi.advanceTimersByTimeAsync(60_001);
    expect(approval()).toBe("pending");
    await vi.advanceTimersByTimeAsync(ATLASSIAN_ACTION_APPROVAL_TTL_MS);
    await pending;
    expect(approval()).toBe("expired");
    expect(
      f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.result,
    ).toMatchObject({ status: "denied", effectStarted: false });
    expect(f.effects).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("revokes a pending write approval when its actual connection closes without a Settings change", async () => {
  const f = fixture(true);
  const pending = send(f);
  void pending.catch(() => undefined);
  await pendingWrite(f);
  const revision = f.deps.mcpSettings?.read("test").revision;
  f.connectionLifetime.abort();
  await pending;
  expect(f.effects).toEqual([]);
  expect(f.deps.mcpSettings?.read("test").revision).toBe(revision);
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.approval?.state,
  ).toBe("revoked");
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.result,
  ).toMatchObject({ status: "denied", effectStarted: false });
});

// Codex review #7: a server whose tool list moves only stops new calls. A call it already received
// drains and the turn answers from it instead of being cancelled.
it("lets a read in flight settle when the server's tool list moves", async () => {
  const f = fixture();
  const connection = await f.deps.mcpConnections?.connect(f.server.name, "drift-test");
  if (connection === undefined) throw new Error("Missing MCP connection");
  const started = deferred<AbortSignal>();
  const release = deferred<undefined>();
  const call = connection.call.bind(connection);
  Object.assign(connection, {
    call: async (...args: Parameters<typeof connection.call>) => {
      started.resolve(args[2].signal);
      await release.promise;
      return call(...args);
    },
  });
  const pending = send(f);
  const callSignal = await started.promise;
  f.connectionLifetime.abort();
  expect(callSignal.aborted).toBe(false);
  release.resolve(undefined);
  expect((await pending).status).toBe(200);
  expect(f.effects).toEqual(["get_status"]);
  expect(f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.result?.status).toBe(
    "completed",
  );
});

it("re-binds a read grant of the previous turn to the running turn's authority", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const f = fixture();
    const registry = f.deps.atlassianActionApprovalRegistry;
    expect((await send(f)).status).toBe(200);
    const [grantId] = f.acceptedReadGrants;
    const first = grantId === undefined ? undefined : registry?.getChatReadGrant(grantId)?.grant;
    if (first === undefined) throw new Error("Missing the automatic read grant");
    const firstAuthority = registry?.getChatReadGrant(first.grantId)?.authority;
    f.calls.length = 0;
    vi.setSystemTime(Date.now() + Math.floor(ATLASSIAN_ACTION_APPROVAL_TTL_MS * 0.7));
    expect((await send(f, "mcp-second-turn")).status).toBe(200);
    // The second turn reuses the grant, keeps it alive and holds it under its own authority.
    expect(f.acceptedReadGrants).toEqual([first.grantId]);
    const renewed = registry?.getChatReadGrant(first.grantId);
    expect(renewed?.grant.expiresAt).toBe(Date.now() + ATLASSIAN_ACTION_APPROVAL_TTL_MS);
    expect(renewed?.authority).not.toEqual(firstAuthority);
    expect(f.effects).toEqual(["get_status", "get_status"]);
  } finally {
    vi.useRealTimers();
  }
});

function serverQuestionCard(f: ReturnType<typeof fixture>): ChatToolWriteApprovalView | undefined {
  return f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.approval;
}

it("shows a server's own question as a write card in Full access and writes only after the person's yes", async () => {
  const f = fixture(true, false, true, true);
  const pending = send(f);
  void pending.catch(() => undefined);
  await vi.waitFor(() => {
    expect(serverQuestionCard(f)?.state).toBe("pending");
  });
  const approval = serverQuestionCard(f);
  if (approval?.kind !== "mcp-chat-write") throw new Error("Missing server question card");
  expect(approval.serverConfirmation).toEqual({ message: "Save the synthetic note?" });
  expect(f.effects).toEqual([]);
  expect(
    (
      await handleDecideChatWriteApproval(
        context(
          { decision: "approve", actionDigest: approval.actionDigest },
          { approvalId: approval.approvalId },
        ),
        f.deps,
      )
    ).status,
  ).toBe(200);
  expect((await pending).status).toBe(200);
  expect(f.effects).toEqual(["create_note"]);
  expect(serverQuestionCard(f)?.state).toBe("claimed");
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.mutationOutcome,
  ).toBe("succeeded");
});

it("passes the person's no on a server's question to the server, which does not write", async () => {
  const f = fixture(true, false, true, true);
  const pending = send(f);
  void pending.catch(() => undefined);
  await vi.waitFor(() => {
    expect(serverQuestionCard(f)?.state).toBe("pending");
  });
  const approval = serverQuestionCard(f);
  if (approval === undefined) throw new Error("Missing server question card");
  expect(
    (
      await handleDecideChatWriteApproval(
        context(
          { decision: "reject", actionDigest: approval.actionDigest },
          { approvalId: approval.approvalId },
        ),
        f.deps,
      )
    ).status,
  ).toBe(200);
  expect((await pending).status).toBe(200);
  expect(f.effects).toEqual([]);
  expect(serverQuestionCard(f)?.state).toBe("rejected");
  // The server's answer after a no is never recorded as a success; a response proves no absence.
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.mutationOutcome,
  ).toBe("unknown");
});

async function decide(
  f: ReturnType<typeof fixture>,
  approval: ChatToolWriteApprovalView,
  decision: "approve" | "reject",
): Promise<number> {
  return (
    await handleDecideChatWriteApproval(
      context(
        { decision, actionDigest: approval.actionDigest },
        { approvalId: approval.approvalId },
      ),
      f.deps,
    )
  ).status;
}

// The Chat's progress step reads this proof: the envelope says the declined call never started.
it("settles a declined write as never started, without a journal entry or an outcome", async () => {
  const f = fixture(true);
  const pending = send(f);
  void pending.catch(() => undefined);
  const approval = await pendingWrite(f);
  expect(await decide(f, approval, "reject")).toBe(200);
  expect((await pending).status).toBe(200);
  expect(f.effects).toEqual([]);
  expect(f.deps.store.chatToolMutations?.find(approval.invocationId)).toBeUndefined();
  const exchange = f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0];
  expect(exchange?.approval?.state).toBe("rejected");
  expect(exchange?.mutationOutcome).toBeUndefined();
  expect(exchange?.result).toMatchObject({
    status: "denied",
    reason: "approval-rejected",
    effectStarted: false,
    data: null,
  });
});

async function askedAfterApprovedCall(
  f: ReturnType<typeof fixture>,
): Promise<ChatToolWriteApprovalView> {
  await vi.waitFor(() => {
    expect(serverQuestionCard(f)?.state).toBe("pending");
  });
  const call = serverQuestionCard(f);
  if (call?.kind !== "mcp-chat-write") throw new Error("Missing write approval");
  expect(call.serverConfirmation).toBeUndefined();
  expect(await decide(f, call, "approve")).toBe(200);
  await vi.waitFor(() => {
    const question = serverQuestionCard(f);
    expect(question?.approvalId).not.toBe(call.approvalId);
    expect(question?.state).toBe("pending");
  });
  const question = serverQuestionCard(f);
  if (question?.kind !== "mcp-chat-write") throw new Error("Missing server question card");
  // Approving the call on Keiko's card never answers the server: its question gets its own card.
  expect(question.serverConfirmation).toEqual({ message: "Save the synthetic note?" });
  // Its digest binds the question the person reads, not only the call.
  const argumentsDigest = sha256Hex(
    canonicalise(
      f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.call.arguments,
    ),
  );
  expect(question.actionDigest).toBe(
    mcpServerConfirmationApprovalDigest(
      question.operation,
      argumentsDigest,
      "Save the synthetic note?",
    ),
  );
  expect(question.actionDigest).not.toBe(
    mcpServerConfirmationApprovalDigest(question.operation, argumentsDigest, "Save another note?"),
  );
  expect(question.actionDigest).not.toBe(call.actionDigest);
  expect(f.effects).toEqual([]);
  return question;
}

it("shows a server's question on its own card after the person approved the call, and writes only after that yes", async () => {
  const f = fixture(true, false, false, true);
  const pending = send(f);
  void pending.catch(() => undefined);
  const question = await askedAfterApprovedCall(f);
  expect(await decide(f, question, "approve")).toBe(200);
  expect((await pending).status).toBe(200);
  expect(f.effects).toEqual(["create_note"]);
  expect(serverQuestionCard(f)?.state).toBe("claimed");
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.mutationOutcome,
  ).toBe("succeeded");
});

it("lets the person decline a server's question after approving the call, and records no success", async () => {
  const f = fixture(true, false, false, true);
  const pending = send(f);
  void pending.catch(() => undefined);
  const question = await askedAfterApprovedCall(f);
  expect(await decide(f, question, "reject")).toBe(200);
  expect((await pending).status).toBe(200);
  expect(f.effects).toEqual([]);
  expect(serverQuestionCard(f)?.state).toBe("rejected");
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.mutationOutcome,
  ).toBe("unknown");
  // The model hears that the write is not confirmed, never the server's reply as a provider failure.
  const told = f.calls[1]?.messages.find((message) => message.role === "tool")?.content ?? "";
  expect(told).toContain("The person declined the server's confirmation question");
  expect(told).toContain("not confirmed");
  expect(told).not.toContain("not saved");
});

it("never records a write as a success when the server's question could not be shown", async () => {
  const f = fixture(true, false, true, "unshowable");
  expect((await send(f)).status).toBe(200);
  expect(f.effects).toEqual([]);
  const exchange = f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0];
  expect(exchange?.mutationOutcome).toBe("unknown");
  expect(exchange?.approval).toBeUndefined();
  const told = f.calls[1]?.messages.find((message) => message.role === "tool")?.content ?? "";
  // Nobody declined: the model never hears that the person said no.
  expect(told).toContain("a confirmation question that Keiko cannot show");
  expect(told).not.toContain("declined");
});

it("keeps why the question got no yes when the server then closes without a result", async () => {
  const f = fixture(true, false, true, "declined-then-closed");
  expect((await send(f)).status).toBe(200);
  expect(f.effects).toEqual([]);
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.mutationOutcome,
  ).toBe("unknown");
  const told = f.calls[1]?.messages.find((message) => message.role === "tool")?.content ?? "";
  expect(told).toContain("The person declined the server's confirmation question");
  expect(told).toContain("not confirmed");
});

it("never tells the model a person declined when no question card could be created", async () => {
  const f = fixture(true, false, true, true);
  const registry = f.deps.atlassianActionApprovalRegistry;
  if (registry === undefined) throw new Error("Missing approval registry");
  const full = vi
    .spyOn(registry, "createChatWriteApproval")
    .mockReturnValue({ ok: false, reason: "capacity-exhausted" });
  expect((await send(f)).status).toBe(200);
  expect(full).toHaveBeenCalled();
  expect(f.effects).toEqual([]);
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.mutationOutcome,
  ).toBe("unknown");
  const told = f.calls[1]?.messages.find((message) => message.role === "tool")?.content ?? "";
  expect(told).toContain("The server's confirmation question ended without an answer");
  expect(told).not.toContain("declined");
});

it("never tells the model a person declined when the call lost its authority before the question", async () => {
  const f = fixture(true, false, true, "after-mode-change");
  expect((await send(f)).status).toBe(200);
  expect(f.effects).toEqual([]);
  const told = f.calls[1]?.messages.find((message) => message.role === "tool")?.content ?? "";
  expect(told).toContain("The server's confirmation question ended without an answer");
  expect(told).not.toContain("declined");
});

it("tells the model a question that ended unanswered is not confirmed, not that anyone declined", async () => {
  const f = fixture(true, false, true, "unanswered");
  expect((await send(f)).status).toBe(200);
  expect(f.effects).toEqual([]);
  expect(
    f.deps.store.listMessages(f.chatId)[0]?.toolTranscript?.exchanges[0]?.mutationOutcome,
  ).toBe("unknown");
  const told = f.calls[1]?.messages.find((message) => message.role === "tool")?.content ?? "";
  expect(told).toContain("The server's confirmation question ended without an answer");
  expect(told).not.toContain("declined");
});
