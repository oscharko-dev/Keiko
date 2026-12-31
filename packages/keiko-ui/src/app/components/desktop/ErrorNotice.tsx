"use client";

import { useId, useState } from "react";
import type { ReactNode } from "react";
import { CopyButton } from "./copy/CopyButton";
import { Icons } from "./Icons";
import {
  isSetupNotice,
  noticeLevel,
  toUserErrorNotice,
  type UserErrorNotice,
} from "./format-error";
import { SupportReportButton } from "./SupportReportButton";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffCodeErrorKind, bffRequestErrorKind } from "@/lib/http";
import { ANSWER_ENDED_WITH_SESSION } from "@/lib/api-shared-primitives";
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import { AnswerEndedWithSession, BrowserSessionWait } from "./BrowserSessionWait";
import { isJiraPodWait, JiraPodWait } from "./JiraPodWait";
import type { ClientOnlySupportReportInput } from "@oscharko-dev/keiko-contracts/runtime/observability";
import styles from "./ErrorNotice.module.css";
import actionStyles from "./SupportReportButton.module.css";
import { InlineMessage } from "./widgets/shared/InlineMessage";
import { requestModelSettings } from "./widgets/panels/settingsPanelEvents";

const LEVEL_ICONS = {
  hint: Icons.cube,
  info: Icons.info,
  warn: Icons.warning,
  danger: Icons.error,
} as const;

// The next step of these codes is the list of models in Settings.
const MODEL_SETTINGS_ACTIONS: Readonly<
  Record<string, "chat.error.modelNotReady.action" | "chat.error.openModels">
> = {
  CONVERSATION_MODEL_NOT_READY: "chat.error.modelNotReady.action",
  NO_MODEL: "chat.error.openModels",
  MODEL_SELECTION_HELD: "chat.error.openModels",
  MODEL_SELECTION_REMOVED: "chat.error.openModels",
  MODEL_NOT_READY: "chat.error.openModels",
  MODEL_CHECK_COOLDOWN: "chat.error.openModels",
};

interface ErrorNoticeProps {
  readonly error: unknown;
  readonly fallback: string;
  readonly id?: string | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly dismissible?: boolean | undefined;
}

function ErrorNoticeReportAction({
  notice,
  noticeKey,
  failure,
}: {
  readonly notice: UserErrorNotice;
  readonly noticeKey: string;
  readonly failure: () => ClientOnlySupportReportInput["failure"];
}): ReactNode {
  return (
    <SupportReportButton
      key={noticeKey}
      correlationId={notice.correlationId}
      errorKey={noticeKey}
      failure={failure}
      clientOnly={notice.correlationId === undefined}
      disposeOnUnmount={notice.correlationId === undefined}
    />
  );
}

function noticeFailure(
  error: unknown,
  notice: UserErrorNotice,
): ClientOnlySupportReportInput["failure"] {
  const kind = bffRequestErrorKind(error);
  return {
    errorEvidence: clientErrorEvidence(error),
    errorKind: kind === "unknown" ? bffCodeErrorKind(notice.code) : kind,
    context: [],
  };
}

/** What the person can pass on: the code and the support id, as they stand in the notice. */
function noticeReferences(notice: UserErrorNotice, t: I18nTranslate): readonly string[] {
  if (isSetupNotice(notice)) return [];
  return [
    ...(notice.code === undefined ? [] : [notice.code]),
    ...(notice.correlationId === undefined
      ? []
      : [t("chat.error.supportId", { correlationId: notice.correlationId })]),
  ];
}

function NoticeBody({
  notice,
  references,
}: {
  readonly notice: UserErrorNotice;
  readonly references: readonly string[];
}): ReactNode {
  return (
    <>
      {notice.message}
      {notice.remediation === undefined ? null : <> {notice.remediation}</>}
      {references.map((reference) => (
        <span key={reference} className={styles.cmpReference}>
          {reference}
        </span>
      ))}
    </>
  );
}

