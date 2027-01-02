// The observation of a turn that was still running when its chat was opened again. Loaded when a chat
// holds such a turn, never with the first page (`check:editor-bundle-size`).
import { fetchChatMessages } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import type { Chat, ChatMessage } from "@/lib/types";
import { restoredTurnPollDelayMs } from "./abortable-sleep";

export { restoredTurnPollDelayMs } from "./abortable-sleep";

export type PublishRestoredTurn = (
  message: ChatMessage,
  persisted?: readonly ChatMessage[],
) => void;

interface RestoredTurnSnapshot {
  readonly message: ChatMessage;
  readonly persisted?: readonly ChatMessage[];
}
export async function restoredTurnSnapshot(
  chat: Chat,
  reference: string,
  signal: AbortSignal,
): Promise<RestoredTurnSnapshot | undefined> {
  const owns = (entry: ChatMessage): boolean =>
    entry.chatId === chat.id && entry.canonicalTurnRef === reference;
  const recent = await fetchChatMessages(chat.id, chat.projectPath, signal, 8);
  let message = recent.messages.find((entry) => owns(entry) && entry.role === "user");
  let full: Awaited<ReturnType<typeof fetchChatMessages>> | undefined;
  if (message === undefined) {
    full = await fetchChatMessages(chat.id, chat.projectPath, signal);
    message = full.messages.find((entry) => owns(entry) && entry.role === "user");
  }
  if (message === undefined) return undefined;
  if (message.turnState === "pending") return { message };
  full ??= await fetchChatMessages(chat.id, chat.projectPath, signal);
  const canonical = full.messages.find((entry) => owns(entry) && entry.role === "user");
  if (canonical?.turnState === undefined || canonical.turnState === "pending") return undefined;
  if (
    canonical.turnState === "completed" &&
    !full.messages.some((entry) => owns(entry) && entry.role === "assistant")
  )
    return undefined;
  return { message: canonical, persisted: full.messages };
}
/**
 * Hard guard. The shared poll schedule spans about 494 minutes, longer than the 480-minute Chat tool turn
 * (owner decision 2026-11-24) and its 60-minute approval lifetime, so a live turn, a long review
 * included, is always observed to its end. The server settles a turn whose worker died (database
 * recovery fails every pending turn), which ends the observation as a terminal state; this cap only
 * covers an unreachable or silent server.
 */
export const RESTORED_TURN_POLL_MAX_ATTEMPTS = 3_000;

function reportObservationAbandoned(onAbandoned: () => void): void {
  reportClientDiagnostic("Restored chat turn observation gave up.", { kind: "other" });
  onAbandoned();
}

export function observeRestoredTurn(
  chat: Chat,
  reference: string,
  publish: PublishRestoredTurn,
  onAbandoned: () => void,
): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let terminal = false;
  let attempts = 0;
  const poll = async (): Promise<void> => {
    attempts += 1;
    try {
      const snapshot = await restoredTurnSnapshot(chat, reference, controller.signal);
      if (snapshot !== undefined && !controller.signal.aborted) {
        terminal = snapshot.persisted !== undefined;
        publish(snapshot.message, snapshot.persisted);
      }
    } catch (error) {
      if (!controller.signal.aborted)
        reportClientDiagnostic("Restored chat turn observation failed.", {
          kind: "other",
          correlationId: correlationIdOf(error),
          errorKind: bffRequestErrorKind(error),
          errorEvidence: clientErrorEvidence(error),
        });
    } finally {
      if (!terminal && !controller.signal.aborted) {
        if (attempts >= RESTORED_TURN_POLL_MAX_ATTEMPTS) reportObservationAbandoned(onAbandoned);
        else
          timer = setTimeout(() => {
            void poll();
          }, restoredTurnPollDelayMs(attempts));
      }
    }
  };
  timer = setTimeout(() => {
    void poll();
  }, 500);
  return (): void => {
    controller.abort();
    clearTimeout(timer);
  };
}
