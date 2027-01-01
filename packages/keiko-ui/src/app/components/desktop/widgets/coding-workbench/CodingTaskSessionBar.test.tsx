import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "jest-axe";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import type { JiraHumanInputView } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import {
  CodingTaskPreview,
  CodingTaskSessionBar,
  CodingTaskTranscript,
  TRANSCRIPT_WINDOW_MESSAGES,
} from "./CodingTaskSessionBar";
import { CodingWorkbenchProgress } from "./CodingWorkbenchProgress";
import type { ShownRun } from "./codingWorkbenchRestoredRun";
import { TranscriptSearch } from "./CodingWorkbenchTranscriptFind";
import { useCodingTaskSession, type CodingTaskSession } from "./useCodingTaskSession";
import * as historyApi from "@/lib/coding-history-api";
import * as inputApi from "@/lib/jira-human-input-api";

vi.mock("@/lib/coding-history-api", () => ({
  fetchCodingTask: vi.fn(),
  updateCodingTask: vi.fn(),
}));
vi.mock("@/lib/jira-human-input-api", () => ({
  getJiraHumanInput: vi.fn(),
  submitJiraHumanInput: vi.fn(),
  cancelJiraHumanInput: vi.fn(),
}));

function session(): CodingTaskSession {
  return {
    detail: null,
    conversationId: undefined,
    visibleRun: false,
    pending: false,
    error: false,
    handoff: "fresh",
    newTask: vi.fn(async () => undefined),
    finish: vi.fn(async () => undefined),
    retry: vi.fn(),
    fork: null,
    beginFork: vi.fn(),
    cancelFork: vi.fn(),
    forkTargets: [],
    continueIn: vi.fn(() => Promise.resolve()),
  };
}

type HistoryMessage = NonNullable<CodingTaskSession["detail"]>["messages"][number];

function historyMessage(id: string, runId: string | undefined, text: string): HistoryMessage {
  return {
    id,
    chatId: "task-7",
    role: "user",
    content: text,
    timestamp: Date.parse("2026-10-06T10:00:00.000Z"),
    runId,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  };
}

function sessionWith(messages: readonly HistoryMessage[], truncated = false): CodingTaskSession {
  return {
    ...session(),
    detail: {
      task: {
        id: "task-7",
        title: "Repair the parser",
        projectPath: "/repo",
        modelId: "gemma-4-31b-it",
        branch: "issue/7",
        workspaceId: "workspace-1",
        taskId: "task-1",
        status: "active",
        createdAt: 1,
        updatedAt: 2,
      },
      messages,
      truncated,
    },
  };
}

function liveTaskSnapshot(revision: number): CodingWorkbenchRuntimeSnapshot {
  return {
    schemaVersion: "1",
    state: "running",
    revision,
    updatedAt: "2026-11-08T10:00:00.000Z",
    runId: "run-7",
    conversationId: "task-7",
  };
}

function LiveTaskTranscript({
  snapshot,
}: {
  readonly snapshot: CodingWorkbenchRuntimeSnapshot;
}): ReactNode {
  const current = useCodingTaskSession({
    snapshot,
    active: true,
    workspace: null,
    root: "/repo",
    selection: undefined,
  });
  return (
    <CodingTaskTranscript
      session={current}
      shownRun={{ runId: "run-7", carriedMessageIds: new Set(["native-input"]) }}
    />
  );
}

function inputMessage(
  view: JiraHumanInputView,
  turnState: HistoryMessage["turnState"],
): HistoryMessage {
  return {
    ...historyMessage("native-input", "run-7", "Request already shown in the live feed"),
    turnState,
    toolTranscript: {
      schemaVersion: 1,
      exchanges: [
        {
          call: {
            id: "mcp-private-input",
            name: "jira_login",
            arguments: { expectedActorKey: "synthetic-actor" },
          },
          humanInput: view,
        },
      ],
    },
  };
}

