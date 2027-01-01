import { fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityMessage,
} from "@oscharko-dev/keiko-contracts";

import {
  activateDecisionKey,
  useWorkbenchMenuActions,
  withQuestionKeys,
  WorkbenchCurrentRequest,
  WorkbenchShortcuts,
} from "./CodingWorkbenchFrameActions";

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

describe("the number keys of an open request", () => {
  function mount(button: { readonly disabled?: boolean; readonly ariaDisabled?: boolean } = {}): {
    readonly approve: ReturnType<typeof vi.fn>;
    readonly card: HTMLElement;
  } {
    const approve = vi.fn();
    render(
      <div role="presentation" data-testid="card" tabIndex={-1} onKeyDown={activateDecisionKey}>
        <input aria-label="Reason" />
        <button
          type="button"
          data-decision-key="1"
          disabled={button.disabled}
          aria-disabled={button.ariaDisabled}
          onClick={approve}
        >
          Allow once
        </button>
      </div>,
    );
    return { approve, card: screen.getByTestId("card") };
  }

  it("press the button they name", () => {
    const { approve, card } = mount();
    fireEvent.keyDown(card, { key: "2" });
    expect(approve).not.toHaveBeenCalled();
    fireEvent.keyDown(card, { key: "1" });
    expect(approve).toHaveBeenCalledOnce();
  });

  it.each([
    ["the button is disabled", { disabled: true }],
    ["the button is marked unavailable", { ariaDisabled: true }],
  ])("approve nothing while %s", (_name, button) => {
    const { approve, card } = mount(button);
    fireEvent.keyDown(card, { key: "1" });
    expect(approve).not.toHaveBeenCalled();
  });

  it("approve nothing while the person types", () => {
    const { approve } = mount();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Reason" }), { key: "1" });
    expect(approve).not.toHaveBeenCalled();
  });

  it.each(["ctrlKey", "metaKey", "altKey", "shiftKey", "repeat", "isComposing"])(
    "approve nothing with %s",
    (modifier) => {
      const { approve, card } = mount();
      fireEvent.keyDown(card, { key: "1", [modifier]: true });
      expect(approve).not.toHaveBeenCalled();
    },
  );
});

// Seen in the running app: the numbers worked only while focus was still inside the question's card.
describe("number keys for an open question", () => {
  const mount = (extra?: ReactElement): { answer: () => void; approve: () => void } => {
    const actions = { answer: vi.fn(), approve: vi.fn() };
    render(
      <div role="presentation" onKeyDown={withQuestionKeys(vi.fn())}>
        <div role="log" aria-label="Transcript" tabIndex={-1} />
        <textarea aria-label="Task" />
        <dialog open aria-label="Find">
          <button type="button">Close</button>
        </dialog>
        <form data-question-request-id="que_1">
          <button type="button" data-decision-key="1" onClick={actions.answer}>
            Proceed
          </button>
        </form>
        {extra === undefined ? null : (
          <button type="button" data-decision-key="1" onClick={actions.approve}>
            Allow once
          </button>
        )}
      </div>,
    );
    return actions;
  };

  it("answer it from the transcript", () => {
    const { answer } = mount();
    fireEvent.keyDown(screen.getByRole("log"), { key: "1" });
    expect(answer).toHaveBeenCalledOnce();
  });

  it("stay with a text field and an open dialog", () => {
    const { answer } = mount();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Task" }), { key: "1" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Close" }), { key: "1" });
    expect(answer).not.toHaveBeenCalled();
  });

  it("never decide while an approval waits as well", () => {
    const { answer, approve } = mount(<span />);
    fireEvent.keyDown(screen.getByRole("log"), { key: "1" });
    expect(answer).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
  });
});

it("lists what each key does in every state of the Workbench", () => {
  render(<WorkbenchShortcuts onClose={vi.fn()} />);
  const dialog = within(screen.getByRole("dialog", { name: "Keyboard shortcuts" }));
  const action = (keys: string): string | null | undefined =>
    dialog.getByText(keys).closest("div")?.querySelector("dd")?.textContent;
  expect(action("Enter")).toBe("Send the message or start the run");
  expect(action("Ctrl+Enter")).toBe("Queue the message while a run is working");
  expect(action("1–4")).toBe("Answer a single-choice question, outside text fields");
  expect(action("1 / 2")).toBe("Allow or deny, while the approval has focus");
});

describe("the task menu", () => {
  const menu = (on: boolean): ReturnType<typeof useWorkbenchMenuActions> =>
    renderHook(() =>
      useWorkbenchMenuActions(vi.fn(), {
        bound: on,
        hasEvents: on,
        hasTask: on,
        canQueue: on,
      }),
    ).result.current;

  it("says why an entry cannot be chosen yet", () => {
    expect(menu(false).map(({ key, description }) => [key, description])).toEqual([
      ["schedules", "Available once a task and its history are loaded."],
      ["inbox", "Only while a task is running and can take new messages."],
      ["technical", "No technical events to show yet."],
      ["find", "Choose a repository first."],
      ["shortcuts", undefined],
    ]);
  });

  it("gives no reason beside an entry that can be chosen", () => {
    expect(menu(true).every(({ description }) => description === undefined)).toBe(true);
  });
});
