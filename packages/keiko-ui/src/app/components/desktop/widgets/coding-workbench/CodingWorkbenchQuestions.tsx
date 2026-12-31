"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type Dispatch,
  type FocusEvent,
  type SubmitEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  CodingWorkbenchRuntimeQuestion,
  CodingWorkbenchRuntimeQuestionRequest,
  CodingWorkbenchRuntimeStateName,
} from "@oscharko-dev/keiko-contracts";
import { CODING_WORKBENCH_RUNTIME_QUESTION_TEXT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-questions";

import {
  useCodingWorkbenchQuestions,
  type CodingWorkbenchQuestionMutationFailure,
  type CodingWorkbenchQuestionsStatus,
  type UseCodingWorkbenchQuestionsResult,
} from "@/lib/useCodingWorkbenchQuestions";
import { PanelTitle } from "./CodingWorkbenchPanelTitle";
import { useOptionalAnnouncer } from "../../context/AnnouncerContext";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import { isTextInputTarget } from "../../interactionGuards";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { useTranslate } from "@/lib/i18n";
import { usePendingAnswers } from "./CodingWorkbenchSlotScope";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import type { ComposerHandle } from "./CodingWorkbenchSections";
import { holdEnter } from "./codingWorkbenchEnterHold";
import { actionFailureAlert, cx } from "./codingWorkbenchLabels";
import { activateDecisionKey } from "./CodingWorkbenchFrameActions";
import styles from "./CodingWorkbenchWindow.module.css";

const WaitingIcon = Icons.alert;

const TERMINAL_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
]);

export function CodingWorkbenchQuestions({
  runId,
  revision,
  runState,
  runtimeEventSignal,
  refreshSnapshot,
}: {
  readonly runId: string | undefined;
  readonly revision: number | undefined;
  readonly runState: CodingWorkbenchRuntimeStateName | undefined;
  readonly runtimeEventSignal: number;
  readonly refreshSnapshot: () => Promise<void>;
}): ReactNode {
  const terminal = runId !== undefined && TERMINAL_STATES.has(runState ?? "idle");
  const result = useCodingWorkbenchQuestions({
    runId,
    revision,
    runState,
    runtimeEventSignal,
    refreshSnapshot,
  });
  if (runId === undefined && !terminal) return null;
  return <CodingWorkbenchQuestionsSurface result={result} variant="standalone" />;
}

interface QuestionDraftTarget {
  readonly runId: string | undefined;
  readonly composer: RefObject<ComposerHandle | null>;
}

export interface CodingWorkbenchQuestionsSurfaceProps {
  readonly result: UseCodingWorkbenchQuestionsResult;
  readonly variant: "standalone" | "inline";
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  readonly draftTarget?: QuestionDraftTarget | undefined;
}

/**
 * Whether a question, or the frame once it is answered, may take focus. The number keys answer at
 * once, so focus never moves out of a field the person is writing in, nor out of another window: an
 * editor or terminal there does not always look like a text field. Only the composer gives it up
 * while it is empty: an empty search or name field is one the person just went to. A composer that
 * just took over a half-typed answer keeps it, because the next key still belongs to that answer.
 */
function mayTakeFocus(target: HTMLElement, composerId: string): boolean {
  const focused = document.activeElement;
  if (focused === null || focused === document.body) return true;
  if (target.closest("section[data-state]")?.contains(focused) !== true) return false;
  if (!isTextInputTarget(focused)) return true;
  return (
    focused.id === composerId &&
    focused instanceof HTMLTextAreaElement &&
    focused.value === "" &&
    !takenOverComposers.has(focused)
  );
}

/**
 * Composers that took over typing from a question that left, until the first input or until the
 * person leaves. Another program in front blurs a field too, but it stays the active element.
 */
const takenOverComposers = new WeakSet<EventTarget>();

function releaseComposer({ currentTarget, type }: Event): void {
  if (currentTarget === null || (type === "blur" && document.activeElement === currentTarget))
    return;
  takenOverComposers.delete(currentTarget);
  currentTarget.removeEventListener("input", releaseComposer);
  currentTarget.removeEventListener("blur", releaseComposer);
}

