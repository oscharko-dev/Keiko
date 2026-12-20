import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type {
  GatewayEmbeddingChangePreview,
  GatewayRetrievalSettings,
  GatewayRetrievalSettingsRequest,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import type { GatewayConfig, ModelProviderConfig } from "@oscharko-dev/keiko-model-gateway";

import { correlationIdOrUnknown } from "./correlation.js";
import type { RuntimeGatewayConfig, UiHandlerDeps } from "./deps.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
import { normalizedEndpointFingerprint } from "./embedding-provider-identity.js";
import {
  captureGatewayConfiguration,
  isCurrentGatewayConfiguration,
} from "./gateway-configuration-stamp.js";
import { logEmbeddingSelection } from "./gateway-retrieval-model-evidence.js";
import {
  catalogConnectionMatches,
  discoverGatewayRerankers,
  durableGatewayConfigForUpdate,
  gatewayEmbeddingProbe,
  gatewayRerankerProbe,
  prepareExistingGatewayUpdate,
  publishExistingGatewayUpdate,
  rawConfigFromCurrent,
  readJsonSetupBody,
  storedPrimaryGatewayProvider,
  type PreparedGatewayUpdate,
} from "./gateway-setup.js";
import {
  readEmbeddingSelectionImpact,
  type EmbeddingSelectionImpact,
} from "./local-knowledge-embedding-migration.js";
import {
  centralEmbeddingModel,
  configuredEmbeddingModelIds,
  configuredEmbeddingProviders,
} from "./local-knowledge-handlers.js";
import { createRequestCancellation } from "./request-cancellation.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

interface SelectionContext {
  readonly deps: UiHandlerDeps;
  readonly holder: RuntimeGatewayConfig;
  readonly current: GatewayConfig;
  readonly configured: GatewayConfig;
  readonly generation: number;
  readonly storageDigest: string | undefined;
  readonly correlationId: string;
  readonly signal: AbortSignal;
}

interface PendingEmbeddingSelection {
  readonly preview: GatewayEmbeddingChangePreview;
  readonly modelId: string | null;
  readonly impactRevision: string;
  readonly generation: number;
  readonly storageDigest: string | undefined;
  readonly targetProvider: string;
}

interface GatewayRoleDraft {
  readonly durable: GatewayConfig;
  readonly raw: Record<string, unknown>;
}

interface PreparedEmbeddingChoice {
  readonly update: PreparedGatewayUpdate;
  readonly target: NonNullable<ReturnType<typeof centralEmbeddingModel>>;
}

// One outstanding confirmation per gateway. A later preview supersedes it and Cancel consumes it.
const pendingEmbeddingSelections = new WeakMap<RuntimeGatewayConfig, PendingEmbeddingSelection>();

function embeddingRoleSettings(
  active: GatewayConfig | undefined,
  configured: GatewayConfig | undefined,
): Omit<GatewayRetrievalSettings, "rerankerModelId"> {
  const embeddingModelIds = configuredEmbeddingModelIds(active);
  const automatic =
    active === undefined
      ? undefined
      : { providers: active.providers, capabilities: active.capabilities };
  return {
    embeddingModelIds,
    effectiveEmbeddingModelId: embeddingModelIds[0] ?? null,
    automaticEmbeddingModelId: configuredEmbeddingModelIds(automatic)[0] ?? null,
    selectedEmbeddingModelId: configured?.retrieval?.embeddingModelId ?? null,
  };
}

function retrievalSettings(holder: RuntimeGatewayConfig | undefined): GatewayRetrievalSettings {
  const active = holder?.current();
  return {
    ...embeddingRoleSettings(active, holder?.configured?.() ?? active),
    rerankerModelId: active?.reranker?.modelId ?? null,
  };
}

export function handleGetGatewayRetrievalSettings(
  _ctx: RouteContext,
  deps: UiHandlerDeps,
): RouteResult {
  return { status: 200, body: retrievalSettings(deps.gatewayConfig) };
}

function validRoleModelId(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" && value.length > 0 && value.length <= 160 && value.trim() === value)
  );
}

