// Issues #211 and #4214 — tests for MemoryListContent: the one plain list of what Keiko knows.
// Search, direct delete with focus hand-off, old proposed records shown as not used, plain-word
// provenance (no source codes), empty/error states, entry points, a11y.
//
// KEIKO-0650: the earlier MemoryList URL-state-sync wrapper was removed as dead code once every
// production caller moved to MemoryListContent with explicit props; the tests render it directly.

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { useState, type ReactElement } from "react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { MemoryListContent } from "./MemoryList";
import { ApiError } from "@/lib/api";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";
import { deferred } from "./__tests__/test-support";
import {
  deleteMemory,
  editMemory,
  fetchMemories,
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

// A server that honours status, limit and offset like the list route, and forgets what is deleted.
function serverWith(records: readonly MemoryRecord[]): {
  readonly fetchImpl: Mock<typeof fetchMemories>;
  readonly deleteImpl: Mock<typeof deleteMemory>;
} {
  let stored = [...records];
  return {
    fetchImpl: vi.fn<typeof fetchMemories>((filters = {}) => {
      const matching = stored.filter(
        (record) => filters.status === undefined || filters.status.includes(record.status),
      );
      const offset = filters.offset ?? 0;
      const limit = filters.limit ?? 50;
      return Promise.resolve({
        memories: matching.slice(offset, offset + limit),
        total: matching.length,
        limit,
        offset,
      });
    }),
    deleteImpl: vi.fn<typeof deleteMemory>((id) => {
      stored = stored.filter((record) => record.id !== id);
      return settledDelete(id);
    }),
  };
}

// The default (non-workspace-window) mode: rows render as real <a href> links, and the "back to
// workspace" link is shown.
function renderDefaultList(
  fetchMemoriesImpl: NonNullable<
    React.ComponentProps<typeof MemoryListContent>["fetchMemoriesImpl"]
  >,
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
        limit: 50,
        offset: 0,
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
  it("removes a forgotten profile fact before a pending refresh settles", async () => {
    const record = makeRecord();
    const refresh = deferred<MemoryListResponse>();
    renderDefaultList(
      vi
        .fn()
        .mockResolvedValueOnce({
          ...makeListResponse([]),
          profile: [{ memoryId: record.id, text: record.body, pinned: true }],
        })
        .mockReturnValue(refresh.promise),
    );
    expect(await screen.findByText(record.body)).toBeVisible();
    await act(async () => {
      await settledDelete(record.id);
    });
    expect(screen.queryByText(record.body)).toBeNull();
    await act(async () => refresh.resolve(makeListResponse([])));
  });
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

  // #4698 review: a change another tab announces names nothing, so rows, focus and scroll stay.
  it("keeps a focused row when another tab announces a change, hiding its text until the reload", async () => {
    const record = makeRecord({ body: "Private preference" });
    const reload = deferred<MemoryListResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce(makeListResponse([record]))
      .mockReturnValueOnce(reload.promise);
    renderDefaultList(load);
    const row = await screen.findByRole("link", { name: /Private preference/u });
    row.focus();
    const otherTab = new BroadcastChannel("keiko-memory-vault-view");
    try {
      otherTab.postMessage("invalidated");
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    } finally {
      otherTab.close();
    }
    expect(screen.queryByText(record.body)).not.toBeInTheDocument();
    expect(row).toBeInTheDocument();
    expect(row).toHaveFocus();
    await act(async () => reload.resolve(makeListResponse([record])));
    expect(row).toHaveTextContent(record.body);
    expect(document.activeElement).toBe(row);
  });

  it.each([["proposed"], ["superseded"]] as const)(
    "withholds an expanded source quote of a %s row while another tab's change is checked (#4698)",
    async (status) => {
      const base = makeRecord({ body: "Held private preference", status });
      const record = {
        ...base,
        sourceChatTitle: "Synthetic private chat",
        provenance: { ...base.provenance, evidenceSpan: "Synthetic private quote" },
      };
      const reload = deferred<MemoryListResponse>();
      const load = vi
        .fn()
        .mockResolvedValueOnce(makeListResponse([record]))
        .mockReturnValueOnce(reload.promise);
      const user = userEvent.setup();
      renderDefaultList(load);
      await user.click(await screen.findByRole("button", { name: /show what you said/iu }));
      expect(screen.getByText("Synthetic private quote")).toBeVisible();
      const otherTab = new BroadcastChannel("keiko-memory-vault-view");
      try {
        otherTab.postMessage("invalidated");
        await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      } finally {
        otherTab.close();
      }
      expect(screen.queryByText("Synthetic private quote")).not.toBeInTheDocument();
      expect(screen.queryByText(record.body)).not.toBeInTheDocument();
      expect(screen.queryByText(/Synthetic private chat/u)).not.toBeInTheDocument();
      // The row and its controls stay.
      expect(screen.getAllByRole("button", { name: /delete/iu }).length).toBeGreaterThan(0);
      await act(async () => reload.resolve(makeListResponse([record])));
      expect(await screen.findByText(record.body)).toBeInTheDocument();
      expect(screen.getByText("Synthetic private quote")).toBeInTheDocument();
    },
  );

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
    expect(screen.queryByText(retained.body)).not.toBeInTheDocument();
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
            resolveSecond = (): void => {
              resolve(makeListResponse([makeRecord({ body: "Stable memory" })]));
            };
          }),
      );
    renderDefaultList(fetchImpl);
    await waitFor(() => {
      expect(screen.getByText("Stable memory")).toBeInTheDocument();
    });

    act(() => {
      notifyMemoryVaultViewChange({ kind: "updated", ids: ["new revision"] });
    });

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
    const journal = await screen.findByRole("button", { name: /^journal$/i });
    // #4710: a guide step finds the control by the message key of its label.
    expect(journal).toHaveAttribute("data-help-target", "memoria.journal.open");
    await user.click(journal);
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
    expect(screen.getByRole("link", { name: /^journal$/i })).toHaveAttribute(
      "data-help-target",
      "memoria.journal.open",
    );
  });
});

