"use client";

import { fetchChats } from "@/lib/api";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import type { Chat, ChatMessage } from "@/lib/types";
import { restoredTurnSnapshot } from "./restored-turn-observation";

/**
 * Optional enrichment for Stop, failed sends and large histories. The session reads and
 * settles the canonical transcript independently, including while this module is unreachable.
 */

export interface SettledStopTurn {
  readonly message: ChatMessage;
  readonly persisted: readonly ChatMessage[];
}

/**
 * After a Stop that found no worker of this window, the saved turn may already be decided
 * elsewhere. Only a saved "cancelled" confirms the Stop (`undefined`); "unconfirmed" when the turn
 * still waits or cannot be read.
 */
export async function readSettledStopTurn(
  chat: Chat | undefined,
  chatId: string,
  canonicalTurnRef: string,
  correlationId?: string,
): Promise<SettledStopTurn | "unconfirmed" | undefined> {
  if (chat?.id !== chatId) return undefined;
  try {
    const snapshot = await restoredTurnSnapshot(chat, canonicalTurnRef, AbortSignal.timeout(5000));
    const { message, persisted } = snapshot ?? {};
    return settledOutcome(message, persisted);
  } catch (error) {
    reportClientDiagnostic("Chat settled turn read after Stop failed.", {
      kind: "other",
      correlationId: correlationIdOf(error) ?? correlationId,
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    return "unconfirmed";
  }
}

function settledOutcome(
  message: ChatMessage | undefined,
  persisted: readonly ChatMessage[] | undefined,
): SettledStopTurn | "unconfirmed" | undefined {
  if (message?.turnState === "cancelled") return undefined;
  // A turn that still waits has no persisted answer.
  if (message === undefined || persisted === undefined) return "unconfirmed";
  return { message, persisted };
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

// A refused turn may have a newer draft in another window. While its scope refresh runs,
// release only the provisional edit over an empty saved base so that revision can arrive.
function releaseProvisionalDraft(session: UnsentDraftSession): void {
  if (!session.draftIsCurrent()) return;
  const entry = session.draftEntry();
  if (!entry.pending && entry.base?.text === "") session.clearDraftState();
}

/** Refresh a refused scope while its original chat still owns this send. */
export async function refreshRefusedScope(
  input: UnsentDraftInput,
  session: UnsentDraftSession,
): Promise<void> {
  releaseProvisionalDraft(session);
  const refreshingChat = session.activeChat();
  const refreshed = await refreshScopeRefusedChat(input, input.correlationId);
  if (refreshed !== undefined && session.owns() && session.activeChat() === refreshingChat)
    session.upsert(refreshed);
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
