"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  CodingWorkbenchRuntimeQuestionRequest,
  CodingWorkbenchRuntimeQuestionsChannelPayload,
  CodingWorkbenchRuntimeStateName,
} from "@oscharko-dev/keiko-contracts";

import { ApiError } from "./api";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "./client-error-summary";
import {
  codingAppSessionPairingSettled,
  useCodingAppSessionRedemptions,
} from "./coding-app-session-client";
import {
  answerCodingWorkbenchRuntimeQuestion,
  listCodingWorkbenchRuntimeQuestions,
  newCodingWorkbenchRuntimeRequestId,
  rejectCodingWorkbenchRuntimeQuestion,
} from "./coding-workbench-runtime-api";

const TERMINAL_STATES: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
]);

export type CodingWorkbenchQuestionsStatus =
  | "loading"
  | "empty"
  | "ready"
  | "error"
  | "offline"
  | "submitting"
  | "stale"
  | "terminal"
  /** The presented app-session cookie is not valid (#2478): honest re-pair state, never a silent empty list. */
  | "unpaired";

/** Which of the two settle actions the operator invoked. Never inferred from the error. */
export type CodingWorkbenchQuestionAction = "answer" | "reject";

/**
 * F-09a: a refused answer/reject carries machine facts the operator needs to retry or report — the
 * transport's own error code and, when the response carried one, the correlation id that ties this
 * exact failure to one redacted server-side diagnostic. Before this existed the hook kept only a
 * projected `errorCode` that no surface rendered, so a failed answer was reported with the listing
 * sentence ("Questions could not be refreshed.") and the pending question vanished with it.
 */
export interface CodingWorkbenchQuestionMutationFailure {
  readonly action: CodingWorkbenchQuestionAction;
  readonly code: string;
  readonly correlationId?: string;
}

export interface CodingWorkbenchQuestionsState {
  readonly status: CodingWorkbenchQuestionsStatus;
  readonly questions: readonly CodingWorkbenchRuntimeQuestionRequest[];
  readonly errorCode: string | null;
  /** Non-null only while the last answer/reject attempt is unresolved and its question still open. */
  readonly mutationFailure: CodingWorkbenchQuestionMutationFailure | null;
}

export interface UseCodingWorkbenchQuestionsInput {
  readonly runId: string | undefined;
  readonly revision: number | undefined;
  readonly runState: CodingWorkbenchRuntimeStateName | undefined;
  /**
   * Count of content-free runtime events observed on the run's SSE stream. Question state only
   * changes alongside runtime activity (the managed runtime publishes a content-free observation
   * when a question is raised or settled), so a change here re-lists the pending questions.
   */
  readonly runtimeEventSignal: number;
  /** Re-anchor the parent snapshot after the server advances its own revision on every operation. */
  readonly refreshSnapshot: () => Promise<void>;
}

export interface UseCodingWorkbenchQuestionsResult extends CodingWorkbenchQuestionsState {
  readonly answer: (
    questionId: string,
    answers: readonly (readonly string[])[],
  ) => Promise<boolean>;
  readonly reject: (questionId: string) => Promise<boolean>;
  readonly retry: () => void;
}

const EMPTY_STATE: CodingWorkbenchQuestionsState = {
  status: "empty",
  questions: [],
  errorCode: null,
  mutationFailure: null,
};

interface QuestionContext {
  readonly runId: string;
  readonly revisionRef: RefObject<number>;
  readonly refreshSnapshot: () => Promise<void>;
  readonly submissionRef: RefObject<boolean>;
  readonly abortRef: RefObject<AbortController | null>;
  readonly consumedRef: RefObject<Set<string>>;
  readonly setState: Dispatch<SetStateAction<CodingWorkbenchQuestionsState>>;
  readonly bumpEpoch: () => void;
}

