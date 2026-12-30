import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityMessage,
  CodingSafeActivityTool,
} from "@oscharko-dev/keiko-contracts";

import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import type { CodingWorkbenchAnswers } from "@/lib/codingWorkbenchModelTextReader";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { JumpToLatest, feedRowKeys } from "./CodingWorkbenchJumpToLatest";
import {
  Timeline,
  type CodingWorkbenchTimelineProps as TimelineProps,
} from "./CodingWorkbenchTimeline";
import { failedCommandCount } from "./CodingWorkbenchToolDetail";
import { ModelSpeedGauge } from "../../model-speed/ModelSpeedGauge";
import { ModelSpeedReadingProvider } from "../../model-speed/ModelSpeedReadingContext";

const AT = "2026-07-19T12:00:00.000Z";

const IDLE_QUESTIONS: UseCodingWorkbenchQuestionsResult = {
  status: "empty",
  questions: [],
  errorCode: null,
  mutationFailure: null,
  answer: vi.fn(() => Promise.resolve(true)),
  reject: vi.fn(() => Promise.resolve(true)),
  retry: vi.fn(),
};

function tool(
  callId: string,
  name: string,
  state: CodingSafeActivityTool["state"],
  presentation?: CodingSafeActivityTool["presentation"],
): CodingSafeActivityTool {
  return {
    callId,
    tool: name,
    state,
    occurredAt: AT,
    ...(presentation === undefined ? {} : { presentation }),
  };
}

function userMessage(messageId: string): CodingSafeActivityMessage {
  return {
    messageId,
    role: "user",
    occurredAt: AT,
    segments: [{ kind: "text", text: "Fix the failing test", truncated: false }],
    truncated: false,
  };
}

function feedOf(
  tools: readonly CodingSafeActivityTool[],
  messages: readonly CodingSafeActivityMessage[] = [],
): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [{ turnId: "turn-1", messages, tools, truncated: false }],
    truncated: false,
    droppedEventCount: 0,
  };
}

// The run's speed shows on the composer's gauge (owner decision 2026-12-18).
function speedButton(): HTMLElement {
  return screen.getByRole("button", { name: /model speed/iu });
}

function speedLevel(): string | null {
  return document.querySelector("[data-model-speed]")?.getAttribute("data-level") ?? null;
}

function TimelineOf({
  feed,
  modelProgress,
  active = false,
  reasoning,
  events = [],
  modelHeld = false,
}: {
  readonly feed: AvailableCodingSafeActivityFeed;
  readonly modelProgress?: TimelineProps["activity"]["modelProgress"];
  readonly active?: boolean;
  readonly reasoning?: CodingWorkbenchAnswers;
  readonly events?: TimelineProps["events"];
  readonly modelHeld?: boolean;
}): ReactNode {
  return (
    <I18nProvider>
      <ModelSpeedReadingProvider modelKey="model-1">
        <Timeline
          active={active}
          modelHeld={modelHeld}
          events={events}
          activity={{
            status: "live",
            modelProgress,
            feed,
            errorCode: null,
            retry: vi.fn(),
            ...(reasoning === undefined ? {} : { reasoning }),
          }}
          questions={IDLE_QUESTIONS}
        />
        <ModelSpeedGauge />
      </ModelSpeedReadingProvider>
    </I18nProvider>
  );
}

