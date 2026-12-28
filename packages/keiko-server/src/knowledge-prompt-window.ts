// Fits a Knowledge Pod answer prompt into the answering model's input budget (field report 1.1.13).
//
// The Knowledge Pod answer prompt carries up to `maxPromptReferences` excerpts and used to be sent
// whatever the model's window: a deployment with a small window then refused every grounded
// question, and after Keiko adopted a provider-reported window there was nothing to re-plan. The
// prompt now keeps the highest-ranked references that fit — the numbering of the kept references is
// unchanged, so their [n] markers still resolve — and refuses locally when not even one fits. The
// token count is the gateway admission's own (`countGatewayPromptTokens`), never a second estimate.

import type { ContextProfile } from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  countGatewayPromptTokens,
  type GatewayPromptTokenInput,
} from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { ContextOverflowError } from "@oscharko-dev/keiko-security/errors/gateway";

import { correlationIdOrUnknown } from "./correlation.js";
import { longestPassageChars } from "./knowledge-passage-budget.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import { getServerLogger } from "./observability/index.js";

const KNOWLEDGE_PROMPT_WINDOW_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.prompt.window-fitted",
  category: "search",
  owner: "keiko-server",
  emitter: "knowledge-prompt-window.logPromptWindowFit",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["trimmed", "metadata-trimmed", "refused"],
    },
    referenceCount: { type: "integer", dataClass: "count", required: true },
    sentReferenceCount: { type: "integer", dataClass: "count", required: true },
    inputBudget: { type: "integer", dataClass: "count", required: true },
    // The estimate of the prompt that was sent (trimmed) or of the smallest one refused.
    promptTokens: { type: "integer", dataClass: "count", required: true },
    // Set when passages were cut to one shared length so that more of them fit.
    passageCharsLimit: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["knowledge-prompt-window"],
  proofIds: ["search.prompt.window-fitted.line"],
  releaseImpact: "patch",
});

export interface PromptWindowFit {
  readonly state: "trimmed" | "metadata-trimmed" | "refused";
  readonly referenceCount: number;
  readonly sentReferenceCount: number;
  readonly promptTokens: number;
  /** The input budget the prompt was fitted to. */
  readonly inputBudget: number;
  readonly passageCharsLimit?: number;
}

/**
 * Records a grounded prompt that was trimmed or refused to fit the model. The Knowledge Pod and
 * hybrid prompts report through `fitKnowledgePrompt`; the multi-source prompt, which trims excerpt
 * bytes instead of references, reports here directly (PR #3678 review).
 */
export function logPromptWindowFit(fit: PromptWindowFit, correlationId: string | undefined): void {
  getServerLogger().info(
    activityLogEvent(
      KNOWLEDGE_PROMPT_WINDOW_OPERATION,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        ...(fit.state === "refused" ? { errorKind: "invalid-request" } : {}),
      },
      { ...fit, completeness: "complete", loss: "none" },
    ),
  );
}

/** Where a fitted prompt reports: the request's correlation and the server diagnostic port. */
export interface KnowledgePromptWindowContext {
  readonly correlationId: string | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

// A local refusal never reaches the gateway, so its structured failure diagnostic — error class and
// dist-anchored frames on the request's correlation — is emitted here (PR #3678 review).
function refusal(context: KnowledgePromptWindowContext): ContextOverflowError {
  const error = new ContextOverflowError(
    "the grounded question with one reference exceeds the model input budget",
  );
  emitServerDiagnostic(
    context.diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(context.correlationId),
      operation: "search.prompt.window-fitted",
      source: "knowledge-prompt-window.fit",
      error,
      summary:
        "A Knowledge Pod question did not fit the model's context window with a single reference.",
      redact: (message): string => message,
    }),
  );
  return error;
}

export interface FittedKnowledgePrompt<T> {
  readonly prompt: T;
  readonly referenceCount: number;
  /** The length every passage of the prompt was cut to at most. */
  readonly passageChars: number;
}

/** The passage lengths a prompt may be rendered with: whole, and the shortest before one drops. */
export interface PassageRange {
  readonly floor: number;
  readonly ceiling: number;
}

export interface KnowledgePromptInput extends GatewayPromptTokenInput {
  /** One entry per reference. Zero for anything that stays shortened or has no passage. */
  readonly completePassageChars?: readonly number[];
}

const WHOLE_PASSAGES: PassageRange = { floor: 0, ceiling: 0 };

function promptTokens(prompt: GatewayPromptTokenInput, profile: ContextProfile): number {
  return countGatewayPromptTokens(prompt, profile.tokenAccounting, {
    contextWindow: profile.maxInputTokens,
  });
}

