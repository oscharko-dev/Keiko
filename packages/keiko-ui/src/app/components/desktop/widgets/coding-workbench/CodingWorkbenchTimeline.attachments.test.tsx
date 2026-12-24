import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityMessage,
  CodingSafeActivityMessageAttachment,
} from "@oscharko-dev/keiko-contracts";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import type { UseCodingWorkbenchSafeActivityResult } from "@/lib/useCodingWorkbenchSafeActivity";
import { Timeline } from "./CodingWorkbenchTimeline";
import { attachedName } from "./workbenchTextName";

const readPicture = vi.hoisted(() => vi.fn());
const reportNotDrawn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/codingWorkbenchSentPicture", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportSentPictureNotDrawn: reportNotDrawn,
}));
vi.mock("@/lib/coding-app-session-channel-api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCodingAppSessionSentPicture: readPicture,
}));

// A prompt sent with files shows them under the person's message, as the Chat does: pictures as
// pictures, documents as cards (design-system/files.html#history).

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
    // Read pictures are kept by message, so each message has its own id.
    messageId: `message-${attachments?.[0]?.name ?? "bare"}`,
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

const PICTURE = {
  schemaVersion: "1" as const,
  runId: "run-1",
  messageId: "message-screenshot.png",
  index: 0,
  mime: "image/png" as const,
  base64: "iVBORw0KGgo=",
};

describe("CodingWorkbenchTimeline files sent with a message", () => {
  beforeEach(() => {
    readPicture.mockReset().mockResolvedValue({ schemaVersion: "1", picture: null });
  });

  it("shows each picture and a card for each document, and passes the audit", async () => {
    readPicture.mockResolvedValue({ schemaVersion: "1", picture: PICTURE });
    const { container } = render(
      <Subject
        attachments={[
          { name: "screenshot.png", kind: "image" },
          { name: "spec.pdf.txt", kind: "document" },
        ]}
      />,
    );
    const list = screen.getByRole("group", { name: "Sent with this message" });
    const picture = await within(list).findByRole("button", { name: "Open screenshot.png large" });
    expect(picture.querySelector("img")).toHaveAttribute(
      "src",
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(readPicture).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
      messageId: "message-screenshot.png",
      index: 0,
    });
    // The reader sent the PDF's text; the person attached a PDF.
    expect(within(list).getByText("spec.pdf")).toBeInTheDocument();
    expect(within(list).getByText("PDF document")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("shows a person's own text file by its own name, whatever it was made from", () => {
    render(
      <Subject
        attachments={[
          { name: "export.pdf.txt.txt", kind: "document" },
          { name: "notes.txt", kind: "document" },
        ]}
      />,
    );
    expect(screen.getByText("export.pdf.txt")).toBeInTheDocument();
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
  });

  it("says calmly that a picture is no longer there", async () => {
    render(<Subject attachments={[{ name: "gone.png", kind: "image" }]} />);
    expect(await screen.findByText("Preview no longer available")).toBeInTheDocument();
    expect(screen.getByText("gone.png")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /gone\.png/u })).toBeNull();
  });

  it("reports a picture it read and the browser cannot draw", async () => {
    readPicture.mockResolvedValue({ schemaVersion: "1", picture: PICTURE });
    render(<Subject attachments={[{ name: "broken.png", kind: "image" }]} />);
    const picture = await screen.findByRole("button", { name: "Open broken.png large" });
    fireEvent.error(picture.querySelector("img") ?? picture);
    expect(reportNotDrawn).toHaveBeenCalledExactlyOnceWith("run-1");
  });

  it("adds nothing to a message sent without files", () => {
    render(<Subject />);
    expect(screen.queryByRole("group", { name: "Sent with this message" })).toBeNull();
  });

  it("says it in German when the interface is German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <Subject attachments={[{ name: "bild.png", kind: "image" }]} />
      </I18nProvider>,
    );
    const list = screen.getByRole("group", { name: "Mit dieser Nachricht gesendet" });
    expect(await within(list).findByText("Vorschau nicht mehr verfügbar")).toBeInTheDocument();
  });
});

describe("the name of a sent document", () => {
  it.each([
    ["report.docx.txt", "report.docx"],
    ["rows.csv.txt", "rows.csv"],
    ["notes.txt", "notes.txt"],
    ["server.log.txt", "server.log.txt"],
    [".txt", ".txt"],
    ["spec.pdf", "spec.pdf"],
  ])("shows %s as %s", (sent, shown) => {
    expect(attachedName(sent)).toBe(shown);
  });
});
