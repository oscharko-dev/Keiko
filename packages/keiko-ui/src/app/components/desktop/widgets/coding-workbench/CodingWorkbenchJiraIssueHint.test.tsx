import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { CodingWorkbenchJiraIssueHint } from "./CodingWorkbenchJiraIssueHint";

const reported = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-workbench-interaction", () => ({
  reportCodingWorkbenchInteraction: reported,
}));

afterEach(() => {
  cleanup();
  reported.mockReset();
});

const suggestion = {
  key: "PAY-42",
  pod: { id: "pod-acme", name: "Acme", ready: true },
  fromLink: true,
};

describe("CodingWorkbenchJiraIssueHint", () => {
  it("offers the Pod for the named issue and selects it on request", async () => {
    const onChoose = vi.fn<(podId: string) => void>();
    const { container } = render(
      <CodingWorkbenchJiraIssueHint suggestion={suggestion} onChoose={onChoose} />,
    );
    expect(screen.getByText(/PAY-42/u)).toHaveTextContent("Acme");
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(screen.getByRole("button", { name: "Use this Jira Pod" }));
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("pod-acme");
    expect(reported).toHaveBeenCalledExactlyOnceWith({
      interaction: "jira-issue-pod-chosen",
      fromLink: true,
    });
  });

  it("renders nothing without a suggestion", () => {
    render(<CodingWorkbenchJiraIssueHint suggestion={undefined} onChoose={vi.fn()} />);
    expect(screen.queryByTestId("coding-workbench-jira-issue-hint")).not.toBeInTheDocument();
  });
});
