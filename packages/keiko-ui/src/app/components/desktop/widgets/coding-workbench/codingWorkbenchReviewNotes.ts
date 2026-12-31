import {
  codingWorkbenchReviewDraftId,
  codingWorkbenchReviewDraftTask,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";

export interface ReviewLine {
  readonly reference: string;
  readonly comment: string;
  /** The run whose changes the person read when they wrote or last confirmed the comment. */
  readonly runId?: string | undefined;
}

export interface LineEdit {
  readonly reference: string;
  /** The words Cancel brings back; without any, Cancel removes the line. */
  readonly previous: string | undefined;
  /** What the open field last held. */
  readonly typed: string;
}

export interface MarkedLines {
  readonly items: readonly ReviewLine[];
  readonly edit?: LineEdit | undefined;
}

/**
 * The open edit against the lines as they are now. A saved draft may be read, or another window's
 * version taken, while the field is open: the words it brought are the ones Cancel must leave. An
 * edit whose line is gone has ended.
 */
export function currentEdit(
  items: readonly ReviewLine[],
  edit: LineEdit | undefined,
): LineEdit | undefined {
  const comment = items.find(({ reference }) => reference === edit?.reference)?.comment;
  if (edit === undefined || comment === undefined) return undefined;
  if (comment === edit.typed) return edit;
  const own = `\n${edit.typed}`;
  const joins = edit.typed !== "" && comment.endsWith(own);
  return { ...edit, previous: joins ? comment.slice(0, -own.length) : comment, typed: comment };
}

export function hasWords({ items, edit }: MarkedLines): boolean {
  return Boolean(edit?.previous?.trim()) || items.some(({ comment }) => comment.trim() !== "");
}

/**
 * Whether a marked line may have changed since the person looked at it: the task has run again
 * since, or its latest run is not known.
 */
export function mayHaveChanged({ items }: MarkedLines, runId: string | undefined): boolean {
  return items.some((line) => line.runId !== runId);
}

/** The task the review comments belong to: the conversation, which every run of it shares. */
export function reviewTask(
  run: { readonly conversationId?: string | undefined } | null,
  shownTaskId: string | undefined,
): string | undefined {
  return run?.conversationId ?? shownTaskId;
}

/** The task's private draft that keeps the comments, or undefined where no saved task owns them. */
export function reviewDraftKey(task: string | undefined): string | undefined {
  if (task === undefined) return undefined;
  const key = codingWorkbenchReviewDraftId(task);
  return codingWorkbenchReviewDraftTask(key) === undefined ? undefined : key;
}

/** The comments as their private draft keeps them; no marked line is an empty draft. */
export function reviewDraftText(items: readonly ReviewLine[]): string {
  return items.length === 0 ? "" : JSON.stringify(items);
}

function isReviewLine(value: unknown): value is ReviewLine {
  if (typeof value !== "object" || value === null) return false;
  const { reference, comment, runId } = value as Record<string, unknown>;
  return (
    typeof reference === "string" &&
    typeof comment === "string" &&
    (runId === undefined || typeof runId === "string")
  );
}

function savedLines(text: string): readonly ReviewLine[] {
  if (text === "") return [];
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter(isReviewLine) : [];
  } catch {
    // Not a review draft: there is no comment in it to show, and the log says so.
    reportClientDiagnostic("[keiko] Saved review comments could not be read.");
    return [];
  }
}

function joined(earlier: string, later: string): string {
  if (earlier.trim() === "" || later === earlier) return later;
  return later.trim() === "" ? earlier : `${earlier}\n${later}`;
}

/**
 * Reads the draft back. A draft saved earlier and one written before it was read are joined with a
 * blank line (`durableText`), which JSON text never holds, so both parts are read and no comment of
 * either is dropped. A joined line keeps the run of its earlier comment, so a doubt is never lost.
 */
export function reviewDraftLines(text: string): readonly ReviewLine[] {
  const lines = new Map<string, ReviewLine>();
  for (const line of text.split("\n\n").flatMap(savedLines)) {
    const earlier = lines.get(line.reference);
    lines.set(
      line.reference,
      earlier === undefined ? line : { ...earlier, comment: joined(earlier.comment, line.comment) },
    );
  }
  return [...lines.values()];
}