function parseRoleRequest(body: unknown): GatewayRetrievalSettingsRequest | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const request: Readonly<Record<string, unknown>> = { ...body };
  const { action, modelId, revision } = request;
  const fieldCount = Object.keys(request).length;
  if (action === "list-rerankers" && fieldCount === 1) return { action };
  if (action === "cancel-embedding" && fieldCount === 2 && typeof revision === "string")
    return { action, revision };
  return parseModelSelection(action, modelId, revision, fieldCount);
}

function parseModelSelection(
  action: unknown,
  modelId: unknown,
  revision: unknown,
  fieldCount: number,
): GatewayRetrievalSettingsRequest | undefined {
  if (!validRoleModelId(modelId)) return undefined;
  if ((action === "preview-embedding" || action === "set-reranker") && fieldCount === 2)
    return { action, modelId };
  if (action === "confirm-embedding" && fieldCount === 3 && typeof revision === "string")
    return { action, modelId, revision };
  return undefined;
}

function refused(context: SelectionContext, code: string, message: string): RouteResult {
  return { status: 409, body: errorBody(code, message, context.correlationId) };
}

function staleSelection(context: SelectionContext): RouteResult {
  return refused(
    context,
    "RETRIEVAL_SELECTION_STALE",
    "The model or the Knowledge Pods changed. Review your choice again.",
  );
}

function savedGatewayChanged(context: SelectionContext): RouteResult {
  emitServerDiagnostic(context.deps.diagnostics, {
    correlationId: context.correlationId,
    timestamp: new Date().toISOString(),
    operation: "gateway.retrieval.settings",
    source: "gateway-retrieval-settings",
    errorClass: "GatewayConfigurationChanged",
    message: DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
    code: "RETRIEVAL_SELECTION_STALE",
    httpStatus: 409,
  });
  return refused(
    context,
    "RETRIEVAL_SELECTION_STALE",
    "Restart Keiko to apply the saved gateway configuration, then review the model roles again.",
  );
}

function migrationRunning(context: SelectionContext): RouteResult {
  return refused(context, "MIGRATION_RUNNING", "A search model change is already running.");
}

function unchangedGateway(context: SelectionContext): boolean {
  context.signal.throwIfAborted();
  return isCurrentGatewayConfiguration(context.holder, context);
}

function automaticEmbeddingProviders(config: GatewayConfig): readonly ModelProviderConfig[] {
  const { retrieval: _choice, ...automatic } = config;
  return configuredEmbeddingProviders(automatic);
}

function sameEmbeddingConnection(
  accepted: ModelProviderConfig,
  candidate: ModelProviderConfig | undefined,
): boolean {
  return (
    candidate?.modelId === accepted.modelId &&
    catalogConnectionMatches(candidate, accepted) &&
    normalizedEndpointFingerprint(candidate.baseUrl) ===
      normalizedEndpointFingerprint(accepted.baseUrl)
  );
}

function sameSearchConfiguration(
  accepted: GatewayConfig,
  candidate: GatewayConfig,
  selected = accepted.retrieval?.embeddingModelId ?? null,
): boolean {
  if (
    selected !== (candidate.retrieval?.embeddingModelId ?? null) ||
    !isDeepStrictEqual(accepted.egress, candidate.egress)
  )
    return false;
  const previous = automaticEmbeddingProviders(accepted);
  const proposed = automaticEmbeddingProviders(candidate);
  return (
    previous.length === proposed.length &&
    previous.every((provider, index) => sameEmbeddingConnection(provider, proposed[index]))
  );
}

function matchesSearchConfiguration(
  context: SelectionContext,
  update: PreparedGatewayUpdate,
  selected?: string | null,
): boolean {
  return (
    sameSearchConfiguration(context.configured, update.config, selected) &&
    sameSearchConfiguration(context.current, update.active, selected)
  );
}

