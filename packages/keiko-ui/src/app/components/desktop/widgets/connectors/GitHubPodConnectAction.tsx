"use client";
import { useId, useRef, useState, type ReactNode, type SubmitEvent } from "react";
import type { Chat } from "@/lib/types";
import { updateGroundingScopes } from "@/lib/chat-grounding-mutation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import {
  useOptionalChatSessionActions,
  useOptionalChatSessionCatalog,
} from "../../context/ChatSessionContext";

interface GitHubPodChatFormProps {
  readonly podId: string;
  readonly actionLabel: string;
  readonly chats: readonly Chat[];
  readonly onChatChanged: (chat: Chat) => void;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}

function useChatSelection({
  podId,
  chats,
  onChatChanged,
  onDone,
}: Omit<GitHubPodChatFormProps, "onCancel" | "actionLabel">): {
  readonly chatId: string;
  readonly setChatId: (chatId: string) => void;
  readonly canSubmit: boolean;
  readonly busy: boolean;
  readonly failed: boolean;
  readonly submit: (event: SubmitEvent<HTMLFormElement>) => void;
} {
  const [chatId, setChatId] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const locked = useRef(false);
  const chat = chats.find((entry) => entry.id === chatId);
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (chat === undefined || locked.current) return;
    locked.current = true;
    setBusy(true);
    setFailed(false);
    void updateGroundingScopes(chat, { githubPodId: podId }, onChatChanged)
      .then((updated) => {
        onChatChanged(updated);
        if (updated.githubPodBinding?.podId === podId) onDone();
        else setFailed(true);
      })
      .catch((error: unknown) => {
        reportClientDiagnostic("GitHub Pod Chat connection failed.", {
          kind: "other",
          errorKind: bffRequestErrorKind(error),
        });
        setFailed(true);
      })
      .finally(() => {
        locked.current = false;
        setBusy(false);
      });
  };
  return { chatId, setChatId, canSubmit: chat !== undefined, busy, failed, submit };
}

function ChatSelectForm(props: GitHubPodChatFormProps): ReactNode {
  const { chats, onCancel } = props;
  const { chatId, setChatId, canSubmit, busy, failed, submit } = useChatSelection(props);
  const t = useOptionalWidgetTranslate();
  const id = useId();
  return (
    <form className="acx-add" onSubmit={submit}>
      <div className="acx-field">
        <label className="acx-label" htmlFor={id}>
          {t("githubPods.chooseChat")}
        </label>
        <select
          id={id}
          className="acx-input"
          value={chatId}
          disabled={busy}
          onChange={(event) => setChatId(event.currentTarget.value)}
        >
          <option value="">{t("githubPods.chooseChat")}</option>
          {chats.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.title}
            </option>
          ))}
        </select>
      </div>
      {chats.length === 0 ? <p className="acx-meta">{t("githubPods.noChats")}</p> : null}
      {failed ? <p role="alert">{t("githubPods.connectFailed")}</p> : null}
      <div className="acx-actions">
        <button
          type="submit"
          className="lk-btn lk-btn-primary"
          disabled={busy || !canSubmit}
          aria-label={props.actionLabel}
        >
          {t("githubPods.connect")}
        </button>
        <button type="button" className="lk-btn lk-btn-ghost" onClick={onCancel} disabled={busy}>
          {t("atlassianConnectors.add.cancel")}
        </button>
      </div>
    </form>
  );
}

export function GitHubPodConnectAction({
  podId,
  podName,
  disabled,
}: {
  readonly podId: string;
  readonly podName: string;
  readonly disabled: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const actions = useOptionalChatSessionActions();
  const session = useOptionalChatSessionCatalog();
  const [open, setOpen] = useState(false);
  const [connected, setConnected] = useState(false);
  if (actions === null || session === null) return null;
  const chats = session.chats.filter((chat) => chat.status !== "closed");
  const actionLabel = t("githubPods.connectNamed", { name: podName });
  if (open)
    return (
      <ChatSelectForm
        podId={podId}
        actionLabel={actionLabel}
        chats={chats}
        onChatChanged={actions.replaceChat}
        onDone={() => {
          setConnected(true);
          setOpen(false);
        }}
        onCancel={() => setOpen(false)}
      />
    );
  return (
    <>
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        aria-label={actionLabel}
        disabled={disabled}
        onClick={() => {
          setConnected(false);
          setOpen(true);
        }}
      >
        {t("githubPods.connect")}
      </button>
      {connected ? <output>{t("githubPods.connected")}</output> : null}
    </>
  );
}
