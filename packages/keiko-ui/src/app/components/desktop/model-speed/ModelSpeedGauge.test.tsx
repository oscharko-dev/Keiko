// Owner decision 2026-12-18 (design-system/components.html#speed): the composer's speed gauge is
// always there, coloured while the window's model answers, grey at rest, with its details on hover
// and focus. These tests drive the real store, provider and gauge together.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "jest-axe";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { ModelSpeedGauge } from "./ModelSpeedGauge";
import { ModelSpeedReadingProvider, useReportModelSpeed } from "./ModelSpeedReadingContext";
import { ModelSpeedThresholdsContext } from "./ModelSpeedThresholdsContext";
import { createModelSpeedReadingStore, MODEL_SPEED_REST_DELAY_MS } from "./modelSpeedReading";
import { useChatModelProgress } from "./useChatModelProgress";
import type { ModelSpeedView } from "./useModelSpeed";

function view(overrides: Partial<ModelSpeedView>): ModelSpeedView {
  return {
    elapsedMs: 0,
    phase: "streaming",
    firstTokenMs: 4_200,
    tokensPerSecond: 24,
    level: "fast",
    now: 0,
    ...overrides,
  };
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

describe("createModelSpeedReadingStore", () => {
  it("shows the live reading, then rests after the delay and keeps it as the last one", () => {
    vi.useFakeTimers();
    const store = createModelSpeedReadingStore();
    store.report("turn-1", view({}));
    expect(store.getSnapshot().live?.tokensPerSecond).toBe(24);
    store.report("turn-1", undefined);
    vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS - 1);
    expect(store.getSnapshot().live?.level).toBe("fast");
    vi.advanceTimersByTime(1);
    expect(store.getSnapshot().live).toBeUndefined();
    expect(store.getSnapshot().last).toMatchObject({
      scope: "turn-1",
      tokensPerSecond: 24,
      level: "fast",
      firstTokenMs: 4_200,
    });
  });

  it("keeps the colour across a step change inside the delay, never flashing grey", () => {
    vi.useFakeTimers();
    const store = createModelSpeedReadingStore();
    store.report("run-1", view({ level: "moderate", tokensPerSecond: 12 }));
    store.report("run-1", undefined);
    vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS / 2);
    store.report("run-1", view({ phase: "waiting", tokensPerSecond: undefined, level: undefined }));
    vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS * 2);
    expect(store.getSnapshot().live?.level).toBe("moderate");
  });

  it("is grey while a new turn waits for its first text, and keeps the previous turn as last", () => {
    const store = createModelSpeedReadingStore();
    store.report("turn-1", view({ level: "slow", tokensPerSecond: 3 }));
    store.report(
      "turn-2",
      view({ phase: "waiting", tokensPerSecond: undefined, level: undefined }),
    );
    expect(store.getSnapshot().live).toBeUndefined();
    expect(store.getSnapshot().last?.tokensPerSecond).toBe(3);
    store.report("turn-2", view({ level: "fast", tokensPerSecond: 30 }));
    expect(store.getSnapshot().live).toMatchObject({ scope: "turn-2", tokensPerSecond: 30 });
  });

  it("lets an ended earlier scope never rest the one that measures now", () => {
    vi.useFakeTimers();
    const store = createModelSpeedReadingStore();
    store.report("turn-2", view({}));
    store.report("turn-1", undefined);
    vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS * 2);
    expect(store.getSnapshot().live?.scope).toBe("turn-2");
  });

  it("forgets everything on reset and notifies only on a real change", () => {
    const store = createModelSpeedReadingStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.report("turn-1", view({}));
    store.report("turn-1", view({}));
    expect(listener).toHaveBeenCalledTimes(1);
    store.reset();
    expect(store.getSnapshot()).toEqual({ outputSeen: false, live: undefined, last: undefined });
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    store.report("turn-1", view({}));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("drops a pending rest when disposed", () => {
    vi.useFakeTimers();
    const store = createModelSpeedReadingStore();
    store.report("turn-1", view({}));
    store.report("turn-1", undefined);
    store.dispose();
    vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS * 2);
    expect(store.getSnapshot().live?.scope).toBe("turn-1");
    store.report("turn-2", view({ tokensPerSecond: 3, level: "slow" }));
    expect(store.getSnapshot().live?.scope).toBe("turn-1");
  });
});

