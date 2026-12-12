// Issue #212 — Conversation Center memory BFF.
//
// Two routes that let the Conversation Center compose enterprise memory WITHOUT importing
// any memory-domain package directly (ADR-0019 rule 8 keeps the browser/UI tier away from
// the domain). Both routes go through the existing redactor (D9) before serialisation.
//
//   POST /api/memory/context
//     Body: { projectPath, chatId, queryText?, types?, budgetTokens? }
//     Returns the MemoryRetrievalResult envelope (contextBlock + included + omitted + budget).
//     Wraps `retrieveMemoryContext` from keiko-memory-retrieval.
//
//   POST /api/memory/capture-from-conversation
//     Body: { text, context: { projectPath, chatId } }
//     Returns { outcomes: CaptureOutcome[] }. Calls keiko-memory-capture's
//     `extractCandidatesFromUserText` and persists admitted candidates under their final capture disposition.
//
// CSRF: enforced for POST methods by the server dispatch layer in server.ts. Handlers do
// NOT re-check.
//
// File budget: keep under 400 LOC per coordinator quality rules.

import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import {
  retrieveMemoryContext,
  type MemoryQueryPort,
  type MemoryRetrievalRequest,
} from "@oscharko-dev/keiko-memory-retrieval";
import {
  classifySensitivity,
  extractCandidatesFromUserText,
  type CaptureContext,
  type CaptureOutcome,
  type RejectionReason,
} from "@oscharko-dev/keiko-memory-capture";
import type {
  CodingWorkbenchMode,
  ConversationMemoryCaptureOutcomeWire,
} from "@oscharko-dev/keiko-contracts";
import { MEMORY_TYPES } from "@oscharko-dev/keiko-contracts/runtime/memory";
import { MEMORY_STATUSES, isMemoryStatusRecallable } from "@oscharko-dev/keiko-contracts/memory";
import type {
  MemoryAuditEvent,
  MemoryId,
  MemoryProposalId,
  MemoryRecord,
  MemorySensitivity,
  MemoryScope,
  MemoryStatus,
  MemoryType,
} from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { currentAuditRedactString, type UiHandlerDeps } from "./deps.js";
import { memoryOffRefusal } from "./memory-enablement.js";
import type { RouteContext, RouteResult } from "./routes.js";
import { errorBody } from "./routes.js";
import { createMemoryTargetResolver } from "./memory-target-resolver.js";
import {
  conversationMemoryScopes,
  resolveConversationMemoryContext,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import { recordMemoryAudit } from "./memory-audit-handler.js";
import { logDecisionDetailsIncluded } from "./memory-learned-facts-log.js";
import {
  recordAutoAcceptedMemoryCaptureDecision,
  recordRefusedCaptureDecision,
} from "./memory-capture-audit.js";
import { buildMemoryRecordFromProposal } from "./memory-record-builders.js";
import { persistCapturedMemory } from "./memory-capture-persistence.js";
import { embedAndStoreMemory } from "./memory-embedding.js";
import { readJsonRequestBodyOutcome, type JsonRequestBodyOutcome } from "./bounded-request-body.js";
import {
  admitFreshMemoryCapture,
  FORGOTTEN_MEMORY_SUPPRESSION_REASON,
  memoryCapturePolicyForDeps,
  resolvePersistedMemoryAutonomyMode,
} from "./memory-capture-policy.js";
import { isSuppressedByForgetTombstone } from "./memory-suppression.js";
import {
  buildConversationRetrievalSignals,
  conversationFusionMode,
  retrieveMemoryWithZeroBudget,
  semanticRetrievalGateForText,
  type ConversationRetrievalSignals,
} from "./memory-retrieval-signals.js";

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_BODY_BYTES = 64_000;

// ─── Body reading ──────────────────────────────────────────────────────────────
// Consolidated onto the shared bounded reader (#2902 w5-sse-counters) — the cap below is
// unchanged, only the ad hoc listener wiring is gone. The read-parse-validate wrapper itself is
// also consolidated (#2902 audit finding 3): `readJsonRequestBodyOutcome` (bounded-request-body.ts) is
// the one owner of "bounded read, then parse+validate as a JSON object", previously hand-rolled
// identically in this file, memory-handlers.ts and memory-consolidation-handlers.ts.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonBody(
  req: IncomingMessage,
  correlationId?: string,
): Promise<JsonRequestBodyOutcome> {
  return readJsonRequestBodyOutcome(req, MAX_BODY_BYTES, correlationId);
}

