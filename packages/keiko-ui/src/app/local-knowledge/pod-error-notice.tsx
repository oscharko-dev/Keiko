"use client";

import type { ReactNode } from "react";

import { InlineMessage } from "@/app/components/desktop/widgets/shared/InlineMessage";
import { LevelGlyph } from "./level-glyph";
import { useLocalKnowledgeTranslate as useTranslate } from "./local-knowledge-i18n";

// The title names what did not work; the line below it says why.
const TITLE_KEYS = {
  load: "localKnowledge.failed.load",
  loadList: "localKnowledge.failed.loadList",
  refresh: "localKnowledge.failed.refresh",
  create: "localKnowledge.failed.create",
  createSet: "localKnowledge.failed.createSet",
  action: "localKnowledge.failed.action",
  processing: "localKnowledge.detail.partial.failed.title",
  resume: "localKnowledge.failed.resume",
  settings: "localKnowledge.failed.settings",
  rename: "localKnowledge.failed.rename",
  add: "localKnowledge.failed.add",
  reconnect: "localKnowledge.failed.reconnect",
  manual: "localKnowledge.failed.manual",
  pause: "localKnowledge.failed.pause",
  remove: "localKnowledge.failed.remove",
} as const;

/**
 * Every failed action of the Knowledge Pod screens, as the design system's inline message. An action
 * that waits for a search model change or requires Sync is announced as guidance.
 */
export function PodErrorNotice({
  failed,
  message,
  waits = false,
  syncRequired = false,
  actions,
  id,
}: {
  readonly id?: string;
  readonly failed: keyof typeof TITLE_KEYS;
  readonly message?: string | undefined;
  readonly waits?: boolean;
  readonly syncRequired?: boolean;
  readonly actions?: ReactNode;
}): ReactNode {
  const t = useTranslate();
  if (waits || syncRequired) {
    const tone = syncRequired ? "info" : "warn";
    return (
      <InlineMessage
        {...(id === undefined ? {} : { id })}
        announce
        tone={tone}
        title={t(
          syncRequired
            ? "localKnowledge.pod.action.sync"
            : "localKnowledge.detail.partial.modelChanging.title",
        )}
        body={message}
        icon={<LevelGlyph level={tone} />}
        actions={actions}
      />
    );
  }
  return (
    <InlineMessage
      {...(id === undefined ? {} : { id })}
      role="alert"
      aria-live="assertive"
      tone="danger"
      title={t(TITLE_KEYS[failed])}
      body={message}
      icon={<LevelGlyph level="danger" />}
      actions={actions}
    />
  );
}
