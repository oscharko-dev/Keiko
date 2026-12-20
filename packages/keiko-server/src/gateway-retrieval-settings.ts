import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import type {
  GatewayEmbeddingChangePreview,
  GatewayRetrievalSettings,
  GatewayRetrievalSettingsRequest,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import type { GatewayConfig, ModelProviderConfig } from "@oscharko-dev/keiko-model-gateway";

import { correlationIdOrUnknown } from "./correlation.js";
import type { RuntimeGatewayConfig, UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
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

function migrationRunning(context: SelectionContext): RouteResult {
  return refused(context, "MIGRATION_RUNNING", "A search model change is already running.");
}

function unchangedGateway(context: SelectionContext): boolean {
  context.signal.throwIfAborted();
  return (
    context.holder.generation() === context.generation &&
    context.holder.current() === context.current &&
    gatewayStorageDigest(context.holder) === context.storageDigest
  );
}

function gatewayStorageDigest(holder: RuntimeGatewayConfig): string | undefined {
  const { storagePath } = holder;
  return existsSync(storagePath)
    ? createHash("sha256").update(readFileSync(storagePath)).digest("hex")
    : undefined;
}

function targetEmbedding(
  context: SelectionContext,
  modelId: string | null,
): ReturnType<typeof centralEmbeddingModel> {
  const { retrieval: _priorChoice, ...active } = context.current;
  if (modelId === null) return centralEmbeddingModel(active);
  const selected = centralEmbeddingModel({ ...active, retrieval: { embeddingModelId: modelId } });
  return selected?.modelId === modelId ? selected : undefined;
}

function previewEmbedding(context: SelectionContext, modelId: string | null): RouteResult {
  const target = targetEmbedding(context, modelId);
  if (target === undefined)
    return refused(context, "NO_EMBEDDING_MODEL", "Choose an available search model.");
  const impact = readEmbeddingSelectionImpact(context.deps);
  if (impact.running) return migrationRunning(context);
  const previous = impact.active ?? centralEmbeddingModel(context.current);
  const sameEmbeddingSpace =
    previous?.modelId === target.modelId && previous.provider === target.provider;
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

function rawGatewayUpdate(context: SelectionContext): Record<string, unknown> {
  const durable = durableGatewayConfigForUpdate(
    context.configured,
    context.holder,
    context.deps,
    context.correlationId,
  );
  return rawConfigFromCurrent(durable, durable.figma?.accessToken);
}

function applyGatewayUpdate(context: SelectionContext, raw: Record<string, unknown>): RouteResult {
  const updated = prepareExistingGatewayUpdate(raw, context.holder, context.deps);
  publishExistingGatewayUpdate(updated, context.holder, context.deps, context.correlationId);
  return { status: 200, body: retrievalSettings(context.holder) };
}

type ConfirmEmbeddingRequest = Extract<
  GatewayRetrievalSettingsRequest,
  { action: "confirm-embedding" }
>;

function confirmedEmbeddingTarget(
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
  const target = targetEmbedding(context, request.modelId);
  return target?.provider === pending.targetProvider && target.modelId === pending.preview.toModelId
    ? pending
    : undefined;
}

async function confirmEmbedding(
  context: SelectionContext,
  request: ConfirmEmbeddingRequest,
): Promise<RouteResult> {
  const pending = confirmedEmbeddingTarget(context, request);
  if (pending === undefined) return staleSelection(context);
  if (!unchangedImpact(context, pending, readEmbeddingSelectionImpact(context.deps)))
    return staleSelection(context);
  const { deps, correlationId, signal } = context;
  const targetId = pending.preview.toModelId;
  const verified = await gatewayEmbeddingProbe(
    deps,
    correlationId,
    signal,
  )(context.current, [targetId]);
  if (!verified.includes(targetId))
    return refused(context, "EMBEDDING_PROBE_FAILED", "The search model could not be verified.");
  if (
    pendingEmbeddingSelections.get(context.holder) !== pending ||
    !unchangedImpact(context, pending, readEmbeddingSelectionImpact(deps))
  )
    return staleSelection(context);
  const raw = rawGatewayUpdate(context);
  if (request.modelId === null) delete raw.retrieval;
  else raw.retrieval = { embeddingModelId: request.modelId };
  const result = applyGatewayUpdate(context, raw);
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

function rerankerConnection(context: SelectionContext): ModelProviderConfig | undefined {
  if (RERANKER_CONNECTION_ENV.some((key) => (context.deps.env[key]?.trim().length ?? 0) > 0))
    return undefined;
  const live = storedPrimaryGatewayProvider(context.configured);
  const stored = durableGatewayConfigForUpdate(
    context.configured,
    context.holder,
    context.deps,
    context.correlationId,
  );
  const durable = storedPrimaryGatewayProvider(stored);
  return live !== undefined && durable !== undefined && catalogConnectionMatches(durable, live)
    ? live
    : undefined;
}

async function listRerankers(context: SelectionContext): Promise<RouteResult> {
  const connection = rerankerConnection(context);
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
  modelId: string | null,
): Promise<RouteResult> {
  if (modelId === context.current.reranker?.modelId)
    return { status: 200, body: retrievalSettings(context.holder) };
  if (modelId === null) {
    const raw = rawGatewayUpdate(context);
    delete raw.reranker;
    raw.rerankerDisabled = true;
    return applyGatewayUpdate(context, raw);
  }
  const connection = rerankerConnection(context);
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
  const raw = rawGatewayUpdate(context);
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
  const passed = await gatewayRerankerProbe(deps, correlationId, signal)(updated.config);
  if (!unchangedGateway(context)) return staleSelection(context);
  if (!passed)
    return refused(context, "RERANKER_PROBE_FAILED", "The reranker could not be verified.");
  publishExistingGatewayUpdate(updated, holder, deps, correlationId);
  return { status: 200, body: retrievalSettings(holder) };
}

async function runRoleRequest(
  context: SelectionContext,
  request: GatewayRetrievalSettingsRequest,
): Promise<RouteResult> {
  switch (request.action) {
    case "preview-embedding":
      return previewEmbedding(context, request.modelId);
    case "confirm-embedding":
      return confirmEmbedding(context, request);
    case "cancel-embedding":
      return cancelEmbedding(context, request.revision);
    case "list-rerankers":
      return listRerankers(context);
    case "set-reranker":
      return setReranker(context, request.modelId);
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
      deps,
      holder,
      current,
      configured: holder.configured?.() ?? current,
      generation: holder.generation(),
      storageDigest: gatewayStorageDigest(holder),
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
