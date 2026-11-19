// Issues #211 and #4214 — tests for MemoryListContent: the one plain list of what Keiko knows.
// Search, direct delete with focus hand-off, old proposed records shown as not used, plain-word
// provenance (no source codes), empty/error states, entry points, a11y.
//
// KEIKO-0650: the earlier MemoryList URL-state-sync wrapper was removed as dead code once every
// production caller moved to MemoryListContent with explicit props; the tests render it directly.

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { MemoryListContent } from "./MemoryList";
import { deferred } from "./__tests__/test-support";
import {
  deleteMemory,
  editMemory,
  forgetMemory,
  type MemoryDeleteResponse,
  type MemoryListResponse,
} from "@/lib/memory-api";
import type { MemoryRecord, MemoryId } from "@oscharko-dev/keiko-contracts";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }): React.ReactNode => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeMemoryId(n: number): MemoryId {
  return `mem-${n.toString()}` as MemoryId;
}

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: makeMemoryId(1),
    schemaVersion: "1",
    scope: { kind: "global" },
    type: "preference",
    body: "Always use TypeScript strict mode.",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: 1_700_000_000_000,
      confidence: 0.9,
      sensitivity: "public",
    },
    validity: { validFrom: 1_700_000_000_000 },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeListResponse(records: readonly MemoryRecord[]): MemoryListResponse {
  return { memories: records, total: records.length, limit: 50, offset: 0 };
}

function fetchWith(records: readonly MemoryRecord[]): () => Promise<MemoryListResponse> {
  return vi.fn().mockResolvedValue(makeListResponse(records));
}

const emptyFetch = vi.fn().mockResolvedValue(makeListResponse([]));

// A delete the real client would settle: it tells every open view the record is gone.
function settledDelete(id: MemoryId): Promise<MemoryDeleteResponse> {
  return deleteMemory(id, () =>
    Promise.resolve({ deleted: true, memoryId: id, memoryIds: [id], count: 1 }),
  );
}

// A vault that forgets what is deleted, so the reload a delete triggers returns the shorter list.
function vaultWith(records: readonly MemoryRecord[]): {
  readonly fetchImpl: () => Promise<MemoryListResponse>;
  readonly deleteImpl: Mock<typeof deleteMemory>;
} {
  let stored = [...records];
  return {
    fetchImpl: (): Promise<MemoryListResponse> => Promise.resolve(makeListResponse(stored)),
    deleteImpl: vi.fn<typeof deleteMemory>((id) => {
      stored = stored.filter((record) => record.id !== id);
      return settledDelete(id);
    }),
  };
}

// The default (non-workspace-window) mode: rows render as real <a href> links, and the "back to
// workspace" link is shown.
function renderDefaultList(
  fetchMemoriesImpl: () => Promise<MemoryListResponse>,
  extra: Partial<React.ComponentProps<typeof MemoryListContent>> = {},
): ReturnType<typeof render> {
  return render(
    <MemoryListContent
      query=""
      onQueryChange={vi.fn()}
      fetchMemoriesImpl={fetchMemoriesImpl}
      showWorkspaceBackLink
      {...extra}
    />,
  );
}

beforeEach(() => {
  emptyFetch.mockReset().mockResolvedValue(makeListResponse([]));
});

// ---------------------------------------------------------------------------
// What is asked of the server
// ---------------------------------------------------------------------------

describe("MemoryListContent — what is listed", () => {
  it("asks for the query and only the entries Keiko knows or holds back unused", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(makeListResponse([]));
    renderDefaultList(fetchImpl, { query: "excel" });
    await waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledWith({
        query: "excel",
        status: ["accepted", "proposed"],
      });
    });
  });

  it("offers no type, status, scope or sensitivity filter and no retired view", async () => {
    renderDefaultList(fetchWith([makeRecord()]));
    await screen.findByText("Always use TypeScript strict mode.");
    expect(screen.getByRole("searchbox", { name: "Search" })).toBeInTheDocument();
    for (const name of [
      /consolidation/i,
      /review queue/i,
      /health scan/i,
      /autonomy/i,
      /budget/i,
      /scope/i,
      /sensitivity/i,
    ]) {
      expect(screen.queryByText(name)).not.toBeInTheDocument();
    }
    expect(screen.queryAllByRole("group")).toHaveLength(0);
  });
});