const FAILED_TEST = tool("call-test", "shell", "failed", {
  exitCode: 1,
  failureOrigin: "command-failed",
  command: { text: "npm test", truncated: false },
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

describe("a folded group of completed steps", () => {
  it("renders its rows only once a reader opens it", () => {
    const { container } = render(
      <TimelineOf
        feed={feedOf([
          tool("call-1", "read", "succeeded"),
          tool("call-2", "grep", "succeeded"),
          tool("call-3", "glob", "succeeded"),
        ])}
      />,
    );
    const group = container.querySelector<HTMLDetailsElement>(
      '[data-timeline-kind="group"] details',
    );
    if (group === null) throw new TypeError("expected a folded group");
    expect(group.querySelectorAll('[data-timeline-kind="tool"]')).toHaveLength(0);
    const summary = group.querySelector("summary");
    if (summary === null) throw new TypeError("expected the group's summary");
    fireEvent.click(summary);
    expect(group.querySelectorAll('[data-timeline-kind="tool"]')).toHaveLength(3);
  });
});

describe("keyboard row navigation", () => {
  it("moves between row summaries with the arrow keys, Home and End", () => {
    const { container } = render(
      <TimelineOf
        feed={feedOf([
          FAILED_TEST,
          tool("call-1", "read", "succeeded"),
          tool("call-2", "grep", "succeeded"),
          { ...FAILED_TEST, callId: "call-test-2" },
        ])}
      />,
    );
    const rows = [...container.querySelectorAll<HTMLElement>("summary[data-timeline-row]")];
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const [first, second] = rows;
    const last = rows.at(-1);
    if (first === undefined || second === undefined || last === undefined) {
      throw new TypeError("expected three rows");
    }
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "End" });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Home" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(document.activeElement).toBe(first);
    // A modified key is the browser's or the reader's own, never a row jump.
    fireEvent.keyDown(first, { key: "ArrowDown", ctrlKey: true });
    expect(document.activeElement).toBe(first);
  });
});

describe("keyboard row navigation past a folded group", () => {
  it("skips the rows of a group a reader opened and closed again", () => {
    const { container } = render(
      <TimelineOf
        feed={feedOf([
          FAILED_TEST,
          tool("call-1", "read", "succeeded"),
          tool("call-2", "grep", "succeeded"),
          tool("call-3", "glob", "succeeded"),
          { ...FAILED_TEST, callId: "call-test-2" },
        ])}
      />,
    );
    const group = container.querySelector<HTMLDetailsElement>(
      '[data-timeline-kind="group"] details',
    );
    const groupSummary = group?.querySelector<HTMLElement>("summary");
    if (group === null || groupSummary === null || groupSummary === undefined) {
      throw new TypeError("expected a folded group");
    }
    fireEvent.click(groupSummary);
    group.open = true;
    const inside = group.querySelectorAll("summary[data-timeline-row]");
    expect(inside.length).toBeGreaterThan(1);
    // Open, the next row is the group's first step.
    groupSummary.focus();
    fireEvent.keyDown(groupSummary, { key: "ArrowDown" });
    expect(document.activeElement).toBe(inside[1]);
    // Closed again, its steps stay mounted but the next row is the one after the group.
    group.open = false;
    groupSummary.focus();
    fireEvent.keyDown(groupSummary, { key: "ArrowDown" });
    const rows = [...container.querySelectorAll<HTMLElement>("summary[data-timeline-row]")];
    expect(document.activeElement).toBe(rows.at(-1));
    expect(group.contains(document.activeElement)).toBe(false);
  });
});