function readGatewayRoleDraft(context: SelectionContext): GatewayRoleDraft | RouteResult {
  const { configured, holder, deps, correlationId } = context;
  const durable = durableGatewayConfigForUpdate(configured, holder, deps, correlationId);
  if (durable === undefined) return savedGatewayChanged(context);
  const raw = rawConfigFromCurrent(durable, durable.figma?.accessToken);
  // Compare after the durable source is rehydrated with the runtime's transient overrides.
  const baseline = prepareExistingGatewayUpdate(raw, holder, deps);
  if (!unchangedGateway(context) || !matchesSearchConfiguration(context, baseline))
    return savedGatewayChanged(context);
  return { durable, raw };
}

function noEmbeddingModel(context: SelectionContext): RouteResult {
  return refused(context, "NO_EMBEDDING_MODEL", "Choose an available search model.");
}

function prepareEmbeddingChoice(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  modelId: string | null,
): PreparedEmbeddingChoice | RouteResult {
  if (modelId !== null && !configuredEmbeddingModelIds(context.current).includes(modelId))
    return noEmbeddingModel(context);
  const raw = { ...draft.raw };
  if (modelId === null) delete raw.retrieval;
  else raw.retrieval = { embeddingModelId: modelId };
  const update = prepareExistingGatewayUpdate(raw, context.holder, context.deps);
  if (!matchesSearchConfiguration(context, update, modelId)) return savedGatewayChanged(context);
  const target = centralEmbeddingModel(update.active);
  return target === undefined || (modelId !== null && target.modelId !== modelId)
    ? noEmbeddingModel(context)
    : { update, target };
}

function previewEmbedding(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  modelId: string | null,
): RouteResult {
  const choice = prepareEmbeddingChoice(context, draft, modelId);
  if ("status" in choice) return choice;
  if (!unchangedGateway(context)) return staleSelection(context);
  const { target } = choice;
  const impact = readEmbeddingSelectionImpact(context.deps);
  if (impact.running) return migrationRunning(context);
  const previous = impact.active ?? centralEmbeddingModel(context.current);
  const sameEmbeddingSpace = isDeepStrictEqual(previous, target);
  const preview: GatewayEmbeddingChangePreview = {
    revision: randomUUID(),
    fromModelId: previous?.modelId ?? null,
    toModelId: target.modelId,
    podCount: sameEmbeddingSpace ? 0 : impact.podCount,
    documentCount: sameEmbeddingSpace ? 0 : impact.documentCount,
  };
  pendingEmbeddingSelections.set(context.holder, {
    preview,
    modelId,
    impactRevision: impact.revision,
    generation: context.generation,
    storageDigest: context.storageDigest,
    targetProvider: target.provider,
  });
  return { status: 200, body: preview };
}

function unchangedImpact(
  context: SelectionContext,
  pending: PendingEmbeddingSelection,
  impact: EmbeddingSelectionImpact,
): boolean {
  return unchangedGateway(context) && pending.impactRevision === impact.revision && !impact.running;
}

function publishRoleUpdate(context: SelectionContext, updated: PreparedGatewayUpdate): RouteResult {
  publishExistingGatewayUpdate(updated, context.holder, context.deps, context.correlationId);
  return { status: 200, body: retrievalSettings(context.holder) };
}

type ConfirmEmbeddingRequest = Extract<
  GatewayRetrievalSettingsRequest,
  { action: "confirm-embedding" }
>;

function matchingEmbeddingPreview(
  context: SelectionContext,
  request: ConfirmEmbeddingRequest,
): PendingEmbeddingSelection | undefined {
  const pending = pendingEmbeddingSelections.get(context.holder);
  if (
    pending?.preview.revision !== request.revision ||
    pending.modelId !== request.modelId ||
    pending.generation !== context.generation ||
    pending.storageDigest !== context.storageDigest
  )
    return undefined;
  return pending;
}

