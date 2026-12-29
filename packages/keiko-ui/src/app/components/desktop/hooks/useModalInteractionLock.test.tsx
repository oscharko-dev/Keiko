import { render, screen, waitFor } from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import * as diagnostics from "@/lib/client-diagnostics";
import { restoreModalTriggerFocus, useModalInteractionLock } from "./useModalInteractionLock";

function ModalLock(): ReactNode {
  const initialFocusRef = useRef<HTMLButtonElement | null>(null);
  useModalInteractionLock({ initialFocusRef });
  return <button ref={initialFocusRef}>Dialog action</button>;
}

function Harness({ open }: { readonly open: boolean }): ReactNode {
  return (
    <>
      <div data-testid="stage">
        <button>Open dialog</button>
      </div>
      {open ? <ModalLock /> : null}
    </>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

function runNextFrame(frames: FrameRequestCallback[]): void {
  const callback = frames.shift();
  if (callback === undefined) throw new Error("focus restoration did not schedule a frame");
  callback(0);
}

function ToggleLock({ active }: { readonly active: boolean }): ReactNode {
  useModalInteractionLock({ active });
  return (
    <>
      <button>First trigger</button>
      <button>Second trigger</button>
    </>
  );
}

describe("useModalInteractionLock", () => {
  it("only restores the last trigger when two questions close in the same frame", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      frames.push(callback),
    );
    const view = render(<ToggleLock active={false} />);
    const first = screen.getByText("First trigger");
    const second = screen.getByText("Second trigger");
    for (const trigger of [first, second]) {
      trigger.focus();
      view.rerender(<ToggleLock active />);
      view.rerender(<ToggleLock active={false} />);
      trigger.blur();
    }
    runNextFrame(frames);
    expect(first).not.toHaveFocus();
    runNextFrame(frames);
    expect(second).toHaveFocus();
  });

  it("restores focus only after the trigger is no longer inert", async () => {
    const view = render(<Harness open={false} />);
    const trigger = screen.getByRole("button", { name: "Open dialog" });
    const stage = screen.getByTestId("stage");
    trigger.focus();

    view.rerender(<Harness open />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Dialog action" })).toHaveFocus(),
    );
    stage.setAttribute("inert", "");

    view.rerender(<Harness open={false} />);
    expect(trigger).not.toHaveFocus();
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve());
    });
    expect(trigger).not.toHaveFocus();
    stage.removeAttribute("inert");

    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("does not restore focus to a disconnected trigger", () => {
    const trigger = document.createElement("button");
    const focus = vi.spyOn(trigger, "focus");
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });

    restoreModalTriggerFocus(trigger);
    runNextFrame(frames);

    expect(focus).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
  });

  it.each(["button", "fieldset"] as const)(
    "waits for a temporarily disabled %s before returning focus",
    (disabledOwner) => {
      const parent = document.createElement("fieldset");
      const trigger = document.createElement("button");
      parent.append(trigger);
      document.body.append(parent);
      const disabled = disabledOwner === "button" ? trigger : parent;
      disabled.disabled = true;
      const focus = vi.spyOn(trigger, "focus");
      const reports = vi.spyOn(diagnostics, "reportClientDiagnostic").mockImplementation(() => {});
      const frames: FrameRequestCallback[] = [];
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });

      try {
        restoreModalTriggerFocus(trigger);
        runNextFrame(frames);
        expect(focus).not.toHaveBeenCalled();
        expect(frames).toHaveLength(1);

        disabled.disabled = false;
        runNextFrame(frames);
        expect(trigger).toHaveFocus();
        expect(frames).toHaveLength(0);
        const started = reports.mock.calls[0]?.[1];
        expect(started?.stageReport).toEqual({
          stage: "modal focus restoration",
          phase: "started",
          ordinal: 1,
        });
        expect(reports.mock.calls[1]?.[1]).toEqual({
          correlationId: started?.correlationId,
          stageReport: {
            stage: "modal focus restoration",
            phase: "settled",
            ordinal: 1,
            durationMs: expect.any(Number),
            navigationOutcome: "applied",
          },
        });
        expect(reports).toHaveBeenCalledTimes(2);
      } finally {
        parent.remove();
      }
    },
  );

  it("keeps a person's new focus while the original trigger is unavailable", () => {
    const view = render(<Harness open={false} />);
    const trigger = screen.getByRole("button", { name: "Open dialog" });
    trigger.setAttribute("disabled", "");
    const other = document.createElement("button");
    document.body.append(other);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const reports = vi.spyOn(diagnostics, "reportClientDiagnostic").mockImplementation(() => {});
    try {
      restoreModalTriggerFocus(trigger);
      runNextFrame(frames);
      other.focus();
      trigger.removeAttribute("disabled");
      runNextFrame(frames);

      expect(other).toHaveFocus();
      expect(frames).toHaveLength(0);
      expect(reports.mock.calls.at(-1)?.[1]?.stageReport).toMatchObject({
        phase: "settled",
        navigationOutcome: "cancelled",
      });
      expect(reports).toHaveBeenCalledTimes(2);
    } finally {
      other.remove();
      view.unmount();
    }
  });

  it("allows the closing dialog to unmount before restoring its trigger", () => {
    const view = render(<Harness open={false} />);
    const trigger = screen.getByRole("button", { name: "Open dialog" });
    trigger.setAttribute("disabled", "");
    const closing = document.createElement("button");
    document.body.append(closing);
    closing.focus();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    restoreModalTriggerFocus(trigger);
    runNextFrame(frames);
    expect(closing).toHaveFocus();
    closing.remove();
    trigger.removeAttribute("disabled");
    runNextFrame(frames);
    expect(trigger).toHaveFocus();
    expect(frames).toHaveLength(0);
    view.unmount();
  });

  // #4601 walk: the branch list refresh after New branch disabled the just-focused trigger, and the
  // browser dropped focus to the page body. A browser blurs a focused element it disables; jsdom
  // does not, so each test blurs where the browser would.
  describe("after focus is back on the trigger", () => {
    function restoredTrigger(parent: HTMLElement = document.body): {
      readonly trigger: HTMLButtonElement;
      readonly reports: MockInstance<typeof diagnostics.reportClientDiagnostic>;
      readonly cleanup: () => void;
    } {
      const trigger = document.createElement("button");
      parent.append(trigger);
      const reports = vi.spyOn(diagnostics, "reportClientDiagnostic").mockImplementation(() => {});
      const frames: FrameRequestCallback[] = [];
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });
      restoreModalTriggerFocus(trigger);
      runNextFrame(frames);
      expect(trigger).toHaveFocus();
      expect(frames).toHaveLength(0);
      return {
        trigger,
        reports,
        cleanup: (): void => {
          trigger.remove();
        },
      };
    }
    const mutationsDelivered = (): Promise<void> => Promise.resolve();

    it("gives focus back when a refresh disabled the trigger for a moment", async () => {
      const { trigger, reports, cleanup } = restoredTrigger();
      try {
        trigger.disabled = true;
        trigger.blur();
        await mutationsDelivered();
        expect(document.body).toHaveFocus();
        trigger.disabled = false;
        await mutationsDelivered();

        expect(trigger).toHaveFocus();
        const correlationId = reports.mock.calls[0]?.[1]?.correlationId;
        expect(reports.mock.calls.slice(2).map(([, detail]) => detail)).toEqual([
          {
            correlationId,
            stageReport: { stage: "modal focus restoration", phase: "started", ordinal: 2 },
          },
          {
            correlationId,
            stageReport: {
              stage: "modal focus restoration",
              phase: "settled",
              ordinal: 2,
              durationMs: expect.any(Number),
              navigationOutcome: "applied",
            },
          },
        ]);
        trigger.disabled = true;
        trigger.blur();
        trigger.disabled = false;
        await mutationsDelivered();
        expect(trigger).not.toHaveFocus();
        expect(reports).toHaveBeenCalledTimes(4);
      } finally {
        cleanup();
      }
    });

    it("keeps the focus a person moved elsewhere while the trigger was disabled", async () => {
      const { trigger, reports, cleanup } = restoredTrigger();
      const other = document.createElement("button");
      document.body.append(other);
      try {
        trigger.disabled = true;
        trigger.blur();
        await mutationsDelivered();
        other.focus();
        trigger.disabled = false;
        await mutationsDelivered();

        expect(other).toHaveFocus();
        expect(reports.mock.calls.at(-1)?.[1]?.stageReport).toMatchObject({
          ordinal: 2,
          phase: "settled",
          navigationOutcome: "cancelled",
        });
      } finally {
        other.remove();
        cleanup();
      }
    });

    it("lets go for good once a person focused another control", async () => {
      const { trigger, reports, cleanup } = restoredTrigger();
      const other = document.createElement("button");
      document.body.append(other);
      try {
        other.focus();
        other.blur();
        trigger.disabled = true;
        await mutationsDelivered();
        trigger.disabled = false;
        await mutationsDelivered();

        expect(document.body).toHaveFocus();
        expect(reports).toHaveBeenCalledTimes(2);
      } finally {
        other.remove();
        cleanup();
      }
    });

    // #4662 review: a click on an empty part of the page moves no focus, so no focusin ends the hold.
    it("lets go for good once a person pressed on the page elsewhere", async () => {
      const { trigger, reports, cleanup } = restoredTrigger();
      try {
        trigger.blur();
        document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        trigger.disabled = true;
        await mutationsDelivered();
        trigger.disabled = false;
        await mutationsDelivered();

        expect(document.body).toHaveFocus();
        expect(reports).toHaveBeenCalledTimes(2);
      } finally {
        cleanup();
      }
    });

    it("keeps holding through a press on the trigger itself", async () => {
      const { trigger, reports, cleanup } = restoredTrigger();
      try {
        trigger.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        trigger.disabled = true;
        trigger.blur();
        await mutationsDelivered();
        trigger.disabled = false;
        await mutationsDelivered();

        expect(trigger).toHaveFocus();
        expect(reports.mock.calls.at(-1)?.[1]?.stageReport).toMatchObject({
          ordinal: 2,
          navigationOutcome: "applied",
        });
      } finally {
        cleanup();
      }
    });

    it.each([
      ["a disabled fieldset", "fieldset", "disabled"],
      ["an inert ancestor", "div", "inert"],
    ] as const)("gives focus back after %s let the trigger go", async (_name, tag, attribute) => {
      const ancestor = document.createElement(tag);
      document.body.append(ancestor);
      const { trigger, reports, cleanup } = restoredTrigger(ancestor);
      try {
        ancestor.setAttribute(attribute, "");
        trigger.blur();
        await mutationsDelivered();
        ancestor.removeAttribute(attribute);
        await mutationsDelivered();

        expect(trigger).toHaveFocus();
        expect(reports.mock.calls.at(-1)?.[1]?.stageReport).toMatchObject({
          ordinal: 2,
          navigationOutcome: "applied",
        });
      } finally {
        cleanup();
        ancestor.remove();
      }
    });

    it("lets go once the hold window has passed", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { trigger, reports, cleanup } = restoredTrigger();
      try {
        vi.advanceTimersByTime(5000);
        trigger.disabled = true;
        trigger.blur();
        trigger.disabled = false;
        await mutationsDelivered();

        expect(trigger).not.toHaveFocus();
        expect(reports).toHaveBeenCalledTimes(2);
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    });
  });

  it("stops retrying when the focus-restoration budget is exhausted", () => {
    const inertParent = document.createElement("div");
    const trigger = document.createElement("button");
    inertParent.setAttribute("inert", "");
    inertParent.append(trigger);
    document.body.append(inertParent);
    const focus = vi.spyOn(trigger, "focus");
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });

    restoreModalTriggerFocus(trigger, 2);
    runNextFrame(frames);
    runNextFrame(frames);

    expect(focus).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
    inertParent.remove();
  });
});
