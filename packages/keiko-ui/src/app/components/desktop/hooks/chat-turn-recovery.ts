"use client";

import { fetchChatMessages, fetchChats, type createDesktopChat } from "@/lib/api";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { bffRequestErrorKind } from "@/lib/http";
import type { Chat, ChatMessage } from "@/lib/types";
import { restoredTurnSnapshot } from "./useRestoredToolTurn";

/**
 * Recovery that runs only after a Stop, a failed send, a turn commit or a large chat creation has settled. They load with
 * that work (`useChatSession` imports this module lazily) so they stay out of the first-load shell.
 */

export interface SettledStopTurn {
  readonly message: ChatMessage;
  readonly persisted: readonly ChatMessage[];
}

/** After a Stop that found no running worker, the saved turn may already be decided elsewhere. */
export async function readSettledStopTurn(
  chat: Chat | undefined,
  chatId: string,
  canonicalTurnRef: string,
): Promise<SettledStopTurn | undefined> {
  if (chat?.id !== chatId) return undefined;
  try {
    const snapshot = await restoredTurnSnapshot(chat, canonicalTurnRef, AbortSignal.timeout(5000));
    const { message, persisted } = snapshot ?? {};
    return message === undefined || persisted === undefined || message.turnState === "cancelled"
      ? undefined
      : { message, persisted };
  } catch (error) {
    reportClientDiagnostic("Chat settled turn read after Stop failed.", {
      kind: "other",
      correlationId: correlationIdOf(error),
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    return undefined;
  }
}

/** The failed send whose typed draft may return to the composer. */
export interface UnsentDraftInput {
  readonly recoverable: boolean;
  readonly scopeRefusal: boolean;
  readonly correlationId: string;
  readonly chatId: string;
  readonly projectPath: string;
  readonly text: string;
}

/** Live reads and writes of the session that owns the failed send. */
export interface UnsentDraftSession {
  readonly owns: () => boolean;
  readonly draftEntry: () => {
    readonly pending: boolean;
    readonly base?: { readonly text: string } | undefined;
  };
  readonly clearDraftState: () => void;
  readonly activeChat: () => Chat | undefined;
  readonly draftIsCurrent: () => boolean;
  readonly restore: (text: string) => void;
  readonly upsert: (chat: Chat) => void;
}

type DraftRecoveryActivity = "restored" | "skipped-owner" | "skipped-draft" | "skipped-unproven";

function reportDraftRecovery(input: UnsentDraftInput, activity: DraftRecoveryActivity): void {
  const prefix = input.scopeRefusal ? "scope-refusal" : "send-failure";
  reportClientDiagnostic(
    input.scopeRefusal
      ? "Keiko scope-refused composer recovery."
      : "Keiko failed composer recovery.",
    { correlationId: input.correlationId, composerActivity: `${prefix}-${activity}` },
  );
}

// A refused turn may have a newer draft in another window. While its scope refresh runs,
// release only the provisional edit over an empty saved base so that revision can arrive.
function releaseProvisionalDraft(input: UnsentDraftInput, session: UnsentDraftSession): void {
  if (!input.scopeRefusal || !session.draftIsCurrent()) return;
  const entry = session.draftEntry();
  if (!entry.pending && entry.base?.text === "") session.clearDraftState();
}

/** Returns a failed send's typed text to the composer while its session still owns that send. */
export async function recoverUnsentDraft(
  input: UnsentDraftInput,
  session: UnsentDraftSession,
): Promise<void> {
  if (!session.owns()) return reportDraftRecovery(input, "skipped-owner");
  if (!input.recoverable) return reportDraftRecovery(input, "skipped-unproven");
  releaseProvisionalDraft(input, session);
  const refreshingChat = session.activeChat();
  const refreshed = input.scopeRefusal
    ? await refreshScopeRefusedChat(input, input.correlationId)
    : undefined;
  if (!session.owns()) return reportDraftRecovery(input, "skipped-owner");
  if (refreshed !== undefined && session.activeChat() === refreshingChat) session.upsert(refreshed);
  if (!session.draftIsCurrent()) return reportDraftRecovery(input, "skipped-draft");
  session.restore(input.text);
  reportDraftRecovery(input, "restored");
}

/** Re-reads the refused chat so the composer shows the scope the server holds now. */
async function refreshScopeRefusedChat(
  input: { readonly chatId: string; readonly projectPath: string },
  correlationId: string,
): Promise<Chat | undefined> {
  try {
    const payload = await fetchChats(input.projectPath, correlationId, input.chatId);
    return payload.chats.find((chat) => chat.id === input.chatId);
  } catch (error) {
    reportClientDiagnostic("Scope-refused chat refresh failed.", {
      correlationId,
      kind: "other",
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    return undefined;
  }
}

type ChatMessagesPayload = Awaited<ReturnType<typeof fetchChatMessages>>;

/** The turn a post-commit transcript read settles: a completed answer or an uncertain question. */
export type TranscriptTurn =
  | {
      readonly kind: "completed";
      readonly assistantId: string;
      readonly optimisticId?: string;
      readonly draftRevision?: number | undefined;
    }
  | {
      readonly kind: "uncertain";
      readonly optimisticId: string;
      readonly reference: string;
      readonly draftRevision: number | undefined;
    };

export interface TranscriptSource {
  readonly controller: AbortController;
  readonly chatId: string;
  readonly projectPath: string;
  readonly turn: TranscriptTurn;
}

/** The session's canonical reconciliation read, which waits for an admitted turn to settle. */
export type CanonicalReconciliation = (input: {
  readonly chatId: string;
  readonly projectPath: string;
  readonly canonicalTurnRef: string;
  readonly signal: AbortSignal;
  readonly waitForTerminal: boolean;
  readonly current: () => boolean;
}) => Promise<ChatMessagesPayload>;

function excludedTranscriptRows(turn: TranscriptTurn, revision: number): string[] {
  if (turn.kind === "uncertain" && turn.draftRevision !== revision) return [];
  return turn.optimisticId === undefined ? [] : [turn.optimisticId];
}

function transcriptDecision(
  turn: TranscriptTurn,
  messages: readonly ChatMessage[],
  session: TranscriptSession,
): "wait" | "confirmed" | "unanswered" {
  if (turn.kind === "completed") {
    return messages.some((row) => row.role === "assistant" && row.id === turn.assistantId)
      ? "confirmed"
      : "wait";
  }
  const { user, answered } = session.canonicalTurn(turn.reference);
  if (user?.turnState === "pending") return "wait";
  return user?.turnState === "completed" || answered ? "confirmed" : "unanswered";
}

export function transcriptPayload(
  read: TranscriptSource,
  current: () => boolean,
  reconcile: CanonicalReconciliation,
): Promise<ChatMessagesPayload> {
  if (read.turn.kind === "completed")
    return fetchChatMessages(read.chatId, read.projectPath, read.controller.signal);
  return reconcile({
    chatId: read.chatId,
    projectPath: read.projectPath,
    current,
    canonicalTurnRef: read.turn.reference,
    waitForTerminal: true,
    signal: read.controller.signal,
  });
}

type CreatedChat = Awaited<ReturnType<typeof createDesktopChat>>;

/** The project history load a creation joined or started, with its mutation-tracking catalog. */
export interface CreatedHistoryLoad {
  readonly promise: Promise<{ readonly chats: readonly Chat[] }>;
  readonly correlationId: string;
  readonly joined: boolean;
  readonly catalog: {
    readonly reconcile: (snapshot: readonly Chat[]) => Chat[];
    readonly close: () => void;
  };
  readonly complete: (snapshot: readonly Chat[]) => CreatedChat & { removed: boolean };
  readonly fallback: () => readonly Chat[];
  readonly notifyDeleted: (chatId: string) => void;
}

/** Settles the created chat's place in its project history once the joined load finishes. */
export async function completeCreatedHistory(
  created: CreatedChat,
  load: CreatedHistoryLoad,
): Promise<CreatedChat & { readonly removed?: boolean }> {
  const { catalog } = load;
  const { complete } = load;
  let fresh: readonly Chat[] | undefined;
  try {
    const history = await load.promise;
    if (history.chats.some((chat) => chat.id === created.chat.id)) return complete(history.chats);
    // Only a load already running at creation can predate the new chat. A fresh walk
    // may race a deletion in another tab, so let an exact lookup decide membership.
    if (load.joined) return complete([...history.chats, created.chat]);
    fresh = history.chats;
    const lookup = await fetchChats(created.project.path, load.correlationId, created.chat.id);
    const found = lookup.chats.find((row) => row.id === created.chat.id);
    if (found !== undefined) return complete([...fresh, found]);
    load.notifyDeleted(created.chat.id);
    return complete(fresh);
  } catch (error) {
    // A disconnected refresh must not turn a committed creation into a failed create request.
    reportClientDiagnostic("Chat history refresh after creation failed.", {
      kind: "other",
      correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    if (fresh === undefined) return complete(load.fallback());
    // The full read succeeded. An unavailable ID lookup cannot override its absence.
    const chats = catalog.reconcile(fresh).filter((row) => row.id !== created.chat.id);
    return { ...created, chats, removed: true };
  } finally {
    catalog.close();
  }
}

/** The session writes a settled transcript read may make. */
export interface TranscriptSession {
  readonly draftRevision: () => number;
  /** The exact canonical rows of a turn reference in the read transcript. */
  readonly canonicalTurn: (reference: string) => {
    readonly user: ChatMessage | undefined;
    readonly answered: boolean;
  };
  readonly confirmDraft: () => void;
  readonly clearSubmittedDraft: () => void;
  readonly completeUncertain: () => void;
  readonly commit: (excluded: readonly string[], restored: boolean) => void;
}

/** Applies a post-commit read once it decides the turn; a still-pending turn waits for the next. */
export function settleTranscript(
  turn: TranscriptTurn,
  messages: readonly ChatMessage[],
  session: TranscriptSession,
): void {
  const revision = session.draftRevision();
  const decision = transcriptDecision(turn, messages, session);
  if (decision === "wait") return;
  if (turn.draftRevision === revision) {
    if (decision === "confirmed") session.confirmDraft();
    else session.clearSubmittedDraft();
  }
  if (decision === "confirmed" && turn.kind === "uncertain") session.completeUncertain();
  const restored = turn.draftRevision === revision && session.draftRevision() !== revision;
  session.commit(excludedTranscriptRows(turn, revision), restored);
}