export function useCodingWorkbenchQuestions(
  input: UseCodingWorkbenchQuestionsInput,
): UseCodingWorkbenchQuestionsResult {
  const { runId, revision, runState, runtimeEventSignal, refreshSnapshot } = input;
  const active = isActive(runState, revision, runId);
  const terminal = runId !== undefined && TERMINAL_STATES.has(runState ?? "idle");
  const [state, setState] = useState<CodingWorkbenchQuestionsState>(EMPTY_STATE);
  const [epoch, setEpoch] = useState(0);
  const bumpEpoch = useCallback(() => {
    setEpoch((value) => value + 1);
  }, []);
  const revisionRef = useRef(revision ?? 0);
  const submissionRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const consumedRef = useRef(new Set<string>());
  useEffect(() => {
    revisionRef.current = revision ?? 0;
  }, [revision]);
  useEffect(() => {
    consumedRef.current.clear();
    cancelMutation(abortRef, submissionRef);
    return () => cancelMutation(abortRef, submissionRef);
  }, [runId]);

  useQuestionListing({
    active,
    terminal,
    epoch,
    runId,
    revisionRef,
    consumedRef,
    setState,
  });
  useQuestionResync({
    active,
    runId,
    runState,
    runtimeEventSignal,
    bumpEpoch,
  });
  const context: QuestionContext | null =
    active && runId !== undefined
      ? {
          runId,
          revisionRef,
          refreshSnapshot,
          submissionRef,
          abortRef,
          consumedRef,
          setState,
          bumpEpoch,
        }
      : null;
  const mutate = useQuestionMutation(context);
  return {
    ...state,
    answer: (questionId, answers) => mutate("answer", questionId, answers),
    reject: (questionId) => mutate("reject", questionId),
    retry: bumpEpoch,
  };
}

const RESYNC_DEBOUNCE_MS = 400;
const QUESTION_VISIBILITY_RETRY_DELAYS_MS = [500, 1_500, 3_000] as const;

/**
 * Question state changes are pushed only as content-free runtime events (a question raised or
 * settled inside the managed runtime), and pausing/resuming can also settle or reveal questions.
 * Re-list shortly after such a signal instead of polling; the debounce coalesces event bursts. A
 * visible question re-lists too (#3627): another paired view may have answered it. Its form keeps
 * its input across the re-list, keyed by the request id.
 */
function useQuestionResync(input: {
  readonly active: boolean;
  readonly runId: string | undefined;
  readonly runState: CodingWorkbenchRuntimeStateName | undefined;
  readonly runtimeEventSignal: number;
  readonly bumpEpoch: () => void;
}): void {
  const { active, runId, runState, runtimeEventSignal, bumpEpoch } = input;
  const seenRef = useRef<
    | {
        readonly count: number;
        readonly runId: string | undefined;
        readonly state: CodingWorkbenchRuntimeStateName | undefined;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    const previous = seenRef.current;
    const activated =
      active &&
      runId !== undefined &&
      ((previous === undefined && runtimeEventSignal > 0) ||
        (previous !== undefined && previous.runId !== runId));
    const changed =
      activated ||
      (previous !== undefined &&
        previous.runId === runId &&
        (previous.count !== runtimeEventSignal || previous.state !== runState));
    seenRef.current = { count: runtimeEventSignal, runId, state: runState };
    if (!active || !changed) return undefined;
    const timer = setTimeout(bumpEpoch, RESYNC_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [active, runId, runState, runtimeEventSignal, bumpEpoch]);
}

function isActive(
  runState: CodingWorkbenchRuntimeStateName | undefined,
  revision: number | undefined,
  runId: string | undefined,
): boolean {
  return (
    runId !== undefined &&
    revision !== undefined &&
    (runState === "running" || runState === "paused")
  );
}

function cancelMutation(
  abortRef: RefObject<AbortController | null>,
  submissionRef: RefObject<boolean>,
): void {
  abortRef.current?.abort();
  abortRef.current = null;
  submissionRef.current = false;
}

interface ListingInput {
  readonly active: boolean;
  readonly terminal: boolean;
  readonly epoch: number;
  readonly runId: string | undefined;
  readonly revisionRef: RefObject<number>;
  readonly consumedRef: RefObject<Set<string>>;
  readonly setState: Dispatch<SetStateAction<CodingWorkbenchQuestionsState>>;
}

function useQuestionListing(input: ListingInput): void {
  const { active, consumedRef, epoch, runId, revisionRef, setState, terminal } = input;
  // A re-pair without a page load lists again: a listing that found the window unpaired would
  // otherwise stay unpaired (F65).
  const redemptions = useCodingAppSessionRedemptions();
  const coordinatorRef = useRef<ListingCoordinator | null>(null);
  const resyncRef = useRef({ epoch, redemptions, runId });
  const listedRunRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!active || runId === undefined) {
      coordinatorRef.current = null;
      listedRunRef.current = undefined;
      setState(terminal ? { ...EMPTY_STATE, status: "terminal" } : EMPTY_STATE);
      return;
    }
    // Questions belong to one run: another run starts from nothing, so a failed first listing can
    // never show (or let the operator answer) a question the previous run asked.
    if (listedRunRef.current !== runId) {
      listedRunRef.current = runId;
      setState(EMPTY_STATE);
    }
    const coordinator: ListingCoordinator = {
      controller: new AbortController(),
      environment: { consumedRef, revisionRef, runId, setState },
      inFlight: false,
      requested: 0,
      covered: 0,
    };
    coordinatorRef.current = coordinator;
    startQuestionListing(coordinator, false);
    return () => {
      coordinator.controller.abort();
      if (coordinatorRef.current === coordinator) coordinatorRef.current = null;
    };
  }, [active, consumedRef, runId, revisionRef, setState, terminal]);
  useEffect(() => {
    const previous = resyncRef.current;
    resyncRef.current = { epoch, redemptions, runId };
    if (!active || previous.runId !== runId) return;
    if (previous.epoch === epoch && previous.redemptions === redemptions) return;
    const coordinator = coordinatorRef.current;
    if (coordinator !== null && coordinator.environment.runId === runId) {
      startQuestionListing(coordinator, true);
    }
  }, [active, epoch, redemptions, runId]);
}

