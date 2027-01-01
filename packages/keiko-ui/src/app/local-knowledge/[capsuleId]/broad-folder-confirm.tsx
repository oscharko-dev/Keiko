"use client";

// The one question before a broad folder enters a pod (design-system/knowledge-pods.html#create):
// a whole top-level folder (home, any folder directly in it, a drive) or a folder with very many files
// is added only once the person saw how many files it holds. The server sends one reason for all of
// those places, so its title names none of them. A calm, neutral hint, never red: nothing
// failed, the person only confirms what they picked. Cancel takes the focus, so Return never adds a
// whole Desktop by accident. Used by Add documents and by Change folder alike. Both sit low in the pod
// page, so the question scrolls into sight whole: a hint below the window's edge is a question nobody
// was asked.

import { useEffect, useEffectEvent, useRef, type ReactNode, type RefObject } from "react";
import type { LocalKnowledgeSourceConfirmation } from "@oscharko-dev/keiko-contracts";
import { formatCount } from "@/lib/format";
import { useLocale, type Locale } from "@/lib/i18n";
import { Icons } from "@/app/components/desktop/Icons";
import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { InlineMessage } from "@/app/components/desktop/widgets/shared/InlineMessage";
import type { I18nTranslate } from "../local-knowledge-i18n";

const FolderIcon = Icons.folder;

/** The last segment of a folder path, as the person knows it from the dialog. */
export function folderNameOf(path: string): string {
  // A plain scan, not a trailing-separator regex: linear on any input.
  let end = path.length;
  while (end > 0 && (path[end - 1] === "/" || path[end - 1] === "\\")) end -= 1;
  const trimmed = path.slice(0, end);
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
  return name === "" ? path : name;
}

function broadFolderTitle(
  folder: string,
  confirmation: LocalKnowledgeSourceConfirmation,
  t: I18nTranslate,
): string {
  if (confirmation.reason === "location") {
    return t("localKnowledge.add.broad.title.location", { folder });
  }
  const key = confirmation.capped
    ? "localKnowledge.add.broad.title.partial"
    : "localKnowledge.add.broad.title.count";
  return t(key, { folder });
}

function broadFolderText(
  confirmation: LocalKnowledgeSourceConfirmation,
  t: I18nTranslate,
  locale: Locale,
): string {
  if (confirmation.reason === "location" && confirmation.capped && confirmation.fileCount === 0) {
    return t("localKnowledge.add.broad.text.location");
  }
  // An interrupted estimate can also have no count.
  if (confirmation.capped && confirmation.fileCount === 0) {
    return t("localKnowledge.add.broad.text.unknown");
  }
  const one = confirmation.fileCount === 1;
  const partial = one
    ? "localKnowledge.add.broad.text.more.one"
    : "localKnowledge.add.broad.text.more";
  const exact = one
    ? "localKnowledge.add.broad.text.exact.one"
    : "localKnowledge.add.broad.text.exact";
  return t(confirmation.capped ? partial : exact, {
    count: formatCount(confirmation.fileCount, locale),
  });
}

export interface BroadFolderConfirmProps {
  readonly folderPath: string;
  /** The open question, or null when nothing waits for an answer. */
  readonly confirmation: LocalKnowledgeSourceConfirmation | null;
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  /** Where the keyboard goes on once the answered question is gone. */
  readonly returnFocus: () => HTMLElement | null;
  readonly t: I18nTranslate;
}

/**
 * The answered question disappears with the focused button in it. Without a new place the keyboard
 * would start at the top of the page; anything that took focus meanwhile keeps it.
 */
function useReturnFocus({
  confirmation,
  busy,
  returnFocus,
}: BroadFolderConfirmProps): RefObject<boolean> {
  const answered = useRef(false);
  const focusReturn = useEffectEvent((): void => {
    if (document.activeElement === null || document.activeElement === document.body) {
      returnFocus()?.focus();
    }
  });
  useEffect(() => {
    if (confirmation !== null || busy || !answered.current) return;
    answered.current = false;
    focusReturn();
  }, [confirmation, busy]);
  return answered;
}

export function BroadFolderConfirm(props: BroadFolderConfirmProps): ReactNode {
  const answered = useReturnFocus(props);
  if (props.confirmation === null) return null;
  const answer = (act: () => void) => (): void => {
    answered.current = true;
    act();
  };
  return (
    <BroadFolderQuestion
      {...props}
      confirmation={props.confirmation}
      onConfirm={answer(props.onConfirm)}
      onCancel={answer(props.onCancel)}
    />
  );
}

function BroadFolderQuestion(
  props: BroadFolderConfirmProps & { readonly confirmation: LocalKnowledgeSourceConfirmation },
): ReactNode {
  const { confirmation, t } = props;
  const locale = useLocale();
  const questionRef = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // The question first, so its title shows too; the focus then scrolls only if Cancel is still out
    // of sight (a window lower than the question).
    questionRef.current?.scrollIntoView({ block: "nearest" });
    cancelRef.current?.focus();
  }, [confirmation]);
  const title = broadFolderTitle(folderNameOf(props.folderPath), confirmation, t);
  return (
    <InlineMessage
      ref={questionRef}
      title={title}
      body={broadFolderText(confirmation, t, locale)}
      icon={<FolderIcon size={16} />}
      data-docs-wide="true"
      actions={
        <>
          <Button ref={cancelRef} variant="ghost" disabled={props.busy} onClick={props.onCancel}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="ghost"
            disabled={props.busy}
            aria-busy={props.busy}
            onClick={props.onConfirm}
          >
            {t("localKnowledge.add.broad.confirm")}
          </Button>
        </>
      }
    />
  );
}
