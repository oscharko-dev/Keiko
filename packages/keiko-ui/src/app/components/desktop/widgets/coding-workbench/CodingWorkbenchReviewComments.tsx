"use client";

import { useId, useLayoutEffect, useRef, useMemo, useState, type ReactNode } from "react";
import { codingWorkbenchReviewDraftTask } from "@oscharko-dev/keiko-contracts/bff-wire";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { ChatDraftStatus } from "../../ChatDraftStatus";
import { seededDraft } from "../../hooks/chat-draft-state";
import { usePrivateDraft, type ChatDraftPersistence } from "../../hooks/useChatDraft";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { AddLineReference } from "./codingWorkbenchLineComment";
import {
  currentEdit,
  hasWords,
  mayHaveChanged,
  reviewDraftKey,
  reviewDraftLines,
  reviewDraftText,
  type MarkedLines,
  type ReviewLine,
} from "./codingWorkbenchReviewNotes";
import styles from "./CodingWorkbenchWindow.module.css";
import notes from "./CodingWorkbenchReviewComments.module.css";

export interface ReviewReferences extends MarkedLines {
  readonly collect: AddLineReference;
  readonly update: (comment: string) => void;
  readonly finish: (action: "save" | "cancel" | "remove") => void;
  readonly region: React.RefObject<HTMLElement | null>;
  readonly clear: () => void;
  readonly persistence: ChatDraftPersistence | undefined;
  /** A later run may have changed the commented lines. */
  readonly outdated: boolean;
  /** The person looked at the marked lines again and they still fit. */
  readonly confirmLines: () => void;
  readonly text: string;
}

function startComment(
  items: readonly ReviewLine[],
  reference: string,
  runId: string | undefined,
): MarkedLines {
  const present = items.find((item) => item.reference === reference);
  return {
    items: present === undefined ? [...items, { reference, comment: "", runId }] : items,
    edit: { reference, previous: present?.comment, typed: present?.comment ?? "" },
  };
}

function withComment(state: MarkedLines, comment: string): readonly ReviewLine[] {
  return state.items.map((line) =>
    line.reference === state.edit?.reference ? { ...line, comment } : line,
  );
}

function finishEdit(
  state: MarkedLines,
  action: "save" | "cancel" | "remove",
  runId: string | undefined,
): MarkedLines {
  if (action === "save")
    return {
      items: state.items.map((line) =>
        line.reference === state.edit?.reference ? { ...line, runId } : line,
      ),
    };
  if (action === "cancel" && state.edit?.previous !== undefined)
    return { items: withComment(state, state.edit.previous) };
  return { items: state.items.filter((line) => line.reference !== state.edit?.reference) };
}

export type ReviewDraftController = ReturnType<typeof usePrivateDraft>["controller"];

/** Where a review keeps its comments. */
export interface ReviewCustody {
  readonly task: string | undefined;
  /** The task's latest run; marks from an earlier one may point at changed lines. */
  readonly runId: string | undefined;
  /** The window's own drafts: they are saved, flushed on close and guarded on unload together. */
  readonly drafts: ReviewDraftController | undefined;
  /** False until the review was opened: its saved comments are not read before. */
  readonly used: boolean;
}

/**
 * The comments of the task on screen, in the same private draft store as the composer's text: the
 * next run, another task, a closed window, a reload or a crash cost none of them. Without a saved
 * task there is no draft to own them, and they stay with this view.
 */
function useKeptLines({ task, drafts, used }: ReviewCustody): {
  readonly items: readonly ReviewLine[];
  readonly keep: (items: readonly ReviewLine[]) => void;
  readonly persistence: ChatDraftPersistence | undefined;
} {
  const key = used && drafts !== undefined ? reviewDraftKey(task) : undefined;
  const draft = usePrivateDraft(key, "coding-workbench", undefined, drafts);
  const [local, setLocal] = useState("");
  const text = key === undefined ? local : draft.text;
  const items = useMemo(() => reviewDraftLines(text), [text]);
  const keep = (next: readonly ReviewLine[]): void =>
    (key === undefined ? setLocal : draft.setText)(reviewDraftText(next));
  return { items, keep, persistence: key === undefined ? undefined : draft.persistence };
}

