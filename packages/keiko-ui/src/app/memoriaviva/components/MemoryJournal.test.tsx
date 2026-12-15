import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import type { MemoryId } from "@oscharko-dev/keiko-contracts";
import {
  editMemory,
  forgetMemory,
  type MemoryRecentCapture,
  type MemoryRecentCapturesResponse,
} from "@/lib/memory-api";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import { MemoryJournal, orderJournalCaptures } from "./MemoryJournal";
import { deferred } from "./__tests__/test-support";

function memoryId(value: string): MemoryId {
  return value as MemoryId;
}

function makeCapture(
  id: string,
  occurredAt: number,
  overrides: Partial<MemoryRecentCapture> = {},
): MemoryRecentCapture {
  return {
    eventId: `event-${id}`,
    outcome: "auto-accepted",
    scope: { kind: "global" },
    mode: "autonomous-delivery",
    provenance: {
      initiatorSurface: "conversation-center",
      sourceKind: "system-default",
    },
    occurredAt,
    reason: "governance-auto-accepted",
    memoryId: memoryId(id),
    bodyExcerpt: `Memory ${id}`,
    currentUpdatedAt: occurredAt + 1,
    ...overrides,
  };
}

function response(captures: readonly MemoryRecentCapture[]): MemoryRecentCapturesResponse {
  return { captures, total: captures.length, limit: 50, since: 0, order: "desc" };
}

function fetchWith(captures: readonly MemoryRecentCapture[]) {
  return vi.fn().mockResolvedValue(response(captures));
}

function renderJournal(
  captures: readonly MemoryRecentCapture[],
  overrides: Partial<React.ComponentProps<typeof MemoryJournal>> = {},
) {
  return render(
    <MemoryJournal onBack={vi.fn()} fetchRecentCapturesImpl={fetchWith(captures)} {...overrides} />,
  );
}

