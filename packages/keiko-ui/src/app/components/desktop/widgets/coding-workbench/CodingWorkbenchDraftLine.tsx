"use client";

import { useRef, useState, type ReactNode, type RefObject } from "react";

import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";

import { draftNeedsAttention } from "../../ChatDraftStatus";
import type { ChatDraftPersistence } from "../../hooks/useChatDraft";
import composerParts from "../../composer/composerParts.module.css";
import { Button } from "../shared/Button";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

/** The line under the input that says the text is a draft, and takes it out or brings it back. */
export interface ComposerDraftLine {
  /** What "Clear" took out, while "Undo" can still bring it back. */
  readonly cleared: string | undefined;
  /** Whether the text in the field is the window's own saved draft, which "Clear" may take out. */
  readonly clearable: boolean;
  /** Sets or ends the offer; returns the correlation id that ties a restore to its clear. */
  readonly setCleared: (text: string | undefined) => string;
}

/** Only the window's own saved draft, read and in order, can be cleared: no held or offered task. */
export function draftClearable({
  saved,
  requestShown,
  historyPending,
  heldTask,
}: {
  /** How the draft is saved, once it was read; absent where nothing is kept or it is not read. */
  readonly saved: ChatDraftPersistence | undefined;
  readonly requestShown: boolean;
  /** A history still loading may move the field to another task, which would end the offer. */
  readonly historyPending: boolean;
  readonly heldTask: boolean;
}): boolean {
  if (saved === undefined || draftNeedsAttention(saved)) return false;
  return !requestShown && !historyPending && !heldTask;
}

/**
 * The text "Clear" took out. The offer ends as soon as the saved draft holds something again, or the
 * person leaves the task it was typed for (`scope`), so "Undo" never overwrites newer text and never
 * carries one task's text into another.
 */
export function useClearedDraft(
  savedText: string,
  scope: string,
): Pick<ComposerDraftLine, "cleared" | "setCleared"> {
  const [offer, setOffer] = useState<{ readonly text: string; readonly scope: string }>();
  // Kept with the offer: the line itself leaves the screen while the field is locked.
  const clearId = useRef("");
  const stale = offer !== undefined && (offer.scope !== scope || savedText !== "");
  if (stale) setOffer(undefined);
  return {
    cleared: stale ? undefined : offer?.text,
    setCleared: (text): string => {
      if (text !== undefined) clearId.current = newClientCorrelationId();
      setOffer(text === undefined ? undefined : { text, scope });
      return clearId.current;
    },
  };
}

// The same correlation id ties a restore to its clear.
function reportDraftLine(cleared: boolean, correlationId: string): void {
  reportClientDiagnostic(`Coding Workbench ${cleared ? "cleared" : "restored"} the task draft.`, {
    correlationId,
    composerActivity: cleared ? "coding-task-draft-cleared" : "coding-task-draft-restored",
  });
}

export function ComposerDraftNote({
  line,
  text,
  onChange,
  inputRef,
  t,
}: {
  readonly line: ComposerDraftLine;
  readonly text: string;
  readonly onChange: (text: string) => void;
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const cleared = text === "" ? line.cleared : undefined;
  if (cleared === undefined && !(line.clearable && text.trim() !== "")) return null;
  return (
    <div className={composerParts.cmpComposerDraft}>
      {cleared === undefined ? <span>{t("codingWorkbench.composer.draft")}</span> : null}
      <span aria-live="polite">
        {cleared === undefined ? "" : t("codingWorkbench.composer.draftCleared")}
      </span>
      <Button
        variant="ghost"
        size="sm"
        onClick={(): void => {
          const correlationId = line.setCleared(cleared === undefined ? text : undefined);
          onChange(cleared ?? "");
          reportDraftLine(cleared === undefined, correlationId);
          inputRef.current?.focus();
        }}
      >
        {t(
          cleared === undefined
            ? "codingWorkbench.composer.draftClear"
            : "codingWorkbench.composer.draftUndo",
        )}
      </Button>
    </div>
  );
}
