import { dirname, join } from "node:path";
import { CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { listConfiguredCapabilities } from "@oscharko-dev/keiko-model-gateway";
import {
  CODING_MODEL_CHOICE_FILE,
  createCodingModelChoice,
  type CodingModelChoice,
} from "./coding-model-choice.js";
import { newCorrelationId } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { readJsonObject } from "./files.js";
import { processServerLogSink } from "./process-log-sink.js";
import { currentGatewayConfig } from "./redaction-secrets.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

const MAX_BODY_BYTES = 4_096;

function isRouteResult(value: Record<string, unknown> | RouteResult): value is RouteResult {
  return typeof value.status === "number" && "body" in value;
}

// The installation identity salts the stored digest; without it nothing is remembered, so a missing
// identity can only cost the person their last choice, never claim another one.
function installationIdOf(deps: UiHandlerDeps, correlationId: string): string | undefined {
  try {
    return deps.store.browserApprovals?.installationId();
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "coding.model-choice.identity",
        source: "coding-model-choice-handlers.installationIdOf",
        error,
        redact: () => "Keiko could not read its installation identity; no model choice is kept.",
      }),
    );
    return undefined;
  }
}

function choiceOf(deps: UiHandlerDeps, correlationId: string): CodingModelChoice | undefined {
  if (deps.uiDbPath === undefined) return undefined;
  const installationId = installationIdOf(deps, correlationId);
  if (installationId === undefined) return undefined;
  return createCodingModelChoice({
    path: join(dirname(deps.uiDbPath), CODING_MODEL_CHOICE_FILE),
    installationId,
    log: deps.activityLog ?? processServerLogSink(),
    diagnostics: deps.diagnostics,
  });
}

function configuredModelIds(deps: UiHandlerDeps): readonly string[] {
  const config = currentGatewayConfig(deps);
  return config === undefined ? [] : listConfiguredCapabilities(config).map((model) => model.id);
}

/** The coding model the person chose last, while it is still configured (#4849). */
export function handleGetCodingModelChoice(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const correlationId = ctx.correlationId ?? newCorrelationId();
  const choice = choiceOf(deps, correlationId);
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
  const choice = choiceOf(deps, correlationId);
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
