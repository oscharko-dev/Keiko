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

  it("says calmly that the run continued with fresh context, also with no memory listed", async () => {
    const notice =
      "This task continues with fresh context: a memory the earlier session used was forgotten, changed or is not used in this run.";
    const alone = render(<RunMemoriesView memories={[]} freshContext />);
    expect(screen.getByRole("status")).toHaveTextContent(notice);
    expect(await axe(alone.container)).toHaveNoViolations();
    alone.unmount();

    const { container } = render(<RunMemoriesView memories={MEMORIES} freshContext />);
    expect(screen.getByRole("status")).toHaveTextContent(notice);
    expect(screen.getByText("Memories used (2)")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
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
