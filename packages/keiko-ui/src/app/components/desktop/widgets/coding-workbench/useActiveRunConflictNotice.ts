"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type {
  CodingWorkbenchMutationState,
  CodingWorkbenchRuntimeState,
} from "@/lib/coding-workbench-live-state";
import { activeRunState } from "./codingWorkbenchLabels";

const TASK_INTENT_KINDS: ReadonlySet<string | null> = new Set(["start", "follow-up", "retry"]);

// A status read can supersede the refusal in the same render.
function refusedAsActiveRunConflict(mutation: CodingWorkbenchMutationState): boolean {
  const prior = mutation.supersededFailure;
  const kind = prior?.kind ?? mutation.kind;
  return (
    (kind === "start" || kind === "retry") &&
    (prior?.code ?? mutation.error?.code) === "CODING_RUNTIME_ACTIVE_RUN_CONFLICT"
  );
}

function startsTaskIntent(mutation: CodingWorkbenchMutationState): boolean {
  return mutation.status === "pending" && TASK_INTENT_KINDS.has(mutation.kind);
}

export interface ActiveRunConflictNotice {
  readonly visible: boolean;
  /** The alert shows a current refusal. The composer shows one superseded by a status read. */
  readonly superseded: CodingWorkbenchMutationState["supersededFailure"];
  /** What the composer shows and sends: the kept task while one is held, else the draft. */
  readonly taskIntent: string;
  /**
   * A request under way or a kept task still stands for exactly the draft's typed text, so an older
   * saved draft that is read late must not join it yet.
   */
  readonly claimsDraft: boolean;
  /** The composer's own edits: the person's text replaces the kept one, and may be empty. */
  readonly onTaskIntentChange: (taskIntent: string) => void;
  /** A deliberate reset (New task, a history selection): it drops the kept task and the notice. */
  readonly onDraftReset: () => void;
}

/**
 * U-14: a refused Start or Retry must never cost the person the task they typed.
 * The refusal holds that text in this window's own state and
 * the composer shows it from there: it is never written back to the draft the windows share, so
 * another window cannot adopt it and a deliberate clear there cannot bring it back. The held text
 * ends on the person's own edit, a deliberate reset, or a new Start (which commits it to the draft
 * first, so a failed Start keeps it). The notice ends with the other run. Every report is
 * body-free: the text itself never leaves the composer.
 */
export function useActiveRunConflictNotice({
  state,
  taskIntent,
  setTaskIntent,
}: {
  readonly state: Pick<CodingWorkbenchRuntimeState, "mutation" | "run">;
  readonly taskIntent: string;
  readonly setTaskIntent: (taskIntent: string) => void;
}): ActiveRunConflictNotice {
  const { mutation } = state;
  const runIsActive = activeRunState(state.run.value?.state);
  const [visible, setVisible] = useState(false);
  const [kept, setKept] = useState<string | null>(null);
  const keptRef = useRef(kept);
  keptRef.current = kept;
  const armed = useRef(false);
  const sawRun = useRef(false);
  // The run resource the refusal was read against. The reducer publishes a new resource object for
  // every status read it accepts, even one that repeats the same revision, so a different object
  // is a read made after the refusal and the only thing that can say the other run ended.
  const armedRun = useRef<CodingWorkbenchRuntimeState["run"] | undefined>(undefined);
  const runRef = useRef(state.run);
  runRef.current = state.run;
  const latestIntent = useRef(taskIntent);
  latestIntent.current = taskIntent;

  useEffect(() => {
    if (startsTaskIntent(mutation)) {
      if (keptRef.current !== null) setTaskIntent(keptRef.current);
      armed.current = false;
      sawRun.current = false;
      setKept(null);
      setVisible(false);
      return;
    }
    if (!refusedAsActiveRunConflict(mutation)) return;
    if (armed.current) {
      // The refresh that supersedes a named refusal cannot also clear its notice.
      if (mutation.supersededFailure?.slotHold) armedRun.current = runRef.current;
      return;
    }
    armed.current = true;
    armedRun.current = runRef.current;
    setKept(latestIntent.current === "" ? null : latestIntent.current);
    setVisible(true);
    reportClientDiagnostic("[keiko] coding workbench run admission conflict");
  }, [mutation, setTaskIntent]);

  useNoticeEnd({ runIsActive, run: state.run, armed, sawRun, armedRun, setVisible });

  const edits = useHeldTaskEdits({ held: kept !== null, setKept, setVisible, setTaskIntent });
  const superseded =
    visible && refusedAsActiveRunConflict(mutation) ? mutation.supersededFailure : undefined;
  const claimsDraft = kept !== null || startsTaskIntent(mutation);
  return { visible, superseded, taskIntent: kept ?? taskIntent, claimsDraft, ...edits };
}

// The notice ends with the other run: when it is seen ending, or when a fresh read after the
// refusal finds no active run (the run may have ended before this window ever read it, so it is
// never seen active and the notice would stay for good).
function useNoticeEnd({
  runIsActive,
  run,
  armed,
  sawRun,
  armedRun,
  setVisible,
}: {
  readonly runIsActive: boolean;
  readonly run: CodingWorkbenchRuntimeState["run"];
  readonly armed: { current: boolean };
  readonly sawRun: { current: boolean };
  readonly armedRun: { readonly current: CodingWorkbenchRuntimeState["run"] | undefined };
  readonly setVisible: (visible: boolean) => void;
}): void {
  useEffect(() => {
    if (runIsActive) sawRun.current = true;
    else if (sawRun.current) {
      armed.current = false;
      sawRun.current = false;
      setVisible(false);
    }
  }, [runIsActive, armed, sawRun, setVisible]);

  useEffect(() => {
    if (!armed.current || runIsActive || run.status !== "ready") return;
    if (run === armedRun.current) return;
    armed.current = false;
    sawRun.current = false;
    setVisible(false);
  }, [run, runIsActive, armed, sawRun, armedRun, setVisible]);
}

// The person's own ways to end the held task: an edit replaces it, a deliberate reset drops it and
// the notice with it. Neither writes the held text anywhere.
function useHeldTaskEdits({
  held,
  setKept,
  setVisible,
  setTaskIntent,
}: {
  readonly held: boolean;
  readonly setKept: (kept: string | null) => void;
  readonly setVisible: (visible: boolean) => void;
  readonly setTaskIntent: (taskIntent: string) => void;
}): Pick<ActiveRunConflictNotice, "onTaskIntentChange" | "onDraftReset"> {
  useHeldTaskUnloadWarning(held);
  const onTaskIntentChange = useCallback(
    (value: string): void => {
      setKept(null);
      setTaskIntent(value);
    },
    [setKept, setTaskIntent],
  );
  const onDraftReset = useCallback((): void => {
    setKept(null);
    setVisible(false);
    setTaskIntent("");
  }, [setKept, setVisible, setTaskIntent]);
  return { onTaskIntentChange, onDraftReset };
}

// The draft's own unload guard sees only the draft, and a held task is not in it: while one is held,
// closing or reloading the tab asks first, as it does for an unsaved draft.
function useHeldTaskUnloadWarning(held: boolean): void {
  useEffect(() => {
    if (!held) return;
    const warn = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return (): void => window.removeEventListener("beforeunload", warn);
  }, [held]);
}
