import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";
import { CODING_WORKBENCH_FRESH_SESSION_REASONS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  CodingRunContextNotice,
  FreshSessionNotice,
  freshSessionNoticeKey,
  freshSessionReasonOnDisplay,
} from "./CodingRunContextNotice";

// Lab 2026-12-14: a follow-up whose previous session was not kept started fresh without a word.
// The notice says why and what stays, calmly: a status, never an alert.
describe("the fresh-session notice", () => {
  it("renders nothing while the run continued its session", () => {
    const { container } = render(<FreshSessionNotice reason={undefined} />);

    expect(container).toBeEmptyDOMElement();
  });

  it.each(CODING_WORKBENCH_FRESH_SESSION_REASONS)(
    "says why for %s and that the workspace keeps every change, as a calm status",
    async (reason) => {
      const { container } = render(<FreshSessionNotice reason={reason} />);

      const notice = screen.getByRole("status");
      expect(notice).toHaveTextContent("fresh session");
      expect(notice).toHaveTextContent("every change in the workspace stays");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  it("gives every reason its own sentence", () => {
    const keys = CODING_WORKBENCH_FRESH_SESSION_REASONS.map(freshSessionNoticeKey);

    expect(new Set(keys).size).toBe(CODING_WORKBENCH_FRESH_SESSION_REASONS.length);
    expect(freshSessionNoticeKey(undefined)).toBeUndefined();
  });

  it("speaks only about the task on display", () => {
    const snapshot = {
      conversationId: "task-7",
      freshSessionReason: "previous-session-not-kept",
    } as const;

    expect(freshSessionReasonOnDisplay(snapshot, "task-7")).toBe("previous-session-not-kept");
    expect(freshSessionReasonOnDisplay(snapshot, "task-8")).toBeUndefined();
    expect(freshSessionReasonOnDisplay(snapshot, undefined)).toBeUndefined();
    expect(freshSessionReasonOnDisplay(null, "task-7")).toBeUndefined();
    expect(freshSessionReasonOnDisplay({ conversationId: "task-7" }, "task-7")).toBeUndefined();
  });
});

describe("CodingRunContextNotice", () => {
  it("renders nothing without text and the text as a status with it", () => {
    const { container, rerender } = render(<CodingRunContextNotice text={undefined} />);
    expect(container).toBeEmptyDOMElement();

    rerender(<CodingRunContextNotice text="The run continues from the task's history." />);
    expect(screen.getByRole("status")).toHaveTextContent("continues from the task's history");
  });
});
