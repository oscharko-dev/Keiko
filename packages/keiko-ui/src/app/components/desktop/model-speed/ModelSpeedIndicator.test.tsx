// Owner decision 2026-12-12: a subtle speed indicator per Chat and Workbench while the model
// answers, and calm wait notices that say Keiko keeps waiting for a slow model or tool call.
import { act, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "jest-axe";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import type { ChatMessage } from "@/lib/types";
import { MODEL_SPEED_CHARS_PER_TOKEN } from "@/lib/model-speed";
import {
  ChatModelProgressNotice,
  ModelSpeedIndicator,
  ModelWaitNotice,
  ToolWaitNotice,
} from "./ModelSpeedIndicator";
import { ModelSpeedThresholdsContext } from "./ModelSpeedThresholdsContext";
import { useModelSpeed, type ModelSpeedView } from "./useModelSpeed";
import {
  chatModelMeterInput,
  chatModelStepKey,
  runningChatToolExchange,
} from "./useChatModelProgress";

function view(overrides: Partial<ModelSpeedView>): ModelSpeedView {
  return {
    elapsedMs: 0,
    phase: "streaming",
    firstTokenMs: 4_200,
    tokensPerSecond: 24,
    level: "fast",
    lastTextAt: 0,
    now: 0,
    ...overrides,
  };
}

function inLocale(locale: "en" | "de", node: ReactNode): ReturnType<typeof render> {
  window.localStorage.setItem(I18N_STORAGE_KEY, locale);
  return render(<I18nProvider>{node}</I18nProvider>);
}

beforeEach(async () => {
  await Promise.all(
    (["en", "de"] as const).flatMap((locale) => [
      loadLocaleMessages(locale),
      loadOptionalWidgetMessages(locale),
    ]),
  );
});

afterEach(() => {
  window.localStorage.removeItem(I18N_STORAGE_KEY);
  vi.useRealTimers();
});

describe("ModelSpeedIndicator", () => {
  it("shows the rate with its level, and the details as its accessible name", async () => {
    const { container } = inLocale("en", <ModelSpeedIndicator view={view({})} />);
    const pill = screen.getByRole("img");
    expect(pill).toHaveAttribute("data-level", "fast");
    expect(pill).toHaveTextContent("Fast · 24 tok/s");
    expect(pill.getAttribute("aria-label")).toContain("Fast");
    expect(pill.getAttribute("aria-label")).toContain("24");
    expect(pill.getAttribute("aria-label")).toContain("4.2 s");
    expect(pill).toHaveAttribute("title", pill.getAttribute("aria-label"));
    expect(await axe(container)).toHaveNoViolations();
  });

  it("speaks German with a German number format", () => {
    inLocale("de", <ModelSpeedIndicator view={view({ tokensPerSecond: 3.25, level: "slow" })} />);
    const pill = screen.getByRole("img");
    expect(pill).toHaveAttribute("data-level", "slow");
    expect(pill).toHaveTextContent("Langsam · 3,3 Token/s");
    expect(pill.getAttribute("aria-label")).toContain("Langsam");
  });

  it("shows nothing while the model waits or before a rate is known", () => {
    const { container } = inLocale(
      "en",
      <>
        <ModelSpeedIndicator view={undefined} />
        <ModelSpeedIndicator view={view({ phase: "waiting" })} />
        <ModelSpeedIndicator view={view({ tokensPerSecond: undefined, level: undefined })} />
        <ModelSpeedIndicator view={view({ lastTextAt: 0, now: 4_001 })} />
      </>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe("ModelWaitNotice", () => {
  it("stays quiet for the first ten seconds of an ordinary wait", () => {
    const { container } = inLocale(
      "en",
      <ModelWaitNotice view={view({ phase: "waiting", elapsedMs: 9_000 })} retrying={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("says the model is slow and Keiko waits, with the time waited hidden from screen readers", async () => {
    const { container } = inLocale(
      "de",
      <ModelWaitNotice view={view({ phase: "waiting", elapsedMs: 185_000 })} retrying={false} />,
    );
    expect(container).toHaveTextContent(
      "Das Modell antwortet gerade langsam. Keiko wartet weiter.",
    );
    expect(container).toHaveTextContent("wartet seit 3:05");
    expect(container.querySelector("[aria-hidden='true']")).toHaveTextContent("3:05");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says at once that Keiko keeps trying while the model service is overloaded", () => {
    const { container } = inLocale(
      "en",
      <ModelWaitNotice view={view({ phase: "waiting", elapsedMs: 2_000 })} retrying />,
    );
    expect(container).toHaveTextContent("The model service is busy right now. Keiko keeps trying.");
  });

  it("disappears once the answer streams", () => {
    const { container } = inLocale(
      "en",
      <ModelWaitNotice view={view({ phase: "streaming", elapsedMs: 60_000 })} retrying />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe("ChatModelProgressNotice", () => {
  it("shows the model's speed while produced text is still held back", () => {
    inLocale("en", <ChatModelProgressNotice view={view({})} retrying={false} />);
    expect(screen.getByRole("img")).toHaveAttribute("data-level", "fast");
  });

  // Adversarial review 2026-12-12: reasoning a failed attempt produced was counted as speed, so a
  // busy service that Keiko retries showed a pill instead of the retry notice.
  it("says Keiko keeps trying while the service is retried, whatever the failed attempt produced", () => {
    const { container } = inLocale(
      "en",
      <ChatModelProgressNotice view={view({ elapsedMs: 12_000 })} retrying />,
    );
    expect(container).toHaveTextContent("The model service is busy right now. Keiko keeps trying.");
    expect(screen.queryByRole("img")).toBeNull();
  });

  // CodeRabbit review 2026-12-12: progress 0 -> 64 that never reached the browser, then a retry,
  // then recovery. The retry notice must win while retrying and the pill must come back after.
  it("keeps the retry notice over earlier progress and shows the speed again after recovery", () => {
    const streamed = view({ phase: "streaming", elapsedMs: 12_000 });
    const { container, rerender } = inLocale(
      "en",
      <ChatModelProgressNotice view={streamed} retrying={false} />,
    );
    expect(screen.getByRole("img")).toHaveAttribute("data-level", "fast");
    rerender(
      <I18nProvider>
        <ChatModelProgressNotice view={streamed} retrying />
      </I18nProvider>,
    );
    expect(container).toHaveTextContent("The model service is busy right now. Keiko keeps trying.");
    expect(screen.queryByRole("img")).toBeNull();
    rerender(
      <I18nProvider>
        <ChatModelProgressNotice view={streamed} retrying={false} />
      </I18nProvider>,
    );
    expect(screen.getByRole("img")).toHaveAttribute("data-level", "fast");
    expect(container).not.toHaveTextContent("Keiko keeps trying.");
  });

  it("says Keiko keeps trying before the step's measurement started", () => {
    const { container } = inLocale("en", <ChatModelProgressNotice view={undefined} retrying />);
    expect(container).toHaveTextContent("The model service is busy right now. Keiko keeps trying.");
  });

  it("waits calmly before the model produced anything", () => {
    const { container } = inLocale(
      "en",
      <ChatModelProgressNotice
        view={view({ phase: "waiting", elapsedMs: 12_000 })}
        retrying={false}
      />,
    );
    expect(container.querySelector("[data-model-wait='slow']")).not.toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("ToolWaitNotice", () => {
  it("names the tool call Keiko waits for after three seconds", () => {
    const { container, rerender } = inLocale(
      "en",
      <ToolWaitNotice
        view={view({ phase: "waiting", elapsedMs: 2_000 })}
        tool="mcp_confluence_search"
      />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(
      <I18nProvider>
        <ToolWaitNotice
          view={view({ phase: "waiting", elapsedMs: 75_000 })}
          tool="mcp_confluence_search"
        />
      </I18nProvider>,
    );
    expect(container).toHaveTextContent(
      "mcp_confluence_search is still answering. Keiko keeps waiting.",
    );
    expect(container).toHaveTextContent("waiting 1:15");
  });
});

describe("useModelSpeed", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(0);
  });

  function wrapper({ children }: { readonly children: ReactNode }): ReactNode {
    return (
      <ModelSpeedThresholdsContext.Provider
        value={{ fastTokensPerSecond: 20, slowTokensPerSecond: 5 }}
      >
        {children}
      </ModelSpeedThresholdsContext.Provider>
    );
  }

  it("measures nothing while inactive", () => {
    const { result } = renderHook(
      () => useModelSpeed({ active: false, answerKey: "a", chars: 0 }),
      {
        wrapper,
      },
    );
    expect(result.current).toBeUndefined();
  });

  it("counts the wait, then the first token and a rolling rate", () => {
    let chars = 0;
    const { result, rerender } = renderHook(
      () => useModelSpeed({ active: true, answerKey: "answer-1", chars }),
      { wrapper },
    );
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(result.current?.phase).toBe("waiting");
    expect(result.current?.elapsedMs).toBe(3_000);
    for (let second = 0; second < 6; second += 1) {
      chars += 30 * MODEL_SPEED_CHARS_PER_TOKEN;
      rerender();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
    }
    expect(result.current?.phase).toBe("streaming");
    expect(result.current?.firstTokenMs).toBe(3_000);
    expect(result.current?.level).toBe("fast");
    expect(result.current?.tokensPerSecond).toBeGreaterThan(20);
  });

  it("counts only the text that arrives after the measurement started", () => {
    let chars = 2_000;
    const { result, rerender } = renderHook(
      () => useModelSpeed({ active: true, answerKey: "step-2", chars }),
      { wrapper },
    );
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(result.current?.phase).toBe("waiting");
    for (let second = 0; second < 4; second += 1) {
      chars += 3 * MODEL_SPEED_CHARS_PER_TOKEN;
      rerender();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
    }
    expect(result.current?.firstTokenMs).toBe(2_000);
    expect(result.current?.level).toBe("slow");
    expect(result.current?.tokensPerSecond).toBeLessThan(5);
  });

  it("starts over for a new answer and stops when the answer ends", () => {
    let key = "answer-1";
    let active = true;
    const { result, rerender } = renderHook(
      () => useModelSpeed({ active, answerKey: key, chars: 0 }),
      { wrapper },
    );
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(result.current?.elapsedMs).toBe(5_000);
    key = "answer-2";
    rerender();
    expect(result.current?.phase).toBe("waiting");
    expect(result.current?.elapsedMs).toBe(0);
    active = false;
    rerender();
    expect(result.current).toBeUndefined();
  });
});

describe("runningChatToolExchange", () => {
  function exchange(id: string, extra: Partial<ChatToolExchange> = {}): ChatToolExchange {
    return { call: { id, name: "mcp_docs_search", arguments: {} }, ...extra };
  }
  function message(exchanges: readonly ChatToolExchange[]): ChatMessage {
    return { toolTranscript: { exchanges } } as unknown as ChatMessage;
  }

  it("finds the newest call still without a result", () => {
    const done = exchange("1", { result: { status: "completed" } as ChatToolExchange["result"] });
    expect(runningChatToolExchange([message([done, exchange("2")])])?.call.id).toBe("2");
  });

  it("skips calls that wait for the person, and finished turns", () => {
    const pending = exchange("3", {
      approval: { state: "pending" } as ChatToolExchange["approval"],
    });
    expect(runningChatToolExchange([message([pending])])).toBeUndefined();
    expect(runningChatToolExchange([undefined, message([])])).toBeUndefined();
  });
});

describe("chatModelStepKey", () => {
  function settled(id: string): ChatToolExchange {
    return {
      call: { id, name: "mcp_docs_search", arguments: {} },
      result: { status: "completed" } as ChatToolExchange["result"],
    };
  }
  function message(exchanges: readonly ChatToolExchange[]): ChatMessage {
    return { toolTranscript: { exchanges } } as unknown as ChatMessage;
  }

  // Each model step starts at the request or at the tool result before it, so a long tool call
  // never reads as a slow first token.
  it("starts a new model step once a tool call has its result", () => {
    const running = { call: { id: "2", name: "mcp_docs_search", arguments: {} } };
    const before = chatModelStepKey("chat-1", [message([settled("1"), running])]);
    const after = chatModelStepKey("chat-1", [message([settled("1"), settled("2")])]);
    expect(before).not.toBe(after);
    expect(chatModelStepKey("chat-1", [undefined, message([settled("1"), running])])).toBe(before);
  });

  it("keeps one step for an answer without tool calls", () => {
    expect(chatModelStepKey("chat-1", [undefined, undefined])).toBe(
      chatModelStepKey("chat-1", [message([]), undefined]),
    );
  });
});

describe("chatModelMeterInput", () => {
  // Codex review 2026-12-12: a streamed turn measures the model's own counts, so a paragraph the
  // redaction still holds or a tool round that publishes only at its end never reads as slow.
  it("measures the model's reported characters instead of the text the Chat shows", () => {
    const meter = chatModelMeterInput("chat-1", [undefined], 0, { step: 1, chars: 640 });
    expect(meter).toEqual({ answerKey: chatModelStepKey("chat-1", [undefined]), chars: 640 });
  });

  it("keeps the first step's key, so the first frame never restarts the wait clock", () => {
    const before = chatModelMeterInput("chat-1", [undefined], 0, undefined);
    const first = chatModelMeterInput("chat-1", [undefined], 0, { step: 1, chars: 0 });
    expect(first.answerKey).toBe(before.answerKey);
  });

  it("keeps the key of the step after a tool round, so its first frame never restarts the clock", () => {
    // One settled tool call: the shown-text fallback is on its second step, like progress step 2.
    const afterTool = [
      {
        toolTranscript: {
          exchanges: [
            {
              call: { id: "1", name: "mcp_docs_search", arguments: {} },
              result: { status: "completed" },
            },
          ],
        },
      } as unknown as ChatMessage,
    ];
    const before = chatModelMeterInput("chat-1", afterTool, 0, undefined);
    const second = chatModelMeterInput("chat-1", afterTool, 0, { step: 2, chars: 0 });
    expect(before.answerKey).toBe("chat-1:step:1");
    expect(second.answerKey).toBe(before.answerKey);
    expect(chatModelMeterInput("chat-1", afterTool, 0, { step: 1, chars: 0 }).answerKey).not.toBe(
      before.answerKey,
    );
  });

  it("starts a new measurement when the model is asked again after a tool round", () => {
    const first = chatModelMeterInput("chat-1", [undefined], 0, { step: 1, chars: 900 });
    const second = chatModelMeterInput("chat-1", [undefined], 0, { step: 2, chars: 0 });
    expect(second.answerKey).not.toBe(first.answerKey);
    expect(second.chars).toBe(0);
  });

  it("falls back to the shown text for a turn without progress frames", () => {
    expect(chatModelMeterInput("chat-1", [undefined], 12, undefined)).toEqual({
      answerKey: chatModelStepKey("chat-1", [undefined]),
      chars: 12,
    });
  });
});