function isRouteResult(value: unknown): value is RouteResult {
  return isRecord(value) && typeof value.status === "number";
}

function resolveVault(deps: UiHandlerDeps): MemoryVaultStore | RouteResult {
  if (deps.memoryVault === undefined) {
    return {
      status: 503,
      body: errorBody("MEMORY_UNAVAILABLE", "Memory vault is not configured."),
    };
  }
  return deps.memoryVault;
}

// ─── /api/memory/context — request parsing ───────────────────────────────────

function parseTypes(raw: unknown): readonly MemoryType[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) return null;
  const out: MemoryType[] = [];
  for (const r of raw) {
    if (typeof r !== "string" || !(MEMORY_TYPES as readonly string[]).includes(r)) {
      return null;
    }
    out.push(r as MemoryType);
  }
  return out;
}

// Only statuses recall can ever supply are read, so archived, proposed, rejected and other retired
// rows never take a place in the bounded read window ahead of a live record (#4223, lab
// scale-archiviert-de and scale-vorschlaege-en). History joins only when a caller asks for it.
const RECALL_HISTORY_STATUSES: readonly MemoryStatus[] =
  MEMORY_STATUSES.filter(isMemoryStatusRecallable);
const RECALL_LIST_STATUSES: readonly MemoryStatus[] = RECALL_HISTORY_STATUSES.filter(
  (status) => status !== "superseded",
);
const SENSITIVITY_RANK: Readonly<Record<MemorySensitivity, number>> = {
  public: 0,
  confidential: 1,
  restricted: 2,
};

// A decision's reason or comparison is recalled only when it is no more sensitive than the record's
// own label. Records learned before details were classified can carry a more sensitive detail.
function decisionDetailWithinRecordSensitivity(record: MemoryRecord, detail: string): boolean {
  const recordRank = SENSITIVITY_RANK[record.provenance.sensitivity];
  return SENSITIVITY_RANK[classifySensitivity(detail)] <= recordRank;
}

export function vaultAsQueryPort(
  vault: MemoryVaultStore,
  correlationId = UNKNOWN_CORRELATION_ID,
): MemoryQueryPort {
  // Retrieval must see accepted rows whose validity ended so it can omit them with a concrete
  // suppression reason instead of having storage silently drop them. Rows whose status alone keeps
  // them out of recall are not read at all, so they cannot fill the bounded window and are not
  // reported as omitted either.
  return {
    listByScope: (scope, options): readonly MemoryRecord[] => {
      const limit = options?.maxResults;
      return vault.listMemoriesByScope(scope, {
        includeExpired: true,
        status:
          options?.includeSuperseded === true ? RECALL_HISTORY_STATUSES : RECALL_LIST_STATUSES,
        ...(limit === undefined ? {} : { limit }),
      });
    },
    getMemory: (memoryId) => vault.getMemory(memoryId),
    listOutgoingEdges: (memoryId) => vault.listOutgoingEdges(memoryId),
    listIncomingEdges: (memoryId) => vault.listIncomingEdges(memoryId),
    listEdgesForMemories: (memoryIds) => vault.listEdgesForMemories(memoryIds),
    recallsDecisionDetail: decisionDetailWithinRecordSensitivity,
    onDecisionDetailsIncluded: (count): void => {
      logDecisionDetailsIncluded(count, correlationId);
    },
  };
}

interface ContextInput {
  readonly projectPath: string;
  readonly chatId: string;
  readonly queryText: string | undefined;
  readonly types: readonly MemoryType[] | undefined;
  readonly budgetTokens: number | undefined;
}

function parseRequiredString(raw: Record<string, unknown>, key: string): string | RouteResult {
  const value = raw[key];
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return {
    status: 400,
    body: errorBody("BAD_REQUEST", `${key} must be a non-empty string.`),
  };
}

function parseOptionalQueryText(raw: Record<string, unknown>): string | RouteResult | undefined {
  if (raw.queryText === undefined) return undefined;
  if (typeof raw.queryText !== "string") {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "queryText must be a string when provided."),
    };
  }
  return raw.queryText;
}

