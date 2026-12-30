import { act, cleanup, render, screen, within } from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  CHAT_TURN_PAGE_HEADER,
  CHAT_TURN_PAGE_PATH,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { CORRELATION_HEADER } from "@/lib/bff-correlation";
import { resetBrowserStreamCapacityForTests } from "@/lib/browser-stream-capacity";
import { streamDesktopChat } from "@/lib/desktop-chat-stream";
import { I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { ChatPageServer } from "@/test-utils/chat-turn-page-fixture";
import type { ChatModelProgressView } from "../hooks/useChatSession";
import { ModelSpeedGauge } from "./ModelSpeedGauge";
import { ModelSpeedReadingProvider, useReportModelSpeed } from "./ModelSpeedReadingContext";
import { MODEL_SPEED_REST_DELAY_MS } from "./modelSpeedReading";
import { useChatModelProgress } from "./useChatModelProgress";

const modelId = "model-shared";
const turnPath = "/api/desktop/chat/stream";
const server = new ChatPageServer();

function Turn({ id }: { readonly id: string }): ReactNode {
  const [progress, setProgress] = useState<ChatModelProgressView>();
  const [text, setText] = useState("");
  const [final, setFinal] = useState<{ readonly id: string; readonly content: string }>();
  const live = final === undefined;
  const { modelSpeed } = useChatModelProgress({
    live,
    measuring: live,
    chatKey: id,
    messages: [],
    streamingAssistantMessage: undefined,
    progress,
  });
  useReportModelSpeed(id, modelSpeed);
  useEffect(() => {
    const controller = new AbortController();
    const request = { chatId: id, projectPath: "/repo", content: "Question", modelId };
    void streamDesktopChat(
      request,
      controller.signal,
      {
        onModelProgress: setProgress,
        onToken: (token) => setText((previous) => previous + token),
        onDone: ({ chat, messages }) =>
          setFinal({ id: chat.id, content: messages.at(-1)?.content ?? "" }),
        onError: () => setFinal({ id: "failed", content: "" }),
        onCancelled: () => setFinal({ id: "cancelled", content: "" }),
      },
      id,
    );
    return (): void => controller.abort();
  }, [id]);
  return (
    <section aria-label={id}>
      <output data-finished={final?.id} data-streamed={text}>
        {final?.content ?? text}
      </output>
      <ModelSpeedGauge />
    </section>
  );
}

function windowFor(key: string): ReactNode {
  return (
    <ModelSpeedReadingProvider modelKey={modelId}>
      <Turn id={key} />
    </ModelSpeedReadingProvider>
  );
}

function gauge(key: string): HTMLElement {
  const region = screen.getByRole("region", { name: key });
  const result = region.querySelector<HTMLElement>("[data-model-speed]");
  if (result === null) throw new Error("Missing composer gauge");
  return result;
}

function output(key: string): HTMLElement {
  return within(screen.getByRole("region", { name: key })).getByRole("status");
}

async function frame(key: string, event: string, data: unknown): Promise<void> {
  const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  await act(async () => {
    server.frame("mux", { key, text });
    if (event === "done") server.frame("mux-end", { key });
  });
}

async function finish(key: string, content: string): Promise<void> {
  const assistant = { id: key + "-reply", role: "assistant", chatId: key, content, timestamp: 1 };
  await frame(key, "done", { chat: { id: key }, messages: [assistant] });
  expect(output(key)).toHaveAttribute("data-finished", key);
  expect(output(key)).toHaveAttribute("data-streamed", content);
  expect(output(key).textContent).toBe(content);
}

function head(key: string): void {
  server.frame("mux-head", { key, status: 200, headers: { "content-type": "text/event-stream" } });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetBrowserStreamCapacityForTests();
});

it("keeps same-model answers and gauges separate when one reader joins late", async () => {
  await Promise.all([loadLocaleMessages("en"), loadOptionalWidgetMessages("en")]);
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  vi.stubGlobal("fetch", server.fetch);
  // The page can carry both replies while one POST still waits for its admission receipt.
  const admit = server.turnAnswer;
  let releaseReader: () => void = () => undefined;
  const delayed = new Promise<void>((resolve) => {
    releaseReader = resolve;
  });
  server.turnAnswer = async (sent): Promise<Response> => {
    if (sent.headers.get(CORRELATION_HEADER) === "chat-late") await delayed;
    return admit(sent);
  };
  render(
    <I18nProvider>
      {windowFor("chat-fast")}
      {windowFor("chat-late")}
    </I18nProvider>,
  );
  await vi.waitFor(() => expect(server.of(turnPath)).toHaveLength(2));
  expect(server.of(CHAT_TURN_PAGE_PATH)).toHaveLength(1);
  const page = server.of(CHAT_TURN_PAGE_PATH)[0]?.headers.get(CHAT_TURN_PAGE_HEADER);
  expect(page).toBeTruthy();
  for (const turn of server.of(turnPath)) {
    expect(turn.headers.get(CHAT_TURN_PAGE_HEADER)).toBe(page);
  }

  head("chat-fast");
  head("chat-late");
  await frame("chat-late", "token", { text: "Grü" });
  await frame("chat-fast", "token", { text: "Quick" });
  expect(output("chat-fast").textContent).toBe("Quick");
  expect(output("chat-late")).toBeEmptyDOMElement();
  await act(async () => releaseReader());
  expect(output("chat-late").textContent).toBe("Grü");
  expect(gauge("chat-late")).not.toHaveAttribute("data-level");

  for (let count = 0; count <= 6; count += 1) {
    act(() => vi.advanceTimersByTime(500));
    await frame("chat-fast", "model-progress", { step: 1, chars: count * 160 });
    await frame("chat-late", "model-progress", { step: 1, chars: count * 4 });
  }
  expect(gauge("chat-fast")).toHaveAttribute("data-level", "fast");
  expect(gauge("chat-late")).toHaveAttribute("data-level", "slow");
  // The first has already ended when its peer receives the remaining answer and late metadata.
  await frame("chat-fast", "token", { text: " reply" });
  await finish("chat-fast", "Quick reply");
  act(() => vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS));
  expect(gauge("chat-fast")).not.toHaveAttribute("data-level");
  expect(gauge("chat-late")).toHaveAttribute("data-level", "slow");
  await frame("chat-late", "model-progress", { step: 1, chars: 36 });
  await frame("chat-late", "token", { text: "ße" });
  expect(gauge("chat-fast")).not.toHaveAttribute("data-level");
  expect(gauge("chat-late")).toHaveAttribute("data-level", "slow");
  await finish("chat-late", "Grüße");
  expect(output("chat-fast").textContent).toBe("Quick reply");
  expect(gauge("chat-fast")).not.toHaveAttribute("data-level");
  act(() => vi.advanceTimersByTime(MODEL_SPEED_REST_DELAY_MS));
  expect(gauge("chat-late")).not.toHaveAttribute("data-level");
});