describe.each(["en", "de"] as const)("pending native Coding input in %s", (locale) => {
  const password = locale === "de" ? "Passwort" : "Password";
  const submit = locale === "de" ? "Geschützt übermitteln" : "Provide securely";
  beforeEach(async () => {
    vi.clearAllMocks();
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
  });
  afterEach(() => localStorage.removeItem(I18N_STORAGE_KEY));

  function pendingInput(): JiraHumanInputView {
    return {
      requestId: `jhi_${"b".repeat(64)}`,
      revision: "12345678-1234-4123-8123-123456789abc",
      purpose: "login",
      state: "awaiting-input",
      expiresAt: Date.now() + 60_000,
      fields: ["password"],
      optionalFields: [],
      review: {
        jiraBaseUrl: "https://jira.example.invalid/context",
        actorUserKey: "synthetic-actor",
        actorUsername: "synthetic-operator",
        targetKind: "user",
        targetUserKey: "synthetic-actor",
        targetUsername: "synthetic-operator",
      },
    };
  }

  it("shows a read-only transcript without opening the task's live input", async () => {
    const detail = sessionWith([inputMessage(pendingInput(), "pending")]).detail;
    if (detail === null) throw new TypeError("Missing task fixture");
    const { container } = render(
      <I18nProvider>
        <CodingTaskPreview
          detail={detail}
          onClose={vi.fn()}
          onHistory={vi.fn()}
          retry={vi.fn()}
          pending={false}
          error={false}
        />
      </I18nProvider>,
    );
    expect(screen.getByText(locale === "de" ? /schreibgeschützt/iu : /read-only/iu)).toBeVisible();
    expect(screen.getByText("Request already shown in the live feed")).toBeVisible();
    expect(
      screen.getByRole("button", { name: locale === "de" ? "Erneut versuchen" : "Try again" }),
    ).toBeEnabled();
    expect(screen.queryByLabelText(password)).toBeNull();
    expect(screen.queryByRole("button", { name: submit })).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
    expect(inputApi.getJiraHumanInput).not.toHaveBeenCalled();
    expect(inputApi.submitJiraHumanInput).not.toHaveBeenCalled();
  });

  it("loads a same-run revision and renders the real protected form, including after remount", async () => {
    const view = pendingInput();
    const empty = sessionWith([]).detail;
    const pending = sessionWith([inputMessage(view, "pending")]).detail;
    if (empty === null || pending === null) throw new TypeError("Missing task fixture");
    vi.mocked(historyApi.fetchCodingTask).mockResolvedValueOnce(empty).mockResolvedValue(pending);
    vi.mocked(inputApi.getJiraHumanInput).mockResolvedValue(view);
    vi.mocked(inputApi.submitJiraHumanInput).mockResolvedValue({ ...view, state: "ready" });
    const first = render(
      <I18nProvider>
        <LiveTaskTranscript snapshot={liveTaskSnapshot(1)} />
      </I18nProvider>,
    );
    await waitFor(() => expect(historyApi.fetchCodingTask).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText(password)).toBeNull();
    first.rerender(
      <I18nProvider>
        <LiveTaskTranscript snapshot={liveTaskSnapshot(2)} />
      </I18nProvider>,
    );
    await waitFor(() => expect(screen.getByLabelText(password)).toBeEnabled());
    expect(historyApi.fetchCodingTask).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Request already shown in the live feed")).toBeNull();
    first.rerender(
      <I18nProvider>
        <LiveTaskTranscript snapshot={liveTaskSnapshot(2)} />
      </I18nProvider>,
    );
    expect(historyApi.fetchCodingTask).toHaveBeenCalledTimes(2);
    expect(await axe(first.container)).toHaveNoViolations();
    first.unmount();
    const restored = render(
      <I18nProvider>
        <LiveTaskTranscript snapshot={liveTaskSnapshot(2)} />
      </I18nProvider>,
    );
    await waitFor(() => expect(screen.getByLabelText(password)).toBeEnabled());
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(password), "synthetic-human-entry");
    await user.click(screen.getByRole("button", { name: submit }));
    await waitFor(() => expect(screen.queryByLabelText(password)).toBeNull());
    expect(inputApi.submitJiraHumanInput).toHaveBeenCalledExactlyOnceWith(view.requestId, {
      expectedRevision: view.revision,
      values: { password: "synthetic-human-entry" },
    });
    expect(restored.container.textContent).not.toContain("synthetic-human-entry");
    expect(JSON.stringify(localStorage)).not.toContain("synthetic-human-entry");
  });

  it.each([undefined, "completed", "failed", "cancelled"] as const)(
    "does not infer pending input from a saved view with turnState %s",
    async (turnState) => {
      const view: JiraHumanInputView = {
        requestId: `jhi_${"c".repeat(64)}`,
        revision: "12345678-1234-4123-8123-123456789abc",
        purpose: "login",
        state: "awaiting-input",
        expiresAt: Date.now() + 60_000,
        fields: ["password"],
        optionalFields: [],
        review: {
          jiraBaseUrl: "https://jira.example.invalid/context",
          actorUserKey: "synthetic-actor",
          actorUsername: "synthetic-operator",
          targetKind: "user",
          targetUserKey: "synthetic-actor",
          targetUsername: "synthetic-operator",
        },
      };
      vi.mocked(inputApi.getJiraHumanInput).mockResolvedValue(view);
      render(
        <I18nProvider>
          <CodingTaskTranscript
            session={sessionWith([inputMessage(view, turnState)])}
            shownRun={undefined}
          />
        </I18nProvider>,
      );
      await waitFor(() => expect(inputApi.getJiraHumanInput).toHaveBeenCalled());
      expect(screen.queryByLabelText(password)).toBeNull();
      expect(screen.queryByRole("button", { name: submit })).toBeNull();
      expect(inputApi.submitJiraHumanInput).not.toHaveBeenCalled();
    },
  );
});

