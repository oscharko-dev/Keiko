import { cleanup, render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityMessage,
  CodingSafeActivityMessageAttachment,
} from "@oscharko-dev/keiko-contracts";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import type { UseCodingWorkbenchSafeActivityResult } from "@/lib/useCodingWorkbenchSafeActivity";
import { Timeline } from "./CodingWorkbenchTimeline";

// 2026-11-29: a prompt sent with images or PDFs names them under the person's message, as the chat
// names its sent files, so the conversation shows what the model was given.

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

function userMessage(
  attachments?: readonly CodingSafeActivityMessageAttachment[],
): CodingSafeActivityMessage {
  return {
    messageId: "message-1",
    role: "user",
    occurredAt: AT,
    segments: [{ kind: "text", text: "What does this screenshot show?", truncated: false }],
    truncated: false,
    ...(attachments === undefined ? {} : { attachments }),
  };
}

function feedOf(message: CodingSafeActivityMessage): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [{ turnId: "turn-1", messages: [message], tools: [], truncated: false }],
    truncated: false,
    droppedEventCount: 0,
  };
}

function Subject({
  attachments,
}: {
  readonly attachments?: readonly CodingSafeActivityMessageAttachment[];
}): React.ReactNode {
  const activity: UseCodingWorkbenchSafeActivityResult = {
    status: "live",
    feed: feedOf(userMessage(attachments)),
    errorCode: null,
    retry: vi.fn(),
    answers: new Map(),
    reasoning: new Map(),
    readReasoning: vi.fn(),
    retryText: vi.fn(),
  };
  return (
    <Timeline
      active={false}
      generating={false}
      events={[]}
      activity={activity}
      questions={IDLE_QUESTIONS}
    />
  );
}

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

describe("CodingWorkbenchTimeline files sent with a message", () => {
  it("names each image and PDF under the person's message and passes the audit", async () => {
    const { container } = render(
      <Subject
        attachments={[
          { name: "screenshot.png", kind: "image" },
          { name: "spec.pdf", kind: "document" },
        ]}
      />,
    );
    const note = screen.getByRole("note", { name: "Sent with this message" });
    expect(
      within(note)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["screenshot.png", "spec.pdf"]);
    expect(screen.getByText("What does this screenshot show?")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("adds nothing to a message sent without files", () => {
    render(<Subject />);
    expect(screen.queryByRole("note", { name: "Sent with this message" })).toBeNull();
  });

  it("says it in German when the interface is German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <Subject attachments={[{ name: "bild.png", kind: "image" }]} />
      </I18nProvider>,
    );
    expect(screen.getByRole("note", { name: "Mit dieser Nachricht gesendet" })).toHaveTextContent(
      "bild.png",
    );
  });
});
