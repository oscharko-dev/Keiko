export interface ReviewLine {
  readonly reference: string;
  readonly comment: string;
  /** The run whose changes the person read when they wrote or last confirmed the comment. */
  readonly runId: string | undefined;
}

export interface MarkedLines {
  readonly items: readonly ReviewLine[];
  readonly edit?: { readonly reference: string; readonly previous: string | undefined };
}

export const NO_MARKED_LINES: MarkedLines = { items: [] };

type NotesByTask = ReadonlyMap<string, MarkedLines>;

/**
 * The review comments of one Workbench window, per task. They belong to the window, not to the
 * review that shows them: a new run, another task or a preview replaces that view, and none of
 * these may cost the person their words.
 */
export interface ReviewNotes {
  readonly read: (task: string) => MarkedLines;
  readonly write: (task: string, value: MarkedLines) => void;
  readonly subscribe: (listener: () => void) => () => void;
  /** Identifies the words as they are now, so consent to discard them covers no later ones. */
  readonly unsent: () => object | undefined;
}

export function hasWords({ items, edit }: MarkedLines): boolean {
  return Boolean(edit?.previous?.trim()) || items.some(({ comment }) => comment.trim() !== "");
}

/**
 * Whether a marked line may have changed since the person looked at it: another run is on screen, or
 * the run they read is no longer known, as after another task ran in this Workbench.
 */
export function mayHaveChanged({ items }: MarkedLines, runId: string | undefined): boolean {
  return items.some((line) => line.runId !== runId);
}

/**
 * The task the review comments belong to: the conversation, which every run of it shares. A run
 * outside any task stands for itself.
 */
export function reviewTask(
  run: { readonly runId?: string | undefined; readonly conversationId?: string | undefined } | null,
  shownTaskId: string | undefined,
  repositoryRoot: string | null,
): string {
  return run?.conversationId ?? shownTaskId ?? run?.runId ?? repositoryRoot ?? "";
}

export function createReviewNotes(): ReviewNotes {
  let notes: NotesByTask = new Map();
  const listeners = new Set<() => void>();
  return {
    read: (task) => notes.get(task) ?? NO_MARKED_LINES,
    write: (task, value): void => {
      const next = new Map(notes);
      if (value.items.length === 0) next.delete(task);
      else next.set(task, value);
      notes = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    unsent: () => ([...notes.values()].some(hasWords) ? notes : undefined),
  };
}
