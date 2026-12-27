import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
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

/** Whether a change names a chat that no read has listed or been asked for, and notes it. */
function takeUnlisted(
  mutation: ChatMutation,
  listed: ReadonlySet<string>,
  asked: Set<string>,
): boolean {
  if (mutation.type === "delete") return false;
  const { id } = mutation.chat;
  if (listed.has(id) || asked.has(id)) return false;
  asked.add(id);
  return true;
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
  /** The chats a read was already asked for, so that one the server never lists asks only once. */
  readonly asked: Set<string>;
}

/** Reads the history once and keeps it current until the returned function is called. */
function readHistory({ setState, refresh, noteRefusal, asked }: CatalogSink): () => void {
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
    else if (takeUnlisted(mutation, listed, asked)) refresh();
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
      // Every one is noted, not only the first, so that none asks again.
      const unknown = early.filter((mutation) => takeUnlisted(mutation, ids, asked));
      if (unknown.length > 0) refresh();
    },
    (error: unknown) => {
      if (left) return;
      reportLoadFailure(error, correlationId);
      noteRefusal(error);
      // Rows already on screen stay; there are none until a read succeeded.
      setState((previous) => ({ chats: previous.chats, error }));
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
    setState((previous) => ({ chats: previous.chats, error: undefined }));
    refresh();
  }, [refresh]);
  const noteRefusal = useAskAgainOnSessionReturn(reload);
  const asked = useRef(new Set<string>());

  useEffect(
    () => readHistory({ setState, refresh, noteRefusal, asked: asked.current }),
    [attempt, noteRefusal, refresh],
  );

  return { ...state, reload };
}
