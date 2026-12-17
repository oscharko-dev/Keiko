import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";
import {
  CODING_WORKBENCH_FRESH_SESSION_REASONS,
  validateCodingWorkbenchRuntimeSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  CodingRunContextNotice,
  FreshSessionNotice,
  freshSessionNoticeKey,
  freshSessionNoticeOnDisplay,
} from "./CodingRunContextNotice";

// Lab 2026-12-14: a follow-up whose previous session was not kept started fresh without a word.
// The notice says why and what stays, calmly: a status, never an alert.
describe("the fresh-session notice", () => {
  it("updates the existing polite region when a fresh session arrives", () => {
    const { rerender } = render(<FreshSessionNotice reason={undefined} />);
    const standing = screen.getByRole("status");
    expect(standing).toBeEmptyDOMElement();
    expect(standing).toHaveClass("sr-only");

    rerender(<FreshSessionNotice reason="previous-session-not-kept" />);
    expect(screen.getByRole("status")).toBe(standing);
    expect(standing).toHaveTextContent("fresh session");
    expect(standing).toHaveTextContent("Your earlier conversation is available in Coding History.");
    expect(standing).toHaveClass("sr-only");
  });

  it("announces a bounded excerpt only once its delivery is confirmed", () => {
    const { rerender } = render(<FreshSessionNotice reason="runtime-changed" />);
    const standing = screen.getByRole("status");
    expect(standing).toHaveTextContent("Your earlier conversation is available in Coding History.");
    rerender(<FreshSessionNotice reason="runtime-changed" historyDispatched />);
    expect(screen.getByRole("status")).toBe(standing);
    expect(standing).toHaveTextContent(
      "The new session received an excerpt of your earlier conversation.",
    );
  });

  it.each(CODING_WORKBENCH_FRESH_SESSION_REASONS)(
    "says why for %s and that the workspace keeps every change, as a calm status",
    async (reason) => {
      const { container } = render(<FreshSessionNotice reason={reason} />);

      const notice = screen.getByRole("status");
      expect(notice).toHaveTextContent("fresh session");
      expect(notice).toHaveTextContent("Every change in the workspace stays.");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  it("explains why a previous scheduled wake's session stays closed", () => {
    const snapshot = validateCodingWorkbenchRuntimeSnapshot({
      schemaVersion: "1",
      state: "running",
      revision: 1,
      updatedAt: "2026-12-14T00:00:00.000Z",
      runId: "run-1",
      conversationId: "task-1",
      freshSessionReason: "wake-predecessor-fenced",
    });
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) throw new Error("Expected the closed Wake recovery reason");
    render(
      <FreshSessionNotice
        reason={freshSessionNoticeOnDisplay(snapshot.value, "task-1")?.freshSessionReason}
      />,
    );

    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("may already have started");
    expect(notice).toHaveTextContent("will not replay the scheduled continuation automatically");
  });

  it("gives every reason its own sentence", () => {
    const keys = CODING_WORKBENCH_FRESH_SESSION_REASONS.map(freshSessionNoticeKey);

    expect(new Set(keys).size).toBe(CODING_WORKBENCH_FRESH_SESSION_REASONS.length);
    expect(freshSessionNoticeKey(undefined)).toBeUndefined();
  });

  it("speaks only about the task on display", () => {
    const snapshot = {
      conversationId: "task-7",
      freshSessionReason: "previous-session-not-kept",
      freshSessionHistoryDispatched: true,
    } as const;

    expect(freshSessionNoticeOnDisplay(snapshot, "task-7")).toMatchObject({
      freshSessionReason: "previous-session-not-kept",
      freshSessionHistoryDispatched: true,
    });
    expect(freshSessionNoticeOnDisplay(snapshot, "task-8")).toBeUndefined();
    expect(freshSessionNoticeOnDisplay(snapshot, undefined)).toBeUndefined();
    expect(freshSessionNoticeOnDisplay(null, "task-7")).toBeUndefined();
    expect(freshSessionNoticeOnDisplay({ conversationId: "task-7" }, "task-7")).toBeUndefined();
  });
});

describe("CodingRunContextNotice", () => {
  it("leaves focus with the composer and clears the same region when the message leaves", () => {
    function view(text: string | undefined): React.ReactElement {
      return (
        <>
          <textarea aria-label="Task" />
          <CodingRunContextNotice text={text} />
        </>
      );
    }
    const { rerender } = render(view(undefined));
    const standing = screen.getByRole("status");
    const composer = screen.getByRole("textbox", { name: "Task" });
    composer.focus();

    rerender(view("Your earlier conversation is in Coding History."));
    expect(screen.getByRole("status")).toBe(standing);
    expect(standing).toHaveTextContent("Coding History");
    expect(composer).toHaveFocus();

    rerender(view(undefined));
    expect(screen.getByRole("status")).toBe(standing);
    expect(standing).toBeEmptyDOMElement();
    expect(composer).toHaveFocus();
  });
});
