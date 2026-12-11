// Epic #270 — QiHubPanel tests. The hub lists past runs and opens a run as a result card via the
// injected `openRun` callback; finishing a run from the launcher also opens its card.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { QiHubPanel } from "./QiHubPanel";
import type { QualityIntelligenceUiRunSummary } from "@oscharko-dev/keiko-contracts";

function makeRun(
  id: string,
  status: QualityIntelligenceUiRunSummary["status"],
  reviewState: QualityIntelligenceUiRunSummary["reviewState"] = "open",
  degraded = false,
): QualityIntelligenceUiRunSummary {
  return {
    id,
    status,
    requestedAt: "2026-06-01T10:00:00.000Z",
    completedAt: status === "running" ? null : "2026-06-01T10:01:00.000Z",
    totals: { candidates: 3, findings: 0, exports: 0 },
    // Issue #282 A11y-2: reviewState is now required on the wire summary (backend contract update).
    reviewState,
    ...(degraded ? { degraded: true, reasonSummary: "qi-judge-unavailable" } : {}),
  };
}

// fetchQiRuns returns the full wire envelope (issue #646) so the hub can render the
// "more available" indicator when the route truncated the list (uiux-fix F030 C277).
const fakeFetch = (
  runs: readonly QualityIntelligenceUiRunSummary[],
): typeof import("@/lib/quality-intelligence-api").fetchQiRuns =>
  vi.fn().mockResolvedValue({
    runs,
    limit: 50,
    totalRunIds: runs.length,
    truncated: false,
  }) as unknown as typeof import("@/lib/quality-intelligence-api").fetchQiRuns;

