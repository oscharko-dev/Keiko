import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { CodingWorkbenchProgress } from "./CodingWorkbenchProgress";
import { PanelTitle } from "./CodingWorkbenchPanelTitle";
import { WorkbenchSlotProvider } from "@/lib/workbench-slot";

// #3637: `focusDecision` (CodingWorkbenchProgress.tsx) scrolls the target heading into view and
// calls `.focus()` on it by a fixed id, but an ordinary `<h3>` is never focusable. Reproduces each
// decision card's actual heading (`PanelTitle`) beside the progress bar, exactly as
// `CodingWorkbenchWindow` mounts them, instead of a hand-rolled heading — the bug is specifically
// in the contract between the two, so both must be exercised together.
function renderScene(props: {
  readonly state: "awaiting-approval" | "running";
  readonly review: boolean;
  readonly questions: number;
  readonly headingId: string;
  readonly headingText: string;
}): void {
  render(
    <>
      <CodingWorkbenchProgress
        state={props.state}
        review={props.review}
        questions={props.questions}
        starting={false}
      />
      <PanelTitle eyebrow="Eyebrow" id={props.headingId} focusable>
        {props.headingText}
      </PanelTitle>
    </>,
  );
}

describe("CodingWorkbenchProgress decision focus (#3637)", () => {
  it("withdraws a decision link as soon as the run fails", () => {
    render(<CodingWorkbenchProgress state="failed" review questions={1} starting={false} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("moves focus to the pending-approval heading when Review is activated", async () => {
    const user = userEvent.setup();
    renderScene({
      state: "awaiting-approval",
      review: false,
      questions: 0,
      headingId: "permission-title",
      headingText: "Confirm this action",
    });

    await user.click(screen.getByRole("button", { name: "Review now" }));

    expect(screen.getByRole("heading", { name: "Confirm this action" })).toHaveFocus();
  });

  it("moves focus to the changeset-review heading when Review is activated", async () => {
    const user = userEvent.setup();
    renderScene({
      state: "running",
      review: true,
      questions: 0,
      headingId: "changeset-review-title",
      headingText: "Review the proposed file change",
    });

    await user.click(screen.getByRole("button", { name: "Review now" }));

    expect(screen.getByRole("heading", { name: "Review the proposed file change" })).toHaveFocus();
  });

  it("moves focus to the question heading when Answer is activated", async () => {
    const user = userEvent.setup();
    renderScene({
      state: "running",
      review: false,
      questions: 1,
      headingId: "coding-workbench-question-prompt",
      headingText: "Question from the run",
    });

    await user.click(screen.getByRole("button", { name: "Answer question" }));

    expect(screen.getByRole("heading", { name: "Question from the run" })).toHaveFocus();
  });
});

// #4681: with two Workbenches open, "Answer question" in Workbench 2 focused Workbench 1's question,
// because every Workbench rendered the same fixed heading id.
describe("CodingWorkbenchProgress with several Workbenches open", () => {
  it("focuses the question of its own Workbench, never another one's", async () => {
    const user = userEvent.setup();
    const workbench = (slot: number): ReactNode => (
      <WorkbenchSlotProvider slot={slot}>
        <section aria-label={`Workbench ${String(slot + 1)}`}>
          <CodingWorkbenchProgress state="running" review={false} questions={1} starting={false} />
          <PanelTitle eyebrow="Eyebrow" id="coding-workbench-question-prompt" focusable>
            {`Question ${String(slot + 1)}`}
          </PanelTitle>
        </section>
      </WorkbenchSlotProvider>
    );
    render(
      <>
        {workbench(0)}
        {workbench(1)}
      </>,
    );

    const second = screen.getByRole("region", { name: "Workbench 2" });
    await user.click(within(second).getByRole("button"));

    expect(document.activeElement).toBe(
      within(second).getByRole("heading", { name: "Question 2" }),
    );
    const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
