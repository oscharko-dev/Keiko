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
};

describe("CodingWorkbenchJiraIssueHint", () => {
  it("offers the Pod for the named issue and selects it on request", async () => {
    const onChoose = vi.fn<(podId: string) => boolean>().mockReturnValue(true);
    const { container } = render(
      <CodingWorkbenchJiraIssueHint suggestion={suggestion} locked={false} onChoose={onChoose} />,
    );
    expect(screen.getByText(/PAY-42/u)).toHaveTextContent("Acme");
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(screen.getByRole("button", { name: "Use this Jira Pod" }));
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("pod-acme");
    expect(reported).toHaveBeenCalledExactlyOnceWith({ interaction: "jira-issue-pod-chosen" });
  });

  it("records the choice only if the current Jira snapshot admits it", () => {
    const onChoose = vi.fn<(podId: string) => boolean>().mockReturnValue(false);
    render(
      <CodingWorkbenchJiraIssueHint suggestion={suggestion} locked={false} onChoose={onChoose} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use this Jira Pod" }));
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("pod-acme");
    expect(reported).not.toHaveBeenCalled();
  });

  it("renders nothing without a suggestion", () => {
    render(
      <CodingWorkbenchJiraIssueHint suggestion={undefined} locked={false} onChoose={vi.fn()} />,
    );
    expect(screen.queryByTestId("coding-workbench-jira-issue-hint")).not.toBeInTheDocument();
  });

  // #4698 review: while a start reads its issue, the connector menu is locked and the start keeps the
  // Pods it took; the suggestion follows the same lock instead of changing a Pod the start ignores.
  it("offers no choice while the start's configuration is locked", () => {
    const onChoose = vi.fn<(podId: string) => boolean>();
    render(<CodingWorkbenchJiraIssueHint suggestion={suggestion} locked onChoose={onChoose} />);
    const button = screen.getByRole("button", { name: "Use this Jira Pod" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onChoose).not.toHaveBeenCalled();
    expect(reported).not.toHaveBeenCalled();
  });
});
