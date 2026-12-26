import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityAnswerPage,
  CodingSafeActivityMessage,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_SAFE_ACTIVITY_ANSWER_PAGE_MAX_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TEXT_SEGMENT_CHARS,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";

import { getCodingAppSessionAnswerPage } from "@/lib/coding-app-session-channel-api";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import { useCodingWorkbenchModelTexts } from "@/lib/useCodingWorkbenchAnswers";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import type { UseCodingWorkbenchSafeActivityResult } from "@/lib/useCodingWorkbenchSafeActivity";
import { Timeline } from "./CodingWorkbenchTimeline";
import { TranscriptSearch } from "./CodingWorkbenchTranscriptFind";
import styles from "./CodingWorkbenchWindow.module.css";

vi.mock("@/lib/coding-app-session-channel-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-app-session-channel-api")>();
  return { ...actual, getCodingAppSessionAnswerPage: vi.fn() };
});

const pageRequest = vi.mocked(getCodingAppSessionAnswerPage);
const AT = "2026-07-19T12:00:00.000Z";
const RUN_ID = "run-1";
const MESSAGE_ID = "message-long";

// A Markdown answer far beyond the feed's per-message budget, ending in a line the test can find:
// the owner's defect was a long answer whose end never reached the page.
const LONG_ANSWER = `# Review\n\n${"- **Finding:** the parser keeps every line.\n".repeat(2_800)}\nfinal-line-of-the-answer`;

const IDLE_QUESTIONS: UseCodingWorkbenchQuestionsResult = {
  status: "empty",
  questions: [],
  errorCode: null,
  mutationFailure: null,
  answer: vi.fn(() => Promise.resolve(true)),
  reject: vi.fn(() => Promise.resolve(true)),
  retry: vi.fn(),
};

// The feed message as the projection sends it: a prefix of the answer in its segments and the
// answer's whole length named beside them.
function namedMessage(
  answer: string,
  carried: number,
  truncated = false,
): CodingSafeActivityMessage {
  const prefix = answer.slice(0, carried);
  const segments = [];
  for (let start = 0; start < prefix.length; start += CODING_SAFE_ACTIVITY_MAX_TEXT_SEGMENT_CHARS) {
    const text = prefix.slice(start, start + CODING_SAFE_ACTIVITY_MAX_TEXT_SEGMENT_CHARS);
    segments.push({ kind: "text" as const, text, truncated: false });
  }
  return {
    messageId: MESSAGE_ID,
    role: "assistant",
    occurredAt: AT,
    segments,
    truncated,
    fullAnswer: { length: answer.length, truncated },
  };
}

function feedOf(message: CodingSafeActivityMessage): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: RUN_ID,
    updatedAt: AT,
    turns: [{ turnId: "turn-1", messages: [message], tools: [], truncated: false }],
    truncated: false,
    droppedEventCount: 0,
  };
}

// The server's pages of `answer`, cut where the server cuts them.
function servePages(answer: string, truncated = false): void {
  pageRequest.mockImplementation(({ runId, messageId, offset }) => {
    const page: CodingSafeActivityAnswerPage = {
      schemaVersion: "1",
      runId,
      messageId,
      part: "answer",
      offset,
      text: answer.slice(offset, offset + CODING_SAFE_ACTIVITY_ANSWER_PAGE_MAX_CHARS),
      length: answer.length,
      truncated,
    };
    return Promise.resolve({ schemaVersion: "1", page });
  });
}

// Waits for the page reads themselves rather than for a time budget: a hundred kilobytes of list
// items take longer than any fixed wait to render on a loaded machine. Each act also renders what a
// page brought and lets the next read start.
async function allPagesRead(): Promise<void> {
  let read = 0;
  while (read < pageRequest.mock.results.length) {
    read = pageRequest.mock.results.length;
    await act(async () => {
      await Promise.all(pageRequest.mock.results.map((result) => result.value as unknown));
    });
  }
}