// #3876 review: the transcript hid every message of the shown run, so a message the timeline's feed
// could not carry was shown in neither place. It now hides only what the timeline carries.
describe("CodingTaskTranscript", () => {
  const messages = [
    historyMessage("m-1", "run-6", "Earlier request"),
    historyMessage("m-2", "run-7", "First prompt of the run"),
    historyMessage("m-3", "run-7", "Answer the feed carries"),
    historyMessage("m-4", "run-7", "Answer without text"),
    historyMessage("m-5", undefined, "Loose message"),
  ];
  const overflowOnly: ShownRun = { runId: "run-7", carriedMessageIds: new Set(["m-3", "m-4"]) };

  it("shows every message when the timeline shows no run", () => {
    render(<CodingTaskTranscript session={sessionWith(messages)} shownRun={undefined} />);
    const transcript = screen.getByRole("region", { name: "Previous conversation" });
    for (const text of [
      "Earlier request",
      "First prompt of the run",
      "Answer the feed carries",
      "Answer without text",
      "Loose message",
    ]) {
      expect(transcript).toHaveTextContent(text);
    }
  });

  it("loads an earlier stored page and forks using the original user message id", async () => {
    const recent = sessionWith([historyMessage("m-201", undefined, "Latest request")], true);
    if (recent.detail === null) throw new Error("Missing recent transcript.");
    const earlier = historyMessage("m-1", undefined, "First request");
    vi.mocked(historyApi.fetchCodingTask).mockResolvedValueOnce({
      task: recent.detail.task,
      messages: [earlier],
      truncated: false,
    });
    const onFork = vi.fn();
    render(
      <CodingTaskTranscript
        session={{ ...recent, detail: { ...recent.detail, before: "m-201" } }}
        shownRun={undefined}
        onFork={onFork}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    const first = await screen.findByText("First request");
    const message = first.closest("article");
    if (message === null) throw new Error("Missing earlier message card.");
    fireEvent.click(within(message).getByRole("button", { name: "Fork from here" }));
    expect(onFork).toHaveBeenCalledExactlyOnceWith(earlier);
    expect(historyApi.fetchCodingTask).toHaveBeenCalledWith(
      "task-7",
      undefined,
      "m-201",
      expect.any(AbortSignal),
    );
  });

  it("searches an earlier page with the current query when the read settles", async () => {
    const recent = sessionWith([historyMessage("m-201", undefined, "Latest request")], true);
    if (recent.detail === null) throw new Error("Missing recent transcript.");
    const saved = { ...recent, detail: { ...recent.detail, before: "m-201" } };
    vi.mocked(historyApi.fetchCodingTask).mockResolvedValueOnce({
      task: recent.detail.task,
      messages: [
        historyMessage("m-1", undefined, "Repair the parser"),
        historyMessage("m-2", undefined, "Repair the formatter"),
      ],
      truncated: false,
    });
    const transcript = (search: string): ReactNode => (
      <TranscriptSearch search={search}>
        <CodingTaskTranscript session={saved} shownRun={undefined} />
      </TranscriptSearch>
    );

    const view = render(transcript("parser"));
    expect(screen.queryByText("Repair the parser")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    view.rerender(transcript("formatter"));
    expect(await screen.findByText("Repair the formatter")).toBeVisible();
    expect(screen.queryByText("Repair the parser")).toBeNull();
    expect(screen.queryByText("Latest request")).toBeNull();
  });

  it("keeps earlier rows and focus when the newest page's cursor moves", async () => {
    const m201 = historyMessage("m-201", "run-7", "Original newest request");
    const current = sessionWith([m201], true);
    if (current.detail === null) throw new Error("Missing current task.");
    vi.mocked(historyApi.fetchCodingTask).mockResolvedValueOnce({
      task: current.detail.task,
      messages: [historyMessage("m-1", "run-7", "Earlier saved request")],
      truncated: false,
    });
    const { rerender } = render(
      <CodingTaskTranscript
        session={{ ...current, detail: { ...current.detail, before: m201.id } }}
        shownRun={{ runId: "run-7", carriedMessageIds: new Set([m201.id]) }}
        onFork={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    const article = (await screen.findByText("Earlier saved request")).closest("article");
    if (article === null) throw new Error("Missing earlier article.");
    const fork = within(article).getByRole("button", { name: "Fork from here" });
    fork.focus();
    const m202 = historyMessage("m-202", "run-7", "Appended request");
    rerender(
      <CodingTaskTranscript
        session={{
          ...current,
          detail: {
            ...current.detail,
            before: m202.id,
            messages: [m201, m202],
          },
        }}
        shownRun={undefined}
        onFork={vi.fn()}
      />,
    );
    expect(fork).toHaveFocus();
    expect(screen.getAllByText("Original newest request")).toHaveLength(1);
    expect(screen.getByText("Appended request")).toBeVisible();
  });

  it("uses the page anchor to insert a missing range whose timestamps tie", async () => {
    const make = (id: string, timestamp: number): HistoryMessage => ({
      ...historyMessage(id, undefined, `Saved turn ${id}`),
      timestamp,
    });
    const initial = sessionWith([make("C", 3), make("D", 4)], true);
    if (initial.detail === null) throw new Error("Missing current task.");
    const task = initial.detail.task;
    vi.mocked(historyApi.fetchCodingTask)
      .mockResolvedValueOnce({ task, messages: [make("A", 1), make("B", 2)], truncated: false })
      .mockResolvedValueOnce({
        task,
        messages: [make("E", 4), make("F", 5)],
        before: "E",
        truncated: true,
      });

    const { rerender } = render(
      <CodingTaskTranscript
        session={{ ...initial, detail: { ...initial.detail, before: "C" } }}
        shownRun={undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    await screen.findByText("Saved turn A");
    rerender(
      <CodingTaskTranscript
        session={{
          ...initial,
          detail: {
            task,
            messages: [make("G", 6), make("H", 7)],
            before: "G",
            truncated: true,
          },
        }}
        shownRun={undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    await screen.findByText("Saved turn F");
    expect(
      screen
        .getAllByText(/Saved turn /u)
        .map((part) => part.textContent?.at(-1))
        .join(""),
    ).toBe("ABCDEFGH");
  });

  it("shows the shown run's overflow, every other run's messages, and nothing else of the run", () => {
    render(<CodingTaskTranscript session={sessionWith(messages)} shownRun={overflowOnly} />);
    const transcript = screen.getByRole("region", { name: "Previous conversation" });
    expect(transcript).toHaveTextContent("Earlier request");
    expect(transcript).toHaveTextContent("First prompt of the run");
    expect(transcript).toHaveTextContent("Loose message");
    expect(transcript).not.toHaveTextContent("Answer the feed carries");
    expect(transcript).not.toHaveTextContent("Answer without text");
  });

  it("labels a scheduled-continuation message with the scheduled label, not as the user", () => {
    const scheduled: HistoryMessage = {
      ...historyMessage("m-s", undefined, "Wake-up prompt"),
      taskType: "scheduled-continuation",
    };
    render(
      <CodingTaskTranscript
        session={sessionWith([scheduled, historyMessage("m-u", undefined, "Typed by a person")])}
        shownRun={undefined}
      />,
    );
    const transcript = screen.getByRole("region", { name: "Previous conversation" });
    expect(within(transcript).getAllByText("Scheduled continuation")).toHaveLength(1);
    expect(within(transcript).getAllByText("You")).toHaveLength(1);
  });

  // #4491: a turn Keiko dispatched itself is a collapsed note labelled as Keiko's, never the person's
  // message, and it offers no fork.
  it("labels a Keiko continuation as Keiko's collapsed note, not as the user", () => {
    const keiko: HistoryMessage = {
      ...historyMessage("m-k", undefined, "Rerun the failed check."),
      taskType: "keiko-continuation",
    };
    const { container } = render(
      <CodingTaskTranscript
        session={sessionWith([keiko, historyMessage("m-u", undefined, "Typed by a person")])}
        shownRun={undefined}
        onFork={vi.fn()}
      />,
    );
    const transcript = screen.getByRole("region", { name: "Previous conversation" });
    expect(within(transcript).getAllByText("You")).toHaveLength(1);
    const note = container.querySelector("[data-origin='keiko']");
    expect(note?.querySelector("summary")).toHaveTextContent("Keiko");
    expect(note?.querySelector("details")).not.toHaveAttribute("open");
    expect(note?.querySelector("button")).toBeNull();
  });

  it("opens Keiko's note while a search lists it", () => {
    const keiko: HistoryMessage = {
      ...historyMessage("m-k", undefined, "Rerun the failed check."),
      taskType: "keiko-continuation",
    };
    const searched = (search: string): ReactNode => (
      <TranscriptSearch search={search}>
        <CodingTaskTranscript session={sessionWith([keiko])} shownRun={undefined} />
      </TranscriptSearch>
    );
    const view = render(searched("failed"));
    expect(view.container.querySelector("details")).toHaveAttribute("open");
    view.rerender(searched(""));
    expect(view.container.querySelector("details")).not.toHaveAttribute("open");
  });

  it("shows nothing of a run whose feed carries the whole conversation, other runs excepted", () => {
    const wholeRun: ShownRun = {
      runId: "run-7",
      carriedMessageIds: new Set(["m-2", "m-3", "m-4"]),
    };
    render(<CodingTaskTranscript session={sessionWith(messages)} shownRun={wholeRun} />);
    const transcript = screen.getByRole("region", { name: "Previous conversation" });
    expect(transcript).toHaveTextContent("Earlier request");
    expect(transcript).not.toHaveTextContent("First prompt of the run");
  });

  // Stability audit item 9: a task of up to 200 long messages mounted all of them at once.
  describe("with a long task", () => {
    const many = Array.from({ length: 130 }, (_, index) =>
      historyMessage(`m-${String(index + 1)}`, undefined, `Message number ${String(index + 1)}`),
    );

    it("mounts only the newest window and reveals earlier messages on request", () => {
      render(<CodingTaskTranscript session={sessionWith(many)} shownRun={undefined} />);
      const transcript = screen.getByRole("region", { name: "Previous conversation" });

      expect(transcript.querySelectorAll("article")).toHaveLength(TRANSCRIPT_WINDOW_MESSAGES);
      expect(transcript).toHaveTextContent("Message number 130");
      expect(transcript).not.toHaveTextContent("Message number 1 ");
      const more = screen.getByRole("button", { name: "Show earlier messages (90 hidden)" });

      fireEvent.click(more);

      expect(transcript.querySelectorAll("article")).toHaveLength(2 * TRANSCRIPT_WINDOW_MESSAGES);
      fireEvent.click(screen.getByRole("button", { name: "Show earlier messages (50 hidden)" }));
      fireEvent.click(screen.getByRole("button", { name: "Show earlier messages (10 hidden)" }));
      expect(transcript.querySelectorAll("article")).toHaveLength(130);
      expect(screen.queryByRole("button", { name: /Show earlier messages/u })).toBeNull();
    });

    it("offers nothing to reveal for a task that fits one window", () => {
      render(<CodingTaskTranscript session={sessionWith(many.slice(0, 5))} shownRun={undefined} />);
      expect(screen.queryByRole("button", { name: /Show earlier messages/u })).toBeNull();
    });
  });

  it("renders no region when the timeline carries every message, and says history was cut", () => {
    const own = [historyMessage("m-2", "run-7", "First prompt of the run")];
    const wholeRun: ShownRun = {
      runId: "run-7",
      carriedMessageIds: new Set(["m-2", "m-3", "m-4"]),
    };
    const { container, rerender } = render(
      <CodingTaskTranscript session={sessionWith(own)} shownRun={wholeRun} />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(<CodingTaskTranscript session={sessionWith(messages, true)} shownRun={wholeRun} />);
    expect(screen.getByText("Only the most recent saved messages are shown.")).toBeVisible();
  });
});

function savedJiraResult(
  id: string,
  name: string,
  mutationOutcome: ChatToolExchange["mutationOutcome"],
  data: CatalogJsonObject,
): ChatToolExchange {
  return {
    call: { id, name, arguments: {} },
    ...(mutationOutcome === undefined ? {} : { mutationOutcome }),
    result: {
      schemaVersion: 1,
      invocationId: id,
      toolRef: null,
      projectionDigest: null,
      effectStarted: mutationOutcome !== undefined && mutationOutcome !== "rejected",
      metrics: { inputBytes: 10, outputBytes: 10, resultCount: 1, durationMs: 20 },
      status: "completed",
      reason: "none",
      page: { truncated: false, reason: "none", cursor: null },
      data,
    },
  };
}

function jiraHistoryMessage(): HistoryMessage {
  return {
    ...historyMessage("jira-turn", "run-7", "The live feed already carries this request"),
    toolTranscript: {
      schemaVersion: 1,
      exchanges: [
        savedJiraResult("created", "jira_create", "succeeded", {
          outcome: "succeeded",
          issueId: "10001",
          issueKey: "SYN-1",
          summary: "Saved Jira issue",
          browseUrl: "https://jira.example.invalid/context/browse/SYN-1",
        }),
        savedJiraResult("invalid", "jira_comment", "rejected", {
          outcome: "rejected",
          reason: "field-validation",
          fieldErrors: [
            { fieldId: "body", fieldName: "Comment", message: "A reviewed comment is required." },
          ],
          guidance: "Private model guidance is not a result card",
        }),
        // The journal remains authoritative over an optimistic or stale result payload.
        savedJiraResult("unknown", "jira_set_app_monitoring", "unknown", {
          outcome: "succeeded",
          monitoringEnabled: false,
        }),
        savedJiraResult("unconfirmed", "jira_edit", "succeeded-unconfirmed", {
          outcome: "succeeded-unconfirmed",
          reason: "unavailable",
          issueId: "10002",
          issueKey: "SYN-2",
          browseUrl: "https://jira.example.invalid/context/browse/SYN-2",
        }),
      ],
    },
  };
}

describe.each(["en", "de"] as const)("stored Coding Jira results in %s", (locale) => {
  const wholeRun: ShownRun = {
    runId: "run-7",
    carriedMessageIds: new Set(["jira-turn", "read-turn", "unsafe-turn"]),
  };
  const labels =
    locale === "en"
      ? {
          transcript: "Previous conversation",
          you: "You",
          confirmed: "Jira change confirmed",
          rejected: "Jira action rejected",
          unknown: "Jira outcome unknown",
          unconfirmed: "Jira accepted the change; confirmation incomplete",
          requested: "Requested target: disabled",
          observed: "Confirmed state: disabled",
        }
      : {
          transcript: "Bisheriger Verlauf",
          you: "Du",
          confirmed: "Jira-Änderung bestätigt",
          rejected: "Jira-Aktion abgelehnt",
          unknown: "Ausgang der Jira-Aktion unbekannt",
          unconfirmed: "Jira hat die Änderung angenommen; Bestätigung unvollständig",
          requested: "Angeforderter Zielzustand: deaktiviert",
          observed: "Bestätigter Zustand: deaktiviert",
        };
  beforeEach(async () => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
  });
  afterEach(() => localStorage.removeItem(I18N_STORAGE_KEY));

  it("keeps result cards when the live timeline already carries the user text", async () => {
    const onFork = vi.fn();
    const { container } = render(
      <I18nProvider>
        <CodingTaskTranscript
          session={sessionWith([jiraHistoryMessage()])}
          shownRun={wholeRun}
          onFork={onFork}
        />
      </I18nProvider>,
    );
    const transcript = screen.getByRole("region", { name: labels.transcript });
    expect(transcript).not.toHaveTextContent("The live feed already carries this request");
    expect(screen.queryByText(labels.you, { exact: true })).toBeNull();
    for (const status of [labels.confirmed, labels.rejected, labels.unknown, labels.unconfirmed])
      expect(screen.getByText(status)).toBeVisible();
    expect(screen.getByText("A reviewed comment is required.")).toBeVisible();
    expect(screen.getByText(labels.requested)).toBeVisible();
    expect(screen.queryByText(labels.observed)).toBeNull();
    for (const key of ["SYN-1", "SYN-2"]) {
      const link = screen.getByRole("link", { name: new RegExp(key, "u") });
      expect(link).toHaveAttribute("href", `https://jira.example.invalid/context/browse/${key}`);
      expect(link.closest('article[data-role="user"]')).toBeNull();
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    expect(container.querySelector("pre, button, img")).toBeNull();
    expect(container.textContent).not.toContain("Private model guidance");
    expect(onFork).not.toHaveBeenCalled();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("restores identical receipt cards from saved history without a visible run or replay controls", () => {
    const saved = sessionWith([jiraHistoryMessage()]);
    const detail = JSON.parse(JSON.stringify(saved.detail)) as NonNullable<
      CodingTaskSession["detail"]
    >;
    const show = (): ReturnType<typeof render> =>
      render(
        <I18nProvider>
          <CodingTaskTranscript session={{ ...session(), detail }} shownRun={undefined} />
        </I18nProvider>,
      );
    const first = show();
    const text = first.container.textContent;
    first.unmount();
    const second = show();
    expect(second.container.textContent).toBe(text);
    expect(screen.getAllByText("The live feed already carries this request")).toHaveLength(1);
    const confirmation = screen.getByRole("link", { name: /SYN-1/u });
    expect(confirmation).toBeVisible();
    expect(confirmation.closest('article[data-role="user"]')).toBeNull();
    expect(screen.getByText("A reviewed comment is required.")).toBeVisible();
    expect(second.container.querySelector("pre, button")).toBeNull();
  });

  it("restores report read progress and a partial read page without inventing totals or mutation state", async () => {
    const message: HistoryMessage = {
      ...historyMessage("read-turn", "run-7", "The live feed already carries the reading request"),
      toolTranscript: {
        schemaVersion: 1,
        exchanges: [
          savedJiraResult("report-read", "jira_report", undefined, {
            outcome: "succeeded",
            status: "reading",
            reportId: "11111111-2222-4333-8444-555555555555",
            progress: { issuesRead: 25, pageCount: 2, elapsedMs: 10 },
          }),
          savedJiraResult("version-read", "jira_global_version_page", undefined, {
            outcome: "succeeded",
            startAt: 1,
            nextStartAt: 2,
            items: [{ versionId: "9001", name: "Observed release", released: false }],
          }),
        ],
      },
    };
    const detail = JSON.parse(JSON.stringify(sessionWith([message]).detail)) as NonNullable<
      CodingTaskSession["detail"]
    >;
    const show = (): ReturnType<typeof render> =>
      render(
        <I18nProvider>
          <CodingTaskTranscript session={{ ...session(), detail }} shownRun={wholeRun} />
        </I18nProvider>,
      );
    const first = show();
    const savedText = first.container.textContent;
    first.unmount();
    const { container } = show();
    expect(container.textContent).toBe(savedText);
    expect(
      screen.getByText(
        locale === "en" ? "Reading Jira: 25 issues" : "Jira wird gelesen: 25 Vorgänge",
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        locale === "en"
          ? "Partial Jira result. Some available data is not included."
          : "Jira-Teilergebnis. Nicht alle verfügbaren Daten sind enthalten.",
      ),
    ).toBeVisible();
    expect(container.textContent).toContain("Observed release");
    expect(container.textContent).not.toContain(
      "The live feed already carries the reading request",
    );
    expect(screen.queryByText(labels.confirmed)).toBeNull();
    expect(screen.queryByText(labels.unknown)).toBeNull();
    expect(container.querySelector("pre, button")).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("preserves text for other runs while refusing an unsafe saved receipt link", () => {
    const unsafe: HistoryMessage = {
      ...historyMessage("unsafe-turn", "run-7", "Another already displayed request"),
      toolTranscript: {
        schemaVersion: 1,
        exchanges: [
          savedJiraResult("unsafe", "jira_create", "succeeded", {
            outcome: "succeeded",
            issueId: "10003",
            issueKey: "SYN-3",
            browseUrl: "javascript:alert(1)",
          }),
        ],
      },
    };
    render(
      <I18nProvider>
        <CodingTaskTranscript
          session={sessionWith([historyMessage("earlier", "run-6", "Earlier request"), unsafe])}
          shownRun={wholeRun}
        />
      </I18nProvider>,
    );
    expect(screen.getAllByText("Earlier request")).toHaveLength(1);
    expect(screen.queryByText("Another already displayed request")).toBeNull();
    expect(screen.getByText("SYN-3", { exact: true })).toBeVisible();
    expect(screen.queryByRole("link", { name: /SYN-3/u })).toBeNull();
    expect(document.querySelector("pre, img")).toBeNull();
  });
});

// S03 (#3904): forking is the person's own request, from a settled task or from one of its user
// messages. Nothing offers it while a run is active, and it never changes the task it forks.
function taskAction(name: string | RegExp): HTMLElement {
  const button = screen.getByRole("button", { name: "Task actions" });
  if (button.getAttribute("aria-expanded") !== "true") fireEvent.click(button);
  return screen.getByRole("menuitem", { name });
}

describe("forking from the task chrome", () => {
  it("forks the loaded task as it ended", () => {
    const forked = sessionWith([historyMessage("m-1", "run-6", "Earlier request")]);
    render(<CodingTaskSessionBar session={forked} active={false} onHistory={vi.fn()} />);

    fireEvent.click(taskAction("Fork task"));

    expect(forked.beginFork).toHaveBeenCalledOnce();
    expect(forked.beginFork).toHaveBeenCalledWith();
  });

  it.each([
    ["a run is active", sessionWith([]), true, "run or action has finished"],
    [
      "the task is still loading",
      { ...sessionWith([]), pending: true },
      false,
      "run or action has finished",
    ],
    [
      "a fork is already pending",
      { ...sessionWith([]), fork: { taskId: "task-7", title: "t" } },
      false,
      "next message already starts a fork",
    ],
  ])("cannot fork while %s, and says why", (_name, current, active, why) => {
    render(<CodingTaskSessionBar session={current} active={active} onHistory={vi.fn()} />);

    expect(taskAction(/^Fork task/u)).toHaveAttribute("aria-disabled", "true");
    expect(taskAction(/^Fork task/u)).toHaveTextContent(why);
  });

  // #3903 AC4: a workspace provisioned from the task's own is offered for the task to continue in.
  it("offers each workspace provisioned from the task's own to continue the task in", () => {
    const target = { workspaceId: "workspace-2", name: "feature-x" };
    const offered = { ...sessionWith([]), forkTargets: [target] };
    const { rerender } = render(
      <CodingTaskSessionBar session={offered} active={false} onHistory={vi.fn()} />,
    );

    fireEvent.click(taskAction("Continue in “feature-x”"));

    expect(offered.continueIn).toHaveBeenCalledWith(target);
    rerender(<CodingTaskSessionBar session={offered} active onHistory={vi.fn()} />);
    expect(taskAction(/^Continue in “feature-x”/u)).toHaveAttribute("aria-disabled", "true");
  });

  // #3904 AC4: an imported task's implicit fork does not hold continuing it in another workspace.
  it("keeps continuing an imported task elsewhere open beside its implicit fork", () => {
    const target = { workspaceId: "workspace-2", name: "feature-x" };
    const imported = {
      ...sessionWith([]),
      fork: { taskId: "task-7", title: "t", implicit: true as const },
      forkTargets: [target],
    };
    const { rerender } = render(
      <CodingTaskSessionBar session={imported} active={false} onHistory={vi.fn()} />,
    );

    expect(taskAction(/^Fork task/u)).toHaveAttribute("aria-disabled", "true");
    expect(taskAction("Continue in “feature-x”")).not.toHaveAttribute("aria-disabled");
    const requested = { ...imported, fork: { taskId: "task-7", title: "t" } };
    rerender(<CodingTaskSessionBar session={requested} active={false} onHistory={vi.fn()} />);
    expect(taskAction(/^Continue in “feature-x”/u)).toHaveAttribute("aria-disabled", "true");
  });

  // A completed task opened from Coding History is complete already; New task still leaves it.
  it("offers no Complete task for a completed task on display", () => {
    const open = sessionWith([]);
    const detail = open.detail as NonNullable<CodingTaskSession["detail"]>;
    const done = {
      ...open,
      detail: { ...detail, task: { ...detail.task, status: "completed" as const } },
    };
    const { rerender } = render(
      <CodingTaskSessionBar session={open} active={false} onHistory={vi.fn()} />,
    );
    expect(taskAction("Complete task")).not.toHaveAttribute("aria-disabled");

    rerender(<CodingTaskSessionBar session={done} active={false} onHistory={vi.fn()} />);

    expect(screen.queryByRole("menuitem", { name: "Complete task" })).toBeNull();
    expect(screen.getByRole("button", { name: "New task" })).toBeEnabled();
    expect(taskAction("Fork task")).not.toHaveAttribute("aria-disabled");
  });

  it("offers a fork before each user message, and only to a caller that can fork", () => {
    const assistant = {
      ...historyMessage("m-2", "run-6", "An answer"),
      role: "assistant" as const,
    };
    const current = sessionWith([historyMessage("m-1", "run-6", "Earlier request"), assistant]);
    const onFork = vi.fn();
    const { rerender } = render(
      <CodingTaskTranscript session={current} shownRun={undefined} onFork={onFork} />,
    );

    const forks = screen.getAllByRole("button", { name: "Fork from here" });
    expect(forks).toHaveLength(1);
    fireEvent.click(forks[0] as HTMLElement);
    expect(onFork).toHaveBeenCalledExactlyOnceWith(current.detail?.messages[0]);

    rerender(<CodingTaskTranscript session={current} shownRun={undefined} />);
    expect(screen.queryByRole("button", { name: "Fork from here" })).toBeNull();
  });
});

describe("quiet coding task chrome", () => {
  it("shows task navigation in the empty Workbench without an idle banner", () => {
    render(
      <>
        <CodingTaskSessionBar session={session()} active={false} onHistory={vi.fn()} />
        <CodingWorkbenchProgress state={undefined} review={false} questions={0} starting={false} />
      </>,
    );
    expect(screen.getByRole("button", { name: "Coding History" })).toHaveTextContent("History");
    expect(screen.getByRole("button", { name: "New task" })).toHaveTextContent("New task");
    expect(screen.getByRole("button", { name: "Changes" })).toBeDisabled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps loading and failure feedback visible without a selected task", () => {
    render(
      <CodingTaskSessionBar
        session={{ ...session(), error: true, pending: true }}
        active={false}
        onHistory={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByText("Loading task…")).toBeVisible();
  });

  // #4586: real work is shown once, by the run status line's working indicator above the composer
  // (CodingWorkbenchRunStatus.test.tsx); this bar keeps only what needs the person.
  it("keeps pending operator decisions visible and leaves real work to the run status line", () => {
    const { container, rerender } = render(
      <CodingWorkbenchProgress state="running" review={false} questions={0} starting={false} />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(
      <CodingWorkbenchProgress
        state="awaiting-approval"
        review={false}
        questions={0}
        starting={false}
      />,
    );
    expect(screen.getByRole("button", { name: "Review now" })).toBeVisible();
  });
});

// #4491: the activated button is disabled or unmounted by the action, so the keyboard focus fell to
// the page. After a success it moves to the composer, where the person types next; after a failure
// it stays on a visible control, because Finish and Try again are still there.
describe("keyboard focus after Complete task and New task", () => {
  function Harness({ fails }: { readonly fails: boolean }): ReactNode {
    const [state, setState] = useState({ pending: false, error: false });
    const base = sessionWith([]);
    const run = async (): Promise<void> => {
      setState({ pending: true, error: false });
      await Promise.resolve();
      setState({ pending: false, error: fails });
    };
    const current = {
      ...base,
      pending: state.pending,
      error: state.error,
      newTask: run,
      finish: run,
      retry: vi.fn(),
    };
    return (
      <>
        <CodingTaskSessionBar session={current} active={false} onHistory={vi.fn()} />
        <textarea id="coding-workbench-task-intent" aria-label="Task" />
      </>
    );
  }

  it.each(["Complete task", "New task"])("moves focus to the composer after %s", async (name) => {
    render(<Harness fails={false} />);
    const button =
      name === "Complete task" ? taskAction(name) : screen.getByRole("button", { name });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Task"));
    });
  });

  it.each([false, true])("keeps a later History focus choice when failure is %s", async (fails) => {
    render(<Harness fails={fails} />);
    const start = screen.getByRole("button", { name: "New task" });
    start.focus();
    fireEvent.click(start);
    const history = screen.getByRole("button", { name: "Coding History" });
    history.focus();
    await act(async () => {
      await Promise.resolve();
    });
    expect(history).toHaveFocus();
  });

  it("does not steal focus for a later pending change after an action that returned early", async () => {
    function EarlyReturn(): ReactNode {
      const [pending, setPending] = useState(false);
      const current = {
        ...sessionWith([]),
        pending,
        newTask: (): Promise<void> => Promise.resolve(),
        finish: (): Promise<void> => Promise.resolve(),
      };
      return (
        <>
          <CodingTaskSessionBar session={current} active={false} onHistory={vi.fn()} />
          <textarea id="coding-workbench-task-intent" aria-label="Task" />
          <button
            type="button"
            onClick={() => {
              setPending(true);
              setTimeout(() => {
                setPending(false);
              }, 0);
            }}
          >
            Unrelated load
          </button>
        </>
      );
    }
    render(<EarlyReturn />);
    fireEvent.click(screen.getByRole("button", { name: "New task" }));
    await act(async () => {
      await Promise.resolve();
    });
    const unrelated = screen.getByRole("button", { name: "Unrelated load" });
    unrelated.focus();
    fireEvent.click(unrelated);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "New task" })).toBeEnabled();
    });
    expect(document.activeElement).not.toBe(screen.getByLabelText("Task"));
  });

  it("keeps focus on a visible control when Complete task failed", async () => {
    render(<Harness fails />);
    fireEvent.click(taskAction("Complete task"));
    const retry = await screen.findByRole("button", { name: "Try again" });
    await waitFor(() => {
      expect(document.activeElement).toBe(retry);
    });
    await waitFor(() => {
      expect(document.activeElement).not.toBe(screen.getByLabelText("Task"));
    });
  });
});

describe("a successful Try again", () => {
  it("hands the keyboard focus to the composer instead of dropping it to the page", async () => {
    function Retrying(): ReactNode {
      const [state, setState] = useState({ pending: false, error: false });
      const current = {
        ...sessionWith([]),
        pending: state.pending,
        error: state.error,
        finish: async (): Promise<void> => {
          setState({ pending: true, error: false });
          await Promise.resolve();
          setState({ pending: false, error: true });
        },
        retry: (): void => {
          setState({ pending: true, error: false });
          void Promise.resolve().then(() => {
            setState({ pending: false, error: false });
          });
        },
      };
      return (
        <>
          <CodingTaskSessionBar session={current} active={false} onHistory={vi.fn()} />
          <textarea id="coding-workbench-task-intent" aria-label="Task" />
        </>
      );
    }
    render(<Retrying />);
    fireEvent.click(taskAction("Complete task"));
    const retry = await screen.findByRole("button", { name: "Try again" });
    await waitFor(() => {
      expect(document.activeElement).toBe(retry);
    });
    fireEvent.click(retry);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Task"));
    });
  });
});

it("accepts New task while an earlier history read is still loading", () => {
  const reading = { ...session(), pending: true };
  render(<CodingTaskSessionBar session={reading} active={false} onHistory={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "New task" }));
  expect(reading.newTask).toHaveBeenCalledOnce();
});

it("accepts New task while the workspace is checking, then shows the wait", () => {
  const onHistory = vi.fn();
  const waiting = session();
  const view = render(
    <CodingTaskSessionBar session={waiting} active={false} onHistory={onHistory} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "New task" }));
  expect(waiting.newTask).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Coding History" })).toBeEnabled();

  view.rerender(
    <CodingTaskSessionBar
      session={{ ...waiting, pending: true, newTaskWaiting: true, newTaskPending: true }}
      active={false}
      onHistory={onHistory}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "New task" }));
  expect(waiting.newTask).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "New task" })).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent(
    "Opening a new task when the checks finish…",
  );
  expect(screen.getByRole("button", { name: "Coding History" })).toBeEnabled();
});

describe("a failed task read", () => {
  it("still offers History and New task and retries the read", () => {
    const onHistory = vi.fn();
    const failed = { ...session(), error: true };
    render(<CodingTaskSessionBar session={failed} active={false} onHistory={onHistory} />);

    expect(screen.getByRole("alert")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Coding History" }));
    expect(onHistory).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "New task" }));
    expect(failed.newTask).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(failed.retry).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menuitem", { name: "Fork task" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Complete task" })).toBeNull();
  });
});

describe("a failed task read without an operation to repeat", () => {
  it("offers no Try again that would do nothing", () => {
    const failed = { ...session(), error: true, retry: undefined };
    render(<CodingTaskSessionBar session={failed} active={false} onHistory={vi.fn()} />);
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "New task" })).toBeEnabled();
  });
});
