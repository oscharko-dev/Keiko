import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type {
  GatewayEmbeddingChangePreview,
  GatewayRetrievalSettings,
  GatewayRetrievalSettingsRequest,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import {
  ConfigInvalidError,
  findConfiguredCapability,
  type GatewayConfig,
  type ModelProviderConfig,
} from "@oscharko-dev/keiko-model-gateway";

import { correlationIdOrUnknown } from "./correlation.js";
import type { RuntimeGatewayConfig, UiHandlerDeps } from "./deps.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
import {
  captureGatewayConfiguration,
  isCurrentGatewayConfiguration,
  sameGatewayStorageRevision,
  type GatewayStorageRevision,
} from "./gateway-configuration-stamp.js";
import { logEmbeddingSelection } from "./gateway-retrieval-model-evidence.js";
import {
  canSaveDiscoveredGatewayAlias,
  canSaveRerankerGatewayConnection,
  catalogConnectionMatches,
  discoverGatewayRerankers,
  GatewayMetadataSourceChangedError,
  gatewayEmbeddingProbe,
  gatewayRerankerProbe,
  prepareExistingGatewayUpdate,
  publishExistingGatewayUpdate,
  rawConfigFromCurrent,
  readJsonSetupBody,
  readMetadataGatewayDeclarations,
  rehydratedGatewayConfigForUpdate,
  storedPrimaryGatewayProvider,
  withMetadataGatewayDeclarations,
  type GatewayMetadataDeclarations,
  type PreparedGatewayUpdate,
} from "./gateway-setup.js";
import {
  readEmbeddingSelectionImpact,
  type EmbeddingSelectionImpact,
} from "./local-knowledge-embedding-migration.js";
import { centralEmbeddingModel, configuredEmbeddingModelIds } from "./local-knowledge-handlers.js";
import { createRequestCancellation } from "./request-cancellation.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

interface SelectionContext {
  readonly deps: UiHandlerDeps;
  readonly holder: RuntimeGatewayConfig;
  readonly current: GatewayConfig;
  readonly configured: GatewayConfig;
  readonly generation: number;
  readonly storageRevision: GatewayStorageRevision | undefined;
  readonly correlationId: string;
  readonly signal: AbortSignal;
}

interface PendingEmbeddingSelection {
  readonly preview: GatewayEmbeddingChangePreview;
  readonly modelId: string | null;
  readonly impactRevision: string;
  readonly generation: number;
  readonly storageRevision: GatewayStorageRevision | undefined;
  readonly targetProvider: string;
}

interface GatewayRoleDraft {
  readonly source: GatewayConfig;
  readonly declarations: GatewayMetadataDeclarations | undefined;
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

function refused(
  context: Pick<SelectionContext, "correlationId">,
  code: string,
  message: string,
): RouteResult {
  return { status: 409, body: errorBody(code, message, context.correlationId) };
}

function staleSelection(context: SelectionContext): RouteResult {
  // Recheck the accepted file after a delayed probe. A new preview only helps for live changes.
  if (
    !sameGatewayStorageRevision(
      context.holder.storedConfigurationRevision?.(),
      captureGatewayConfiguration(context.holder).storageRevision,
    )
  )
    return savedGatewayChanged(context);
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
    code: "GATEWAY_CONFIG_STALE",
    httpStatus: 409,
  });
  return refused(
    context,
    "GATEWAY_CONFIG_STALE",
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

type EditedRole = "embedding" | "reranker";

function exactProviderConnection(
  candidate: ModelProviderConfig,
  active: ModelProviderConfig | undefined,
): boolean {
  return candidate.baseUrl === active?.baseUrl && catalogConnectionMatches(candidate, active);
}

function matchesRehydratedConnections(configured: GatewayConfig, source: GatewayConfig): boolean {
  const {
    providers: accepted,
    capabilities: _acceptedCapabilities,
    ...acceptedSettings
  } = configured;
  const {
    providers: rehydrated,
    capabilities: _rehydratedCapabilities,
    ...sourceSettings
  } = source;
  const byModelId = new Map(accepted.map((provider) => [provider.modelId, provider]));
  // The byte stamp checks the entire file. Check resolved settings too because a vault entry or
  // environment connection can change without rewriting that file. Discovery owns catalog metadata.
  return (
    isDeepStrictEqual(acceptedSettings, sourceSettings) &&
    rehydrated.every((provider) =>
      exactProviderConnection(provider, byModelId.get(provider.modelId)),
    )
  );
}

function applyRuntimeRole(
  config: GatewayConfig,
  source: GatewayConfig,
  role: EditedRole,
): GatewayConfig {
  if (role === "embedding") {
    const { retrieval: _previous, ...rest } = config;
    return source.retrieval === undefined ? rest : { ...rest, retrieval: source.retrieval };
  }
  const { reranker: _previous, rerankerDisabled: _disabled, ...rest } = config;
  return {
    ...rest,
    ...(source.reranker === undefined ? {} : { reranker: source.reranker }),
    ...(source.rerankerDisabled === true ? { rerankerDisabled: true } : {}),
  };
}

function projectRoleUpdate(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  persisted: PreparedGatewayUpdate,
  role: EditedRole,
  modelId?: string,
): PreparedGatewayUpdate {
  return {
    raw: withMetadataGatewayDeclarations(persisted.raw, draft.declarations, context.deps.env, {
      rerankerEdited: role === "reranker",
      ...(modelId === undefined ? {} : { modelIds: [modelId] }),
    }),
    config: applyRuntimeRole(context.configured, persisted.config, role),
    active: applyRuntimeRole(context.current, persisted.config, role),
  };
}

function readGatewayRoleDraft(context: SelectionContext): GatewayRoleDraft | RouteResult {
  const { configured, holder, deps, correlationId } = context;
  if (!sameGatewayStorageRevision(holder.storedConfigurationRevision?.(), context.storageRevision))
    return savedGatewayChanged(context);
  try {
    const declarations = readMetadataGatewayDeclarations(configured, holder, deps.env);
    const source = rehydratedGatewayConfigForUpdate(configured, holder, deps, correlationId);
    if (
      source === undefined ||
      !unchangedGateway(context) ||
      !matchesRehydratedConnections(configured, source)
    )
      return savedGatewayChanged(context);
    return { source, declarations, raw: rawConfigFromCurrent(source, source.figma?.accessToken) };
  } catch (error) {
    if (error instanceof GatewayMetadataSourceChangedError) return savedGatewayChanged(context);
    throw error;
  }
}

function noEmbeddingModel(context: SelectionContext): RouteResult {
  return refused(context, "NO_EMBEDDING_MODEL", "Choose an available search model.");
}

function embeddingConnectionUnavailable(context: SelectionContext): RouteResult {
  return refused(
    context,
    "EMBEDDING_CONNECTION_UNAVAILABLE",
    "This search model needs a saved gateway connection. Configure it in Gateway Setup first.",
  );
}

function canPromoteEmbeddingAlias(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  provider: ModelProviderConfig,
): boolean {
  if (provider.catalogOrigin !== "discovered") return false;
  const source = draft.source.providers.find(
    (entry) => entry.modelId === provider.apiKeySourceModelId,
  );
  return (
    source !== undefined &&
    canSaveDiscoveredGatewayAlias(provider, source, draft.declarations, context.deps.env)
  );
}

function durableEmbeddingCatalog(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  targetId: string,
): GatewayConfig | undefined {
  const activeEmbeddingIds = new Set(configuredEmbeddingModelIds(context.current));
  const live = context.current.providers.filter(({ modelId }) => activeEmbeddingIds.has(modelId));
  const stored = new Map(draft.source.providers.map((provider) => [provider.modelId, provider]));
  const capabilities = [...(draft.source.capabilities ?? [])];
  // On reopen, discovery appends missing aliases. Save the eligible prefix before the last
  // retained alias so promoting a model cannot move it ahead of an equal-cost automatic peer.
  const prefixLength = live.reduce(
    (length, { modelId }, index) =>
      modelId === targetId || stored.has(modelId) ? index + 1 : length,
    0,
  );
  for (const provider of live.slice(0, prefixLength)) {
    if (stored.has(provider.modelId) || !canPromoteEmbeddingAlias(context, draft, provider))
      continue;
    const capability = findConfiguredCapability(context.current, provider.modelId);
    if (capability?.kind !== "embedding") continue;
    stored.set(provider.modelId, provider);
    capabilities.push(capability);
  }
  if (!stored.has(targetId)) return undefined;
  const ordered = live
    .flatMap(({ modelId }) => {
      const provider = stored.get(modelId);
      return provider === undefined ? [] : [provider];
    })
    .values();
  const providers = [...stored.values()].map((provider) =>
    activeEmbeddingIds.has(provider.modelId) ? (ordered.next().value ?? provider) : provider,
  );
  return { ...draft.source, providers, capabilities };
}

function rehydrateEmbeddingChoice(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  raw: Record<string, unknown>,
  targetId: string,
): PreparedGatewayUpdate | RouteResult {
  try {
    const persisted = prepareExistingGatewayUpdate(raw, context.holder, context.deps);
    const provider = persisted.config.providers.find((candidate) => candidate.modelId === targetId);
    const live = context.current.providers.find((candidate) => candidate.modelId === targetId);
    if (provider === undefined || !exactProviderConnection(provider, live))
      return embeddingConnectionUnavailable(context);
    return projectRoleUpdate(context, draft, persisted, "embedding", targetId);
  } catch (error) {
    if (error instanceof GatewayMetadataSourceChangedError && error.reason === "temporary-provider")
      return embeddingConnectionUnavailable(context);
    if (
      error instanceof ConfigInvalidError &&
      !draft.source.providers.some(({ modelId }) => modelId === targetId)
    )
      return embeddingConnectionUnavailable(context);
    throw error;
  }
}

function prepareEmbeddingChoice(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  modelId: string | null,
): PreparedEmbeddingChoice | RouteResult {
  const retrieval = modelId === null ? undefined : { embeddingModelId: modelId };
  const target = centralEmbeddingModel({ ...context.current, retrieval });
  if (target === undefined || (modelId !== null && target.modelId !== modelId))
    return noEmbeddingModel(context);
  const durable = durableEmbeddingCatalog(context, draft, target.modelId);
  if (durable === undefined) return embeddingConnectionUnavailable(context);
  const raw = rawConfigFromCurrent(durable, durable.figma?.accessToken);
  if (retrieval === undefined) delete raw.retrieval;
  else raw.retrieval = retrieval;
  const update = rehydrateEmbeddingChoice(context, draft, raw, target.modelId);
  return "status" in update ? update : { update, target };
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
    storageRevision: context.storageRevision,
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
    !sameGatewayStorageRevision(pending.storageRevision, context.storageRevision)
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
  const source = storedPrimaryGatewayProvider(draft.source);
  return live !== undefined && source !== undefined && catalogConnectionMatches(source, live)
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

function prepareNamedRerankerUpdate(
  context: SelectionContext,
  draft: GatewayRoleDraft,
  connection: ModelProviderConfig,
  modelId: string,
): PreparedGatewayUpdate {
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
  return prepareExistingGatewayUpdate(raw, context.holder, context.deps);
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
    const persisted = prepareExistingGatewayUpdate(raw, context.holder, context.deps);
    return publishRerankerUpdate(context, projectRoleUpdate(context, draft, persisted, "reranker"));
  }
  const connection = rerankerConnection(context, draft);
  if (
    connection === undefined ||
    !canSaveRerankerGatewayConnection(
      connection,
      draft.declarations,
      context.holder,
      context.deps,
      context.correlationId,
    )
  )
    return refused(
      context,
      "RERANKER_CONNECTION_UNAVAILABLE",
      "Configure a saved gateway connection in Gateway Setup before choosing a reranker.",
    );
  const { deps, correlationId, signal } = context;
  const candidates = await discoverGatewayRerankers(deps, connection, correlationId, signal);
  if (!unchangedGateway(context)) return staleSelection(context);
  if (!candidates.includes(modelId))
    return refused(
      context,
      "RERANKER_MODEL_UNAVAILABLE",
      "Choose a reranker the gateway currently offers.",
    );
  const persisted = prepareNamedRerankerUpdate(context, draft, connection, modelId);
  const updated = projectRoleUpdate(context, draft, persisted, "reranker");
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
  if (!unchangedGateway(context)) return staleSelection(context);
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

function roleRequestFailed(correlationId: string): RouteResult {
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
    return refused(
      { correlationId },
      "GATEWAY_NOT_CONFIGURED",
      "Configure the model gateway first.",
    );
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
    return roleRequestFailed(correlationId);
  } finally {
    cancellation.dispose();
  }
}
