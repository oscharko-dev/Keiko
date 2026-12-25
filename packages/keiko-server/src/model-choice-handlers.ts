import { dirname, join } from "node:path";
import { CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { CodingModelChoiceWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  conversationDefaultRank,
  type ModelCapability,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { listConfiguredCapabilities } from "@oscharko-dev/keiko-model-gateway";
import {
  createModelChoice,
  MODEL_CHOICE_FILES,
  UNREAD_MODEL_CHOICE,
  type ModelChoice,
  type ModelChoiceSurface,
  type RememberedChoice,
} from "./model-choice.js";
import { newCorrelationId } from "./correlation.js";
import { currentConversationReady, type UiHandlerDeps } from "./deps.js";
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

// The installation identity salts the stored digest. A store without one remembers nothing (`none`);
// one that cannot be read just now leaves the choice unknown (`unread`).
function installationIdOf(
  deps: ChoiceDeps,
  correlationId: string,
): { readonly id: string } | "none" | "unread" {
  try {
    const id = deps.store.browserApprovals?.installationId();
    return id === undefined ? "none" : { id };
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
    return "unread";
  }
}

function choiceOf(
  deps: ChoiceDeps,
  surface: ModelChoiceSurface,
  correlationId: string,
): ModelChoice | undefined {
  if (deps.uiDbPath === undefined) return undefined;
  const installation = installationIdOf(deps, correlationId);
  if (installation === "none") return undefined;
  if (installation === "unread") return UNREAD_MODEL_CHOICE;
  return createModelChoice({
    surface,
    path: join(dirname(deps.uiDbPath), MODEL_CHOICE_FILES[surface]),
    installationId: installation.id,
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

// What a read is answered against: a choice can be refused only because its model is not ready yet.
function chatModelsState(deps: ChoiceDeps, configured: readonly string[]): string {
  return JSON.stringify(configured.map((id) => [id, currentConversationReady(deps, id)]));
}

/**
 * The chat model the person chose last while it is still a configured chat model, or undefined.
 * The Chat's default election asks it first (`defaultChatModelId`); readiness stays its own check.
 */
export function savedChatModelChoice(deps: ChoiceDeps, correlationId: string): string | undefined {
  const configured = configuredModelIds(deps, "chat");
  const read = readChoice(deps, "chat", configured, correlationId);
  const saved = read?.modelId ?? undefined;
  // What the file holds now is what the next turn compares against, so a lost or replaced record
  // is written again at the next turn instead of being skipped as unchanged.
  if (deps.uiDbPath !== undefined) {
    if (read?.unread === true || read?.heldBack === true)
      withheldChatChoices.set(deps.uiDbPath, {
        unread: read.unread,
        defaults: withheldChatChoices.get(deps.uiDbPath)?.defaults ?? new Set(),
      });
    else withheldChatChoices.delete(deps.uiDbPath);
    answeredForListing.delete(deps.uiDbPath);
    savedChatChoices.set(deps.uiDbPath, saved);
    readAgainst.set(deps.uiDbPath, chatModelsState(deps, configured));
  }
  return saved;
}

/**
 * The saved choice for a passive listing: what this process last read or wrote, so that a polled
 * route adds no file read and no Activity Log line. It reads the file on the first call, and again
 * when nothing was restored and the configured chat models or their readiness changed since, and
 * while the last read could not tell what the file holds or held the choice back.
 */
export function peekSavedChatModelChoice(
  deps: ChoiceDeps,
  correlationId: string,
): string | undefined {
  const path = deps.uiDbPath;
  if (path === undefined) return savedChatModelChoice(deps, correlationId);
  const known = savedChatChoices.get(path);
  if (known !== undefined) return known;
  if (withheldChatChoices.get(path)?.unread === true)
    return readForListing(deps, path, correlationId);
  if (readAgainst.get(path) === chatModelsState(deps, configuredModelIds(deps, "chat")))
    return undefined;
  return withheldChatChoices.has(path)
    ? readForListing(deps, path, correlationId)
    : savedChatModelChoice(deps, correlationId);
}

// While the stored choice does not count, only a listing looks again. It answers the listing alone:
// the guard over the choice (`withheldChatChoices`) follows new Chats and turns, never a poll.
function readForListing(deps: ChoiceDeps, path: string, correlationId: string): string | undefined {
  const configured = configuredModelIds(deps, "chat");
  const state = chatModelsState(deps, configured);
  const answered = answeredForListing.get(path);
  if (answered !== undefined && (answered.modelId !== undefined || answered.state === state))
    return answered.modelId;
  const read = readChoice(deps, "chat", configured, correlationId);
  if (read === undefined || read.unread) {
    answeredForListing.delete(path);
    return undefined;
  }
  const modelId = read.modelId ?? undefined;
  answeredForListing.set(path, { modelId, state });
  return modelId;
}

// What a listing read while the choice did not count, "no model" included, and the models it was read
// against. A new Chat's own read removes it; a saved choice goes before it.
const answeredForListing = new Map<
  string,
  { readonly modelId: string | undefined; readonly state: string }
>();
// The chat model this process last saved per file: a turn with the same model writes nothing.
const savedChatChoices = new Map<string, string | undefined>();
// The configured chat models and their readiness the last read was answered against, per file.
const readAgainst = new Map<string, string>();
// Files whose stored choice does not count just now, because another program held the file or the
// choice is held back until its model is activated, with every default a Chat then started with: a
// turn with such a default must not replace the person's choice.
const withheldChatChoices = new Map<
  string,
  { readonly unread: boolean; readonly defaults: Set<string> }
>();
// A person's pick whose write failed, per file: the next turn with that model tries again.
const unsavedChatPicks = new Map<string, string>();

// The person did not choose the default; the same model as a pick that was not saved yet is chosen.
function standsInForWithheldChoice(path: string, modelId: string): boolean {
  return (
    withheldChatChoices.get(path)?.defaults.has(modelId) === true &&
    unsavedChatPicks.get(path) !== modelId
  );
}

/** True while the person's stored choice exists but could not be read: a listing names no model then. */
export function chatModelChoiceUnread(deps: ChoiceDeps): boolean {
  const path = deps.uiDbPath;
  if (path === undefined || answeredForListing.has(path)) return false;
  return withheldChatChoices.get(path)?.unread === true;
}

/** Names the default a new Chat starts with, while the person's stored choice does not count. */
export function noteDefaultWithoutChoice(deps: ChoiceDeps, modelId: string): void {
  if (deps.uiDbPath !== undefined) withheldChatChoices.get(deps.uiDbPath)?.defaults.add(modelId);
}

function readChoice(
  deps: ChoiceDeps,
  surface: ModelChoiceSurface,
  configured: readonly string[],
  correlationId: string,
): RememberedChoice | undefined {
  return choiceOf(deps, surface, correlationId)?.read(
    configured,
    (modelId) => currentConversationReady(deps, modelId),
    correlationId,
  );
}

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
 * Every turn reports its model; only a change is written. While the stored choice does not count,
 * a turn with the default that stood in for it is no pick and does not replace it; nor does a new
 * Chat that only carries that default over from the open one (`modelCarriedOver`).
 */
export function rememberChatModelChoice(
  deps: ChoiceDeps,
  modelId: string,
  correlationId: string,
  by: "turn" | "pick" = "turn",
): void {
  if (deps.uiDbPath === undefined) return;
  if (by === "turn" && standsInForWithheldChoice(deps.uiDbPath, modelId)) return;
  if (savedChatChoices.get(deps.uiDbPath) === modelId) {
    unsavedChatPicks.delete(deps.uiDbPath);
    return;
  }
  const models = configuredModels(deps, "chat");
  if (outranked(models, modelId)) return;
  if (by === "pick") unsavedChatPicks.set(deps.uiDbPath, modelId);
  const outcome = choiceOf(deps, "chat", correlationId)?.write(
    modelId,
    models.map((model) => model.id),
    correlationId,
  );
  if (outcome !== "saved") return;
  savedChatChoices.set(deps.uiDbPath, modelId);
  withheldChatChoices.delete(deps.uiDbPath);
  unsavedChatPicks.delete(deps.uiDbPath);
}

/** The coding model the person chose last, or that it is no longer configured (#4849). */
export function handleGetCodingModelChoice(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const correlationId = ctx.correlationId ?? newCorrelationId();
  const read = readChoice(deps, "coding-workbench", configuredModelIds(deps), correlationId);
  // Not known is not "none": the page keeps its default and hands no older browser copy over.
  if (read?.unread === true || read?.heldBack === true)
    return {
      status: 503,
      body: errorBody("UNAVAILABLE", "Keiko cannot use the stored model choice right now."),
    };
  const body: CodingModelChoiceWire =
    read?.removed === true ? { modelId: null, removed: true } : { modelId: read?.modelId ?? null };
  return { status: 200, body, headers: { "Cache-Control": "no-store" } };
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