async function confirmEmbedding(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  request: ConfirmEmbeddingRequest,
): Promise<RouteResult> {
  const pending = matchingEmbeddingPreview(context, request);
  if (pending === undefined) return staleSelection(context);
  const choice = prepareEmbeddingChoice(context, draft, request.modelId);
  if (
    "status" in choice ||
    choice.target.modelId !== pending.preview.toModelId ||
    choice.target.provider !== pending.targetProvider ||
    !unchangedImpact(context, pending, readEmbeddingSelectionImpact(context.deps))
  )
    return staleSelection(context);
  const { deps, correlationId, signal } = context;
  const targetId = pending.preview.toModelId;
  const verified = await gatewayEmbeddingProbe(
    deps,
    correlationId,
    signal,
  )(choice.update.active, [targetId]);
  if (!verified.includes(targetId))
    return refused(context, "EMBEDDING_PROBE_FAILED", "The search model could not be verified.");
  if (
    pendingEmbeddingSelections.get(context.holder) !== pending ||
    !unchangedImpact(context, pending, readEmbeddingSelectionImpact(deps))
  )
    return staleSelection(context);
  const result = publishRoleUpdate(context, choice.update);
  pendingEmbeddingSelections.delete(context.holder);
  logEmbeddingSelection("confirmed", pending.preview, correlationId);
  return result;
}

function cancelEmbedding(context: SelectionContext, revision: string): RouteResult {
  const pending = pendingEmbeddingSelections.get(context.holder);
  if (pending?.preview.revision === revision) {
    pendingEmbeddingSelections.delete(context.holder);
    logEmbeddingSelection("cancelled", pending.preview, context.correlationId);
  }
  return { status: 200, body: { cancelled: true } };
}

const RERANKER_CONNECTION_ENV = [
  "KEIKO_RERANKER_MODEL_ID",
  "KEIKO_RERANKER_BASE_URL",
  "KEIKO_RERANKER_API_KEY",
  "KEIKO_RERANKER_API_KEY_HEADER_NAME",
  "KEIKO_RERANKER_API",
] as const;

function rerankerConnection(
  context: SelectionContext,
  draft: GatewayRoleDraft,
): ModelProviderConfig | undefined {
  if (RERANKER_CONNECTION_ENV.some((key) => (context.deps.env[key]?.trim().length ?? 0) > 0))
    return undefined;
  const live = storedPrimaryGatewayProvider(context.configured);
  const durable = storedPrimaryGatewayProvider(draft.durable);
  return live !== undefined && durable !== undefined && catalogConnectionMatches(durable, live)
    ? live
    : undefined;
}

async function listRerankers(
  context: SelectionContext,
  draft: GatewayRoleDraft,
): Promise<RouteResult> {
  const connection = rerankerConnection(context, draft);
  if (connection === undefined)
    return refused(
      context,
      "RERANKER_CONNECTION_UNAVAILABLE",
      "The gateway cannot offer reranker choices on this connection.",
    );
  const modelIds = await discoverGatewayRerankers(
    context.deps,
    connection,
    context.correlationId,
    context.signal,
  );
  return unchangedGateway(context) ? { status: 200, body: { modelIds } } : staleSelection(context);
}

