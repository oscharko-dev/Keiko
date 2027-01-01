import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { axe } from "jest-axe";
import { Activity, createRef, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRuntimeStateName } from "@oscharko-dev/keiko-contracts";

import {
  I18nProvider,
  I18N_STORAGE_KEY,
  loadLocaleMessages,
  resetLoadedMessageCatalogs,
} from "@/lib/i18n";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import {
  actions,
  AXE_OPTIONS,
  Harness,
  type ActionMocks,
  type ComposerProps,
  WITH_COMMANDS,
} from "./_composerPromptTestSupport";
import type { ComposerHandle } from "./CodingWorkbenchSections";
import { windowClosePreparation } from "../../windows/chatWindowActivity";
import { useCodingWorkbenchTaskSeed } from "./codingWorkbenchTaskSeed";
import { CodingWorkbenchSlotScope } from "./CodingWorkbenchSlotScope";
import { CodingWorkbenchQuestionsSurface } from "./CodingWorkbenchQuestions";

const reportInteraction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/coding-workbench-interaction", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reportCodingWorkbenchInteraction: reportInteraction,
}));

const RESULT: UseCodingWorkbenchQuestionsResult = {
  status: "ready",
  questions: [
    {
      id: "que_1",
      questions: [{ header: "Style", question: "Which?", custom: true, options: [] }],
    },
  ],
  errorCode: null,
  mutationFailure: null,
  answer: vi.fn(() => Promise.resolve(true)),
  reject: vi.fn(() => Promise.resolve(true)),
  retry: vi.fn(),
};

interface Setup {
  readonly runState?: CodingWorkbenchRuntimeStateName;
  readonly draft?: string;
  readonly overrides?: Partial<ComposerProps>;
}

const composer = (): HTMLTextAreaElement => screen.getByRole("textbox", { name: /./u });
const hint = (): HTMLElement | null =>
  screen.queryByText(/The question you were answering is no longer open/u);

function expectNothingDone(taskActions: ActionMocks): void {
  for (const action of Object.values(taskActions)) expect(action).not.toHaveBeenCalled();
}

