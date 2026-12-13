// Server-side orchestration for model-assisted salience capture (Keiko "learns from experience").
//
// After a chat turn, this module asks the model to extract the durable facts the person stated
// about themselves in natural conversation — IN ADDITION to the regex intent path in
// chat-handlers.ts. The checks in keiko-memory-capture decide what is admitted; here the outcome
// reaches the vault: a new fact, a confirmation of a known one, or the replacement of an older one.
//
// This is the model/IO boundary: the WHOLE body runs inside one try/catch so a model error, a
// vault hiccup, or any other failure can NEVER throw into the chat path — it logs and returns [].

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
} from "@oscharko-dev/keiko-contracts/memory";
import { findConfiguredCapability, type ResponseFormat } from "@oscharko-dev/keiko-model-gateway";
import { decisionDetailOf } from "@oscharko-dev/keiko-memory-retrieval";
import {
  extractSalientMemories,
  isExplicitMemoryStatement,
  learnerReadsPreviousTurn,
  memoryTextSecretEgressRejectionReason,
  SALIENCE_FACT_TYPES,
  type CaptureContext,
  type KnownDecisionDetail,
  type KnownFact,
  type LearnedFactRelation,
  type RejectionReason,
  type SalienceDiagnostic,
  type SalienceDeps,
  type SalienceOutcome,
} from "@oscharko-dev/keiko-memory-capture";
import {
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
  isPersistableMemoryCandidate,
  memoryCapturePolicyForDeps,
  resolveMemoryCaptureAutonomyMode,
  SENSITIVE_MEMORY_REJECTION_REASON,
  type MemoryCaptureSuppressionReason,
} from "./memory-capture-policy.js";
import {
  applyLearnedSupersession,
  duplicateChange,
  isReplaceable,
  withStoredDetails,
  type SeenFact,
  type SharedSourceReader,
} from "./memory-learned-facts.js";
import {
  logLearnedDrop,
  logLearnedExtraction,
  logLearnedRelation,
  type ConfirmingSourceOutcome,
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
          required: ["body", "evidence", "about", "type", "relation", "related"],
          properties: {
            body: { type: "string", minLength: 1 },
            evidence: { type: "string", minLength: 1 },
            about: { type: "string", enum: ["self", "team", "other", "unclear"] },
            type: { type: "string", enum: SALIENCE_FACT_TYPES },
            relation: { type: "string", enum: ["new", "same", "update", "contradiction"] },
            related: { type: ["integer", "null"] },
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
  // When the snapshot was read: a fact unchanged since then stood as it stands now when the learner
  // started, even if the bounded snapshot left it out.
  readonly readAt: number;
}

// The reason and comparison stored with a learned decision, read as recall reads them. They stay in
// the learner to compare a repeated decision's details; the model is shown none of them.
function knownDecisionDetails(record: MemoryRecord): {
  readonly decisionDetails?: readonly KnownDecisionDetail[];
} {
  const details = (["reason", "comparison"] as const).flatMap((key) => {
    const value = decisionDetailOf(record, key);
    return value === "" ? [] : [{ key, value }];
  });
  return details.length === 0 ? {} : { decisionDetails: details };
}

// The facts the learner may compare a turn with, and so replace.
function mayCompare(record: MemoryRecord): boolean {
  return record.provenance.sensitivity === "public" && !isUnconfirmedMemoryUpdate(record);
}

function gatherKnownFacts(
  vault: MemoryVaultStore,
  context: ConversationMemoryRuntimeContext,
): KnownFactSnapshot {
  const readAt = Date.now();
  const known: KnownFact[] = [];
  const seen = new Map<MemoryId, SeenFact>();
  for (const scope of conversationMemoryScopes(context)) {
    const records = vault.listMemoriesByScope(scope, {
      status: ["accepted"],
      sensitivity: ["public"],
      limit: MAX_KNOWN_FACTS - known.length,
    });
    for (const record of records) {
      if (!mayCompare(record)) continue;
      seen.set(record.id, { status: record.status, updatedAt: record.updatedAt });
      known.push({
        id: record.id,
        body: record.body,
        ...(record.provenance.evidenceSpan === undefined
          ? {}
          : { evidence: record.provenance.evidenceSpan }),
        // Only what Keiko learned, in the person's own scope, gives way to what it learns next.
        fixed: record.provenance.evidenceSpan === undefined || record.scope.kind !== "user",
        scopeKind: record.scope.kind,
        type: record.type,
        ...(record.validity.validUntil === undefined
          ? {}
          : { validUntil: record.validity.validUntil }),
        ...knownDecisionDetails(record),
      });
      if (known.length >= MAX_KNOWN_FACTS) return { facts: known, seen, readAt };
    }
  }
  return { facts: known, seen, readAt };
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

function buildCallModel(
  deps: UiHandlerDeps,
  modelId: string,
  scope: SalienceCallScope,
): NonNullable<SalienceDeps["callModelMessages"]> | null {
  const model = deps.modelPortFactory(modelId);
  if (model === undefined) {
    return null;
  }
  const responseFormat = salienceResponseFormatFor(deps, modelId);
  const seed = salienceSeedFor(deps, modelId);
  return async (messages): Promise<string> => {
    const response = await model.call(
      {
        modelId,
        messages,
        stream: false,
        ...(responseFormat !== undefined ? { responseFormat } : {}),
        ...(seed !== undefined ? { seed } : {}),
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

function salienceSeedFor(deps: UiHandlerDeps, modelId: string): number | undefined {
  const config = currentGatewayConfig(deps);
  if (config === undefined) return undefined;
  const capability = findConfiguredCapability(config, modelId);
  return capability?.supportsSeeding === true ? SALIENCE_DEFAULT_SEED : undefined;
}

// Content-free operator diagnostic for the salience pipeline: routes through the single
// redaction-safe server diagnostic sink (diagnostics-log.ts) instead of console.* directly. errorClass doubles as a
// machine-readable event-kind tag; expected records explicitly select the routine observation channel.
// `correlationId` is always the turn-scoped id `captureSalientFromTurn` already resolved (or its
// own fallback default) — never minted fresh here — so an informational salience diagnostic joins
// the SAME trail as that turn's eventual failure diagnostic (`emitSalienceFailureDiagnostic`)
// instead of reporting under a disconnected, unrelated id.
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

function logSalienceDiagnostic(
  diagnostic: SalienceDiagnostic,
  deps: UiHandlerDeps,
  modelId: string,
  correlationId: string,
  sourceMessageCount: number,
): void {
  if (diagnostic.kind === "extraction-summary") {
    logLearnedExtraction(
      {
        rawItemCount: diagnostic.rawItemCount,
        admittedCount: diagnostic.acceptedCount,
        knownFactCount: diagnostic.knownFactCount,
        sourceMessageCount,
        ...(diagnostic.decisionReasonCount === undefined
          ? {}
          : { decisionReasonCount: diagnostic.decisionReasonCount }),
        ...(diagnostic.statedFactCount === undefined
          ? {}
          : { statedFactCount: diagnostic.statedFactCount }),
        ...(diagnostic.statedPreferenceCount === undefined
          ? {}
          : { statedPreferenceCount: diagnostic.statedPreferenceCount }),
      },
      correlationId,
    );
    return;
  }
  if (diagnostic.kind === "dropped-model-items") {
    logLearnedDrop(diagnostic.reason, diagnostic.count, sourceMessageCount, correlationId);
  }
  const responseFormatEnabled = salienceResponseFormatFor(deps, modelId) !== undefined;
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

// The person forgot or rejected the fact's words, or the statement it was learned from.
function personRefused(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  statement: string,
): MemoryCaptureSuppressionReason | null {
  return (
    exactCaptureSuppressionReason(vault, record) ??
    exactCaptureSuppressionReason(vault, { ...record, body: statement })
  );
}

// How a duplicate the Vault found stood when the learner started: as the snapshot read it, or, for
// one the bounded snapshot left out, as it stands now if it was last written before the snapshot
// was read. A person's pin, rewrite or decision is stamped when it happens, so one made since then is
// newer and keeps the fact as it is; a concurrent learner's write may carry its turn's earlier
// stamp, but it only ever adds what Keiko learned. A fact the learner may not compare with is never
// replaced.
function seenDuplicate(trace: LearningTrace, existing: MemoryRecord): SeenFact | undefined {
  const seen = trace.seen.get(existing.id);
  if (seen !== undefined) return seen;
  if (!mayCompare(existing) || existing.scope.kind !== "user") return undefined;
  return existing.updatedAt < trace.seenAt
    ? { status: existing.status, updatedAt: existing.updatedAt }
    : undefined;
}

// A repeat with another end date, or a decision said again with a reason or comparison it lacks,
// replaces the fact it repeats, if the learner may; the repeat keeps every detail it does not state
// anew (#4212, #4684).
function duplicateReplacer(
  vault: MemoryVaultStore,
  trace: LearningTrace,
  onDecision: SettledDecision,
  readShared: SharedSourceReader,
): (record: MemoryRecord, duplicateOf: MemoryId) => MemoryRecord | undefined {
  return (record, duplicateOf) => {
    const existing = vault.getMemory(duplicateOf);
    if (!isReplaceable(existing)) return undefined;
    const change = duplicateChange(existing, record);
    const seenFact = seenDuplicate(trace, existing);
    const successor = withStoredDetails(record, existing);
    if (change === undefined || seenFact === undefined || successor === undefined) return undefined;
    const applied = applyLearnedSupersession(
      vault,
      successor,
      duplicateOf,
      seenFact,
      change,
      readShared,
    );
    if (applied.superseded !== undefined) onDecision("superseded");
    return applied.record;
  };
}

type SettledDecision = (
  decision: LearnedRelationDecision,
  confirmingSource?: ConfirmingSourceOutcome,
) => void;

// When the Vault cannot tell which messages link a decision to the companions stated with it, every
// message counts as linked, so none gives way before the others. The failure is reported and the
// turn's other facts still settle.
function sharedSourceReader(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  trace: LearningTrace,
): SharedSourceReader {
  return (scope, sourceMessageIds, excludedIds) => {
    try {
      return new Set(vault.listSharedSourceMessageIds(scope, sourceMessageIds, excludedIds));
    } catch (error: unknown) {
      emitSalienceFailureDiagnostic(
        deps,
        trace.correlationId,
        "memory.salience.capture",
        "memory-salience.sharedSourceReader",
        error,
      );
      return new Set(sourceMessageIds);
    }
  };
}

function noveltyOptions(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  relation: LearnedFactRelation,
  trace: LearningTrace,
  onDecision: SettledDecision,
): NoveltyInsertOptions {
  const readShared = sharedSourceReader(deps, vault, trace);
  const { seen } = trace;
  // The person may forget the turn while its embedding is computed.
  const refusedSinceStart = (record: MemoryRecord): MemoryCaptureSuppressionReason | null =>
    personRefused(vault, record, trace.statement);
  // The duplicate is read from the Vault as it stands now, not from the learner's snapshot, so no
  // stale state is confirmed. A decision said again also rests on this message.
  const confirmDuplicate = (id: MemoryId): void => {
    if (restsOn(vault.getMemory(id), trace.sourceMessageId)) {
      onDecision("merged");
      return;
    }
    const counted = recordLearningConfirmation(vault, id, trace);
    onDecision(counted ? "confirmed" : "merged", recordConfirmingSource(vault, id, trace));
  };
  const common = { signal: trace.signal, refusedSinceStart, confirmDuplicate };
  const replaceDuplicate = duplicateReplacer(vault, trace, onDecision, readShared);
  if (relation.kind === "same-unconfirmed") {
    return { ...common, onlyConfirm: true, replaceDuplicate };
  }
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
        relation.basis,
        readShared,
      );
      if (applied.superseded !== undefined) onDecision("superseded");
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
  // How the facts the learner compared with stood before the model call, and when it read them.
  readonly seen: ReadonlyMap<MemoryId, SeenFact>;
  readonly seenAt: number;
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

function recordRelation(
  outcome: SalienceOutcome,
  decision: LearnedRelationDecision,
  trace: LearningTrace,
  confirmingSource?: ConfirmingSourceOutcome,
): void {
  const basis =
    outcome.kind === "candidate" && outcome.relation.kind === "supersede"
      ? outcome.relation.basis
      : undefined;
  logLearnedRelation(
    {
      label: outcome.relationLabel,
      decision,
      ...(basis === undefined ? {} : { basis }),
      sourceMessageCount: trace.sourceMessageCount,
      ...(confirmingSource === undefined ? {} : { confirmingSource }),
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
  const confirmingSource = recordConfirmingSource(vault, outcome.memoryId, trace);
  recordRelation(outcome, counted ? "confirmed" : "merged", trace, confirmingSource);
  return { action: null, disposition: "merged" };
}

// A decision said again rests on this message too, so a decision first stated here sits beside it
// when the person asks what else they chose in that message (#4684). The Vault keeps the message
// the decision was learned from and the message of each detail it keeps; what became of this one
// is logged with the relation.
function recordConfirmingSource(
  vault: MemoryVaultStore,
  id: MemoryId,
  trace: LearningTrace,
): ConfirmingSourceOutcome | undefined {
  if (trace.sourceMessageId === undefined || vault.getMemory(id)?.type !== "decision") {
    return undefined;
  }
  return vault.recordConfirmingSource(id, trace.sourceMessageId);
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
): boolean {
  if (trace.sourceMessageId === undefined) return false;
  return vault
    .listMemoriesAcrossScopes(trace.scopes, {
      sourceMessageId: trace.sourceMessageId,
      sensitivity: ["public"],
      includeExpired: true,
    })
    .some((record) => record.body === body && restsOn(record, trace.sourceMessageId));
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
  const exactSuppression = personRefused(vault, record, trace.statement);
  if (exactSuppression !== null) return refuse(exactSuppression);
  if (learnedFromThisMessage(vault, record.body, trace)) {
    recordRelation(outcome, "merged", trace);
    return { action: null, disposition: "merged" };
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
  let confirmingSource: ConfirmingSourceOutcome | undefined;
  const outcomeOfInsert = await insertSalienceMemoryWithNoveltyGate(
    deps,
    vault,
    admission.record,
    noveltyOptions(deps, vault, outcome.relation, trace, (settled, source) => {
      decision = settled;
      confirmingSource = source;
    }),
  );
  if (outcomeOfInsert.kind === "suppressed" || outcomeOfInsert.kind === "disabled") {
    return refuse(outcomeOfInsert.reason);
  }
  if (outcomeOfInsert.kind === "unconfirmed") {
    recordRelation(outcome, "unconfirmed-dropped", trace);
    return { action: null, disposition: "none" };
  }
  recordRelation(outcome, decision, trace, confirmingSource);
  if (outcomeOfInsert.kind === "merged") {
    return { action: null, disposition: "merged" };
  }
  const inserted = outcomeOfInsert.record;
  recordAutoAcceptedMemoryCaptureDecision(deps, mode, trace.surface, inserted, trace.correlationId);
  return { action: acceptedMemoryAction(inserted), disposition: "accepted" };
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
    if (!(error instanceof MemoryStoragePreconditionError) || outcome.kind !== "candidate") {
      throw error;
    }
    emitSalienceFailureDiagnostic(
      deps,
      trace.correlationId,
      "memory.salience.capture",
      "memory-salience.settleCandidate",
      error,
    );
    recordRelation(outcome, "refused", trace);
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
      readonly seenAt: number;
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
}

// A pronoun, or a reason given for an earlier decision, can point back only to the person's
// immediate preceding message when they wrote it with Memory on. The same content policy applies
// to both messages.
function previousUserText(
  deps: UiHandlerDeps,
  request: SalienceTurnRequest,
  context: ConversationMemoryRuntimeContext,
  policy: ReturnType<typeof memoryCapturePolicyForDeps>,
  known: readonly KnownFact[],
): string | undefined {
  if (request.sourceMessageId === undefined || !learnerReadsPreviousTurn(request.content, known))
    return undefined;
  const previous = deps.store.memoryLearning?.readPreviousUserText(
    context.conversationId,
    request.sourceMessageId,
  );
  return previous !== undefined && memoryTextSecretEgressRejectionReason(previous, policy) === null
    ? previous
    : undefined;
}

async function extractTurnSalienceOutcomes(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  request: SalienceTurnRequest,
  context: ConversationMemoryRuntimeContext,
  captureContext: CaptureContext,
  inputs: TurnSalienceInputs,
): Promise<TurnSalienceExtraction> {
  const { modelId, assistantText, correlationId } = inputs;
  const salienceModelId = configuredSalienceModelId(deps, modelId);
  const callModelMessages = buildCallModel(deps, salienceModelId, inputs);
  if (callModelMessages === null) return { kind: "unavailable" };
  const policy = memoryCapturePolicyForDeps(deps);
  const refusalReason = memoryTextSecretEgressRejectionReason(request.content, policy);
  if (refusalReason !== null) return { kind: "refused", reason: refusalReason };
  const sourceMessageCount = request.sourceMessageId === undefined ? 0 : 1;
  const known = gatherKnownFacts(vault, context);
  const previous = previousUserText(deps, request, context, policy, known.facts);
  const refusals = new Set<LearnedRefusalReason>();
  const outcomes = await extractSalientMemories(
    {
      userText: request.content,
      sourceTimestampMs: inputs.sourcePosition?.timestamp ?? captureContext.nowMs,
      ...(previous === undefined ? {} : { previousUserText: previous }),
      assistantText,
      knownFacts: known.facts,
      ...(request.sourceMessageId === undefined
        ? {}
        : { sourceMessageIds: [request.sourceMessageId] }),
      context: captureContext,
      policy,
    },
    {
      callModel: (system, user) =>
        callModelMessages([
          { role: "system", content: system },
          { role: "user", content: user },
        ]),
      callModelMessages,
      now: () => captureContext.nowMs,
      newMemoryId: captureContext.newMemoryId,
      newProposalId: captureContext.newProposalId,
      onDiagnostic: (diagnostic) => {
        logSalienceDiagnostic(diagnostic, deps, salienceModelId, correlationId, sourceMessageCount);
        noteLearnedRefusal(diagnostic, refusals);
      },
    },
  );
  return { kind: "outcomes", outcomes, seen: known.seen, seenAt: known.readAt, refusals };
}

interface SalienceCaptureSummary {
  accepted: number;
  rejected: number;
  merged: number;
}

function emptySalienceCaptureSummary(): SalienceCaptureSummary {
  return { accepted: 0, rejected: 0, merged: 0 };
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
    "memory-salience.captureSalientFromTurn",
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

async function persistSalienceActions(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  outcomes: readonly SalienceOutcome[],
  trace: LearningTrace,
): Promise<SalienceCaptureResult> {
  const actions: ConversationMemoryActionWire[] = [];
  const summary = emptySalienceCaptureSummary();
  // One outcome after the other: a supersession must see what the previous outcome stored.
  const persistFrom = async (index: number): Promise<void> => {
    const outcome = outcomes[index];
    if (outcome === undefined || !memoryEffectivelyEnabled(deps)) return;
    const { action, disposition } = await settleCandidate(deps, outcome, vault, trace);
    if (action !== null) actions.push(action);
    tallyDisposition(summary, disposition);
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
}

// The turn-scoped work `captureSalientFromTurn` runs inside its own try/catch. Split out so that
// function's own body stays a thin boundary (resolve the vault, catch, report) — everything that
// can throw lives here instead.
type SalienceCaptureRun =
  | { readonly kind: "unavailable" }
  | { readonly kind: "captured"; readonly actions: readonly ConversationMemoryActionWire[] };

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
  if (!memoryTurnEnabled(deps, request.memory)) return { kind: "captured", actions: [] };
  if (extraction.kind === "unavailable") return { kind: "unavailable" };
  if (extraction.kind === "refused") {
    recordTurnCaptureRefusal(deps, decisionTrace, context, captureContext.nowMs, extraction.reason);
    return { kind: "captured", actions: [] };
  }
  const { outcomes, seen, seenAt, refusals } = extraction;
  for (const reason of refusals) {
    recordTurnCaptureRefusal(deps, decisionTrace, context, captureContext.nowMs, reason);
  }
  const { actions, summary } = await persistSalienceActions(deps, vault, outcomes, {
    surface,
    mode,
    correlationId,
    sourceMessageCount: request.sourceMessageId === undefined ? 0 : 1,
    sourceMessageId: request.sourceMessageId,
    sourcePosition: inputs.sourcePosition,
    conversationId: context.conversationId,
    scopes: conversationMemoryScopes(context),
    signal: inputs.signal,
    statement: request.content,
    seen,
    seenAt,
  });
  if (outcomes.length > 0) logSalienceCaptureSummary(mode, summary, deps, correlationId);
  return { kind: "captured", actions };
}

// Captures salient memories from a completed chat turn. Never throws — any failure (model error,
// vault error, malformed output) yields [] so the chat response is unaffected. Direct callers that
// do not own a committed message id receive one capture-scoped fallback correlation id; post-commit
// schedulers pass the assistant message id so every diagnostic for that turn stays correlated.
export async function captureSalientFromTurn(
  deps: UiHandlerDeps,
  request: SalienceTurnRequest,
  context: ConversationMemoryRuntimeContext,
  modelId: string,
  assistantText: string,
  surface: SalienceCaptureSurface = "desktop",
  correlationId: string = randomUUID(),
): Promise<readonly ConversationMemoryActionWire[]> {
  const vault = activeSalienceVault(deps, request);
  if (vault === undefined || isExplicitMemoryStatement(request.content)) return [];
  try {
    const run = await runSalienceCapture(deps, vault, request, context, {
      modelId,
      assistantText,
      surface,
      correlationId,
      signal: new AbortController().signal,
    });
    return run.kind === "captured" ? run.actions : [];
  } catch (error) {
    // Boundary: salience must never break the chat path. Log and continue.
    emitSalienceFailureDiagnostic(
      deps,
      correlationId,
      "memory.salience.capture",
      "memory-salience.captureSalientFromTurn",
      error,
    );
    return [];
  }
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
}

/**
 * How a stored turn ended. Only `learned` and `skipped` move a Chat's learned position: an
 * unavailable model, a failure or a cancellation leaves the turn for a later pass.
 */
export type StoredTurnLearningOutcome =
  "learned" | "skipped" | "unavailable" | "failed" | "cancelled";

export interface StoredTurnLearning {
  readonly outcome: StoredTurnLearningOutcome;
  readonly actionCount: number;
}

function isGatewayFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && code.startsWith("GATEWAY_");
}

function failedTurnLearning(error: unknown, signal: AbortSignal): StoredTurnLearning {
  if (signal.aborted) return { outcome: "cancelled", actionCount: 0 };
  return { outcome: isGatewayFailure(error) ? "unavailable" : "failed", actionCount: 0 };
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
): Promise<StoredTurnLearning> {
  const vault = activeSalienceVault(deps, turn.request);
  if (vault === undefined || isExplicitMemoryStatement(turn.request.content)) {
    return { outcome: "skipped", actionCount: 0 };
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
      signal,
    });
    // A turn whose facts are stored is learned, even when the pass was cancelled meanwhile.
    return run.kind === "unavailable"
      ? { outcome: "unavailable", actionCount: 0 }
      : { outcome: "learned", actionCount: run.actions.length };
  } catch (error) {
    const learning = failedTurnLearning(error, signal);
    if (learning.outcome === "failed") reportTurnLearningFailure(deps, turn, error);
    return learning;
  }
}
