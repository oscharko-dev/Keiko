import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isClientStageIngestRequest } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { GuideMark } from "./guideReading";
import { HELP_POINTING_ATTRIBUTE } from "./helpPointing";
import {
  HELP_POINTING_SETTLE_MS,
  useGuidePointing,
  useHelpPointing,
  type PointedStep,
} from "./useHelpPointing";

vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

const report = vi.mocked(reportClientDiagnostic);

// jsdom lays nothing out: every element counts as on screen and uncovered unless a test says so.
let covered: readonly Element[] = [];

beforeEach(() => {
  covered = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  // What lies over a covered control is something that is neither inside nor around it.
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: (): Element | null => (covered.length === 0 ? null : document.createElement("div")),
  });
});

afterEach(() => {
  report.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "elementFromPoint");
  document.body.replaceChildren();
});

function chatWindow(id: string, targets: readonly string[]): HTMLElement {
  const section = document.createElement("section");
  section.className = "window";
  section.dataset.windowId = id;
  section.dataset.windowType = "chat";
  for (const target of targets) {
    const button = document.createElement("button");
    button.dataset.helpTarget = target;
    section.append(button);
  }
  document.body.append(section);
  return section;
}

function marked(): readonly (string | undefined)[] {
  return [...document.querySelectorAll<HTMLElement>(`[${HELP_POINTING_ATTRIBUTE}]`)].map(
    (element) => element.dataset.helpTarget,
  );
}

// The wire body the installed reporter posts carries the stage report's fields at top level; the
// shared contract validator must accept it, or the server drops the line.
type LogLine = NonNullable<Parameters<typeof reportClientDiagnostic>[1]>;

/** The log line at `index`; a negative index counts from the last one. */
function line(index: number): LogLine {
  const meta = report.mock.calls.at(index)?.[1];
  if (meta === undefined) throw new Error(`no log line ${String(index)}`);
  return meta;
}

/** Lets the workspace settle: the outcome is recorded after this. */
function settle(): void {
  act(() => {
    vi.advanceTimersByTime(HELP_POINTING_SETTLE_MS);
  });
}

function wireBody(meta: LogLine): unknown {
  return { kind: "stage", correlationId: meta.correlationId, ...meta.stageReport };
}

