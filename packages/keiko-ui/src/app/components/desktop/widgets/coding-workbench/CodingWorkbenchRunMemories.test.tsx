import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import * as runMemories from "@/lib/useCodingWorkbenchRunMemories";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";
import {
  CodingWorkbenchRunMemories,
  RunMemoriesView,
  runMemoriesRefreshSignal,
  runMemoriesRunId,
  runMemoriesSignalIsLive,
} from "./CodingWorkbenchRunMemories";

const MEMORIES: readonly CodingWorkbenchRunMemoryEntry[] = [
  { memoryId: "mem-1", bodyExcerpt: "This repository formats with Prettier.", via: "start" },
  { memoryId: "mem-2", bodyExcerpt: "Releases are cut on Fridays.", via: "recall" },
];

describe("CodingWorkbenchRunMemories (MemoriaViva in the Workbench)", () => {
  it("shows nothing while the run used no memory or memory is off", () => {
    const { container } = render(<RunMemoriesView memories={[]} />);
    expect(container.textContent).toBe("");
    expect(container.querySelector("details, p")).toBeNull();
    expect(screen.getByRole("status")).toHaveClass("sr-only");
  });

  it("lists each memory the run used and how it came, behind an accessible disclosure", async () => {
    const { container } = render(<RunMemoriesView memories={MEMORIES} />);
    const summary = screen.getByText("Memories used (2)");
    await userEvent.click(summary);
    expect(screen.getByText("This repository formats with Prettier.")).toBeVisible();
    expect(screen.getByText("At the start")).toBeVisible();
    expect(screen.getByText("Asked during the run")).toBeVisible();
    expect(screen.getByRole("list", { name: "Memories used (2)" })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says when the list is cut, so the count is not read as the whole", async () => {
    const { container } = render(<RunMemoriesView memories={MEMORIES} partial />);
    await userEvent.click(screen.getByText("Memories used (2+)"));
    expect(screen.getByText("2 confirmed. The list may be incomplete.")).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
  });

  // #4698 review: an empty list the server cannot vouch for never reads as "the run used none".
  it("says when Keiko no longer knows which memories the run used", async () => {
    const { container } = render(<RunMemoriesView memories={[]} unavailable />);
    expect(screen.getByText("Keiko cannot tell whether this run used memories.")).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says when the run used memories the list cannot show", () => {
    render(<RunMemoriesView memories={[]} partial />);
    expect(
      screen.getByText("This run may have used memories that this list cannot show."),
    ).toBeVisible();
  });
});

// #4698 review (threads 4909220098, 4909966208).
describe("the Memory disclosure while it is confirmed again", () => {
  it("keeps an open section and its focus, and hides the excerpts until the server answers", async () => {
    const { rerender, container } = render(<RunMemoriesView memories={MEMORIES} />);
    const summary = screen.getByText("Memories used (2)");
    await userEvent.click(summary);
    const details = container.querySelector("details");
    expect(details?.open).toBe(true);
    rerender(<RunMemoriesView memories={[]} checking />);
    expect(container.querySelector("details")).toBe(details);
    expect(details?.open).toBe(true);
    expect(document.activeElement).toBe(screen.getByText("Memories used"));
    expect(screen.queryByText("This repository formats with Prettier.")).toBeNull();
    expect(screen.getByText("Checking which memories this run used…")).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
    rerender(<RunMemoriesView memories={MEMORIES.slice(1)} />);
    expect(container.querySelector("details")).toBe(details);
    expect(screen.getByText("Releases are cut on Fridays.")).toBeVisible();
  });

  it("keeps the open, focused disclosure when pairing no longer allows a Memory read", async () => {
    const { container, rerender } = render(<RunMemoriesView memories={MEMORIES} />);
    const summary = screen.getByText("Memories used (2)");
    await userEvent.click(summary);
    const details = container.querySelector("details");
    rerender(<RunMemoriesView memories={[]} unpaired />);
    expect(container.querySelector("details")).toBe(details);
    expect(details?.open).toBe(true);
    expect(summary).toHaveFocus();
    expect(summary).toHaveTextContent("Memories used");
    expect(
      screen.getByText("Memories are unavailable until this browser session is paired."),
    ).toBeVisible();
    expect(screen.queryByText("Checking which memories this run used…")).not.toBeInTheDocument();
    expect(screen.queryByText("This repository formats with Prettier.")).not.toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("confirms a withdrawal with one calm notice, also once nothing is left to list", async () => {
    const { container } = render(<RunMemoriesView memories={[]} withdrawn />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "A memory this run used is no longer listed. It was forgotten or changed, or Memory was switched off.",
    );
    // The disclosure stays, so focus in it is not lost; it says nothing is listed now.
    await userEvent.click(screen.getByText("Memories used (0)"));
    expect(screen.getByText("No memory used by this run is listed now.")).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("gives no count when a withdrawn list's use is unknown", () => {
    render(<RunMemoriesView memories={[]} withdrawn unavailable />);
    expect(screen.queryByText(/Memories used \(/u)).toBeNull();
    expect(screen.getByText("Memories used")).toBeInTheDocument();
  });

  // #4698 review: a withdrawal that empties the list keeps the focused summary in place.
  it("keeps focus on the summary when a confirmed withdrawal removes the last excerpt", async () => {
    const memory = { memoryId: "mem-1", bodyExcerpt: "Uses pnpm.", via: "start" } as const;
    const { container, rerender } = render(<RunMemoriesView memories={[memory]} />);
    const summary = screen.getByText("Memories used (1)");
    summary.focus();
    const details = container.querySelector("details");
    const notice = container.querySelector("[aria-live=polite]");
    expect(notice).toBeEmptyDOMElement();
    rerender(<RunMemoriesView memories={[]} withdrawn />);
    expect(container.querySelectorAll("[aria-live=polite]")).toHaveLength(1);
    expect(screen.getByRole("status")).toBe(notice);
    expect(container.querySelector("details")).toBe(details);
    expect(document.activeElement).toBe(summary);
    expect(summary).toHaveTextContent("Memories used (0)");
  });

  it("treats only states that can still receive memory as live", () => {
    expect(runMemoriesSignalIsLive("running|call-1")).toBe(true);
    expect(runMemoriesSignalIsLive("awaiting-approval|")).toBe(true);
    expect(runMemoriesSignalIsLive("succeeded|call-1")).toBe(false);
    expect(runMemoriesSignalIsLive("-|")).toBe(false);
    expect(runMemoriesSignalIsLive(undefined)).toBe(false);
  });
});

describe("runMemoriesRefreshSignal", () => {
  const tool = (callId: string, name: string, state: string): object => ({
    callId,
    tool: name,
    state,
  });
  const feed = (tools: readonly object[]): Parameters<typeof runMemoriesRefreshSignal>[1] =>
    ({ turns: [{ tools }] }) as unknown as Parameters<typeof runMemoriesRefreshSignal>[1];

  it("moves with the run state and a newly succeeded memory recall, nothing else", () => {
    const before = runMemoriesRefreshSignal(
      "running",
      feed([
        tool("c1", "keiko-memory_memory_recall", "succeeded"),
        tool("c2", "read", "succeeded"),
      ]),
    );
    expect(
      runMemoriesRefreshSignal(
        "running",
        feed([
          tool("c1", "keiko-memory_memory_recall", "succeeded"),
          tool("c2", "read", "succeeded"),
          tool("c3", "edit", "succeeded"),
          tool("c4", "keiko-memory_memory_recall", "running"),
          tool("c5", "keiko-memory_memory_recall", "failed"),
        ]),
      ),
    ).toBe(before);
    expect(
      runMemoriesRefreshSignal(
        "running",
        feed([
          tool("c1", "keiko-memory_memory_recall", "succeeded"),
          tool("c4", "keiko-memory_memory_recall", "succeeded"),
        ]),
      ),
    ).not.toBe(before);
    expect(runMemoriesRefreshSignal("completed", feed([]))).not.toBe(
      runMemoriesRefreshSignal("running", feed([])),
    );
    expect(runMemoriesRefreshSignal(undefined, null)).toBe("-|");
  });
});

// #4698 review: a task opened from Coding History lists its own run's memories, not the slot's.
describe("runMemoriesRunId", () => {
  it("reads the live run while it is shown, and the shown task's latest run otherwise", () => {
    expect(runMemoriesRunId("run-live", { latestRunId: "run-old" })).toBe("run-live");
    expect(runMemoriesRunId(undefined, { latestRunId: "run-old" })).toBe("run-old");
    expect(runMemoriesRunId(undefined, {})).toBeUndefined();
    expect(runMemoriesRunId(undefined, undefined)).toBeUndefined();
  });
});

// MemoriaViva is hidden from the interface (#4846): a run lists no memories and reads none.
describe("the Workbench run memories while MemoriaViva is hidden", () => {
  it("never starts the run memory read", () => {
    const readMemories = vi.spyOn(runMemories, "useCodingWorkbenchRunMemories");
    try {
      const { container } = render(
        <CodingWorkbenchRunMemories runId="run-1" refresh="succeeded" />,
      );
      expect(readMemories).not.toHaveBeenCalled();
      expect(container).toBeEmptyDOMElement();
    } finally {
      readMemories.mockRestore();
    }
  });
});
