// #4213: "Forget …" reaches what is still waiting to be learned. When the person asks Keiko to forget
// something that was not learned yet, nothing matched at that moment. A learning pass that later
// learns the earlier turns of the same Chat reaches the forget again, in Chat order, and applies it
// to the facts it has just learned from before it. A forget that refers to the previous message
// ("Vergiss das") left its forget record at message time, which keeps that message from being
// learned at all.

import { randomUUID } from "node:crypto";
import {
  explicitStatementKind,
  extractCandidatesFromUserText,
  isMemoryForgetReference,
} from "@oscharko-dev/keiko-memory-capture";
import type {
  MemoryId,
  MemoryProposalId,
  MemoryRecord,
  MemoryScope,
} from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";

import type { UiHandlerDeps } from "./deps.js";
import type {
  MemoryLearningPosition,
  PendingLearningErasure,
  PendingLearningMessage,
} from "./store/chatMemoryLearning.js";
import {
  conversationMemoryScopes,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import { memoryCapturePolicyForDeps } from "./memory-capture-policy.js";
import { forgetMemoryFromStatement } from "./memory-handlers.js";
import {
  createMemoryForgetResolver,
  createMemoryTargetResolver,
  forgetTargetNamesRecord,
} from "./memory-target-resolver.js";

export interface PendingForgetInput {
  /** The stored message the pass reached. */
  readonly statement: PendingLearningMessage;
  readonly context: ConversationMemoryRuntimeContext;
  readonly correlationId: string;
}

// Only what this Chat learned, after the forget was written, from its own messages before the
// forget: the facts that were still pending when the person asked. A fact that also rests on words
// from anywhere else, said again after the forget, stays.
function learnedWhilePending(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  id: MemoryId,
  input: PendingForgetInput,
): boolean {
  const record = vault.getMemory(id);
  const writtenAt = input.statement.position.timestamp;
  const sources = record?.provenance.sourceMessageIds ?? [];
  if (record === undefined || record.createdAt < writtenAt || sources.length === 0) return false;
  return sources.every((messageId) => {
    const source = deps.store.findMessageById(messageId);
    return (
      source?.chatId === input.context.conversationId &&
      source.id !== input.statement.id &&
      source.timestamp <= writtenAt
    );
  });
}

interface NamedForgetTarget {
  readonly target: string;
  readonly scope: MemoryScope;
}

// What a Forget statement names, read by the same capture policy the message-time path uses. A
// reference to the previous message ("Vergiss das") names nothing here: it left its own forget
// record when it was written.
function namedForgetTargets(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  content: string,
  context: ConversationMemoryRuntimeContext,
): readonly NamedForgetTarget[] {
  const targets: NamedForgetTarget[] = [];
  extractCandidatesFromUserText(
    content,
    {
      userId: context.userId,
      nowMs: Date.now(),
      newMemoryId: () => randomUUID() as MemoryId,
      newProposalId: () => randomUUID() as MemoryProposalId,
      workspaceId: context.workspaceId,
      projectId: context.projectId,
      conversationId: context.conversationId,
    },
    memoryCapturePolicyForDeps(deps, {
      resolver: createMemoryTargetResolver(vault),
      rememberScopeKind: "user",
      // Every pending fact the name matches is forgotten: the person asked for it while none of
      // them existed, so there was nothing to ask back about.
      forgetResolver: (target, scope) => {
        if (!isMemoryForgetReference(target)) targets.push({ target, scope });
        return [];
      },
    }),
  );
  return targets;
}

function pendingForgetTargets(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  input: PendingForgetInput,
): ReadonlySet<MemoryId> {
  const base = createMemoryForgetResolver(vault, {
    scopes: conversationMemoryScopes(input.context),
    conversationId: input.context.conversationId,
    lastTurnStartedAt: () => undefined,
    previousMessageId: () => undefined,
    previousStatement: () => undefined,
  });
  const matched = new Set<MemoryId>();
  const named = namedForgetTargets(deps, vault, input.statement.content, input.context);
  for (const { target, scope } of named) {
    for (const id of base(target, scope)) {
      if (learnedWhilePending(deps, vault, id, input)) matched.add(id);
    }
  }
  return matched;
}

/**
 * Applies a forget the pass reached to the facts learned from before it while they were pending.
 * Returns undefined for a message that is no forget, otherwise the number of deletions and
 * whether one could not complete because of an audit or storage failure.
 */
export function replayPendingForget(
  deps: UiHandlerDeps,
  input: PendingForgetInput,
): { readonly forgotten: number; readonly failed: boolean } | undefined {
  const vault = deps.memoryVault;
  if (vault === undefined || explicitStatementKind(input.statement.content) !== "forget") {
    return undefined;
  }
  let forgotten = 0;
  let failed = false;
  for (const id of pendingForgetTargets(deps, vault, input)) {
    const result = forgetMemoryFromStatement(deps, vault, id, input.correlationId);
    if (typeof result !== "string") forgotten += 1;
    if (result === "failed") failed = true;
  }
  return { forgotten, failed };
}

// More Forget statements than this waiting in one Chat refuse every fact of the turn, rather than
// store one that an unread Forget may name.
const MAX_PENDING_ERASURES = 256;

export interface LaterErasureInput {
  readonly context: ConversationMemoryRuntimeContext;
  /** The pending turn being learned. */
  readonly position: MemoryLearningPosition;
}

/**
 * Whether a Forget the person wrote after this pending turn, in the same Chat and still waiting,
 * names a fact learned from it. Read when the fact would be stored, so a fact the person asked to
 * forget before it existed is never stored and never shown on its way to being erased (#4698).
 */
export function erasedByLaterForget(
  deps: UiHandlerDeps,
  input: LaterErasureInput,
): (record: MemoryRecord) => boolean {
  // Recheck the revision at every write boundary, including after an asynchronous embedding.
  // Read the bounded page again only after a change. Never keep it past this turn.
  let revision: string | undefined;
  let rows: readonly PendingLearningErasure[] = [];
  const parsed = new Map<string, readonly NamedForgetTarget[]>();
  const targetsOf = (
    vault: MemoryVaultStore,
    row: PendingLearningErasure,
  ): readonly NamedForgetTarget[] => {
    let targets = parsed.get(row.id);
    if (targets === undefined) {
      targets = namedForgetTargets(deps, vault, row.content, input.context);
      parsed.set(row.id, targets);
    }
    return targets;
  };
  return (record) => {
    const store = deps.store.memoryLearning;
    const vault = deps.memoryVault;
    if (store === undefined || vault === undefined) return false;
    const current = store.learningRevision();
    if (revision !== current) {
      rows = store.listPendingErasures(
        input.context.conversationId,
        input.position,
        MAX_PENDING_ERASURES + 1,
      );
      parsed.clear();
      revision = current;
    }
    if (rows.length > MAX_PENDING_ERASURES) return true;
    return rows.some((row) =>
      targetsOf(vault, row).some(({ target }) => forgetTargetNamesRecord(target, record)),
    );
  };
}