async function setReranker(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  modelId: string | null,
): Promise<RouteResult> {
  if (modelId === context.current.reranker?.modelId)
    return { status: 200, body: retrievalSettings(context.holder) };
  if (modelId === null) {
    const raw: Record<string, unknown> = { ...draft.raw, rerankerDisabled: true };
    delete raw.reranker;
    return publishRerankerUpdate(
      context,
      prepareExistingGatewayUpdate(raw, context.holder, context.deps),
    );
  }
  const connection = rerankerConnection(context, draft);
  if (connection === undefined)
    return refused(
      context,
      "RERANKER_CONNECTION_UNAVAILABLE",
      "The gateway cannot offer reranker choices on this connection.",
    );
  const { deps, correlationId, signal, holder } = context;
  const candidates = await discoverGatewayRerankers(deps, connection, correlationId, signal);
  if (!unchangedGateway(context)) return staleSelection(context);
  if (!candidates.includes(modelId))
    return refused(
      context,
      "RERANKER_MODEL_UNAVAILABLE",
      "Choose a reranker the gateway currently offers.",
    );
  const raw = { ...draft.raw };
  delete raw.rerankerDisabled;
  const { baseUrl, apiKey, apiKeyHeaderName, timeoutMs } = connection;
  raw.reranker = {
    modelId,
    baseUrl,
    apiKey,
    apiKeyHeaderName,
    timeoutMs,
    credentialOrigin: "gateway-connection",
  };
  const updated = prepareExistingGatewayUpdate(raw, holder, deps);
  if (!matchesSearchConfiguration(context, updated)) return savedGatewayChanged(context);
  const passed = await gatewayRerankerProbe(deps, correlationId, signal)(updated.active);
  if (!unchangedGateway(context)) return staleSelection(context);
  if (!passed)
    return refused(context, "RERANKER_PROBE_FAILED", "The reranker could not be verified.");
  return publishRerankerUpdate(context, updated);
}

function publishRerankerUpdate(
  context: SelectionContext,
  updated: PreparedGatewayUpdate,
): RouteResult {
  if (!unchangedGateway(context) || !matchesSearchConfiguration(context, updated))
    return staleSelection(context);
  return publishRoleUpdate(context, updated);
}

async function runRoleRequest(
  context: SelectionContext,
  request: GatewayRetrievalSettingsRequest,
): Promise<RouteResult> {
  if (request.action === "cancel-embedding") return cancelEmbedding(context, request.revision);
  const draft = readGatewayRoleDraft(context);
  if ("status" in draft) return draft;
  switch (request.action) {
    case "preview-embedding":
      return previewEmbedding(context, draft, request.modelId);
    case "confirm-embedding":
      return confirmEmbedding(context, draft, request);
    case "list-rerankers":
      return listRerankers(context, draft);
    case "set-reranker":
      return setReranker(context, draft, request.modelId);
  }
}

function roleRequestFailed(
  deps: UiHandlerDeps,
  correlationId: string,
  error: unknown,
): RouteResult {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: "gateway.retrieval.settings",
      source: "gateway-retrieval-settings",
      error,
      redact: (message) => String(deps.redactor(message)),
    }),
  );
  return {
    status: 502,
    body: errorBody(
      "RETRIEVAL_SETTINGS_FAILED",
      "The retrieval model settings could not be updated.",
      correlationId,
    ),
  };
}

export async function handleSetGatewayRetrievalSettings(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const body = await readJsonSetupBody(ctx);
  if ("status" in body) return body;
  const correlationId = correlationIdOrUnknown(ctx.correlationId);
  const request = parseRoleRequest(body.parsed);
  if (request === undefined)
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "Provide a valid retrieval role action.", correlationId),
    };
  const holder = deps.gatewayConfig;
  const current = holder?.current();
  if (holder === undefined || current === undefined)
    return {
      status: 409,
      body: errorBody(
        "GATEWAY_NOT_CONFIGURED",
        "Configure the model gateway first.",
        correlationId,
      ),
    };
  const cancellation = createRequestCancellation(ctx, "Retrieval settings request disconnected.");
  try {
    cancellation.signal.throwIfAborted();
    const context = {
      ...captureGatewayConfiguration(holder),
      deps,
      holder,
      current,
      configured: holder.configured?.() ?? current,
      correlationId,
      signal: cancellation.signal,
    };
    return await runRoleRequest(context, request);
  } catch (error) {
    return roleRequestFailed(deps, correlationId, error);
  } finally {
    cancellation.dispose();
  }
}