function ModelSettingsAction({ code }: { readonly code: string | undefined }): ReactNode {
  const t = useTranslate();
  const label = code === undefined ? undefined : MODEL_SETTINGS_ACTIONS[code];
  if (label === undefined) return null;
  return (
    <span className={actionStyles.cmpControl}>
      <button type="button" className={actionStyles.cmpAction} onClick={requestModelSettings}>
        {t(label)}
      </button>
    </span>
  );
}

function ErrorNoticeActions({
  notice,
  noticeKey,
  failure,
  references,
}: {
  readonly notice: UserErrorNotice;
  readonly noticeKey: string;
  readonly failure: () => ClientOnlySupportReportInput["failure"];
  readonly references: readonly string[];
}): ReactNode {
  const settings = <ModelSettingsAction code={notice.code} />;
  if (isSetupNotice(notice)) return settings;
  const words = [notice.title, notice.message, notice.remediation, ...references];
  const text = words.filter((line) => line !== undefined).join("\n");
  return (
    <>
      {settings}
      <ErrorNoticeReportAction notice={notice} noticeKey={noticeKey} failure={failure} />
      {/* A new error starts with a button that has copied nothing yet. */}
      <CopyButton key={text} what="error" text={text} />
    </>
  );
}

function ErrorNotice({
  notice,
  noticeKey,
  failure,
  id,
  onDismiss,
  dismissible = true,
}: {
  readonly notice: UserErrorNotice;
  readonly noticeKey: string;
  readonly failure: () => ClientOnlySupportReportInput["failure"];
  readonly id?: string | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly dismissible?: boolean | undefined;
}): ReactNode {
  const t = useTranslate();
  const [dismissedKey, setDismissedKey] = useState<string | undefined>();
  if (dismissedKey === noticeKey) return null;
  const references = noticeReferences(notice, t);
  const level = noticeLevel(notice.code);
  const LevelIcon = LEVEL_ICONS[level];
  const dismiss = (): void => {
    setDismissedKey(noticeKey);
    onDismiss?.();
  };
  return (
    <div id={id} className={styles.cmpNotice} data-error-notice="">
      <InlineMessage
        compact
        tone={level}
        announce={level === "danger" || level === "warn" ? "now" : true}
        icon={<LevelIcon size={16} />}
        title={notice.title}
        body={<NoticeBody notice={notice} references={references} />}
        close={dismissible ? { label: t("common.dismissError"), onClose: dismiss } : undefined}
        actions={
          <ErrorNoticeActions
            notice={notice}
            noticeKey={noticeKey}
            failure={failure}
            references={references}
          />
        }
      />
    </div>
  );
}

function useNoticeOccurrence(error: unknown): string {
  const instance = useId();
  const [previous, setPrevious] = useState({ error, occurrence: 0 });
  if (!Object.is(previous.error, error)) {
    const occurrence = previous.occurrence + 1;
    setPrevious({ error, occurrence });
    return `${instance}:${occurrence}`;
  }
  return `${instance}:${previous.occurrence}`;
}

export function ErrorNoticeFromError({
  error,
  fallback,
  id,
  onDismiss,
  dismissible,
}: ErrorNoticeProps): ReactNode {
  const occurrence = useNoticeOccurrence(error);
  const notice = toUserErrorNotice(error, fallback);
  if (error === ANSWER_ENDED_WITH_SESSION) {
    return (
      <div className={styles.cmpSessionWait}>
        <AnswerEndedWithSession id={id} onDismiss={onDismiss} />
      </div>
    );
  }
  if (isBrowserSessionWait(error)) {
    return (
      <div className={styles.cmpSessionWait}>
        <BrowserSessionWait id={id} />
      </div>
    );
  }
  if (isJiraPodWait(notice.code)) {
    return (
      <div className={styles.cmpSessionWait}>
        <JiraPodWait
          key={occurrence}
          code={notice.code}
          id={id}
          onDismiss={onDismiss}
          dismissible={dismissible}
        />
      </div>
    );
  }
  return (
    <ErrorNotice
      id={id}
      notice={notice}
      noticeKey={`${occurrence}:${notice.correlationId ?? ""}`}
      failure={() => noticeFailure(error, notice)}
      onDismiss={onDismiss}
      dismissible={dismissible}
    />
  );
}
