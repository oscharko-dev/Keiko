import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODING_HISTORY_CHANGED,
  notifyCodingHistoryRepositoryRemoved,
  removedRepositoryOf,
} from "./coding-history-events";

describe("coding history events", () => {
  const listener = vi.fn<(event: Event) => void>();

  afterEach(() => {
    window.removeEventListener(CODING_HISTORY_CHANGED, listener);
    listener.mockReset();
  });

  it("names the removed repository in the change event and reads it back", () => {
    window.addEventListener(CODING_HISTORY_CHANGED, listener);

    notifyCodingHistoryRepositoryRemoved("/repos/alpha");

    expect(listener).toHaveBeenCalledOnce();
    const event = listener.mock.calls[0]?.[0];
    expect(event).toBeInstanceOf(CustomEvent);
    expect(event === undefined ? undefined : removedRepositoryOf(event)).toBe("/repos/alpha");
  });

  it.each<[string, Event]>([
    ["a plain change", new Event(CODING_HISTORY_CHANGED)],
    ["an update's task record", new CustomEvent(CODING_HISTORY_CHANGED, { detail: { id: "t" } })],
    ["no detail", new CustomEvent(CODING_HISTORY_CHANGED, { detail: null })],
    ["a scalar detail", new CustomEvent(CODING_HISTORY_CHANGED, { detail: "/repos/alpha" })],
    [
      "a repository that is not a path string",
      new CustomEvent(CODING_HISTORY_CHANGED, { detail: { removedRepository: 7 } }),
    ],
  ])("names no removed repository for %s", (_name, event) => {
    expect(removedRepositoryOf(event)).toBeUndefined();
  });
});
