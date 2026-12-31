import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { createRef, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AnnouncerProvider } from "../../context/AnnouncerContext";
import { I18N_STORAGE_KEY, I18nProvider, resetLoadedMessageCatalogs } from "@/lib/i18n";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import {
  CodingWorkbenchQuestions,
  CodingWorkbenchQuestionsSurface,
} from "./CodingWorkbenchQuestions";

const UNCHECKED = {
  en: "Keiko could not check whether this run has a question for you.",
  de: "Keiko konnte nicht prüfen, ob dieser Lauf eine Frage an dich hat.",
} as const;

const questionsHookMock = vi.hoisted(() => vi.fn());
const reportInteraction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/coding-workbench-interaction", () => ({
  reportCodingWorkbenchInteraction: reportInteraction,
}));

vi.mock("@/lib/useCodingWorkbenchQuestions", () => ({
  useCodingWorkbenchQuestions: questionsHookMock,
}));

const requests = [
  {
    id: "que_1",
    questions: [
      {
        header: "Choose one",
        question: "Continue with <img src=x onerror=alert(1)>?",
        options: [
          { label: "Proceed", description: "Continue once" },
          { label: "Stop", description: "Do not continue" },
        ],
      },
      {
        header: "Choose several",
        question: "Which checks should run?",
        multiple: true,
        options: [
          { label: "Unit", description: "Run unit tests" },
          { label: "Lint", description: "Run lint" },
        ],
      },
      {
        header: "Custom response",
        question: "Provide a bounded answer.",
        custom: true,
        options: [],
      },
    ],
  },
] as const;

function hookResult(
  overrides: Partial<UseCodingWorkbenchQuestionsResult> = {},
): UseCodingWorkbenchQuestionsResult {
  return {
    status: "ready",
    questions: requests,
    errorCode: null,
    mutationFailure: null,
    answer: vi.fn(() => Promise.resolve(true)),
    reject: vi.fn(() => Promise.resolve(true)),
    retry: vi.fn(),
    ...overrides,
  };
}

function renderQuestions(result = hookResult()): UseCodingWorkbenchQuestionsResult {
  questionsHookMock.mockReturnValue(result);
  render(
    <CodingWorkbenchQuestions
      runId="run-1"
      revision={3}
      runState="paused"
      runtimeEventSignal={0}
      refreshSnapshot={() => Promise.resolve()}
    />,
  );
  return result;
}