function fitsBudget(prompt: GatewayPromptTokenInput, profile: ContextProfile): boolean {
  return promptTokens(prompt, profile) <= profile.effectiveInputBudget;
}

// Largest reference count in [1, available) whose prompt fits; 0 when not even one fits.
function largestFittingCount(available: number, fits: (referenceCount: number) => boolean): number {
  let low = 0;
  let high = available - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

// Whole passages lose their shortening labels. Each such transition can make the prompt smaller
// even as the excerpt grows, so search for a fitting interval before using the length bisection.
function fittingPassageRange(
  lengths: readonly number[],
  { floor, ceiling }: PassageRange,
  fits: (chars: number) => boolean,
): PassageRange | undefined {
  if (fits(ceiling)) return { floor: ceiling, ceiling };
  const starts = new Set([floor, ...lengths.filter((chars) => chars > floor && chars < ceiling)]);
  let end = ceiling - 1;
  for (const start of [...starts].sort((a, b) => b - a)) {
    if (start <= end && fits(start)) return { floor: start, ceiling: end };
    end = start - 1;
  }
  return undefined;
}

function refuse(
  available: number,
  smallest: GatewayPromptTokenInput,
  profile: ContextProfile,
  context: KnowledgePromptWindowContext,
): never {
  logPromptWindowFit(
    {
      state: "refused",
      referenceCount: available,
      sentReferenceCount: 0,
      promptTokens: promptTokens(smallest, profile),
      inputBudget: profile.effectiveInputBudget,
    },
    context.correlationId,
  );
  throw refusal(context);
}

/**
 * Renders the prompt with the highest-ranked `available` references and whole passages. A prompt
 * over the profile's input budget first cuts its passages to one shared length, down to
 * `passages.floor`, and only then drops trailing references. Throws `ContextOverflowError` when the
 * question with a single reference already exceeds the budget: a grounded answer without evidence
 * would read as "nothing found" instead of the real cause.
 */
export function fitKnowledgePrompt<T extends KnowledgePromptInput>(
  available: number,
  render: (referenceCount: number, passageChars: number) => T,
  profile: ContextProfile | undefined,
  context: KnowledgePromptWindowContext,
  passages: PassageRange = WHOLE_PASSAGES,
): FittedKnowledgePrompt<T> {
  const { ceiling } = passages;
  const floor = Math.min(passages.floor, ceiling);
  const full = render(available, ceiling);
  if (profile === undefined || available === 0 || fitsBudget(full, profile)) {
    return { prompt: full, referenceCount: available, passageChars: ceiling };
  }
  const fits = (count: number, chars: number): boolean =>
    fitsBudget(count === available && chars === ceiling ? full : render(count, chars), profile);
  const rangeFor = (count: number): PassageRange | undefined =>
    fittingPassageRange(
      full.completePassageChars?.slice(0, count) ?? [],
      { floor, ceiling },
      (chars) => fits(count, chars),
    );
  const allRange = rangeFor(available);
  const count =
    allRange === undefined
      ? largestFittingCount(available, (kept) => rangeFor(kept) !== undefined)
      : available;
  const range = allRange ?? (count === 0 ? undefined : rangeFor(count));
  if (range === undefined) refuse(available, render(1, floor), profile, context);
  const passageChars = longestPassageChars(
    (chars) => fits(count, chars),
    range.floor,
    range.ceiling,
  );
  const prompt = render(count, passageChars);
  logPromptWindowFit(
    {
      state: "trimmed",
      referenceCount: available,
      sentReferenceCount: count,
      promptTokens: promptTokens(prompt, profile),
      inputBudget: profile.effectiveInputBudget,
      ...(passageChars < ceiling ? { passageCharsLimit: passageChars } : {}),
    },
    context.correlationId,
  );
  return { prompt, referenceCount: count, passageChars };
}

/**
 * The estimated size of a rendered prompt, the share its source excerpts take (the difference to
 * the same prompt rendered without references) and the share of its system instructions. Counted
 * with the admission's own accounting.
 */
export function knowledgePromptShare(
  prompt: GatewayPromptTokenInput,
  withoutSources: GatewayPromptTokenInput,
  accounting: ContextProfile["tokenAccounting"],
): {
  readonly estimatedTokens: number;
  readonly sourceTokens: number;
  readonly instructionTokens: number;
} {
  const estimatedTokens = countGatewayPromptTokens(prompt, accounting);
  const instructions = prompt.messages.filter((message) => message.role === "system");
  return {
    estimatedTokens,
    sourceTokens: Math.max(
      0,
      estimatedTokens - countGatewayPromptTokens(withoutSources, accounting),
    ),
    instructionTokens: countGatewayPromptTokens({ messages: instructions }, accounting),
  };
}