// FU-1222-04.14: the composer takes over a half-typed answer. The person still means the answer
// field, so the Enter that ends the answer must not send, pause, queue or start anything.
describe("Enter after a question left while its answer was being typed", () => {
  beforeEach(() => reportInteraction.mockClear());
  afterEach(cleanup);

  async function questionLeavesMidAnswer(
    setup: Setup = {},
  ): Promise<{ readonly user: UserEvent; readonly taskActions: ActionMocks }> {
    const user = userEvent.setup();
    const taskActions = actions();
    const handle = createRef<ComposerHandle>();
    const workbench = (open: boolean): ReactElement => (
      <I18nProvider>
        <section data-state={setup.runState ?? "running"}>
          {open ? (
            <CodingWorkbenchQuestionsSurface
              variant="inline"
              result={RESULT}
              draftTarget={{ runId: undefined, composer: handle }}
            />
          ) : null}
          <Harness
            runState={setup.runState ?? "running"}
            taskActions={taskActions}
            handle={handle}
            initialDraft={setup.draft ?? ""}
            {...(setup.overrides === undefined ? {} : { overrides: setup.overrides })}
          />
        </section>
      </I18nProvider>
    );
    const { rerender } = render(workbench(true));
    await user.type(screen.getByRole("textbox", { name: /Style/u }), "use ");
    rerender(workbench(false));
    expect(composer()).toHaveFocus();
    return { user, taskActions };
  }

  it.each([
    ["Enter", "{Enter}"],
    ["Ctrl+Enter", "{Control>}{Enter}{/Control}"],
    ["Cmd+Enter", "{Meta>}{Enter}{/Meta}"],
  ])("does not steer or queue the rest of the answer on %s", async (_name, keys) => {
    const { user, taskActions } = await questionLeavesMidAnswer();
    await user.keyboard(`2 spaces${keys}`);

    expectNothingDone(taskActions);
    expect(composer()).toHaveValue("use 2 spaces");
  });

  it("does not pause the run when nothing more was typed", async () => {
    const { user, taskActions } = await questionLeavesMidAnswer();
    await user.keyboard("{Enter}");

    expectNothingDone(taskActions);
  });

  it("does not pause a run that takes no message", async () => {
    const { user, taskActions } = await questionLeavesMidAnswer({
      overrides: { promptInputs: undefined },
    });
    await user.keyboard("2 spaces{Enter}");

    expectNothingDone(taskActions);
  });

  it("keeps a saved draft unsent, with the rest of the answer after it", async () => {
    const { user, taskActions } = await questionLeavesMidAnswer({ draft: "Fix the tests. " });
    expect(composer().selectionStart).toBe("Fix the tests. use ".length);
    await user.keyboard("2 spaces{Enter}");

    expectNothingDone(taskActions);
    expect(composer()).toHaveValue("Fix the tests. use 2 spaces");
  });

  it.each<CodingWorkbenchRuntimeStateName>(["paused", "succeeded", "failed", "cancelled"])(
    "sends no follow-up and starts no task once the run is %s",
    async (runState) => {
      const { user, taskActions } = await questionLeavesMidAnswer({ runState });
      await user.keyboard("2 spaces{Enter}");

      expectNothingDone(taskActions);
    },
  );

  it("keeps every custom answer when a multi-question request leaves", async () => {
    const user = userEvent.setup();
    const handle = createRef<ComposerHandle>();
    const taskActions = actions();
    const result = {
      ...RESULT,
      questions: [
        {
          id: "que_multi",
          questions: [
            { header: "Style", question: "Which style?", custom: true, options: [] },
            { header: "Color", question: "Which color?", custom: true, options: [] },
          ],
        },
      ],
    };
    const workbench = (open: boolean): ReactElement => (
      <section>
        {open && (
          <CodingWorkbenchQuestionsSurface
            variant="inline"
            result={result}
            draftTarget={{ runId: undefined, composer: handle }}
          />
        )}
        <Harness
          runState="running"
          taskActions={taskActions}
          initialDraft="Saved. "
          handle={handle}
        />
      </section>
    );
    const { rerender } = render(workbench(true));
    await user.type(screen.getByRole("textbox", { name: /Style/u }), "First answer");
    await user.type(screen.getByRole("textbox", { name: /Color/u }), "Second answer");
    rerender(workbench(false));
    await user.keyboard("{Enter}");

    expectNothingDone(taskActions);
    expect(composer()).toHaveValue("Saved. First answer\n\nSecond answer");
  });

  it("types after a saved draft, not over what was selected in it", async () => {
    const user = userEvent.setup();
    const handle = createRef<ComposerHandle>();
    const workbench = (open: boolean): ReactElement => (
      <section data-state="running">
        <Harness
          runState="running"
          taskActions={actions()}
          initialDraft="Fix the tests. "
          handle={handle}
        />
        {open ? (
          <CodingWorkbenchQuestionsSurface
            variant="inline"
            result={RESULT}
            draftTarget={{ runId: undefined, composer: handle }}
          />
        ) : null}
      </section>
    );
    const { rerender } = render(workbench(false));
    composer().setSelectionRange(0, composer().value.length);
    rerender(workbench(true));
    await user.type(screen.getByRole("textbox", { name: /Style/u }), "use ");
    rerender(workbench(false));
    await user.keyboard("2");

    expect(composer()).toHaveValue("Fix the tests. use 2");
  });

  it("changes nothing in an open list, which would take Enter before the composer", async () => {
    const { user, taskActions } = await questionLeavesMidAnswer({
      runState: "idle",
      overrides: { promptInputs: WITH_COMMANDS },
    });
    await user.keyboard("{Control>}a{/Control}{Backspace}/");
    expect(composer()).toHaveAttribute("aria-controls");
    await user.keyboard("{Enter}");

    expectNothingDone(taskActions);
    expect(composer()).toHaveValue("/");
  });

  it("leaves Shift+Enter and the Enter of an IME composition to the field", async () => {
    const { user } = await questionLeavesMidAnswer();
    await user.keyboard("2{Shift>}{Enter}{/Shift}spaces");
    expect(composer()).toHaveValue("use 2\nspaces");

    const composing = createEvent.keyDown(composer(), { key: "Enter", isComposing: true });
    fireEvent(composer(), composing);
    expect(composing.defaultPrevented).toBe(false);
    expect(hint()).toBeNull();
  });

  it.each<[string, (user: UserEvent) => Promise<void>]>([
    ["clicked into the composer", (user): Promise<void> => user.click(composer())],
    [
      "left the composer and came back",
      (user): Promise<void> => user.keyboard("{Tab}{Shift>}{Tab}{/Shift}"),
    ],
  ])("sends on Enter again once the person %s, and drops the hint", async (_name, act) => {
    const { user, taskActions } = await questionLeavesMidAnswer();
    await user.keyboard("2 spaces{Enter}");
    expect(hint()).toBeVisible();
    await act(user);
    expect(composer()).toHaveFocus();
    expect(hint()).toBeNull();
    await user.keyboard("{Enter}");

    expect(taskActions.onDeliver).toHaveBeenCalledOnce();
    expect(taskActions.onDeliver.mock.calls[0]?.slice(0, 2)).toEqual(["use 2 spaces", "steer"]);
  });

  it("sends with one click on Send now", async () => {
    const { user, taskActions } = await questionLeavesMidAnswer();
    await user.keyboard("2 spaces{Enter}");
    await user.click(screen.getByRole("button", { name: "Send now" }));

    expect(taskActions.onDeliver).toHaveBeenCalledOnce();
    expect(hint()).toBeNull();
  });

  // Another program in front blurs the composer, yet it stays the page's focused element.
  it("still ignores Enter after the person was in another program", async () => {
    const { user, taskActions } = await questionLeavesMidAnswer();
    fireEvent.blur(composer());
    await user.keyboard("2 spaces{Enter}");

    expectNothingDone(taskActions);
    expect(hint()).toBeVisible();
  });

  it("says why Enter did nothing only once it was pressed, and records it once", async () => {
    const { user } = await questionLeavesMidAnswer();
    await user.keyboard("2 spaces");
    expect(hint()).toBeNull();
    await user.keyboard("{Enter}{Enter}");

    expect(screen.getByRole("status")).toBe(hint()?.closest("output"));
    expect(reportInteraction.mock.calls).toEqual([
      [{ interaction: "question-focus-kept" }],
      [{ interaction: "question-enter-ignored" }],
    ]);
    expect(await axe(document.body, AXE_OPTIONS)).toHaveNoViolations();
  });

  it("says it in German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadLocaleMessages("de");
    try {
      const { user } = await questionLeavesMidAnswer();
      await user.keyboard("{Enter}");
      expect(screen.getByText(/Die Frage, die du gerade beantwortet hast/u)).toBeVisible();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });
});

