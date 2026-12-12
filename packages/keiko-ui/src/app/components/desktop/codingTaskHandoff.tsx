"use client";

import { createContext, useContext, type ReactNode } from "react";

import { Icons } from "./Icons";

// Chat hands a text to the Coding Workbench as the draft of a new coding task. The Workbench only
// fills its composer: the person reads and edits the draft and starts the task themselves, in the
// mode they choose, so the handoff grants nothing. A window without a Workbench to open provides
// none, and no button is shown there.

/** Opens the Coding Workbench with this text as a new task's draft. */
export type StartCodingTask = (text: string) => void;

const CodingTaskHandoffContext = createContext<StartCodingTask | null>(null);

export const CodingTaskHandoffProvider = CodingTaskHandoffContext.Provider;

export function useCodingTaskHandoff(): StartCodingTask | null {
  return useContext(CodingTaskHandoffContext);
}

const CodingWorkbenchIcon = Icons.codingWorkbench;

/** The quiet per-answer action beside Copy: start a coding task from this answer. */
export function StartCodingTaskButton({
  text,
  label,
}: {
  readonly text: string;
  readonly label: string;
}): ReactNode {
  const start = useCodingTaskHandoff();
  if (start === null || text.trim().length === 0) return null;
  return (
    <button
      type="button"
      className="chat-msg-copy"
      aria-label={label}
      title={label}
      onClick={() => start(text)}
    >
      <CodingWorkbenchIcon size={20} aria-hidden="true" />
    </button>
  );
}