interface AnswerTyping {
  readonly onFocus: () => void;
  readonly onBlur: (event: FocusEvent<HTMLInputElement>) => void;
  readonly onTyped: () => void;
  readonly onSent: () => void;
}

/**
 * A question can leave while the person types its answer: another view answered it, or the run
 * ended. The focus then falls to the page, where the next question may take it. This hands it to
 * this Workbench's composer, so the rest of the answer stays text and never decides anything. The
 * composer holds Enter meanwhile, and the text goes after a saved draft, never into or over it.
 */
function useTypingOutlivesQuestion(
  target: QuestionDraftTarget | undefined,
  drafts: RefObject<readonly string[]>,
): AnswerTyping {
  const typing = useRef(false);
  const draftComposer = target?.composer;
  const runId = target?.runId;
  const composerId = useWorkbenchDomId()("coding-workbench-task-intent");
  // This cleanup runs once the form is gone and before the next question looks for the focus.
  useEffect(
    () => (): void => {
      if (!typing.current || document.activeElement !== document.body) return;
      const composer = document.getElementById(composerId);
      if (!(composer instanceof HTMLTextAreaElement)) return;
      if (
        draftComposer !== undefined &&
        draftComposer.current?.keepAnswer(runId, drafts.current.filter(Boolean).join("\n\n")) !==
          true
      )
        return;
      composer.focus({ preventScroll: true });
      composer.setSelectionRange(composer.value.length, composer.value.length);
      holdEnter(composer);
      takenOverComposers.add(composer);
      composer.addEventListener("input", releaseComposer);
      composer.addEventListener("blur", releaseComposer);
      reportCodingWorkbenchInteraction({ interaction: "question-focus-kept" });
    },
    [composerId, draftComposer, drafts, runId],
  );
  return useMemo(() => {
    const type = (): void => {
      typing.current = true;
    };
    const stop = (): void => {
      typing.current = false;
    };
    return {
      onFocus: type,
      onTyped: type,
      onSent: stop,
      // The person did not leave a field that is disabled while questions are read again, nor one
      // that another program in front of the browser blurs.
      onBlur: ({ currentTarget }): void => {
        if (!currentTarget.disabled && document.activeElement !== currentTarget) stop();
      },
    };
  }, []);
}

function canRetryQuestions(status: CodingWorkbenchQuestionsStatus): boolean {
  return status === "offline" || status === "error" || status === "stale";
}