// The Workbench's own wiring: the safe-activity hook reads the answers its feed names.
function LiveTimeline({
  feed,
  generating = false,
}: {
  readonly feed: AvailableCodingSafeActivityFeed;
  readonly generating?: boolean;
}): ReactNode {
  const texts = useCodingWorkbenchModelTexts(feed.runId, feed);
  const activity: UseCodingWorkbenchSafeActivityResult = {
    status: "live",
    feed,
    errorCode: null,
    retry: vi.fn(),
    answers: texts.answers,
    reasoning: texts.reasoning,
    readReasoning: texts.readReasoning,
    retryText: texts.retryText,
  };
  return (
    <Timeline
      active={generating}
      generating={generating}
      events={[]}
      activity={activity}
      questions={IDLE_QUESTIONS}
    />
  );
}

function answerText(container: HTMLElement): string {
  return container.querySelector(`[data-message-role="assistant"] .sm-root`)?.textContent ?? "";
}

function copyButton(): HTMLElement {
  return screen.getByRole("button", { name: "Copy answer" });
}

function foldedAnswerControl(): Promise<HTMLElement> {
  return screen.findByRole("button", { name: /^Show all \(\d+ lines\)$/u });
}

// The copy's own status region, beside its button: the timeline has other status regions.
function copyStatus(): HTMLElement {
  const status = document.querySelector<HTMLElement>('[data-copy="answer"]')?.parentElement;
  const output = status?.querySelector<HTMLElement>("output") ?? null;
  if (output === null) throw new TypeError("expected the copy status region");
  return output;
}

