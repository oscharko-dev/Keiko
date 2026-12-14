import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";
import { RunMemoriesView, runMemoriesRefreshSignal } from "./CodingWorkbenchRunMemories";

const MEMORIES: readonly CodingWorkbenchRunMemoryEntry[] = [
  { memoryId: "mem-1", bodyExcerpt: "This repository formats with Prettier.", via: "start" },
  { memoryId: "mem-2", bodyExcerpt: "Releases are cut on Fridays.", via: "recall" },
];

describe("CodingWorkbenchRunMemories (MemoriaViva in the Workbench)", () => {
  it("shows nothing while the run used no memory or memory is off", () => {
    const { container } = render(<RunMemoriesView memories={[]} />);
    expect(container).toBeEmptyDOMElement();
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
    expect(
      screen.getByText("The run used more memories than this list keeps; these are the first 2."),
    ).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
  });

  // #4698 review: an empty list the server cannot vouch for never reads as "the run used none".
  it("says when Keiko no longer knows which memories the run used", async () => {
    const { container } = render(<RunMemoriesView memories={[]} unavailable />);
    expect(screen.getByText("Keiko can no longer list the memories this run used.")).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says when the run used memories the list cannot show", () => {
    render(<RunMemoriesView memories={[]} partial />);
    expect(screen.getByText("This run used memories that this list cannot show.")).toBeVisible();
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