// #4214: no approval queue returns. An old proposed record is never used and never accepted.
describe("MemoryListContent — old proposed records", () => {
  it("shows a project proposal's scope, source and evidence and deletes it without acceptance", async () => {
    const user = userEvent.setup();
    const base = makeRecord({
      status: "proposed",
      scope: { kind: "project", projectId: "fixture-project" as never },
    });
    const record = {
      ...base,
      sourceChatTitle: "Planning",
      provenance: {
        ...base.provenance,
        sourceSurface: "voice" as const,
        evidenceSpan: "A spoken fixture.",
      },
    };
    const { fetchImpl, deleteImpl } = serverWith([record]);
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    const rowElement = (await screen.findByText(record.body)).closest("li");
    if (rowElement === null) throw new Error("Missing unused row");
    const row = within(rowElement);
    expect(row.getByText("Project")).toBeInTheDocument();
    expect(row.getByText(/Voice.*Planning/)).toBeInTheDocument();
    // Several unused rows can each offer evidence: the button names the entry it belongs to.
    const evidence = row.getByRole("button", { name: `Show what you said: ${record.body}` });
    expect(evidence).toHaveAttribute("data-help-target", "memoria.evidence.show");
    await user.click(evidence);
    expect(row.getByText("A spoken fixture.")).toBeVisible();
    // #4710: the same control, now labelled "Hide", keeps the target a guide step points at.
    expect(row.getByRole("button", { name: `Hide what you said: ${record.body}` })).toHaveAttribute(
      "data-help-target",
      "memoria.evidence.show",
    );
    expect(row.getByRole("button", { name: /^Delete:/ })).toHaveAttribute(
      "data-help-target",
      "memoria.deleteRecord",
    );
    expect(
      row.queryByRole("button", { name: /approve|accept|keep|reject|correct|pin/i }),
    ).toBeNull();
    await user.click(row.getByRole("button", { name: /^Delete:/ }));
    expect(deleteImpl).toHaveBeenCalledWith(record.id, undefined, record.updatedAt);
  });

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
    expect(
      screen.queryByRole("button", { name: /approve|accept|keep|reject|correct|pin/i }),
    ).toBeNull();
  });
});

