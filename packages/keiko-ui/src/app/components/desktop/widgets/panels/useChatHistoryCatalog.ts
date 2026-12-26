import { useCallback, useEffect, useState } from "react";
import { fetchChatHistory } from "@/lib/api";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffRequestErrorKind } from "@/lib/http";
import type { Chat } from "@/lib/types";
import { useAskAgainOnSessionReturn } from "../../hooks/useAskAgainOnSessionReturn";
import {
  subscribeChatMutations,
  subscribeProjectRemoved,
  type ChatMutation,
} from "../../hooks/useChatSession";

interface CatalogState {
  /** Undefined until the first complete read, so that no part of the list passes for the whole. */
  readonly chats: readonly Chat[] | undefined;
  readonly error: unknown;
}

export interface ChatHistoryCatalog extends CatalogState {
  readonly reload: () => void;
}

type Change = (chats: readonly Chat[]) => readonly Chat[];

function chatChange(mutation: ChatMutation): Change {
  const id = mutation.type === "delete" ? mutation.chatId : mutation.chat.id;
  const added = mutation.type === "delete" ? [] : [mutation.chat];
  return (chats) => [...added, ...chats.filter((chat) => chat.id !== id)];
}

function reportLoadFailure(error: unknown, correlationId: string): void {
  // i18n-exempt: body-free diagnostic message for the activity log, never rendered
  reportClientDiagnostic("[keiko] chat history load failed", {
    correlationId,
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

/**
 * The chats of every folder the person has. The chat session holds the chats of one folder only, the
 * one opened last, so a list built from it hides every other chat.
 */
export function useChatHistoryCatalog(): ChatHistoryCatalog {
  const [state, setState] = useState<CatalogState>({ chats: undefined, error: undefined });
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback((): void => {
    setState({ chats: undefined, error: undefined });
    setAttempt((previous) => previous + 1);
  }, []);
  const noteRefusal = useAskAgainOnSessionReturn(reload);

  useEffect(() => {
    let left = false;
    // A change acknowledged while the list loads may be missing from what the server read.
    const changes: Change[] = [];
    let read = false;
    const apply = (change: Change): void => {
      if (!read) changes.push(change);
      setState((previous) =>
        previous.chats === undefined ? previous : { ...previous, chats: change(previous.chats) },
      );
    };
    const stopChats = subscribeChatMutations((mutation) => apply(chatChange(mutation)));
    const stopProjects = subscribeProjectRemoved((path) =>
      apply((chats) => chats.filter((chat) => chat.projectPath !== path)),
    );
    const correlationId = newClientCorrelationId();
    fetchChatHistory(correlationId).then(
      ({ chats }) => {
        if (left) return;
        read = true;
        const current = changes.reduce<readonly Chat[]>((list, change) => change(list), chats);
        setState({ chats: current, error: undefined });
      },
      (error: unknown) => {
        if (left) return;
        reportLoadFailure(error, correlationId);
        noteRefusal(error);
        setState({ chats: undefined, error });
      },
    );
    return (): void => {
      left = true;
      stopChats();
      stopProjects();
    };
  }, [attempt, noteRefusal]);

  return { ...state, reload };
}