function handedOver(items: readonly ReviewLine[]): string {
  return items
    .map(({ reference, comment }) =>
      comment.trim() === "" ? reference : `${reference} ${comment}`,
    )
    .join("\n");
}

// The existing review basket owns the words as well as their line numbers. Escape hides the
// viewer. Neither a close, a file jump nor the next run may discard a note or queue a send.
export function useReviewReferences(custody: ReviewCustody): ReviewReferences {
  const { runId } = custody;
  const { items, keep, persistence } = useKeptLines(custody);
  const [open, setOpen] = useState<MarkedLines["edit"]>();
  const edit = currentEdit(items, open);
  const current: MarkedLines = { items, edit };
  const region = useRef<HTMLElement>(null);
  const trigger = useRef<Element | null>(null);
  const store = (value: MarkedLines): void => {
    keep(value.items);
    setOpen(value.edit);
  };
  return {
    ...current,
    persistence,
    region,
    collect: (reference): void => {
      trigger.current = document.activeElement;
      if (edit?.reference !== reference) store(startComment(items, reference, runId));
    },
    update: (comment): void =>
      store({
        items: withComment(current, comment),
        edit: edit === undefined ? undefined : { ...edit, typed: comment },
      }),
    finish: (action): void => {
      store(finishEdit(current, action, runId));
      if (
        trigger.current instanceof HTMLElement &&
        trigger.current.isConnected &&
        trigger.current.tagName === "BUTTON" &&
        region.current?.contains(trigger.current)
      )
        trigger.current.focus();
      else region.current?.focus();
    },
    clear: (): void => {
      region.current?.focus();
      store({ items: [] });
    },
    outdated: mayHaveChanged(current, runId),
    confirmLines: (): void => {
      region.current?.focus();
      store({ ...current, items: current.items.map((line) => ({ ...line, runId })) });
    },
    text: handedOver(items),
  };
}

function ReviewComment({
  references,
  line,
}: {
  readonly references: ReviewReferences;
  readonly line: ReviewLine;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    field.current?.focus();
  }, [line.reference]);
  return (
    <div className={notes.cmpNote}>
      <label htmlFor={id}>
        {t("codingWorkbench.changes.commentOn", { reference: line.reference })}
      </label>
      <textarea
        ref={field}
        id={id}
        rows={2}
        className={styles.questionInput}
        aria-describedby={`${id}-hint`}
        maxLength={CODING_WORKBENCH_TASK_INTENT_MAX_CHARS}
        value={line.comment}
        onChange={(event) => references.update(event.currentTarget.value)}
      />
      <span className={notes.cmpHelp} id={`${id}-hint`}>
        {t("codingWorkbench.changes.commentHint")}
      </span>
      <Button onClick={() => references.finish("save")} disabled={line.comment.trim() === ""}>
        {t("codingWorkbench.changes.keepComment")}
      </Button>
      <Button variant="ghost" onClick={() => references.finish("cancel")}>
        {t("codingWorkbench.changes.cancelComment")}
      </Button>
      <Button variant="ghost" onClick={() => references.finish("remove")}>
        {t("codingWorkbench.changes.removeLine")}
      </Button>
    </div>
  );
}

function ReviewLines({ references }: { readonly references: ReviewReferences }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <select
      className={notes.cmpLines}
      aria-label={t("codingWorkbench.changes.selected")}
      value={references.edit?.reference ?? ""}
      onChange={(event) => references.collect(event.currentTarget.value)}
    >
      <option value="" disabled>
        {t("codingWorkbench.changes.editComment")}
      </option>
      {references.items.map(({ reference }) => (
        <option key={reference} value={reference}>
          {reference}
        </option>
      ))}
    </select>
  );
}

function DiscardComments({
  keep,
  discard,
}: {
  readonly keep: () => void;
  readonly discard: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    cancel.current?.focus();
  }, []);
  return (
    <div className={styles.cmpReviewFooter}>
      <span>{t("codingWorkbench.changes.discardPrompt")}</span>
      <Button ref={cancel} variant="ghost" onClick={keep}>
        {t("codingWorkbench.changes.keepEditing")}
      </Button>
      <Button variant="danger" onClick={discard}>
        {t("codingWorkbench.changes.discardAll")}
      </Button>
    </div>
  );
}

