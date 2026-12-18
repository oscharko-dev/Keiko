import { dirname, join } from "node:path";
import { CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  conversationDefaultRank,
  type ModelCapability,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { listConfiguredCapabilities } from "@oscharko-dev/keiko-model-gateway";
import {
  createModelChoice,
  MODEL_CHOICE_FILES,
  type ModelChoice,
  type ModelChoiceSurface,
} from "./model-choice.js";
import { newCorrelationId } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { readJsonObject } from "./files.js";
import { processServerLogSink } from "./process-log-sink.js";
import { currentGatewayConfig } from "./redaction-secrets.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

const MAX_BODY_BYTES = 4_096;

type ChoiceDeps = Pick<
  UiHandlerDeps,
  "activityLog" | "config" | "diagnostics" | "gatewayConfig" | "store" | "uiDbPath"
>;

function isRouteResult(value: Record<string, unknown> | RouteResult): value is RouteResult {
  return typeof value.status === "number" && "body" in value;
}

// The installation identity salts the stored digest; without it nothing is remembered, so a missing
// identity can only cost the person their last choice, never claim another one.
function installationIdOf(deps: ChoiceDeps, correlationId: string): string | undefined {
  try {
    return deps.store.browserApprovals?.installationId();
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "gateway.model-choice.identity",
        source: "model-choice-handlers.installationIdOf",
        error,
        redact: () => "Keiko could not read its installation identity; no model choice is kept.",
      }),
    );
    return undefined;
  }
}

function choiceOf(
  deps: ChoiceDeps,
  surface: ModelChoiceSurface,
  correlationId: string,
): ModelChoice | undefined {
  if (deps.uiDbPath === undefined) return undefined;
  const installationId = installationIdOf(deps, correlationId);
  if (installationId === undefined) return undefined;
  return createModelChoice({
    surface,
    path: join(dirname(deps.uiDbPath), MODEL_CHOICE_FILES[surface]),
    installationId,
    log: deps.activityLog ?? processServerLogSink(),
    diagnostics: deps.diagnostics,
  });
}

function configuredModelIds(deps: ChoiceDeps, kind?: "chat"): readonly string[] {
  return configuredModels(deps, kind).map((model) => model.id);
}

function configuredModels(deps: ChoiceDeps, kind?: "chat"): readonly ModelCapability[] {
  const config = currentGatewayConfig(deps);
  if (config === undefined) return [];
  return listConfiguredCapabilities(config).filter(
    (model) => kind === undefined || model.kind === kind,
  );
}

/**
 * The chat model the person chose last while it is still a configured chat model, or undefined.
 * The Chat's default election asks it first (`defaultChatModelId`); readiness stays its own check.
 */
export function savedChatModelChoice(deps: ChoiceDeps, correlationId: string): string | undefined {
  const saved =
    choiceOf(deps, "chat", correlationId)?.read(configuredModelIds(deps, "chat"), correlationId) ??
    undefined;
  // What the file holds now is what the next turn compares against, so a lost or replaced record
  // is written again at the next turn instead of being skipped as unchanged.
  if (deps.uiDbPath !== undefined) {
    if (saved === undefined) savedChatChoices.delete(deps.uiDbPath);
    else savedChatChoices.set(deps.uiDbPath, saved);
  }
  return saved;
}

// The chat model this process last saved per file: a turn with the same model writes nothing.
const savedChatChoices = new Map<string, string>();

// A special-purpose (OCR) Chat never replaces the general choice: a configured model of a better
// conversation-default rank exists, so the person's last general chat model stays remembered.
function outranked(models: readonly ModelCapability[], modelId: string): boolean {
  const model = models.find((candidate) => candidate.id === modelId);
  if (model === undefined) return false;
  return (
    conversationDefaultRank(model) === 2 &&
    models.some((candidate) => conversationDefaultRank(candidate) < 2)
  );
}

/**
 * Remembers the chat model a person worked with last, so the next new Chat starts with it (#4849).
 * Every turn reports its model; only a change is written.
 */
export function rememberChatModelChoice(
  deps: ChoiceDeps,
  modelId: string,
  correlationId: string,
): void {
  if (deps.uiDbPath === undefined || savedChatChoices.get(deps.uiDbPath) === modelId) return;
  const models = configuredModels(deps, "chat");
  if (outranked(models, modelId)) return;
  const outcome = choiceOf(deps, "chat", correlationId)?.write(
    modelId,
    models.map((model) => model.id),
    correlationId,
  );
  if (outcome === "saved") savedChatChoices.set(deps.uiDbPath, modelId);
}

/** The coding model the person chose last, while it is still configured (#4849). */
export function handleGetCodingModelChoice(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const correlationId = ctx.correlationId ?? newCorrelationId();
  const choice = choiceOf(deps, "coding-workbench", correlationId);
  const modelId = choice?.read(configuredModelIds(deps), correlationId) ?? null;
  return { status: 200, body: { modelId }, headers: { "Cache-Control": "no-store" } };
}

function requestedModelId(body: Record<string, unknown>): string | undefined {
  const { modelId } = body;
  if (typeof modelId !== "string" || modelId.length === 0) return undefined;
  return modelId.length > CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS ? undefined : modelId;
}

/** Saves a person's explicit pick of a configured coding model for every browser (#4849). */
export async function handlePutCodingModelChoice(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const correlationId = ctx.correlationId ?? newCorrelationId();
  const body = await readJsonObject(ctx.req, MAX_BODY_BYTES);
  if (isRouteResult(body)) return body;
  const modelId = requestedModelId(body);
  if (modelId === undefined)
    return { status: 400, body: errorBody("BAD_REQUEST", "A configured model id is required.") };
  const choice = choiceOf(deps, "coding-workbench", correlationId);
  if (choice === undefined)
    return {
      status: 503,
      body: errorBody("UNAVAILABLE", "Keiko cannot remember a model choice right now."),
    };
  const outcome = choice.write(modelId, configuredModelIds(deps), correlationId);
  if (outcome === "not-configured")
    return { status: 404, body: errorBody("NOT_FOUND", "The model is not configured.") };
  if (outcome !== "saved")
    return {
      status: 500,
      body: errorBody("RECORD_FAILED", "Keiko could not remember the model choice. Try again."),
    };
  return { status: 200, body: { modelId } };
}
