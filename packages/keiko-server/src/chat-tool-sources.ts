import { resolveCurrentKnowledgeChatAuthority } from "./knowledge-chat-authority.js";
import {
  createKnowledgeChatAdmission,
  knowledgeChatConsumerPort,
} from "./knowledge-chat-consumer.js";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { createKeikoToolCatalog, compileToolProjection } from "@oscharko-dev/keiko-tool-catalog";
import {
  NATIVE_TOOL_CATALOG_RUNTIME,
  type CatalogJsonValue,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ToolConsumerContext,
  ToolEffectGuard,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import type {
  ChatToolReadGrantView,
  ChatToolWriteApprovalView,
} from "@oscharko-dev/keiko-contracts";
import type { UiHandlerDeps } from "./deps.js";
import type { JiraChatTurnReviewPorts } from "./atlassian/jiraChatToolTurn.js";
import type {
  CatalogConsumer,
  CatalogConsumerPort,
  CatalogHandlerContext,
  CatalogToolBinderInput,
  CatalogToolHandlerBinding,
} from "./tool-catalog/catalogToolPorts.js";
import type { ManagedProviderCatalog } from "./tool-catalog/managedProviderCatalog.js";
import { requireDispatch } from "./tool-catalog/catalogToolErrors.js";
import {
  createJiraChatCatalogAdmission,
  jiraChatCatalogConsumerPort,
  type JiraChatCatalogAction,
  type JiraChatCatalogConsumer,
  type JiraChatCatalogContext,
} from "./atlassian/jiraChatCatalogConsumer.js";
import { resolveCurrentJiraChatAuthority } from "./atlassian/jiraChatAuthority.js";
import { createMcpChatCatalogAdmission } from "./mcp/mcpChatCatalogAdmission.js";
import {
  mcpChatCatalogConsumerPort,
  type McpChatCatalogAction,
  type McpChatCatalogConsumer,
  type McpChatCatalogContext,
} from "./mcp/mcpChatCatalogConsumer.js";
import { resolveCurrentMcpChatAuthority } from "./mcp/mcpChatAuthority.js";
import { chatApprovalContinuationIsLive } from "./chat-approval-continuation-state.js";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type { NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import type { McpChatCatalog } from "./mcp/mcpChatCatalogRuntime.js";

export interface ChatSourcesContext extends ToolConsumerContext {
  readonly primaryKind?: "jira" | "knowledge";
  readonly meterModel?: (model: ModelPort) => ModelPort;
  readonly knowledgeReviewModelId?: () => string | undefined;
  readonly confirmModelOperation?: (response: NormalizedResponse) => void;
  readonly retainDraftProgress?: JiraChatCatalogContext["retainDraftProgress"];
  readonly selectJiraOperations?: JiraChatCatalogContext["selectJiraOperations"];
  readonly selectedJiraOperations?: JiraChatCatalogContext["selectedJiraOperations"];
  readonly jiraDiscoveryResultFits?: JiraChatCatalogContext["jiraDiscoveryResultFits"];
  readonly reportBatchProgress?: JiraChatCatalogContext["reportBatchProgress"];
  readonly remainingModelCalls?: JiraChatCatalogContext["remainingModelCalls"];
  readonly citationSources?: JiraChatCatalogContext["citationSources"];
  readonly jira: JiraChatCatalogContext;
  readonly mcp: McpChatCatalogContext;
}
type SourceAction = JiraChatCatalogAction | McpChatCatalogAction;
export interface ChatSourcesConsumer extends CatalogConsumer {
  readonly context: ChatSourcesContext;
  readonly action: SourceAction;
  readonly guard: ToolEffectGuard & {
    readonly write?: {
      readonly action: SourceAction;
      readonly beforeMutation: (itemRef?: string) => boolean;
      readonly source?: import("./atlassian/jiraChatRequirementBinding.js").PreparedJiraSource;
      readonly confirmServerRequest?: McpChatCatalogConsumer["guard"]["write"] extends infer W
        ? W extends { readonly confirmServerRequest?: infer C }
          ? C
          : never
        : never;
    };
  };
}
type SourcePorts = Pick<
  CatalogToolBinderInput<ChatSourcesConsumer>,
  "authorityPort" | "approvalPort"
>;
const DENIED = { ok: false, reason: "authority-invalid" } as const;

export function createChatSourcesConsumerPort(
  jiraConsumer: CatalogConsumerPort<JiraChatCatalogConsumer> = jiraChatCatalogConsumerPort,
): CatalogConsumerPort<ChatSourcesConsumer> {
  const captureSourceAction = (value: CatalogJsonValue): SourceAction | undefined =>
    jiraConsumer.captureApprovedAction(value) ??
    mcpChatCatalogConsumerPort.captureApprovedAction(value);
  return {
    scope: (context) => ({
      kind: "chat-tools",
      jira: (context.primaryKind === "knowledge"
        ? knowledgeChatConsumerPort
        : jiraChatCatalogConsumerPort
      ).scope(context.jira),
      mcp: mcpChatCatalogConsumerPort.scope(context.mcp),
    }),
    staleReason: "consumer-stale",
    requiredEffects: () => ["connector-access"],
    captureAction: (handler, value): SourceAction | undefined => {
      const action = captureSourceAction(value);
      if (action === undefined) return undefined;
      const name = "tool" in action ? action.tool : action.name;
      return handler.binding?.catalogAction === name ? action : undefined;
    },
    captureApprovedAction: captureSourceAction,
  };
}
export const chatSourcesConsumerPort = createChatSourcesConsumerPort();

const OPTIONAL_INVOCATION_KEYS = [
  "meterModel",
  "retainDraftProgress",
  "selectJiraOperations",
  "selectedJiraOperations",
  "jiraDiscoveryResultFits",
  "reportBatchProgress",
  "remainingModelCalls",
  "knowledgeReviewModelId",
  "confirmModelOperation",
  "citationSources",
] as const;
type OptionalInvocationKey = (typeof OPTIONAL_INVOCATION_KEYS)[number];

function invocationFields(
  context: CatalogHandlerContext<ChatSourcesConsumer>,
): Pick<
  CatalogHandlerContext<ChatSourcesConsumer>,
  | "actionId"
  | "invocationId"
  | "signal"
  | "beforeEffect"
  | "pageSequence"
  | "createCursor"
  | "meterModel"
  | "knowledgeReviewModelId"
  | "confirmModelOperation"
  | "retainDraftProgress"
  | "selectJiraOperations"
  | "selectedJiraOperations"
  | "jiraDiscoveryResultFits"
  | "reportBatchProgress"
  | "remainingModelCalls"
  | "citationSources"
> {
  const optional: Partial<Pick<CatalogHandlerContext<ChatSourcesConsumer>, OptionalInvocationKey>> =
    {};
  for (const key of OPTIONAL_INVOCATION_KEYS) {
    if (context[key] !== undefined) Object.assign(optional, { [key]: context[key] });
  }
  return {
    ...optional,
    actionId: context.actionId,
    invocationId: context.invocationId,
    signal: context.signal,
    beforeEffect: context.beforeEffect,
    pageSequence: context.pageSequence,
    createCursor: context.createCursor,
  };
}
function jiraGuard(guard: ChatSourcesConsumer["guard"]): JiraChatCatalogConsumer["guard"] {
  const write = guard.write;
  if (write === undefined) return { check: guard.check };
  requireDispatch("tool" in write.action, "denied", "authority-invalid");
  return {
    check: guard.check,
    write: {
      action: write.action,
      beforeMutation: write.beforeMutation,
      ...(write.source === undefined ? {} : { source: write.source }),
    },
  };
}
function mcpGuard(guard: ChatSourcesConsumer["guard"]): McpChatCatalogConsumer["guard"] {
  const write = guard.write;
  if (write === undefined) return { check: guard.check };
  requireDispatch(!("tool" in write.action), "denied", "authority-invalid");
  return {
    check: guard.check,
    write: {
      action: write.action,
      beforeMutation: write.beforeMutation,
      ...(write.confirmServerRequest === undefined
        ? {}
        : { confirmServerRequest: write.confirmServerRequest }),
    },
  };
}
function jiraBinding(
  binding: CatalogToolHandlerBinding<JiraChatCatalogConsumer>,
): CatalogToolHandlerBinding<ChatSourcesConsumer> {
  return {
    ...binding,
    execute: (args, context) =>
      binding.execute(args, {
        ...context.jira,
        ...invocationFields(context),
        mutationGuard: jiraGuard(context.mutationGuard),
      }),
  };
}
function mcpBinding(
  binding: CatalogToolHandlerBinding<McpChatCatalogConsumer>,
): CatalogToolHandlerBinding<ChatSourcesConsumer> {
  return {
    ...binding,
    execute: (args, context) =>
      binding.execute(args, {
        ...context.mcp,
        ...invocationFields(context),
        mutationGuard: mcpGuard(context.mutationGuard),
      }),
  };
}

/** Recompile one projection; the application-owned SDK hosts and provider bindings remain owners. */
export function combineChatCatalogs(
  jira: ManagedProviderCatalog<JiraChatCatalogConsumer>,
  mcp: McpChatCatalog,
): ManagedProviderCatalog<ChatSourcesConsumer> {
  const profile = { id: "chat-tools", version: 1 };
  const entries = [jira.projection, mcp.projection].flatMap((projection) =>
    projection.tools.map(({ alias, ...descriptor }) => ({ alias, descriptor })),
  );
  const catalog = createKeikoToolCatalog(
    [
      {
        profile,
        adapterDialect: { id: "gateway-json-schema", version: 1 },
        adapterRuntime: NATIVE_TOOL_CATALOG_RUNTIME,
        entries,
      },
    ],
    [],
    { referenceTimeMs: Date.now() },
  );
  return {
    catalog,
    projection: compileToolProjection(catalog, profile),
    handlerBindings: [
      ...jira.handlerBindings.map(jiraBinding),
      ...mcp.handlerBindings.map(mcpBinding),
    ],
    close: () => Promise.resolve(),
  };
}

export function chatSourcesAuthorityDigest(
  context: Pick<ChatSourcesContext, "jira" | "mcp">,
): string {
  return sha256Hex(canonicalise([context.jira.authorityReference, context.mcp.authorityReference]));
}
export function currentChatSources(deps: UiHandlerDeps, context: ChatSourcesContext): boolean {
  const now = new Date().toISOString();
  return (
    !context.signal.aborted &&
    (context.primaryKind === "knowledge"
      ? resolveCurrentKnowledgeChatAuthority
      : resolveCurrentJiraChatAuthority)(
      deps,
      context.jira.chatId,
      context.jira.authorityReference,
      now,
      context.correlationId,
    ).ok &&
    resolveCurrentMcpChatAuthority(
      deps,
      context.mcp.chatId,
      context.mcp.authorityReference,
      now,
      context.correlationId,
    ).ok &&
    (context.jira.userMessageId === undefined ||
      chatApprovalContinuationIsLive(deps.store, context.jira.userMessageId))
  );
}
interface AdmissionOptions {
  readonly deps: UiHandlerDeps;
  readonly context: () => ChatSourcesContext;
  readonly tools: McpChatCatalog["tools"];
  readonly requestReadConsent: (grant: ChatToolReadGrantView, signal: AbortSignal) => Promise<void>;
  readonly requestWriteConsent: (
    approval: ChatToolWriteApprovalView,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly reviewableWrite: (action: SourceAction) => boolean;
  /** An MCP server's retirement ends its consent cards still waiting (Codex review #7). */
  readonly retired?: (serverName: string) => AbortSignal;
  readonly draftItemRefs?: (action: SourceAction) => readonly string[] | undefined;
  /** Jira's review preparation stays with its source; external MCP approvals keep their own ports. */
  readonly jiraReview?: JiraChatTurnReviewPorts;
}
function jointGuard(
  guard: ChatSourcesConsumer["guard"],
  current: () => boolean,
): ChatSourcesConsumer["guard"] {
  const check = (): boolean => current() && guard.check();
  const write = guard.write;
  return write === undefined
    ? { check }
    : {
        check,
        write: {
          action: write.action,
          ...(write.source === undefined ? {} : { source: write.source }),
          beforeMutation: (itemRef) => check() && write.beforeMutation(itemRef) && check(),
          ...(write.confirmServerRequest === undefined
            ? {}
            : { confirmServerRequest: write.confirmServerRequest }),
        },
      };
}

function sourceAdmissions(options: AdmissionOptions): {
  readonly jira: ReturnType<typeof createJiraChatCatalogAdmission>;
  readonly mcp: ReturnType<typeof createMcpChatCatalogAdmission>;
} {
  const primary = {
    ...options,
    now: Date.now,
    context: (): JiraChatCatalogContext => ({
      ...options.context().jira,
      signal: options.context().signal,
    }),
  };
  const jira =
    options.context().primaryKind === "knowledge"
      ? createKnowledgeChatAdmission(primary)
      : createJiraChatCatalogAdmission({ ...primary, ...options.jiraReview });
  const mcp = createMcpChatCatalogAdmission({
    ...options,
    now: Date.now,
    context: () => ({ ...options.context().mcp, signal: options.context().signal }),
  });
  return { jira, mcp };
}

/** A private source map delegates admission while the binder and harness account once per call. */
export function createChatSourcesAdmission(options: AdmissionOptions): SourcePorts {
  const { jira, mcp } = sourceAdmissions(options);
  const current = (capability: string | undefined): boolean =>
    capability === options.context().authority &&
    currentChatSources(options.deps, options.context());
  const ports: SourcePorts = {
    authorityPort: {
      preview: (capability, action) => {
        if (!current(capability)) return DENIED;
        return "tool" in action
          ? jira.authorityPort.preview(options.context().jira.authority, action)
          : mcp.authorityPort.preview(options.context().mcp.authority, action);
      },
      admit: (capability, action) => {
        if (!current(capability)) return DENIED;
        const admission =
          "tool" in action
            ? jira.authorityPort.admit(options.context().jira.authority, action)
            : mcp.authorityPort.admit(options.context().mcp.authority, action);
        return admission.ok
          ? {
              ok: true,
              mutationGuard: jointGuard(admission.mutationGuard, () => current(capability)),
            }
          : admission;
      },
    },
    approvalPort: {
      available: (action, context) =>
        current(context.authority) &&
        ("tool" in action
          ? jira.approvalPort.available(action, context.jira)
          : mcp.approvalPort.available(action, context.mcp)),
      request: async (action, context) => {
        if (context.signal.aborted || !current(context.authority)) return undefined;
        return "tool" in action
          ? jira.approvalPort.request(action, { ...context.jira, signal: context.signal })
          : mcp.approvalPort.request(action, { ...context.mcp, signal: context.signal });
      },
      preflight: async (action, context) => {
        if ("tool" in action)
          await jira.approvalPort.preflight?.(action, { ...context.jira, signal: context.signal });
        else await mcp.approvalPort.preflight?.(action, { ...context.mcp, signal: context.signal });
      },
    },
  };
  return ports;
}