interface ListingEnvironment {
  readonly consumedRef: RefObject<Set<string>>;
  readonly revisionRef: RefObject<number>;
  readonly runId: string;
  readonly setState: Dispatch<SetStateAction<CodingWorkbenchQuestionsState>>;
}

interface ListingCoordinator {
  readonly controller: AbortController;
  readonly environment: ListingEnvironment;
  inFlight: boolean;
  // Resyncs requested while a listing was in flight, and how many of them an attempt of that
  // listing started after, and so already reads.
  requested: number;
  covered: number;
}

interface ActiveListingInput extends ListingEnvironment {
  readonly controller: AbortController;
  readonly retryEmpty: boolean;
  readonly onAttempt: () => void;
}

function startQuestionListing(coordinator: ListingCoordinator, retryEmpty: boolean): void {
  if (coordinator.controller.signal.aborted) return;
  if (coordinator.inFlight) {
    coordinator.requested += 1;
    return;
  }
  coordinator.inFlight = true;
  coordinator.environment.setState((current) =>
    current.status === "ready" ? current : { ...current, status: "loading", errorCode: null },
  );
  void runQuestionListing({
    ...coordinator.environment,
    controller: coordinator.controller,
    retryEmpty,
    onAttempt: () => {
      coordinator.covered = coordinator.requested;
    },
  }).then(() => {
    finishQuestionListing(coordinator);
  });
}

// A resync requested while a listing was in flight runs unless an attempt of that listing started
// after it. An attempt that began earlier may still return a question another paired view answered
// meanwhile, and that stale, non-empty answer used to drop the resync (PR #3625 review); a later
// attempt already reads the state the resync asked for.
function finishQuestionListing(coordinator: ListingCoordinator): void {
  coordinator.inFlight = false;
  const uncovered = coordinator.requested > coordinator.covered;
  coordinator.covered = coordinator.requested;
  if (uncovered && !coordinator.controller.signal.aborted) startQuestionListing(coordinator, true);
}

async function runQuestionListing(input: ActiveListingInput): Promise<void> {
  const { controller, setState } = input;
  try {
    // #2478: order every list behind boot pairing so a newly opened window cannot race its own
    // redemption into a stale unpaired state.
    await codingAppSessionPairingSettled();
    // One listing per retry delay, plus a final listing that is not followed by a wait.
    const attempts = QUESTION_VISIBILITY_RETRY_DELAYS_MS.length + 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (controller.signal.aborted) return;
      input.onAttempt();
      const response = await listQuestionAttempt(input);
      if (controller.signal.aborted) return;
      if (response.session === "unpaired") {
        setState({ ...EMPTY_STATE, status: "unpaired" });
        return;
      }
      setState(listedState(response.questions, input.consumedRef));
      if (response.questions.length > 0) return;
      const retryDelay = QUESTION_VISIBILITY_RETRY_DELAYS_MS[attempt];
      if (!input.retryEmpty || retryDelay === undefined) return;
      await waitForQuestionVisibility(retryDelay, controller.signal);
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    // The surface may say this calmly, so the failure itself stays diagnosable.
    reportClientDiagnostic(`[keiko] questions channel read failed: ${clientErrorSummary(error)}`, {
      correlationId: correlationIdOf(error),
    });
    setState((current) => failureState(error, current));
  }
}

function listQuestionAttempt(
  input: ActiveListingInput,
): Promise<CodingWorkbenchRuntimeQuestionsChannelPayload> {
  return listCodingWorkbenchRuntimeQuestions(
    input.runId,
    {
      requestId: newCodingWorkbenchRuntimeRequestId(),
      expectedRevision: input.revisionRef.current,
    },
    input.controller.signal,
  );
}

