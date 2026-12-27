"use client";

import { useEffect, useRef } from "react";
import type { Chat, ChatMessage } from "@/lib/types";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { PublishRestoredTurn } from "./restored-turn-observation";

/** A saved canonical turn is observed only; restoring it never resends a tool or grants consent. */
export function restoredPendingToolTurn(
  messages: readonly ChatMessage[],
  chatId: string | undefined,
): ChatMessage | undefined {
  return messages.findLast(
    (message) =>
      message.chatId === chatId &&
      message.role === "user" &&
      message.turnState === "pending" &&
      message.canonicalTurnRef !== undefined &&
      message.toolTranscript?.exchanges.some(({ approval }) => approval?.chatId === chatId),
  );
}

export function useRestoredToolTurn(
  chat: Chat | undefined,
  messages: readonly ChatMessage[],
  ownsSend: boolean,
  publish: PublishRestoredTurn,
  onAbandoned: () => void,
): void {
  const pending = restoredPendingToolTurn(messages, chat?.id);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const reference = pending?.canonicalTurnRef;
  useEffect(() => {
    if (chat === undefined || reference === undefined || ownsSend) return;
    const initial = pendingRef.current;
    if (initial !== undefined) publish(initial);
    let left = false;
    let stop: (() => void) | undefined;
    void import("./restored-turn-observation").then(
      ({ observeRestoredTurn }) => {
        if (!left) stop = observeRestoredTurn(chat, reference, publish, onAbandoned);
      },
      (error: unknown) => {
        if (left) return;
        reportClientDiagnostic("Restored chat turn observation could not be loaded.", {
          errorKind: "unavailable",
          errorEvidence: clientErrorEvidence(error),
        });
        onAbandoned();
      },
    );
    return (): void => {
      left = true;
      stop?.();
    };
  }, [chat, reference, ownsSend, publish, onAbandoned]);
}
