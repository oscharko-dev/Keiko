import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";

/** The person's newest request, with every turn that served it. */
export interface LastRequest {
  readonly tools: readonly CodingSafeActivityTool[];
  readonly startedAt: number;
  /** Nothing was asked before it, so it began with the run. */
  readonly opensRun: boolean;
}

/** Tells one request from the next one of the same run. */
export function lastRequestKey(feed: AvailableCodingSafeActivityFeed | null): string | undefined {
  const request = feed === null ? undefined : lastRequest(feed);
  return feed === null || request === undefined
    ? undefined
    : `${feed.runId}:${String(request.startedAt)}`;
}

/** Whether the feed still holds every turn, message and call of the run. */
export function holdsWholeRun(feed: AvailableCodingSafeActivityFeed): boolean {
  return (
    !feed.truncated &&
    feed.droppedEventCount === 0 &&
    feed.turns.every(({ truncated }) => truncated !== true)
  );
}

/**
 * Keiko continues an accepted request in turns of its own (a missing check, a missing delivery).
 * They belong to the request, as they do for its undo: what failed before a continuation has still
 * not happened after it.
 */
export function lastRequest(feed: AvailableCodingSafeActivityFeed): LastRequest | undefined {
  const asked = feed.turns.findLastIndex(({ messages }) =>
    messages.some(({ role, origin }) => role === "user" && origin === undefined),
  );
  // A feed that lost its older turns may hold continuations only: what it has is what is known.
  const first = Math.max(asked, 0);
  const request = feed.turns[first]?.messages.find(({ role }) => role === "user");
  if (request === undefined) return undefined;
  return {
    tools: feed.turns.slice(first).flatMap(({ tools }) => tools),
    startedAt: Date.parse(request.occurredAt),
    opensRun: asked === 0 && holdsWholeRun(feed),
  };
}
