import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityMessage,
} from "@oscharko-dev/keiko-contracts";

import { WorkbenchCurrentRequest, WorkbenchShortcuts } from "./CodingWorkbenchFrameActions";

const AT = "2026-12-22T08:00:00.000Z";

function message(
  messageId: string,
  text: string,
  extra: Partial<CodingSafeActivityMessage> = {},
): CodingSafeActivityMessage {
  return {
    messageId,
    role: "user",
    occurredAt: AT,
    segments: [{ kind: "text", text, truncated: false }],
    truncated: false,
    ...extra,
  };
}

function feed(
  ...turns: readonly (readonly CodingSafeActivityMessage[])[]
): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: turns.map((messages, index) => ({
      turnId: `turn-${String(index)}`,
      messages,
      tools: [],
      truncated: false,
    })),
    truncated: false,
    droppedEventCount: 0,
  };
}

const request = (): HTMLElement | null =>
  screen.queryByText("Current request")?.closest("details") ?? null;

describe("the current request above a running task", () => {
  it("stays the person's last request while Keiko continues it in turns of its own", () => {
    render(
      <WorkbenchCurrentRequest
        feed={feed(
          [message("m-1", "First request"), message("m-2", "Fix the parser")],
          [message("m-3", "Rerun the failed check.", { origin: "keiko" })],
        )}
      />,
    );
    expect(request()).toHaveTextContent("Fix the parser");
    expect(request()).not.toHaveTextContent("Rerun the failed check.");
  });

  it("names no request when only Keiko's own messages are left", () => {
    render(
      <WorkbenchCurrentRequest feed={feed([message("m-1", "Rerun it.", { origin: "keiko" })])} />,
    );
    expect(request()).toBeNull();
  });

  it.each([
    ["message", { truncated: true }],
    ["segment", { segments: [{ kind: "text", text: "Fix the", truncated: true }] }],
  ] as const)("marks a request whose %s was shortened", (_name, extra) => {
    render(<WorkbenchCurrentRequest feed={feed([message("m-1", "Fix the", extra)])} />);
    expect(request()).toHaveTextContent("Text shortened");
  });

  it("marks nothing on a whole request", () => {
    render(<WorkbenchCurrentRequest feed={feed([message("m-1", "Fix the parser")])} />);
    expect(request()).not.toHaveTextContent("Text shortened");
  });
});

it("lists what each key does in every state of the Workbench", () => {
  render(<WorkbenchShortcuts onClose={vi.fn()} />);
  const dialog = within(screen.getByRole("dialog", { name: "Keyboard shortcuts" }));
  const action = (keys: string): string | null | undefined =>
    dialog.getByText(keys).closest("div")?.querySelector("dd")?.textContent;
  expect(action("Enter")).toBe("Send the message or start the run");
  expect(action("Ctrl / ⌘ + Enter")).toBe("Queue the message while a run is working");
  expect(action("1–4")).toContain("approve or deny");
});