describe("MemoryJournal loading and ordering", () => {
  it("hides an edited excerpt without losing focus while the canonical result loads", async () => {
    const user = userEvent.setup();
    const id = memoryId("edited");
    const capture = makeCapture(id, 100, { bodyExcerpt: "Obsolete journal excerpt" });
    const reload = deferred<MemoryRecentCapturesResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce(response([capture]))
      .mockReturnValueOnce(reload.promise);
    renderJournal([], { fetchRecentCapturesImpl: load });
    const keep = await screen.findByRole("button", { name: "Delete" });
    await user.tab();
    await user.tab();
    expect(keep).toHaveFocus();

    await act(async () => {
      await editMemory(
        id,
        { body: "Updated journal excerpt" },
        vi.fn().mockResolvedValue({ memory: { id, body: "Updated journal excerpt" } }),
      );
    });
    expect(screen.queryByText("Obsolete journal excerpt")).not.toBeInTheDocument();
    expect(screen.getByText("Memory content is unavailable")).toBeInTheDocument();
    expect(keep).toHaveFocus();
    await act(async () =>
      reload.resolve(response([{ ...capture, bodyExcerpt: "Updated journal excerpt" }])),
    );
    expect(screen.getByText("Updated journal excerpt")).toBeInTheDocument();
    expect(document.activeElement).toBe(keep);
  });

  // #4698 review: a change another tab announces names nothing, so every excerpt waits.
  it("hides every excerpt when another tab announces a change, keeping rows until the reload", async () => {
    const id = memoryId("elsewhere");
    const capture = makeCapture(id, 100, { bodyExcerpt: "Journal excerpt" });
    const reload = deferred<MemoryRecentCapturesResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce(response([capture]))
      .mockReturnValueOnce(reload.promise);
    renderJournal([], { fetchRecentCapturesImpl: load });
    expect(await screen.findByText("Journal excerpt")).toBeInTheDocument();
    const otherTab = new BroadcastChannel("keiko-memory-vault-view");
    try {
      otherTab.postMessage("invalidated");
      expect(await screen.findByText("Memory content is unavailable")).toBeInTheDocument();
    } finally {
      otherTab.close();
    }
    expect(screen.queryByText("Journal excerpt")).not.toBeInTheDocument();
    await act(async () => reload.resolve(response([capture])));
    expect(screen.getByText("Journal excerpt")).toBeInTheDocument();
  });

  // #4698 review: a local id-less invalidation (the Memory switch, Delete all) leaves the new vault
  // view unknown, so the Journal checks it without excerpts, as for another tab's change.
  it("hides every excerpt on a local invalidation that names nothing until the reload", async () => {
    const id = memoryId("invalidated");
    const capture = makeCapture(id, 100, { bodyExcerpt: "Journal excerpt" });
    const reload = deferred<MemoryRecentCapturesResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce(response([capture]))
      .mockReturnValueOnce(reload.promise);
    renderJournal([], { fetchRecentCapturesImpl: load });
    expect(await screen.findByText("Journal excerpt")).toBeInTheDocument();
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    expect(screen.getByText("Memory content is unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Journal excerpt")).not.toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => reload.resolve(response([capture])));
    expect(screen.getByText("Journal excerpt")).toBeInTheDocument();
  });

  it("removes a forgotten excerpt while loading the body-free decision from the vault", async () => {
    const user = userEvent.setup();
    const capture = makeCapture("removed-from-detail", 100);
    const retained = makeCapture("retained", 200, { outcome: "proposed" });
    const recent = makeCapture("learned-in-chat", 250);
    const stale = deferred<MemoryRecentCapturesResponse>();
    const reload = deferred<MemoryRecentCapturesResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce(response([capture, retained]))
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(reload.promise);
    renderJournal([], { fetchRecentCapturesImpl: load });
    expect(await screen.findByText(capture.bodyExcerpt ?? "")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("2 recent captures loaded");

    await user.tab();
    const back = screen.getByRole("button", { name: "Back" });
    expect(back).toHaveFocus();
    await act(async () => {
      notifyMemoryVaultViewChange({ kind: "updated", ids: ["retained"] });
    });
    expect(back).toHaveFocus();

    await act(async () => {
      await forgetMemory(memoryId("removed-from-detail"), async () => ({
        forgotten: true,
        memoryIds: ["removed-from-detail"],
        count: 1,
      }));
    });

    expect(screen.queryByText(capture.bodyExcerpt ?? "")).not.toBeInTheDocument();
    expect(screen.getByText(retained.bodyExcerpt ?? "")).toBeInTheDocument();
    await act(async () => stale.resolve(response([capture, retained])));
    expect(screen.queryByText(capture.bodyExcerpt ?? "")).not.toBeInTheDocument();
    await act(async () => {
      reload.resolve(
        response([
          recent,
          retained,
          {
            eventId: "forgotten-decision",
            outcome: "forgotten",
            scope: capture.scope,
            provenance: capture.provenance,
            occurredAt: 300,
            reason: "forgotten-by-user",
          },
        ]),
      );
    });
    expect(screen.getByText("Deleted")).toBeInTheDocument();
    expect(screen.queryByText(capture.bodyExcerpt ?? "")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("3 recent captures loaded");
  });

  it("renders the empty and error states with a single Journal status region", async () => {
    const { rerender } = renderJournal([]);
    expect(await screen.findByTestId("memory-journal-empty")).toBeInTheDocument();
    expect(screen.getAllByRole("status")).toHaveLength(1);

    rerender(
      <MemoryJournal
        onBack={vi.fn()}
        fetchRecentCapturesImpl={vi.fn().mockRejectedValue(new Error("network unavailable"))}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong. Try again.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("names the learned surface of a retained journal entry", async () => {
    const capture = makeCapture("with-doc", 100);
    renderJournal([
      { ...capture, provenance: { ...capture.provenance, sourceSurface: "attachment" } },
    ]);
    const row = await screen.findByTestId("memory-journal-row");
    expect(row).toHaveTextContent("Surface Chat with an attachment");
  });

  it("sorts arbitrary input newest first and renders refused decisions without content or actions", async () => {
    const oldest = makeCapture("oldest", 100);
    const newest = makeCapture("newest", 300, { outcome: "proposed" });
    const refused: MemoryRecentCapture = {
      eventId: "event-refused",
      outcome: "rejected",
      scope: { kind: "global" },
      mode: "supervised-coding",
      provenance: {
        initiatorSurface: "conversation-center",
        sourceKind: "system-default",
      },
      occurredAt: 400,
      reason: "denied-category",
    };
    const middle = makeCapture("middle", 200);

    expect(
      orderJournalCaptures([oldest, newest, refused, middle]).map((item) => [
        item.outcome,
        item.memoryId,
      ]),
    ).toEqual([
      ["rejected", undefined],
      ["proposed", "newest"],
      ["auto-accepted", "middle"],
      ["auto-accepted", "oldest"],
    ]);
    renderJournal([oldest, newest, refused, middle]);

    const rows = await screen.findAllByTestId("memory-journal-row");
    expect(rows.map((row) => row.getAttribute("data-memory-id"))).toEqual([
      null,
      "newest",
      "middle",
      "oldest",
    ]);
    expect(
      within(rows[0]!).getByText("Capture refused by policy. No content was retained."),
    ).toBeInTheDocument();
    expect(within(rows[0]!).getByText("Refused")).toBeInTheDocument();
    // #4206: the person reads why in plain words; the policy code stays a data attribute only.
    expect(
      within(rows[0]!).getByText("Why: It touched a protected topic, such as health."),
    ).toHaveAttribute("data-reason", "denied-category");
    expect(rows[0]).not.toHaveTextContent("denied-category");
    expect(within(rows[0]!).queryByRole("button")).not.toBeInTheDocument();
    // A proposed capture is one Keiko does not use: no reason that claims Keiko keeps it.
    expect(within(rows[1]!).getByText(/Keiko does not use this/)).toBeInTheDocument();
    expect(within(rows[1]!).queryByText(/^Why:/)).not.toBeInTheDocument();
    expect(within(rows[2]!).getByText("Why: Keiko keeps it for you.")).toBeInTheDocument();
  });

  it("degrades safely when the capture mode or body excerpt is absent", async () => {
    const legacy: MemoryRecentCapture = {
      eventId: "event-legacy",
      outcome: "captured",
      scope: { kind: "global" },
      provenance: {
        initiatorSurface: "conversation-center",
        sourceKind: "system-default",
      },
      occurredAt: 100,
      reason: "captured-by-policy",
      memoryId: memoryId("legacy"),
    };
    const legacyProposal: MemoryRecentCapture = {
      ...legacy,
      eventId: "event-legacy-proposal",
      outcome: "proposed",
      occurredAt: 50,
      memoryId: memoryId("legacy-proposal"),
    };
    renderJournal([legacy, legacyProposal]);
    const [kept, waiting] = await screen.findAllByTestId("memory-journal-row");
    expect(within(kept!).getByText("Memory content is unavailable")).toBeInTheDocument();
    expect(within(kept!).queryByText(/Keiko does not use this/)).not.toBeInTheDocument();
    expect(within(waiting!).getByText("Memory content is unavailable")).toBeInTheDocument();
    expect(within(waiting!).getByText(/Keiko does not use this/)).toBeInTheDocument();
  });

  it("identifies voice-originated captures in the Journal", async () => {
    renderJournal([
      makeCapture("voice", 100, {
        provenance: {
          initiatorSurface: "voice",
          sourceKind: "system-default",
        },
      }),
    ]);

    const row = await screen.findByTestId("memory-journal-row");
    expect(within(row).getByText("Surface Voice")).toBeInTheDocument();
  });

  it.each([
    ["en", "Why: You deleted it.", "Source You asked Keiko to remember it"],
    ["de", "Warum: Du hast es gelöscht.", "Quelle Du hast Keiko gebeten, es zu merken"],
  ] as const)(
    "labels an explicit Delete and Capture correctly in %s",
    async (locale, reason, source) => {
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      const saved = makeCapture("explicit", 100, {
        provenance: {
          initiatorSurface: "conversation-center",
          sourceKind: "explicit-user-instruction",
        },
      });
      const forgotten: MemoryRecentCapture = {
        eventId: "event-forgotten",
        outcome: "forgotten",
        scope: saved.scope,
        provenance: saved.provenance,
        occurredAt: 200,
        reason: "forgotten-by-person",
      };
      render(
        <I18nProvider>
          <MemoryJournal onBack={vi.fn()} fetchRecentCapturesImpl={fetchWith([saved, forgotten])} />
        </I18nProvider>,
      );

      await screen.findByText(reason);
      const [decision, capture] = screen.getAllByTestId("memory-journal-row");
      expect(within(decision!).getByText(reason)).toBeInTheDocument();
      expect(within(capture!).getByText(source)).toBeInTheDocument();
      expect(within(decision!).queryByText(source)).not.toBeInTheDocument();
    },
  );
});

// #4698: the test browser speaks English; the time follows the language chosen in Keiko.
describe("MemoryJournal capture time", () => {
  it("writes the capture time in the UI language and keeps an ISO value for machines", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      // Local noon is 3 March in every time zone.
      const occurredAt = new Date(2026, 2, 3, 12).getTime();
      expect(new Date(occurredAt).toLocaleDateString(undefined, { month: "long" })).toBe("March");
      render(
        <I18nProvider>
          <MemoryJournal
            onBack={vi.fn()}
            fetchRecentCapturesImpl={fetchWith([makeCapture("dated", occurredAt)])}
          />
        </I18nProvider>,
      );
      const time = (await screen.findByText(/^Erfasst /u)).closest("time");
      expect(time).toHaveAttribute("dateTime", new Date(occurredAt).toISOString());
      expect(time?.textContent).toMatch(/^Erfasst 3\. März 2026/u);
      expect(time?.textContent).not.toContain(new Date(occurredAt).toISOString());
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
});

// #4214: nobody approves a memory. The Journal offers no Keep; a capture Keiko does not use is
// marked as unused and, like every other row, can be deleted.
describe("MemoryJournal without approval", () => {
  it("offers no Keep, mode badge or review wording on any row", async () => {
    renderJournal([
      makeCapture("proposed", 300, { outcome: "proposed" }),
      makeCapture("live-proposed", 200, { outcome: "proposed", currentStatus: "proposed" }),
      makeCapture("accepted", 100),
    ]);
    const rows = await screen.findAllByTestId("memory-journal-row");
    expect(screen.queryByRole("button", { name: /keep|approve|accept/i })).toBeNull();
    expect(screen.queryByText(/Awaiting review|waits for your review|Ask for approval/)).toBeNull();
    expect(rows[0]).toHaveAttribute("data-unused", "true");
    expect(rows[1]).toHaveAttribute("data-unused", "true");
    expect(rows[2]).toHaveAttribute("data-unused", "false");
  });

  it("marks an unused capture as such, with delete only, and never as accepted", async () => {
    renderJournal([
      makeCapture("proposed", 200, { outcome: "proposed", currentStatus: "proposed" }),
    ]);
    const row = await screen.findByTestId("memory-journal-row");
    expect(row).toHaveClass("mc-row-unused");
    expect(within(row).getByText(/Keiko does not use this/)).toBeInTheDocument();
    expect(within(row).getAllByRole("button")).toHaveLength(1);
    expect(within(row).getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(within(row).queryByText("Accepted")).not.toBeInTheDocument();
  });

  it("does not mark a capture accepted after the capture decision as unused", async () => {
    renderJournal([makeCapture("later", 100, { outcome: "proposed", currentStatus: "accepted" })]);
    const row = await screen.findByTestId("memory-journal-row");
    expect(row).toHaveAttribute("data-unused", "false");
    expect(within(row).queryByText(/Keiko does not use this/)).not.toBeInTheDocument();
  });
});

describe("MemoryJournal Delete", () => {
  it("names a MemoriaViva deletion and leaves an unknown historical origin unassigned", async () => {
    const historical: MemoryRecentCapture = {
      outcome: "forgotten",
      eventId: "older-forget",
      scope: { kind: "global" },
      reason: "forgotten-by-person",
      occurredAt: 100,
      provenance: { initiatorSurface: "system", sourceKind: "explicit-user-instruction" },
    };
    const known: MemoryRecentCapture = {
      ...historical,
      eventId: "window-forget",
      occurredAt: 200,
      provenance: { ...historical.provenance, forgetterSurface: "memory-center" },
    };
    renderJournal([historical, known]);
    expect(await screen.findByText("Surface MemoriaViva")).toBeVisible();
    expect(screen.getByText("Source not recorded")).toBeVisible();
  });

  it("disables other deletes until the selected Journal request settles", async () => {
    const user = userEvent.setup();
    const result = deferred<{ forgotten: true; memoryIds: string[]; count: number }>();
    const forgetImpl = vi.fn().mockReturnValue(result.promise);
    const captures = [makeCapture("one", 200), makeCapture("two", 100)];
    renderJournal(captures, { forgetMemoryImpl: forgetImpl });
    const [first, second] = await screen.findAllByRole("button", { name: "Delete" });
    if (first === undefined || second === undefined) throw new Error("Missing delete controls");
    await user.click(first);
    expect(first).toHaveAccessibleName("Deleting…");
    expect(second).toHaveAttribute("aria-disabled", "true");
    await user.click(second);
    expect(forgetImpl).toHaveBeenCalledExactlyOnceWith("one", undefined, 201);
    await act(async () => result.resolve({ forgotten: true, memoryIds: ["one"], count: 1 }));
    expect(second).toHaveAttribute("aria-disabled", "false");
  });
  it("forgets once, never resurrects the row, and focuses the next row", async () => {
    const user = userEvent.setup();
    const forgetImpl = vi
      .fn()
      .mockResolvedValue({ forgotten: true, memoryIds: ["newest"], count: 1 });
    const captures = [makeCapture("newest", 200), makeCapture("next", 100)];
    const firstFetch = fetchWith(captures);
    const { rerender } = render(
      <MemoryJournal
        onBack={vi.fn()}
        fetchRecentCapturesImpl={firstFetch}
        forgetMemoryImpl={forgetImpl}
      />,
    );
    const first = (await screen.findAllByTestId("memory-journal-row"))[0]!;
    await user.click(within(first).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(screen.getAllByTestId("memory-journal-row")).toHaveLength(1));
    const next = screen.getByTestId("memory-journal-row");
    expect(next).toHaveAttribute("data-memory-id", "next");
    expect(next).toHaveFocus();

    rerender(
      <MemoryJournal
        onBack={vi.fn()}
        fetchRecentCapturesImpl={fetchWith(captures)}
        forgetMemoryImpl={forgetImpl}
      />,
    );
    await waitFor(() => expect(screen.getAllByTestId("memory-journal-row")).toHaveLength(1));
    expect(screen.queryByText("Memory newest")).not.toBeInTheDocument();
    expect(forgetImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps the Forget announcement after the canonical Journal refresh", async () => {
    const user = userEvent.setup();
    const removed = makeCapture("remove", 200);
    const retained = makeCapture("retain", 100);
    const forgotten: MemoryRecentCapture = {
      eventId: "decision-forget",
      outcome: "forgotten",
      scope: removed.scope,
      provenance: removed.provenance,
      occurredAt: 300,
      reason: "forgotten-by-person",
    };
    const reload = deferred<MemoryRecentCapturesResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce(response([removed, retained]))
      .mockReturnValueOnce(reload.promise)
      .mockResolvedValueOnce(response([forgotten, retained, makeCapture("recent", 400)]));
    renderJournal([], {
      fetchRecentCapturesImpl: load,
      forgetMemoryImpl: (id) =>
        forgetMemory(id, async () => ({ forgotten: true, memoryIds: [id], count: 1 })),
    });
    const [first, next] = await screen.findAllByTestId("memory-journal-row");
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("2 recent captures loaded");
    await user.click(within(first!).getByRole("button", { name: "Delete" }));

    expect(status).toHaveTextContent("Entry deleted");
    expect(next).toHaveFocus();
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => reload.resolve(response([forgotten, retained])));
    expect(screen.getByText("Deleted", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText(removed.bodyExcerpt ?? "")).not.toBeInTheDocument();
    expect(next).toHaveFocus();
    expect(status).toHaveTextContent("Entry deleted");

    await act(async () => {
      notifyMemoryVaultViewChange({ kind: "updated", ids: ["retain"] });
    });
    expect(screen.getByText("Memory recent")).toBeInTheDocument();
    expect(status).toHaveTextContent("3 recent captures loaded");
  });

  it("focuses the correct rejected row after Forget when rejected decisions share occurredAt/mode/reason", async () => {
    const user = userEvent.setup();
    const sharedRejectedShape = {
      outcome: "rejected",
      scope: { kind: "global" },
      mode: "supervised-coding",
      provenance: { initiatorSurface: "conversation-center", sourceKind: "system-default" },
      occurredAt: 500,
      reason: "denied-category",
    } as const;
    const rejectedFirst: MemoryRecentCapture = { ...sharedRejectedShape, eventId: "event-first" };
    const rejectedSecond: MemoryRecentCapture = {
      ...sharedRejectedShape,
      eventId: "event-second",
    };
    const toRemove = makeCapture("toRemove", 700);
    const forgetImpl = vi
      .fn()
      .mockResolvedValue({ forgotten: true, memoryIds: ["toRemove"], count: 1 });
    renderJournal([toRemove, rejectedFirst, rejectedSecond], { forgetMemoryImpl: forgetImpl });

    const rows = await screen.findAllByTestId("memory-journal-row");
    await user.click(within(rows[0]!).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(screen.getAllByTestId("memory-journal-row")).toHaveLength(2));
    const remaining = screen.getAllByTestId("memory-journal-row");
    expect(remaining[0]).toHaveFocus();
  });

  it("focuses the heading when Forget empties the Journal", async () => {
    const user = userEvent.setup();
    renderJournal([makeCapture("only", 100)], {
      forgetMemoryImpl: vi
        .fn()
        .mockResolvedValue({ forgotten: true, memoryIds: ["only"], count: 1 }),
    });
    const row = await screen.findByTestId("memory-journal-row");
    await user.click(within(row).getByRole("button", { name: "Delete" }));

    expect(await screen.findByTestId("memory-journal-empty")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Memory Journal" })).toHaveFocus();
  });

  it("keeps a failed Forget row visible, reports a redacted alert, and retains focus", async () => {
    const user = userEvent.setup();
    renderJournal([makeCapture("stable", 100)], {
      forgetMemoryImpl: vi.fn().mockRejectedValue(new Error("raw backend detail")),
    });
    const forgetButton = within(await screen.findByTestId("memory-journal-row")).getByRole(
      "button",
      { name: "Delete" },
    );
    await user.click(forgetButton);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This entry could not be deleted. Try again.",
    );
    expect(screen.getByTestId("memory-journal-row")).toBeInTheDocument();
    expect(forgetButton).toHaveFocus();
    expect(screen.getByRole("alert")).not.toHaveTextContent("raw backend detail");
    expect(screen.getByRole("alert")).not.toHaveTextContent(/\(|[A-Z]{4,}_[A-Z]+/);
  });
});

describe("MemoryJournal accessibility", () => {
  it("has no detectable accessibility violations", async () => {
    const refused: MemoryRecentCapture = {
      eventId: "event-refused",
      outcome: "rejected",
      scope: { kind: "global" },
      mode: "governed-assist",
      provenance: {
        initiatorSurface: "conversation-center",
        sourceKind: "system-default",
      },
      occurredAt: 200,
      reason: "denied-category",
    };
    const { container } = renderJournal([refused, makeCapture("accessible", 100)]);
    expect(await screen.findAllByTestId("memory-journal-row")).toHaveLength(2);
    expect(await axe(container)).toHaveNoViolations();
  });
});
