// Server-side orchestration for model-assisted salience capture (Keiko "learns from experience").
//
// After a chat turn, this module asks the model to extract the durable facts the person stated
// about themselves in natural conversation — IN ADDITION to the regex intent path in
// chat-handlers.ts. The checks in keiko-memory-capture decide what is admitted; here the outcome
// reaches the vault: a new fact, a confirmation of a known one, or the replacement of an older one.
//
// This is the model/IO boundary: the WHOLE body runs inside one try/catch so a model error, a
// vault hiccup, or any other failure is reported as a learning outcome.

import { randomUUID } from "node:crypto";
import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";
import type {
  ConversationMemoryActionWire,
  ConversationMemoryCaptureSurfaceWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  isUnconfirmedMemoryUpdate,
  type MemoryId,
  type MemoryProposalId,
  type MemoryRecord,
  type MemoryScope,
  type MemoryStructuredPayload,
} from "@oscharko-dev/keiko-contracts/memory";
import { deriveContextProfileFromCapability } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { findConfiguredCapability, type ResponseFormat } from "@oscharko-dev/keiko-model-gateway";
import {
  callSalienceWindow,
  extractSalientMemories,
  isExplicitMemoryStatement,
  learnFromSalienceTurnAnswer,
  MAX_WINDOW_TEXT_CHARS,
  planSalienceWindow,
  windowTextChars,
  salienceTurnAnswer,
  splitSalienceWindowAnswer,
  memoryTextSecretEgressRejectionReason,
  DECISION_STATUSES,
  REASON_MOODS,
  REASON_POLARITIES,
  REASON_SPEAKERS,
  SALIENCE_FACT_TYPES,
  statesWords,
  type CaptureContext,
  type FactChangeBasis,
  type KnownFact,
  type LearnedFactRelation,
  type LearnedItem,
  type RejectionReason,
  type SalienceWindowAnswer,
  type SalienceWindowTurn,
  type SalienceDiagnostic,
  type SalienceDeps,
  type SalienceInput,
  type SalienceOutcome,
} from "@oscharko-dev/keiko-memory-capture";
import {
  MemoryStorageError,
  MemoryStoragePreconditionError,
  type MemoryVaultStore,
} from "@oscharko-dev/keiko-memory-vault";
import type { UiHandlerDeps } from "./deps.js";
import {
  memoryEffectivelyEnabled,
  memoryTurnEnabled,
  type MemoryCaptureDisabledReason,
} from "./memory-enablement.js";
import { currentGatewayConfig } from "./deps.js";
import { deploymentContentPolicy, strictRedactor } from "./content-redactor.js";
import {
  conversationMemoryScopes,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import { acceptedMemoryAction, buildMemoryRecordFromProposal } from "./memory-record-builders.js";
import type { MemoryLearningPosition } from "./store/chatMemoryLearning.js";
import {
  insertSalienceMemoryWithNoveltyGate,
  type NoveltyInsertOptions,
  type NoveltyInsertOutcome,
} from "./memory-embedding.js";
import {
  recordAutoAcceptedMemoryCaptureDecision,
  recordMemoryCaptureDecision,
  type MemoryCaptureDecisionInput,
} from "./memory-capture-audit.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSummary,
} from "./diagnostics-log.js";
import { LEARNED_REFUSAL_REASONS, type LearnedRefusalReason } from "./memory-capture-projection.js";
import {
  admitFreshMemoryCapture,
  FORGOTTEN_MEMORY_SUPPRESSION_REASON,
  isPersistableMemoryCandidate,
  memoryCapturePolicyForDeps,
  memoryOperatorRestrictsAcceptance,
  resolveMemoryCaptureAutonomyMode,
  SENSITIVE_MEMORY_REJECTION_REASON,
  type MemoryCaptureSuppressionReason,
} from "./memory-capture-policy.js";
import {
  applyLearnedSupersession,
  WeakRestatementError,
  isLivePredecessor,
  isReplaceable,
  type SeenFact,
} from "./memory-learned-facts.js";
import {
  logLearnedDrop,
  logLearnedExtraction,
  logLearnedSettlement,
  logLearnedRelation,
  type LearnedRelationDecision,
} from "./memory-learned-facts-log.js";
import { exactCaptureSuppressionReason } from "./memory-suppression.js";

// Bounds the comparison so it stays cheap even for a large vault.
const MAX_KNOWN_FACTS = 200;
const SALIENCE_MODEL_ENV = "KEIKO_MEMORY_SALIENCE_MODEL_ID";
const SALIENCE_DEFAULT_SEED = 204;

