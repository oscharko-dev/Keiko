// BFF route for the governed editor completion gateway (Issue #1199, ADR-0042 D4/D5/D6).
//
//   POST /api/editor/completion — produce completion items for an editor overlay. Two governed tiers:
//     Tier 1 (always): deterministic, model-free language-service completion (#1198) — the source of
//       truth and the always-available default.
//     Tier 2 (gated):  model-assisted completion routed through the Model Gateway, run ONLY when the
//       completion-model selection (#1210) elects an aligned ("instruct"/"edit-tuned") infilling model
//       in budget. The as-you-type tier may run on a trigger character; the manual tier runs only on an
//       explicit invoke. When no governed model is usable the route degrades to deterministic-only and
//       records the content-free degrade reason — never a silent ungoverned fallback.
//
// Model-assisted completion enriches its prompt with governed coding context (#1211, repository search
// plus — when a capsule/capsule-set is selected and the budget allows — Local Knowledge and retained
// memory), assembled server-side and recorded as content-free evidence. The response is content-free
// apart from reviewable `insertText`: per-item origin plus a source/provenance rollup with a SHA-256
// prompt hash, never the prompt, the buffer, or any retrieved excerpt. The browser never reaches the
// Model Gateway, retrieval, or any provider directly (Acceptance Criterion 5).