let reports: { message: string; meta: ClientDiagnosticMeta | undefined }[] = [];
let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
let clipboardDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  reports = [];
  setClientDiagnosticWriter((message, meta) => {
    reports.push({ message, meta });
  });
  writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(() => {
  cleanup();
  pageRequest.mockReset();
  resetClientDiagnosticWriter();
  if (clipboardDescriptor === undefined) Reflect.deleteProperty(navigator, "clipboard");
  else Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

// Owner decision "Work-ending limits": a model's final answer is never cut to fit the bounded live
// feed. The feed carries a prefix and names the answer's length; the page reads the rest and shows
// the whole answer, with a truncation mark only for a real cut.
describe("CodingWorkbenchTimeline complete answers", () => {
  it("shows a 100+ KiB answer live, whole, unmarked, read page by page from where it ends", async () => {
    expect(LONG_ANSWER.length).toBeGreaterThan(100 * 1024);
    servePages(LONG_ANSWER);
    const { container } = render(
      <LiveTimeline feed={feedOf(namedMessage(LONG_ANSWER, 16_000))} generating />,
    );

    await allPagesRead();
    expect(answerText(container)).toContain("final-line-of-the-answer");
    expect(container.querySelector(`.${styles.truncationMark}`)).toBeNull();
    expect(screen.queryByText("Loading the rest…")).not.toBeInTheDocument();
    // Reading starts where the feed's part ends and goes on page by page, never twice.
    const offsets = pageRequest.mock.calls.map(([request]) => request.offset);
    expect(offsets.at(-1)).toBeLessThan(LONG_ANSWER.length);
    for (const [index, offset] of offsets.entries()) {
      expect(offset).toBe(16_000 + index * CODING_SAFE_ACTIVITY_ANSWER_PAGE_MAX_CHARS);
    }
  });

  // The same structure as the long answer above, a carried part completed by a read page, at a size
  // the accessibility audit walks in well under a second; on 2,800 list items it took ten.
  it("passes the accessibility audit once the rest of an answer is read", async () => {
    const answer = LONG_ANSWER.slice(0, 2_000).concat("\nfinal-line-of-the-answer");
    servePages(answer);
    const { container } = render(<LiveTimeline feed={feedOf(namedMessage(answer, 600))} />);
    const expand = await foldedAnswerControl();
    expect(expand).toHaveAttribute("aria-expanded", "false");
    expect(answerText(container)).not.toContain("final-line-of-the-answer");
    fireEvent.click(await screen.findByRole("button", { name: "Copy answer" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledExactlyOnceWith(answer);
    });
    fireEvent.click(expand);
    await waitFor(() => {
      expect(answerText(container)).toContain("final-line-of-the-answer");
    });
    expect(screen.getByRole("button", { name: "Show fewer lines" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(pageRequest).toHaveBeenCalled();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says the rest is loading, never that the answer was cut, and offers no copy meanwhile", () => {
    pageRequest.mockImplementation(() => new Promise(() => undefined));
    const { container } = render(<LiveTimeline feed={feedOf(namedMessage(LONG_ANSWER, 16_000))} />);

    expect(answerText(container)).toContain("Finding: the parser keeps every line.");
    expect(screen.getByText("Loading the rest…")).toBeInTheDocument();
    expect(container.querySelector(`.${styles.truncationMark}`)).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy answer" })).toBeNull();
  });

  it("reads on from where the held text ends while a streaming answer grows", async () => {
    const prefix = LONG_ANSWER.slice(0, 40_000);
    const first = `${prefix}\n\nfirst-stream-boundary\n\n`;
    servePages(first);
    const { container, rerender } = render(
      <LiveTimeline feed={feedOf(namedMessage(first, 16_000))} generating />,
    );
    await allPagesRead();
    expect(answerText(container)).toContain("first-stream-boundary");

    const complete = first + LONG_ANSWER.slice(prefix.length);
    servePages(complete);
    rerender(<LiveTimeline feed={feedOf(namedMessage(complete, 16_000))} generating />);
    await allPagesRead();
    expect(answerText(container)).toContain("final-line-of-the-answer");
    const offsets = pageRequest.mock.calls.map(([request]) => request.offset);
    expect(offsets).toContain(first.length);
  });

  it("marks the cut and keeps the carried part when reading the rest fails, body-free", async () => {
    pageRequest.mockRejectedValue(new TypeError("Failed to fetch"));
    const { container } = render(<LiveTimeline feed={feedOf(namedMessage(LONG_ANSWER, 16_000))} />);

    await waitFor(() => {
      expect(container.querySelector(`.${styles.truncationMark}`)).not.toBeNull();
    });
    expect(answerText(container)).toContain("Finding:");
    // A prefix is never copied as if it were the model's whole answer.
    expect(screen.queryByRole("button", { name: "Copy answer" })).toBeNull();
    const report = reports.find(({ message }) => message.includes("rest of a long model text"));
    expect(report?.meta?.errorKind).toBe("unavailable");
    expect(JSON.stringify(report)).not.toContain("parser keeps");
    expect(JSON.stringify(report)).not.toContain(MESSAGE_ID);
  });

  it("marks an answer the server's memory bound cut, once it holds all that was kept", async () => {
    const kept = `${LONG_ANSWER.slice(0, 50_000)}\n\nkept-end`;
    servePages(kept, true);
    const { container } = render(<LiveTimeline feed={feedOf(namedMessage(kept, 16_000, true))} />);

    fireEvent.click(await foldedAnswerControl());
    await waitFor(() => {
      expect(answerText(container)).toContain("kept-end");
    });
    expect(container.querySelectorAll(`.${styles.truncationMark}`)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Copy answer" })).toBeNull();
  });
});

describe("CodingWorkbenchTimeline answer reading edge cases", () => {
  it("marks a cut a newer page reports before the feed does, and offers no copy", async () => {
    const kept = `${LONG_ANSWER.slice(0, 50_000)}\n\nkept-end`;
    servePages(kept, true);
    // The feed still names the answer as whole; only its pages already know the cut.
    const { container } = render(<LiveTimeline feed={feedOf(namedMessage(kept, 16_000))} />);

    fireEvent.click(await foldedAnswerControl());
    await waitFor(() => {
      expect(answerText(container)).toContain("kept-end");
    });
    expect(container.querySelectorAll(`.${styles.truncationMark}`)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Copy answer" })).toBeNull();
  });

  it("marks a reasoning the memory bound cut to nothing without reading a page", () => {
    const message: CodingSafeActivityMessage = {
      messageId: MESSAGE_ID,
      role: "assistant",
      occurredAt: AT,
      segments: [{ kind: "text", text: "The answer.", truncated: false }],
      truncated: false,
      fullReasoning: { length: 0, truncated: true },
    };
    const { container } = render(<LiveTimeline feed={feedOf(message)} />);
    const block = container.querySelector(`.${styles.cmpReasoning}`);
    expect(block).not.toBeNull();
    expect(block?.querySelector(`.${styles.truncationMark}`)).not.toBeNull();
    expect(pageRequest).not.toHaveBeenCalled();
  });

  it("marks the cut when the server no longer has the answer", async () => {
    pageRequest.mockResolvedValue({ schemaVersion: "1", page: null });
    const { container } = render(<LiveTimeline feed={feedOf(namedMessage(LONG_ANSWER, 16_000))} />);

    await waitFor(() => {
      expect(container.querySelector(`.${styles.truncationMark}`)).not.toBeNull();
    });
    expect(pageRequest).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Loading the rest…")).not.toBeInTheDocument();
  });

  it("stops reading a run's answers when another run is shown, and reads that run's own", async () => {
    const pending: ((value: Awaited<ReturnType<typeof getCodingAppSessionAnswerPage>>) => void)[] =
      [];
    const signals: AbortSignal[] = [];
    pageRequest.mockImplementation((_request, signal) => {
      if (signal !== undefined) signals.push(signal);
      return new Promise((resolve) => pending.push(resolve));
    });
    const { rerender } = render(<LiveTimeline feed={feedOf(namedMessage(LONG_ANSWER, 16_000))} />);
    await waitFor(() => {
      expect(pageRequest).toHaveBeenCalledTimes(1);
    });

    rerender(
      <LiveTimeline feed={{ ...feedOf(namedMessage(LONG_ANSWER, 16_000)), runId: "run-2" }} />,
    );
    await waitFor(() => {
      expect(pageRequest).toHaveBeenCalledTimes(2);
    });
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(pageRequest.mock.calls[1]?.[0]).toMatchObject({ runId: "run-2", offset: 16_000 });
  });
});

describe("CodingWorkbenchTimeline answer copy", () => {
  const MARKDOWN = "Run the **tests**:\n\n```sh\nnpm test\n```\n\n- [x] done";

  function feedWithAnswer(text: string): AvailableCodingSafeActivityFeed {
    return feedOf({
      messageId: "message-short",
      role: "assistant",
      occurredAt: AT,
      segments: [{ kind: "text", text, truncated: false }],
      truncated: false,
    });
  }

  it("copies the answer's Markdown source, not its rendered text, and confirms it", async () => {
    const { container } = render(<LiveTimeline feed={feedWithAnswer(MARKDOWN)} />);

    fireEvent.click(copyButton());
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied" })).toHaveAttribute(
        "data-state",
        "copied",
      );
    });
    expect(writeText).toHaveBeenCalledWith(MARKDOWN);
    expect(copyStatus()).toHaveTextContent("Copied");
    const report = reports.find(({ message }) => message.includes("answer copied"));
    expect(report?.meta?.answerCopy).toEqual({
      outcome: "copied",
      grounded: false,
      strippedGroupCount: 0,
      keptGroupCount: 0,
    });
    expect(JSON.stringify(report)).not.toContain("npm test");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("copies a 100+ KiB answer whole once it is read", async () => {
    servePages(LONG_ANSWER);
    render(<LiveTimeline feed={feedOf(namedMessage(LONG_ANSWER, 16_000))} />);

    fireEvent.click(await screen.findByRole("button", { name: "Copy answer" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(writeText.mock.calls[0]?.[0]).toBe(LONG_ANSWER);
  });

  it("says when the clipboard refused the copy and records the failure body-free", async () => {
    writeText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    try {
      render(<LiveTimeline feed={feedWithAnswer(MARKDOWN)} />);
      fireEvent.click(copyButton());
      await waitFor(() => {
        expect(copyStatus()).toHaveTextContent("Not copied. Select the text and copy it.");
      });
      expect(copyButton()).toHaveAttribute("data-state", "failed");
      const report = reports.find(({ message }) => message.includes("answer copy failed"));
      expect(report?.meta?.answerCopy?.outcome).toBe("failed");
      expect(report?.meta?.errorKind).toBe("unavailable");
    } finally {
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("offers no copy while the answer still streams, and one per finished answer", () => {
    const { rerender } = render(<LiveTimeline feed={feedWithAnswer(MARKDOWN)} generating />);
    expect(screen.queryByRole("button", { name: "Copy answer" })).toBeNull();

    rerender(<LiveTimeline feed={feedWithAnswer(MARKDOWN)} />);
    expect(screen.getAllByRole("button", { name: "Copy answer" })).toHaveLength(1);
  });

  it("names the copy in German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <LiveTimeline feed={feedWithAnswer(MARKDOWN)} />
      </I18nProvider>,
    );

    const button = screen.getByRole("button", { name: "Antwort kopieren" });
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(copyStatus()).toHaveTextContent("Kopiert");
    });
  });
});

// Review of #4923: an opened answer folded again once its row had left the page and come back, and a
// search listed a folded answer without showing the line it had found.
describe("a long answer the reader opens or searches", () => {
  const LINES = [...Array.from({ length: 60 }, (_, index) => `line ${String(index)}`), "needle"];
  const message: CodingSafeActivityMessage = {
    messageId: MESSAGE_ID,
    role: "assistant",
    occurredAt: AT,
    segments: [{ kind: "text", text: LINES.join("\n\n"), truncated: false }],
    truncated: false,
  };
  const searched = (search: string, shown = message): ReactNode => (
    <TranscriptSearch search={search}>
      <LiveTimeline feed={feedOf(shown)} />
    </TranscriptSearch>
  );

  it("stays open after its row was away", async () => {
    const view = render(searched(""));
    fireEvent.click(await foldedAnswerControl());
    expect(answerText(view.container)).toContain("needle");

    view.rerender(searched("no such text"));
    await waitFor(() => expect(answerText(view.container)).toBe(""));
    view.rerender(searched(""));
    await waitFor(() => expect(answerText(view.container)).toContain("needle"));
    expect(screen.getByRole("button", { name: "Show fewer lines" })).toBeVisible();
  });

  it("shows the whole answer while a search lists it, and folds it again afterwards", async () => {
    const view = render(searched(""));
    await foldedAnswerControl();
    expect(answerText(view.container)).not.toContain("needle");

    view.rerender(searched("NEEDLE"));
    await waitFor(() => expect(answerText(view.container)).toContain("needle"));
    expect(screen.queryByRole("button", { name: /lines/u })).toBeNull();

    view.rerender(searched(""));
    await foldedAnswerControl();
    expect(answerText(view.container)).not.toContain("needle");
  });

  it("opens Keiko's own note while a search lists it", async () => {
    const note: CodingSafeActivityMessage = {
      ...message,
      role: "user",
      origin: "keiko",
      segments: [{ kind: "text", text: "Rerun the failed check.", truncated: false }],
    };
    const view = render(searched("", note));
    const details = (): Element | null =>
      view.container.querySelector('[data-message-origin="keiko"] details');
    expect(details()).not.toHaveAttribute("open");
    view.rerender(searched("failed check", note));
    await waitFor(() => expect(details()).toHaveAttribute("open"));
    view.rerender(searched("", note));
    await waitFor(() => expect(details()).not.toHaveAttribute("open"));
  });
});
