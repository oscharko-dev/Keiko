// A person's explicit memory statements in a chat. They need no model and no approval, so they act
// at once in every mode (ADR-0146 D4b). Everything destructive goes through the one forget
// implementation in memory-handlers.ts.

import { liveCodingSessionKeeps } from "./memory-live-coding-session.js";
import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";
import type {
  ConversationMemoryActionWire,
  ConversationMemoryCaptureSurfaceWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { MemoryId, MemoryRecord, MemoryScope } from "@oscharko-dev/keiko-contracts/memory";
import {
  factReplacedByStatement,
  forgetsOnlyIfStored,
  isForgettableStatement,
  type CaptureOutcome,
} from "@oscharko-dev/keiko-memory-capture";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";

import type { UiHandlerDeps } from "./deps.js";
import type { PreviousUserStatement } from "./store/chatMemoryLearning.js";
import {
  confirmRestatedMemory,
  persistCapturedMemory,
  type PersistedCapturedMemory,
} from "./memory-capture-persistence.js";
import {
  admitFreshMemoryCapture,
  FORGOTTEN_MEMORY_SUPPRESSION_REASON,
  resolveMemoryCaptureAutonomyMode,
} from "./memory-capture-policy.js";
import {
  recordAutoAcceptedMemoryCaptureDecision,
  recordRefusedCaptureDecision,
} from "./memory-capture-audit.js";
import { acceptedMemoryAction, buildMemoryRecordFromProposal } from "./memory-record-builders.js";
import { isSuppressedByForgetTombstone } from "./memory-suppression.js";
import {
  embedAndStoreMemory,
  insertSalienceMemoryWithNoveltyGate,
  type NoveltyInsertOutcome,
  type NoveltyInsertOptions,
} from "./memory-embedding.js";
import {
  CHAT_FORGET_SURFACE,
  logExplicitMemoryForget,
  logExplicitMemoryRemember,
} from "./memory-explicit-statement-log.js";
import { forgetMemoryFromStatement, forgetStatementNotLearned } from "./memory-handlers.js";
import { applyLearnedSupersession } from "./memory-learned-facts.js";

type RejectedCaptureOutcome = Extract<CaptureOutcome, { readonly kind: "rejected" }>;

export interface ExplicitStatementContext {
  readonly scopes: readonly MemoryScope[];
  readonly previousStatement: () => string | undefined;
  readonly correlationId: string;
}

type ExplicitStatementPersistence =
  | {
      readonly kind: "persisted";
      readonly persisted: PersistedCapturedMemory;
      readonly confirmed: boolean;
    }
  | Extract<NoveltyInsertOutcome, { readonly kind: "disabled" | "suppressed" }>;

// The person's message before this one. The list holds this turn's own message already when the
// caller admitted it first, so a same-text newest row is skipped.
function previousUserMessage(
  deps: UiHandlerDeps,
  content: string,
  conversationId: string,
): PreviousUserStatement | undefined {
  if (deps.store.memoryLearning !== undefined) {
    return deps.store.memoryLearning.readPreviousUserMessage(conversationId, content);
  }
  const messages = deps.store.listMessages(conversationId).filter((m) => m.role === "user");
  const newest = messages.at(-1);
  return newest?.content === content ? messages.at(-2) : newest;
}

// Resolve timestamp, source id and fallback text from one snapshot. The reader belongs to this
// capture decision only; a later decision gets a new reader after any intervening edit or deletion.
export function previousUserMessageReader(
  deps: UiHandlerDeps,
  content: string,
  conversationId: string,
): () => PreviousUserStatement | undefined {
  let resolved = false;
  let previous: PreviousUserStatement | undefined;
  return () => {
    if (!resolved) {
      previous = previousUserMessage(deps, content, conversationId);
      resolved = true;
    }
    return previous;
  };
}

function statementRefused(reason: string): ConversationMemoryActionWire {
  return { kind: "rejected", reason, explicitStatement: true };
}

function forgotAction(
  memoryId: string,
  held: ReturnType<typeof liveCodingSessionKeeps> = {},
): ConversationMemoryActionWire {
  return { kind: "forget", memoryId, requiresConfirmation: false, forgotten: true, ...held };
}

export function forgetActionFromOutcome(
  outcome: Extract<CaptureOutcome, { readonly kind: "forget" }>,
  deps: UiHandlerDeps,
  correlationId: string,
): ConversationMemoryActionWire | null {
  if (deps.memoryVault === undefined) return null;
  const { memoryId } = outcome.operation;
  // The forget leaves its own line on the Activity Log.
  const result = forgetMemoryFromStatement(deps, deps.memoryVault, memoryId, correlationId);
  if (typeof result === "string") return statementRefused("forget-not-applied");
  // Every version the forget removed: a live run may hold an older one, not only the chosen record.
  return forgotAction(String(memoryId), liveCodingSessionKeeps(deps, result.forgotten.map(String)));
}

// A forget that acts only on a memory it names leaves no outcome when nothing matched; the turn is
// an ordinary request, and the line keeps it reconstructable that the person asked to forget.
export function recordForgetNotStored(
  content: string,
  outcomes: readonly CaptureOutcome[],
  correlationId: string,
): void {
  if (outcomes.length === 0 && forgetsOnlyIfStored(content)) {
    logExplicitMemoryForget("not-stored", correlationId, CHAT_FORGET_SURFACE);
  }
}

// "Vergiss das" with no memory it could mean: the statement before it, which nothing was stored from.
// Without one there is nothing to refer to, and the person is asked.
async function forgetPreviousStatement(
  deps: UiHandlerDeps,
  statement: ExplicitStatementContext,
): Promise<ConversationMemoryActionWire> {
  const { correlationId } = statement;
  const body = statement.previousStatement();
  if (body === undefined || deps.memoryVault === undefined || !isForgettableStatement(body)) {
    logExplicitMemoryForget("ambiguous", correlationId, CHAT_FORGET_SURFACE);
    return statementRefused("ambiguous-forget");
  }
  const result = await forgetStatementNotLearned(
    deps,
    deps.memoryVault,
    body,
    statement.scopes,
    correlationId,
  );
  return result === "forgotten"
    ? forgotAction(correlationId)
    : statementRefused("forget-not-applied");
}

function logRefusedStatement(outcome: RejectedCaptureOutcome, correlationId: string): void {
  if (outcome.statement === "forget") {
    logExplicitMemoryForget(
      outcome.reason === "ambiguous-forget" ? "ambiguous" : "refused",
      correlationId,
      CHAT_FORGET_SURFACE,
    );
  } else if (outcome.statement === "remember") {
    logExplicitMemoryRemember("refused", correlationId);
  }
}

// A person's own statement gets its answer in the chat. A refusal of what was only learned, or of
// an ordinary message, stays out of it.
export async function rejectedActionFromOutcome(
  outcome: RejectedCaptureOutcome,
  deps: UiHandlerDeps,
  statement: ExplicitStatementContext,
): Promise<ConversationMemoryActionWire> {
  if (outcome.reason === "forget-reference-unresolved") {
    return forgetPreviousStatement(deps, statement);
  }
  logRefusedStatement(outcome, statement.correlationId);
  return outcome.statement === undefined || outcome.statement === "ambient"
    ? { kind: "rejected", reason: outcome.reason }
    : statementRefused(outcome.reason);
}

// A candidate the capture pipeline accepted and the server then refuses.
function refusedCandidateAction(
  reason: string,
  explicit: boolean,
  correlationId: string,
): ConversationMemoryActionWire {
  if (!explicit) return { kind: "rejected", reason };
  logExplicitMemoryRemember("refused", correlationId);
  return statementRefused(reason);
}

// A newer clear statement wins over what Keiko learned earlier (#4212). Only a learned fact, marked by
// its evidence, gives way: what the person stated clearly before stays until they change it clearly.
function replacementOptions(
  vault: MemoryVaultStore,
  candidate: MemoryRecord,
): NoveltyInsertOptions {
  const learned = vault
    .listMemoriesByScope(candidate.scope, { status: ["accepted"] })
    .filter((record) => record.provenance.evidenceSpan !== undefined);
  const replaced = factReplacedByStatement(
    candidate.body,
    learned.map((record) => ({ id: record.id, body: record.body })),
  );
  if (replaced === null) return {};
  const replaces = replaced.id as MemoryId;
  const seen = learned.find((record) => record.id === replaces);
  // The novelty gate awaits an embedding before the write. A fact changed meanwhile is no longer the
  // one compared, so the clear statement is stored beside it and replaces nothing.
  return {
    replaces,
    insert: (record): MemoryRecord => {
      const current = vault.getMemory(replaces);
      const unchanged = current?.status === seen?.status && current?.updatedAt === seen?.updatedAt;
      return applyLearnedSupersession(vault, record, replaces, unchanged ? seen : undefined).record;
    },
  };
}

async function storeUnlessKnownParaphrase(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  candidate: MemoryRecord,
): Promise<ExplicitStatementPersistence> {
  const outcome = await insertSalienceMemoryWithNoveltyGate(deps, vault, candidate, {
    ...replacementOptions(vault, candidate),
    explicitStatement: true,
  });
  if (outcome.kind === "disabled" || outcome.kind === "suppressed") return outcome;
  if (outcome.kind === "inserted") {
    return {
      kind: "persisted",
      persisted: { memory: outcome.record, inserted: true },
      confirmed: false,
    };
  }
  if (outcome.kind === "unconfirmed" || outcome.kind === "stale")
    throw new Error("A statement is never held for confirmation or restated against a snapshot.");
  const existing = vault.getMemory(outcome.mergedInto);
  if (existing === undefined) throw new Error("Merged memory disappeared during capture.");
  return {
    kind: "persisted",
    // The novelty gate has already recorded this confirmation on the merge.
    persisted: { memory: existing, inserted: false },
    confirmed: true,
  };
}

function rememberOutcome(
  result: ExplicitStatementPersistence,
): "stored" | "confirmed" | "suppressed" | "memory-off" {
  if (result.kind === "disabled") return "memory-off";
  if (result.kind === "suppressed") return "suppressed";
  return result.confirmed ? "confirmed" : "stored";
}

// A statement said twice is one memory with a recorded confirmation: in the same words without an
// embedder, as a paraphrase with one. A replay of the same turn changes nothing.
async function persistExplicitStatement(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  candidate: MemoryRecord,
  canonicalCapture: boolean,
  correlationId: string,
): Promise<ExplicitStatementPersistence> {
  const previousTurn = canonicalCapture ? vault.getMemory(candidate.id) : undefined;
  if (previousTurn !== undefined) {
    logExplicitMemoryRemember("replayed", correlationId);
    return {
      kind: "persisted",
      // A replay may run a year later. Keep the original source-bound interval while the
      // canonical comparison still verifies body, scope, provenance and the remaining fields.
      persisted: persistCapturedMemory(
        vault,
        { ...candidate, validity: previousTurn.validity },
        true,
      ),
      confirmed: false,
    };
  }
  const restated = confirmRestatedMemory(vault, candidate);
  const result: ExplicitStatementPersistence =
    restated === undefined
      ? await storeUnlessKnownParaphrase(deps, vault, candidate)
      : { kind: "persisted", persisted: restated, confirmed: true };
  logExplicitMemoryRemember(rememberOutcome(result), correlationId);
  return result;
}

async function persistTurnCapture(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  record: MemoryRecord,
  explicit: boolean,
  canonicalCapture: boolean,
  correlationId: string,
): Promise<ExplicitStatementPersistence> {
  if (explicit)
    return persistExplicitStatement(deps, vault, record, canonicalCapture, correlationId);
  const persisted = persistCapturedMemory(vault, record, canonicalCapture);
  if (persisted.inserted) {
    await embedAndStoreMemory(deps, vault, persisted.memory.id, persisted.memory.body);
  }
  return { kind: "persisted", persisted, confirmed: false };
}

export async function candidateActionFromOutcome(
  outcome: Extract<CaptureOutcome, { readonly kind: "candidate" }>,
  deps: UiHandlerDeps,
  mode: CodingWorkbenchMode,
  surface: ConversationMemoryCaptureSurfaceWire,
  canonicalCapture: boolean,
  correlationId: string,
): Promise<ConversationMemoryActionWire | null> {
  const vault = deps.memoryVault;
  if (vault === undefined) return null;
  const { scope, provenance, proposalId } = outcome.proposal;
  const { sourceKind } = provenance;
  const explicit = sourceKind === "explicit-user-instruction";
  const record = buildMemoryRecordFromProposal(proposalId as unknown as MemoryId, outcome);
  const admission = admitFreshMemoryCapture(deps, mode, outcome, record, true);
  if (admission.kind === "rejected") {
    const { reason } = admission;
    recordRefusedCaptureDecision(
      deps,
      { mode, surface, reason, scopes: [scope], sourceKind },
      correlationId,
    );
    return refusedCandidateAction(reason, explicit, correlationId);
  }
  if (isSuppressedByForgetTombstone(vault, record, { explicitStatement: explicit })) {
    return refusedCandidateAction(FORGOTTEN_MEMORY_SUPPRESSION_REASON, explicit, correlationId);
  }
  const result = await persistTurnCapture(
    deps,
    vault,
    admission.record,
    explicit,
    canonicalCapture,
    correlationId,
  );
  if (result.kind !== "persisted") {
    return {
      kind: "rejected",
      reason: result.reason,
      ...(explicit ? { explicitStatement: true } : {}),
    };
  }
  const { memory, inserted } = result.persisted;
  // A replay can find an unused historical proposal under the same id. Never offer its body.
  if (memory.status !== "accepted") return null;
  if (inserted) recordAutoAcceptedMemoryCaptureDecision(deps, mode, surface, memory, correlationId);
  return acceptedMemoryAction(memory, explicit);
}

function asksToRemember(outcome: CaptureOutcome): boolean {
  if (outcome.kind === "rejected") return outcome.statement === "remember";
  return (
    outcome.kind === "candidate" &&
    outcome.proposal.provenance.sourceKind === "explicit-user-instruction"
  );
}

// Check remember admission before the model describes whether the request was kept.
export function aRememberStatementWasRefused(
  vault: MemoryVaultStore,
  deps: UiHandlerDeps,
  requestedMode: CodingWorkbenchMode | undefined,
  outcomes: readonly CaptureOutcome[],
): boolean {
  const statements = outcomes.filter(asksToRemember);
  if (statements.length === 0) return false;
  const mode = resolveMemoryCaptureAutonomyMode(deps, requestedMode);
  return !statements.some((outcome) => {
    if (outcome.kind !== "candidate") return false;
    const record = buildMemoryRecordFromProposal(
      outcome.proposal.proposalId as unknown as MemoryId,
      outcome,
    );
    return (
      admitFreshMemoryCapture(deps, mode, outcome, record, true).kind === "accepted" &&
      !isSuppressedByForgetTombstone(vault, record, { explicitStatement: true })
    );
  });
}
