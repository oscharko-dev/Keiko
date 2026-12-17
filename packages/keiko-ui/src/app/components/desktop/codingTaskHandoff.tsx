"use client";

import { createContext, useContext, type ReactNode } from "react";

import { ownAssessmentPlainText } from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import type { ChatMessage } from "@oscharko-dev/keiko-contracts/bff-wire";
import { Icons } from "./Icons";
import type { ChatHandoffMessageSource } from "./hooks/codingWorkbenchSlots";

// Chat hands a text to the Coding Workbench as the draft of a new coding task. The Workbench only
// fills its composer: the person reads and edits the draft and starts the task themselves, in the
// mode they choose, so the handoff grants nothing. A window without a Workbench to open provides
// none, and no button is shown there.

/** Opens the Coding Workbench with this text as a new task's draft. */
export type StartCodingTask = (text: string, source?: ChatHandoffMessageSource) => void;

const CodingTaskHandoffContext = createContext<StartCodingTask | null>(null);

export const CodingTaskHandoffProvider = CodingTaskHandoffContext.Provider;

function useCodingTaskHandoff(): StartCodingTask | null {
  return useContext(CodingTaskHandoffContext);
}

const CodingWorkbenchIcon = Icons.codingWorkbench;

/** The quiet per-answer action beside Copy: start a coding task from this answer. */
export function StartCodingTaskButton({
  text,
  label,
  source,
}: {
  readonly text: string;
  readonly label: string;
  readonly source?: ChatHandoffMessageSource | undefined;
}): ReactNode {
  const start = useCodingTaskHandoff();
  if (start === null || text.trim().length === 0) return null;
  return (
    <button
      type="button"
      className="chat-msg-copy"
      aria-label={label}
      title={label}
      onClick={() => {
        if (source === undefined) start(text);
        else start(text, source);
      }}
    >
      <CodingWorkbenchIcon size={20} aria-hidden="true" />
    </button>
  );
}

// A grounded answer stores Keiko's own assessment as a tagged block after its source-backed part
// (ADR-0144, the server writes the canonical lowercase tag); every other message is shown exactly
// as written, a literal tag included.
export function carriesOwnAssessment(message: ChatMessage): boolean {
  return message.groundedAnswer !== undefined && message.content.includes("<assessment>");
}

/**
 * The answer as it leaves the Chat, by Copy or into a coding task (#4698 review): Keiko's note
 * about a claim the answer makes always travels with it, so the next reader and the next run see
 * the same correction the person saw.
 */
export function answerWithClaimNotice(
  message: ChatMessage,
  claimNoticeText: string | undefined,
): string {
  const text = answerReadingText(message);
  return claimNoticeText === undefined ? text : `${text}\n\n${claimNoticeText}`;
}

/** The answer as reading text for copying and speech: a grounded answer's assessment tags go. */
export function answerReadingText(message: ChatMessage): string {
  return carriesOwnAssessment(message) ? ownAssessmentPlainText(message.content) : message.content;
}

/**
 * Builds the visible projection for one selected assistant-response version. Historical versions
 * intentionally omit the current answer's grounding metadata: citations and context summaries are
 * response-body-bound and must never be displayed against a superseded body.
 */
export function messageForSelectedResponseVersion(
  message: ChatMessage,
  selectedVersion: number | undefined,
): ChatMessage {
  const versions = message.responseVersions;
  const currentVersion = message.responseVersion ?? versions?.at(-1)?.version;
  if (
    versions === undefined ||
    selectedVersion === undefined ||
    selectedVersion === currentVersion
  ) {
    return message;
  }
  const selected = versions.find((version) => version.version === selectedVersion);
  if (selected === undefined) return message;
  return {
    ...message,
    content: selected.content,
    timestamp: selected.timestamp,
    responseVersion: selected.version,
    supersedesResponseVersion: selected.supersedesVersion,
    groundedAnswer: undefined,
  };
}