describe("useHelpPointing", () => {
  it("marks the step's control in the source window and logs one started/settled pair", () => {
    chatWindow("chat-1", ["chat.model.change"]);
    const pointed: PointedStep = { mode: "selected", step: 1 };
    const { result } = renderHook(() => useHelpPointing("chat", pointed, "chat-1"));
    // The mark is there at once; the outcome is recorded once the workspace has settled.
    expect(result.current).toBe("shown");
    expect(marked()).toEqual(["chat.model.change"]);
    expect(report).toHaveBeenCalledTimes(1);
    settle();
    expect(report).toHaveBeenCalledTimes(2);
    const started = line(0);
    const settled = line(1);
    expect(started.stageReport).toEqual({
      stage: "window help",
      ordinal: 1,
      phase: "started",
      windowHelp: { action: "point", topic: "chat", pointing: { mode: "selected", step: 1 } },
    });
    expect(settled.stageReport).toEqual({
      stage: "window help",
      ordinal: 1,
      phase: "settled",
      durationMs: HELP_POINTING_SETTLE_MS,
      windowHelp: {
        action: "point",
        topic: "chat",
        pointing: { mode: "selected", step: 1, outcome: "shown" },
      },
    });
    expect(started.correlationId).toEqual(expect.any(String));
    expect(settled.correlationId).toBe(started.correlationId);
    expect(isClientStageIngestRequest(wireBody(started))).toBe(true);
    expect(isClientStageIngestRequest(wireBody(settled))).toBe(true);
    // The line names the step by its number only: no control, label or window id.
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/chat\.model|chat-1/u);
  });

  it.each([
    ["no window of the kind is open", (): void => undefined, "no-window"],
    [
      "the window does not show the control",
      (): void => void chatWindow("chat-1", []),
      "not-visible",
    ],
    [
      "something lies over the control",
      (): void => {
        const source = chatWindow("chat-1", ["chat.grounding.label"]).firstElementChild;
        if (source !== null) covered = [source];
      },
      "covered",
    ],
  ] as const)("says so and logs it when %s", (_case, arrange, outcome) => {
    arrange();
    // Step 2 names one control, the chat's own source switch.
    const pointed: PointedStep = { mode: "reading", step: 2 };
    const { result } = renderHook(() => useHelpPointing("chat", pointed, "chat-1"));
    expect(result.current).toBe(outcome);
    settle();
    expect(line(1).stageReport?.windowHelp).toEqual({
      action: "point",
      topic: "chat",
      pointing: { mode: "reading", step: 2, outcome },
    });
    expect(isClientStageIngestRequest(wireBody(line(1)))).toBe(true);
  });

  it("moves the mark with the step and takes it away when pointing ends", () => {
    chatWindow("chat-1", ["chat.model.change", "chat.grounding.label"]);
    const { rerender, unmount } = renderHook(
      ({ step }: { readonly step: number | null }) =>
        useHelpPointing("chat", step === null ? null : { mode: "selected", step }, "chat-1"),
      { initialProps: { step: 1 as number | null } },
    );
    expect(marked()).toEqual(["chat.model.change"]);
    rerender({ step: 2 });
    expect(marked()).toEqual(["chat.grounding.label"]);
    // A step left before the workspace settled still gets its settled line, with what it came to.
    expect(report).toHaveBeenCalledTimes(3);
    expect(line(1).stageReport).toMatchObject({
      phase: "settled",
      durationMs: 0,
      windowHelp: { pointing: { step: 1, outcome: "shown" } },
    });
    expect(line(1).correlationId).toBe(line(0).correlationId);
    expect(line(2).correlationId).not.toBe(line(0).correlationId);
    rerender({ step: null });
    expect(marked()).toEqual([]);
    expect(report).toHaveBeenCalledTimes(4);
    // Nothing is recorded twice once the time to settle has passed.
    settle();
    expect(report).toHaveBeenCalledTimes(4);

    rerender({ step: 1 });
    expect(marked()).toEqual(["chat.model.change"]);
    unmount();
    expect(marked()).toEqual([]);
  });

  it("marks nothing and logs nothing while no step is pointed at or the step names no control", () => {
    chatWindow("chat-1", ["chat.model.change"]);
    const idle = renderHook(() => useHelpPointing("chat", null, "chat-1"));
    expect(idle.result.current).toBeNull();
    const unnamed = renderHook(() => useHelpPointing("files", { mode: "selected", step: 2 }, null));
    expect(unnamed.result.current).toBeNull();
    const unpointed = renderHook(() =>
      useHelpPointing("settings", { mode: "selected", step: 1 }, null),
    );
    expect(unpointed.result.current).toBeNull();
    expect(marked()).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  it("follows the workspace: a window opened later is marked, without a second log line", async () => {
    const pointed: PointedStep = { mode: "selected", step: 2 };
    const { result } = renderHook(() => useHelpPointing("chat", pointed, null));
    expect(result.current).toBe("no-window");
    settle();
    expect(line(1).stageReport?.windowHelp?.pointing?.outcome).toBe("no-window");
    act(() => {
      chatWindow("chat-2", ["chat.grounding.label"]);
    });
    await vi.waitFor(() => {
      expect(result.current).toBe("shown");
    });
    expect(marked()).toEqual(["chat.grounding.label"]);
    expect(report).toHaveBeenCalledTimes(2);
  });

  // The source window's own help tooltip fades over a control for a moment after the guide opens.
  it("records what the person sees once a passing cover has gone", async () => {
    const source = chatWindow("chat-1", ["chat.grounding.label"]).firstElementChild;
    if (source === null) throw new Error("no control");
    covered = [source];
    const pointed: PointedStep = { mode: "selected", step: 2 };
    const { result } = renderHook(() => useHelpPointing("chat", pointed, "chat-1"));
    expect(result.current).toBe("covered");
    covered = [];
    act(() => {
      document.body.dispatchEvent(new Event("transitionend", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(result.current).toBe("shown");
    });
    settle();
    expect(line(1).stageReport?.windowHelp?.pointing?.outcome).toBe("shown");
  });

  it("records the outcome of a last look when nothing told it the cover went", () => {
    const source = chatWindow("chat-1", ["chat.grounding.label"]).firstElementChild;
    if (source === null) throw new Error("no control");
    covered = [source];
    const pointed: PointedStep = { mode: "selected", step: 2 };
    const { result } = renderHook(() => useHelpPointing("chat", pointed, "chat-1"));
    expect(result.current).toBe("covered");
    covered = [];
    settle();
    expect(result.current).toBe("shown");
    expect(line(1).stageReport?.windowHelp?.pointing?.outcome).toBe("shown");
  });
});

describe("useGuidePointing", () => {
  function guide(
    mark: GuideMark,
  ): ReturnType<
    typeof renderHook<ReturnType<typeof useGuidePointing>, { readonly mark: GuideMark }>
  > {
    return renderHook(({ mark: at }) => useGuidePointing("chat", at, 6, "chat-1"), {
      initialProps: { mark },
    });
  }

  it("points at the step the person chose and stops when it is chosen again", () => {
    chatWindow("chat-1", ["chat.model.change", "chat.grounding.label"]);
    const { result } = guide(null);
    expect(result.current).toMatchObject({ selected: null, pointedStep: null, outcome: null });
    act(() => {
      result.current.toggle(2);
    });
    expect(result.current).toMatchObject({ selected: 2, pointedStep: 2, outcome: "shown" });
    expect(marked()).toEqual(["chat.grounding.label"]);
    act(() => {
      result.current.toggle(1);
    });
    expect(marked()).toEqual(["chat.model.change"]);
    act(() => {
      result.current.toggle(1);
    });
    expect(result.current).toMatchObject({ selected: null, pointedStep: null, outcome: null });
    expect(marked()).toEqual([]);
  });

  it("points at the step Keiko reads, ahead of the chosen one, and returns to it afterwards", () => {
    chatWindow("chat-1", ["chat.model.change", "chat.grounding.label"]);
    const { result, rerender } = guide(null);
    act(() => {
      result.current.toggle(1);
    });
    rerender({ mark: 2 });
    expect(result.current).toMatchObject({ selected: 1, pointedStep: 2, outcome: "shown" });
    expect(marked()).toEqual(["chat.grounding.label"]);
    expect(line(-1).stageReport).toMatchObject({
      phase: "started",
      windowHelp: { pointing: { mode: "reading", step: 2 } },
    });
    // The introduction, the note and an answer from the whole guide are no step.
    for (const mark of [0, 7, "guide", null] as const) {
      rerender({ mark });
      expect(result.current.pointedStep).toBe(1);
      expect(marked()).toEqual(["chat.model.change"]);
    }
  });

  it("names the window to open when none that carries the step's controls is open", () => {
    // The Files guide's last step points at the chat's source switch.
    const files = renderHook(() => useGuidePointing("files", null, 5, "files-1"));
    expect(files.result.current.missingWindow).toBeNull();
    act(() => {
      files.result.current.toggle(5);
    });
    expect(files.result.current).toMatchObject({ outcome: "no-window", missingWindow: "chat" });
    act(() => {
      chatWindow("chat-1", ["chat.grounding.label"]);
      document.body.dispatchEvent(new Event("transitionend", { bubbles: true }));
    });
    settle();
    expect(files.result.current).toMatchObject({ outcome: "shown", missingWindow: null });
  });

  it("knows which steps it can point at", () => {
    const { result } = guide(null);
    expect([1, 2, 3, 4, 5, 6].filter((step) => result.current.canPoint(step))).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });
});