function useAddReviewLines(
  text: string,
  add: () => void,
): { readonly tooLong: boolean; readonly submit: () => void } {
  const id = useWorkbenchDomId()("coding-workbench-task-intent");
  const [room, setRoom] = useState(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS - 1);
  // Read only this window's composer, including the separator and trailing space used at handoff.
  const submit = (): void => {
    const draft = document.getElementById(id);
    const current = draft instanceof HTMLTextAreaElement ? draft.value : "";
    const remaining = CODING_WORKBENCH_TASK_INTENT_MAX_CHARS - 1 - seededDraft(current, "").length;
    if (text.length > remaining) setRoom(remaining);
    else add();
  };
  return { tooLong: text.length > room, submit };
}

const AlertIcon = Icons.alert;
const InfoIcon = Icons.info;

function LinesMayHaveChanged({ confirm }: { readonly confirm: () => void }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <div className={notes.cmpHelp}>
      <InlineMessage
        compact
        announce
        tone="info"
        icon={<InfoIcon />}
        title={t("codingWorkbench.changes.linesMayHaveChanged")}
        actions={
          <Button variant="ghost" onClick={confirm}>
            {t("codingWorkbench.changes.linesChecked")}
          </Button>
        }
      />
    </div>
  );
}

function NotesTooLong(): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <div className={notes.cmpHelp}>
      <InlineMessage
        compact
        announce
        tone="warn"
        icon={<AlertIcon />}
        title={t("codingWorkbench.changes.notesTooLong")}
      />
    </div>
  );
}

export function ReviewDraftActions({
  references,
  addReferences,
}: {
  readonly references: ReviewReferences;
  readonly addReferences: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const [pending, setPending] = useState<MarkedLines["items"]>();
  const confirm = pending === references.items;
  const line = references.items.find((one) => one.reference === references.edit?.reference);
  const hasNotes = hasWords(references);
  const { tooLong, submit } = useAddReviewLines(references.text, addReferences);
  const clear = useRef<HTMLButtonElement>(null);
  const returnToClear = useRef(false);
  useLayoutEffect(() => {
    if (!confirm && line === undefined && returnToClear.current) clear.current?.focus();
    returnToClear.current = confirm;
  }, [confirm, line]);
  if (confirm)
    return <DiscardComments keep={() => setPending(undefined)} discard={references.clear} />;
  return (
    <div className={`${styles.cmpReviewFooter} ${notes.cmpControls}`}>
      {line === undefined ? null : <ReviewComment line={line} references={references} />}
      {hasNotes || line === undefined ? <ReviewLines references={references} /> : null}
      <ChatDraftStatus persistence={references.persistence} composer />
      {references.outdated ? <LinesMayHaveChanged confirm={references.confirmLines} /> : null}
      {tooLong ? <NotesTooLong /> : null}
      <Button
        ref={clear}
        variant="ghost"
        onClick={() => (hasNotes ? setPending(references.items) : references.clear())}
      >
        {t("codingWorkbench.changes.clearReferences")}
      </Button>
      <Button onClick={submit} disabled={tooLong}>
        {t("codingWorkbench.changes.addReferences", { count: references.items.length })}
      </Button>
    </div>
  );
}

/** Without a marked line the review has no actions, but a draft that was not read or saved shows. */
export function ReviewDraftAlert({
  persistence,
}: Pick<ReviewReferences, "persistence">): ReactNode {
  return (
    <div className={`${styles.cmpReviewFooter} ${notes.cmpControls}`}>
      <ChatDraftStatus persistence={persistence} composer />
    </div>
  );
}

/**
 * A task's comments that could not be saved, once their review is closed: Close waits for them, so
 * the person sees why and can try again. The review of another task may be the one concerned.
 */
export function ReviewDraftNotice({
  drafts,
}: {
  readonly drafts: ReviewDraftController | undefined;
}): ReactNode {
  return drafts === undefined ? null : <UnsavedReviewDraft drafts={drafts} />;
}

function UnsavedReviewDraft({ drafts }: { readonly drafts: ReviewDraftController }): ReactNode {
  const key = drafts.firstUnsavedKey(
    (candidate) => codingWorkbenchReviewDraftTask(candidate) !== undefined,
  );
  const draft = usePrivateDraft(key, "coding-workbench", undefined, drafts);
  return key === undefined ? null : <ChatDraftStatus persistence={draft.persistence} composer />;
}
