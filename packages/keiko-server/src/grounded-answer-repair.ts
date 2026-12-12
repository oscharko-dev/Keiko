import { findCitationMarkerGroups } from "@oscharko-dev/keiko-contracts/runtime/citation-markers";
import type { CitationRepairDisposition } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  ConnectedContextPack,
  ExplorationBudget,
} from "@oscharko-dev/keiko-contracts/connected-context";
import type {
  GroundedAnswerer,
  GroundedAnswerOptions,
  OrchestratorDeps,
} from "./grounded-orchestrator.js";
import {
  normalizeGroundedAnswerPayload,
  combinedGroundedSynthesisFields,
  retainFailedGroundedSynthesis,
  type GroundedAnswerPayload,
  type GroundedAnswerResult,
} from "./grounded-answer.js";
import {
  buildPackCitationIndex,
  groundedAnswerSourceText,
  parseInlineCitations,
  reconcileInlineCitations,
  reconcileNumericCitations,
} from "./grounded-faithfulness.js";
import {
  citationRepairContent,
  fitsCitationRepairTextLimit,
  hasCitationRepairProse,
} from "./grounded-citation-repair.js";

export interface GroundedRepairContext {
  readonly numericMarkers?: ReadonlySet<number> | undefined;
  readonly question: string;
  readonly pack?: ConnectedContextPack | undefined;
  readonly budget?: ExplorationBudget | undefined;
  readonly invokeRepair?:
    | ((original: string, options: GroundedAnswerOptions) => Promise<GroundedAnswerPayload>)
    | undefined;
  readonly answer: GroundedAnswerResult;
  readonly deps: Pick<
    OrchestratorDeps,
    "signal" | "reliableCitationBehaviour" | "observeCitationBehaviour" | "toolTurn"
  > & {
    readonly answerer?:
      | Pick<
          GroundedAnswerer,
          | "repair"
          | "remainingSynthesisCalls"
          | "pendingSynthesisUsage"
          | "takeFailedSynthesisUsage"
          | "reservedSynthesisOutputTokens"
          | "logicalSynthesisOutputTokens"
          | "completedSynthesisCalls"
        >
      | undefined;
  };
  readonly nowMs: () => number;
  readonly deadlineAtMs?: number | undefined;
}
export interface GroundedRepairResult {
  readonly answer: GroundedAnswerResult;
  readonly disposition: CitationRepairDisposition;
  readonly failure?: unknown;
}

function repairDisposition(ctx: GroundedRepairContext): CitationRepairDisposition | undefined {
  if (!hasSubstantiveEvidenceAnswer(ctx)) return "not-needed";
  if (hasParsedRepairCitations(ctx)) return "not-needed";
  if (ctx.deps.toolTurn?.reportsToolAction === true) return "skipped-tool-action";
  if (!canRepairCitations(ctx)) return "skipped-capability";
  if (ctx.deps.answerer?.remainingSynthesisCalls?.() === 0) return "skipped-budget";
  if (repairBudgetExhausted(ctx)) return "skipped-budget";
  return undefined;
}

function canRepairCitations(ctx: GroundedRepairContext): boolean {
  return (
    fitsCitationRepairTextLimit(ctx.answer.content) &&
    hasCitationRepairProse(groundedAnswerSourceText(ctx.answer.content)) &&
    repairInvoker(ctx) !== undefined
  );
}

function hasSubstantiveEvidenceAnswer(ctx: GroundedRepairContext): boolean {
  const sourceCount = (ctx.answer.filesInPrompt ?? 0) + (ctx.numericMarkers?.size ?? 0);
  return (
    ctx.answer.answerKind === "answer" &&
    ctx.answer.modelInvoked !== false &&
    sourceCount > 0 &&
    groundedAnswerSourceText(ctx.answer.content).trim().length > 0
  );
}

function hasParsedRepairCitations(ctx: GroundedRepairContext): boolean {
  return (
    parseInlineCitations(ctx.answer.content).length > 0 ||
    (ctx.numericMarkers !== undefined &&
      findCitationMarkerGroups(groundedAnswerSourceText(ctx.answer.content)).length > 0)
  );
}

function repairBudgetExhausted(ctx: GroundedRepairContext): boolean {
  const budget = ctx.budget ?? ctx.pack?.budget;
  if (budget === undefined) return true;
  return (
    (ctx.deadlineAtMs !== undefined && ctx.nowMs() >= ctx.deadlineAtMs) ||
    budget.modelInputTokensMax <= (ctx.pack?.usage.modelInputTokens ?? 0) ||
    budget.modelOutputTokensMax <= repairSpentOutputTokens(ctx)
  );
}