export function CodingWorkbenchQuestionsSurface({
  result,
  variant,
  restoreFocusRef,
  draftTarget,
}: CodingWorkbenchQuestionsSurfaceProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const { announce } = useOptionalAnnouncer();
  const announcedRequestRef = useRef<string | undefined>(undefined);
  const promptId = useWorkbenchDomId()("coding-workbench-question-prompt");
  const firstRequest = result.questions[0];
  const firstRequestId = firstRequest?.id;
  const firstPrompt = firstRequest?.questions[0]?.question;
  const composerId = useWorkbenchDomId()("coding-workbench-task-intent");
  const answer = useFocusRestoringAction(
    result.answer,
    restoreFocusRef,
    composerId,
    announcedRequestRef,
  );
  const reject = useFocusRestoringAction(
    result.reject,
    restoreFocusRef,
    composerId,
    announcedRequestRef,
  );

  useEffect(() => {
    const heading = headingRef.current;
    if (
      heading === null ||
      firstRequestId === undefined ||
      announcedRequestRef.current === firstRequestId
    )
      return;
    announcedRequestRef.current = firstRequestId;
    if (mayTakeFocus(heading, composerId)) heading.focus({ preventScroll: true });
    // The heading is already read on focus. Announce it separately only when focus stayed elsewhere.
    if (document.activeElement !== heading) announce(firstPrompt ?? heading.textContent);
  }, [firstRequestId, firstPrompt, composerId, announce]);

  // F-09a: only work actually in flight disables the form. A refused answer/reject leaves the
  // question open, and re-submitting it is the whole point of keeping it on screen — deriving
  // `busy` from `status !== "ready"` disabled every control the operator needed.
  const busy = result.status === "submitting" || result.status === "loading";
  const showIntro = variant === "standalone";
  return (
    <section
      className={variant === "inline" ? styles.questionInline : styles.card}
      aria-label={t("codingWorkbench.questions.sectionLabel")}
      data-testid="coding-workbench-questions"
      data-question-state={result.status}
    >
      {showIntro ? (
        <>
          <PanelTitle
            eyebrow={t("codingWorkbench.questions.eyebrow")}
            id="coding-workbench-questions-title"
            focusable
          >
            {t("codingWorkbench.questions.title")}
          </PanelTitle>
          <p className={styles.helpText}>{t("codingWorkbench.questions.help")}</p>
        </>
      ) : null}
      <QuestionStatus
        compact={!showIntro}
        status={result.status}
        count={result.questions.length}
        failure={result.mutationFailure}
        t={t}
      />
      {canRetryQuestions(result.status) ? (
        <button className={styles.button} type="button" onClick={result.retry}>
          {t("codingWorkbench.questions.retry")}
        </button>
      ) : null}
      {result.questions.length > 0 ? (
        <div className={styles.questionRequests}>
          {result.questions.slice(0, 1).map((request) => (
            <QuestionRequestForm
              key={request.id}
              request={request}
              busy={busy}
              headingRef={headingRef}
              headingId={promptId}
              onAnswer={answer}
              onReject={reject}
              draftTarget={draftTarget}
              t={t}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

/** Hands the focus back to the frame, unless the next question has taken over meanwhile. */
function useFocusRestoringAction<T extends readonly unknown[]>(
  action: (id: string, ...rest: T) => Promise<boolean>,
  restoreFocusRef: RefObject<HTMLElement | null> | undefined,
  composerId: string,
  shownRequestRef: RefObject<string | undefined>,
): (id: string, ...rest: T) => Promise<boolean> {
  return useCallback(
    async (id: string, ...rest: T): Promise<boolean> => {
      const accepted = await action(id, ...rest);
      if (shownRequestRef.current !== id) return accepted;
      const target = restoreFocusRef?.current ?? null;
      if (accepted && target !== null && mayTakeFocus(target, composerId))
        target.focus({ preventScroll: true });
      return accepted;
    },
    [action, restoreFocusRef, composerId, shownRequestRef],
  );
}

function QuestionStatus({
  compact,
  status,
  count,
  failure,
  t,
}: {
  readonly compact: boolean;
  readonly status: CodingWorkbenchQuestionsStatus;
  readonly count: number;
  readonly failure: CodingWorkbenchQuestionMutationFailure | null;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (compact && status === "ready" && failure === null) return null;
  const tone = statusTone(status, count, failure);
  const alert = tone === "danger";
  const Mark = { warning: Icons.warning, danger: Icons.error, neutral: Icons.clock }[tone];
  return (
    <p
      className={styles.questionStatus}
      role={alert ? "alert" : "status"}
      aria-live={alert ? undefined : "polite"}
      aria-atomic="true"
      data-tone={tone}
      data-question-failure-code={failure?.code}
    >
      <Mark size={16} aria-hidden="true" />
      {questionStatusMessage(status, count, failure, t)}
    </p>
  );
}

// F-09a: a refused answer or reject reported the LISTING failure ("Questions could not be
// refreshed.") — a different action, and a sentence that told the operator to retry the wrong
// thing. The mutation failure owns the sentence whenever there is one, names the action that
// actually failed, and carries the machine code plus the correlation id.
function questionStatusMessage(
  status: CodingWorkbenchQuestionsStatus,
  count: number,
  failure: CodingWorkbenchQuestionMutationFailure | null,
  t: CodingWorkbenchTranslate,
): string {
  if (failure !== null) {
    const rejectedAnswer =
      failure.action === "answer" && failure.code === "CODING_RUNTIME_QUESTION_ANSWER_REJECTED";
    return actionFailureAlert(
      rejectedAnswer
        ? "codingWorkbench.questions.answerRejected"
        : `codingWorkbench.questions.${failure.action}Failed`,
      failure,
      t,
    );
  }
  if (questionsUnchecked(status, count)) return t("codingWorkbench.questions.unchecked");
  return status === "ready"
    ? t("codingWorkbench.questions.ready", { count })
    : t(`codingWorkbench.questions.${status}`);
}

interface QuestionRequestFormProps {
  readonly request: CodingWorkbenchRuntimeQuestionRequest;
  readonly busy: boolean;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly headingId: string;
  readonly onAnswer: (id: string, answers: readonly (readonly string[])[]) => Promise<boolean>;
  readonly onReject: (id: string) => Promise<boolean>;
  readonly draftTarget: QuestionDraftTarget | undefined;
  readonly t: CodingWorkbenchTranslate;
}

/** The question whose listed choices answer it at once; every other form keeps Send. */
function directQuestion(
  request: CodingWorkbenchRuntimeQuestionRequest,
): CodingWorkbenchRuntimeQuestion | undefined {
  const question = request.questions.length === 1 ? request.questions[0] : undefined;
  return question?.multiple === true || question?.custom === true ? undefined : question;
}

/** Whether a field already stands in the dock, above the row that names what is missing. */
function standsInView(field: HTMLElement): boolean {
  const dock = field.closest('[data-decision="true"]');
  const row = field.closest("form")?.querySelector('[role="alert"]')?.parentElement;
  if (dock === null || row === null || row === undefined) return false;
  const box = field.getBoundingClientRect();
  return (
    box.top >= dock.getBoundingClientRect().top && box.bottom <= row.getBoundingClientRect().top
  );
}

/**
 * Focuses the first question a sent form left open, once its message stands: the message makes the
 * dock taller, and a focus before that would scroll the title away for a field that then fits.
 */
function useFocusFirstOpenQuestion(
  form: RefObject<HTMLFormElement | null>,
): (answers: readonly (readonly string[])[]) => void {
  const [open, setOpen] = useState<{ readonly index: number }>();
  useEffect(() => {
    if (open === undefined) return;
    const field = `[data-question-index="${String(open.index)}"] input`;
    const input = form.current?.querySelector<HTMLElement>(field);
    // The browser would scroll even a field in view, to keep the room the row may need below it.
    input?.focus({ preventScroll: standsInView(input) });
  }, [form, open]);
  return useCallback((answers) => {
    setOpen({ index: answers.findIndex((answer) => answer.length === 0) });
  }, []);
}

function QuestionRequestForm({
  request,
  busy,
  headingRef,
  headingId,
  onAnswer,
  onReject,
  draftTarget,
  t,
}: QuestionRequestFormProps): ReactNode {
  const [selections, setSelections] = useState<string[][]>(() => request.questions.map(() => []));
  const [customValues, setCustomValues] = useState<string[]>(() => request.questions.map(() => ""));
  const [closeHeld, setCloseHeld] = useState(false);
  const explainClose = useCallback(() => setCloseHeld(true), []);
  const form = usePendingAnswers(customValues, explainClose);
  const translate = useTranslate();
  const latestCustomValues = useRef(customValues);
  const [validationVisible, setValidationVisible] = useState(false);
  const answers = useMemo(
    () => questionAnswers(request.questions, selections, customValues),
    [customValues, request.questions, selections],
  );
  const valid = answers.every((answer) => answer.length > 0);
  const singleQuestion = request.questions.length === 1;
  const direct = directQuestion(request);
  const typing = useTypingOutlivesQuestion(draftTarget, latestCustomValues);
  const focusFirstOpen = useFocusFirstOpenQuestion(form);
  const choose = (option: string): void => {
    if (!busy) void onAnswer(request.id, [[option]]);
  };
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setValidationVisible(!valid);
    if (!valid) focusFirstOpen(answers);
    if (!valid || busy) return;
    typing.onSent();
    void onAnswer(request.id, answers);
  };
  const messageId = `${headingId}-required`;
  const incomplete = validationVisible && !valid;
  return (
    // The form scopes shortcuts to its native fields and buttons.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      ref={form}
      className={styles.questionRequest}
      onSubmit={submit}
      onKeyDown={activateDecisionKey}
      data-question-request-id={request.id}
      aria-busy={busy}
    >
      <h3 ref={headingRef} id={headingId} className={styles.cardTitle} tabIndex={-1}>
        {singleQuestion
          ? request.questions[0]?.question
          : t("codingWorkbench.questions.requestTitle")}
      </h3>
      <div className={styles.cmpDecisionBody}>
        {request.questions.map((question, index) => (
          <QuestionField
            key={`${request.id}-${String(index)}`}
            requestId={request.id}
            index={index}
            question={question}
            openMessageId={incomplete && answers[index]?.length === 0 ? messageId : undefined}
            showPrompt={!singleQuestion}
            selected={selections[index] ?? []}
            customValue={customValues[index] ?? ""}
            disabled={busy}
            setSelections={setSelections}
            setCustomValue={(value): void => {
              const next = replaceAt(latestCustomValues.current, index, value);
              latestCustomValues.current = next;
              setCloseHeld(false);
              setCustomValues(next);
            }}
            choose={direct === undefined ? undefined : choose}
            typing={typing}
            t={t}
          />
        ))}
        {/* Answer buttons of their own scroll as a list; a form's Send stays in view with its message. */}
        <div className={cx(styles.controls, direct === undefined && styles.cmpDecisionAnswers)}>
          {closeHeld ? (
            <InlineMessage
              compact
              announce
              tone="warn"
              icon={<WaitingIcon />}
              title={translate("window.answerRetained")}
            />
          ) : null}
          {incomplete ? (
            <p id={messageId} role="alert">
              {t("codingWorkbench.questions.required")}
            </p>
          ) : null}
          {direct !== undefined ? null : (
            <button className={styles.button} type="submit" disabled={busy}>
              {t("codingWorkbench.questions.answer")}
            </button>
          )}
          <button
            className={styles.button}
            type="button"
            disabled={busy}
            onClick={() => void onReject(request.id)}
          >
            {t("codingWorkbench.questions.reject")}
          </button>
        </div>
      </div>
    </form>
  );
}

interface QuestionFieldProps {
  readonly requestId: string;
  readonly index: number;
  readonly question: CodingWorkbenchRuntimeQuestion;
  /** The message to link while this question of a sent form is still open. */
  readonly openMessageId: string | undefined;
  readonly showPrompt: boolean;
  readonly selected: readonly string[];
  readonly customValue: string;
  readonly disabled: boolean;
  readonly setSelections: Dispatch<SetStateAction<string[][]>>;
  readonly setCustomValue: (value: string) => void;
  readonly choose: ((label: string) => void) | undefined;
  readonly typing: AnswerTyping;
  readonly t: CodingWorkbenchTranslate;
}

function DirectQuestionChoices({
  question,
  disabled,
  choose,
}: {
  readonly question: CodingWorkbenchRuntimeQuestion;
  readonly disabled: boolean;
  readonly choose: (label: string) => void;
}): ReactNode {
  return (
    <fieldset className={styles.questionOptions}>
      <legend className="sr-only">{question.header}</legend>
      {question.options.map(({ label, description }, index) => (
        <button
          key={label}
          className={`${styles.button} ${styles.cmpQuestionChoice}`}
          type="button"
          disabled={disabled}
          data-decision-key={index < 4 ? index + 1 : undefined}
          aria-keyshortcuts={index < 4 ? String(index + 1) : undefined}
          onClick={() => choose(label)}
        >
          <span className={styles.questionOptionText}>
            <strong>
              {index < 4 ? <kbd aria-hidden="true">{index + 1}</kbd> : null}
              {label}
            </strong>
            <span>{description}</span>
          </span>
        </button>
      ))}
    </fieldset>
  );
}

function QuestionField(props: QuestionFieldProps): ReactNode {
  const inputType = props.question.multiple === true ? "checkbox" : "radio";
  const name = useWorkbenchDomId()(`coding-question-${props.requestId}-${String(props.index)}`);
  if (props.choose !== undefined) {
    return (
      <DirectQuestionChoices
        question={props.question}
        disabled={props.disabled}
        choose={props.choose}
      />
    );
  }
  const customId = `${name}-custom`;
  const select = (label: string, checked: boolean): void => {
    props.setSelections((current) =>
      updateSelections(current, props.index, label, checked, inputType),
    );
    if (inputType === "radio") props.setCustomValue("");
  };
  const custom = (event: ChangeEvent<HTMLInputElement>): void => {
    const value = event.currentTarget.value;
    props.typing.onTyped();
    props.setCustomValue(value);
    if (inputType === "radio" && value.length > 0) {
      props.setSelections((current) => replaceAt(current, props.index, []));
    }
  };
  return (
    <fieldset
      className={styles.questionFieldset}
      data-question-index={props.index}
      aria-invalid={props.openMessageId === undefined ? undefined : true}
      aria-describedby={props.openMessageId}
    >
      <legend className={props.showPrompt ? undefined : "sr-only"}>{props.question.header}</legend>
      {props.showPrompt ? <p className={styles.questionPrompt}>{props.question.question}</p> : null}
      {props.question.multiple === true ? (
        <p className={styles.helpText}>{props.t("codingWorkbench.questions.multipleHint")}</p>
      ) : null}
      <div className={styles.questionOptions}>
        {props.question.options.map((option, optionIndex) => (
          <label
            className={styles.questionOption}
            key={option.label}
            htmlFor={`${name}-option-${String(optionIndex)}`}
            aria-label={option.label}
          >
            <input
              id={`${name}-option-${String(optionIndex)}`}
              type={inputType}
              name={name}
              checked={props.selected.includes(option.label)}
              disabled={props.disabled}
              onChange={(event) => select(option.label, event.currentTarget.checked)}
              data-question-option={optionIndex}
            />
            <span className={styles.questionOptionText}>
              <strong>{option.label}</strong>
              <span>{option.description}</span>
            </span>
          </label>
        ))}
      </div>
      {props.question.custom === true ? (
        <label className={styles.fieldLabel} htmlFor={customId}>
          {props.t("codingWorkbench.questions.customLabel", { header: props.question.header })}
          <input
            id={customId}
            className={styles.questionInput}
            value={props.customValue}
            disabled={props.disabled}
            maxLength={CODING_WORKBENCH_RUNTIME_QUESTION_TEXT_MAX_CHARS}
            onChange={custom}
            onFocus={props.typing.onFocus}
            onBlur={props.typing.onBlur}
          />
        </label>
      ) : null}
    </fieldset>
  );
}

function updateSelections(
  current: string[][],
  index: number,
  label: string,
  checked: boolean,
  inputType: "checkbox" | "radio",
): string[][] {
  const previous = current[index] ?? [];
  if (inputType === "radio") return replaceAt(current, index, [label]);
  const next = checked ? [...previous, label] : previous.filter((item) => item !== label);
  return replaceAt(current, index, next);
}

/**
 * The last read failed and no question is known: Keiko cannot tell whether the run has one. That is
 * said calmly with a way to read again, never as an alert.
 */
function questionsUnchecked(status: CodingWorkbenchQuestionsStatus, count: number): boolean {
  return count === 0 && (status === "offline" || status === "error");
}

type StatusTone = "warning" | "danger" | "neutral";

function statusTone(
  status: CodingWorkbenchQuestionsStatus,
  count: number,
  failure: CodingWorkbenchQuestionMutationFailure | null,
): StatusTone {
  if (status === "stale" || failure?.code === "CODING_RUNTIME_QUESTION_ANSWER_REJECTED")
    return "warning";
  return failure === null ? readTone(status, count) : "danger";
}

function readTone(status: CodingWorkbenchQuestionsStatus, count: number): StatusTone {
  if (questionsUnchecked(status, count)) return "neutral";
  if (status === "offline" || status === "error") return "danger";
  // "unpaired" is the honest re-pair state (#2478): visible as a warning, but not an alert — the
  // run keeps working and only question content is withheld until a new session is paired.
  if (status === "unpaired") return "warning";
  return status === "ready" && count > 0 ? "warning" : "neutral";
}

function replaceAt<T>(current: readonly T[], index: number, value: T): T[] {
  const next = [...current];
  next[index] = value;
  return next;
}

function questionAnswers(
  questions: readonly CodingWorkbenchRuntimeQuestion[],
  selections: readonly (readonly string[])[],
  customValues: readonly string[],
): readonly (readonly string[])[] {
  return questions.map((question, index) => {
    const custom = customValues[index]?.trim() ?? "";
    if (question.multiple !== true && custom.length > 0) return [custom];
    return [...new Set([...(selections[index] ?? []), ...(custom.length > 0 ? [custom] : [])])];
  });
}
