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
 * Puts a handed-over text into the composer once per handoff and tells the window it was taken.
 * It only fills the draft: nothing starts until the person starts the task (human control).
 */
export function useCodingWorkbenchTaskSeed(
  seed: CodingWorkbenchTaskSeed | undefined,
  draft: string,
  setDraft: (value: string) => void,
  onHandled: (() => void) | undefined,
): void {
  const handled = useRef<string | null>(null);
  const latest = useRef({ draft, setDraft, onHandled });
  latest.current = { draft, setDraft, onHandled };
  useEffect(() => {
    if (seed === undefined || handled.current === seed.id) return;
    handled.current = seed.id;
    const { draft: current, setDraft: set, onHandled: done } = latest.current;
    const appended = current.trim().length > 0;
    set(seededDraft(current, seed.text));
    reportCodingWorkbenchInteraction({ interaction: "task-seeded", appended });
    done?.();
  }, [seed]);
}
