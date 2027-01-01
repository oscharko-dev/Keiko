"use client";

import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";

// Issue #3400 (epic #3384) — "Connect to Chat" affordance for the Git window.
//
// Frozen Decision 5: the Git window only CONNECTS a comparison to a Chat; every refinement of the
// resulting pull-request description happens in normal Chat afterwards. This dialog therefore
// exposes exactly three inputs — which Chat, which comparison mode, and (for an exact comparison)
// which base branch — and one action. It introduces no branch, push, PR-create, or merge control;
// those already live in this window's Changes/Sync/Pull-Request/Merge surfaces and are untouched.
//
// The browser never sends a path, revision, diff, or provider parameter: only the target chat id
// and a ref/mode selection. The server (POST /api/git-change/connect) resolves the trusted
// repository, captures the immutable snapshot, and returns either the server-issued scope or a
// closed blocked reason — rendered here via the same vocabulary as GitChangeScopePill.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, SubmitEventHandler, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { connectGitChangeToChat, createDesktopChat, fetchChats } from "@/lib/api";
import { adoptableGitChat, committedGitChat } from "@/lib/chat-grounding-mutation";
import type { ConnectGitChangeInput, GitChangeConnectResponse } from "@/lib/api";

import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { Chat } from "@/lib/types";
import { gitChangeBlockedReasonMessage } from "../../../GitChangeScopePill";
import { useDialogTabTrap } from "../../../hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../../hooks/useModalInteractionLock";
import { notifyChatUpsert } from "../../../hooks/useChatSession";
import { Icons } from "../../../Icons";
import KeikoSelect from "../../../KeikoSelect";
import { formatUserError } from "../../../format-error";
import { Button } from "../../shared/Button";
import { INPUT_STYLE, SUBTLE_TEXT_STYLE, disabledStyle } from "./git-client-styles";
import styles from "./GitClient.module.css";

const BranchIcon = Icons.branch;

const OVERLAY_STYLE: CSSProperties = {
  position: "fixed",
  inset: 0,
  width: "auto",
  maxWidth: "none",
  height: "auto",
  maxHeight: "none",
  margin: 0,
  padding: 0,
  border: 0,
  zIndex: 100,
  display: "grid",
  placeItems: "center",
  background: "color-mix(in oklch, var(--surface-primary) 45%, transparent)",
};

const FORM_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-4)",
  width: "min(600px, calc(100vw - 48px))",
  padding: "var(--space-5)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-lg)",
  background: "var(--surface-primary)",
  boxShadow: "var(--shadow-pop)",
};

/** The picker's entry for a chat that does not exist yet; no chat id holds a space. */
const NEW_CHAT = "new chat";
const NEW_CHAT_TITLE_CHARS = 80;

type ConnectMode = "comparison" | "pull-request";

function usableBaseBranchChoices(
  currentBranch: string | undefined,
  choices: readonly string[],
): readonly string[] {
  if (currentBranch === undefined) return choices;
  return choices.filter((choice) => choice !== currentBranch);
}

function defaultBaseRef(
  currentBranch: string | undefined,
  baseBranchName: string | undefined,
  choices: readonly string[],
): string {
  if (baseBranchName !== undefined && baseBranchName !== currentBranch) return baseBranchName;
  return choices[0] ?? "";
}

export interface ConnectToChatDialogProps {
  /** Repository root whose chats are eligible connect targets. */
  readonly projectId: string;
  /** The branch that will become the comparison's head ref. */
  readonly currentBranch: string | undefined;
  /** Default base branch (inferred upstream/integration branch), preselected but editable. */
  readonly baseBranchName: string | undefined;
  readonly baseBranchChoices: readonly string[];
  readonly onClose: () => void;
  readonly onConnected?: (chat: Chat) => void;
  /** Injectable wire seams for tests. Default to the real BFF helpers. */
  readonly listChats?: typeof fetchChats;
  readonly connect?: typeof connectGitChangeToChat;
  readonly createChat?: typeof createDesktopChat;
  /** False for a managed task folder: the chat history leaves its chats out, so none starts there. */
  readonly canStartChat?: boolean;
}

interface ChatCatalog {
  /** Takes in a chat this dialog started, so that it stays chosen when connecting is refused. */
  readonly add: (chat: Chat) => void;
  /** Whether the picker offers a new chat; the one this dialog started is enough. */
  readonly offersNew: boolean;
  readonly chats: readonly Chat[];
  readonly loading: boolean;
  readonly error: string | null;
}

