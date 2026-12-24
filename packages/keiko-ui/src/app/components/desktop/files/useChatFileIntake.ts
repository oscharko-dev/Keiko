import { useCallback, useEffect, useRef, useState } from "react";
import type { AttachmentRejectionReason, ChatSessionApi } from "../hooks/useChatSession";
import type { ReadingCards } from "./useReadingFiles";

/** Where the composer stands now: the active chat and the turns the person sent in it. */
export interface ComposerTurn {
  readonly chatId: string | undefined;
  readonly userTurns: number;
}

/** The turns the person sent; an answer that completes adds none. */
export function userTurnCount(messages: readonly { readonly role: string }[]): number {
  return messages.reduce((count, message) => (message.role === "user" ? count + 1 : count), 0);
}

/** The files not added: why the first was refused, its type, and every one of them by name. */
interface IntakeRefusal {
  readonly reason: AttachmentRejectionReason;
  readonly mimeType: string;
  readonly refused: readonly string[];
}

interface ChatFileIntake {
  /** Adds the files one after another, each shown as a card from the start (files.html#composer). */
  readonly add: (files: readonly File[]) => void;
  readonly remove: (id: string) => void;
  /**
   * A refusal belongs to the files added for the next turn of its chat: once the person sends that
   * turn, or another chat becomes active (the composer stays mounted), it is old. An answer
   * completing meanwhile keeps it, since the person has not sent anything yet.
   */
  readonly refusal: IntakeRefusal | undefined;
}

type Session = Pick<ChatSessionApi, "addPendingAttachment" | "removePendingAttachment">;

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else
      signal.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
  });
}

function sameTurn(one: ComposerTurn | undefined, other: ComposerTurn): boolean {
  return one?.chatId === other.chatId && one?.userTurns === other.userTurns;
}

type Notice = IntakeRefusal & ComposerTurn;

function withRefused(
  last: Notice | undefined,
  turn: ComposerTurn,
  file: File,
  reason: AttachmentRejectionReason,
): Notice {
  // What an earlier turn refused is old, also when a spoken turn went out meanwhile.
  const before = sameTurn(last, turn) ? last : undefined;
  return {
    ...(before ?? { reason, mimeType: file.type }),
    refused: [...(before?.refused ?? []), file.name],
    ...turn,
  };
}

/** The files a person adds to a chat's next message, by the attach button, a drop or a paste. */
export function useChatFileIntake(
  { addPendingAttachment, removePendingAttachment }: Session,
  cards: ReadingCards,
  turn: ComposerTurn,
): ChatFileIntake {
  const { chatId } = turn;
  const now = useRef(turn);
  now.current = turn;
  const [noticed, setNoticed] = useState<Notice>();
  // Files join the message in the order they were added, also when a later one is read faster.
  const queue = useRef(Promise.resolve());
  useEffect(() => {
    // Another chat's files wait behind nothing of this one's.
    queue.current = Promise.resolve();
  }, [chatId]);
  const add = useCallback(
    (files: readonly File[]): void => {
      // What one round of adding refused is named together; the next round starts without it.
      if (!cards.busy()) setNoticed(undefined);
      const ids = cards.begin(files);
      const addOne = async (file: File, id: string): Promise<void> => {
        // A card taken away before its turn: the file is not read at all.
        if (!cards.wanted(id)) return;
        const result = await addPendingAttachment(file, id);
        const wanted = cards.wanted(id);
        cards.end(id);
        if (!wanted && result.ok) removePendingAttachment(id);
        if (!wanted || result.ok) return;
        const { reason } = result;
        setNoticed((last) => withRefused(last, now.current, file, reason));
      };
      files.forEach((file, at) => {
        const id = ids[at];
        if (id === undefined) return;
        // A card taken away frees the files behind it, also when its upload never ends.
        const taken = cards.signal(id);
        queue.current = queue.current.then(() => Promise.race([addOne(file, id), aborted(taken)]));
      });
    },
    [addPendingAttachment, removePendingAttachment, cards],
  );
  const remove = useCallback(
    (id: string): void => {
      if (cards.wanted(id)) cards.takeAway(id);
      else removePendingAttachment(id);
    },
    [cards, removePendingAttachment],
  );
  const current = sameTurn(noticed, turn);
  return { add, remove, refusal: current ? noticed : undefined };
}