// Azure OpenAI structured outputs reject a request whose json_schema carries no `name` or whose
// schema root is an array (both 400) — with a bare root-array schema every salience call on a
// supportsResponseFormat model failed GATEWAY_PROVIDER_ERROR (F-11). The item array is therefore
// wrapped in a named root OBJECT under "items"; parseSalienceItems in keiko-memory-capture unwraps
// that shape and still accepts the bare array the prompt-only fallback path produces.
const SALIENCE_RESPONSE_FORMAT: ResponseFormat = {
  type: "json_schema",
  name: "salient_memories",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["items"],
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "turn",
            "body",
            "evidence",
            "about",
            "type",
            "relation",
            "related",
            "earlier",
            "state",
            "decision",
          ],
          properties: {
            // The turn of the learning window whose words state the fact (#4844).
            turn: { type: "integer", minimum: 1 },
            body: { type: "string", minLength: 1 },
            evidence: { type: "string", minLength: 1 },
            about: { type: "string", enum: ["self", "team", "other", "unclear"] },
            type: { type: "string", enum: SALIENCE_FACT_TYPES },
            relation: { type: "string", enum: ["new", "same", "update", "contradiction"] },
            related: { type: ["integer", "null"] },
            // The position of an earlier turn's item this fact relates to, within the answer.
            earlier: { type: ["integer", "null"] },
            // What is true now after something the person did or reached (#4792).
            state: { type: ["string", "null"] },
            // How the person stands to a choice; capture verifies it before a decision is learned.
            decision: {
              anyOf: [
                { type: "null" },
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["status", "option", "reason"],
                  properties: {
                    status: { type: "string", enum: DECISION_STATUSES },
                    option: { type: "string", minLength: 1 },
                    // Who gives the reason and how; capture keeps only the person's own stated one.
                    reason: {
                      anyOf: [
                        { type: "null" },
                        {
                          type: "object",
                          additionalProperties: false,
                          required: ["text", "by", "mood", "polarity"],
                          properties: {
                            text: { type: "string" },
                            by: { type: "string", enum: REASON_SPEAKERS },
                            mood: { type: "string", enum: REASON_MOODS },
                            polarity: { type: "string", enum: REASON_POLARITIES },
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        },
      },
    },
  },
};

// Only accepted, non-sensitive facts can be supplied to the model for comparison. Their
// snapshot revisions also guard replacements. Refusals stay with the capture suppression gate.
interface KnownFactSnapshot {
  readonly facts: readonly KnownFact[];
  readonly seen: ReadonlyMap<MemoryId, SeenFact>;
}

// A learned decision's stored reason, so a reason the person gives later is added only once.
function storedReason(record: MemoryRecord): { readonly reason?: string } {
  const payload = record.payload;
  if (payload?.kind !== "key-value") return {};
  const reason = storedReasonOf(payload);
  return reason === undefined ? {} : { reason };
}

function storedReasonOf(
  payload: Extract<MemoryStructuredPayload, { readonly kind: "key-value" }>,
): string | undefined {
  return payload.entries.find((entry) => entry.key === "reason")?.value;
}

// Whether Keiko learned a decision in the person's own scope from this conversation.
function isConversationDecision(record: MemoryRecord, conversationId: string): boolean {
  return (
    record.type === "decision" &&
    record.scope.kind === "user" &&
    record.provenance.evidenceSpan !== undefined &&
    record.provenance.sourceConversationId === conversationId
  );
}

// The one decision Keiko learned last from this conversation, so a short reason the person gives
// next can explain it without repeating its words (#4697). Decisions learned from one turn share
// their time; when the newest are tied, no decision is the latest.
function latestDecisionInConversation(
  records: readonly MemoryRecord[],
  conversationId: string,
): MemoryId | undefined {
  const learned = records.filter((record) => isConversationDecision(record, conversationId));
  const newest = learned.reduce((max, record) => Math.max(max, record.createdAt), -Infinity);
  const latest = learned.filter((record) => record.createdAt === newest);
  return latest.length === 1 ? latest[0]?.id : undefined;
}

function knownFactOf(
  record: MemoryRecord,
  latest: MemoryId | undefined,
  conversationId: string,
): KnownFact {
  return {
    id: record.id,
    body: record.body,
    ...(record.provenance.evidenceSpan === undefined
      ? {}
      : { evidence: record.provenance.evidenceSpan }),
    // Only what Keiko learned, in the person's own scope, gives way to what it learns next.
    fixed: record.provenance.evidenceSpan === undefined || record.scope.kind !== "user",
    scopeKind: record.scope.kind,
    type: record.type,
    ...storedReason(record),
    ...(isConversationDecision(record, conversationId) ? { inConversation: true } : {}),
    ...(record.id === latest ? { latestInConversation: true } : {}),
    ...(record.validity.validUntil === undefined ? {} : { validUntil: record.validity.validUntil }),
  };
}

function gatherKnownFacts(
  vault: MemoryVaultStore,
  context: ConversationMemoryRuntimeContext,
): KnownFactSnapshot {
  const records: MemoryRecord[] = [];
  for (const scope of conversationMemoryScopes(context)) {
    const listed = vault.listMemoriesByScope(scope, {
      status: ["accepted"],
      sensitivity: ["public"],
      limit: MAX_KNOWN_FACTS - records.length,
    });
    for (const record of listed) {
      if (record.provenance.sensitivity !== "public" || isUnconfirmedMemoryUpdate(record)) continue;
      records.push(record);
      if (records.length >= MAX_KNOWN_FACTS) break;
    }
    if (records.length >= MAX_KNOWN_FACTS) break;
  }
  const latest = latestDecisionInConversation(records, context.conversationId);
  const seen = new Map<MemoryId, SeenFact>(
    records.map((record) => [record.id, { status: record.status, updatedAt: record.updatedAt }]),
  );
  return {
    facts: records.map((record) => knownFactOf(record, latest, context.conversationId)),
    seen,
  };
}

function buildSalienceContext(
  context: ConversationMemoryRuntimeContext,
  sourceSurface: CaptureContext["sourceSurface"],
): CaptureContext {
  return {
    userId: context.userId,
    sourceSurface,
    nowMs: Date.now(),
    newMemoryId: () => randomUUID() as MemoryId,
    newProposalId: () => randomUUID() as MemoryProposalId,
    workspaceId: context.workspaceId,
    projectId: context.projectId,
    conversationId: context.conversationId,
  };
}

// The learning pass owns the signal: a new message aborts it, and the gateway carries the abort to
// the provider. The call is joined to the pass that made it (#4213).
interface SalienceCallScope {
  readonly correlationId: string;
  readonly parentCorrelationId?: string | undefined;
  readonly signal: AbortSignal;
}

// How the model was asked for its answer: with the gateway enforcing the response schema, or with
// the schema only in the prompt. Both answers pass the same strict check (#4697).
export type SalienceSchemaPath = "json-schema" | "prompt";

function schemaPathOf(responseFormat: ResponseFormat | undefined): SalienceSchemaPath {
  return responseFormat === undefined ? "prompt" : "json-schema";
}

// The request's response format is chosen once, by the caller, and reported with the turn, so the
// log names the path the answer actually took, not the configuration at the time it is read.
function buildCallModel(
  deps: UiHandlerDeps,
  modelId: string,
  responseFormat: ResponseFormat | undefined,
  scope: SalienceCallScope,
): NonNullable<SalienceDeps["callModelMessages"]> | null {
  const model = deps.modelPortFactory(modelId);
  if (model === undefined) {
    return null;
  }
  const seed = salienceSeedFor(deps, modelId);
  const reasoningEffort = salienceReasoningEffortFor(deps, modelId);
  return async (messages): Promise<string> => {
    const response = await model.call(
      {
        modelId,
        messages,
        stream: false,
        ...(responseFormat !== undefined ? { responseFormat } : {}),
        // A model that samples deterministically classifies the same words the same way (#4697).
        ...(seed !== undefined ? { seed, temperature: 0 } : {}),
        ...(reasoningEffort === undefined
          ? { reasoningPreference: SALIENCE_REASONING_EFFORT }
          : { reasoningEffort }),
        // A slow or briefly unavailable gateway is waited for, never given up on: the call keeps
        // the coding route's timeout floors and its outage window, and only a newer turn's abort
        // ends it (owner decision: keep waiting, never abort on its own).
        latencyProfile: "coding-workbench",
        outagePolicy: "outage-window",
        logContext: {
          correlationId: scope.correlationId,
          ...(scope.parentCorrelationId === undefined
            ? {}
            : { parentCorrelationId: scope.parentCorrelationId }),
        },
      },
      scope.signal,
    );
    return response.content;
  };
}

function configuredSalienceModelId(deps: UiHandlerDeps, chatModelId: string): string {
  const configured = deps.env[SALIENCE_MODEL_ENV]?.trim();
  return configured === undefined || configured.length === 0 ? chatModelId : configured;
}

function salienceResponseFormatFor(
  deps: UiHandlerDeps,
  modelId: string,
): ResponseFormat | undefined {
  const config = currentGatewayConfig(deps);
  if (config === undefined) return undefined;
  const capability = findConfiguredCapability(config, modelId);
  return capability?.supportsResponseFormat === true ? SALIENCE_RESPONSE_FORMAT : undefined;
}

// Learning reads one turn at a time in the background, so its cost per turn decides whether it keeps
// up with a conversation (#4844: 90 % of a reasoning model's learner tokens were reasoning). The call
// asks for low effort as an explicit effort where the model's capability lists it, and otherwise as
// the gateway's reasoning preference: few gateways declare their efforts, so the preference is what
// reaches most installations. The gateway sends that only to a deployment it saw reasoning by
// default, so it never switches reasoning on, and stops asking a deployment that rejected it for as
// long as that gateway configuration lives.
const SALIENCE_REASONING_EFFORT = "low";

function salienceReasoningEffortFor(
  deps: UiHandlerDeps,
  modelId: string,
): typeof SALIENCE_REASONING_EFFORT | undefined {
  const config = currentGatewayConfig(deps);
  if (config === undefined) return undefined;
  const efforts = findConfiguredCapability(config, modelId)?.reasoningEfforts;
  return efforts?.includes(SALIENCE_REASONING_EFFORT) === true
    ? SALIENCE_REASONING_EFFORT
    : undefined;
}

function salienceSeedFor(deps: UiHandlerDeps, modelId: string): number | undefined {
  const config = currentGatewayConfig(deps);
  if (config === undefined) return undefined;
  const capability = findConfiguredCapability(config, modelId);
  return capability?.supportsSeeding === true ? SALIENCE_DEFAULT_SEED : undefined;
}

// Content-free operator diagnostic for the salience pipeline: routes through the single
// redaction-safe server diagnostic sink (diagnostics-log.ts) instead of console.* directly. errorClass doubles as a
// machine-readable event-kind tag; expected records explicitly select the routine observation channel.
// Every diagnostic carries the stored turn's correlation id.
// Issue #3245: `message` is now the fixed closed-vocabulary condition label. Every call site
// below used to compose a per-invocation detail string (model id, mode, surface, bounded counts —
// never user/model text, per each site's own "safe diagnostic" comment) directly into `message`;
// that detail moves to the optional `code` param as a compact machine-readable string instead, so
// none of it is lost — only relocated to the field this record already has for exactly this shape.
function emitSalienceDiagnostic(
  deps: UiHandlerDeps,
  correlationId: string,
  source: string,
  errorClass: string,
  message: ServerDiagnosticSummary,
  code?: string,
): void {
  emitServerDiagnostic(deps.diagnostics, {
    correlationId,
    timestamp: new Date().toISOString(),
    operation: "memory.salience",
    source,
    errorClass,
    diagnosticOutcome: errorClass === "SalienceCaptureDropped" ? "source-skipped" : "routine",
    message,
    ...(code === undefined ? {} : { code }),
  });
}

interface SalienceLogTurn {
  readonly correlationId: string;
  readonly sourceMessageCount: number;
  readonly schemaPath: SalienceSchemaPath;
}

function logExtractionSummary(
  diagnostic: Extract<SalienceDiagnostic, { readonly kind: "extraction-summary" }>,
  turn: SalienceLogTurn,
): void {
  logLearnedExtraction(
    {
      rawItemCount: diagnostic.rawItemCount,
      admittedCount: diagnostic.acceptedCount,
      knownFactCount: diagnostic.knownFactCount,
      sourceMessageCount: turn.sourceMessageCount,
      schemaPath: turn.schemaPath,
      decisionCandidateCount: diagnostic.decisionCount ?? 0,
      reasonCandidateCount: diagnostic.reasonAddedCount ?? 0,
      subjectSelfCount: diagnostic.subjectLabels.self,
      subjectTeamCount: diagnostic.subjectLabels.team,
      subjectOtherCount: diagnostic.subjectLabels.other,
      subjectUnclearCount: diagnostic.subjectLabels.unclear,
    },
    turn.correlationId,
  );
}

function logSalienceDiagnostic(
  diagnostic: SalienceDiagnostic,
  deps: UiHandlerDeps,
  turn: SalienceLogTurn,
): void {
  const { correlationId, sourceMessageCount } = turn;
  if (diagnostic.kind === "extraction-summary") {
    logExtractionSummary(diagnostic, turn);
    return;
  }
  if (diagnostic.kind === "dropped-model-items") {
    logLearnedDrop(diagnostic.reason, diagnostic.count, sourceMessageCount, correlationId);
  }
  const responseFormatEnabled = turn.schemaPath === "json-schema";
  const detail =
    diagnostic.kind === "dropped-model-items"
      ? `reason=${diagnostic.reason}:count=${String(diagnostic.count)}`
      : `rawItemCount=${String(diagnostic.rawItemCount)}`;
  // `code` is a colon-joined machine token (no spaces), bounded again by the writer
  // (`diagnostics-log.ts` drops a `code` outside DIAGNOSTIC_CODE_SHAPE). It carries the
  // response-format bit, the diagnostic kind and counts only — never the model id (this file's
  // convention: a model id is recorded once by `gateway.config.resolved`, and the correlation id
  // joins this record to it), never user text, never model text.
  emitSalienceDiagnostic(
    deps,
    correlationId,
    "memory-salience.logSalienceDiagnostic",
    "SalienceExtractionDiagnostic",
    "salience-extraction-diagnostic",
    `responseFormat=${String(responseFormatEnabled)}:kind=${diagnostic.kind}:${detail}`,
  );
}

function emitSalienceFailureDiagnostic(
  deps: UiHandlerDeps,
  correlationId: string,
  operation: string,
  source: string,
  error: unknown,
): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation,
      source,
      error,
      redact: (summary): string => String(deps.redactor(summary)),
    }),
  );
}

