"use client";

import { useState, type ReactNode, type RefObject } from "react";

import { reportClientDiagnostic } from "@/lib/client-diagnostics";

import composerParts from "../../composer/composerParts.module.css";
import { Button } from "../shared/Button";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

/** The line under the input that says the text is a draft, and takes it out or brings it back. */
export interface ComposerDraftLine {
  /** What "Clear" took out, while "Undo" can still bring it back. */
  readonly cleared: string | undefined;
  /** Whether the text in the field is the window's own saved draft, which "Clear" may take out. */
  readonly clearable: boolean;
  readonly setCleared: (text: string | undefined) => void;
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
  const stale = offer !== undefined && (offer.scope !== scope || savedText !== "");
  if (stale) setOffer(undefined);
  return {
    cleared: stale ? undefined : offer?.text,
    setCleared: (text): void => setOffer(text === undefined ? undefined : { text, scope }),
  };
}

function reportDraftLine(cleared: boolean): void {
  reportClientDiagnostic(`Coding Workbench ${cleared ? "cleared" : "restored"} the task draft.`, {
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
          line.setCleared(cleared === undefined ? text : undefined);
          onChange(cleared ?? "");
          reportDraftLine(cleared === undefined);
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
