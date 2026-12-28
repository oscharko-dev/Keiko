"use client";

// The Coding History change event: one window-wide name and the shape of its detail. It holds no
// network access, so a test that replaces the history API keeps the real protocol (#4666).

/** An update's event carries the server's task record, so an open session shows it at once. */
export const CODING_HISTORY_CHANGED = "keiko:coding-history-changed";

/** A branch confirmation publishes only identity. Each open task reads the latest record itself. */
export function notifyCodingHistoryTaskChanged(taskId: string): void {
  window.dispatchEvent(
    new CustomEvent(CODING_HISTORY_CHANGED, { detail: { changedTaskId: taskId } }),
  );
}

export function changedTaskIdOf(event: Event): string | undefined {
  if (!(event instanceof CustomEvent)) return undefined;
  const detail: unknown = event.detail;
  return typeof detail === "object" &&
    detail !== null &&
    "changedTaskId" in detail &&
    typeof detail.changedTaskId === "string"
    ? detail.changedTaskId
    : undefined;
}

/**
 * A repository removed together with its Coding History is named in the event, so a window that
 * shows or follows one of its tasks lets go of it instead of reading a task that no longer exists.
 */
export function notifyCodingHistoryRepositoryRemoved(projectPath: string): void {
  window.dispatchEvent(
    new CustomEvent(CODING_HISTORY_CHANGED, { detail: { removedRepository: projectPath } }),
  );
}

/** The repository a history change removed, or undefined for any other change. */
export function removedRepositoryOf(event: Event): string | undefined {
  if (!(event instanceof CustomEvent)) return undefined;
  const detail: unknown = event.detail;
  return typeof detail === "object" &&
    detail !== null &&
    "removedRepository" in detail &&
    typeof detail.removedRepository === "string"
    ? detail.removedRepository
    : undefined;
}
