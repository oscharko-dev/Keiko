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
 * Where a handed-over text may go now. `wait`: the window has not read its slot's run yet.
 * `held`: the window shows a run (a closed window can leave a live run in the slot a new window
 * receives), so the text must not become that run's follow-up. `apply`: a fresh composer.
 */
export type CodingWorkbenchTaskSeedGate = "wait" | "held" | "apply";

/**
 * Puts a handed-over text into the composer once per handoff and tells the window it was taken,
 * but only into a fresh composer: while the slot's run is unknown or shown, the text stays pending
 * and the window says so; it fills the draft once the person leaves that run (New task). It only
 * fills the draft: nothing starts until the person starts the task (human control). Returns
 * whether a handed-over text is waiting for a fresh composer.
 */
export function useCodingWorkbenchTaskSeed(
  seed: CodingWorkbenchTaskSeed | undefined,
  draft: string,
  setDraft: (value: string) => void,
  onHandled: (() => void) | undefined,
  gate: CodingWorkbenchTaskSeedGate,
): boolean {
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
  return gate === "held" && seed !== undefined && handled.current !== seed.id;
}

/**
 * The gate for a handed-over text: wait while the window's read of its slot's run is pending,
 * hold while the window shows a run or task (its composer would continue that one), else apply.
 */
export function taskSeedGate(runStatus: string, showsTask: boolean): CodingWorkbenchTaskSeedGate {
  if (runStatus === "idle" || runStatus === "loading") return "wait";
  return showsTask ? "held" : "apply";
}