interface QuestionWindowProps {
  readonly save: () => Promise<boolean>;
  readonly legacy?: boolean;
}

function WorkbenchClose({ save, legacy = false }: QuestionWindowProps): null {
  useCodingWorkbenchTaskSeed(
    undefined,
    "",
    vi.fn(),
    undefined,
    "apply",
    undefined,
    legacy
      ? undefined
      : {
          windowId: "coding",
          prepareClose: save,
          isCloseReady: (): boolean => true,
        },
  );
  return null;
}

function OpenQuestion(): ReactElement {
  return (
    <CodingWorkbenchQuestionsSurface
      variant="inline"
      result={RESULT}
      draftTarget={{ runId: undefined, composer: createRef<ComposerHandle>() }}
    />
  );
}

function QuestionWindow(props: QuestionWindowProps): ReactElement {
  return (
    <>
      <WorkbenchClose {...props} />
      <OpenQuestion />
    </>
  );
}

function mountQuestionWindow(save = vi.fn(async () => true)): HTMLInputElement {
  render(
    <I18nProvider>
      <CodingWorkbenchSlotScope slot={0}>
        <QuestionWindow save={save} />
      </CodingWorkbenchSlotScope>
    </I18nProvider>,
  );
  return screen.getByRole("textbox", { name: /Style/u });
}

