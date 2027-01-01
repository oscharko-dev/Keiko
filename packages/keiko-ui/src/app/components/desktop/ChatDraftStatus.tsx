"use client";

import type { ReactNode } from "react";
import { useOptionalWidgetTranslate, type WidgetMessageKey } from "@/lib/optional-widget-i18n";
import styles from "./ChatWindow.module.css";
import { Icons } from "./Icons";
import { Button } from "./widgets/shared/Button";
import { InlineMessage } from "./widgets/shared/InlineMessage";
import type { ChatDraftPersistence } from "./hooks/useChatDraft";

function saveFailureKey(persistence: ChatDraftPersistence): WidgetMessageKey {
  return persistence.diskFull === true ? "chat.draft.diskFull" : "chat.draft.failed";
}

function readOnlyFailure(persistence: ChatDraftPersistence): boolean {
  return (
    persistence.readOnly === true &&
    (persistence.phase === "load-failed" || persistence.phase === "failed")
  );
}

function draftNoticeKey(
  persistence: ChatDraftPersistence | undefined,
): WidgetMessageKey | undefined {
  if (persistence === undefined) return undefined;
  const { phase, hasUnsavedChanges } = persistence;
  if (phase === "conflict") return "chat.draft.conflict";
  if (phase === "too-large") return "chat.draft.tooLarge";
  if (readOnlyFailure(persistence)) return "chat.draft.readOnly";
  if (phase === "load-failed") {
    return hasUnsavedChanges ? "chat.draft.loadFailedUnsaved" : "chat.draft.loadFailed";
  }
  // A failed save stays visible until a successful read/save resolves it, even if later edits
  // happen to match the last acknowledged text. Hydration failures have their own phase.
  if (phase === "failed") return saveFailureKey(persistence);
  if (hasUnsavedChanges && phase === "unavailable") return "chat.draft.unavailable";
  return undefined;
}

/** Whether a draft has something to tell the person: it was not saved, not loaded or is in conflict. */
export function draftNeedsAttention(persistence: ChatDraftPersistence | undefined): boolean {
  return draftNoticeKey(persistence) !== undefined;
}

function DraftAction({
  composer,
  primary = false,
  disabled,
  onClick,
  children,
}: {
  readonly composer: boolean;
  readonly primary?: boolean;
  readonly disabled: boolean;
  readonly onClick: () => Promise<void>;
  readonly children: string;
}): ReactNode {
  const press = (): void => void onClick();
  if (composer) {
    return (
      <Button size="sm" variant={primary ? "primary" : "ghost"} disabled={disabled} onClick={press}>
        {children}
      </Button>
    );
  }
  return (
    <button type="button" className="cmp-voice-btn" disabled={disabled} onClick={press}>
      {children}
    </button>
  );
}

function ChatDraftActions({
  persistence,
  composer = false,
}: {
  readonly persistence: ChatDraftPersistence;
  readonly composer?: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { phase, pending, retry, keepLocal, restoreSaved } = persistence;
  const failed = phase === "failed" || phase === "unavailable" || phase === "load-failed";
  const shared = { composer, disabled: pending };
  return (
    <>
      {failed ? (
        <DraftAction {...shared} primary onClick={retry}>
          {t(phase === "load-failed" ? "chat.draft.retryLoad" : "chat.draft.retry")}
        </DraftAction>
      ) : null}
      {phase === "conflict" ? (
        <>
          <DraftAction {...shared} primary onClick={keepLocal}>
            {t("chat.draft.keepLocal")}
          </DraftAction>
          <DraftAction {...shared} onClick={restoreSaved}>
            {t("chat.draft.useSaved")}
          </DraftAction>
        </>
      ) : null}
    </>
  );
}

// design-system/messages.html#mapping. Draft edits that need a choice or shortening use Warning.
// A failed save or load uses Error.
function draftNoticeTitle(phase: ChatDraftPersistence["phase"]): WidgetMessageKey {
  if (phase === "conflict") return "chat.draft.title.conflict";
  return phase === "load-failed" ? "chat.draft.title.notLoaded" : "chat.draft.title.notSaved";
}

/** The Chat's form under the input (messages.html#composer): the shared compact inline message. */
function ComposerDraftStatus({
  persistence,
  notice,
}: {
  readonly persistence: ChatDraftPersistence;
  readonly notice: WidgetMessageKey;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const needsEdit = persistence.phase === "conflict" || persistence.phase === "too-large";
  const Mark = needsEdit ? Icons.alert : Icons.error;
  return (
    <InlineMessage
      role="alert"
      compact
      tone={needsEdit ? "warn" : "danger"}
      icon={<Mark size={18} />}
      title={t(draftNoticeTitle(persistence.phase))}
      body={t(notice)}
      actions={<ChatDraftActions persistence={persistence} composer />}
    />
  );
}

export function ChatDraftStatus({
  persistence,
  composer = false,
}: {
  readonly persistence: ChatDraftPersistence | undefined;
  readonly composer?: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const notice = draftNoticeKey(persistence);
  if (notice === undefined || persistence === undefined) return null;
  if (composer) return <ComposerDraftStatus persistence={persistence} notice={notice} />;
  return (
    <div className={styles.cmpDraftNotice} role="alert">
      <span>{t(notice)}</span>
      <ChatDraftActions persistence={persistence} />
    </div>
  );
}