// How a candidate settled, for the content-free capture summary. "none" outcomes (non-candidate or
// unbuildable records) are not tallied.
type CaptureDisposition = "accepted" | "rejected" | "merged" | "none";

type LearnedCandidate = Extract<SalienceOutcome, { readonly kind: "candidate" }>;

interface PersistedCandidate {
  readonly action: ConversationMemoryActionWire | null;
  readonly disposition: CaptureDisposition;
  // A reason was written to a learned decision.
  readonly reasonAdded?: true;
  readonly storedId?: MemoryId;
  readonly replacedId?: MemoryId | undefined;
}

// Who decided, in which mode, under which correlation: what every capture decision of one turn shares.
type DecisionTrace = Pick<LearningTrace, "mode" | "surface" | "correlationId">;

type CaptureDecisionEvidence = Omit<MemoryCaptureDecisionInput, "mode" | "surface">;

function recordCaptureDecision(
  deps: UiHandlerDeps,
  trace: DecisionTrace,
  decision: CaptureDecisionEvidence,
): void {
  recordMemoryCaptureDecision(
    deps,
    { mode: trace.mode, surface: trace.surface, ...decision },
    trace.correlationId,
  );
}

function recordRejectedCandidateDecision(
  deps: UiHandlerDeps,
  trace: DecisionTrace,
  outcome: LearnedCandidate,
  reason: RejectionReason,
): void {
  recordCaptureDecision(deps, trace, {
    outcome: "rejected",
    scope: outcome.proposal.scope,
    sourceKind: outcome.proposal.provenance.sourceKind,
    reason,
    occurredAt: outcome.proposal.provenance.capturedAt,
  });
}

// Records a candidate rejection and returns the standard rejected PersistedCandidate shape shared
// by both rejection branches of persistCandidate.
function rejectedCandidate(
  deps: UiHandlerDeps,
  trace: DecisionTrace,
  outcome: LearnedCandidate,
  reason: RejectionReason,
): PersistedCandidate {
  recordRejectedCandidateDecision(deps, trace, outcome, reason);
  return { action: { kind: "rejected", reason }, disposition: "rejected" };
}

// The person forgot or rejected the fact, the message it rests on, or the reason it carries, or a
// Forget they wrote later in the same Chat, still waiting, names it. One gate for a new decision and
// for a reason added to a learned one (#4697, #4698).
function personRefused(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  trace: Pick<LearningTrace, "statement" | "erasedLater">,
): MemoryCaptureSuppressionReason | null {
  const { statement } = trace;
  if (trace.erasedLater?.(record) === true) return FORGOTTEN_MEMORY_SUPPRESSION_REASON;
  const reason = reasonOfRecord(record);
  return (
    exactCaptureSuppressionReason(vault, record) ??
    exactCaptureSuppressionReason(vault, { ...record, body: statement }) ??
    (reason === undefined
      ? null
      : exactCaptureSuppressionReason(vault, { ...record, body: reason }))
  );
}

function noveltyOptions(
  vault: MemoryVaultStore,
  relation: LearnedFactRelation,
  trace: LearningTrace,
  // The record a replacement superseded comes with "superseded".
  onDecision: (decision: LearnedRelationDecision, superseded?: MemoryRecord) => void,
): NoveltyInsertOptions {
  const { seen } = trace;
  // The person may forget the turn while its embedding is computed.
  const refusedSinceStart = (record: MemoryRecord): MemoryCaptureSuppressionReason | null =>
    personRefused(vault, record, trace);
  const confirmDuplicate = (id: MemoryId): void => {
    const counted =
      !restsOn(vault.getMemory(id), trace.sourceMessageId) &&
      recordLearningConfirmation(vault, id, trace);
    onDecision(counted ? "confirmed" : "merged");
  };
  const common = { signal: trace.signal, refusedSinceStart, confirmDuplicate };
  // A paraphrased repeat with another end date replaces the fact it repeats, if the learner may.
  const replaceDuplicate = (
    record: MemoryRecord,
    duplicateOf: MemoryId,
  ): MemoryRecord | undefined => {
    const seenFact = seen.get(duplicateOf);
    if (seenFact === undefined || !isReplaceable(vault.getMemory(duplicateOf))) return undefined;
    const applied = applyLearnedSupersession(vault, record, duplicateOf, seenFact, {
      restates: true,
    });
    if (applied.superseded !== undefined) onDecision("superseded", applied.superseded);
    return applied.record;
  };
  if (relation.kind === "new") return { ...common, replaceDuplicate };
  return {
    ...common,
    replaces: relation.memoryId,
    insert: (record): MemoryRecord => {
      const applied = applyLearnedSupersession(
        vault,
        record,
        relation.memoryId,
        seen.get(relation.memoryId),
      );
      if (applied.superseded !== undefined) onDecision("superseded", applied.superseded);
      return applied.record;
    },
  };
}

interface LearningTrace {
  readonly surface: SalienceCaptureSurface;
  readonly mode: CodingWorkbenchMode;
  readonly correlationId: string;
  readonly sourceMessageCount: number;
  // The person's message the turn rests on. A pass that learns it again, after a stop between the
  // vault write and the Chat's learned position, adds nothing it already learned from it (#4213).
  readonly sourceMessageId?: string | undefined;
  readonly sourcePosition?: MemoryLearningPosition | undefined;
  readonly conversationId: string;
  readonly scopes: readonly MemoryScope[];
  readonly signal: AbortSignal;
  // What the person said in the turn, which they may have forgotten while this capture was running.
  readonly statement: string;
  // How the facts the learner compared with stood before the model call.
  readonly seen: ReadonlyMap<MemoryId, SeenFact>;
  // A pending turn only: whether a Forget written after it in the same Chat names the fact.
  readonly erasedLater?: ((record: MemoryRecord) => boolean) | undefined;
  readonly sourceAvailable?: (() => boolean) | undefined;
}

