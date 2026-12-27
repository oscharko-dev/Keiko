"use client";

// A source connection the workspace could not make, shown in the notice row. The level comes from
// the state (design-system/messages.html#mapping): a limit the person can act on waits on them, it
// is not a failure. It never times out (messages.html#hints): the person closes it, or the workspace
// takes it away once a connection succeeds or a window is free. Loaded on demand, so the first load
// carries the state only.

import { useEffect, type ReactNode } from "react";
import { useTranslate } from "@/lib/i18n";
import { useOptionalAnnouncer } from "./context/AnnouncerContext";
import { Icons } from "./Icons";
import { InlineMessage } from "./widgets/shared/InlineMessage";

export interface ConnectionNotice {
  readonly tone: "danger" | "warn" | "hint";
  readonly title: string;
  readonly body?: string;
  /** Set for a full workspace: the notice goes once fewer windows than this are open. */
  readonly goesBelowWindows?: number;
}

const MARKS = { danger: Icons.error, warn: Icons.warning, hint: Icons.info } as const;

export function SourceConnectionNotice({
  notice,
  onDismiss,
  onForget,
}: {
  readonly notice: ConnectionNotice;
  readonly onDismiss: () => void;
  readonly onForget: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const Mark = MARKS[notice.tone];
  // A failure is an alert of its own. The rest is spoken by the app's standing live region: a
  // region that mounts already filled is often not announced.
  const { announce } = useOptionalAnnouncer();
  useEffect(() => {
    if (notice.tone !== "danger") announce([notice.title, notice.body].join(" ").trim());
  }, [announce, notice]);
  return (
    <InlineMessage
      data-connection-notice=""
      compact
      tone={notice.tone}
      icon={<Mark size={16} />}
      title={notice.title}
      body={notice.body}
      announce={notice.tone === "danger" ? "now" : false}
      actions={
        onForget === undefined ? undefined : (
          <button type="button" className="dlg-btn" onClick={onForget}>
            {t("chat.grounding.forgetConnection")}
          </button>
        )
      }
      close={{ label: t("workspace.notice.dismiss"), onClose: onDismiss }}
    />
  );
}
