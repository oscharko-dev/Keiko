import {
  askHumanScopeId,
  ASK_HUMAN_TOOL_NAME,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  NATIVE_TOOL_CATALOG_RUNTIME,
  type CatalogJsonValue,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ToolConsumerActionIdentity,
  ToolConsumerContext,
  ToolEffectGuard,
  ToolAuthorityAvailability,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { compileToolProjection, createKeikoToolCatalog } from "@oscharko-dev/keiko-tool-catalog";
import type { UiHandlerDeps } from "../deps.js";
import { isAcceptedChatToolTurn } from "../chat-tool-authority.js";
import type { ChatMessage } from "../store/index.js";
import { createCatalogToolBinder } from "../tool-catalog/catalogToolDispatch.js";
import { requireDispatch } from "../tool-catalog/catalogToolErrors.js";
import { primaryCatalogApproval } from "../tool-catalog/catalogPrimaryApproval.js";
import type {
  CatalogConsumer,
  CatalogHandlerResult,
  CatalogBoundAuthorityPort,
  CatalogToolBinder,
  CatalogToolBinderInput,
  CatalogToolBinderOptions,
  CatalogToolHandlerBinding,
} from "../tool-catalog/catalogToolPorts.js";
import type { ManagedProviderCatalog } from "../tool-catalog/managedProviderCatalog.js";
import { askHumanChatDescriptor, requestChatInformation } from "./chat-catalog.js";
import { productAskHuman, type ProductAskHuman } from "./product.js";

const ACTION = ASK_HUMAN_TOOL_NAME;
type Projection = Pick<ManagedProviderCatalog<CatalogConsumer>, "catalog" | "projection">;

export interface ChatAskHumanSupplement {
  readonly product: ProductAskHuman;
  readonly chatId: string;
  readonly current: () => boolean;
}

export function prepareChatAskHuman(
  deps: UiHandlerDeps,
  message: ChatMessage,
): ChatAskHumanSupplement | undefined {
  const product = productAskHuman(deps);
  const browser = deps.chatAskHumanBrowserCurrent;
  if (product?.isEnabled() !== true || browser?.() !== true) return undefined;
  return {
    product,
    chatId: message.chatId,
    current: () => browser() && currentChat(deps, message),
  };
}

function currentChat(deps: UiHandlerDeps, message: ChatMessage): boolean {
  const chat = deps.store.findChatById(message.chatId);
  return (
    chat !== undefined &&
    chat.status !== "closed" &&
    isAcceptedChatToolTurn(deps, {
      chatId: message.chatId,
      userMessageId: message.id,
      startedAtMs: message.timestamp,
      nowMs: Date.now(),
      correlationId: message.id,
    })
  );
}

export function withAskHumanProjection(
  primary: Projection,
  supplement: ChatAskHumanSupplement | undefined,
): Projection {
  if (supplement === undefined) return primary;
  const { profile, tools } = primary.projection;
  const entries = [
    ...tools.map(({ alias, ...descriptor }) => ({ alias, descriptor })),
    { alias: ACTION, descriptor: askHumanChatDescriptor() },
  ];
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
  return { catalog, projection: compileToolProjection(catalog, profile) };
}

interface InformationAction extends ToolConsumerActionIdentity {
  readonly requestInformation: true;
  readonly argumentsDigest: string;
}

interface Supplemented<Primary extends CatalogConsumer> extends CatalogConsumer {
  readonly context: Primary["context"];
  readonly action: Primary["action"] | InformationAction;
  readonly guard:
    | (ToolEffectGuard & { readonly source: "primary"; readonly primary: Primary["guard"] })
    | (ToolEffectGuard & { readonly source: "ask-human" });
}

function isInformationAction(action: ToolConsumerActionIdentity): action is InformationAction {
  return "requestInformation" in action && action.requestInformation === true;
}

function actionIdentity(value: object): ToolConsumerActionIdentity | undefined {
  return "actionId" in value &&
    typeof value.actionId === "string" &&
    "idempotencyKey" in value &&
    typeof value.idempotencyKey === "string"
    ? { actionId: value.actionId, idempotencyKey: value.idempotencyKey }
    : undefined;
}

function readAction(value: CatalogJsonValue): InformationAction | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const identity = actionIdentity(value);
  if (
    identity === undefined ||
    !("requestInformation" in value) ||
    value.requestInformation !== true ||
    !("argumentsDigest" in value) ||
    typeof value.argumentsDigest !== "string"
  )
    return undefined;
  return { ...identity, requestInformation: true, argumentsDigest: value.argumentsDigest };
}

function wrapPrimary<Primary extends CatalogConsumer>(
  binding: CatalogToolHandlerBinding<Primary>,
): CatalogToolHandlerBinding<Supplemented<Primary>> {
  return {
    ...binding,
    execute: (args, context): Promise<CatalogHandlerResult> => {
      const wrapped = context.mutationGuard;
      requireDispatch(wrapped.source === "primary", "denied", "authority-invalid");
      return binding.execute(args, {
        ...context,
        mutationGuard: {
          ...wrapped.primary,
          check: context.beforeEffect,
          executionBudget: wrapped.executionBudget,
        },
      });
    },
  };
}