function recordLearningConfirmation(
  vault: MemoryVaultStore,
  id: MemoryId,
  trace: LearningTrace,
): boolean {
  const nowMs = Date.now();
  if (trace.sourcePosition !== undefined) {
    return vault.recordLearnedConfirmation(id, trace.conversationId, trace.sourcePosition, nowMs);
  }
  vault.recordAccess([id], nowMs, trace.conversationId);
  return true;
}

function relationBasis(outcome: SalienceOutcome): FactChangeBasis | undefined {
  if (outcome.kind === "details-added") return "details-added";
  if (outcome.kind === "candidate" && outcome.relation.kind === "supersede") {
    return outcome.relation.basis;
  }
  return undefined;
}

function recordRelation(
  outcome: SalienceOutcome,
  decision: LearnedRelationDecision,
  trace: LearningTrace,
): void {
  const basis = relationBasis(outcome);
  logLearnedRelation(
    {
      label: outcome.relationLabel,
      decision,
      ...(basis === undefined ? {} : { basis }),
      sourceMessageCount: trace.sourceMessageCount,
    },
    trace.correlationId,
  );
}

// The person said it again: the existing memory records the confirmation, and nothing else changes.
// Only a memory that still stands as the learner saw it is confirmed: one the person forgot, edited
// or replaced while the model call was running is left alone and the relation is recorded as
// refused. The check and the write run without yielding, and the vault's own write touches only a
// memory that still exists.
function confirmKnownFact(
  vault: MemoryVaultStore,
  outcome: Extract<SalienceOutcome, { readonly kind: "confirmation" }>,
  trace: LearningTrace,
): PersistedCandidate {
  // Learned from this very message before: saying it once is no confirmation.
  if (restsOn(vault.getMemory(outcome.memoryId), trace.sourceMessageId)) {
    recordRelation(outcome, "merged", trace);
    return { action: null, disposition: "merged" };
  }
  if (!standsAsSeen(vault, outcome.memoryId, trace.seen.get(outcome.memoryId))) {
    recordRelation(outcome, "refused", trace);
    return { action: null, disposition: "none" };
  }
  const counted = recordLearningConfirmation(vault, outcome.memoryId, trace);
  recordRelation(outcome, counted ? "confirmed" : "merged", trace);
  return { action: null, disposition: "merged" };
}

// The person gave the reason for a decision Keiko learned (#4697). Only the decision's payload and
// sources change, in place: its record, words, pin, validity, embedding and the message it was
// decided in stay. The update is checked against the revision the learner saw, under the vault's
// write lock, so a decision another turn replaced, forgot or edited in the meantime is left alone.
function addReasonToKnownDecision(
  deps: UiHandlerDeps,
  outcome: Extract<SalienceOutcome, { readonly kind: "details-added" }>,
  vault: MemoryVaultStore,
  trace: LearningTrace,
): PersistedCandidate {
  const current = vault.getMemory(outcome.memoryId);
  if (restsOn(current, trace.sourceMessageId)) {
    recordRelation(outcome, "merged", trace);
    return { action: null, disposition: "merged" };
  }
  const seen = trace.seen.get(outcome.memoryId);
  const nowMs = Date.now();
  const refused =
    seen === undefined ||
    !isOpenForReason(current, nowMs, trace.conversationId) ||
    !standsAsSeen(vault, outcome.memoryId, seen) ||
    memoryOperatorRestrictsAcceptance(deps) ||
    personRefused(vault, { ...current, payload: outcome.payload }, trace) !== null;
  if (refused) {
    recordRelation(outcome, "refused", trace);
    return { action: null, disposition: "none" };
  }
  const sources = [
    ...(current.provenance.sourceMessageIds ?? []),
    ...(outcome.sourceMessageIds ?? []).filter(
      (id) => !(current.provenance.sourceMessageIds ?? []).includes(id),
    ),
  ];
  vault.updateMemories([
    {
      id: current.id,
      patch: {
        payload: outcome.payload,
        provenance: {
          ...current.provenance,
          ...(sources.length === 0 ? {} : { sourceMessageIds: sources }),
        },
      },
      nowMs,
      expectedStatus: seen.status,
      expectedUpdatedAt: seen.updatedAt,
    },
  ]);
  recordRelation(outcome, "reason-added", trace);
  return { action: null, disposition: "merged", reasonAdded: true };
}

// A replaceable decision of this conversation whose validity has not ended, checked against the
// clock of the write rather than the snapshot the model saw: a decision that expired while its
// reason was classified gains none, and one from another conversation keeps its sources there.
function isOpenForReason(
  record: MemoryRecord | undefined,
  nowMs: number,
  conversationId: string,
): record is MemoryRecord {
  return (
    isLivePredecessor(record, nowMs) && record.provenance.sourceConversationId === conversationId
  );
}

function restsOn(record: MemoryRecord | undefined, sourceMessageId: string | undefined): boolean {
  if (record === undefined || sourceMessageId === undefined) return false;
  return (record.provenance.sourceMessageIds ?? []).includes(sourceMessageId);
}

// Durable source identity is independent of the model's comparison window and of a fact's later
// expiry or supersession. The source filter selects metadata before decrypting matching bodies.
function learnedFromThisMessage(
  vault: MemoryVaultStore,
  body: string,
  trace: LearningTrace,
): MemoryId | undefined {
  if (trace.sourceMessageId === undefined) return undefined;
  return vault
    .listMemoriesAcrossScopes(trace.scopes, {
      sourceMessageId: trace.sourceMessageId,
      sensitivity: ["public"],
      includeExpired: true,
    })
    .find((record) => record.body === body && restsOn(record, trace.sourceMessageId))?.id;
}

function standsAsSeen(vault: MemoryVaultStore, id: MemoryId, seen: SeenFact | undefined): boolean {
  if (seen === undefined) return false;
  const current = vault.getMemory(id);
  return current?.status === seen.status && current.updatedAt === seen.updatedAt;
}

// What settles a candidate before it is stored: it was learned from this very message already, or the
// person forgot or rejected its words.
function settleBeforeInsert(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  outcome: SalienceOutcome,
  trace: LearningTrace,
  refuse: (reason: RejectionReason) => PersistedCandidate,
): PersistedCandidate | null {
  const exactSuppression = personRefused(vault, record, trace);
  if (exactSuppression !== null) return refuse(exactSuppression);
  const storedId = learnedFromThisMessage(vault, record.body, trace);
  if (storedId !== undefined) {
    recordRelation(outcome, "merged", trace);
    return { action: null, disposition: "merged", storedId };
  }
  return null;
}

// Persists one learned candidate and returns its wire action plus how it settled. Returns a null
// action when it merely confirmed a known fact. Embed-on-capture happens INSIDE the novelty gate: the
// body is embedded once, used to detect a near-duplicate, and stored only when the record is actually
// inserted. Without an embedding model, the stored fact still goes through exact-match checks.
// Only a fresh candidate admitted by capture policy reaches the insert.
async function persistCandidate(
  deps: UiHandlerDeps,
  outcome: SalienceOutcome,
  vault: MemoryVaultStore,
  trace: LearningTrace,
): Promise<PersistedCandidate> {
  trace.signal.throwIfAborted();
  if (outcome.kind === "confirmation") return confirmKnownFact(vault, outcome, trace);
  if (outcome.kind === "details-added") {
    return addReasonToKnownDecision(deps, outcome, vault, trace);
  }
  const { mode } = trace;
  const refuse = (reason: RejectionReason | MemoryCaptureDisabledReason): PersistedCandidate => {
    recordRelation(outcome, "refused", trace);
    if (reason === "memory-off-person" || reason === "memory-off-operator") {
      return { action: { kind: "rejected", reason }, disposition: "rejected" };
    }
    return rejectedCandidate(deps, trace, outcome, reason);
  };
  if (!isPersistableMemoryCandidate(outcome)) return refuse(SENSITIVE_MEMORY_REJECTION_REASON);
  const proposalId = outcome.proposal.proposalId as unknown as MemoryId;
  const record = buildMemoryRecordFromProposal(proposalId, outcome);
  const settledBeforeInsert = settleBeforeInsert(vault, record, outcome, trace, refuse);
  if (settledBeforeInsert !== null) return settledBeforeInsert;
  const admission = admitFreshMemoryCapture(deps, mode, outcome, record);
  if (admission.kind === "rejected") return refuse(admission.reason);
  let decision: LearnedRelationDecision = "new";
  let replaced: MemoryRecord | undefined;
  const outcomeOfInsert = await insertSalienceMemoryWithNoveltyGate(
    deps,
    vault,
    admission.record,
    noveltyOptions(vault, outcome.relation, trace, (settled, superseded) => {
      decision = settled;
      replaced = superseded;
    }),
  );
  if (outcomeOfInsert.kind !== "inserted") {
    return notInserted(outcomeOfInsert, { outcome, trace, decision, refuse });
  }
  recordRelation(outcome, decision, trace);
  return acceptedCandidate(deps, outcomeOfInsert.record, replaced, trace);
}