describe("CodingWorkbenchQuestions", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.localStorage.removeItem(I18N_STORAGE_KEY);
    resetLoadedMessageCatalogs();
  });

  it("names the digit that answers each direct choice, not only shows it", () => {
    renderQuestions(
      hookResult({ questions: [{ id: "que_1", questions: [requests[0].questions[0]] }] }),
    );

    expect(screen.getByRole("button", { name: /Proceed/u })).toHaveAttribute(
      "aria-keyshortcuts",
      "1",
    );
    expect(screen.getByRole("button", { name: /Stop/u })).toHaveAttribute("aria-keyshortcuts", "2");
  });

  it("ties the message of an incomplete answer to the questions still open", async () => {
    const user = userEvent.setup();
    const result = renderQuestions();
    const group = (name: string): HTMLElement => screen.getByRole("group", { name });
    await user.click(screen.getByRole("radio", { name: "Proceed" }));
    expect(group("Choose several")).not.toHaveAttribute("aria-invalid");
    await user.click(screen.getByRole("button", { name: "Send answer" }));

    const message = screen.getByRole("alert");
    expect(message).toHaveTextContent("Answer every question before sending.");
    for (const name of ["Choose several", "Custom response"]) {
      expect(group(name)).toHaveAttribute("aria-invalid", "true");
      expect(group(name)).toHaveAccessibleDescription("Answer every question before sending.");
    }
    expect(group("Choose one")).not.toHaveAttribute("aria-invalid");
    expect(group("Choose one")).not.toHaveAttribute("aria-describedby");
    expect(
      await axe(document.body, { rules: { region: { enabled: false } } }),
    ).toHaveNoViolations();
    // The person is taken to the first question to correct.
    expect(within(group("Choose several")).getAllByRole("checkbox")[0]).toHaveFocus();

    await user.click(within(group("Choose several")).getAllByRole("checkbox")[0]!);
    expect(group("Choose several")).not.toHaveAttribute("aria-invalid");
    expect(group("Custom response")).toHaveAttribute("aria-invalid", "true");
    await user.type(within(group("Custom response")).getByRole("textbox"), "Because");
    expect(group("Custom response")).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(result.answer).not.toHaveBeenCalled();
  });

  it("names no digit for a fifth choice, which no number key answers", () => {
    const options = ["One", "Two", "Three", "Four", "Five"].map((label) => ({
      label,
      description: label,
    }));
    const question = { header: "Pick", question: "Which one?", options };
    renderQuestions(hookResult({ questions: [{ id: "que_1", questions: [question] }] }));

    expect(screen.getByRole("button", { name: /Five/u })).not.toHaveAttribute("aria-keyshortcuts");
  });

  // A failed read says nothing about the run: with no question known it is a calm fact with a way to
  // read again, never an alert (FU-1220-11.8).
  it.each([
    ["en", "error", UNCHECKED.en, "Check again"],
    ["en", "offline", UNCHECKED.en, "Check again"],
    ["de", "error", UNCHECKED.de, "Erneut prüfen"],
    ["de", "offline", UNCHECKED.de, "Erneut prüfen"],
  ] as const)(
    "says calmly that no question could be checked: %s, %s",
    async (locale, status, sentence, retryLabel) => {
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      const retry = vi.fn();
      render(
        <I18nProvider>
          <CodingWorkbenchQuestionsSurface
            variant="inline"
            result={hookResult({ status, questions: [], errorCode: "X", retry })}
          />
        </I18nProvider>,
      );

      const notice = await screen.findByText(sentence);
      expect(notice).toHaveAttribute("role", "status");
      expect(notice).toHaveAttribute("data-tone", "neutral");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByRole("heading")).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: retryLabel }));
      expect(retry).toHaveBeenCalledOnce();
    },
  );

  // A question on screen that may be out of date is the person's to know at once.
  it.each([
    ["error", "Questions could not be refreshed."],
    ["offline", "Question service is offline."],
  ] as const)("keeps the alert of a failed refresh beside a known question: %s", (status, text) => {
    render(<CodingWorkbenchQuestionsSurface variant="inline" result={hookResult({ status })} />);

    expect(screen.getByRole("alert")).toHaveTextContent(text);
    expect(screen.getByRole("alert")).toHaveAttribute("data-tone", "danger");
    expect(screen.getByRole("heading", { name: "Runtime needs your input" })).toBeVisible();
  });

  it("submits a single listed choice with its button", async () => {
    const user = userEvent.setup();
    const request = requests[0];
    const result = renderQuestions(
      hookResult({ questions: [{ ...request, questions: [request.questions[0]] }] }),
    );

    const choices = screen.getByRole("group", { name: "Choose one" });
    await user.click(within(choices).getByRole("button", { name: /Proceed/u }));

    expect(result.answer).toHaveBeenCalledExactlyOnceWith("que_1", [["Proceed"]]);
    expect(screen.queryByRole("button", { name: "Send answer" })).not.toBeInTheDocument();
  });

  // Review of #4923: the question took focus mid-word, so the next typed digit answered it.
  describe("a question that arrives while a field has focus", () => {
    const [first] = requests[0].questions;
    const workbench = (
      result: UseCodingWorkbenchQuestionsResult,
      asked: boolean,
      outside?: ReactElement,
    ): ReactElement => (
      <>
        {outside}
        <section data-state="running">
          <textarea id="coding-workbench-task-intent" aria-label="Task" />
          <input aria-label="Find" />
          {asked ? <CodingWorkbenchQuestionsSurface variant="inline" result={result} /> : null}
        </section>
      </>
    );

    it.each(["Task", "Find"])("leaves focus and digits with text typed in %s", async (name) => {
      const user = userEvent.setup();
      const result = hookResult({ questions: [{ id: "que_1", questions: [first] }] });
      const { rerender } = render(workbench(result, false));
      const field = screen.getByRole("textbox", { name });
      await user.type(field, "use ");
      rerender(workbench(result, true));
      await user.keyboard("2 spaces");

      expect(field).toHaveValue("use 2 spaces");
      expect(result.answer).not.toHaveBeenCalled();
    });

    // Monaco's native edit context is a focused div, neither an input nor contenteditable.
    it("leaves focus with an editor in another window", async () => {
      const user = userEvent.setup();
      const result = hookResult({ questions: [{ id: "que_1", questions: [first] }] });
      const editor = <div role="textbox" aria-label="Code" tabIndex={0} />;
      const { rerender } = render(workbench(result, false, editor));
      screen.getByRole("textbox", { name: "Code" }).focus();
      rerender(workbench(result, true, editor));
      await user.keyboard("2");

      expect(screen.getByRole("textbox", { name: "Code" })).toHaveFocus();
      expect(result.answer).not.toHaveBeenCalled();
    });

    it("leaves focus with an editor the person moved to while the answer was sent", async () => {
      const user = userEvent.setup();
      let accept: (accepted: boolean) => void = () => undefined;
      const answer = vi.fn(() => new Promise<boolean>((resolve) => (accept = resolve)));
      const frame = createRef<HTMLHeadingElement>();
      render(
        <>
          <div role="textbox" aria-label="Code" tabIndex={0} />
          <section data-state="running">
            <h2 ref={frame} tabIndex={-1}>
              Activity
            </h2>
            <CodingWorkbenchQuestionsSurface
              variant="inline"
              result={hookResult({ questions: [{ id: "que_1", questions: [first] }], answer })}
              restoreFocusRef={frame}
            />
          </section>
        </>,
      );
      await user.click(screen.getByRole("button", { name: /Proceed/u }));
      act(() => screen.getByRole("textbox", { name: "Code" }).focus());
      await act(async () => accept(true));

      expect(answer).toHaveBeenCalledOnce();
      expect(screen.getByRole("textbox", { name: "Code" })).toHaveFocus();
    });

    // FU-1222-04.15: the accepted answer moved the focus on from the question that had just taken it,
    // so a screen reader was cut off and never read the second question.
    it("leaves focus with the next question the accepted answer brought up", async () => {
      const user = userEvent.setup();
      let accept: (accepted: boolean) => void = () => undefined;
      const answer = vi.fn(() => new Promise<boolean>((resolve) => (accept = resolve)));
      const frame = createRef<HTMLHeadingElement>();
      const second = { ...first, question: "Which branch should be used?" };
      const view = (questions: UseCodingWorkbenchQuestionsResult["questions"]): ReactElement => (
        <section data-state="running">
          <h2 ref={frame} tabIndex={-1}>
            Activity
          </h2>
          <CodingWorkbenchQuestionsSurface
            variant="inline"
            result={hookResult({ questions, answer })}
            restoreFocusRef={frame}
          />
        </section>
      );
      const queued = { id: "que_2", questions: [second] };
      const { rerender } = render(view([{ id: "que_1", questions: [first] }, queued]));
      await user.click(screen.getByRole("button", { name: /Proceed/u }));
      rerender(view([queued]));
      await act(async () => accept(true));

      expect(screen.getByRole("heading", { name: second.question })).toHaveFocus();
    });

    // Review of #4923: an empty search field gave its focus up, and the digit meant for it answered.
    it("leaves focus and digits with an empty field that is not the composer", async () => {
      const user = userEvent.setup();
      const result = hookResult({ questions: [{ id: "que_1", questions: [first] }] });
      const { rerender } = render(workbench(result, false));
      const find = screen.getByRole("textbox", { name: "Find" });
      await user.click(find);
      rerender(workbench(result, true));
      await user.keyboard("2");

      expect(find).toHaveValue("2");
      expect(result.answer).not.toHaveBeenCalled();
    });

    it("takes focus from the empty composer, so a digit answers", async () => {
      const user = userEvent.setup();
      const result = hookResult({ questions: [{ id: "que_1", questions: [first] }] });
      const { rerender } = render(workbench(result, false));
      await user.click(screen.getByRole("textbox", { name: "Task" }));
      rerender(workbench(result, true));
      await user.keyboard("2");

      expect(result.answer).toHaveBeenCalledExactlyOnceWith("que_1", [["Stop"]]);
    });
  });

  // FU-1222-04.14: focus fell to the page with the field, so the next question took it and a digit
  // meant for the first answer decided the second question.
  describe("a question that leaves while the person types its free-text answer", () => {
    const [first, , third] = requests[0].questions;
    const asked = { id: "que_1", questions: [third] };
    const next = { id: "que_2", questions: [first] };
    type Requests = UseCodingWorkbenchQuestionsResult["questions"];
    const workbench = (
      questions: Requests,
      overrides: Partial<UseCodingWorkbenchQuestionsResult> = {},
    ): ReactElement => (
      <>
        <div role="textbox" aria-label="Code" tabIndex={0} />
        <section data-state="running">
          {questions.length > 0 ? (
            <CodingWorkbenchQuestionsSurface
              variant="inline"
              result={hookResult({ questions, ...overrides })}
            />
          ) : null}
          <textarea id="coding-workbench-task-intent" aria-label="Task" />
        </section>
      </>
    );
    const composer = (): HTMLElement => screen.getByRole("textbox", { name: "Task" });
    const answerField = (): HTMLElement =>
      screen.getByLabelText("Custom answer for Custom response");
    const nextHeading = (): HTMLElement => screen.getByRole("heading", { name: first.question });

    it.each<[string, readonly Requests[]]>([
      ["the next one replaces it", [[next]]],
      ["the next one comes later", [[], [next]]],
    ])("keeps the following digits with the composer when %s", async (_name, steps) => {
      const user = userEvent.setup();
      const answer = vi.fn(() => Promise.resolve(true));
      const { rerender } = render(workbench([asked], { answer }));
      await user.type(answerField(), "use ");
      for (const questions of steps) rerender(workbench(questions, { answer }));
      await user.keyboard("2 spaces");

      expect(answer).not.toHaveBeenCalled();
      expect(nextHeading()).toBeVisible();
      expect(composer()).toHaveFocus();
      expect(composer()).toHaveValue("2 spaces");
      expect(reportInteraction).toHaveBeenCalledExactlyOnceWith({
        interaction: "question-focus-kept",
      });
    });

    // A browser takes the focus from a field it disables; a list read again disables this one.
    it("keeps them there when the field was disabled before the question left", async () => {
      const user = userEvent.setup();
      const answer = vi.fn(() => Promise.resolve(true));
      const { rerender } = render(workbench([asked], { answer }));
      await user.type(answerField(), "use ");
      rerender(workbench([asked], { answer, status: "loading" }));
      act(() => answerField().blur());
      rerender(workbench([next], { answer }));
      await user.keyboard("2");

      expect(answer).not.toHaveBeenCalled();
      expect(composer()).toHaveValue("2");
    });

    // Another program in front blurs the field, yet it stays the page's focused element.
    it("keeps them there when the person was in another program meanwhile", async () => {
      const user = userEvent.setup();
      const answer = vi.fn(() => Promise.resolve(true));
      const { rerender } = render(workbench([asked], { answer }));
      await user.type(answerField(), "use ");
      fireEvent.blur(answerField());
      rerender(workbench([], { answer }));
      expect(composer()).toHaveFocus();
      fireEvent.blur(composer());
      rerender(workbench([next], { answer }));
      await user.keyboard("2");

      expect(answer).not.toHaveBeenCalled();
      expect(composer()).toHaveValue("2");
    });

    it("keeps them there when a refused answer was being corrected", async () => {
      const user = userEvent.setup();
      const answer = vi.fn(() => Promise.resolve(false));
      const { rerender } = render(workbench([asked], { answer }));
      await user.type(answerField(), "use{Enter} ");
      rerender(workbench([next], { answer }));
      await user.keyboard("2");

      expect(composer()).toHaveValue("2");
      expect(answer).toHaveBeenCalledOnce();
    });

    it("announces the next queued prompt without interrupting an editor", async () => {
      const queued = (questions: Requests): ReactElement => (
        <AnnouncerProvider>{workbench(questions)}</AnnouncerProvider>
      );
      const { rerender } = render(queued([asked, next]));
      const editor = screen.getByRole("textbox", { name: "Code" });
      editor.focus();
      const announcements = screen.getByTestId("app-announcer-polite");
      expect(announcements).toBeEmptyDOMElement();
      rerender(queued([next]));
      expect(editor).toHaveFocus();
      expect(announcements).toHaveTextContent(first.question);
      const content = announcements.textContent;
      rerender(queued([next]));
      expect(announcements.textContent).toBe(content);
      rerender(queued([{ ...requests[0], id: "que_3" }]));
      expect(announcements).toHaveTextContent(first.question);
      expect(announcements.textContent).not.toBe(content);
      expect(editor).toHaveFocus();
    });

    it("gives the next question focus once the person sent the answer", async () => {
      const user = userEvent.setup();
      const { rerender } = render(workbench([asked]));
      await user.type(answerField(), "use 2{Enter}");
      rerender(workbench([next]));

      expect(nextHeading()).toHaveFocus();
      expect(reportInteraction).not.toHaveBeenCalled();
    });

    it("leaves focus where the person went before the question left", async () => {
      const user = userEvent.setup();
      const { rerender } = render(workbench([asked]));
      await user.type(answerField(), "use ");
      await user.click(screen.getByRole("textbox", { name: "Code" }));
      rerender(workbench([]));

      expect(screen.getByRole("textbox", { name: "Code" })).toHaveFocus();
      expect(reportInteraction).not.toHaveBeenCalled();
    });

    it("leaves focus on the page when the person had left the field", async () => {
      const user = userEvent.setup();
      const { rerender } = render(workbench([asked]));
      await user.type(answerField(), "use ");
      act(() => answerField().blur());
      rerender(workbench([]));

      expect(document.body).toHaveFocus();
    });

    it.each([
      ["typed there and cleared it", "2{Backspace}"],
      ["left it and came back", "{Tab}{Shift>}{Tab}{/Shift}"],
    ])("lets the empty composer give focus up again once the person %s", async (_name, keys) => {
      const user = userEvent.setup();
      const { rerender } = render(workbench([asked]));
      await user.type(answerField(), "use ");
      rerender(workbench([]));
      await user.keyboard(keys);
      expect(composer()).toHaveFocus();
      rerender(workbench([next]));

      expect(nextHeading()).toHaveFocus();
    });
  });

  it("keeps Send for a question that also takes free text", async () => {
    const user = userEvent.setup();
    const [first] = requests[0].questions;
    const result = renderQuestions(
      hookResult({ questions: [{ id: "que_1", questions: [{ ...first, custom: true }] }] }),
    );
    expect(document.querySelector("kbd")).toBeNull();
    screen.getByRole("heading", { name: first.question }).focus();
    await user.keyboard("1");
    expect(result.answer).not.toHaveBeenCalled();

    await user.click(screen.getByRole("radio", { name: /Proceed/u }));
    await user.keyboard("2");
    expect(result.answer).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Send answer" }));
    expect(result.answer).toHaveBeenCalledExactlyOnceWith("que_1", [["Proceed"]]);
  });

  it("renders a labelled section and submits single, multiple, and custom answers", async () => {
    const user = userEvent.setup();
    const result = renderQuestions();

    expect(screen.getByRole("region", { name: "Runtime questions" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Runtime needs your input" })).toHaveFocus(),
    );
    expect(screen.getByText(/<img src=x onerror=alert\(1\)>/u)).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
    await user.click(screen.getByRole("radio", { name: /Proceed/u }));
    await user.click(screen.getByRole("checkbox", { name: /Unit/u }));
    await user.click(screen.getByRole("checkbox", { name: /Lint/u }));
    await user.type(screen.getByLabelText("Custom answer for Custom response"), "Use staging");
    await user.click(screen.getByRole("button", { name: "Send answer" }));

    expect(result.answer).toHaveBeenCalledWith("que_1", [
      ["Proceed"],
      ["Unit", "Lint"],
      ["Use staging"],
    ]);
  });

  it("exposes loading, empty, offline, error, stale, submitting, terminal, and unpaired states", async () => {
    const user = userEvent.setup();
    const cases = [
      ["loading", "Checking for runtime questions…"],
      ["empty", "No pending runtime questions."],
      ["offline", UNCHECKED.en],
      ["error", UNCHECKED.en],
      ["stale", "Question state changed. Check again to continue."],
      ["terminal", "The coding run has ended."],
      // #2478: the honest re-pair state — distinct from "empty", and not retryable in place
      // because only a fresh launcher pairing can restore the session.
      [
        "unpaired",
        "This browser is not connected, so the question cannot be shown. Choose Connect browser to continue.",
      ],
    ] as const;

    for (const [status, label] of cases) {
      const retry = vi.fn();
      renderQuestions(hookResult({ status, questions: [], retry }));
      expect(screen.getByText(label)).toBeInTheDocument();
      if (status === "offline" || status === "error" || status === "stale") {
        await user.click(screen.getByRole("button", { name: "Check again" }));
        expect(retry).toHaveBeenCalledOnce();
      } else {
        expect(screen.queryByRole("button", { name: "Check again" })).not.toBeInTheDocument();
      }
      cleanup();
    }

    renderQuestions(hookResult({ status: "submitting" }));
    expect(screen.getByRole("button", { name: "Send answer" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject question" })).toBeDisabled();
  });

  // Audit item 6: a failed re-list keeps the question on screen (the hook retains it), so the form
  // and the answer typed into it survive, beside the failure sentence and the retry action.
  it("keeps the typed answer when a failed re-list leaves the same question on screen", async () => {
    const user = userEvent.setup();
    questionsHookMock.mockReturnValue(hookResult());
    const surface = (): ReactElement => (
      <CodingWorkbenchQuestions
        runId="run-1"
        revision={3}
        runState="paused"
        runtimeEventSignal={0}
        refreshSnapshot={() => Promise.resolve()}
      />
    );
    const mounted = render(surface());
    await user.type(screen.getByLabelText("Custom answer for Custom response"), "half an answ");

    questionsHookMock.mockReturnValue(hookResult({ status: "offline", errorCode: "X" }));
    mounted.rerender(surface());

    expect(screen.getByLabelText("Custom answer for Custom response")).toHaveValue("half an answ");
    expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
  });

  // F-09a regression: a refused answer/reject rendered the LISTING sentence ("Questions could not
  // be refreshed."), never the machine error code or the correlation id the transport carried, and
  // the question form was disabled because `busy` was derived from `status !== "ready"` — so the
  // operator was told the wrong thing had failed and could not retry the right one.
  it("names the refused answer with its code and support id and keeps the question submittable", async () => {
    const user = userEvent.setup();
    const result = renderQuestions(
      hookResult({
        status: "error",
        mutationFailure: {
          action: "answer",
          code: "CODING_RUNTIME_QUESTION_REJECTED",
          correlationId: "ui-correlation-11",
        },
      }),
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "Your answer was not accepted (CODING_RUNTIME_QUESTION_REJECTED). The question is still open — send it again. Support id: ui-correlation-11.",
    );
    expect(alert).not.toHaveTextContent("Questions could not be refreshed.");
    expect(screen.getByRole("button", { name: "Send answer" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Reject question" })).toBeEnabled();

    await user.click(screen.getByRole("radio", { name: /Proceed/u }));
    await user.click(screen.getByRole("checkbox", { name: /Unit/u }));
    await user.type(screen.getByLabelText("Custom answer for Custom response"), "Use staging");
    await user.click(screen.getByRole("button", { name: "Send answer" }));
    expect(result.answer).toHaveBeenCalledWith("que_1", [["Proceed"], ["Unit"], ["Use staging"]]);
  });

  it("attributes a refused rejection to the reject action and omits an absent support id", () => {
    renderQuestions(
      hookResult({
        status: "stale",
        mutationFailure: { action: "reject", code: "CODING_RUNTIME_QUESTION_REVISION" },
      }),
    );

    const alert = screen.getByRole("status");
    expect(alert).toHaveTextContent(
      "Rejecting the question was not accepted (CODING_RUNTIME_QUESTION_REVISION). The question is still open — try again.",
    );
    expect(alert).not.toHaveTextContent("Support id");
    expect(alert).not.toHaveTextContent("Question state changed.");
    // The question itself is still on screen — the only surface that can retry the rejection.
    expect(screen.getByRole("heading", { name: "Runtime needs your input" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject question" })).toBeEnabled();
  });

  it("explains how to correct an answer whose shape the runtime rejected", () => {
    renderQuestions(
      hookResult({
        status: "stale",
        mutationFailure: {
          action: "answer",
          code: "CODING_RUNTIME_QUESTION_ANSWER_REJECTED",
        },
      }),
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "Choose from the listed options for every question. Enter free text only when a Custom option is available. The question is still open (CODING_RUNTIME_QUESTION_ANSWER_REJECTED).",
    );
  });

  it("supports explicit rejection and has no serious or critical axe violations", async () => {
    const user = userEvent.setup();
    const result = renderQuestions();
    await user.click(screen.getByRole("button", { name: "Reject question" }));
    expect(result.reject).toHaveBeenCalledWith("que_1");

    const report = await axe(document.body);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });
});
