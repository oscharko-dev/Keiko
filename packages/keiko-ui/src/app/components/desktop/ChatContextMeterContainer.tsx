"use client";

import { useAskAgainOnSessionReturn } from "./hooks/useAskAgainOnSessionReturn";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { ChatContextStatusWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { compactChatContext, fetchChatContextStatus } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { ChatContextMeter } from "./ChatContextMeter";
import type { ChatSessionApi } from "./hooks/useChatSession";

type ContextSession = Pick<
  ChatSessionApi,
  | "activeChat"
  | "selectedModel"
  | "messages"
  | "sending"
  | "regeneratingMessageId"
  | "loading"
  | "models"
  | "markdownSkill"
>;

interface ContextState {
  readonly key: string;
  readonly compactionAuthorityKey?: string | undefined;
  readonly status?: ChatContextStatusWire | undefined;
  readonly compacting: boolean;
  readonly error: boolean;
  /** What the request failed with, so a refused one is asked again once connected. */
  readonly failure?: unknown;
}

interface PendingContextRequest {
  readonly controller: AbortController;
  readonly authorityKey: string;
  readonly compact: boolean;
}

interface ContextRequestRef {
  current: PendingContextRequest | null;
}

function selectedModelContextGeometry(session: ContextSession): readonly unknown[] {
  const model = session.models.find((candidate) => candidate.id === session.selectedModel);
  if (model === undefined) return [];
  const accounting = model.tokenAccounting;
  return [
    model.contextWindow,
    model.maxInputTokens,
    model.maxOutputTokens,
    model.contextWindowAssumed,
    model.contextWindowReported,
    accounting?.source,
    accounting?.counterId,
    accounting?.scaleMilli,
    accounting?.offsetTokens,
  ];
}

function legacyScopeGeometry(session: ContextSession): readonly unknown[] {
  const chat = session.activeChat;
  return [
    chat?.connectedScopes ?? chat?.connectedScope,
    chat?.localKnowledgeScopes ?? chat?.localKnowledgeScope,
    chat?.gitChangeScopes,
  ];
}

// The connectors a Chat offers add their tool definitions to every request, so a changed server
// selection or Pod binding changes what the meter reports.
function connectorGeometry(session: ContextSession): readonly unknown[] {
  const chat = session.activeChat;
  return [
    chat?.mcpServers,
    chat?.jiraPodBinding?.podId,
    chat?.jiraBindingGeneration,
    chat?.githubPodBinding?.podId,
    chat?.githubBindingGeneration,
  ];
}

function contextAuthorityKey(session: ContextSession): string {
  const chat = session.activeChat;
  return JSON.stringify([
    chat?.id,
    chat?.projectPath,
    session.selectedModel,
    chat?.groundingScopeIdentity ?? legacyScopeGeometry(session),
    session.markdownSkill?.view?.selection,
    connectorGeometry(session),
  ]);
}

function cancelContextRefresh(controller: ContextRequestRef, authorityKey: string): void {
  const pending = controller.current;
  if (pending?.compact === true && pending.authorityKey === authorityKey) return;
  pending?.controller.abort();
  controller.current = null;
}

function useContextRequestRef(): ContextRequestRef {
  const controller = useRef<PendingContextRequest | null>(null);
  useEffect(
    () => (): void => {
      controller.current?.controller.abort();
      controller.current = null;
    },
    [],
  );
  return controller;
}

/** A measurement refused for a missing browser connection is taken again once connected. */
function useAskAgainAfterFailure(
  failure: unknown,
  setRevision: Dispatch<SetStateAction<number>>,
): void {
  const noteRefusal = useAskAgainOnSessionReturn(() => setRevision((value) => value + 1));
  useEffect(() => {
    if (failure !== undefined) noteRefusal(failure);
  }, [failure, noteRefusal]);
}

function useChatContext(session: ContextSession): {
  state: ContextState;
  compact: () => void;
  retry: () => void;
  busy: boolean;
} {
  const { id: chatId, projectPath } = session.activeChat ?? {};
  const modelId = session.selectedModel;
  const authorityKey = contextAuthorityKey(session);
  const key = JSON.stringify([authorityKey, selectedModelContextGeometry(session)]);
  const busy = session.sending || session.regeneratingMessageId !== undefined;
  const historyKey = useHistoryKey(session.messages);
  const [state, setState] = useState<ContextState>({ key, compacting: false, error: false });
  const [revision, setRevision] = useState(0);
  const controller = useContextRequestRef();
  const currentAuthority = useRef(authorityKey);
  currentAuthority.current = authorityKey;
  const currentStatus = useRef(state.status);
  currentStatus.current = state.status;
  const refresh = useContextRefresh(
    chatId,
    projectPath,
    modelId,
    key,
    authorityKey,
    controller,
    setState,
  );
  useAskAgainAfterFailure(state.failure, setRevision);
  const compacting = state.compacting && state.compactionAuthorityKey === authorityKey;
  const staleCompaction = state.key !== key && compacting;
  useEffect(() => {
    if (session.loading) return;
    const cancel = pollPendingContext(refresh, busy, currentStatus.current?.estimatedInputTokens);
    return (): void => {
      cancel();
      cancelContextRefresh(controller, currentAuthority.current);
    };
  }, [refresh, busy, session.loading, historyKey, revision, staleCompaction, controller]);
  return {
    state: state.key === key ? state : { key, compacting, error: false },
    busy,
    compact: (): void => {
      if (!busy && !compacting) void refresh(true);
    },
    retry: (): void => {
      setRevision((value) => value + 1);
    },
  };
}

function useHistoryKey(messages: ContextSession["messages"]): string {
  return useMemo(() => JSON.stringify(messages.map((message) => message.id)), [messages]);
}

function useContextRefresh(
  chatId: string | undefined,
  projectPath: string | undefined,
  modelId: string | undefined,
  key: string,
  authorityKey: string,
  controller: ContextRequestRef,
  setState: Dispatch<SetStateAction<ContextState>>,
): (compact: boolean) => Promise<ChatContextStatusWire | undefined> {
  return useCallback(
    async (compact: boolean): Promise<ChatContextStatusWire | undefined> => {
      if (controller.current !== null) {
        if (!compact) return undefined;
        controller.current.controller.abort();
        controller.current = null;
      }
      if (chatId === undefined || projectPath === undefined || modelId === undefined)
        return undefined;
      const request = new AbortController();
      controller.current = { controller: request, authorityKey, compact };
      if (compact) setState((previous) => pendingContextState(previous, key, authorityKey));
      const call = compact ? compactChatContext : fetchChatContextStatus;
      try {
        return await settleContextRequest(
          call(chatId, projectPath, modelId, request.signal),
          request,
          key,
          setState,
          compact,
        );
      } finally {
        if (controller.current?.controller === request) controller.current = null;
      }
    },
    [chatId, projectPath, modelId, key, authorityKey, controller, setState],
  );
}

export function ChatContextMeterContainer({
  session,
}: {
  readonly session: ContextSession;
}): ReactNode {
  const context = useChatContext(session);
  if (session.activeChat === undefined || session.selectedModel === undefined) return null;
  return (
    <ChatContextMeter
      status={context.state.status}
      busy={context.busy}
      compacting={context.state.compacting}
      error={context.state.error}
      onCompact={context.compact}
      onRetry={context.retry}
    />
  );
}

async function settleContextRequest(
  promise: Promise<ChatContextStatusWire>,
  request: AbortController,
  key: string,
  setState: Dispatch<SetStateAction<ContextState>>,
  compact: boolean,
): Promise<ChatContextStatusWire | undefined> {
  try {
    const status = await promise;
    if (request.signal.aborted) return undefined;
    setState({ key, status, compacting: false, error: false });
    return status;
  } catch (error) {
    if (request.signal.aborted) return undefined;
    reportClientDiagnostic(
      compact
        ? "Keiko manual context compaction request failed."
        : "Keiko context status request failed.",
      {
        correlationId: correlationIdOf(error),
        errorKind: bffRequestErrorKind(error),
        errorEvidence: clientErrorEvidence(error),
      },
    );
    setState((previous) => ({ ...previous, compacting: false, error: true, failure: error }));
    return undefined;
  }
}

// A running turn reads again until its persisted answer changes the estimate. A window probe the
// server is still waiting for reads again until its answer is in, even in an idle chat — otherwise
// the meter kept the assumed window until the next send (PR #3678 review).
function shouldReadAgain(
  status: ChatContextStatusWire,
  busy: boolean,
  baseline: number | undefined,
): boolean {
  if (status.contextWindowProbePending === true) return true;
  return busy && (baseline === undefined || status.estimatedInputTokens === baseline);
}

/** Serial, bounded refresh until the persisted turn changes the estimate; never per-token polling. */
function pollPendingContext(
  refresh: (compact: boolean) => Promise<ChatContextStatusWire | undefined>,
  busy: boolean,
  baseline: number | undefined,
): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  const next = async (): Promise<void> => {
    const status = await refresh(false);
    if (cancelled || status === undefined || attempts >= 6) return;
    if (!shouldReadAgain(status, busy, baseline)) return;
    baseline = status.estimatedInputTokens;
    const delay = Math.min(1_000 * 2 ** attempts++, 8_000);
    timer = setTimeout(() => {
      void next();
    }, delay);
  };
  void next();
  return (): void => {
    cancelled = true;
    clearTimeout(timer);
  };
}

function pendingContextState(
  previous: ContextState,
  key: string,
  compactionAuthorityKey: string,
): ContextState {
  return {
    key,
    status: previous.key === key ? previous.status : undefined,
    compacting: true,
    compactionAuthorityKey,
    error: false,
  };
}