// How a candidate the gate stored nothing for settles: refused by the person or by Memory being off,
// merged into a duplicate, unconfirmed, or a restatement of a fact gone meanwhile, which the person's
// change refuses as it refuses an in-place reason.
function notInserted(
  stored: Exclude<NoveltyInsertOutcome, { readonly kind: "inserted" }>,
  settle: {
    readonly outcome: SalienceOutcome;
    readonly trace: LearningTrace;
    readonly decision: LearnedRelationDecision;
    readonly refuse: (reason: RejectionReason | MemoryCaptureDisabledReason) => PersistedCandidate;
  },
): PersistedCandidate {
  const { outcome, trace } = settle;
  switch (stored.kind) {
    case "suppressed":
    case "disabled":
      return settle.refuse(stored.reason);
    case "merged":
      recordRelation(outcome, settle.decision, trace);
      return { action: null, disposition: "merged", storedId: stored.mergedInto };
  }
}

function acceptedCandidate(
  deps: UiHandlerDeps,
  inserted: MemoryRecord,
  replaced: MemoryRecord | undefined,
  trace: LearningTrace,
): PersistedCandidate {
  const { mode, surface, correlationId } = trace;
  recordAutoAcceptedMemoryCaptureDecision(deps, mode, surface, inserted, correlationId);
  const stored = {
    action: acceptedMemoryAction(inserted),
    disposition: "accepted",
    storedId: inserted.id,
    replacedId: replaced?.id,
  } as const;
  return addsReason(replaced, inserted) ? { ...stored, reasonAdded: true } : stored;
}

// A replacement that actually superseded a decision without a reason and gives it one, such as a
// reason stated together with a new end date, adds a reason as much as an in-place update does;
// restating one it had, or storing a record beside it, adds none.
function addsReason(replaced: MemoryRecord | undefined, stored: MemoryRecord): boolean {
  if (replaced === undefined) return false;
  return reasonOfRecord(stored) !== undefined && reasonOfRecord(replaced) === undefined;
}

function reasonOfRecord(record: MemoryRecord | undefined): string | undefined {
  return record?.payload?.kind === "key-value" ? storedReasonOf(record.payload) : undefined;
}

// A write whose record the learner saw is gone or changed settles alone: the turn's other facts are
// still learned. The vault can report disappearance during the write as not-found (#4205 L3).
function settlesAlone(error: unknown): boolean {
  return (
    error instanceof MemoryStoragePreconditionError ||
    (error instanceof MemoryStorageError && error.code === "not-found")
  );
}

// Another turn changed the memory this outcome would replace, so the vault refused the whole
// replacement. That outcome is reported, refused and audited; the turn's other outcomes still settle.
async function settleCandidate(
  deps: UiHandlerDeps,
  outcome: SalienceOutcome,
  vault: MemoryVaultStore,
  trace: LearningTrace,
): Promise<PersistedCandidate> {
  try {
    return await persistCandidate(deps, outcome, vault, trace);
  } catch (error: unknown) {
    if (error instanceof WeakRestatementError) {
      // A restatement too weak to replace its fact wrote nothing; only this candidate settles.
      recordRelation(outcome, "unconfirmed-dropped", trace);
      return { action: null, disposition: "none" };
    }
    if (!settlesAlone(error)) throw error;
    emitSalienceFailureDiagnostic(
      deps,
      trace.correlationId,
      "memory.salience.capture",
      "memory-salience.settleCandidate",
      error,
    );
    recordRelation(outcome, "refused", trace);
    if (outcome.kind !== "candidate") return { action: null, disposition: "none" };
    return rejectedCandidate(deps, trace, outcome, "ambiguous-update");
  }
}

export interface SalienceTurnRequest {
  readonly content: string;
  // The person's message the turn came from, when the caller has one.
  readonly sourceMessageId?: string;
  readonly memory:
    { readonly enabled: boolean; readonly mode?: CodingWorkbenchMode | undefined } | undefined;
}

// The capture surface vocabulary is the wire contract's, not a server-local twin (ADR-0019): the UI
// declares the originating surface on the memory request and the shared capture-decision writer
// maps it to the audit envelope.
type SalienceCaptureSurface = ConversationMemoryCaptureSurfaceWire;

// #4098: the Chat content opt-out preserves an answer for the person reading it, not for memory.
// Memory proposals keep the default projection, so a preserved answer is projected again here.
function memoryAssistantText(deps: UiHandlerDeps, assistantText: string): string {
  return deploymentContentPolicy(deps) === "preserve"
    ? String(strictRedactor(deps)(assistantText))
    : assistantText;
}

type TurnSalienceExtraction =
  | { readonly kind: "unavailable" }
  | { readonly kind: "refused"; readonly reason: RejectionReason }
  | {
      readonly kind: "outcomes";
      readonly outcomes: readonly SalienceOutcome[];
      readonly seen: ReadonlyMap<MemoryId, SeenFact>;
      // Each content reason the learner refused an item for, once per turn (#4206).
      readonly refusals: ReadonlySet<LearnedRefusalReason>;
    };

// The per-turn scalars `extractTurnSalienceOutcomes` and `runSalienceCapture` both thread through
// unchanged, bundled into one parameter so neither function's positional-argument count crosses
// the repository's 7-argument ceiling (Sonar S107) now that g9's correlationId threading added an
// 8th to each. `SalienceCaptureInputs` extends this with the one field `runSalienceCapture` alone
// needs (`surface`), rather than widening this shape for a field `extractTurnSalienceOutcomes`
// never reads.
interface TurnSalienceInputs {
  readonly sourcePosition?: MemoryLearningPosition | undefined;
  readonly modelId: string;
  readonly assistantText: string;
  readonly correlationId: string;
  readonly parentCorrelationId?: string | undefined;
  readonly signal: AbortSignal;
  // The window this turn was read in, whose answer it learns from without a call of its own.
  readonly window?: StoredWindowTurn | undefined;
}

/**
 * A turn read in a learning window (#4844): the window's answer, the turn's place in it, and what
 * the window's earlier turns learned, which this turn adds to once it is learned.
 */
export interface StoredWindowTurn {
  readonly answer: SalienceWindowAnswer & {
    readonly seen: Map<MemoryId, SeenFact>;
    readonly successors: Map<string, MemoryId>;
  };
  readonly index: number;
  readonly learned: Map<number, LearnedItem>;
}

// The fact an earlier turn's item became, as the store now holds it: the record it confirmed or
// added to or the record the novelty gate actually stored or merged into.
function earlierFact(
  item: LearnedItem | undefined,
  facts: readonly KnownFact[],
): KnownFact | undefined {
  return item === undefined ? undefined : facts.find((fact) => fact.id === item.memoryId);
}

function learnFromWindowTurn(
  input: Parameters<typeof learnFromSalienceTurnAnswer>[0],
  window: StoredWindowTurn,
  deps: Parameters<typeof learnFromSalienceTurnAnswer>[2],
): readonly SalienceOutcome[] {
  const known = window.answer.known.map((fact) => {
    const next = window.answer.successors.get(fact.id);
    // Keep the original numbered slot. A fact outside the current authorized
    // snapshot must never be supplied to the per-turn learner as a successor.
    return input.knownFacts.find((current) => current.id === next) ?? fact;
  });
  const answer = salienceTurnAnswer({ ...window.answer, known }, window.index, (position) =>
    earlierFact(window.learned.get(position), input.knownFacts),
  );
  const learning = learnFromSalienceTurnAnswer(input, answer, deps);
  for (const [position, item] of learning.learned) window.learned.set(position, item);
  return learning.outcomes;
}