// UI walk (#4206): a minimized MemoriaViva window stays mounted and hidden. A fact Keiko forgot or
// learned meanwhile must show when the window is shown again, not the list of its first mount.
describe("MemoryListContent — shown again", () => {
  type SizeCallback = (entries: { contentRect: { width: number; height: number } }[]) => void;
  let observed: SizeCallback | undefined;

  beforeEach(() => {
    observed = undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: SizeCallback) {
          observed = callback;
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
    return (): void => {
      vi.unstubAllGlobals();
    };
  });

  const size = (width: number, height: number): void => {
    observed?.([{ contentRect: { width, height } }]);
  };

  it("reloads when a hidden list is shown again, and only then", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(makeListResponse([makeRecord({ body: "Uses Excel" })]))
      .mockResolvedValue(makeListResponse([makeRecord({ body: "Leads credit risk" })]));
    renderDefaultList(fetchImpl);
    await waitFor(() => {
      expect(screen.getByText("Uses Excel")).toBeInTheDocument();
    });
    size(600, 400);
    size(640, 400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    size(0, 0);
    size(600, 400);
    await waitFor(() => {
      expect(screen.getByText("Leads credit risk")).toBeInTheDocument();
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("MemoryListContent — loading state", () => {
  it("hides obsolete edited text without detaching a focused record after an edit", async () => {
    {
      const record = makeRecord({ body: "Obsolete private preference" });
      const edited = { ...record, body: "Corrected preference" };
      const reload = deferred<MemoryListResponse>();
      const load = vi
        .fn()
        .mockResolvedValueOnce(makeListResponse([record]))
        .mockReturnValueOnce(reload.promise);
      renderDefaultList(load);
      const row = await screen.findByRole("link", { name: /Obsolete private preference/u });
      row.focus();
      await act(async () => {
        await editMemory(record.id, { body: edited.body }, async () => ({ memory: edited }));
      });

      expect(screen.queryByText(record.body)).not.toBeInTheDocument();
      expect(row).toHaveFocus();
      await act(async () => reload.resolve(makeListResponse([edited])));
      expect(row).toHaveTextContent(edited.body);
      expect(document.activeElement).toBe(row);
    }
  });

  it("reloads the open list after forgetting in another surface and discards its older response", async () => {
    const forgotten = makeRecord({ body: "Forgotten from a different surface" });
    const retained = makeRecord({ id: makeMemoryId(2), body: "Still in the vault" });
    const original = deferred<MemoryListResponse>();
    const reload = deferred<MemoryListResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce(makeListResponse([forgotten, retained]))
      .mockReturnValueOnce(original.promise)
      .mockReturnValueOnce(reload.promise);
    const { rerender } = renderDefaultList(load);
    expect(await screen.findByText(forgotten.body)).toBeInTheDocument();
    rerender(
      <MemoryListContent
        query="vault"
        onQueryChange={vi.fn()}
        fetchMemoriesImpl={load}
        showWorkspaceBackLink
      />,
    );

    await act(async () => {
      await forgetMemory(forgotten.id, async () => ({
        forgotten: true,
        memoryIds: [forgotten.id],
        count: 1,
      }));
    });

    expect(load).toHaveBeenCalledTimes(3);
    expect(screen.getByText(retained.body)).toBeInTheDocument();
    expect(screen.queryByText(forgotten.body)).not.toBeInTheDocument();
    await act(async () => original.resolve(makeListResponse([forgotten, retained])));
    expect(screen.queryByText(forgotten.body)).not.toBeInTheDocument();
    await act(async () => reload.resolve(makeListResponse([retained])));
    expect(screen.getByText(retained.body)).toBeInTheDocument();
  });

  it("shows loading indicator initially", () => {
    renderDefaultList(fetchWith([]));
    // Two status regions exist (loading indicator + result summary live region, uiux-fix F035) —
    // assert the visible loading message directly.
    expect(screen.getByText("Loading memories…")).toBeInTheDocument();
  });

  it("keeps the previous list visible during a refetch (stale-while-revalidate)", async () => {
    let resolveSecond: (() => void) | undefined;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(makeListResponse([makeRecord({ body: "Stable memory" })]))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = () => {
              resolve(makeListResponse([makeRecord({ body: "Stable memory" })]));
            };
          }),
      );
    const { rerender } = renderDefaultList(fetchImpl);
    await waitFor(() => {
      expect(screen.getByText("Stable memory")).toBeInTheDocument();
    });

    // A new query triggers a reload.
    rerender(
      <MemoryListContent
        query="stable"
        onQueryChange={vi.fn()}
        fetchMemoriesImpl={fetchImpl}
        showWorkspaceBackLink
      />,
    );

    // The old list stays rendered while the refetch is in flight (uiux-fix F035).
    expect(screen.getByText("Stable memory")).toBeInTheDocument();
    expect(screen.queryByText("Loading memories…")).toBeNull();

    resolveSecond?.();
    await waitFor(() => {
      expect(screen.getByText("Stable memory")).toBeInTheDocument();
    });
  });
});

describe("MemoryListContent — empty state", () => {
  it("shows empty state when no memories returned", async () => {
    renderDefaultList(emptyFetch);
    await waitFor(() => {
      expect(screen.getByTestId("memory-empty-state")).toBeInTheDocument();
    });
    expect(screen.getByText(/has not learned anything about you yet/i)).toBeInTheDocument();
  });

  it("says nothing matches when a search finds nothing", async () => {
    renderDefaultList(emptyFetch, { query: "zzz" });
    expect(await screen.findByText("Nothing matches your search.")).toBeInTheDocument();
  });
});

describe("MemoryListContent — populated state", () => {
  it("renders memory rows", async () => {
    const records = [
      makeRecord({ id: makeMemoryId(1), body: "Memory alpha" }),
      makeRecord({ id: makeMemoryId(2), body: "Memory beta" }),
    ];
    renderDefaultList(fetchWith(records));
    await waitFor(() => {
      expect(screen.getByText("Memory alpha")).toBeInTheDocument();
      expect(screen.getByText("Memory beta")).toBeInTheDocument();
    });
  });

  it("tells when and where each entry was learned in words, never as a code or id", async () => {
    const record = makeRecord({
      id: makeMemoryId(9),
      body: "Metadata memory",
      provenance: {
        sourceKind: "explicit-user-instruction",
        capturedAt: Date.UTC(2026, 2, 3, 12),
        confidence: 0.87,
        sensitivity: "confidential",
        sourceConversationId: "conv-secret-id" as never,
      },
    });
    const { container } = renderDefaultList(fetchWith([record]));
    expect(await screen.findByText(/^Learned in a chat on /)).toBeInTheDocument();
    expect(screen.getByText("You asked Keiko to remember it")).toBeInTheDocument();
    const text = container.textContent;
    expect(text).not.toContain("explicit-user-instruction");
    expect(text).not.toContain("conv-secret-id");
    expect(text).not.toMatch(/confidence|sensitivity/i);
  });

  it("reads an unknown source as Keiko's own, not as its raw code", async () => {
    const record = makeRecord({
      body: "From a newer server",
      provenance: {
        sourceKind: "some-future-kind" as never,
        capturedAt: 1_700_000_000_000,
        confidence: 0.5,
        sensitivity: "public",
      },
    });
    const { container } = renderDefaultList(fetchWith([record]));
    await screen.findByText("From a newer server");
    expect(container.textContent).not.toContain("some-future-kind");
  });

  it("links each row to /memoriaviva/detail?id=:id", async () => {
    const record = makeRecord({ id: makeMemoryId(42), body: "Linked memory" });
    renderDefaultList(fetchWith([record]));
    await waitFor(() => {
      const link = screen.getByRole("link", { name: /linked memory/i });
      expect(link).toHaveAttribute("href", "/memoriaviva/detail?id=mem-42");
    });
  });

  it("opens rows through internal navigation in workspace-window mode", async () => {
    const onOpenDetail = vi.fn();
    const user = userEvent.setup();
    const record = makeRecord({ id: makeMemoryId(42), body: "Window memory" });
    renderDefaultList(fetchWith([record]), { onOpenDetail, showWorkspaceBackLink: false });
    await user.click(await screen.findByRole("button", { name: /^window memory/i }));
    expect(onOpenDetail).toHaveBeenCalledWith("mem-42");
    expect(screen.queryByRole("link", { name: /^window memory/i })).not.toBeInTheDocument();
  });

  it("uses an internal button for the Journal in workspace-window mode", async () => {
    const onOpenJournal = vi.fn();
    const user = userEvent.setup();
    renderDefaultList(fetchWith([makeRecord()]), { onOpenJournal, showWorkspaceBackLink: false });
    await user.click(await screen.findByRole("button", { name: /^journal$/i }));
    expect(onOpenJournal).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("link", { name: /back to workspace/i })).not.toBeInTheDocument();
  });

  it("shows the Journal entry point in the header", async () => {
    renderDefaultList(fetchWith([makeRecord()]));
    await waitFor(() => {
      expect(screen.getByRole("link", { name: /^journal$/i })).toHaveAttribute(
        "href",
        "/memoriaviva/journal",
      );
    });
  });
});

// #4214: no approval queue returns. An old proposed record is never used and never accepted.
describe("MemoryListContent — old proposed records", () => {
  it("shows them as not used, with delete only and no way to accept or open them", async () => {
    const proposed = makeRecord({
      id: makeMemoryId(7),
      body: "An old proposed fact",
      status: "proposed",
    });
    renderDefaultList(fetchWith([proposed, makeRecord({ body: "A kept fact" })]));
    const row = (await screen.findByText("An old proposed fact")).closest("li");
    expect(row).not.toBeNull();
    const scope = within(row as HTMLElement);
    expect(scope.getByText(/Keiko does not use this/)).toBeInTheDocument();
    expect(row).toHaveAttribute("data-status", "proposed");
    expect(
      scope.getByRole("button", { name: /^Delete: An old proposed fact/ }),
    ).toBeInTheDocument();
    expect(scope.queryByRole("link")).not.toBeInTheDocument();
    expect(scope.getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /approve|accept|keep|reject/i })).toBeNull();
  });
});

