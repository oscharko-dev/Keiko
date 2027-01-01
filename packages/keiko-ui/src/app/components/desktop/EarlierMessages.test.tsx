import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { useRef, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatMessage } from "@/lib/types";
import {
  conversationTurnWindow,
  useConversationTurnWindow,
  type ConversationTurn,
} from "./conversationTurnWindow";
import { AnnouncerProvider } from "./context/AnnouncerContext";
import { EarlierMessages, HiddenTurns } from "./EarlierMessages";

function turn(index: number): ConversationTurn {
  return {
    id: `q${String(index)}`,
    user: { id: `q${String(index)}`, role: "user" } as ChatMessage,
    responses: [{ id: `a${String(index)}`, role: "assistant" } as ChatMessage],
  };
}
const turns = (from: number, to: number): readonly ConversationTurn[] =>
  Array.from({ length: to - from }, (_, index) => turn(from + index));

// The observers of the mounted spacers; a test reports "in view" for one, as a scroll would.
const observers = new Set<{
  readonly target: Element;
  readonly root: Element | Document | null | undefined;
  readonly notify: () => void;
}>();

class FakeIntersectionObserver {
  private entry: (typeof observers extends Set<infer Entry> ? Entry : never) | undefined;
  public constructor(
    private readonly callback: IntersectionObserverCallback,
    private readonly options?: IntersectionObserverInit,
  ) {}
  public observe(target: Element): void {
    this.entry = {
      target,
      root: this.options?.root,
      notify: (): void => this.report(true),
    };
    observers.add(this.entry);
    // A real observer reports the state it found, also when that is "not in view".
    this.report(false);
  }
  private report(isIntersecting: boolean): void {
    const entry = { isIntersecting } as IntersectionObserverEntry;
    this.callback([entry], this as unknown as IntersectionObserver);
  }
  public disconnect(): void {
    if (this.entry !== undefined) observers.delete(this.entry);
  }
}

function scrollTo(position: "before" | "after"): void {
  const observer = [...observers].find(
    ({ target }) => target.getAttribute("data-position") === position,
  );
  if (observer === undefined) throw new TypeError(`no ${position} spacer is mounted`);
  act(() => {
    observer.notify();
  });
}