// The person's immediate preceding message, when they wrote it with Memory on, is context for the
// learner (what a pronoun stands for); it is never a source of facts. The same content policy
// applies to both messages.
function previousUserText(
  deps: UiHandlerDeps,
  request: SalienceTurnRequest,
  context: ConversationMemoryRuntimeContext,
  policy: ReturnType<typeof memoryCapturePolicyForDeps>,
): string | undefined {
  if (request.sourceMessageId === undefined) return undefined;
  const previous = deps.store.memoryLearning?.readPreviousUserText(
    context.conversationId,
    request.sourceMessageId,
  );
  return previous !== undefined && memoryTextSecretEgressRejectionReason(previous, policy) === null
    ? previous
    : undefined;
}

function salienceLearnDeps(
  captureContext: CaptureContext,
): Pick<SalienceDeps, "now" | "newMemoryId" | "newProposalId"> {
  return {
    now: () => captureContext.nowMs,
    newMemoryId: captureContext.newMemoryId,
    newProposalId: captureContext.newProposalId,
  };
}

function salienceModelDeps(
  callModelMessages: NonNullable<SalienceDeps["callModelMessages"]>,
  captureContext: CaptureContext,
): Omit<SalienceDeps, "onDiagnostic"> {
  return {
    callModel: (system, user) =>
      callModelMessages([
        { role: "system", content: system },
        { role: "user", content: user },
      ]),
    callModelMessages,
    ...salienceLearnDeps(captureContext),
  };
}

// Where a turn's answer comes from: the window it was read in, or a call of its own.
type TurnAnswerSource =
  | { readonly kind: "window"; readonly window: StoredWindowTurn }
  | { readonly kind: "model"; readonly call: NonNullable<SalienceDeps["callModelMessages"]> };

function turnAnswerSource(
  deps: UiHandlerDeps,
  salienceModelId: string,
  responseFormat: ResponseFormat | undefined,
  inputs: TurnSalienceInputs,
): TurnAnswerSource | null {
  if (inputs.window !== undefined) return { kind: "window", window: inputs.window };
  const call = buildCallModel(deps, salienceModelId, responseFormat, inputs);
  return call === null ? null : { kind: "model", call };
}

function sourceMessageIdsOf(request: SalienceTurnRequest): {
  readonly sourceMessageIds?: readonly string[];
} {
  return request.sourceMessageId === undefined
    ? {}
    : { sourceMessageIds: [request.sourceMessageId] };
}

// What the learner reads of one turn: its words, its day, the message before it as context, the
// answer as context and the facts already known.
function turnSalienceInput(
  deps: UiHandlerDeps,
  request: SalienceTurnRequest,
  context: ConversationMemoryRuntimeContext,
  captureContext: CaptureContext,
  inputs: TurnSalienceInputs,
  facts: readonly KnownFact[],
): SalienceInput {
  const policy = memoryCapturePolicyForDeps(deps);
  const previous = previousUserText(deps, request, context, policy);
  return {
    userText: request.content,
    sourceTimestampMs: inputs.sourcePosition?.timestamp ?? captureContext.nowMs,
    ...(previous === undefined ? {} : { previousUserText: previous }),
    assistantText: inputs.assistantText,
    knownFacts: facts,
    ...sourceMessageIdsOf(request),
    context: captureContext,
    policy,
  };
}

async function extractTurnSalienceOutcomes(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  request: SalienceTurnRequest,
  context: ConversationMemoryRuntimeContext,
  captureContext: CaptureContext,
  inputs: TurnSalienceInputs,
): Promise<TurnSalienceExtraction> {
  const { modelId, correlationId } = inputs;
  const salienceModelId = configuredSalienceModelId(deps, modelId);
  const responseFormat = salienceResponseFormatFor(deps, salienceModelId);
  // A turn read in a window learns from the window's answer and needs no model of its own.
  const source = turnAnswerSource(deps, salienceModelId, responseFormat, inputs);
  if (source === null) return { kind: "unavailable" };
  const refusalReason = memoryTextSecretEgressRejectionReason(
    request.content,
    memoryCapturePolicyForDeps(deps),
  );
  if (refusalReason !== null) return { kind: "refused", reason: refusalReason };
  const logTurn: SalienceLogTurn = {
    correlationId,
    sourceMessageCount: request.sourceMessageId === undefined ? 0 : 1,
    schemaPath: schemaPathOf(responseFormat),
  };
  const known = gatherKnownFacts(vault, context);
  const refusals = new Set<LearnedRefusalReason>();
  const onDiagnostic = (diagnostic: SalienceDiagnostic): void => {
    logSalienceDiagnostic(diagnostic, deps, logTurn);
    noteLearnedRefusal(diagnostic, refusals);
  };
  const input = turnSalienceInput(deps, request, context, captureContext, inputs, known.facts);
  const learnDeps = { ...salienceLearnDeps(captureContext), onDiagnostic };
  const outcomes =
    source.kind === "window"
      ? learnFromWindowTurn(input, source.window, learnDeps)
      : await extractSalientMemories(input, {
          ...salienceModelDeps(source.call, captureContext),
          onDiagnostic,
        });
  // Numbered references must still stand as shown. Facts learned inside the
  // window use the revision from the turn that first made them available.
  const seen = new Map(known.seen);
  if (source.kind === "window") {
    for (const [id, revision] of source.window.answer.seen) seen.set(id, revision);
  }
  return { kind: "outcomes", outcomes, seen, refusals };
}

interface SalienceCaptureSummary {
  accepted: number;
  rejected: number;
  merged: number;
  // What was stored: new decisions and reasons added to learned ones (#4697).
  decisions: number;
  reasons: number;
}

function emptySalienceCaptureSummary(): SalienceCaptureSummary {
  return { accepted: 0, rejected: 0, merged: 0, decisions: 0, reasons: 0 };
}

function tallyStored(
  summary: SalienceCaptureSummary,
  outcome: SalienceOutcome,
  persisted: PersistedCandidate,
): void {
  if (persisted.reasonAdded === true) summary.reasons += 1;
  const decision = outcome.kind === "candidate" && outcome.proposal.type === "decision";
  if (decision && persisted.disposition === "accepted") summary.decisions += 1;
}

function tallyDisposition(summary: SalienceCaptureSummary, disposition: CaptureDisposition): void {
  switch (disposition) {
    case "accepted":
      summary.accepted += 1;
      return;
    case "rejected":
      summary.rejected += 1;
      return;
    case "merged":
      summary.merged += 1;
      return;
    case "none":
      return;
  }
}

// Content-free capture summary: the effective mode and per-disposition counts only, never bodies or
// user text. Mirrors the logSalienceDiagnostic diagnostic-sink convention.
function logSalienceCaptureSummary(
  mode: CodingWorkbenchMode,
  summary: SalienceCaptureSummary,
  deps: UiHandlerDeps,
  correlationId: string,
): void {
  emitSalienceDiagnostic(
    deps,
    correlationId,
    "memory-salience.learnStoredTurn",
    "SalienceCaptureSummary",
    "salience-capture-summary",
    `mode=${mode}:accepted=${String(summary.accepted)}:` +
      `rejected=${String(summary.rejected)}:merged=${String(summary.merged)}`,
  );
}

interface SalienceCaptureResult {
  readonly actions: readonly ConversationMemoryActionWire[];
  readonly summary: SalienceCaptureSummary;
}

// A proposal identifies an answer position until the vault settles it. A rejected
// candidate never lends a same-worded record to another turn.
function bindStoredItem(window: StoredWindowTurn, outcome: LearnedCandidate, id?: MemoryId): void {
  for (const [position, item] of window.learned) {
    if (item.kind !== "stored" || item.memoryId !== String(outcome.proposal.proposalId)) continue;
    if (id === undefined) window.learned.delete(position);
    else window.learned.set(position, { kind: "known", memoryId: id });
  }
}