// The output the repair's grant has left is the turn's LOGICAL synthesis output (Codex review #8),
// the same accounting the synthesis call admission applies: an attempt the gateway retried as the
// same logical attempt, a steered correction and a confirmed tool round all left the grant (the
// turn's Authority Envelope bounds those), so their output must not skip a repair the admission
// would allow. The physical totals stay in the usage and spend evidence.
function repairSpentOutputTokens(ctx: GroundedRepairContext): number {
  const logical = ctx.deps.answerer?.logicalSynthesisOutputTokens?.();
  return (ctx.pack?.usage.modelOutputTokens ?? 0) + (logical ?? ctx.answer.usage.completionTokens);
}

function combinedRepairAnswer(
  ctx: GroundedRepairContext,
  repaired: GroundedAnswerResult,
): GroundedRepairResult {
  const index = buildPackCitationIndex(
    ctx.answer.sentEvidencePacks ?? (ctx.pack === undefined ? [] : [ctx.pack]),
  );
  const content =
    repaired.modelInvoked === false
      ? undefined
      : citationRepairContent(ctx.answer.content, repaired.content, index, ctx.numericMarkers);
  return {
    disposition: content === undefined ? "rejected-content-changed" : "applied",
    answer: {
      ...ctx.answer,
      ...(content === undefined
        ? {}
        : { content, citationBehaviour: "cites-after-repair" as const }),
      ...combinedGroundedSynthesisFields(ctx.answer, repaired),
    },
  };
}

export async function repairGroundedAnswer(
  ctx: GroundedRepairContext,
): Promise<GroundedRepairResult> {
  const disposition = repairDisposition(ctx);
  if (disposition !== undefined) return { answer: ctx.answer, disposition };
  const repair = repairInvoker(ctx);
  if (repair === undefined) return { answer: ctx.answer, disposition: "skipped-capability" };
  let repaired: GroundedAnswerResult | undefined;
  try {
    repaired = normalizeGroundedAnswerPayload(await repair(ctx.answer.content, repairOptions(ctx)));
    return combinedRepairAnswer(ctx, repaired);
  } catch (error_) {
    if (ctx.deps.signal?.aborted === true) throw error_;
    return {
      answer:
        repaired === undefined
          ? retainFailedGroundedSynthesis(ctx.answer, ctx.deps.answerer)
          : { ...ctx.answer, ...combinedGroundedSynthesisFields(ctx.answer, repaired) },
      disposition: "failed",
      failure: error_,
    };
  }
}

function repairInvoker(ctx: GroundedRepairContext): GroundedRepairContext["invokeRepair"] {
  if (ctx.invokeRepair !== undefined) return ctx.invokeRepair;
  const pack = ctx.answer.sentEvidencePacks?.[0] ?? ctx.pack;
  const repair = ctx.deps.answerer?.repair?.bind(ctx.deps.answerer);
  if (pack === undefined || repair === undefined) return undefined;
  return (original, options) => repair(ctx.question, pack, original, options);
}

function repairOptions(ctx: GroundedRepairContext): GroundedAnswerOptions {
  const budget = ctx.budget ?? ctx.pack?.budget;
  if (budget === undefined)
    throw new TypeError("Citation repair requires the original turn budget");
  return {
    modelInputTokensMax: budget.modelInputTokensMax - (ctx.pack?.usage.modelInputTokens ?? 0),
    modelOutputTokensMax: budget.modelOutputTokensMax - repairSpentOutputTokens(ctx),
    signal: ctx.deps.signal,
    deadlineAtMs: ctx.deadlineAtMs,
  };
}

export function observeGroundedCitationBehaviour(ctx: GroundedRepairContext): GroundedAnswerResult {
  if (!hasSubstantiveEvidenceAnswer(ctx)) return ctx.answer;
  const behaviour = ctx.answer.citationBehaviour ?? observedCitationBehaviour(ctx);
  ctx.deps.observeCitationBehaviour?.(behaviour);
  return { ...ctx.answer, citationBehaviour: behaviour };
}

function observedCitationBehaviour(ctx: GroundedRepairContext): "cites" | "never" {
  const reconciliation = reconcileInlineCitations(
    ctx.answer.content,
    buildPackCitationIndex(
      ctx.answer.sentEvidencePacks ?? (ctx.pack === undefined ? [] : [ctx.pack]),
    ),
  );
  const numeric =
    ctx.numericMarkers === undefined
      ? undefined
      : reconcileNumericCitations(ctx.answer.content, ctx.numericMarkers);
  return reconciliation.citedScopePaths.size > 0 || (numeric?.citedMarkers.size ?? 0) > 0
    ? "cites"
    : "never";
}