function waitForQuestionVisibility(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function listedState(
  questions: readonly CodingWorkbenchRuntimeQuestionRequest[],
  consumedRef: RefObject<Set<string>>,
): CodingWorkbenchQuestionsState {
  const upstream = new Set(questions.map(({ id }) => id));
  for (const id of consumedRef.current) if (!upstream.has(id)) consumedRef.current.delete(id);
  const visible = questions.filter(({ id }) => !consumedRef.current.has(id));
  return {
    status: visible.length === 0 ? "empty" : "ready",
    questions: visible,
    errorCode: null,
    mutationFailure: null,
  };
}

function failureStatus(error: unknown): CodingWorkbenchQuestionsStatus {
  const offline = error instanceof TypeError || globalThis.navigator?.onLine === false;
  return offline ? "offline" : "error";
}

/** The machine error code the transport carried, or the one fallback for a non-API rejection. */
function failureCode(error: unknown): string {
  return error instanceof ApiError ? error.code : "CODING_RUNTIME_QUESTION_FAILED";
}

/**
 * A failed listing is a statement about the connection, not about the questions: the ones already
 * known stay, so the answer form and the draft typed into it survive until a listing succeeds.
 */
function failureState(
  error: unknown,
  current: CodingWorkbenchQuestionsState,
): CodingWorkbenchQuestionsState {
  return {
    status: failureStatus(error),
    questions: current.questions,
    errorCode: failureCode(error),
    mutationFailure: null,
  };
}

function useQuestionMutation(
  context: QuestionContext | null,
): (
  action: CodingWorkbenchQuestionAction,
  questionId: string,
  answers?: readonly (readonly string[])[],
) => Promise<boolean> {
  return useCallback(
    async (action, questionId, answers = []): Promise<boolean> => {
      if (context === null || context.submissionRef.current) return false;
      context.submissionRef.current = true;
      const controller = new AbortController();
      context.abortRef.current = controller;
      context.setState((current) => ({
        ...current,
        status: "submitting",
        errorCode: null,
        mutationFailure: null,
      }));
      try {
        await runQuestionMutation(context, controller, action, questionId, answers);
        context.consumedRef.current.add(questionId);
        context.setState((current) => ({
          status: "stale",
          questions: current.questions.filter(({ id }) => id !== questionId),
          errorCode: null,
          mutationFailure: null,
        }));
        await context.refreshSnapshot();
        context.bumpEpoch();
        return true;
      } catch (error) {
        if (controller.signal.aborted) return false;
        context.setState((current) => mutationFailureState(error, action, current));
        return false;
      } finally {
        if (context.abortRef.current === controller) {
          context.submissionRef.current = false;
          context.abortRef.current = null;
        }
      }
    },
    [context],
  );
}

function runQuestionMutation(
  context: QuestionContext,
  controller: AbortController,
  action: CodingWorkbenchQuestionAction,
  questionId: string,
  answers: readonly (readonly string[])[],
): Promise<unknown> {
  const envelope = {
    requestId: newCodingWorkbenchRuntimeRequestId(),
    expectedRevision: context.revisionRef.current,
    questionId,
  };
  return action === "answer"
    ? answerCodingWorkbenchRuntimeQuestion(
        context.runId,
        { ...envelope, answers },
        controller.signal,
      )
    : rejectCodingWorkbenchRuntimeQuestion(context.runId, envelope, controller.signal);
}

/**
 * F-09a: a refused answer/reject keeps the question the operator was working on. Dropping it to an
 * empty list made the one surface that could retry disappear, so a transient 409 or a dropped
 * connection silently cost the operator the question and stalled the run. The projected `errorCode`
 * keeps its historic stale wording for the listing surface; `mutationFailure` carries the transport's
 * OWN code plus the correlation id, which is what an operator can act on and report.
 */
function mutationFailureState(
  error: unknown,
  action: CodingWorkbenchQuestionAction,
  current: CodingWorkbenchQuestionsState,
): CodingWorkbenchQuestionsState {
  const stale = error instanceof ApiError && (error.status === 409 || error.status === 400);
  return {
    status: stale ? "stale" : failureStatus(error),
    questions: current.questions,
    errorCode: stale ? "CODING_RUNTIME_QUESTION_STALE" : failureCode(error),
    mutationFailure: questionMutationFailure(error, action),
  };
}

function questionMutationFailure(
  error: unknown,
  action: CodingWorkbenchQuestionAction,
): CodingWorkbenchQuestionMutationFailure {
  const correlationId = error instanceof ApiError ? error.correlationId : undefined;
  const code = failureCode(error);
  return correlationId === undefined ? { action, code } : { action, code, correlationId };
}
