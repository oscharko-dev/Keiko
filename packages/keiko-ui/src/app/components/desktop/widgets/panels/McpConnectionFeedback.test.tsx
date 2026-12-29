import { useContext } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-shared-primitives";
import { claimWindowsCommandsNotice } from "@/lib/protection-notice-api";
import {
  McpConnectionFeedback,
  McpFeedbackContext,
  connectionProblem,
} from "./McpConnectionFeedback";

vi.mock("@/lib/protection-notice-api", () => ({ claimWindowsCommandsNotice: vi.fn() }));

function Fixture() {
  const report = useContext(McpFeedbackContext);
  return (
    <button type="button" onClick={() => report?.({ tracked: true, problem: undefined })}>
      Connect
    </button>
  );
}

it("claims once only for a connected tracked worker and dismisses without a question", async () => {
  vi.mocked(claimWindowsCommandsNotice).mockResolvedValueOnce(true);
  render(
    <McpConnectionFeedback>
      <Fixture />
    </McpConnectionFeedback>,
  );
  expect(claimWindowsCommandsNotice).not.toHaveBeenCalled();
  const connect = screen.getByRole("button", { name: "Connect" });
  fireEvent.click(connect);
  const close = await screen.findByRole("button", { name: "Close notice" });
  close.focus();
  fireEvent.click(close);
  fireEvent.click(connect);
  expect(screen.queryByText(/Windows helper/)).toBeNull();
  expect(claimWindowsCommandsNotice).toHaveBeenCalledExactlyOnceWith(true);
});

it("uses a closed reason and never a message from the server", () => {
  expect(connectionProblem(new ApiError("MCP_LOCAL_START_FAILED", "private", 502), true)).toEqual({
    reason: "MCP_LOCAL_START_FAILED",
    saved: true,
  });
  expect(connectionProblem(new ApiError("private", "private", 502), false)).toBeUndefined();
});
