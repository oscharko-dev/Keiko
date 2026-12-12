import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";
import { RunMemoriesView } from "./CodingWorkbenchRunMemories";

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
});