function useChatCatalog(
  projectId: string,
  listChats: typeof fetchChats,
  canStartChat: boolean,
  t: I18nTranslate,
): ChatCatalog {
  const [started, setStarted] = useState(false);
  const [chats, setChats] = useState<readonly Chat[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    listChats(projectId)
      .then((response) => {
        if (!cancelled) setChats(response.chats);
      })
      .catch((error_: unknown) => {
        if (!cancelled) {
          setError(formatUserError(error_, t("gitChangeScope.connect.chatLoadError")));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [projectId, listChats, t]);
  const add = useCallback((chat: Chat): void => {
    setStarted(true);
    setChats((current) => [chat, ...current]);
  }, []);
  return { chats, loading, error, add, offersNew: canStartChat && !started };
}

function buildConnectInput(
  chatId: string,
  mode: ConnectMode,
  headRef: string,
  baseRef: string,
): ConnectGitChangeInput {
  return mode === "pull-request"
    ? { chatId, mode: "pull-request", headRef }
    : { chatId, mode: "comparison", headRef, baseRef };
}

function ModeToggle({
  mode,
  onChange,
  t,
}: {
  readonly mode: ConnectMode;
  readonly onChange: (mode: ConnectMode) => void;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <fieldset className={styles.cmpModes} aria-label={t("gitChangeScope.connect.modeLabel")}>
      <Button
        aria-pressed={mode === "comparison"}
        variant={mode === "comparison" ? "accent" : "default"}
        onClick={() => onChange("comparison")}
      >
        {t("gitChangeScope.connect.modeComparison")}
      </Button>
      <Button
        aria-pressed={mode === "pull-request"}
        variant={mode === "pull-request" ? "accent" : "default"}
        onClick={() => onChange("pull-request")}
      >
        {t("gitChangeScope.connect.modePullRequest")}
      </Button>
    </fieldset>
  );
}

function ChatField({
  chatId,
  onChatIdChange,
  catalog,
  t,
}: {
  readonly chatId: string;
  readonly onChatIdChange: (id: string) => void;
  readonly catalog: ChatCatalog;
  readonly t: I18nTranslate;
}): ReactNode {
  const { chats, loading, error, offersNew } = catalog;
  // A chat reads the repository it was started in. Every chat a person starts elsewhere belongs to
  // another one, so without this entry a repository added later could never be connected.
  const startNew = offersNew
    ? [{ value: NEW_CHAT, label: t("gitChangeScope.connect.newChat") }]
    : [];
  const empty = !loading && error === null && chats.length === 0;
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
      <span style={SUBTLE_TEXT_STYLE}>{t("gitChangeScope.connect.chatLabel")}</span>
      <KeikoSelect
        value={chatId}
        ariaLabel={t("gitChangeScope.connect.chatLabel")}
        menuTitle={t("gitChangeScope.connect.chatLabel")}
        placeholder={t("gitChangeScope.connect.chatPlaceholder")}
        disabled={loading || (empty && !offersNew)}
        sections={[
          {
            options: [...startNew, ...chats.map((chat) => ({ value: chat.id, label: chat.title }))],
          },
        ]}
        onValueChange={onChatIdChange}
      />
      {error !== null ? (
        <span role="alert" className="scope-connect-error">
          {error}
        </span>
      ) : null}
      {chatId === NEW_CHAT ? (
        <span style={SUBTLE_TEXT_STYLE}>{t("gitChangeScope.connect.newChatHint")}</span>
      ) : null}
      {empty && chatId !== NEW_CHAT ? (
        <span style={SUBTLE_TEXT_STYLE}>{t("gitChangeScope.connect.noChats")}</span>
      ) : null}
    </label>
  );
}

function BaseBranchField({
  baseRef,
  onBaseRefChange,
  choices,
  disabled,
  t,
}: {
  readonly baseRef: string;
  readonly onBaseRefChange: (name: string) => void;
  readonly choices: readonly string[];
  readonly disabled: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
      <span style={SUBTLE_TEXT_STYLE}>{t("gitChangeScope.connect.baseLabel")}</span>
      <KeikoSelect
        value={baseRef}
        ariaLabel={t("gitChangeScope.connect.baseLabel")}
        menuTitle={t("gitChangeScope.connect.baseLabel")}
        leadingVisual={<BranchIcon size={12} />}
        mono
        disabled={disabled}
        sections={[{ options: choices.map((name) => ({ value: name, label: name })) }]}
        onValueChange={onBaseRefChange}
      />
      {disabled ? (
        <span style={SUBTLE_TEXT_STYLE}>{t("gitChangeScope.connect.noBaseBranch")}</span>
      ) : null}
    </label>
  );
}

function HeadBranchField({
  currentBranch,
  t,
}: {
  readonly currentBranch: string | undefined;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
      <span style={SUBTLE_TEXT_STYLE}>{t("gitChangeScope.connect.headLabel")}</span>
      <input
        value={currentBranch ?? ""}
        readOnly
        style={{ ...INPUT_STYLE, ...disabledStyle(true) }}
        aria-label={t("gitChangeScope.connect.headLabel")}
      />
    </label>
  );
}

function ConnectDialogActions({
  canSubmit,
  onCancel,
  t,
}: {
  readonly canSubmit: boolean;
  readonly onCancel: () => void;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        justifyContent: "flex-end",
        gap: "var(--space-3)",
      }}
    >
      <Button onClick={onCancel}>{t("gitChangeScope.connect.cancel")}</Button>
      <Button type="submit" disabled={!canSubmit} variant="primary">
        {t("gitChangeScope.connect.submit")}
      </Button>
    </div>
  );
}