describe("MemoryListContent — direct delete", () => {
  it("reloads the standing profile after Unpin conflicts", async () => {
    const user = userEvent.setup();
    const entry = { memoryId: "contested", text: "A standing preference", pinned: true };
    const fetchImpl = vi
      .fn<typeof fetchMemories>()
      .mockResolvedValueOnce({ ...makeListResponse([]), profile: [entry] })
      .mockResolvedValue({ ...makeListResponse([]), profile: [{ ...entry, pinned: false }] });
    const unpin = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        Response.json({ error: { code: "CONFLICT", message: "Stale status" } }, { status: 409 }),
      );
    try {
      renderDefaultList(fetchImpl);
      const stale = await screen.findByRole("button", { name: "Unpin A standing preference" });
      // #4710: the profile's title and its pin control, in either state, are guide targets.
      expect(screen.getByRole("heading", { name: "What Keiko knows about you" })).toHaveAttribute(
        "data-help-target",
        "memoria.profileTitle",
      );
      expect(stale).toHaveAttribute("data-help-target", "memoria.actions.pin");
      await user.click(stale);
      const pin = await screen.findByRole("button", { name: "Pin A standing preference" });
      expect(pin).toBeVisible();
      expect(pin).toHaveAttribute("data-help-target", "memoria.actions.pin");
      expect(screen.queryByRole("button", { name: "Unpin A standing preference" })).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(unpin).toHaveBeenCalledTimes(1);
    } finally {
      unpin.mockRestore();
    }
  });

  it("keeps keyboard focus on the next entry's named Unpin control when a profile row disappears", async () => {
    const user = userEvent.setup();
    const next = { memoryId: "next", text: "A different profile fact", pinned: true };
    const first = { memoryId: "first", text: "A removable profile fact", pinned: true };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ...makeListResponse([]), profile: [first, next] })
      .mockResolvedValue({ ...makeListResponse([]), profile: [next] });
    const unpin = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ memory: makeRecord() }));
    try {
      renderDefaultList(fetchImpl);
      const current = await screen.findByRole("button", { name: "Unpin A removable profile fact" });
      current.focus();
      await user.keyboard("{Enter}");
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Unpin A different profile fact" }),
        ).toHaveFocus(),
      );
      expect(current).not.toBeInTheDocument();
    } finally {
      unpin.mockRestore();
    }
  });
  it("deletes at once with no confirmation and drops the row", async () => {
    const user = userEvent.setup();
    const { fetchImpl, deleteImpl } = vaultWith([
      makeRecord({ id: makeMemoryId(1), body: "First entry" }),
      makeRecord({ id: makeMemoryId(2), body: "Second entry" }),
    ]);
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    const first = await screen.findByRole("button", { name: "Delete: First entry" });
    // #4710: every row's Delete carries the target a guide step points at.
    for (const control of [first, screen.getByRole("button", { name: "Delete: Second entry" })]) {
      expect(control).toHaveAttribute("data-help-target", "memoria.deleteRecord");
    }
    await user.click(first);

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deleteImpl).toHaveBeenCalledExactlyOnceWith("mem-1", undefined, makeRecord().updatedAt);
    await waitFor(() => {
      expect(screen.queryByText("First entry")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Second entry")).toBeInTheDocument();
  });

  it("disables other Delete controls while a list deletion is pending", async () => {
    const user = userEvent.setup();
    const second = makeRecord({ id: makeMemoryId(2), body: "Second entry" });
    const first = makeRecord({ body: "First entry" });
    const pending = deferred<MemoryDeleteResponse>();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(makeListResponse([first, second]))
      .mockResolvedValue(makeListResponse([second]));
    const remove = vi.fn<typeof deleteMemory>().mockReturnValue(pending.promise);
    renderDefaultList(fetchImpl, { deleteMemoryImpl: remove });

    const active = await screen.findByRole("button", { name: "Delete: First entry" });
    await user.click(active);
    const other = screen.getByRole("button", { name: "Delete: Second entry" });
    expect(active).toHaveAttribute("aria-busy", "true");
    expect(other).toHaveAttribute("aria-busy", "false");
    expect(other).toHaveAttribute("aria-disabled", "true");
    await user.click(other);
    expect(remove).toHaveBeenCalledExactlyOnceWith(first.id, undefined, first.updatedAt);
    await act(async () => pending.resolve(await settledDelete(first.id)));
    expect(other).toHaveAttribute("aria-disabled", "false");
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
    const deleteImpl = vi
      .fn()
      .mockRejectedValue(new ApiError("GOVERNANCE_ERROR", "Selected memory is pinned", 403));
    renderDefaultList(fetchWith([makeRecord({ body: "Stays put" })]), {
      deleteMemoryImpl: deleteImpl,
    });
    await user.click(await screen.findByRole("button", { name: "Delete: Stays put" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This entry could not be deleted. Try again.");
    expect(alert).not.toHaveTextContent(/GOVERNANCE_ERROR|pinned|\(/);
    expect(screen.getByText("Stays put")).toBeInTheDocument();
  });

  it("says an entry was changed elsewhere and reloads the list on a conflict", async () => {
    const user = userEvent.setup();
    const fetchImpl = fetchWith([makeRecord({ body: "Contested" })]);
    const deleteImpl = vi.fn().mockRejectedValue(new ApiError("CONFLICT", "stale", 409));
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    await user.click(await screen.findByRole("button", { name: "Delete: Contested" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This entry was changed elsewhere. It has been reloaded.",
    );
    await waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  });

  it("explains a permanent lineage limit without promising a refresh", async () => {
    const user = userEvent.setup();
    const fetchImpl = fetchWith([makeRecord({ body: "Long history" })]);
    const remove = vi.fn().mockRejectedValue(new ApiError("MEMORY_LINEAGE_LIMIT", "limit", 409));
    renderDefaultList(fetchImpl, { deleteMemoryImpl: remove });
    await user.click(await screen.findByRole("button", { name: "Delete: Long history" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This memory has too many earlier values to delete in one step.",
    );
    expect(screen.getByText("Long history")).toBeVisible();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // #4698: the test browser speaks English; the date follows the language chosen in Keiko.
  it("writes when an entry was learned in German, not in the browser's language", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const record = makeRecord({
      body: "Datiert",
      provenance: {
        sourceKind: "explicit-user-instruction",
        // Local noon is 3 March in every time zone.
        capturedAt: new Date(2026, 2, 3, 12).getTime(),
        confidence: 0.9,
        sensitivity: "public",
      },
    });
    try {
      render(
        <I18nProvider>
          <MemoryListContent
            query=""
            onQueryChange={vi.fn()}
            fetchMemoriesImpl={fetchWith([record])}
          />
        </I18nProvider>,
      );
      expect(await screen.findByText(/^Gelernt am 3\. März 2026/u)).toBeInTheDocument();
      expect(screen.queryByText(/\bMar\b/u)).toBeNull();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("explains a failed delete in German without a code", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const user = userEvent.setup();
    const deleteImpl = vi.fn().mockRejectedValue(new ApiError("GOVERNANCE_ERROR", "x", 403));
    try {
      render(
        <I18nProvider>
          <MemoryListContent
            query=""
            onQueryChange={vi.fn()}
            fetchMemoriesImpl={fetchWith([makeRecord({ body: "Bleibt" })])}
            deleteMemoryImpl={deleteImpl}
          />
        </I18nProvider>,
      );
      await user.click(await screen.findByRole("button", { name: "Löschen: Bleibt" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        "Dieser Eintrag konnte nicht gelöscht werden. Versuche es noch einmal.",
      );
      expect(alert).not.toHaveTextContent(/GOVERNANCE_ERROR/);
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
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
      expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong. Try again.");
      expect(screen.queryByText(/network failure/i)).toBeNull();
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

// A person can see and delete everything Keiko stores about them, also what it no longer uses.
describe("MemoryListContent — earlier entries", () => {
  const OPEN = { name: "Earlier entries" } as const;

  it("keeps a superseded record out of the list, loads it only when opened, and deletes it there", async () => {
    const user = userEvent.setup();
    const { fetchImpl, deleteImpl } = serverWith([
      makeRecord({ id: makeMemoryId(1), body: "Current plan" }),
      makeRecord({ id: makeMemoryId(2), body: "Replaced plan", status: "superseded" }),
    ]);
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    expect(await screen.findByText("Current plan")).toBeInTheDocument();
    expect(screen.queryByText("Replaced plan")).not.toBeInTheDocument();
    for (const [filters] of fetchImpl.mock.calls) {
      expect(filters?.status).toEqual(["accepted", "proposed"]);
    }

    const toggle = screen.getByRole("button", OPEN);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    const row = (await screen.findByText("Replaced plan")).closest("li");
    expect(row).not.toBeNull();
    const scope = within(row as HTMLElement);
    expect(scope.getByText("This value was replaced.")).toBeInTheDocument();
    expect(scope.getAllByRole("button")).toHaveLength(1);
    expect(scope.queryByRole("link")).not.toBeInTheDocument();
    expect(fetchImpl).toHaveBeenCalledWith({
      query: "",
      status: ["superseded", "archived", "conflicted", "expired", "rejected"],
      limit: 50,
      offset: 0,
    });

    await user.click(scope.getByRole("button", { name: "Delete: Replaced plan" }));
    expect(deleteImpl).toHaveBeenCalledExactlyOnceWith("mem-2", undefined, makeRecord().updatedAt);
    await waitFor(() => {
      expect(screen.queryByText("Replaced plan")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Current plan")).toBeInTheDocument();
    await waitFor(() => {
      expect(toggle).toHaveFocus();
    });
  });

  it("does not fetch earlier entries while the disclosure stays closed", async () => {
    const { fetchImpl } = serverWith([makeRecord()]);
    renderDefaultList(fetchImpl);
    await screen.findByText("Always use TypeScript strict mode.");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("is named in German with the informal tone", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      render(
        <I18nProvider>
          <MemoryListContent
            query=""
            onQueryChange={vi.fn()}
            fetchMemoriesImpl={fetchWith([])}
            showWorkspaceBackLink
          />
        </I18nProvider>,
      );
      expect(await screen.findByRole("button", { name: "Frühere Einträge" })).toBeInTheDocument();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
});

describe("MemoryListContent — more than one page", () => {
  const many = (count: number): MemoryRecord[] =>
    Array.from({ length: count }, (_, index) =>
      makeRecord({ id: makeMemoryId(index + 1), body: `Entry ${(index + 1).toString()}` }),
    );

  it("hides obsolete actions and starts a different search with fifty rows", async () => {
    const user = userEvent.setup();
    const { fetchImpl } = serverWith(many(60));
    function SearchableList(): ReactElement {
      const [query, setQuery] = useState("");
      return (
        <MemoryListContent query={query} onQueryChange={setQuery} fetchMemoriesImpl={fetchImpl} />
      );
    }
    render(<SearchableList />);
    await screen.findByText("Entry 50");
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Entry 60");
    await user.type(screen.getByRole("searchbox", { name: "Search" }), "Entry 3");
    expect(screen.queryByRole("button", { name: "Delete: Entry 60" })).toBeNull();
    await waitFor(() => {
      expect(fetchImpl).toHaveBeenLastCalledWith({
        query: "Entry 3",
        status: ["accepted", "proposed"],
        limit: 50,
        offset: 0,
      });
    });
  });

  it("shows 50, says how many of how many, and loads the next page with focus on its first row", async () => {
    const user = userEvent.setup();
    const { fetchImpl } = serverWith(many(51));
    renderDefaultList(fetchImpl);
    expect(await screen.findByText("Entry 50")).toBeInTheDocument();
    expect(screen.queryByText("Entry 51")).not.toBeInTheDocument();
    expect(screen.getAllByText("Showing 50 of 51")).not.toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Show more" }));

    expect(await screen.findByText("Entry 51")).toBeInTheDocument();
    expect(fetchImpl).toHaveBeenLastCalledWith({
      query: "",
      status: ["accepted", "proposed"],
      limit: 50,
      offset: 50,
    });
    await waitFor(() => {
      expect(screen.getByRole("link", { name: /^Entry 51/ })).toHaveFocus();
    });
    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
    expect(
      screen.getAllByRole("status").filter((node) => node.textContent === "51 memories found"),
    ).toHaveLength(1);
  });

  it("offers no Show more for a single page", async () => {
    renderDefaultList(serverWith(many(3)).fetchImpl);
    await screen.findByText("Entry 3");
    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("keeps every loaded page when a refresh exceeds the server's per-request limit", async () => {
    const user = userEvent.setup();
    const { fetchImpl, deleteImpl } = serverWith(many(101));
    const capped: typeof fetchMemories = (filters = {}) =>
      fetchImpl({ ...filters, limit: Math.min(50, filters.limit ?? 50) });
    renderDefaultList(capped, { deleteMemoryImpl: deleteImpl });
    await screen.findByText("Entry 50");
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Entry 100");
    await user.click(screen.getByRole("button", { name: "Delete: Entry 1" }));
    await waitFor(() => expect(screen.queryByText("Entry 1")).toBeNull());
    expect(await screen.findByText("Entry 101")).toBeVisible();
    expect(screen.getByText("Entry 100")).toBeVisible();
  });
  it("keeps the loaded pages when a delete reloads the list", async () => {
    const user = userEvent.setup();
    const { fetchImpl, deleteImpl } = serverWith(many(60));
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    await screen.findByText("Entry 50");
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Entry 60");
    await user.click(screen.getByRole("button", { name: "Delete: Entry 1" }));
    await waitFor(() => {
      expect(screen.queryByText("Entry 1")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Entry 60")).toBeInTheDocument();
  });
});

describe("MemoryListContent — pinned entries", () => {
  it("offers Delete on a pinned row and removes it when the delete succeeds", async () => {
    const user = userEvent.setup();
    const { fetchImpl, deleteImpl } = serverWith([
      makeRecord({ id: makeMemoryId(1), body: "Pinned entry", pinned: true }),
      makeRecord({ id: makeMemoryId(2), body: "Other entry" }),
    ]);
    renderDefaultList(fetchImpl, { deleteMemoryImpl: deleteImpl });
    const row = (await screen.findByText("Pinned entry")).closest("li") as HTMLElement;
    expect(within(row).getByText("Pinned")).toBeInTheDocument();

    await user.click(within(row).getByRole("button", { name: "Delete: Pinned entry" }));

    expect(deleteImpl).toHaveBeenCalledExactlyOnceWith("mem-1", undefined, makeRecord().updatedAt);
    await waitFor(() => {
      expect(screen.queryByText("Pinned entry")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Other entry")).toBeInTheDocument();
  });
});

it("groups proposed entries under Not used and shows a matching profile entry only once during search", async () => {
  const match = makeRecord({ body: "Matching profile statement" });
  const proposal = makeRecord({
    id: makeMemoryId(2),
    body: "Matching proposal",
    status: "proposed",
  });
  renderDefaultList(
    vi.fn().mockResolvedValue({
      ...makeListResponse([match, proposal]),
      profile: [{ memoryId: match.id, text: match.body, pinned: true }],
    }),
    { query: "Matching" },
  );
  const list = await screen.findByRole("list", { name: "Not used" });
  expect(within(list).getByText("Matching proposal")).toBeVisible();
  expect(screen.getAllByText(match.body)).toHaveLength(1);
});
