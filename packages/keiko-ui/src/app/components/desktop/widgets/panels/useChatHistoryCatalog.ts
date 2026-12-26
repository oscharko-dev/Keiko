import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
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

/**
 * An acknowledged change only alters or removes a row the server listed. It never adds one: the
 * server alone decides which chats belong to the history.
 */
function chatChange(mutation: ChatMutation): Change {
  if (mutation.type === "delete")
    return (chats) => chats.filter((chat) => chat.id !== mutation.chatId);
  const next = mutation.chat;
  return (chats) => chats.map((chat) => (chat.id === next.id ? next : chat));
}

/** The chat an acknowledged change names that no read has listed yet. */
function unlisted(mutation: ChatMutation, listed: ReadonlySet<string>): boolean {
  return mutation.type !== "delete" && !listed.has(mutation.chat.id);
}

function reportLoadFailure(error: unknown, correlationId: string): void {
  // i18n-exempt: body-free diagnostic message for the activity log, never rendered
  reportClientDiagnostic("[keiko] chat history load failed", {
    correlationId,
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

interface CatalogSink {
  readonly setState: Dispatch<SetStateAction<CatalogState>>;
  readonly refresh: () => void;
  readonly noteRefusal: (error: unknown) => void;
}

/** Reads the history once and keeps it current until the returned function is called. */
function readHistory({ setState, refresh, noteRefusal }: CatalogSink): () => void {
  let left = false;
  // A change acknowledged while the list loads may be missing from what the server read.
  const changes: Change[] = [];
  const early: ChatMutation[] = [];
  let listed: ReadonlySet<string> | undefined;
  const apply = (change: Change): void => {
    if (listed === undefined) changes.push(change);
    setState((previous) =>
      previous.chats === undefined ? previous : { ...previous, chats: change(previous.chats) },
    );
  };
  const stopChats = subscribeChatMutations((mutation) => {
    apply(chatChange(mutation));
    if (listed === undefined) early.push(mutation);
    else if (unlisted(mutation, listed)) refresh();
  });
  const stopProjects = subscribeProjectRemoved((path) =>
    apply((chats) => chats.filter((chat) => chat.projectPath !== path)),
  );
  const correlationId = newClientCorrelationId();
  fetchChatHistory(correlationId).then(
    ({ chats }) => {
      if (left) return;
      const ids: ReadonlySet<string> = new Set(chats.map((chat) => chat.id));
      listed = ids;
      const current = changes.reduce<readonly Chat[]>((list, change) => change(list), chats);
      setState({ chats: current, error: undefined });
      if (early.some((mutation) => unlisted(mutation, ids))) refresh();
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
}

/**
 * The chats of every folder the person has. The chat session holds the chats of one folder only, the
 * one opened last, so a list built from it hides every other chat.
 */
export function useChatHistoryCatalog(): ChatHistoryCatalog {
  const [state, setState] = useState<CatalogState>({ chats: undefined, error: undefined });
  const [attempt, setAttempt] = useState(0);
  // Reads the list again while the one on screen stays.
  const refresh = useCallback((): void => setAttempt((previous) => previous + 1), []);
  const reload = useCallback((): void => {
    setState({ chats: undefined, error: undefined });
    refresh();
  }, [refresh]);
  const noteRefusal = useAskAgainOnSessionReturn(reload);

  useEffect(() => readHistory({ setState, refresh, noteRefusal }), [attempt, noteRefusal, refresh]);

  return { ...state, reload };
}