interface ConnectDialogFieldsProps {
  readonly chatId: string;
  readonly onChatIdChange: (id: string) => void;
  readonly catalog: ChatCatalog;
  readonly mode: ConnectMode;
  readonly onModeChange: (mode: ConnectMode) => void;
  readonly currentBranch: string | undefined;
  readonly baseRef: string;
  readonly onBaseRefChange: (name: string) => void;
  readonly baseBranchChoices: readonly string[];
  readonly baseBranchDisabled: boolean;
  readonly error: string | null;
  readonly canSubmit: boolean;
  readonly onCancel: () => void;
  readonly t: I18nTranslate;
}

// Everything the dialog's <form> contains. Extracted so ConnectToChatDialog itself stays under
// the max-lines-per-function bar; this is pure presentation over props the parent already owns.
function ConnectDialogFields(props: ConnectDialogFieldsProps): ReactNode {
  const {
    chatId,
    onChatIdChange,
    catalog,
    mode,
    onModeChange,
    currentBranch,
    baseRef,
    onBaseRefChange,
    baseBranchChoices,
    baseBranchDisabled,
    error,
    canSubmit,
    onCancel,
    t,
  } = props;
  return (
    <>
      <h2 style={{ margin: 0, font: "var(--weight-semibold) var(--text-body) var(--font-ui)" }}>
        {t("gitChangeScope.connect.title")}
      </h2>
      <p style={SUBTLE_TEXT_STYLE}>{t("gitChangeScope.connect.description")}</p>
      <ChatField chatId={chatId} onChatIdChange={onChatIdChange} catalog={catalog} t={t} />
      <ModeToggle mode={mode} onChange={onModeChange} t={t} />
      <HeadBranchField currentBranch={currentBranch} t={t} />
      {mode === "comparison" ? (
        <BaseBranchField
          baseRef={baseRef}
          onBaseRefChange={onBaseRefChange}
          choices={baseBranchChoices}
          disabled={baseBranchDisabled}
          t={t}
        />
      ) : null}
      {error !== null ? (
        <span role="alert" className="scope-connect-error">
          {error}
        </span>
      ) : null}
      <ConnectDialogActions canSubmit={canSubmit} onCancel={onCancel} t={t} />
    </>
  );
}

function blockedOrNetworkError(error: unknown, t: I18nTranslate): string {
  return formatUserError(error, t("gitChangeScope.connect.error"));
}

interface SubmitState {
  readonly error: string | null;
  readonly canSubmit: boolean;
  readonly submit: () => void;
}

interface SubmitInput {
  readonly chatId: string;
  readonly mode: ConnectMode;
  readonly currentBranch: string | undefined;
  readonly baseRef: string;
  readonly connect: typeof connectGitChangeToChat;
  /** Starts the chat the person asked for and leaves it chosen. */
  readonly startChat: () => Promise<Chat>;
  readonly onConnected: (
    chatId: string,
    result: GitChangeConnectResponse,
    correlationId: string,
    started?: Chat,
  ) => Promise<boolean>;
  readonly onClose: () => void;
  readonly t: I18nTranslate;
}

