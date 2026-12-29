import { askHumanScopeId } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  ASK_HUMAN_INPUT_SCHEMA,
  ASK_HUMAN_TOOL_DESCRIPTION,
  ASK_HUMAN_TOOL_NAME,
  type AskHumanCallResult,
  type AskHumanUnknownRequest,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { CHAT_TOOL_TURN_RUNTIME_MS_MAX } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import {
  TOOL_CATALOG_LIMITS,
  type CatalogJsonObject,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpTool } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { askHumanResultRecord } from "@oscharko-dev/keiko-mcp";
import {
  compileExternalCatalogSchema,
  createToolDescriptor,
  createToolRef,
} from "@oscharko-dev/keiko-tool-catalog";
import {
  jiraChatCatalogRoutes,
  type JiraChatCatalogConsumer,
} from "../atlassian/jiraChatCatalogConsumer.js";
import type { UiHandlerDeps } from "../deps.js";
import { defaultServerDiagnosticSink } from "../diagnostics-log.js";
import {
  createLocalChatSourceCatalogRuntime,
  type LocalChatSourceCatalogRuntime,
} from "../local-chat-source-consumer.js";
import { processServerLogSink } from "../process-log-sink.js";
import { requireDispatch } from "../tool-catalog/catalogToolErrors.js";
import type {
  CatalogHandlerContext,
  CatalogHandlerResult,
} from "../tool-catalog/catalogToolPorts.js";
import { productAskHuman, type AskHumanTurn } from "./product.js";
import { waitForAskHumanSettlement } from "./settlement.js";

type Context = CatalogHandlerContext<JiraChatCatalogConsumer>;
const ACTION = ASK_HUMAN_TOOL_NAME;
export const ASK_HUMAN_CHAT_TOOL_ID = "keiko.askhuman.request";
const PROFILE = { id: "ask-human-chat", version: 1 } as const;

let declaration: ReturnType<typeof createToolDescriptor> | undefined;
export function askHumanChatDescriptor(): ReturnType<typeof createToolDescriptor> {
  declaration ??= createToolDescriptor({
    toolRef: createToolRef(ASK_HUMAN_CHAT_TOOL_ID, 1),
    description: ASK_HUMAN_TOOL_DESCRIPTION,
    inputSchema: compileExternalCatalogSchema(ASK_HUMAN_INPUT_SCHEMA),
    resultSchema: { type: "object", properties: {}, required: [], additionalProperties: true },
    effects: ["connector-access"],
    actionMapping: [{ action: ACTION, effects: ["connector-access"] }],
    policyReferences: ["adr-0188"],
    handlerRequirement: { id: ACTION, contractVersion: 1 },
    bounds: {
      maxArgumentBytes: TOOL_CATALOG_LIMITS.maxArgumentBytes,
      maxResultBytes: TOOL_CATALOG_LIMITS.maxResultBytes,
      maxResultCount: 1,
      maxDurationMs: CHAT_TOOL_TURN_RUNTIME_MS_MAX,
    },
    idempotency: "server-key-required",
    cancellation: "before-effect",
  });
  return declaration;
}

function tool(deps: UiHandlerDeps): ManagedMcpTool<Context> {
  return {
    name: ACTION,
    title: "Ask Human",
    risk: "read",
    annotations: { openWorldHint: false },
    descriptor: askHumanChatDescriptor(),
    execute: async (args, context) => ({ data: await askFromLocalCatalog(deps, args, context) }),
  };
}

function askFromLocalCatalog(
  deps: UiHandlerDeps,
  args: CatalogJsonObject,
  context: Context,
): Promise<CatalogJsonObject> {
  const product = productAskHuman(deps);
  const scope: AskHumanTurn = {
    surface: "chat",
    scopeId: askHumanScopeId({ surface: "chat", chatId: context.chatId }),
    runId: context.runId,
    correlationId: context.correlationId,
  };
  const authorized = (): boolean =>
    !context.signal.aborted &&
    context.askHumanBrowserCurrent?.() === true &&
    context.beforeEffect();
  requireDispatch(product !== undefined, "denied", "effect-denied");
  return requestChatInformation(product, scope, args, authorized, context.signal);
}

export async function requestChatInformation(
  product: NonNullable<ReturnType<typeof productAskHuman>>,
  scope: AskHumanTurn,
  args: unknown,
  authorized: () => boolean,
  signal: AbortSignal,
): Promise<CatalogJsonObject> {
  requireDispatch(product.isEnabled() && authorized(), "denied", "effect-denied");
  let result: AskHumanCallResult | AskHumanUnknownRequest = await product.ask(
    scope,
    args,
    () => authorized() && product.isEnabled(),
  );
  if (result.status === "pending") {
    const { requestId } = result;
    await waitForAskHumanSettlement(product, scope, requestId, signal);
    if (!authorized()) {
      product.store.preserveUndelivered(scope.surface, scope.runId, requestId);
      requireDispatch(false, "denied", "effect-denied");
    }
    const received = await product.status(scope, requestId, authorized);
    // The effect guard still runs after admission. Only this call knows its answer has not left.
    const current = authorized();
    if (!current)
      product.store.preserveUndelivered(scope.surface, scope.runId, requestId, received.resumed);
    requireDispatch(current, "denied", "effect-denied");
    result = received.result;
  } else requireDispatch(authorized(), "denied", "effect-denied");
  return askHumanResultRecord(result);
}

export function createAskHumanChatCatalog(deps: UiHandlerDeps): LocalChatSourceCatalogRuntime {
  const askTool = tool(deps);
  const routes = jiraChatCatalogRoutes([ACTION]).map((route) => ({
    ...route,
    resultFor: (data: CatalogJsonObject, context: Context): CatalogHandlerResult => {
      requireDispatch(context.beforeEffect(), "denied", "effect-denied");
      return {
        data,
        page: { truncated: false, reason: "none", cursor: null } as const,
        resultCount: 1,
      };
    },
  }));
  return createLocalChatSourceCatalogRuntime(
    {
      provider: { id: "ask-human", tools: () => [askTool] },
      routes,
      profile: PROFILE,
    },
    {
      primary: deps.activityLog ?? processServerLogSink(),
      diagnostics: deps.diagnostics ?? defaultServerDiagnosticSink,
    },
  );
}