import type {
  CodingContextPack,
  CodingContextRequest,
  CompletionDegradeReason,
  CompletionInteractionMode,
  CompletionModelSelection,
  EditorCompletionItemOrigin,
  EditorCompletionSource,
  EditorCompletionWireItem,
  EditorCompletionWireRequest,
  EditorCompletionWireResponse,
  LanguageCompletionItem,
  LanguageCompletionResult,
  LanguageServiceLimits,
  LanguageServiceRequest,
  UsageMetadata,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_CONTEXT_SCHEMA_VERSION,
  CODING_CONTEXT_BUDGETS,
  toCodingContextWirePack,
} from "@oscharko-dev/keiko-contracts/runtime/coding-context";
import { DEFAULT_LANGUAGE_SERVICE_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/language-service";
import {
  EDITOR_COMPLETION_SCHEMA_VERSION,
  parseEditorCompletionRequest,
} from "@oscharko-dev/keiko-contracts/runtime/editor-completion";
import { isValidScopePath } from "@oscharko-dev/keiko-contracts/runtime/connected-context";
import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import { selectCompletionModel } from "@oscharko-dev/keiko-model-gateway";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { errorBody, type RouteContext, type RouteResult } from "../routes.js";
import { currentGateway, currentGatewayConfig, type UiHandlerDeps } from "../deps.js";
import { readJsonObject, resolveRequestRoot, runFilesHandler } from "../files.js";
import { MODEL_AS_YOU_TYPE_TIMEOUT_MS } from "./asYouTypeTimeout.js";
import { assembleCodingContext } from "./codingContext.js";
import { recordCodingContextEvidence } from "./codingContextEvidence.js";
import { recordEditorCompletionModelEvidence } from "./completionModelEvidence.js";
import {
  clientAbortSignal,
  resolveOverlayPath,
  runEditorLanguageOperation,
  STATUS_BY_CODE,
} from "./languageRoutes.js";
import {
  buildModelCompletionPrompt,
  generateModelCompletions,
  type GenerateModelCompletionsInput,
  type ModelChatFn,
  type ModelCompletionItem,
} from "./editorCompletionModel.js";
import {
  estimateEditorModelReservationTokens,
  settleModelUsage,
  sharedEditorModelTokenBudget,
  type EditorModelTokenBudget,
  type EditorModelTokenReservation,
} from "./editorModelTokenBudget.js";
import { strictRedactor } from "../content-redactor.js";

// The overlay buffer may be up to the document-size cap; allow 64 KiB of JSON envelope on top.
const MAX_COMPLETION_BODY_BYTES = DEFAULT_LANGUAGE_SERVICE_LIMITS.maxDocumentBytes + 64 * 1024;
// Content-free identifier of the completion governance policy version (audit correlation).
const COMPLETION_GATEWAY_POLICY_VERSION = "editor-completion/1";
const MAX_MODEL_ITEMS = 8;
const MAX_MODEL_INSERT_TEXT_CHARS = 2_000;
const MAX_CONTEXT_CHANGED_FILES = 64;
export const COMPLETION_LANGUAGE_SERVICE_LIMITS = {
  ...DEFAULT_LANGUAGE_SERVICE_LIMITS,
  deadlineMs: 500,
} as const;
// KEIKO-0667: MODEL_AS_YOU_TYPE_TIMEOUT_MS now lives in ./asYouTypeTimeout.js, shared with
// inlineCompletionRoutes.ts, so a change to the number cannot silently split the two routes.

/** Builds the chat function for the elected model. Injectable so tests avoid a live model call. */
export type CompletionChatFactory = (config: GatewayConfig, modelId: string) => ModelChatFn;

export interface EditorCompletionRouteOptions {
  readonly chatFactory?: CompletionChatFactory | undefined;
  /** Injectable per-root token budget (tests supply a fresh one); defaults to a shared instance. */
  readonly tokenBudget?: EditorModelTokenBudget | undefined;
  /** Injectable clock for the token budget; defaults to `Date.now`. */
  readonly now?: (() => number) | undefined;
  /** Test-only deterministic language-service limits seam; production keeps the default deadline. */
  readonly languageServiceLimits?: LanguageServiceLimits | undefined;
  /** Test-only deterministic language-service clock seam; production keeps the real clock. */
  readonly languageServiceNow?: (() => number) | undefined;
}

// Default chat seam: route the elected model through the Model Gateway, server-side only.
function defaultChatFactoryFor(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): CompletionChatFactory {
  return (_config, modelId): ModelChatFn => {
    const gateway = currentGateway(deps);
    if (gateway === undefined) throw new TypeError("Model gateway is unavailable.");
    return async (chatRequest, chatSignal) => {
      const response = await gateway.chat({
        modelId,
        messages: [
          { role: "system", content: chatRequest.system },
          { role: "user", content: chatRequest.user },
        ],
        cancellationSignal: chatSignal,
        logContext: { correlationId },
      });
      return { content: response.content, usage: response.usage };
    };
  };
}

function isRouteResult(value: unknown): value is RouteResult {
  return typeof value === "object" && value !== null && "status" in value && "body" in value;
}

function redactPromptText(deps: UiHandlerDeps, value: string): string {
  const stripped = stripUnsafeFormatChars(value);
  const redacted = deps.redactor(stripped);
  return typeof redacted === "string" ? redacted : stripped;
}

// ─── Model tier (gated) ────────────────────────────────────────────────────────────────────────

interface ModelTierOutcome {
  readonly items: readonly ModelCompletionItem[];
  readonly modelMode: CompletionInteractionMode;
  readonly degradeReason?: CompletionDegradeReason | undefined;
  readonly modelId?: string | undefined;
  readonly latencyClass?: string | undefined;
  readonly promptHash?: string | undefined;
  readonly contextSources: readonly EditorCompletionSource[];
  readonly truncated: boolean;
  // Token usage of the elected model call (content-free counts), recorded into the per-root token
  // budget by the tier; absent on every deterministic/degrade path.
  readonly usage?: UsageMetadata | undefined;
}

interface ElectedModelContext {
  readonly request: EditorCompletionWireRequest;
  readonly realRoot: string;
  readonly fs: WorkspaceFs;
  readonly signal: AbortSignal;
  readonly deps: UiHandlerDeps;
  readonly selection: CompletionModelSelection;
  readonly modelId: string;
  readonly chatFactory: CompletionChatFactory;
  readonly config: GatewayConfig;
  readonly tokenBudget: EditorModelTokenBudget;
  readonly nowMs: number;
  readonly correlationId: string | undefined;
}

const DETERMINISTIC_OUTCOME = (
  mode: CompletionInteractionMode,
  degradeReason: CompletionDegradeReason | undefined,
  modelId: string | undefined,
  latencyClass: string | undefined,
): ModelTierOutcome => ({
  items: [],
  modelMode: mode,
  degradeReason,
  modelId,
  latencyClass,
  contextSources: [],
  truncated: false,
});

function buildContextRequest(request: EditorCompletionWireRequest): CodingContextRequest {
  return {
    schemaVersion: CODING_CONTEXT_SCHEMA_VERSION,
    purpose: "completion",
    editorSessionId: request.editorSessionId,
    documentPath: request.document.path,
    symbol: request.context?.symbol,
    queryText: request.context?.queryText,
    changedFiles: request.context?.changedFiles,
    capsuleId: request.context?.capsuleId,
    capsuleSetId: request.context?.capsuleSetId,
  };
}

function dedupeChangedFiles(paths: readonly string[]): readonly string[] {
  return [...new Set(paths)];
}

function invalidChangedFiles(message: string): RouteResult {
  return { status: 400, body: errorBody("INVALID_REQUEST", message) };
}

function sanitizeChangedFiles(
  realRoot: string,
  fs: WorkspaceFs,
  changedFiles: readonly string[] | undefined,
): readonly string[] | RouteResult | undefined {
  if (changedFiles === undefined) {
    return undefined;
  }
  const deduped = dedupeChangedFiles(changedFiles);
  if (deduped.length > MAX_CONTEXT_CHANGED_FILES) {
    return invalidChangedFiles(
      `context.changedFiles must contain at most ${MAX_CONTEXT_CHANGED_FILES.toString()} paths.`,
    );
  }
  for (const changed of deduped) {
    if (!isValidScopePath(changed, { mustBeRelative: true })) {
      return invalidChangedFiles(
        `context.changedFiles contains an invalid workspace-relative path: ${changed}`,
      );
    }
    resolveOverlayPath(realRoot, changed, fs);
  }
  return deduped.length > 0 ? deduped : undefined;
}

function sanitizeRequestContext(
  request: EditorCompletionWireRequest,
  realRoot: string,
  fs: WorkspaceFs,
): EditorCompletionWireRequest | RouteResult {
  const changedFiles = sanitizeChangedFiles(realRoot, fs, request.context?.changedFiles);
  if (isRouteResult(changedFiles)) {
    return changedFiles;
  }
  if (request.context === undefined) {
    return request;
  }
  return {
    ...request,
    context: {
      ...(request.context.queryText === undefined ? {} : { queryText: request.context.queryText }),
      ...(request.context.symbol === undefined ? {} : { symbol: request.context.symbol }),
      ...(request.context.capsuleId === undefined ? {} : { capsuleId: request.context.capsuleId }),
      ...(request.context.capsuleSetId === undefined
        ? {}
        : { capsuleSetId: request.context.capsuleSetId }),
      ...(changedFiles === undefined ? {} : { changedFiles }),
    },
  };
}

function effectiveContextBudgetBytes(request: EditorCompletionWireRequest): number {
  return Math.min(
    CODING_CONTEXT_BUDGETS.completion.budgetBytes,
    Math.max(0, Math.trunc(request.contextBudgetBytes)),
  );
}

function modelSignal(selection: CompletionModelSelection, signal: AbortSignal): AbortSignal {
  if (selection.mode !== "as-you-type") {
    return signal;
  }
  return AbortSignal.any([signal, AbortSignal.timeout(MODEL_AS_YOU_TYPE_TIMEOUT_MS)]);
}

// Map the coding-context source kinds that actually contributed an excerpt to the AC7 completion
// source vocabulary. Source kinds outside that vocabulary (QI, workflow, files-focus) are not surfaced.
function contextSourcesFromPack(pack: CodingContextPack): readonly EditorCompletionSource[] {
  const mapping: Partial<
    Record<CodingContextPack["excerpts"][number]["citation"]["sourceKind"], EditorCompletionSource>
  > = {
    "repo-search": "repository-context",
    "local-knowledge": "local-knowledge",
    memory: "memory",
    "connected-context": "connected-context",
  };
  const sources = new Set<EditorCompletionSource>();
  for (const excerpt of pack.excerpts) {
    const mapped = mapping[excerpt.citation.sourceKind];
    if (mapped !== undefined) {
      sources.add(mapped);
    }
  }
  return [...sources];
}

function recordModelEvidence(input: {
  readonly deps: UiHandlerDeps;
  readonly modelId: string;
  readonly selection: CompletionModelSelection;
  readonly promptHash: string;
  readonly itemCount: number;
  readonly truncated: boolean;
  readonly usage: UsageMetadata | undefined;
  readonly nowMs: number;
}): void {
  recordEditorCompletionModelEvidence(
    input.deps.evidenceStore,
    strictRedactor(input.deps),
    {
      modelId: input.modelId,
      modelMode: input.selection.mode,
      latencyClass: input.selection.latencyClass,
      gatewayPolicyVersion: COMPLETION_GATEWAY_POLICY_VERSION,
      promptHash: input.promptHash,
      itemCount: input.itemCount,
      truncated: input.truncated,
      usage: input.usage,
    },
    input.nowMs,
  );
}

function completionGenerationInput(
  ctx: ElectedModelContext,
  pack: CodingContextPack,
): GenerateModelCompletionsInput {
  return {
    overlayText: ctx.request.document.text,
    position: ctx.request.position,
    languageId: ctx.request.document.languageId,
    contextPack: pack,
    maxItems: MAX_MODEL_ITEMS,
    maxInsertTextChars: MAX_MODEL_INSERT_TEXT_CHARS,
    redactText: (value) => redactPromptText(ctx.deps, value),
  };
}

function maxOutputTokensForModel(config: GatewayConfig, modelId: string): number {
  const capability = config.capabilities?.find((candidate) => candidate.id === modelId);
  return Math.max(
    1,
    capability?.maxOutputTokens ?? Math.ceil((MAX_MODEL_ITEMS * MAX_MODEL_INSERT_TEXT_CHARS) / 4),
  );
}

function reserveModelCompletion(
  ctx: ElectedModelContext,
  input: GenerateModelCompletionsInput,
): EditorModelTokenReservation | undefined {
  const prompt = buildModelCompletionPrompt(input);
  return ctx.tokenBudget.tryReserve(
    ctx.realRoot,
    ctx.nowMs,
    estimateEditorModelReservationTokens(prompt, maxOutputTokensForModel(ctx.config, ctx.modelId)),
  );
}

function modelOutcomeFromGenerated(
  ctx: ElectedModelContext,
  pack: CodingContextPack,
  generated: Awaited<ReturnType<typeof generateModelCompletions>>,
): ModelTierOutcome {
  return {
    items: generated.items,
    modelMode: ctx.selection.mode,
    modelId: ctx.modelId,
    latencyClass: ctx.selection.latencyClass,
    promptHash: generated.promptHash,
    contextSources: generated.items.length > 0 ? contextSourcesFromPack(pack) : [],
    truncated: generated.truncated,
    ...(generated.usage === undefined ? {} : { usage: generated.usage }),
  };
}

// Runs the elected model: assembles coding context (#1211), records content-free evidence, and calls
// the gateway through the injected chat factory. A failure throws to the caller, which degrades.
async function runElectedModel(ctx: ElectedModelContext): Promise<ModelTierOutcome> {
  // Resolve the gateway before the first await so model selection and provider state belong to one
  // runtime-config generation even if setup replaces the live configuration during context intake.
  const chat = ctx.chatFactory(ctx.config, ctx.modelId);
  const pack = await assembleCodingContext(buildContextRequest(ctx.request), {
    editorOperation: "completion",
    deps: ctx.deps,
    realRoot: ctx.realRoot,
    fs: ctx.fs,
    signal: ctx.signal,
    nowMs: ctx.nowMs,
    budgetBytes: effectiveContextBudgetBytes(ctx.request),
    // The git context calls the git routes in-process; without the id their failure lines are
    // orphaned under UNKNOWN_CORRELATION_ID (AGENTS.md §8 Rule 1).
    correlationId: ctx.correlationId,
  });
  recordCodingContextEvidence(
    ctx.deps.evidenceStore,
    strictRedactor(ctx.deps),
    toCodingContextWirePack(pack),
    ctx.nowMs,
  );
  const generationInput = completionGenerationInput(ctx, pack);
  const reservation = reserveModelCompletion(ctx, generationInput);
  if (reservation === undefined) {
    return DETERMINISTIC_OUTCOME(
      ctx.selection.mode,
      ctx.selection.degradeReason,
      ctx.modelId,
      ctx.selection.latencyClass,
    );
  }
  const generated = await generateModelCompletions(generationInput, chat, ctx.signal);
  settleModelUsage(reservation, generated.usage);
  recordModelEvidence({
    deps: ctx.deps,
    modelId: ctx.modelId,
    selection: ctx.selection,
    promptHash: generated.promptHash,
    itemCount: generated.items.length,
    truncated: generated.truncated,
    usage: generated.usage,
    nowMs: ctx.nowMs,
  });
  return modelOutcomeFromGenerated(ctx, pack, generated);
}

// Decides whether the gated model tier runs for this request and, if so, runs it. The cost ceiling
// (#1206) and the aligned-FIM guardrail (#1210) are enforced by `selectCompletionModel`.
// One options object rather than a positional list: the correlation id the git context needs is an
// eighth input, and eight positionals both trip Sonar's parameter ceiling and make the call site
// unreadable at a glance.
interface ModelTierInputs {
  readonly request: EditorCompletionWireRequest;
  readonly realRoot: string;
  readonly fs: WorkspaceFs;
  readonly signal: AbortSignal;
  readonly deps: UiHandlerDeps;
  readonly chatFactory: CompletionChatFactory;
  readonly tokenBudget: EditorModelTokenBudget;
  readonly now: () => number;
  readonly correlationId: string | undefined;
}

async function runModelTier(inputs: ModelTierInputs): Promise<ModelTierOutcome> {
  const { request, realRoot, fs, signal, deps, chatFactory, tokenBudget, now } = inputs;
  const config = currentGatewayConfig(deps);
  if (config === undefined) {
    return DETERMINISTIC_OUTCOME("deterministic", "no-infilling-model", undefined, undefined);
  }
  const selection: CompletionModelSelection = selectCompletionModel(
    config,
    request.maxCostClass === undefined ? {} : { maxCostClass: request.maxCostClass },
  );
  const modelId = selection.modelId;
  // As-you-type-capable (fast) models may run on a trigger character; a manual-only model runs only on
  // an explicit invoke, bounding per-keystroke cost (ADR-0042 D5/D6).
  const triggerEligible = request.triggerKind === "invoked" || selection.mode === "as-you-type";
  const degraded = (): ModelTierOutcome =>
    DETERMINISTIC_OUTCOME(selection.mode, selection.degradeReason, modelId, selection.latencyClass);
  // Skip the model for an ineligible trigger. The per-root token ceiling (#1206 LLM10) reserves
  // immediately before the provider call once the prompt is known.
  if (selection.mode === "deterministic" || modelId === undefined || !triggerEligible) {
    return degraded();
  }
  try {
    const outcome = await runElectedModel({
      request,
      realRoot,
      fs,
      signal: modelSignal(selection, signal),
      deps,
      selection,
      modelId,
      chatFactory,
      config,
      tokenBudget,
      nowMs: now(),
      correlationId: inputs.correlationId,
    });
    return outcome;
  } catch {
    // ADR-0042 D5 / AC4: a model or retrieval failure degrades to deterministic-only; it never breaks
    // the route or surfaces partial junk to the editor.
    return degraded();
  }
}

// ─── Wire-response assembly ──────────────────────────────────────────────────────────────────────

function wireItem(
  item: {
    label: string;
    kind: LanguageCompletionItem["kind"];
    insertText: string;
    detail?: string | undefined;
    sortText?: string | undefined;
  },
  origin: EditorCompletionItemOrigin,
): EditorCompletionWireItem {
  return {
    label: item.label,
    kind: item.kind,
    insertText: item.insertText,
    origin,
    ...(item.detail === undefined ? {} : { detail: item.detail }),
    ...(item.sortText === undefined ? {} : { sortText: item.sortText }),
  };
}

function deterministicWireItem(item: LanguageCompletionItem): EditorCompletionWireItem {
  return wireItem(
    {
      label: item.label,
      kind: item.kind,
      // LSP completion items may omit `insertText` (the label is inserted verbatim).
      insertText: item.insertText ?? item.label,
      detail: item.detail,
      sortText: item.sortText,
    },
    "deterministic",
  );
}

function mergeItems(
  deterministic: readonly LanguageCompletionItem[],
  model: readonly ModelCompletionItem[],
  maxItems: number,
): { items: readonly EditorCompletionWireItem[]; capped: boolean } {
  const items: EditorCompletionWireItem[] = [];
  const seen = new Set<string>();
  let capped = false;

  function push(candidate: EditorCompletionWireItem): void {
    if (seen.has(candidate.insertText)) {
      return;
    }
    if (items.length >= maxItems) {
      capped = true;
      return;
    }
    seen.add(candidate.insertText);
    items.push(candidate);
  }

  // Deterministic completions remain first and win de-dupe conflicts; model items are additive.
  for (const item of deterministic) {
    push(deterministicWireItem(item));
  }
  for (const item of model) {
    push(wireItem(item, "model-assisted"));
  }
  return { items, capped };
}

// The model-identifying fields (modelId, latencyClass, gatewayPolicyVersion, promptHash) are present
// only when model-assisted items were actually produced — they identify the model that produced THIS
// response's items, matching the wire contract. `modelMode`/`degradeReason` always reflect the
// selection, so an elected-but-unused model is still visible to the client without a misleading
// model-identity/audit signal at the response level. (The model invocation itself, including the
// invoked-but-empty case, is recorded server-side as content-free evidence by the route.)
function buildProvenance(
  model: ModelTierOutcome,
  producedModelItems: boolean,
): EditorCompletionWireResponse["provenance"] {
  const sources: EditorCompletionSource[] = ["deterministic-language-service"];
  if (producedModelItems) {
    sources.push("model-assisted", ...model.contextSources);
  }
  return {
    sources: [...new Set(sources)],
    modelMode: model.modelMode,
    ...(model.degradeReason === undefined ? {} : { degradeReason: model.degradeReason }),
    ...(producedModelItems && model.modelId !== undefined ? { modelId: model.modelId } : {}),
    ...(producedModelItems && model.latencyClass !== undefined
      ? { latencyClass: model.latencyClass }
      : {}),
    ...(producedModelItems ? { gatewayPolicyVersion: COMPLETION_GATEWAY_POLICY_VERSION } : {}),
    ...(producedModelItems && model.promptHash !== undefined
      ? { promptHash: model.promptHash }
      : {}),
  };
}

function buildWireResponse(
  deterministic: LanguageCompletionResult,
  model: ModelTierOutcome,
): EditorCompletionWireResponse {
  const { items, capped } = mergeItems(
    deterministic.items,
    model.items,
    DEFAULT_LANGUAGE_SERVICE_LIMITS.maxCompletionItems,
  );
  const producedModelItems = items.some((item) => item.origin === "model-assisted");
  return {
    schemaVersion: EDITOR_COMPLETION_SCHEMA_VERSION,
    items,
    isIncomplete: deterministic.isIncomplete || capped,
    truncated: deterministic.truncated || model.truncated || capped,
    provenance: buildProvenance(model, producedModelItems),
  };
}

async function runDeterministicCompletion(input: {
  readonly request: EditorCompletionWireRequest;
  readonly deps: UiHandlerDeps;
  readonly realRoot: string;
  readonly fs: WorkspaceFs;
  readonly overlayAbsolutePath: string;
  readonly signal: AbortSignal;
  readonly limits?: LanguageServiceLimits | undefined;
  readonly now?: (() => number) | undefined;
}): Promise<LanguageCompletionResult | RouteResult> {
  const langRequest: LanguageServiceRequest = {
    operation: "completion",
    root: input.request.root,
    document: input.request.document,
    position: input.request.position,
  };
  const outcome = await runEditorLanguageOperation(
    langRequest,
    input.deps,
    input.realRoot,
    input.overlayAbsolutePath,
    input.signal,
    input.fs,
    {
      limits: input.limits ?? COMPLETION_LANGUAGE_SERVICE_LIMITS,
      now: input.now,
    },
  );
  if (outcome.kind === "error") {
    return {
      status: STATUS_BY_CODE[outcome.code],
      body: errorBody(outcome.code, outcome.message),
    };
  }
  if (outcome.kind !== "completion") {
    return { status: 500, body: errorBody("INTERNAL", "Unexpected language-service outcome.") };
  }
  return outcome.result;
}

// ─── Route ──────────────────────────────────────────────────────────────────────────────────────

export async function handleEditorCompletion(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  options: EditorCompletionRouteOptions = {},
): Promise<RouteResult> {
  const body = await readJsonObject(ctx.req, MAX_COMPLETION_BODY_BYTES);
  if (isRouteResult(body)) {
    return body;
  }
  const parsed = parseEditorCompletionRequest(body);
  if (!parsed.ok) {
    return { status: 400, body: errorBody("INVALID_REQUEST", parsed.errors.join("; ")) };
  }
  const request = parsed.value;
  return runFilesHandler(async () => {
    const root = await resolveRequestRoot(ctx, deps, request.root);
    const { canonicalRoot, fs } = root.access;
    const overlayAbsolutePath = resolveOverlayPath(canonicalRoot, request.document.path, fs);
    const sanitizedRequest = sanitizeRequestContext(request, canonicalRoot, fs);
    if (isRouteResult(sanitizedRequest)) {
      return sanitizedRequest;
    }
    const signal = clientAbortSignal(ctx);

    // Tier 1: deterministic language-service completion (always).
    const deterministic = await runDeterministicCompletion({
      request: sanitizedRequest,
      deps,
      realRoot: canonicalRoot,
      fs,
      overlayAbsolutePath,
      signal,
      limits: options.languageServiceLimits,
      now: options.languageServiceNow,
    });
    if (isRouteResult(deterministic)) {
      return deterministic;
    }

    // Tier 2: gated model-assisted completion.
    const model = await runModelTier({
      request: sanitizedRequest,
      realRoot: canonicalRoot,
      fs,
      signal,
      deps,
      chatFactory: options.chatFactory ?? defaultChatFactoryFor(deps, ctx.correlationId),
      tokenBudget: options.tokenBudget ?? sharedEditorModelTokenBudget,
      now: options.now ?? Date.now,
      correlationId: ctx.correlationId,
    });

    return { status: 200, body: deps.redactor(buildWireResponse(deterministic, model)) };
  });
}