describe("the wait for the model's first step", () => {
  it("says it waits, then after ten seconds that the model is slow, and leaves at the first step", () => {
    vi.useFakeTimers();
    const waiting = feedOf([], [userMessage("msg-1")]);
    const { rerender } = render(<TimelineOf feed={waiting} active />);
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for the model's first step…");
    act(() => {
      vi.advanceTimersByTime(9_999);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for the model's first step…");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Still working — the model is slow to answer.",
    );
    rerender(<TimelineOf feed={feedOf([tool("call-1", "read", "running")])} active />);
    expect(screen.queryByText(/first step|slow to answer/u)).toBeNull();
  });

  it("#4586: follows the request it answers, never above it", () => {
    render(<TimelineOf feed={feedOf([], [userMessage("msg-1")])} active />);
    const wait = screen.getByRole("status");
    const request = document.querySelector<HTMLElement>('[data-timeline-kind="message"]');
    expect(request).not.toBeNull();
    expect((request?.compareDocumentPosition(wait) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  // A first prompt that waits for its selected MCP servers has not reached the model yet.
  it("names the MCP servers still starting instead of the model, then the model once they started", () => {
    const starting = (sequence: number, count: number): TimelineProps["events"][number] => ({
      schemaVersion: "1",
      cursor: `run-1:${String(sequence)}`,
      sequence,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 1,
      eventKind: "native-mcp-starting-changed",
      startingMcpServerCount: count,
    });
    const waiting = feedOf([], [userMessage("msg-1")]);
    const { rerender } = render(<TimelineOf feed={waiting} active events={[starting(1, 2)]} />);
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for 2 MCP servers to start");
    expect(screen.queryByText(/first step|slow to answer/u)).toBeNull();
    rerender(<TimelineOf feed={waiting} active events={[starting(1, 2), starting(2, 0)]} />);
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for the model's first step…");
  });

  // The model's clock starts when the prompt reaches it: the MCP startup wait is not model time.
  it("starts the first-step clock once the MCP servers started, not while they start", () => {
    vi.useFakeTimers();
    const starting = (sequence: number, count: number): TimelineProps["events"][number] => ({
      schemaVersion: "1",
      cursor: `run-1:${String(sequence)}`,
      sequence,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 1,
      eventKind: "native-mcp-starting-changed",
      startingMcpServerCount: count,
    });
    const waiting = feedOf([], [userMessage("msg-1")]);
    const { rerender } = render(<TimelineOf feed={waiting} active events={[starting(1, 2)]} />);
    act(() => {
      vi.advanceTimersByTime(35_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for 2 MCP servers to start");
    rerender(<TimelineOf feed={waiting} active events={[starting(1, 2), starting(2, 0)]} />);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Still working — the model is slow to answer.");
    expect(status).toHaveTextContent(/\b10 s$/u);
    expect(status).not.toHaveTextContent(/\b45 s/u);
  });

  // #4698 review: a paused run's next model call is held by Keiko, so its wait is not the model's.
  it("keeps the wait of an admitted provider call across Pause but resets for a new step", () => {
    vi.useFakeTimers();
    const waiting = feedOf([], [userMessage("msg-1")]);
    const frame = (step: number, held: boolean): ReactNode => (
      <TimelineOf
        feed={waiting}
        active
        modelHeld={held}
        modelProgress={{ kind: "model-progress", runId: "run-1", turnId: "turn-1", step, chars: 0 }}
      />
    );
    const { rerender } = render(frame(1, false));
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("slow to answer");
    rerender(frame(1, true));
    expect(screen.queryByText(/slow to answer/u)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    rerender(frame(1, false));
    expect(screen.getByRole("status")).toHaveTextContent(/slow to answer\.1:12$/u);
    rerender(frame(2, false));
    expect(screen.getByRole("status")).toHaveTextContent(/first step/u);
  });

  it("pauses the first-step clock while the run is paused and starts it afresh on Resume", () => {
    vi.useFakeTimers();
    const waiting = feedOf([], [userMessage("msg-1")]);
    const { rerender } = render(<TimelineOf feed={waiting} active />);
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("slow to answer");
    rerender(<TimelineOf feed={waiting} active modelHeld />);
    expect(screen.queryByText(/first step|slow to answer/u)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.queryByText(/first step|slow to answer/u)).toBeNull();
    rerender(<TimelineOf feed={waiting} active />);
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for the model's first step…");
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent(/slow to answer\.10 s$/u);
  });

  it("is not shown for a run that no longer generates", () => {
    render(<TimelineOf feed={feedOf([], [userMessage("msg-1")])} />);
    expect(screen.queryByText("Waiting for the model's first step…")).toBeNull();
  });
});

// Owner decision 2026-12-12: the slow wait shows how long it lasts, and the model's speed shows
// beside its streaming text, but never while it is quiet (running a tool, or waiting).
describe("the model's speed in a run", () => {
  function answer(text: string): CodingSafeActivityMessage {
    return {
      messageId: "msg-2",
      role: "assistant",
      occurredAt: "2026-07-19T12:00:01.000Z",
      segments: [{ kind: "text", text, truncated: false }],
      truncated: false,
    };
  }

  it("shows the time waited once the first step is slow", () => {
    vi.useFakeTimers();
    render(<TimelineOf feed={feedOf([], [userMessage("msg-1")])} active />);
    act(() => {
      vi.advanceTimersByTime(42_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("slow to answer.42 s");
  });

  it("ends the first-step wait on provider output before a tool appears in the feed", () => {
    vi.useFakeTimers();
    const frame = (chars: number, turn = "turn-1"): ReactNode => {
      const feed = feedOf([], [userMessage("msg-1")]);
      return (
        <TimelineOf
          active
          feed={{ ...feed, turns: feed.turns.map((entry) => ({ ...entry, turnId: turn })) }}
          modelProgress={{
            kind: "model-progress",
            runId: "run-1",
            turnId: "turn-1",
            step: 1,
            chars,
          }}
        />
      );
    };
    const view = render(frame(0));
    for (let index = 1; index <= 12; index += 1) {
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      view.rerender(frame(120 * index));
    }
    expect(speedButton()).toHaveAccessibleName(/about 30 tokens per second/u);
    expect(screen.queryByText(/slow to answer/u)).toBeNull();
    view.rerender(frame(1440, "turn-2"));
    act(() => {
      vi.advanceTimersByTime(11_000);
    });
    expect(screen.getByText(/slow to answer/u)).toBeInTheDocument();
  });

  function providerFrame(step: number, chars: number): ReactNode {
    return (
      <TimelineOf
        active
        feed={feedOf([], [userMessage("msg-1")])}
        modelProgress={{ kind: "model-progress", runId: "run-1", step, chars }}
      />
    );
  }

  it("acknowledges tool steps and a short final stream without guessing a rate", () => {
    vi.useFakeTimers();
    const view = render(providerFrame(1, 0));
    for (let step = 1; step <= 12; step += 1) {
      act(() => {
        vi.advanceTimersByTime(4_000);
      });
      view.rerender(providerFrame(step, 80));
      view.rerender(providerFrame(step + 1, 0));
    }
    // The final step spent 6.899 s waiting, then streamed for at most 1.673 s.
    for (const [gap, chars] of [
      [6_899, 8],
      [800, 88],
      [873, 184],
    ] as const) {
      act(() => {
        vi.advanceTimersByTime(gap);
      });
      view.rerender(providerFrame(13, chars));
    }
    view.rerender(<TimelineOf feed={feedOf([], [userMessage("msg-1"), answer("Done.")])} />);
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(speedLevel()).toBeNull();
    expect(speedButton()).toHaveAccessibleName(
      "Model speed. Output received. Too few samples to estimate speed.",
    );
  });

  it("recognises a coalesced provider start without timing from an already positive count", () => {
    vi.useFakeTimers();
    const view = render(providerFrame(1, 40));
    expect(speedButton()).toHaveAccessibleName(/Output received/u);
    for (let index = 1; index <= 8; index += 1) {
      act(() => {
        vi.advanceTimersByTime(500);
      });
      view.rerender(providerFrame(1, 40 + 60 * index));
    }
    expect(speedButton()).toHaveAccessibleName("Model speed: Fast, about 30 tokens per second.");
  });

  it("retains a rate that first qualifies between clock ticks just before settlement", () => {
    vi.useFakeTimers();
    const view = render(providerFrame(1, 0));
    for (let index = 1; index <= 6; index += 1) {
      act(() => {
        vi.advanceTimersByTime(500);
      });
      view.rerender(providerFrame(1, 60 * index));
    }
    view.rerender(<TimelineOf feed={feedOf([], [userMessage("msg-1"), answer("Done.")])} />);
    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    expect(speedButton()).toHaveAccessibleName(
      "Model speed. Last measured speed: about 30 tokens per second.",
    );
  });

  it("measures tool-only output and sparse history without counting a later text batch twice", () => {
    vi.useFakeTimers();
    const frame = (chars: number, step = 1): ReactNode => (
      <TimelineOf
        active
        feed={feedOf([], [userMessage("msg-1"), answer(chars >= 360 ? "x".repeat(4_000) : "")])}
        modelProgress={{ kind: "model-progress", runId: "run-1", step, chars }}
      />
    );
    const view = render(frame(0));
    for (let index = 1; index <= 10; index += 1) {
      act(() => {
        vi.advanceTimersByTime(500);
      });
      view.rerender(frame(60 * index));
    }
    expect(speedButton()).toHaveAccessibleName(/about 30 tokens per second/u);
    view.rerender(frame(0, 2));
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    view.rerender(frame(48, 2));
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    // Between steps the gauge retains the last measurement until a new one is ready.
    expect(speedButton()).toHaveAccessibleName(/about 30 tokens per second/u);
    for (let index = 2; index <= 6; index += 1) {
      view.rerender(frame(48 * index, 2));
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
    }
    expect(speedButton()).toHaveAccessibleName(/about 12 tokens per second/u);
  });

  it("shows the speed while the answer streams, holds it through a pause and rests after the run", () => {
    vi.useFakeTimers();
    let text = "";
    const feed = (): AvailableCodingSafeActivityFeed =>
      feedOf([], [userMessage("msg-1"), answer(text)]);
    const { rerender } = render(<TimelineOf feed={feed()} active />);
    for (let second = 0; second < 4; second += 1) {
      text += "x".repeat(160);
      rerender(<TimelineOf feed={feed()} active />);
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
    }
    // 160 characters a second are 40 tokens a second on the composer's gauge.
    expect(speedLevel()).toBe("fast");
    expect(speedButton()).toHaveAccessibleName(/about 40 tokens per second/u);
    act(() => {
      vi.advanceTimersByTime(7_000);
    });
    // A tool call or a thinking pause holds the needle still (design-system/components.html#speed).
    expect(speedLevel()).toBe("fast");
    rerender(<TimelineOf feed={feed()} />);
    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    expect(speedLevel()).toBeNull();
    expect(speedButton()).toHaveAccessibleName(
      "Model speed. Last measured speed: about 40 tokens per second.",
    );
  });

  it("times the first text of a step from the tool result it follows", () => {
    vi.useFakeTimers();
    let text = "";
    const feed = (state: CodingSafeActivityTool["state"]): AvailableCodingSafeActivityFeed =>
      feedOf(
        [tool("call-1", "read", state)],
        [userMessage("msg-1"), ...(text === "" ? [] : [answer(text)])],
      );
    const { rerender } = render(<TimelineOf feed={feed("running")} active />);
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    rerender(<TimelineOf feed={feed("succeeded")} active />);
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    for (let second = 0; second < 4; second += 1) {
      text += "x".repeat(160);
      rerender(<TimelineOf feed={feed("succeeded")} active />);
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
    }
    expect(speedButton()).toHaveAccessibleName(/First output of the measured step after 3 s/u);
  });

  // FU-1218-13.2: the run's first output came after 2 s, the shown step's after 5 s. The time
  // belongs to the step the rate was measured in, so the details must not present it as the run's.
  it("says the first output is the measured step's in a run of several steps", () => {
    vi.useFakeTimers();
    const view = render(providerFrame(1, 0));
    const stream = (step: number, waitMs: number): void => {
      view.rerender(providerFrame(step, 0));
      act(() => {
        vi.advanceTimersByTime(waitMs);
      });
      for (let index = 1; index <= 8; index += 1) {
        view.rerender(providerFrame(step, 60 * index));
        act(() => {
          vi.advanceTimersByTime(500);
        });
      }
    };
    stream(1, 2_000);
    expect(speedButton()).toHaveAccessibleName(/First output of the measured step after 2 s\.$/u);
    stream(2, 5_000);
    expect(speedButton()).toHaveAccessibleName(/First output of the measured step after 5 s\.$/u);
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(
      "First output of the measured step after 5 s",
    );
    // While the third step waits, the gauge keeps the second step's rate and its time.
    view.rerender(providerFrame(3, 0));
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(speedButton()).toHaveAccessibleName(/First output of the measured step after 5 s\.$/u);
  });

  it("does not read a long reasoning fetched on opening it as new model text", () => {
    vi.useFakeTimers();
    const thinking: CodingSafeActivityMessage = {
      ...answer(""),
      segments: [],
      reasoning: { text: "r".repeat(200), truncated: false },
      fullReasoning: { length: 40_000, truncated: false },
    };
    const feed = feedOf([], [userMessage("msg-1"), thinking]);
    const { rerender } = render(<TimelineOf feed={feed} active />);
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    // The person opens the reasoning: its earlier pages arrive, but the model said nothing new.
    for (const length of [10_000, 20_000, 40_000]) {
      const read: CodingWorkbenchAnswers = new Map([
        [
          "msg-2",
          {
            text: "r".repeat(length),
            complete: length === 40_000,
            truncated: false,
            failed: false,
          },
        ],
      ]);
      rerender(<TimelineOf feed={feed} active reasoning={read} />);
      act(() => {
        vi.advanceTimersByTime(500);
      });
    }
    expect(speedLevel()).toBeNull();
    expect(speedButton()).toHaveAccessibleName("Model speed. No answer measured yet.");
  });

  it("shows no speed for a run that no longer generates", () => {
    render(<TimelineOf feed={feedOf([], [userMessage("msg-1"), answer("Done.")])} />);
    expect(speedLevel()).toBeNull();
  });
});

function rows(count: number): readonly string[] {
  return Array.from({ length: count }, (_, index) => `row:${String(index)}`);
}

function JumpProbe(props: {
  readonly paused: boolean;
  readonly rowKeys: readonly string[];
  readonly onJump: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return <JumpToLatest {...props} t={t} />;
}

function Jump(props: {
  readonly paused: boolean;
  readonly rowKeys: readonly string[];
  readonly onJump: () => void;
}): ReactNode {
  return (
    <I18nProvider>
      <JumpProbe {...props} />
    </I18nProvider>
  );
}

describe("the way back to the newest step", () => {
  it("appears only while following paused and counts the rows that arrived since", () => {
    const onJump = vi.fn();
    const { rerender } = render(<Jump paused={false} rowKeys={rows(5)} onJump={onJump} />);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<Jump paused rowKeys={rows(5)} onJump={onJump} />);
    expect(screen.getByRole("button")).toHaveTextContent("Jump to latest");
    rerender(<Jump paused rowKeys={rows(6)} onJump={onJump} />);
    expect(screen.getByRole("button")).toHaveTextContent("1 new step · Jump to latest");
    rerender(<Jump paused rowKeys={rows(8)} onJump={onJump} />);
    expect(screen.getByRole("button")).toHaveTextContent("3 new steps · Jump to latest");
    fireEvent.click(screen.getByRole("button"));
    expect(onJump).toHaveBeenCalledOnce();
    rerender(<Jump paused={false} rowKeys={rows(8)} onJump={onJump} />);
    expect(screen.queryByRole("button")).toBeNull();
    // A later pause counts from its own start, not from the first one.
    rerender(<Jump paused rowKeys={rows(9)} onJump={onJump} />);
    expect(screen.getByRole("button")).toHaveTextContent(/^Jump to latest$/u);
  });

  it("speaks German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const { rerender } = render(<Jump paused rowKeys={rows(1)} onJump={vi.fn()} />);
    rerender(<Jump paused rowKeys={rows(3)} onJump={vi.fn()} />);
    expect(screen.getByRole("button")).toHaveTextContent("2 neue Schritte · Zum Neuesten");
  });

  it("names a feed's messages and tool calls as its rows", () => {
    expect(feedRowKeys(null)).toEqual([]);
    expect(feedRowKeys(feedOf([FAILED_TEST], [userMessage("msg-1")]))).toEqual([
      "message:msg-1",
      `tool:${FAILED_TEST.callId}`,
    ]);
  });

  it("counts an arrival that came with the eviction of an old row", () => {
    const { rerender } = render(<Jump paused rowKeys={rows(5)} onJump={vi.fn()} />);
    // The oldest row leaves as a new one arrives: the row count stays 5.
    rerender(<Jump paused rowKeys={[...rows(6)].slice(1)} onJump={vi.fn()} />);
    expect(screen.getByRole("button")).toHaveTextContent("1 new step · Jump to latest");
  });
});

describe("the run's failed commands", () => {
  it("counts the commands that failed or ran out of time, never a stop, a block or a tool's error", () => {
    const feed = feedOf([
      FAILED_TEST,
      { ...FAILED_TEST, callId: "call-test-2" },
      tool("call-slow", "shell", "failed", { failureOrigin: "timed-out" }),
      tool("call-stop", "shell", "cancelled", { failureOrigin: "cancelled" }),
      tool("call-push", "shell", "denied", { failureOrigin: "keiko-refused" }),
      tool("call-spawn", "shell", "failed", { failureOrigin: "tool-error" }),
      tool("call-read", "read", "failed", { failureOrigin: "command-failed" }),
      tool("call-ok", "shell", "succeeded", { exitCode: 0 }),
    ]);
    expect(failedCommandCount(feed)).toBe(3);
    expect(failedCommandCount(null)).toBe(0);
  });
});

describe("a running call", () => {
  it("shows how long it has run from one second on and stops at its end", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(AT));
    const running = tool("call-run", "shell", "running", {
      command: { text: "npm test", truncated: false },
    });
    const { container, rerender } = render(<TimelineOf feed={feedOf([running])} active />);
    expect(container.querySelector('[role="timer"]')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(container.querySelector('[role="timer"]')).toHaveTextContent(/^12 s$/u);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(container.querySelector('[role="timer"]')).toHaveTextContent(/^1 min 12 s$/u);
    rerender(
      <TimelineOf
        feed={feedOf([{ ...running, state: "succeeded", presentation: { exitCode: 0 } }])}
        active
      />,
    );
    expect(container.querySelector('[role="timer"]')).toBeNull();
  });

  // U-18: the timer reads the call's own start, so a row that unmounts (scrolled out of the
  // virtualized list, collapsed, regrouped) and mounts again keeps counting from that start.
  it("keeps the elapsed time across an unmount and remount of the row", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(AT));
    const running = tool("call-run", "shell", "running");
    const first = render(<TimelineOf feed={feedOf([running])} active />);
    act(() => {
      vi.advanceTimersByTime(36_000);
    });
    expect(first.container.querySelector('[role="timer"]')).toHaveTextContent(/^36 s$/u);
    first.unmount();
    const second = render(<TimelineOf feed={feedOf([running])} active />);
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(second.container.querySelector('[role="timer"]')).toHaveTextContent(/^39 s$/u);
  });

  it("shows an open call as waiting for the decision, without a timer, while the run is held", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(AT));
    const open = tool("call-verify", "keiko_verification", "running");
    const { container } = render(
      <I18nProvider>
        <Timeline
          active
          pausedForTrust
          events={[]}
          activity={{ status: "live", feed: feedOf([open]), errorCode: null, retry: vi.fn() }}
          questions={IDLE_QUESTIONS}
        />
      </I18nProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(container.querySelector('[role="timer"]')).toBeNull();
    expect(container.querySelector('[data-state="waiting-for-trust"]')).not.toBeNull();
    expect(container.querySelector('[data-state="running"]')).toBeNull();
  });

  // Parallel calls: only the call the trust decision gates is held; a shell step open beside it keeps
  // its own running state and timer.
  it("keeps the running timer of an open call that the trust decision does not gate", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(AT));
    const feed = feedOf([
      tool("call-verify", "keiko_verification", "running"),
      tool("call-shell", "shell", "running", { command: { text: "npm test", truncated: false } }),
    ]);
    const { container } = render(
      <I18nProvider>
        <Timeline
          active
          pausedForTrust
          events={[]}
          activity={{ status: "live", feed, errorCode: null, retry: vi.fn() }}
          questions={IDLE_QUESTIONS}
        />
      </I18nProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(container.querySelectorAll('[data-state="waiting-for-trust"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-state="running"]')).toHaveLength(1);
    expect(container.querySelectorAll('[role="timer"]')).toHaveLength(1);
  });

  // #4491: a call that never reported its end must not keep "Running" and a ticking clock once the
  // run is over.
  it.each(["running", "pending"] as const)(
    "shows a %s call as ended and stops its clock once the run has settled",
    (state) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(AT));
      const open = tool("call-open", "shell", state, {
        command: { text: "npm test", truncated: false },
      });
      const { container } = render(<TimelineOf feed={feedOf([open])} active={false} />);
      act(() => {
        vi.advanceTimersByTime(12_000);
      });
      expect(container.querySelector('[role="timer"]')).toBeNull();
      expect(container.querySelector('[data-state="running"]')).toBeNull();
      expect(container.querySelector('[data-state="pending"]')).toBeNull();
      expect(container.textContent).not.toMatch(/Running|Pending/u);
      expect(container.textContent).toMatch(/Cancelled|Stopped/u);
    },
  );
});
