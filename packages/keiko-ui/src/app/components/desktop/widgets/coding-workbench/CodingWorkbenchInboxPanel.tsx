"use client";

import type { ReactNode } from "react";
import { CodingWorkbenchReadPanel } from "./CodingWorkbenchReadPanel";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import type { CodingWorkbenchRuntimeInboxAction } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import { useCodingWorkbenchInbox } from "@/lib/useCodingWorkbenchInbox";
import { CodingWorkbenchInbox } from "./CodingWorkbenchInbox";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchInbox.module.css";

const ErrorIcon = Icons.error;

export interface CodingWorkbenchInboxPanelProps {
  readonly runId: string | undefined;
  /** The run's turn is running: the only time the runtime holds messages it has not taken yet. */
  readonly running: boolean;
  /** The run's profile takes a message while a turn runs (`promptInputs.delivery`). */
  readonly offered: boolean;
  readonly revision: number | undefined;
  /** Changes when the turn takes a waiting message (`deliveredMessageSignal`). */
  readonly deliveredSignal: number | null;
  /** A runtime mutation is in flight: the controls wait instead of racing it. */
  readonly busy: boolean;
  readonly onAction: (action: CodingWorkbenchRuntimeInboxAction, itemId: string) => void;
  readonly panel?: {
    readonly open: boolean;
    readonly onOpen: () => void;
    readonly onClose: () => void;
  };
}

/**
 * The messages waiting for the running turn (S07), read from their authenticated channel and shown
 * above the composer with Cancel and Send now. The hook and the list live here so the Workbench
 * window only mounts one element; an action goes through the window's one mutation queue.
 */
export function CodingWorkbenchInboxPanel({
  runId,
  running,
  offered,
  revision,
  deliveredSignal,
  busy,
  onAction,
  panel,
}: CodingWorkbenchInboxPanelProps): ReactNode {
  const inbox = useCodingWorkbenchInbox({
    runId,
    live: running,
    offered,
    revision,
    deliveredSignal,
  });
  const contents = (
    <CodingWorkbenchInbox
      status={inbox.status}
      items={inbox.items}
      busy={busy}
      onCancel={(itemId): void => onAction("cancel", itemId)}
      onSendNow={(itemId): void => onAction("promote", itemId)}
      onRetry={inbox.retry}
    />
  );
  if (panel === undefined) return contents;
  return (
    <InboxView panel={panel} inbox={inbox} available={running && offered}>
      {contents}
    </InboxView>
  );
}

interface InboxViewProps {
  readonly panel: NonNullable<CodingWorkbenchInboxPanelProps["panel"]>;
  readonly inbox: ReturnType<typeof useCodingWorkbenchInbox>;
  readonly available: boolean;
  readonly children: ReactNode;
}

// The composer's notice is a button; what arrives while the Inbox is closed is said beside it.
function InboxNotice({
  text,
  panel,
}: {
  readonly text: string;
  readonly panel: InboxViewProps["panel"];
}): ReactNode {
  return (
    <>
      <output className="sr-only">{panel.open ? "" : text}</output>
      {text === "" ? null : (
        <Button variant="ghost" size="sm" onClick={panel.onOpen}>
          {text}
        </Button>
      )}
    </>
  );
}

/** The failed read, said above the composer with its way out, in the shared notice. */
function InboxReadFailure({ retry }: { readonly retry: () => void }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <InlineMessage
      compact
      announce
      tone="danger"
      icon={<ErrorIcon size={16} />}
      title={t("codingWorkbench.inbox.error")}
      actions={
        <Button size="sm" onClick={retry}>
          {t("codingWorkbench.inbox.retry")}
        </Button>
      }
    />
  );
}

function waitingText(count: number, t: ReturnType<typeof useCodingWorkbenchTranslate>): string {
  if (count === 0) return "";
  return t(count === 1 ? "codingWorkbench.inbox.summary.one" : "codingWorkbench.inbox.summary", {
    count,
  });
}

function InboxView({ panel, inbox, available, children }: InboxViewProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const failed = inbox.status === "error";
  const text = failed ? t("codingWorkbench.inbox.error") : waitingText(inbox.items.length, t);
  const pendingLabel = available
    ? "codingWorkbench.inbox.loading"
    : "codingWorkbench.inbox.inactive";
  const emptyLabel = inbox.status === "ready" ? "codingWorkbench.inbox.empty" : pendingLabel;
  return (
    <>
      {failed && !panel.open ? (
        <InboxReadFailure retry={inbox.retry} />
      ) : (
        <InboxNotice text={text} panel={panel} />
      )}
      {panel.open ? (
        <CodingWorkbenchReadPanel
          title={t("codingWorkbench.inbox.title")}
          closeLabel={t("codingWorkbench.inbox.close")}
          onClose={panel.onClose}
        >
          {text !== "" ? (
            children
          ) : (
            <output className={styles.cmpInboxSummary}>{t(emptyLabel)}</output>
          )}
        </CodingWorkbenchReadPanel>
      ) : null}
    </>
  );
}