describe("closing a Workbench during an answer", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });
  it("protects the restored window id without giving it a draft store", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const save = vi.fn(async () => true);
    render(
      <I18nProvider>
        <CodingWorkbenchSlotScope slot={0} windowId="coding-old">
          <QuestionWindow legacy save={save} />
        </CodingWorkbenchSlotScope>
      </I18nProvider>,
    );
    const field = screen.getByRole("textbox", { name: /Style/u });
    fireEvent.change(field, { target: { value: "Local reply" } });
    expect(windowClosePreparation("coding")).toBeUndefined();
    await expect(windowClosePreparation("coding-old")?.prepare?.()).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });
  it("asks before dropping a blurred custom answer and keeps the question on Cancel", async () => {
    const confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const save = vi.fn(async () => true);
    const field = mountQuestionWindow(save);
    const close = windowClosePreparation("coding");
    const user = userEvent.setup();
    await user.type(field, "Unsent words");
    await user.tab();
    expect(close?.isReady?.()).toBe(false);
    expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(false);
    await act(async () => {
      expect(await close?.prepare?.()).toBe(false);
    });
    expect(save).not.toHaveBeenCalled();
    expect(field).toHaveValue("Unsent words");
    expect(field).toHaveFocus();
    expect(reportInteraction).toHaveBeenCalledWith({ interaction: "pending-decision-focused" });
    expect(confirm).toHaveBeenCalledWith("Close this Workbench and discard your unsent answers?");
    await expect(close?.prepare?.()).resolves.toBe(true);
    expect(close?.isReady?.()).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    expect(JSON.stringify(reportInteraction.mock.calls)).not.toContain("Unsent words");
  });

  it("explains a cancelled close next to Send and clears the notice with the answer", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const save = vi.fn(async () => false);
    const field = mountQuestionWindow(save);
    const close = windowClosePreparation("coding");
    const submit = screen.getByRole("button", { name: "Send answer" });
    fireEvent.change(field, { target: { value: "Only this window" } });
    fireEvent.blur(field);
    await act(async () => {
      expect(await close?.prepare?.()).toBe(false);
    });
    const notice = screen.getByText(/before closing this window/u);
    // The shared compact message, in the row of the Send button.
    expect(notice.closest("section")?.parentElement).toBe(submit.parentElement);
    expect(notice.closest("output")).toHaveRole("status");
    expect(field).toHaveValue("Only this window");
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "" } });
    expect(notice).not.toBeInTheDocument();
    await expect(close?.prepare?.()).resolves.toBe(false);
    expect(save).toHaveBeenCalledOnce();
    fireEvent.change(field, { target: { value: "A new answer" } });
    expect(screen.queryByText(/before closing this window/u)).toBeNull();
  });

  it("keeps the answer hold in its own window and releases it on unmount", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const save = vi.fn(async () => true);
    const first = mountQuestionWindow(save);
    fireEvent.change(first, { target: { value: "Only in the first window" } });
    render(
      <I18nProvider>
        <CodingWorkbenchSlotScope slot={1} windowId="coding-old">
          <QuestionWindow legacy save={save} />
        </CodingWorkbenchSlotScope>
      </I18nProvider>,
    );
    await expect(windowClosePreparation("coding-old")?.prepare?.()).resolves.toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(windowClosePreparation("coding")?.isReady?.()).toBe(false);
    expect(first).toHaveValue("Only in the first window");
    cleanup();
    expect(windowClosePreparation("coding")).toBeUndefined();
    expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  // The preview of another task hides the live Workbench, and React then ends its effects.
  it("protects an answer while a task preview hides it, until its question is gone", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const save = vi.fn(async () => true);
    const workbench = (mode: "visible" | "hidden", asked = true): ReactElement => (
      <I18nProvider>
        <CodingWorkbenchSlotScope slot={0}>
          <WorkbenchClose save={save} />
          <Activity mode={mode}>{asked ? <OpenQuestion /> : null}</Activity>
        </CodingWorkbenchSlotScope>
      </I18nProvider>
    );
    const view = render(workbench("visible"));
    const field = screen.getByRole("textbox", { name: /Style/u });
    fireEvent.change(field, { target: { value: "Typed before looking" } });
    view.rerender(workbench("hidden"));

    const close = windowClosePreparation("coding");
    expect(close?.isReady?.()).toBe(false);
    expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(false);
    await act(async () => {
      expect(await close?.prepare?.()).toBe(false);
    });
    expect(confirm).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();

    view.rerender(workbench("visible"));
    expect(screen.getByRole("textbox", { name: /Style/u })).toHaveValue("Typed before looking");
    expect(screen.getByText(/before closing this window/u)).toBeVisible();

    view.rerender(workbench("hidden"));
    view.rerender(workbench("hidden", false));
    await waitFor(() => expect(close?.isReady?.()).toBe(true));
    expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(true);
    await expect(close?.prepare?.()).resolves.toBe(true);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it("blocks a late edit during draft save and stops guarding a cleared field", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const field = mountQuestionWindow();
    const close = windowClosePreparation("coding");
    const saved = close?.prepare?.();
    fireEvent.change(field, { target: { value: "another edit" } });
    await expect(saved).resolves.toBe(true);
    expect(close?.isReady?.()).toBe(false);
    fireEvent.change(field, { target: { value: "" } });
    expect(close?.isReady?.()).toBe(true);
    expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(true);
    await expect(close?.prepare?.()).resolves.toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});
