import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
} from "@oscharko-dev/keiko-contracts";

import { useWorkbenchStopShortcut } from "./useWorkbenchStopShortcut";

const AT = "2026-12-22T08:00:00.000Z";

function feed(
  tools: readonly Pick<CodingSafeActivityTool, "tool" | "state">[],
  runId = "run-1",
): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId,
    updatedAt: AT,
    turns: [
      {
        turnId: "turn-1",
        messages: [],
        tools: tools.map((tool, index) => ({
          ...tool,
          callId: `call-${String(index)}`,
          occurredAt: AT,
        })),
        truncated: false,
      },
    ],
    truncated: false,
    droppedEventCount: 0,
  };
}

function Harness({
  runId,
  activity,
  onStop,
  children,
}: {
  readonly runId: string | undefined;
  readonly activity: AvailableCodingSafeActivityFeed | null;
  readonly onStop: () => void;
  readonly children?: ReactNode;
}): ReactNode {
  const { confirmation, onKeyDown } = useWorkbenchStopShortcut({ runId, feed: activity, onStop });
  return (
    <section data-state="running">
      <div role="presentation" data-testid="keys" onKeyDown={onKeyDown}>
        <textarea id="coding-workbench-task-intent" aria-label="Task instructions" />
        <div role="log" aria-label="Event stream" />
        <input aria-label="Another field" />
        {children}
      </div>
      {confirmation}
    </section>
  );
}

function mount(
  activity: AvailableCodingSafeActivityFeed | null,
  options: { readonly runId?: string | undefined; readonly children?: ReactNode } = {},
): { readonly onStop: ReturnType<typeof vi.fn>; readonly show: (runId?: string) => void } {
  const onStop = vi.fn();
  const element = (runId: string | undefined): ReactNode => (
    <Harness runId={runId} activity={activity} onStop={onStop}>
      {options.children}
    </Harness>
  );
  const view = render(element("runId" in options ? options.runId : "run-1"));
  return { onStop, show: (runId) => view.rerender(element(runId)) };
}

const composer = (): HTMLElement => screen.getByRole("textbox", { name: "Task instructions" });
const question = (): HTMLElement | null => screen.queryByRole("dialog", { name: "Stop run" });

describe("Escape in a running Workbench", () => {
  it.each([
    ["nothing", []],
    ["a read", [{ tool: "read", state: "running" }]],
    ["an edit that has ended", [{ tool: "edit", state: "succeeded" }]],
  ] as const)("stops at once while the run is doing %s", (_name, tools) => {
    const { onStop } = mount(feed(tools));
    fireEvent.keyDown(composer(), { key: "Escape" });
    expect(onStop).toHaveBeenCalledOnce();
    expect(question()).toBeNull();
  });

  it("works from the transcript as well", () => {
    const { onStop } = mount(feed([]));
    fireEvent.keyDown(screen.getByRole("log"), { key: "Escape" });
    expect(onStop).toHaveBeenCalledOnce();
  });

  it.each([
    ["an edit runs", feed([{ tool: "edit", state: "running" }])],
    ["a tool nobody knows runs", feed([{ tool: "added-later", state: "running" }])],
    ["the feed is not there", null],
    ["the feed belongs to another run", feed([], "run-0")],
  ])("asks first while %s", (_name, activity) => {
    const { onStop } = mount(activity);
    fireEvent.keyDown(composer(), { key: "Escape" });
    expect(onStop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    expect(onStop).toHaveBeenCalledOnce();
    expect(question()).toBeNull();
  });

  it("keeps the run when the person declines", () => {
    const { onStop } = mount(null);
    fireEvent.keyDown(composer(), { key: "Escape" });
    fireEvent.click(screen.getAllByRole("button", { name: "Keep running" })[0] as HTMLElement);
    expect(onStop).not.toHaveBeenCalled();
    expect(question()).toBeNull();
  });

  it("drops the question when another run takes its place", () => {
    const { show } = mount(null);
    fireEvent.keyDown(composer(), { key: "Escape" });
    expect(question()).not.toBeNull();
    show("run-2");
    expect(question()).toBeNull();
  });

  it("does nothing without a run", () => {
    const { onStop } = mount(feed([]), { runId: undefined });
    expect(fireEvent.keyDown(composer(), { key: "Escape" })).toBe(true);
    expect(onStop).not.toHaveBeenCalled();
  });

  it.each([
    ["a held key", { key: "Escape", repeat: true }],
    ["the end of an input method", { key: "Escape", isComposing: true }],
    ["another key", { key: "Enter" }],
  ])("ignores %s", (_name, init) => {
    const { onStop } = mount(feed([]));
    fireEvent.keyDown(composer(), init);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("leaves Escape to another field, a control that used it and an open dialog", () => {
    const { onStop } = mount(feed([]), {
      children: (
        <div role="presentation" onKeyDown={(event) => event.preventDefault()}>
          <div role="log" aria-label="Inner" />
        </div>
      ),
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Another field" }), { key: "Escape" });
    fireEvent.keyDown(screen.getByRole("log", { name: "Inner" }), { key: "Escape" });
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    screen.getByTestId("keys").append(dialog);
    fireEvent.keyDown(composer(), { key: "Escape" });
    dialog.remove();
    expect(onStop).not.toHaveBeenCalled();
  });
});