function parseOptionalBudgetTokens(raw: Record<string, unknown>): number | RouteResult | undefined {
  if (raw.budgetTokens === undefined) return undefined;
  if (
    typeof raw.budgetTokens !== "number" ||
    !Number.isFinite(raw.budgetTokens) ||
    !Number.isInteger(raw.budgetTokens) ||
    raw.budgetTokens < 0
  ) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "budgetTokens must be a non-negative integer."),
    };
  }
  return raw.budgetTokens;
}

function parseContextInput(raw: Record<string, unknown>): ContextInput | RouteResult {
  const projectPath = parseRequiredString(raw, "projectPath");
  if (isRouteResult(projectPath)) return projectPath;
  const chatId = parseRequiredString(raw, "chatId");
  if (isRouteResult(chatId)) return chatId;
  const types = parseTypes(raw.types);
  if (raw.types !== undefined && types === null) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", `types must be an array of: ${MEMORY_TYPES.join(", ")}.`),
    };
  }
  const queryText = parseOptionalQueryText(raw);
  if (isRouteResult(queryText)) return queryText;
  const budgetTokens = parseOptionalBudgetTokens(raw);
  if (isRouteResult(budgetTokens)) return budgetTokens;
  return {
    projectPath,
    chatId,
    queryText: queryText ?? undefined,
    types: types ?? undefined,
    budgetTokens: budgetTokens ?? undefined,
  };
}

function buildRetrievalRequest(
  scopes: readonly MemoryScope[],
  input: ContextInput,
  nowMs: number,
  signals: ConversationRetrievalSignals,
  fusion: ReturnType<typeof conversationFusionMode>,
): MemoryRetrievalRequest {
  // exactOptionalPropertyTypes: omit undefined fields instead of assigning them.
  const req: {
    scopes: readonly MemoryScope[];
    nowMs: number;
    queryText?: string;
    types?: readonly MemoryType[];
    budgetTokens?: number;
    semanticById?: ReadonlyMap<MemoryId, number>;
    semanticMinScore?: number;
    strengthById?: ReadonlyMap<MemoryId, number>;
    embeddingById?: ReadonlyMap<MemoryId, Float32Array>;
    mmrLambda?: number;
    fusion?: ReturnType<typeof conversationFusionMode>;
  } = {
    scopes,
    nowMs,
    fusion,
  };
  if (input.queryText !== undefined) req.queryText = input.queryText;
  if (input.types !== undefined) req.types = input.types;
  if (input.budgetTokens !== undefined) req.budgetTokens = input.budgetTokens;
  // Embedding-cosine (#204, O-F4), reinforcement (O-P1), and MMR-diversity (O-F3) signals, same as
  // the chat path. Passed only when present so a vault with no embeddings / no access history ranks
  // byte-identically.
  if (signals.semanticById !== undefined) req.semanticById = signals.semanticById;
  if (signals.semanticMinScore !== undefined) req.semanticMinScore = signals.semanticMinScore;
  if (signals.strengthById.size > 0) req.strengthById = signals.strengthById;
  if (signals.embeddingById.size > 0) req.embeddingById = signals.embeddingById;
  if (signals.mmrLambda !== undefined) req.mmrLambda = signals.mmrLambda;
  return req;
}

// Builds the embedding + reinforcement signals and runs scoped retrieval — the same ranking pipeline
// the chat path uses. This retrieval-only BFF route intentionally does not bump access counters
// because it has no downstream assistant-use signal.
async function retrieveConversationMemory(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[],
  input: ContextInput,
  correlationId: string | undefined,
): Promise<ReturnType<typeof retrieveMemoryContext>> {
  const port = vaultAsQueryPort(vault, correlationId);
  const nowMs = Date.now();
  if (input.budgetTokens === 0) return retrieveMemoryWithZeroBudget(deps, port, scopes, nowMs);
  const semanticGate = semanticRetrievalGateForText(
    deps,
    input.queryText,
    memoryCapturePolicyForDeps(deps),
  );
  const signals = await buildConversationRetrievalSignals(
    deps,
    vault,
    input.queryText,
    scopes,
    nowMs,
    semanticGate,
  );
  const result = retrieveMemoryContext(
    buildRetrievalRequest(scopes, input, Date.now(), signals, conversationFusionMode(deps)),
    port,
  );
  return result;
}

