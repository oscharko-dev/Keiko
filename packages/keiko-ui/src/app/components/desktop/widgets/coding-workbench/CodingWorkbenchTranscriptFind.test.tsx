import { render, screen, waitFor } from "@testing-library/react";
import { createRef, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  TranscriptFind,
  TranscriptSearch,
  useTranscriptMatches,
} from "./CodingWorkbenchTranscriptFind";

function List({ query, count }: { readonly query: string; readonly count: number }): ReactNode {
  useTranscriptMatches(query, count);
  return null;
}

// Saved messages and the live run are two lists. Review of #4923: each spoke for itself, so
// "no matching messages" stood beside the other list's hits.
describe("one answer for a search over two lists", () => {
  const search = (query: string, ...counts: readonly (readonly [string, number])[]): ReactNode => (
    <TranscriptSearch search={query}>
      <TranscriptFind input={createRef()} value={query} onChange={vi.fn()} onClose={vi.fn()} />
      {counts.map(([listQuery, count], index) => (
        <List key={index} query={listQuery} count={count} />
      ))}
    </TranscriptSearch>
  );
  const nothing = (): boolean =>
    screen.getByRole("status").textContent?.includes("No matching messages.") === true;

  it.each([
    [
      "one list matches",
      [
        ["x", 0],
        ["x", 2],
      ],
      false,
    ],
    [
      "no list matches",
      [
        ["x", 0],
        ["x", 0],
      ],
      true,
    ],
    [
      "one list still works on the earlier query",
      [
        ["x", 0],
        ["", 0],
      ],
      true,
    ],
    [
      "a list has not answered this query yet",
      [
        ["x", 0],
        ["earlier", 0],
      ],
      false,
    ],
    ["there is nothing to search", [], true],
  ] as const)("%s", async (_name, counts, expected) => {
    render(search(" X ", ...counts));
    await waitFor(() => expect(nothing()).toBe(expected));
  });

  it("says nothing without a query, and forgets a list that went away", async () => {
    const view = render(search("", ["", 0]));
    expect(nothing()).toBe(false);
    view.rerender(search("x", ["x", 0], ["x", 3]));
    await waitFor(() => expect(nothing()).toBe(false));
    view.rerender(search("x", ["x", 0]));
    await waitFor(() => expect(nothing()).toBe(true));
  });
});