describe("MemoryListContent — direct delete", () => {
  it("deletes at once with no confirmation and drops the row", async () => {
    const user = userEvent.setup();
    const { fetchImpl, deleteImpl } = vaultWith([
      makeRecord({ id: makeMemoryId(1), body: "First entry" }),
      makeRecord({ id: makeMemoryId(2), body: "Second entry" }),
    ]);
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    await user.click(await screen.findByRole("button", { name: "Delete: First entry" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deleteImpl).toHaveBeenCalledExactlyOnceWith("mem-1");
    await waitFor(() => {
      expect(screen.queryByText("First entry")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Second entry")).toBeInTheDocument();
  });

  it("hands focus to the next entry, then to the previous one at the end", async () => {
    const user = userEvent.setup();
    const { fetchImpl, deleteImpl } = vaultWith([
      makeRecord({ id: makeMemoryId(1), body: "First entry" }),
      makeRecord({ id: makeMemoryId(2), body: "Second entry" }),
      makeRecord({ id: makeMemoryId(3), body: "Third entry" }),
    ]);
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    await user.click(await screen.findByRole("button", { name: "Delete: Second entry" }));
    await waitFor(() => {
      expect(screen.getByRole("link", { name: /Third entry/ })).toHaveFocus();
    });
    await user.click(screen.getByRole("button", { name: "Delete: Third entry" }));
    await waitFor(() => {
      expect(screen.getByRole("link", { name: /First entry/ })).toHaveFocus();
    });
  });

  it("hands focus to the heading when the last entry is deleted", async () => {
    const user = userEvent.setup();
    const { fetchImpl, deleteImpl } = vaultWith([makeRecord({ body: "Only entry" })]);
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    await user.click(await screen.findByRole("button", { name: "Delete: Only entry" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "MemoriaViva" })).toHaveFocus();
    });
    expect(screen.getByTestId("memory-empty-state")).toBeInTheDocument();
  });

  it("can delete an old proposed record and hands focus on", async () => {
    const user = userEvent.setup();
    const { fetchImpl, deleteImpl } = vaultWith([
      makeRecord({ id: makeMemoryId(1), body: "Old proposed", status: "proposed" }),
      makeRecord({ id: makeMemoryId(2), body: "Kept entry" }),
    ]);
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    await user.click(await screen.findByRole("button", { name: "Delete: Old proposed" }));
    await waitFor(() => {
      expect(screen.getByRole("link", { name: /Kept entry/ })).toHaveFocus();
    });
  });

  it("keeps the row and says so when the delete fails", async () => {
    const user = userEvent.setup();
    const deleteImpl = vi.fn().mockRejectedValue(new Error("vault locked"));
    renderDefaultList(fetchWith([makeRecord({ body: "Stays put" })]), {
      deleteMemoryImpl: deleteImpl,
    });
    await user.click(await screen.findByRole("button", { name: "Delete: Stays put" }));
    expect(await screen.findByText(/vault locked/)).toBeInTheDocument();
    expect(screen.getByText("Stays put")).toBeInTheDocument();
  });

  it("deletes with the keyboard", async () => {
    const user = userEvent.setup();
    const deleteImpl = vi.fn(settledDelete);
    renderDefaultList(fetchWith([makeRecord({ body: "Keyboard entry" })]), {
      deleteMemoryImpl: deleteImpl,
    });
    const button = await screen.findByRole("button", { name: "Delete: Keyboard entry" });
    button.focus();
    await user.keyboard("{Enter}");
    expect(deleteImpl).toHaveBeenCalledTimes(1);
  });
});

describe("MemoryListContent — error state", () => {
  it("shows error alert and retry button on fetch failure", async () => {
    const failFetch = vi.fn().mockRejectedValue(new Error("network failure"));
    renderDefaultList(failFetch);
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.getByText(/network failure/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
    });
  });

  it("retries fetch when Retry is clicked", async () => {
    const failThenSucceed = vi
      .fn()
      .mockRejectedValueOnce(new Error("first failure"))
      .mockResolvedValue(makeListResponse([makeRecord({ body: "Recovered memory" })]));

    const user = userEvent.setup();
    renderDefaultList(failThenSucceed);
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => {
      expect(screen.getByText("Recovered memory")).toBeInTheDocument();
    });
  });
});

describe("MemoryListContent — a11y", () => {
  it("jest-axe: empty state has no violations", async () => {
    const { container } = renderDefaultList(emptyFetch);
    await waitFor(() => {
      expect(screen.getByTestId("memory-empty-state")).toBeInTheDocument();
    });
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("jest-axe: populated list with a proposed record has no violations", async () => {
    const records = [
      makeRecord({ id: makeMemoryId(1), body: "First memory", pinned: true }),
      makeRecord({ id: makeMemoryId(2), body: "Second memory", status: "proposed" }),
    ];
    const { container } = renderDefaultList(fetchWith(records));
    await waitFor(() => {
      expect(screen.getByText("First memory")).toBeInTheDocument();
    });
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});