beforeEach(() => {
  observers.clear();
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** The transcript as Chat composes it, over a conversation of `total` turns served 100 at a time. */
function Transcript({
  total,
  loaded = 100,
  focused = null,
  onLoad,
}: {
  readonly total: number;
  readonly loaded?: number;
  readonly focused?: string | null;
  /** Answers false for a read that failed: the session reported it and showed nothing. */
  readonly onLoad?: () => boolean;
}): ReactNode {
  const [from, setFrom] = useState(total - loaded);
  const thread = useRef<HTMLDivElement>(null);
  const state = useConversationTurnWindow(turns(from, total), focused, thread);
  const load = async (beforeInsert?: () => void): Promise<void> => {
    const read = onLoad?.() ?? true;
    await Promise.resolve();
    if (!read) return;
    beforeInsert?.();
    setFrom((value) => Math.max(0, value - 100));
  };
  return (
    // As in Chat: a scrollable region the keyboard can reach (WCAG 2.1.1).
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <div role="log" aria-label="Conversation" tabIndex={0}>
      <div ref={thread}>
        {state.window.beforeCount > 0 ? (
          <HiddenTurns position="before" count={state.window.beforeCount} onReach={state.reveal} />
        ) : null}
        {state.window.beforeCount === 0 && from > 0 ? (
          <EarlierMessages load={load} beforeInsert={state.holdRows} />
        ) : null}
        {state.window.turns.map((entry) => (
          <p key={entry.id} data-chat-question-id={entry.id}>
            {entry.id}
          </p>
        ))}
        {state.window.afterCount > 0 ? (
          <HiddenTurns position="after" count={state.window.afterCount} onReach={state.reveal} />
        ) : null}
      </div>
    </div>
  );
}

describe("reaching the start of a long conversation", () => {
  it("renders hidden turns as soon as the reader scrolls to them", () => {
    render(<Transcript total={300} loaded={300} />);
    expect(screen.queryByText("q219")).toBeNull();
    expect([...observers].map(({ root }) => root)).toEqual([screen.getByRole("log")]);
    scrollTo("before");
    expect(screen.getByText("q219")).toBeInTheDocument();
    expect(screen.getByText("q299")).toBeInTheDocument();
    scrollTo("before");
    scrollTo("before");
    expect(screen.getByText("q0")).toBeInTheDocument();
    expect([...observers]).toEqual([]);
  });

  it("loads page after page by keyboard, keeps the rows in view and ends at the first", async () => {
    render(<Transcript total={250} />);
    const log = screen.getByRole("log");
    screen.getByRole("button", { name: "Show earlier messages" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    expect(screen.getByRole("button", { name: "Loading earlier messages…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await waitFor(() => expect(observers.size).toBe(1));
    // The rows the reader was looking at stay rendered; the new ones wait in front of them.
    expect(screen.getByText("q150")).toBeInTheDocument();
    scrollTo("before");
    scrollTo("before");
    expect(screen.getByText("q50")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    await waitFor(() => expect(observers.size).toBe(1));
    expect(log).toHaveFocus();
    scrollTo("before");
    expect(screen.getByText("q0")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(log).toBeInTheDocument();
  });

  it("hands the focus to the transcript when the button leaves with the first message", async () => {
    render(<Transcript total={110} />);
    const button = screen.getByRole("button", { name: "Show earlier messages" });
    button.focus();
    fireEvent.click(button);
    expect(await screen.findByText("q0")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("log")).toHaveFocus());
  });

  // FU-1222-12.13: nothing was spoken once the rows had arrived.
  it("says that earlier messages arrived, and nothing after a read that failed", async () => {
    const onLoad = vi.fn(() => false);
    render(
      <AnnouncerProvider>
        <Transcript total={110} onLoad={onLoad} />
      </AnnouncerProvider>,
    );
    const spoken = screen.getByTestId("app-announcer-polite");
    fireEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    const again = await screen.findByRole("button", { name: "Show earlier messages" });
    expect(spoken).toBeEmptyDOMElement();
    onLoad.mockReturnValue(true);
    fireEvent.click(again);
    expect(await screen.findByText("q0")).toBeInTheDocument();
    expect(spoken).toHaveTextContent("Earlier messages loaded.");
  });

  it("asks once per press, and again after a read that failed", async () => {
    const onLoad = vi.fn(() => false);
    render(<Transcript total={110} onLoad={onLoad} />);
    const button = screen.getByRole("button", { name: "Show earlier messages" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onLoad).toHaveBeenCalledTimes(1);
    await screen.findByRole("button", { name: "Show earlier messages" });
    onLoad.mockReturnValue(true);
    fireEvent.click(button);
    expect(onLoad).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("q0")).toBeInTheDocument();
  });

  it("leaves the focus where the reader has moved it meanwhile", async () => {
    render(
      <>
        <Transcript total={110} />
        <input aria-label="Message" />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    screen.getByRole("textbox").focus();
    expect(await screen.findByText("q0")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveFocus());
  });

  let grown = 0;
  // Every rendered question is 10 px high; a hidden turn counts the same through its spacer.
  function rowNumber(element: Element | null): number | undefined {
    const id = element?.getAttribute("data-chat-question-id");
    return id == null ? undefined : Number(id.slice(1));
  }
  function rowTop(element: Element): number {
    const row = rowNumber(element);
    if (row === undefined) return 0;
    const start = rowNumber(document.querySelector("[data-chat-question-id]")) ?? 0;
    const before = document.querySelector('[data-position="before"]');
    const hidden = Number(before?.getAttribute("data-hidden-turns") ?? 0);
    return (hidden + row - start) * 10 + grown - screen.getByRole("log").scrollTop;
  }

  function measureRows(): void {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const top = rowTop(this);
      return { top, bottom: top + 10 } as DOMRect;
    });
  }

  it("restores the scroll position before paint and stays silent while rows are inserted", async () => {
    measureRows();
    render(<Transcript total={300} />);
    const log = screen.getByRole("log");
    log.scrollTop = 25;
    fireEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    await waitFor(() => expect(observers.size).toBe(1));
    expect(log.scrollTop).toBe(1_025);
    expect(log).toHaveAttribute("aria-live", "off");
    await waitFor(() => expect(log).not.toHaveAttribute("aria-live"));
    vi.restoreAllMocks();
  });

  it("stays silent for one insert right after another, also below the rows in view", async () => {
    measureRows();
    render(<Transcript total={400} loaded={400} focused="q150" />);
    const log = screen.getByRole("log");
    log.scrollTop = 1_605;
    for (const position of ["after", "before", "after", "before"] as const) {
      scrollTo(position);
      expect(log).toHaveAttribute("aria-live", "off");
      // A spacer is as high as the turns it stands for here, so nothing in view may move.
      expect(log.scrollTop).toBe(1_605);
    }
    await waitFor(() => expect(log).not.toHaveAttribute("aria-live"));
    vi.restoreAllMocks();
  });

  it("keeps the rows in view in place when the turns before them turn out higher", () => {
    measureRows();
    render(<Transcript total={300} loaded={300} />);
    const log = screen.getByRole("log");
    log.scrollTop = 2_205;
    const spacerOnly = document.querySelector('[data-position="before"]');
    // The spacer only estimates: here it stood for less than the turns that replace it.
    spacerOnly?.setAttribute("data-hidden-turns", "200");
    log.scrollTop -= 200;
    scrollTo("before");
    expect(log.scrollTop).toBe(2_205);
    vi.restoreAllMocks();
  });

  it("keeps the rows in view when a row takes its real height a frame after the insert", async () => {
    measureRows();
    render(<Transcript total={300} />);
    const log = screen.getByRole("log");
    log.scrollTop = 25;
    fireEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    await waitFor(() => expect(observers.size).toBe(1));
    // The rows above turn out higher than estimated once the browser renders them.
    grown = 30;
    await waitFor(() => expect(log.scrollTop).toBe(1_055));
    // The reader's own scrolling ends the following.
    fireEvent.wheel(log);
    log.scrollTop = 500;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(log.scrollTop).toBe(500);
    grown = 0;
    vi.restoreAllMocks();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<Transcript total={300} />);
    expect((await axe(container)).violations).toEqual([]);
  });
});

describe("the rendered part of a long transcript", () => {
  it("widens around a jump target without dropping what was revealed", () => {
    const all = turns(0, 400);
    const jump = conversationTurnWindow(all, "q20");
    expect([jump.beforeCount, jump.turns.length]).toEqual([12, 80]);
    const wider = conversationTurnWindow(all, "q20", { firstId: "q12", lastId: "q171" });
    expect([wider.beforeCount, wider.afterCount]).toEqual([12, 228]);
  });

  it("finds an answer that joined its question's turn when the page before it arrived", () => {
    // The page began with an answer, so that answer named the first turn until its question came.
    const window = conversationTurnWindow(turns(0, 300), null, { firstId: "a100" });
    expect(window.beforeCount).toBe(100);
  });
});