export async function handleMemoryRetrieveContext(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const vault = memoryOffRefusal(deps, ctx.correlationId) ?? resolveVault(deps);
  if (isRouteResult(vault)) return vault;
  const outcome = await readJsonBody(ctx.req, ctx.correlationId);
  if (outcome.kind === "rejected") return outcome.response;
  const body = outcome.value;
  const input = parseContextInput(body);
  if (isRouteResult(input)) return input;

  const context = resolveConversationMemoryContext(deps, input.projectPath, input.chatId);
  if (isRouteResult(context)) return context;
  const scopes = conversationMemoryScopes(context);
  const result = await retrieveConversationMemory(deps, vault, scopes, input, ctx.correlationId);
  const settledOff = memoryOffRefusal(deps, ctx.correlationId);
  if (settledOff !== undefined) return settledOff;
  if (result.included.length > 0) {
    const event: MemoryAuditEvent = {
      schemaVersion: "1",
      kind: "memory:retrieved",
      eventId: randomUUID(),
      occurredAt: Date.now(),
      initiatorSurface: "conversation-center",
      summary:
        result.included.length === 1
          ? "Retrieved 1 memory for the conversation memory API."
          : `Retrieved ${String(result.included.length)} memories for the conversation memory API.`,
      scopes,
      matchedMemoryIds: result.included.map((item) => item.memoryId),
    };
    recordMemoryAudit(
      {
        evidenceStore: deps.evidenceStore,
        redactString: currentAuditRedactString(deps),
        ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics }),
      },
      event,
    );
  }
  // Redact the entire envelope (contextBlock.text, memory excerpts, inclusion reasons).
  // We deliberately do NOT echo `result.request` back: it carries no fresh info beyond what
  // the caller posted and bloats the wire payload.
  return {
    status: 200,
    body: deps.redactor({
      contextBlock: result.contextBlock,
      included: result.included,
      omitted: result.omitted,
      budget: result.budget,
    }),
  };
}

// ─── /api/memory/capture-from-conversation ────────────────────────────────────

interface CaptureInputContext {
  readonly projectPath: string;
  readonly chatId: string;
}

function optionalId(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseCaptureContext(raw: unknown): CaptureInputContext | RouteResult {
  if (!isRecord(raw)) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "context must be an object with projectPath and chatId."),
    };
  }
  const projectPath = optionalId(raw, "projectPath");
  const chatId = optionalId(raw, "chatId");
  if (projectPath === undefined || chatId === undefined) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "context.projectPath and context.chatId are required."),
    };
  }
  return {
    projectPath,
    chatId,
  };
}

interface CaptureInput {
  readonly text: string;
  readonly context: CaptureInputContext;
}

function parseCaptureInput(raw: Record<string, unknown>): CaptureInput | RouteResult {
  const text = typeof raw.text === "string" ? raw.text : "";
  if (text.trim().length === 0) {
    return { status: 400, body: errorBody("BAD_REQUEST", "text must be a non-empty string.") };
  }
  const context = parseCaptureContext(raw.context);
  if (isRouteResult(context)) return context;
  return {
    text,
    context,
  };
}

function buildCaptureContext(input: ConversationMemoryRuntimeContext): CaptureContext {
  // exactOptionalPropertyTypes — only set fields when present.
  return {
    userId: input.userId,
    sourceSurface: input.sourceSurface,
    nowMs: Date.now(),
    newMemoryId: () => randomUUID() as MemoryId,
    newProposalId: () => randomUUID() as MemoryProposalId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    conversationId: input.conversationId,
  };
}