function useSubmit(input: SubmitInput): SubmitState {
  const { chatId, mode, currentBranch, baseRef, connect, startChat, onConnected, onClose, t } =
    input;
  const [busy, setBusy] = useState(false);
  const [committed, setCommitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSubmit =
    !busy &&
    !committed &&
    chatId !== "" &&
    currentBranch !== undefined &&
    (mode === "pull-request" || (baseRef !== "" && baseRef !== currentBranch));

  async function run(): Promise<void> {
    if (currentBranch === undefined) return;
    setBusy(true);
    setError(null);
    try {
      const correlationId = newClientCorrelationId();
      const started = chatId === NEW_CHAT ? await startChat() : undefined;
      const target = started?.id ?? chatId;
      const result = await connect(
        buildConnectInput(target, mode, currentBranch, baseRef),
        undefined,
        correlationId,
      );
      if (result.status === "blocked") {
        setError(gitChangeBlockedReasonMessage(result.reason, t));
        return;
      }
      setCommitted(true);
      const confirmed = await onConnected(target, result, correlationId, started);
      if (confirmed) onClose();
      else setError(t("gitChangeScope.savedRefreshUnavailable"));
    } catch (error_) {
      setError(blockedOrNetworkError(error_, t));
    } finally {
      setBusy(false);
    }
  }

  return {
    error,
    canSubmit,
    submit: (): void => {
      if (canSubmit) void run();
    },
  };
}

// The <dialog>/<form> chrome, extracted so ConnectToChatDialog itself stays under the
// max-lines-per-function bar. Owns only layout, the Escape handler, and the tab trap ref — every
// field lives in ConnectDialogFields.
function DialogChrome({
  dialogRef,
  title,
  onClose,
  onSubmit,
  children,
}: {
  readonly dialogRef: RefObject<HTMLDialogElement | null>;
  readonly title: string;
  readonly onClose: () => void;
  readonly onSubmit: SubmitEventHandler<HTMLFormElement>;
  readonly children: ReactNode;
}): ReactNode {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the native dialog owns Escape handling while the shared hook owns Tab containment.
    <dialog
      open
      ref={dialogRef}
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          onClose();
          event.preventDefault();
        }
      }}
      style={OVERLAY_STYLE}
    >
      <form style={FORM_STYLE} onSubmit={onSubmit}>
        {children}
      </form>
    </dialog>
  );
}

interface ConnectDialogState {
  readonly chatId: string;
  readonly setChatId: (id: string) => void;
  readonly mode: ConnectMode;
  readonly setMode: (mode: ConnectMode) => void;
  readonly baseRef: string;
  readonly setBaseRef: (name: string) => void;
  readonly error: string | null;
  readonly canSubmit: boolean;
  readonly submit: () => void;
}

// Consolidates the dialog's own form state with the submit flow so ConnectToChatDialog's body
// stays under the max-lines-per-function bar.
function useConnectDialogState({
  currentBranch,
  baseBranchName,
  baseBranchChoices,
  connect,
  startChat,
  onConnected,
  onClose,
  t,
}: {
  readonly currentBranch: string | undefined;
  readonly baseBranchName: string | undefined;
  readonly baseBranchChoices: readonly string[];
  readonly connect: typeof connectGitChangeToChat;
  readonly startChat: SubmitInput["startChat"];
  readonly onConnected: SubmitInput["onConnected"];
  readonly onClose: () => void;
  readonly t: I18nTranslate;
}): ConnectDialogState {
  const [chatId, setChatId] = useState("");
  const [mode, setMode] = useState<ConnectMode>("comparison");
  const [baseRef, setBaseRef] = useState(() =>
    defaultBaseRef(currentBranch, baseBranchName, baseBranchChoices),
  );
  const choicesKey = baseBranchChoices.join("\u0000");
  useEffect(() => {
    setBaseRef((current) =>
      current !== "" && current !== currentBranch && baseBranchChoices.includes(current)
        ? current
        : defaultBaseRef(currentBranch, baseBranchName, baseBranchChoices),
    );
  }, [baseBranchName, choicesKey, currentBranch, baseBranchChoices]);
  const { error, canSubmit, submit } = useSubmit({
    chatId,
    mode,
    currentBranch,
    baseRef,
    connect,
    startChat: async () => {
      const chat = await startChat();
      setChatId(chat.id);
      return chat;
    },
    onConnected,
    onClose,
    t,
  });
  return { chatId, setChatId, mode, setMode, baseRef, setBaseRef, error, canSubmit, submit };
}

// The server accepts a safe, resolvable ref even when it is not among the local
// `baseBranchChoices` — `defaultBaseRef` preserves an inferred `baseBranchName` in that case.
// Include the resolved ref in the field's own choices so the enabled `KeikoSelect` can display
// the value that will be submitted (the trigger renders the placeholder for unknown values).
function baseBranchChoicesWithResolved(
  baseBranchChoices: readonly string[],
  resolvedBaseRef: string,
): readonly string[] {
  if (resolvedBaseRef === "" || baseBranchChoices.includes(resolvedBaseRef)) {
    return baseBranchChoices;
  }
  return [resolvedBaseRef, ...baseBranchChoices];
}

