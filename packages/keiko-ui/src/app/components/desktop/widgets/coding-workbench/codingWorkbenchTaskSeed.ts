"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";

import type { CodingTaskHandoff } from "./useCodingTaskSession";

/** A draft another window handed to the Workbench (a Chat answer), with the id of that handoff. */
export interface CodingWorkbenchTaskSeed {
  readonly id: string;
  readonly text: string;
}

/** The draft with a line reference after the person's own words. */
export function seededDraft(current: string, seed: string): string {
  return current.trim().length === 0 ? seed : current.trimEnd() + "\n\n" + seed;
}

function taskSeedPrefix(draft: string): string {
  return draft.length === 0 ? "" : draft + "\n\n";
}

function taskSeedRoom(draft: string): number {
  return Math.max(0, CODING_WORKBENCH_TASK_INTENT_MAX_CHARS - taskSeedPrefix(draft).length);
}

/**
 * Where a handed-over text may go now. `wait`: the window's read of its slot's run is pending.
 * `unread`: that read failed, so whether the slot holds a run is unknown (a reused slot can hold a
 * live run a later read restores); the text waits for a successful read. `held`: the window shows
 * a run (a closed window can leave a live run in the slot a new window receives), so the text must
 * not become that run's follow-up. `apply`: a fresh composer, known after a successful read.
 */
export type CodingWorkbenchTaskSeedGate = "wait" | "unread" | "held" | "apply";

type TaskSeedRecoveryReason = "seed-too-long" | "draft-too-full" | "ready";

export interface CodingWorkbenchTaskSeedOverflow {
  readonly kind: "overflow";
  readonly reason: TaskSeedRecoveryReason;
  readonly text: string;
  readonly remaining: number;
  readonly canAdd: boolean;
  readonly edit: (text: string) => void;
  readonly add: () => boolean;
  readonly dismiss: () => boolean;
}

/** Why a handed-over text still waits, including the person's optional edited copy. */
export type CodingWorkbenchTaskSeedNotice =
  "held" | "unread" | CodingWorkbenchTaskSeedOverflow | null;

interface TaskSeedOwner {
  readonly seed: CodingWorkbenchTaskSeed | undefined;
  readonly draft: string;
  readonly setDraft: (value: string) => void;
  readonly onHandled: (() => void) | undefined;
  readonly gate: CodingWorkbenchTaskSeedGate;
}

function ownsTaskSeed(owner: TaskSeedOwner, id: string, handled: string | null): boolean {
  return owner.gate === "apply" && owner.seed?.id === id && handled !== id;
}

function canAddTaskSeed(text: string, remaining: number): boolean {
  return text.length <= remaining && text.trim() !== "";
}

function useTaskSeedActions(
  latest: RefObject<TaskSeedOwner>,
  handled: RefObject<string | null>,
): {
  readonly add: (id: string, text: string) => boolean;
  readonly dismiss: (id: string) => boolean;
} {
  const add = useCallback(
    (id: string, text: string): boolean => {
      const owner = latest.current;
      if (
        !ownsTaskSeed(owner, id, handled.current) ||
        !canAddTaskSeed(text, taskSeedRoom(owner.draft))
      )
        return false;
      handled.current = id;
      owner.setDraft(taskSeedPrefix(owner.draft).concat(text));
      reportCodingWorkbenchInteraction({
        interaction: "task-seeded",
        appended: owner.draft.length !== 0,
      });
      owner.onHandled?.();
      return true;
    },
    [handled, latest],
  );
  const dismiss = (id: string): boolean => {
    const owner = latest.current;
    if (!ownsTaskSeed(owner, id, handled.current)) return false;
    handled.current = id;
    owner.onHandled?.();
    return true;
  };
  return { add, dismiss };
}

function useFreshTaskSeed(
  seed: CodingWorkbenchTaskSeed | undefined,
  gate: CodingWorkbenchTaskSeedGate,
  remaining: number,
  state: {
    readonly handled: RefObject<string | null>;
    readonly withheld: RefObject<string | null>;
    readonly add: (id: string, text: string) => boolean;
  },
): void {
  const { handled, withheld, add } = state;
  useEffect(() => {
    if (
      gate !== "apply" ||
      seed === undefined ||
      handled.current === seed.id ||
      withheld.current === seed.id
    )
      return;
    if (seed.text.length > remaining) {
      withheld.current = seed.id;
      reportClientDiagnostic("[keiko] Chat handoff held at the Workbench prompt limit.");
      return;
    }
    add(seed.id, seed.text);
  }, [seed, gate, remaining, add, handled, withheld]);
}

function overflowReason(length: number, remaining: number): TaskSeedRecoveryReason {
  if (length <= remaining) return "ready";
  return length > CODING_WORKBENCH_TASK_INTENT_MAX_CHARS ? "seed-too-long" : "draft-too-full";
}

/**
 * Puts a complete handoff into a fresh composer when it fits. Once held for length, the original
 * stays pending and adding any text takes an explicit choice. The composer remains unsent.
 */
export function useCodingWorkbenchTaskSeed(
  seed: CodingWorkbenchTaskSeed | undefined,
  draft: string,
  setDraft: (value: string) => void,
  onHandled: (() => void) | undefined,
  gate: CodingWorkbenchTaskSeedGate,
): CodingWorkbenchTaskSeedNotice {
  const handled = useRef<string | null>(null);
  const withheld = useRef<string | null>(null);
  const [copy, setCopy] = useState<CodingWorkbenchTaskSeed | null>(null);
  const latest = useRef({ seed, draft, setDraft, onHandled, gate });
  latest.current = { seed, draft, setDraft, onHandled, gate };
  const { add, dismiss } = useTaskSeedActions(latest, handled);
  const remaining = taskSeedRoom(draft);
  useFreshTaskSeed(seed, gate, remaining, { handled, withheld, add });

  if (seed === undefined || handled.current === seed.id) return null;
  if (gate !== "apply") return gate === "held" || gate === "unread" ? gate : null;
  if (withheld.current !== seed.id && seed.text.length <= remaining) return null;
  const text = copy?.id === seed.id ? copy.text : seed.text;
  return {
    kind: "overflow",
    reason: overflowReason(seed.text.length, remaining),
    text,
    remaining,
    canAdd: canAddTaskSeed(text, remaining),
    edit: (edited): void => {
      if (ownsTaskSeed(latest.current, seed.id, handled.current))
        setCopy({ id: seed.id, text: edited });
    },
    add: (): boolean => add(seed.id, text),
    dismiss: (): boolean => dismiss(seed.id),
  };
}

/**
 * The gate for a handed-over text: wait while the window's read of its slot's run is pending or the
 * history owner has not resolved the task that run names (a reused slot's first render shows
 * nothing yet, #4698 review); hold while the window shows a run or task (its composer would continue
 * that one); apply only after a successful read with nothing to continue; a failed read leaves the
 * slot unknown. It also waits until the window's saved draft is read (#4698 review).
 */
export function taskSeedGate(
  runStatus: string,
  handoff: CodingTaskHandoff,
  draftLoading: boolean,
): CodingWorkbenchTaskSeedGate {
  // The window's saved draft is the base the text is appended to: applied before that base is read,
  // the saved draft would arrive as a second version and the draft would stop saving in a conflict.
  if (draftLoading) return "wait";
  if (runStatus === "idle" || runStatus === "loading" || handoff === "pending") return "wait";
  if (handoff === "task") return "held";
  if (handoff === "unread") return "unread";
  return runStatus === "ready" || runStatus === "empty" ? "apply" : "unread";
}