export async function handleMemoryCaptureFromConversation(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const vault = resolveVault(deps);
  if (isRouteResult(vault)) return vault;
  const outcome = await readJsonBody(ctx.req, ctx.correlationId);
  if (outcome.kind === "rejected") return outcome.response;
  const memoryOff = memoryOffRefusal(deps, ctx.correlationId);
  if (memoryOff !== undefined) return memoryOff;
  const body = outcome.value;
  const input = parseCaptureInput(body);
  if (isRouteResult(input)) return input;
  const runtimeContext = resolveConversationMemoryContext(
    deps,
    input.context.projectPath,
    input.context.chatId,
  );
  if (isRouteResult(runtimeContext)) return runtimeContext;
  const captureContext = buildCaptureContext(runtimeContext);
  const outcomes: readonly CaptureOutcome[] = extractCandidatesFromUserText(
    input.text,
    captureContext,
    memoryCapturePolicyForDeps(deps, { resolver: createMemoryTargetResolver(vault) }),
  );
  const persisted = persistCandidateOutcomes(
    deps,
    vault,
    outcomes,
    conversationMemoryScopes(runtimeContext),
    ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
  );
  // Best-effort embed-on-capture, as on every other capture path: without its vector a stored fact
  // is found only by a question that repeats its words. Swallowed on failure or without a model.
  await Promise.all(
    persisted.inserted.map((memory) => embedAndStoreMemory(deps, vault, memory.id, memory.body)),
  );
  // Redact every outcome (proposal bodies may carry user text that needs scrubbing).
  return {
    status: 200,
    body: { outcomes: persisted.outcomes.map((outcome) => deps.redactor(outcome)) },
  };
}

interface PersistedCaptureOutcomes {
  readonly outcomes: readonly PersistedCaptureOutcome[];
  // The memories this request stored for the first time.
  readonly inserted: readonly MemoryRecord[];
}

function persistCandidateOutcomes(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  outcomes: readonly CaptureOutcome[],
  scopes: readonly MemoryScope[],
  correlationId: string,
): PersistedCaptureOutcomes {
  const mode = resolvePersistedMemoryAutonomyMode(deps);
  const inserted: MemoryRecord[] = [];
  const persisted = outcomes.map((outcome) =>
    persistCandidateOutcome(deps, vault, { mode, correlationId, inserted, scopes }, outcome),
  );
  return { outcomes: persisted, inserted };
}

interface DirectCaptureDecision {
  readonly mode: CodingWorkbenchMode;
  readonly correlationId: string;
  readonly inserted: MemoryRecord[];
  readonly scopes: readonly MemoryScope[];
}

function refuseDirectCapture(
  deps: UiHandlerDeps,
  { mode, scopes, correlationId }: DirectCaptureDecision,
  sourceKind: MemoryRecord["provenance"]["sourceKind"],
  reason: RejectionReason,
): PersistedCaptureOutcome {
  recordRefusedCaptureDecision(
    deps,
    { mode, surface: "desktop", scopes, sourceKind, reason },
    correlationId,
  );
  return { kind: "rejected", reason };
}

function persistCandidateOutcome(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  decision: DirectCaptureDecision,
  outcome: CaptureOutcome,
): PersistedCaptureOutcome {
  const { mode, correlationId } = decision;
  if (outcome.kind === "rejected") {
    const { reason, statement } = outcome;
    const sourceKind = statement === "remember" ? "explicit-user-instruction" : "system-default";
    return refuseDirectCapture(deps, decision, sourceKind, reason);
  }
  if (outcome.kind !== "candidate") return outcome;
  const { proposalId, provenance } = outcome.proposal;
  const record = buildMemoryRecordFromProposal(proposalId as unknown as MemoryId, outcome);
  const admission = admitFreshMemoryCapture(deps, mode, outcome, record, true);
  if (admission.kind === "rejected") {
    return refuseDirectCapture(deps, decision, provenance.sourceKind, admission.reason);
  }
  const explicitStatement = provenance.sourceKind === "explicit-user-instruction";
  if (isSuppressedByForgetTombstone(vault, record, { explicitStatement })) {
    return { kind: "rejected", reason: FORGOTTEN_MEMORY_SUPPRESSION_REASON };
  }
  const persisted = persistCapturedMemory(vault, admission.record, true);
  if (persisted.memory.status !== "accepted")
    return { kind: "rejected", reason: "capture-already-settled" };
  if (persisted.inserted) {
    decision.inserted.push(persisted.memory);
    recordAutoAcceptedMemoryCaptureDecision(deps, mode, "desktop", persisted.memory, correlationId);
  }
  return {
    ...outcome,
    proposal: {
      ...outcome.proposal,
      proposalId: persisted.memory.id as unknown as MemoryProposalId,
    },
    requiresApproval: false,
    status: "accepted",
  };
}

type PersistedCaptureOutcome = ConversationMemoryCaptureOutcomeWire;