describe("QiHubPanel", () => {
  it("renders the run launcher form", async () => {
    render(<QiHubPanel openRun={vi.fn()} fetchRunsImpl={fakeFetch([])} />);
    expect(await screen.findByRole("button", { name: /generate test cases/i })).toBeInTheDocument();
  });

  it("lists fetched runs", async () => {
    const runs = [makeRun("qi-run-aaaa1111", "succeeded"), makeRun("qi-run-bbbb2222", "failed")];
    render(<QiHubPanel openRun={vi.fn()} fetchRunsImpl={fakeFetch(runs)} />);
    expect(
      await screen.findByRole("button", { name: /^open run qi-run-aaaa1111, /i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^open run qi-run-bbbb2222, /i }),
    ).toBeInTheDocument();
  });

  it("labels a persisted stage-failure run as Degraded in visible and announced list status", async () => {
    render(
      <QiHubPanel
        openRun={vi.fn()}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-degraded", "succeeded", "open", true)])}
      />,
    );

    // The announced name is the visible row content behind the sr-only "Open run <id>" verb, so the
    // degraded status is both announced and visible (WCAG 2.5.3 Label in Name).
    const row = await screen.findByRole("button", {
      name: /^open run qi-run-degraded, .*\bDegraded\b.*\bReview:\s?Open\b.*\d+ test cases$/i,
    });
    expect(within(row).getByText("Degraded")).toBeInTheDocument();
    expect(within(row).queryByText("Succeeded")).not.toBeInTheDocument();
  });

  it("calls openRun with an empty source handle set when a historical run row is clicked", async () => {
    const user = userEvent.setup();
    const openRun = vi.fn();
    render(
      <QiHubPanel
        openRun={openRun}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-aaaa1111", "succeeded")])}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /open run qi-run-aaaa1111/i }));
    expect(openRun).toHaveBeenCalledWith("qi-run-aaaa1111", []);
  });

  it("shows an empty state when there are no runs", async () => {
    render(<QiHubPanel openRun={vi.fn()} fetchRunsImpl={fakeFetch([])} />);
    expect(await screen.findByText(/no runs yet/i)).toBeInTheDocument();
  });

  it("names each run row with status, date and case count for assistive tech (F030 C270)", async () => {
    render(
      <QiHubPanel
        openRun={vi.fn()}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-aaaa1111", "failed")])}
      />,
    );
    // The computed name must carry status + date + case count, not just the id, so failed and
    // succeeded runs are distinguishable while list-navigating.
    // "test cases" is the suite-wide object name (uiux-fix F047 C388).
    expect(
      await screen.findByRole("button", {
        name: /^open run qi-run-aaaa1111, .*\bFailed\b.*\b3 test cases$/i,
      }),
    ).toBeInTheDocument();
  });

  it("leads with the run date and truncates the opaque id with an ellipsis (F038 C145)", async () => {
    render(
      <QiHubPanel
        openRun={vi.fn()}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-cccc3333-very-long-id", "succeeded")])}
      />,
    );
    // The wire summary carries no source label, so the date is the only human-recognizable
    // signal — it renders as the primary line; the id is secondary meta and must visibly
    // signal its truncation (slice(0, 16) + "…"), never pose as a complete id.
    expect(await screen.findByText("qi-run-cccc3333-…")).toBeInTheDocument();
    const row = screen.getByRole("button", { name: /open run qi-run-cccc3333-very-long-id/i });
    const title = row.querySelector(".qi-run-title");
    expect(title).not.toBeNull();
    expect(title?.textContent).toBe(
      new Date("2026-06-01T10:00:00.000Z").toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    );
  });

  it("shows a 'more available' note and the total count when the list is truncated (F030 C277)", async () => {
    const truncatedFetch = vi.fn().mockResolvedValue({
      runs: [makeRun("qi-run-aaaa1111", "succeeded"), makeRun("qi-run-bbbb2222", "failed")],
      limit: 2,
      totalRunIds: 5,
      truncated: true,
    }) as unknown as typeof import("@/lib/quality-intelligence-api").fetchQiRuns;
    render(<QiHubPanel openRun={vi.fn()} fetchRunsImpl={truncatedFetch} />);
    expect(await screen.findByTestId("qi-runs-truncated")).toHaveTextContent(
      "Showing 2 of 5 runs.",
    );
  });

  it("surfaces a retryable error when the run list fails to load", async () => {
    const failing = vi
      .fn()
      .mockRejectedValue(
        new Error("boom"),
      ) as unknown as typeof import("@/lib/quality-intelligence-api").fetchQiRuns;
    render(<QiHubPanel openRun={vi.fn()} fetchRunsImpl={failing} />);
    expect(await screen.findByTestId("qi-error-state")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("paginates the run list and reveals the rest on Show more (#280)", async () => {
    const runs = Array.from({ length: 30 }, (_, i) =>
      makeRun(`qi-run-${i.toString().padStart(4, "0")}`, "succeeded"),
    );
    render(<QiHubPanel openRun={vi.fn()} fetchRunsImpl={fakeFetch(runs)} />);

    const list = await screen.findByRole("list", { name: /run list/i });
    // First page only: 25 of 30 rendered into the DOM.
    expect(within(list).getAllByRole("listitem")).toHaveLength(25);

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /show more runs \(5 remaining\)/i }));

    expect(within(list).getAllByRole("listitem")).toHaveLength(30);
    expect(screen.queryByRole("button", { name: /show more runs/i })).not.toBeInTheDocument();
  });

  // ── Run deletion control (Issue #282 follow-up) ─────────────────────────────

  const fakeDelete = (): typeof import("@/lib/quality-intelligence-api").deleteQiRun =>
    vi.fn().mockResolvedValue({
      runId: "qi-run-aaaa1111",
      status: "deleted",
      removedCompanionSuffixes: [".review.json"],
    }) as unknown as typeof import("@/lib/quality-intelligence-api").deleteQiRun;

  it("requires an explicit confirm — a single Delete click does NOT call the delete API", async () => {
    const user = userEvent.setup();
    const deleteImpl = fakeDelete();
    render(
      <QiHubPanel
        openRun={vi.fn()}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-aaaa1111", "succeeded")])}
        deleteImpl={deleteImpl}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /delete run/i }));
    expect(deleteImpl).not.toHaveBeenCalled();
    // The confirm affordance is revealed only after the first click.
    expect(screen.getByRole("button", { name: /confirm delete/i })).toBeInTheDocument();
  });

  it("deletes a run on confirm and removes it from the list after the refetch", async () => {
    const user = userEvent.setup();
    const deleteImpl = fakeDelete();
    // First load returns the run; the post-delete refetch returns an empty list.
    const fetchRunsImpl = vi
      .fn()
      .mockResolvedValueOnce({
        runs: [makeRun("qi-run-aaaa1111", "succeeded")],
        limit: 50,
        totalRunIds: 1,
        truncated: false,
      })
      .mockResolvedValueOnce({
        runs: [],
        limit: 50,
        totalRunIds: 0,
        truncated: false,
      }) as unknown as typeof import("@/lib/quality-intelligence-api").fetchQiRuns;
    render(<QiHubPanel openRun={vi.fn()} fetchRunsImpl={fetchRunsImpl} deleteImpl={deleteImpl} />);
    await user.click(await screen.findByRole("button", { name: /delete run/i }));
    await user.click(screen.getByRole("button", { name: /confirm delete/i }));
    expect(deleteImpl).toHaveBeenCalledWith("qi-run-aaaa1111");
    // The refetch (2nd call) returns [], so the row is gone and the empty state shows.
    expect(await screen.findByText(/no runs yet/i)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /open run qi-run-aaaa1111/i }),
    ).not.toBeInTheDocument();
  });

  it("does not call the delete API when the confirm is cancelled", async () => {
    const user = userEvent.setup();
    const deleteImpl = fakeDelete();
    render(
      <QiHubPanel
        openRun={vi.fn()}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-aaaa1111", "succeeded")])}
        deleteImpl={deleteImpl}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /delete run/i }));
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(deleteImpl).not.toHaveBeenCalled();
    // Cancel collapses the confirm strip and restores the Delete trigger.
    expect(screen.getByRole("button", { name: /delete run/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /confirm delete/i })).not.toBeInTheDocument();
  });

  it("surfaces a retryable error (without crashing) when the delete fails", async () => {
    const user = userEvent.setup();
    const deleteImpl = vi
      .fn()
      .mockRejectedValue(
        new Error("nope"),
      ) as unknown as typeof import("@/lib/quality-intelligence-api").deleteQiRun;
    render(
      <QiHubPanel
        openRun={vi.fn()}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-aaaa1111", "succeeded")])}
        deleteImpl={deleteImpl}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /delete run/i }));
    await user.click(screen.getByRole("button", { name: /confirm delete/i }));
    expect(deleteImpl).toHaveBeenCalledWith("qi-run-aaaa1111");
    // The reused panel error channel renders a retryable alert rather than throwing; the run data
    // is preserved and returns via Retry → loadRuns.
    expect(await screen.findByTestId("qi-error-state")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  // ── Delete focus restoration (GEN-UI-FOCUS-003 / test-plan #46, WCAG 2.4.3) ────
  // A confirmed delete unmounts the focused row. Focus must land on a stable surviving control
  // (the next/previous run's Open button, or the runs heading when the last run is removed) —
  // never stranded on <body>.

  it("moves focus to a surviving run's Open button after deleting one of several runs (#46)", async () => {
    const user = userEvent.setup();
    const deleteImpl = fakeDelete();
    // First load: two runs. Post-delete refetch: only the second (surviving) run.
    const fetchRunsImpl = vi
      .fn()
      .mockResolvedValueOnce({
        runs: [makeRun("qi-run-aaaa1111", "succeeded"), makeRun("qi-run-bbbb2222", "succeeded")],
        limit: 50,
        totalRunIds: 2,
        truncated: false,
      })
      .mockResolvedValueOnce({
        runs: [makeRun("qi-run-bbbb2222", "succeeded")],
        limit: 50,
        totalRunIds: 1,
        truncated: false,
      }) as unknown as typeof import("@/lib/quality-intelligence-api").fetchQiRuns;
    render(<QiHubPanel openRun={vi.fn()} fetchRunsImpl={fetchRunsImpl} deleteImpl={deleteImpl} />);

    // Delete the FIRST run. Its two-step confirm control lives in that row.
    const firstDelete = (
      await screen.findAllByRole("button", { name: /delete run/i })
    )[0] as HTMLElement;
    await user.click(firstDelete);
    await user.click(screen.getByRole("button", { name: /confirm delete/i }));

    // After the refetch commits, focus parks on the surviving run's Open button — not <body>.
    const survivingOpen = await screen.findByRole("button", {
      name: /open run qi-run-bbbb2222/i,
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(survivingOpen);
    });
    expect(document.activeElement).not.toBe(document.body);
  });

  it("moves focus to the runs heading after deleting the last run (#46)", async () => {
    const user = userEvent.setup();
    const deleteImpl = fakeDelete();
    const fetchRunsImpl = vi
      .fn()
      .mockResolvedValueOnce({
        runs: [makeRun("qi-run-aaaa1111", "succeeded")],
        limit: 50,
        totalRunIds: 1,
        truncated: false,
      })
      .mockResolvedValueOnce({
        runs: [],
        limit: 50,
        totalRunIds: 0,
        truncated: false,
      }) as unknown as typeof import("@/lib/quality-intelligence-api").fetchQiRuns;
    render(<QiHubPanel openRun={vi.fn()} fetchRunsImpl={fetchRunsImpl} deleteImpl={deleteImpl} />);

    await user.click(await screen.findByRole("button", { name: /delete run/i }));
    await user.click(screen.getByRole("button", { name: /confirm delete/i }));

    // The last run is gone (empty state), so focus parks on the (focusable) runs heading — the
    // empty-state container is not focusable — and is never stranded on <body>.
    await screen.findByText(/no runs yet/i);
    const heading = screen.getByRole("heading", { name: /^runs$/i });
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });
    expect(document.activeElement).not.toBe(document.body);
  });

  // Issue #282 A11y-2: run rows must show a review badge next to the status badge, and the
  // aria-label must include the review state so screen-reader list-navigation announces it.
  it("renders a review badge for each run row defaulting to 'Open' (AC1 — Issue #282)", async () => {
    render(
      <QiHubPanel
        openRun={vi.fn()}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-rev-badge-1", "succeeded")])}
      />,
    );
    // Wait for the run list to appear, then assert the review badge is present.
    await screen.findByRole("button", { name: /open run qi-run-rev-badge-1/i });
    // ReviewBadge renders a sr-only "Review: " prefix followed by the label.
    // The combined text node is "Review: Open".
    expect(screen.getByText(/^Open$/i)).toBeInTheDocument();
  });

  it("renders the correct review badge when reviewState is 'approved'", async () => {
    render(
      <QiHubPanel
        openRun={vi.fn()}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-rev-approved", "succeeded", "approved")])}
      />,
    );
    await screen.findByRole("button", { name: /open run qi-run-rev-approved/i });
    expect(screen.getByText(/^Approved$/i)).toBeInTheDocument();
  });

  it("includes the review state in the run-row accessible name (AC1 — Issue #282 A11y-2)", async () => {
    render(
      <QiHubPanel
        openRun={vi.fn()}
        fetchRunsImpl={fakeFetch([makeRun("qi-run-aria-rev", "succeeded", "rejected")])}
      />,
    );
    // The name must include "Review: Rejected" so SR list-navigation announces lifecycle.
    expect(
      await screen.findByRole("button", {
        name: /^open run qi-run-aria-rev, .*\bReview:\s?Rejected\b/i,
      }),
    ).toBeInTheDocument();
  });
});