// Only a committed supersession in this answer may move a numbered reference.
function rememberSuccessor(
  window: StoredWindowTurn,
  vault: MemoryVaultStore,
  { storedId, replacedId }: PersistedCandidate,
): void {
  if (storedId === undefined) return;
  const record = vault.getMemory(storedId);
  if (record?.status !== "accepted") return;
  const { successors, seen } = window.answer;
  if (!seen.has(storedId))
    seen.set(storedId, { status: record.status, updatedAt: record.updatedAt });
  if (replacedId === undefined) return;
  for (const fact of window.answer.known) {
    if ((successors.get(fact.id) ?? fact.id) === replacedId) successors.set(fact.id, storedId);
  }
  redirectLearnedItems(window, replacedId, storedId);
}

function redirectLearnedItems(
  window: StoredWindowTurn,
  replacedId: MemoryId,
  storedId: MemoryId,
): void {
  for (const [position, learned] of window.learned) {
    if (learned.memoryId === replacedId)
      window.learned.set(position, { kind: "known", memoryId: storedId });
  }
}

async function persistSalienceActions(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  outcomes: readonly SalienceOutcome[],
  trace: LearningTrace,
  window: StoredWindowTurn | undefined,
): Promise<SalienceCaptureResult> {
  const actions: ConversationMemoryActionWire[] = [];
  const summary = emptySalienceCaptureSummary();
  // One outcome after the other: a supersession must see what the previous outcome stored.
  const persistFrom = async (index: number): Promise<void> => {
    const outcome = outcomes[index];
    if (
      outcome === undefined ||
      !memoryEffectivelyEnabled(deps) ||
      trace.sourceAvailable?.() === false
    )
      return;
    const persisted = await settleCandidate(deps, outcome, vault, trace);
    if (window !== undefined && outcome.kind === "candidate") {
      bindStoredItem(window, outcome, persisted.storedId);
      rememberSuccessor(window, vault, persisted);
    }
    if (persisted.action !== null) actions.push(persisted.action);
    tallyDisposition(summary, persisted.disposition);
    tallyStored(summary, outcome, persisted);
    await persistFrom(index + 1);
  };
  await persistFrom(0);
  return { actions, summary };
}

// A refused message is the person's own words and names no team, so its decision belongs to their
// private scope, where what Keiko learns about them lands. A project scope holding none of their
// memories would hide the content-free refusal from the Journal.
function recordTurnCaptureRefusal(
  deps: UiHandlerDeps,
  trace: DecisionTrace,
  context: ConversationMemoryRuntimeContext,
  occurredAt: number,
  reason: RejectionReason | LearnedRefusalReason,
): void {
  recordCaptureDecision(deps, trace, {
    outcome: "rejected",
    scope: { kind: "user", userId: context.userId },
    sourceKind: "system-default",
    reason,
    occurredAt,
  });
}

const LEARNED_REFUSALS: ReadonlySet<string> = new Set(LEARNED_REFUSAL_REASONS);

function isLearnedRefusal(reason: string): reason is LearnedRefusalReason {
  return LEARNED_REFUSALS.has(reason);
}

function noteLearnedRefusal(
  diagnostic: SalienceDiagnostic,
  refusals: Set<LearnedRefusalReason>,
): void {
  if (diagnostic.kind === "dropped-model-items" && isLearnedRefusal(diagnostic.reason)) {
    refusals.add(diagnostic.reason);
  }
}

function activeSalienceVault(
  deps: UiHandlerDeps,
  request: SalienceTurnRequest,
): MemoryVaultStore | undefined {
  return memoryTurnEnabled(deps, request.memory) ? deps.memoryVault : undefined;
}

interface SalienceCaptureInputs extends TurnSalienceInputs {
  readonly sourceSurface?: CaptureContext["sourceSurface"];
  readonly surface: SalienceCaptureSurface;
  readonly erasedLater?: ((record: MemoryRecord) => boolean) | undefined;
  readonly sourceAvailable?: (() => boolean) | undefined;
}

type SalienceCaptureRun =
  | { readonly kind: "unavailable" }
  | { readonly kind: "captured"; readonly actions: readonly ConversationMemoryActionWire[] };

function canStillLearnTurn(
  deps: UiHandlerDeps,
  request: SalienceTurnRequest,
  inputs: SalienceCaptureInputs,
): boolean {
  return memoryTurnEnabled(deps, request.memory) && inputs.sourceAvailable?.() !== false;
}

function turnLearningTrace(
  decision: DecisionTrace,
  request: SalienceTurnRequest,
  context: ConversationMemoryRuntimeContext,
  inputs: SalienceCaptureInputs,
  seen: LearningTrace["seen"],
): LearningTrace {
  return {
    ...decision,
    sourceMessageCount: request.sourceMessageId === undefined ? 0 : 1,
    sourceMessageId: request.sourceMessageId,
    sourcePosition: inputs.sourcePosition,
    sourceAvailable: inputs.sourceAvailable,
    conversationId: context.conversationId,
    scopes: conversationMemoryScopes(context),
    signal: inputs.signal,
    statement: request.content,
    seen,
    erasedLater: (record) =>
      inputs.sourceAvailable?.() === false || inputs.erasedLater?.(record) === true,
  };
}

async function runSalienceCapture(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  request: SalienceTurnRequest,
  context: ConversationMemoryRuntimeContext,
  inputs: SalienceCaptureInputs,
): Promise<SalienceCaptureRun> {
  const { surface, correlationId } = inputs;
  const mode = resolveMemoryCaptureAutonomyMode(deps, request.memory?.mode);
  const decisionTrace: DecisionTrace = { mode, surface, correlationId };
  const captureContext = buildSalienceContext(
    context,
    inputs.sourceSurface ?? (surface === "voice" ? "voice" : undefined),
  );
  const extraction = await extractTurnSalienceOutcomes(
    deps,
    vault,
    request,
    context,
    captureContext,
    inputs,
  );
  inputs.signal.throwIfAborted();

  if (!canStillLearnTurn(deps, request, inputs)) return { kind: "captured", actions: [] };
  if (extraction.kind === "unavailable") return { kind: "unavailable" };
  if (extraction.kind === "refused") {
    recordTurnCaptureRefusal(deps, decisionTrace, context, captureContext.nowMs, extraction.reason);
    return { kind: "captured", actions: [] };
  }
  const { outcomes, seen, refusals } = extraction;
  for (const reason of refusals) {
    recordTurnCaptureRefusal(deps, decisionTrace, context, captureContext.nowMs, reason);
  }
  const { actions, summary } = await persistSalienceActions(
    deps,
    vault,
    outcomes,
    turnLearningTrace(decisionTrace, request, context, inputs, seen),
    inputs.window,
  );
  if (outcomes.length > 0) logSettlement(deps, mode, summary, request, correlationId);
  return { kind: "captured", actions };
}

// What the turn stored, once every outcome settled: the diagnostic summary and the body-free
// Activity Log line.
function logSettlement(
  deps: UiHandlerDeps,
  mode: CodingWorkbenchMode,
  summary: SalienceCaptureSummary,
  request: SalienceTurnRequest,
  correlationId: string,
): void {
  logSalienceCaptureSummary(mode, summary, deps, correlationId);
  logLearnedSettlement(
    {
      decisionCount: summary.decisions,
      reasonAddedCount: summary.reasons,
      sourceMessageCount: request.sourceMessageId === undefined ? 0 : 1,
    },
    correlationId,
  );
}

/** One stored turn a learning pass hands to the learner (#4213). */
export interface StoredLearningTurn {
  readonly sourceSurface?: CaptureContext["sourceSurface"];
  readonly request: SalienceTurnRequest;
  readonly context: ConversationMemoryRuntimeContext;
  readonly modelId: string;
  readonly assistantText: string;
  readonly surface: SalienceCaptureSurface;
  /** The turn's own correlation, the assistant message id, which its audit events carry. */
  readonly correlationId: string;
  /** The pass that learns the turn. */
  readonly parentCorrelationId: string;
  readonly sourcePosition?: MemoryLearningPosition | undefined;
  /** Whether a Forget the person wrote later in the same Chat, still waiting, names a fact. */
  readonly erasedLater?: ((record: MemoryRecord) => boolean) | undefined;
  readonly sourceAvailable?: (() => boolean) | undefined;
}

/**
 * How a stored turn ended. Only `learned` and `skipped` move a Chat's learned position: an
 * unavailable model, a failure or a cancellation leaves the turn for a later pass.
 */