function ConnectDialogForm({
  dialogRef,
  state,
  catalog,
  currentBranch,
  baseBranchChoices,
  onClose,
  t,
}: {
  readonly dialogRef: RefObject<HTMLDialogElement | null>;
  readonly state: ConnectDialogState;
  readonly catalog: ReturnType<typeof useChatCatalog>;
  readonly currentBranch: string | undefined;
  readonly baseBranchChoices: ConnectToChatDialogProps["baseBranchChoices"];
  readonly onClose: () => void;
  readonly t: I18nTranslate;
}): ReactNode {
  const fieldChoices = baseBranchChoicesWithResolved(baseBranchChoices, state.baseRef);
  return (
    <DialogChrome
      dialogRef={dialogRef}
      title={t("gitChangeScope.connect.title")}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        state.submit();
      }}
    >
      <ConnectDialogFields
        chatId={state.chatId}
        onChatIdChange={state.setChatId}
        catalog={catalog}
        mode={state.mode}
        onModeChange={state.setMode}
        currentBranch={currentBranch}
        baseRef={state.baseRef}
        onBaseRefChange={state.setBaseRef}
        baseBranchChoices={fieldChoices}
        baseBranchDisabled={fieldChoices.length === 0}
        error={state.error}
        canSubmit={state.canSubmit}
        onCancel={onClose}
        t={t}
      />
    </DialogChrome>
  );
}

function useRecordConnection(
  projectId: string,
  catalog: ChatCatalog,
  listChats: typeof fetchChats,
  onConnected: (chat: Chat) => void,
): SubmitInput["onConnected"] {
  const currentCatalogRef = useRef({ projectId, chats: catalog.chats });
  currentCatalogRef.current = { projectId, chats: catalog.chats };
  return async (
    chatId: string,
    result: GitChangeConnectResponse,
    correlationId: string,
    started?: Chat,
  ): Promise<boolean> => {
    const selected = started ?? catalog.chats.find((candidate) => candidate.id === chatId);
    if (selected === undefined || result.status === "blocked") {
      reportClientDiagnostic("Committed Git chat selection unavailable.", {
        kind: "other",
        correlationId,
        errorKind: "unavailable",
      });
      return false;
    }
    const committed = await committedGitChat(selected, result, correlationId, listChats);
    const latest =
      currentCatalogRef.current.chats.find((candidate) => candidate.id === chatId) ?? started;
    if (currentCatalogRef.current.projectId !== projectId || latest === undefined) return false;
    const adopted = adoptableGitChat(selected, latest, committed, result.scope);
    if (adopted !== undefined) onConnected(adopted);
    return committed.confirmed;
  };
}

/**
 * Starts a chat in the shown repository, named after the branch so that it is found again in the
 * chat history. One key per dialog: a repeated request after a lost reply starts no second chat.
 */
function useStartChat(
  projectId: string,
  currentBranch: string | undefined,
  catalog: ChatCatalog,
  createChat: typeof createDesktopChat,
): SubmitInput["startChat"] {
  const [creationRequestId] = useState(() => crypto.randomUUID());
  return async () => {
    const title = currentBranch?.slice(0, NEW_CHAT_TITLE_CHARS);
    const { chat } = await createChat({
      projectPath: projectId,
      creationRequestId,
      ...(title === undefined ? {} : { title }),
    });
    catalog.add(chat);
    notifyChatUpsert(chat);
    return chat;
  };
}

export function ConnectToChatDialog({
  projectId,
  currentBranch,
  baseBranchName,
  baseBranchChoices,
  onClose,
  onConnected = notifyChatUpsert,
  listChats = fetchChats,
  connect = connectGitChangeToChat,
  createChat = createDesktopChat,
  canStartChat = true,
}: ConnectToChatDialogProps): ReactNode {
  const t = useTranslate();
  const catalog = useChatCatalog(projectId, listChats, canStartChat, t);
  const baseChoices = useMemo(
    () => usableBaseBranchChoices(currentBranch, baseBranchChoices),
    [baseBranchChoices, currentBranch],
  );
  const startChat = useStartChat(projectId, currentBranch, catalog, createChat);
  const recordConnection = useRecordConnection(projectId, catalog, listChats, onConnected);
  const state = useConnectDialogState({
    currentBranch,
    baseBranchName,
    baseBranchChoices: baseChoices,
    connect,
    startChat,
    onConnected: recordConnection,
    onClose,
    t,
  });
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: dialogRef });

  const dialog = (
    <ConnectDialogForm
      dialogRef={dialogRef}
      state={state}
      catalog={catalog}
      currentBranch={currentBranch}
      baseBranchChoices={baseChoices}
      onClose={onClose}
      t={t}
    />
  );

  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