function Reporter({
  scope,
  speed,
}: {
  readonly scope: string | undefined;
  readonly speed: ModelSpeedView | undefined;
}): ReactNode {
  useReportModelSpeed(scope, speed);
  return null;
}

function ChatTurn({ step, chars }: { readonly step: number; readonly chars: number }): ReactNode {
  const { modelSpeed } = useChatModelProgress({
    live: true,
    measuring: true,
    chatKey: "chat-1",
    messages: [],
    streamingAssistantMessage: undefined,
    progress: { step, chars },
  });
  useReportModelSpeed("chat-1", modelSpeed);
  return null;
}

interface WindowProps {
  readonly modelKey?: string;
  readonly scope?: string;
  readonly speed?: ModelSpeedView;
}

function windowWith({ modelKey = "model-a", scope, speed }: WindowProps): ReactNode {
  return (
    <I18nProvider>
      <ModelSpeedReadingProvider modelKey={modelKey}>
        <Reporter scope={scope} speed={speed} />
        <ModelSpeedGauge />
      </ModelSpeedReadingProvider>
    </I18nProvider>
  );
}

function renderWindow(locale: "en" | "de", props: WindowProps): ReturnType<typeof render> {
  window.localStorage.setItem(I18N_STORAGE_KEY, locale);
  return render(windowWith(props));
}

// The gauge carries the level; its button carries the spoken summary and the focus.
function gauge(): HTMLElement {
  const element = document.querySelector<HTMLElement>("[data-model-speed]");
  if (element === null) throw new Error("no speed gauge");
  return element;
}

function face(): HTMLElement {
  return screen.getByRole("button");
}