function askBinding<Primary extends CatalogConsumer>(
  source: ChatAskHumanSupplement,
): CatalogToolHandlerBinding<Supplemented<Primary>> {
  const descriptor = askHumanChatDescriptor();
  return {
    toolRef: descriptor.toolRef,
    descriptorDigest: descriptor.descriptorDigest,
    handlerId: descriptor.handlerRequirement.id,
    handlerVersion: descriptor.handlerRequirement.contractVersion,
    catalogAction: ACTION,
    readiness: () => "ready",
    previewAction: (identity): InformationAction => ({
      ...identity,
      requestInformation: true,
      argumentsDigest: sha256Hex(canonicalise({})),
    }),
    actionFor: (args, identity): InformationAction => ({
      ...identity,
      requestInformation: true,
      argumentsDigest: sha256Hex(canonicalise(args)),
    }),
    execute: async (args, context): Promise<CatalogHandlerResult> => {
      requireDispatch(context.mutationGuard.source === "ask-human", "denied", "authority-invalid");
      const data = await requestChatInformation(
        source.product,
        {
          surface: "chat",
          scopeId: askHumanScopeId({ surface: "chat", chatId: source.chatId }),
          runId: context.runId,
          correlationId: context.correlationId,
        },
        args,
        context.beforeEffect,
        context.signal,
      );
      return { data, page: { truncated: false, reason: "none", cursor: null }, resultCount: 1 };
    },
  };
}

function consumer<Primary extends CatalogConsumer>(
  input: CatalogToolBinderInput<Primary>,
): CatalogToolBinderInput<Supplemented<Primary>>["consumerPort"] {
  const port = input.consumerPort;
  return {
    ...port,
    requiredEffects: (action) =>
      isInformationAction(action) ? ["connector-access"] : port.requiredEffects(action),
    captureAction: (
      handler,
      value,
      override,
      profile,
    ): Supplemented<Primary>["action"] | undefined => {
      if (handler.binding?.catalogAction === ACTION) return readAction(value);
      if (override !== undefined) return undefined;
      const binding = input.handlerBindings.find(
        (entry) => entry.descriptorDigest === handler.descriptor.descriptorDigest,
      );
      return port.captureAction(
        { descriptor: handler.descriptor, binding },
        value,
        undefined,
        profile,
      );
    },
  };
}

function isInformationAuthorityCurrent(
  turn: ToolConsumerContext,
  live: () => boolean,
  supplied: string | undefined,
): boolean {
  return (
    supplied === turn.authority &&
    !turn.signal.aborted &&
    Date.now() < Date.parse(turn.authorityExpiresAt) &&
    live()
  );
}

function admission<Primary extends CatalogConsumer>(
  input: CatalogToolBinderInput<Primary>,
  source: ChatAskHumanSupplement,
  context: () => ToolConsumerContext,
): Pick<CatalogToolBinderInput<Supplemented<Primary>>, "approvalPort" | "authorityPort"> {
  const current = (supplied: string | undefined): boolean =>
    isInformationAuthorityCurrent(context(), source.current, supplied);
  const enabled = (capability: string | undefined): boolean =>
    current(capability) && source.product.isEnabled();
  const denied = { ok: false, reason: "authority-invalid" } as const;
  const { authorityPort, approvalPort } = input;
  return {
    approvalPort: primaryCatalogApproval<Primary, Supplemented<Primary>>(
      approvalPort,
      (action): action is Primary["action"] => !isInformationAction(action),
    ),
    authorityPort: {
      preview: (capability, action): ToolAuthorityAvailability => {
        if (!isInformationAction(action)) return authorityPort.preview(capability, action);
        return enabled(capability) ? { ok: true } : denied;
      },
      admit: (
        capability,
        action,
      ): ReturnType<CatalogBoundAuthorityPort<Supplemented<Primary>>["admit"]> => {
        if (isInformationAction(action))
          return enabled(capability)
            ? { ok: true, mutationGuard: { source: "ask-human", check: () => current(capability) } }
            : denied;
        const admitted = authorityPort.admit(capability, action);
        return admitted.ok
          ? {
              ok: true,
              mutationGuard: {
                source: "primary",
                primary: admitted.mutationGuard,
                check: admitted.mutationGuard.check,
              },
            }
          : admitted;
      },
    },
  };
}

export function bindWithAskHuman<Primary extends CatalogConsumer>(
  input: CatalogToolBinderInput<Primary>,
  options: CatalogToolBinderOptions<Primary>,
  source: ChatAskHumanSupplement | undefined,
): CatalogToolBinder {
  if (source === undefined) return createCatalogToolBinder(input, options);
  const combined = withAskHumanProjection(
    { catalog: options.catalog, projection: input.projection },
    source,
  );
  return createCatalogToolBinder<Supplemented<Primary>>(
    {
      ...input,
      projection: combined.projection,
      handlerBindings: [
        ...input.handlerBindings.map((binding) => wrapPrimary<Primary>(binding)),
        askBinding<Primary>(source),
      ],
      consumerPort: consumer(input),
      ...admission(input, source, options.context),
    },
    { ...options, catalog: combined.catalog },
  );
}
