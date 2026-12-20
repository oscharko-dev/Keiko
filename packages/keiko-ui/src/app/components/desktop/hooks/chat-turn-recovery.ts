"use client";

import { fetchChats } from "@/lib/api";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import type { Chat, ChatMessage } from "@/lib/types";
import { restoredTurnSnapshot } from "./useRestoredToolTurn";

/**
 * Optional enrichment for Stop, failed sends and large histories. The session reads and
 * settles the canonical transcript independently, including while this module is unreachable.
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

/** A new history walk can race a deletion. Only an exact lookup can restore an absent chat. */
export async function lookupCreatedChat(
  chat: Chat,
  correlationId: string,
): Promise<Chat | undefined> {
  const { chats } = await fetchChats(chat.projectPath, correlationId, chat.id);
  return chats.find((row) => row.id === chat.id);
}