export type StoredTurnLearningOutcome =
  "learned" | "skipped" | "unavailable" | "failed" | "cancelled";

export interface StoredTurnLearning {
  readonly outcome: StoredTurnLearningOutcome;
  readonly actions: readonly ConversationMemoryActionWire[];
}

function isGatewayFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && code.startsWith("GATEWAY_");
}

function failedTurnLearning(
  error: unknown,
  signal: AbortSignal,
): StoredTurnLearning & { readonly outcome: "cancelled" | "unavailable" | "failed" } {
  if (signal.aborted) return { outcome: "cancelled", actions: [] };
  return { outcome: isGatewayFailure(error) ? "unavailable" : "failed", actions: [] };
}

// A turn that failed for a reason other than the model is reported where it failed, under the turn's
// own correlation and the pass as its parent. An unavailable model and a cancellation are no failure.
function reportTurnLearningFailure(
  deps: UiHandlerDeps,
  turn: StoredLearningTurn,
  error: unknown,
): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: turn.correlationId,
      parentCorrelationId: turn.parentCorrelationId,
      operation: "memory.learn.pass",
      source: "memory-salience.learnStoredTurn",
      error,
      redact: (summary): string => String(deps.redactor(summary)),
    }),
  );
}

/** Learns one stored turn under the pass's signal. Never throws: the outcome says what happened. */
export async function learnStoredTurn(
  deps: UiHandlerDeps,
  turn: StoredLearningTurn,
  signal: AbortSignal,
  window?: StoredWindowTurn,
): Promise<StoredTurnLearning> {
  const vault = activeSalienceVault(deps, turn.request);
  // A turn without words has nothing a fact could quote: it is skipped before any model port is
  // asked for, so an unavailable model never parks it (#4844).
  if (
    vault === undefined ||
    !statesWords(turn.request.content) ||
    isExplicitMemoryStatement(turn.request.content)
  ) {
    return { outcome: "skipped", actions: [] };
  }
  try {
    const run = await runSalienceCapture(deps, vault, turn.request, turn.context, {
      modelId: turn.modelId,
      assistantText: memoryAssistantText(deps, turn.assistantText),
      surface: turn.surface,
      sourceSurface: turn.sourceSurface,
      correlationId: turn.correlationId,
      parentCorrelationId: turn.parentCorrelationId,
      sourcePosition: turn.sourcePosition,
      erasedLater: turn.erasedLater,
      sourceAvailable: turn.sourceAvailable,
      signal,
      window,
    });
    // A turn whose facts are stored is learned, even when the pass was cancelled meanwhile.
    return run.kind === "unavailable"
      ? { outcome: "unavailable", actions: [] }
      : { outcome: "learned", actions: run.actions };
  } catch (error) {
    const learning = failedTurnLearning(error, signal);
    if (learning.outcome === "failed") reportTurnLearningFailure(deps, turn, error);
    return learning;
  }
}

/**
 * Whether a stored turn may be read in a learning window with others: it is one that would reach
 * the model on its own. A turn whose memory is off, that has no words, that says "remember" or
 * "forget", or whose words the secret floor keeps from the model is never sent in a window.
 */
export function mayLearnInWindow(deps: UiHandlerDeps, turn: StoredLearningTurn): boolean {
  const { content } = turn.request;
  return (
    activeSalienceVault(deps, turn.request) !== undefined &&
    statesWords(content) &&
    !isExplicitMemoryStatement(content) &&
    memoryTextSecretEgressRejectionReason(content, memoryCapturePolicyForDeps(deps)) === null
  );
}

/** A learner answer that holds no item list at all: nothing is learned, the turns stay pending. */
export class UnreadableLearnerAnswerError extends Error {
  override readonly name = "UnreadableLearnerAnswerError";
  constructor() {
    super("The learner answer holds no item list.");
  }
}

/** How asking a learning window ended. */
export type LearningWindowAsk =
  | { readonly kind: "asked"; readonly answer: StoredWindowTurn["answer"] }
  | { readonly kind: "unavailable" | "failed" | "cancelled" };

function windowTurnOf(deps: UiHandlerDeps, turn: StoredLearningTurn): SalienceWindowTurn {
  const timestamp = turn.sourcePosition?.timestamp;
  return {
    userText: turn.request.content,
    assistantText: memoryAssistantText(deps, turn.assistantText),
    ...(timestamp === undefined ? {} : { sourceTimestampMs: timestamp }),
  };
}

function boundedWindowPlan(
  deps: UiHandlerDeps,
  modelId: string,
  turns: readonly SalienceWindowTurn[],
  facts: readonly KnownFact[],
  previous: string | undefined,
  responseFormat: ResponseFormat | undefined,
): ReturnType<typeof planSalienceWindow> | undefined {
  const config = currentGatewayConfig(deps);
  const capability = config === undefined ? undefined : findConfiguredCapability(config, modelId);
  const profile =
    capability === undefined ? undefined : deriveContextProfileFromCapability(capability);
  const fits = (plan: ReturnType<typeof planSalienceWindow>): boolean => {
    if (plan.turns.reduce((sum, turn) => sum + windowTextChars(turn), 0) > MAX_WINDOW_TEXT_CHARS)
      return false;
    return (
      profile === undefined ||
      countGatewayPromptTokens(
        { messages: plan.messages, responseFormat },
        profile.tokenAccounting,
      ) <= profile.effectiveInputBudget
    );
  };
  // Keep the person's own words intact. Shrink the batch first, then drop optional context.
  for (let count = turns.length; count > 0; count -= 1) {
    const plan = planSalienceWindow(turns.slice(0, count), facts, previous);
    if (fits(plan)) return plan;
  }
  const first = turns[0];
  if (first === undefined) return undefined;
  const alone = planSalienceWindow([{ ...first, assistantText: "" }], facts);
  if (fits(alone)) return alone;
  const statementOnly = planSalienceWindow([{ ...first, assistantText: "" }], []);
  return fits(statementOnly) ? statementOnly : undefined;
}

async function windowAnswer(
  deps: UiHandlerDeps,
  turns: readonly [StoredLearningTurn, ...StoredLearningTurn[]],
  signal: AbortSignal,
): Promise<LearningWindowAsk> {
  const [first] = turns;
  const vault = activeSalienceVault(deps, first.request);
  const salienceModelId = configuredSalienceModelId(deps, first.modelId);
  const responseFormat = salienceResponseFormatFor(deps, salienceModelId);
  const call = buildCallModel(deps, salienceModelId, responseFormat, {
    correlationId: first.correlationId,
    parentCorrelationId: first.parentCorrelationId,
    signal,
  });
  if (vault === undefined || call === null) return { kind: "unavailable" };
  const policy = memoryCapturePolicyForDeps(deps);
  const snapshot = gatherKnownFacts(vault, first.context);
  const plan = boundedWindowPlan(
    deps,
    salienceModelId,
    turns.map((turn) => windowTurnOf(deps, turn)),
    snapshot.facts,
    previousUserText(deps, first.request, first.context, policy),
    responseFormat,
  );
  if (plan === undefined) return { kind: "failed" };
  const answer = splitSalienceWindowAnswer(
    await callSalienceWindow(plan, { callModel: unusedLegacyCall, callModelMessages: call }),
    plan,
  );
  if (!answer.readable) throw new UnreadableLearnerAnswerError();
  return {
    kind: "asked",
    answer: { ...answer, seen: new Map(snapshot.seen), successors: new Map() },
  };
}

// The message boundary always exists here, so the legacy text boundary is never used.
function unusedLegacyCall(): Promise<string> {
  return Promise.reject(new Error("the learner window always asks with messages"));
}

/**
 * Asks the model once for a window of a Chat's turns (#4844). Every turn of the window must be one
 * `mayLearnInWindow` admits. Never throws: an answer without an item list fails the window, so its
 * turns stay pending and count toward giving up on them.
 */
export async function askLearningWindow(
  deps: UiHandlerDeps,
  turns: readonly [StoredLearningTurn, ...StoredLearningTurn[]],
  signal: AbortSignal,
): Promise<LearningWindowAsk> {
  try {
    return await windowAnswer(deps, turns, signal);
  } catch (error) {
    const learning = failedTurnLearning(error, signal);
    if (learning.outcome === "failed") reportTurnLearningFailure(deps, turns[0], error);
    return { kind: learning.outcome };
  }
}
