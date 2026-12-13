"use client";

import { useEffect, useRef } from "react";

import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";

/** A draft another window handed to the Workbench (a Chat answer), with the id of that handoff. */
export interface CodingWorkbenchTaskSeed {
  readonly id: string;
  readonly text: string;
}

/** The draft with the handed-over text: the text alone, or after the person's own words. */
export function seededDraft(current: string, seed: string): string {
  return current.trim().length === 0 ? seed : `${current.trimEnd()}\n\n${seed}`;
}

/**
 * Where a handed-over text may go now. `wait`: the window's read of its slot's run is pending.
 * `unread`: that read failed, so whether the slot holds a run is unknown (a reused slot can hold a
 * live run a later read restores); the text waits for a successful read. `held`: the window shows
 * a run (a closed window can leave a live run in the slot a new window receives), so the text must
 * not become that run's follow-up. `apply`: a fresh composer, known after a successful read.
 */
export type CodingWorkbenchTaskSeedGate = "wait" | "unread" | "held" | "apply";

/** Why a handed-over text still waits, as the window tells the person; `null` when it does not. */
export type CodingWorkbenchTaskSeedNotice = "held" | "unread" | null;

/**
 * Puts a handed-over text into the composer once per handoff and tells the window it was taken,
 * but only into a fresh composer: while the slot's run is unknown or shown, the text stays pending
 * and the window says so; it fills the draft once the person leaves that run (New task). It only
 * fills the draft: nothing starts until the person starts the task (human control). Returns
 * why a handed-over text is still waiting, for the window's notice.
 */
export function useCodingWorkbenchTaskSeed(
  seed: CodingWorkbenchTaskSeed | undefined,
  draft: string,
  setDraft: (value: string) => void,
  onHandled: (() => void) | undefined,
  gate: CodingWorkbenchTaskSeedGate,
): CodingWorkbenchTaskSeedNotice {
  const handled = useRef<string | null>(null);
  const latest = useRef({ draft, setDraft, onHandled });
  latest.current = { draft, setDraft, onHandled };
  useEffect(() => {
    if (gate !== "apply" || seed === undefined || handled.current === seed.id) return;
    handled.current = seed.id;
    const { draft: current, setDraft: set, onHandled: done } = latest.current;
    const appended = current.trim().length > 0;
    set(seededDraft(current, seed.text));
    reportCodingWorkbenchInteraction({ interaction: "task-seeded", appended });
    done?.();
  }, [seed, gate]);
  if (seed === undefined || handled.current === seed.id) return null;
  return gate === "held" || gate === "unread" ? gate : null;
}

/**
 * The gate for a handed-over text: wait while the window's read of its slot's run is pending,
 * hold while the window shows a run or task (its composer would continue that one), apply only
 * after a successful read (`ready` or `empty`); a failed read leaves the slot unknown.
 */
export function taskSeedGate(runStatus: string, showsTask: boolean): CodingWorkbenchTaskSeedGate {
  if (runStatus === "idle" || runStatus === "loading") return "wait";
  if (showsTask) return "held";
  return runStatus === "ready" || runStatus === "empty" ? "apply" : "unread";
}