describe("ModelSpeedGauge", () => {
  it("continues reporting after a StrictMode effect replay", () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    const viewOfWindow = render(<StrictMode>{windowWith({})}</StrictMode>);
    viewOfWindow.rerender(
      <StrictMode>{windowWith({ scope: "run-1", speed: view({}) })}</StrictMode>,
    );
    expect(face()).toHaveAccessibleName(/about 24 tokens per second/u);
  });

  // The name says level, rate and first output; the description must not read them out again.
  it("describes the gauge with what its name leaves out", () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    const { rerender } = renderWindow("en", { scope: "run-1", speed: view({}) });
    rerender(windowWith({ scope: "run-1", speed: view({}) }));
    expect(face()).toHaveAccessibleName(/about 24 tokens per second/u);
    expect(face()).toHaveAccessibleDescription(/^Green from/u);
    expect(face()).not.toHaveAccessibleDescription(/tokens\/s Green|24/u);
  });

  it.each([
    [19.6, "19.6"],
    [19.99, "19.99"],
    [19.60000000000001, "19.6"],
  ] as const)("keeps %s distinct from the next threshold", (tokensPerSecond, expected) => {
    const speed = view({ level: "moderate", tokensPerSecond });
    renderWindow("en", { scope: "run-1", speed });
    expect(face()).toHaveAccessibleName(
      `Model speed: Moderate, about ${expected} tokens per second. First output of the measured step after 4.2 s.`,
    );
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(`${expected} tokens/s`);
  });

  it("describes the resting gauge with its thresholds", () => {
    renderWindow("en", {});
    expect(face()).toHaveAccessibleDescription(/Green from/u);
  });

  it("distinguishes an unrated output in German and forgets it on a model change", () => {
    const speed = view({ level: undefined, tokensPerSecond: undefined, firstTokenMs: undefined });
    const { rerender } = renderWindow("de", { scope: "run-1", speed });
    expect(gauge()).not.toHaveAttribute("data-level");
    expect(gauge()).toHaveAttribute("data-measuring", "true");
    expect(face()).toHaveAccessibleName(
      "Modellgeschwindigkeit. Ausgabe empfangen. Zu wenige Messwerte für eine Schätzung.",
    );
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(
      "Zu wenige Messwerte für eine Schätzung.",
    );
    rerender(windowWith({ modelKey: "model-b" }));
    expect(face()).toHaveAccessibleName("Modellgeschwindigkeit. Noch keine Antwort gemessen.");
  });

  it("rests grey before anything was measured and says so", async () => {
    const { container } = renderWindow("en", {});
    expect(gauge()).not.toHaveAttribute("data-level");
    expect(face()).toHaveAccessibleName("Model speed. No answer measured yet.");
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(
      "No answer measured yet.",
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("shows a first timed output in German before a measured rate", () => {
    const speed = view({ level: undefined, tokensPerSecond: undefined });
    renderWindow("de", { scope: "turn-1", speed });
    expect(gauge()).toHaveAttribute("data-measuring", "true");
    expect(face()).toHaveAccessibleName(
      "Modellgeschwindigkeit. Die Geschwindigkeit wird gemessen. Erste Ausgabe des gemessenen Schritts nach 4,2 s.",
    );
  });

  it("moves off rest at the first output without claiming an unmeasured speed", () => {
    vi.useFakeTimers();
    const starting = view({ level: undefined, tokensPerSecond: undefined });
    const { rerender } = renderWindow("en", { scope: "turn-1", speed: view({}) });
    rerender(windowWith({ scope: "turn-2", speed: { ...starting, phase: "waiting" } }));
    expect(gauge()).not.toHaveAttribute("data-measuring");
    rerender(windowWith({ scope: "turn-2", speed: starting }));
    expect(gauge()).toHaveAttribute("data-measuring", "true");
    expect(gauge()).not.toHaveAttribute("data-level");
    expect(face()).toHaveAccessibleName(
      "Model speed. Measuring the rate. First output of the measured step after 4.2 s.",
    );
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(
      "First output of the measured step after 4.2 s",
    );
    rerender(windowWith({ scope: "turn-2", speed: view({}) }));
    expect(gauge()).not.toHaveAttribute("data-measuring");
    expect(gauge()).toHaveAttribute("data-level", "fast");
    rerender(windowWith({ scope: "turn-2", speed: starting }));
    expect(gauge()).toHaveAttribute("data-level", "fast");
    rerender(windowWith({ scope: "turn-3", speed: starting }));
    rerender(windowWith({}));
    act(() => {
      vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS);
    });
    expect(gauge()).not.toHaveAttribute("data-measuring");
    expect(face()).toHaveAccessibleName(/Last measured speed/u);
  });

  it("shows the live level, rate, first-text time and bounds while the model answers", async () => {
    const { container } = renderWindow("en", { scope: "turn-1", speed: view({}) });
    expect(gauge()).toHaveAttribute("data-level", "fast");
    expect(face()).toHaveAccessibleName(
      "Model speed: Fast, about 24 tokens per second. First output of the measured step after 4.2 s.",
    );
    const tip = screen.getByRole("tooltip", { hidden: true });
    expect(tip).toHaveTextContent("Model speed · Fast");
    expect(tip).toHaveTextContent("24 tokens/s");
    expect(tip).toHaveTextContent("First output of the measured step after 4.2 s");
    expect(tip).toHaveTextContent("Green from 20 tokens/s, amber from 5, red below 5.");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("speaks German with German numbers and the installation's own thresholds", () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <ModelSpeedThresholdsContext value={{ fastTokensPerSecond: 40, slowTokensPerSecond: 8 }}>
        {windowWith({
          scope: "turn-1",
          speed: view({ level: "slow", tokensPerSecond: 3.25, firstTokenMs: 12_340 }),
        })}
      </ModelSpeedThresholdsContext>,
    );
    expect(gauge()).toHaveAttribute("data-level", "slow");
    const tip = screen.getByRole("tooltip", { hidden: true });
    expect(tip).toHaveTextContent("Modellgeschwindigkeit · Langsam");
    expect(tip).toHaveTextContent("3,3 Token/s");
    expect(tip).toHaveTextContent("Erste Ausgabe des gemessenen Schritts nach 12,3 s");
    expect(tip).toHaveTextContent("Grün ab 40 Token/s, Gelb ab 8, Rot unter 8.");
  });

  // FU-1218-13.2: a Chat turn's step after a tool round is measured on its own too.
  it("says the first output of a Chat turn's later step is that step's", () => {
    vi.useFakeTimers();
    const turn = (step: number, chars: number): ReactNode => (
      <I18nProvider>
        <ModelSpeedReadingProvider modelKey="model-a">
          <ChatTurn step={step} chars={chars} />
          <ModelSpeedGauge />
        </ModelSpeedReadingProvider>
      </I18nProvider>
    );
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    const { rerender } = render(turn(1, 0));
    for (const [step, waitMs] of [
      [1, 2_000],
      [2, 5_000],
    ] as const) {
      rerender(turn(step, 0));
      act(() => {
        vi.advanceTimersByTime(waitMs);
      });
      for (let index = 1; index <= 8; index += 1) {
        rerender(turn(step, 60 * index));
        act(() => {
          vi.advanceTimersByTime(500);
        });
      }
    }
    expect(face()).toHaveAccessibleName(/First output of the measured step after 5 s\.$/u);
  });

  it("keeps the threshold precision when the answer finishes", () => {
    vi.useFakeTimers();
    const speed = view({ level: "moderate", tokensPerSecond: 19.6 });
    const { rerender } = renderWindow("en", { scope: "run-1", speed });
    rerender(windowWith({}));
    act(() => {
      vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS);
    });
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(
      "Last measured speed: 19.6 tokens/s",
    );
  });

  it("describes a retained speed as the last measured rate after a short answer", () => {
    vi.useFakeTimers();
    const { rerender } = renderWindow("en", { scope: "turn-1", speed: view({}) });
    rerender(
      windowWith({
        scope: "turn-2",
        speed: view({ level: undefined, tokensPerSecond: undefined }),
      }),
    );
    rerender(windowWith({}));
    act(() => {
      vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS);
    });
    expect(face()).toHaveAccessibleName(
      "Model speed. Last measured speed: about 24 tokens per second.",
    );
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(
      "Last measured speed: 24 tokens/s",
    );
  });

  it("rests after the answer and names the last measured speed", () => {
    vi.useFakeTimers();
    const { rerender } = renderWindow("en", { scope: "turn-1", speed: view({}) });
    rerender(windowWith({}));
    act(() => {
      vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS);
    });
    expect(gauge()).not.toHaveAttribute("data-level");
    expect(face()).toHaveAccessibleName(
      "Model speed. Last measured speed: about 24 tokens per second.",
    );
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(
      "Last measured speed: 24 tokens/s",
    );
  });

  it("forgets the last speed when the person picks another model", () => {
    const { rerender } = renderWindow("en", { scope: "turn-1", speed: view({}) });
    rerender(windowWith({ modelKey: "model-b" }));
    expect(gauge()).not.toHaveAttribute("data-level");
    expect(face()).toHaveAccessibleName("Model speed. No answer measured yet.");
  });

  it("hides its details on Escape and offers them again once focus or the pointer returns", () => {
    renderWindow("en", { scope: "turn-1", speed: view({}) });
    face().focus();
    fireEvent.keyDown(face(), { key: "Escape" });
    expect(gauge()).toHaveAttribute("data-dismissed");
    expect(face()).toHaveFocus();
    fireEvent.blur(face());
    expect(gauge()).not.toHaveAttribute("data-dismissed");
    fireEvent.keyDown(face(), { key: "Escape" });
    fireEvent.pointerEnter(face(), { pointerType: "mouse" });
    expect(gauge()).not.toHaveAttribute("data-dismissed");
  });

  it("opens on a tap, closes on the second, and never toggles for the mouse", () => {
    renderWindow("en", {});
    fireEvent.pointerUp(face(), { pointerType: "touch" });
    expect(gauge()).toHaveAttribute("data-open");
    fireEvent.pointerUp(face(), { pointerType: "touch" });
    expect(gauge()).not.toHaveAttribute("data-open");
    fireEvent.pointerUp(face(), { pointerType: "mouse" });
    expect(gauge()).not.toHaveAttribute("data-open");
    fireEvent.pointerUp(face(), { pointerType: "pen" });
    fireEvent.keyDown(face(), { key: "Escape" });
    expect(gauge()).not.toHaveAttribute("data-open");
    fireEvent.pointerUp(face(), { pointerType: "touch" });
    expect(gauge()).toHaveAttribute("data-open");
    fireEvent.blur(face());
    expect(gauge()).not.toHaveAttribute("data-open");
  });

  it("lets Escape reach another control while the pointer rests on the gauge", () => {
    renderWindow("en", {});
    fireEvent.pointerEnter(face(), { pointerType: "mouse" });
    expect(screen.getByRole("tooltip")).toBeVisible();
    const onKey = vi.fn();
    document.body.addEventListener("keydown", onKey, { once: true });
    try {
      expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
      expect(onKey).toHaveBeenCalledOnce();
      expect(gauge()).toHaveAttribute("data-dismissed");
    } finally {
      document.body.removeEventListener("keydown", onKey);
    }
  });

  it("keeps the Escape that closes the tooltip from stopping a run", () => {
    renderWindow("en", {});
    fireEvent.pointerEnter(face(), { pointerType: "mouse" });
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      expect(fireEvent.keyDown(field, { key: "Escape" })).toBe(false);
      expect(gauge()).toHaveAttribute("data-dismissed");
      expect(fireEvent.keyDown(field, { key: "Escape" })).toBe(true);
    } finally {
      field.remove();
    }
  });

  it("ignores other keys", () => {
    renderWindow("en", {});
    fireEvent.keyDown(face(), { key: "Enter" });
    expect(gauge()).not.toHaveAttribute("data-dismissed");
  });

  it("dismisses a tapped tooltip when focus never reached the gauge", () => {
    renderWindow("en", {});
    expect(face()).not.toHaveFocus();
    fireEvent.pointerUp(face(), { pointerType: "touch" });
    expect(gauge()).toHaveAttribute("data-open");
    fireEvent.pointerDown(document.body, { pointerType: "touch" });
    expect(gauge()).not.toHaveAttribute("data-open");
  });

  it("keeps its open details aligned when the window moves without scrolling or resizing", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const { unmount } = renderWindow("en", {});
    try {
      const bounds = vi.spyOn(face(), "getBoundingClientRect");
      bounds.mockReturnValue(new DOMRect(100, 240, 30, 30));
      fireEvent.pointerUp(face(), { pointerType: "touch" });
      const tip = screen.getByRole("tooltip");
      expect(tip).toHaveStyle({ left: "100px" });

      bounds.mockReturnValue(new DOMRect(160, 240, 30, 30));
      act(() => vi.advanceTimersToNextFrame());
      expect(tip).toHaveStyle({ left: "160px" });
    } finally {
      unmount();
    }
  });
});

describe("ModelSpeedGauge outside a window", () => {
  it("rests without a provider, and a report without one does nothing", () => {
    function Lonely(): ReactNode {
      const [speed] = useState(view({}));
      useReportModelSpeed("turn-1", speed);
      return <ModelSpeedGauge />;
    }
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    render(
      <I18nProvider>
        <Lonely />
      </I18nProvider>,
    );
    expect(gauge()).not.toHaveAttribute("data-level");
  });
});
