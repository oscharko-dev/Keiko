"use client";

import type { ReactNode } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { useLocale } from "@/lib/i18n";
import { useWindowStageEvidence } from "../hooks/useWindowStageEvidence";
import { Icons } from "../Icons";
import { COPY_TEXT_DE } from "./copy-text.de";
import { COPY_TEXT_EN, type CopyTextKey } from "./copy-text.en";
import styles from "./copyButton.module.css";
import { useCopy } from "./useCopy";

const CopyIcon = Icons.copy;
const CopiedIcon = Icons.check;

/** What a surface offers to copy. */
export type CopySubject = Exclude<CopyTextKey, "copied" | "failed">;

export interface CopyButtonProps {
  /** The exact text for the clipboard: what the person sees, never rendered HTML. */
  readonly text: string;
  readonly what: CopySubject;
  /**
   * `block` stands at the top right of the block it copies; `row` stands among an answer's other
   * actions and has their size.
   */
  readonly place?: "block" | "row";
  /**
   * Called once per attempt: without an error when copied, with the error when refused. A surface
   * without one has its refused copies reported here.
   */
  readonly onOutcome?: ((error?: unknown) => void) | undefined;
}

// Body-free: what was to be copied and why it was refused, never the text.
function reportRefused(what: CopySubject): (error?: unknown) => void {
  return (error) => {
    if (error === undefined) return;
    reportClientDiagnostic(`Keiko could not copy: ${what}.`, {
      errorKind: "unavailable",
      errorEvidence: clientErrorEvidence(error),
    });
  };
}

const REPORTED: Readonly<Record<CopySubject, (error?: unknown) => void>> = {
  answer: reportRefused("answer"),
  code: reportRefused("code"),
  command: reportRefused("command"),
  input: reportRefused("input"),
  output: reportRefused("output"),
  report: reportRefused("report"),
  error: reportRefused("error"),
  diff: reportRefused("diff"),
  shownDiff: reportRefused("shownDiff"),
  task: reportRefused("task"),
  source: reportRefused("source"),
  message: reportRefused("message"),
  table: reportRefused("table"),
  location: reportRefused("location"),
};

function CopyFeedbackEvidence(): null {
  useWindowStageEvidence("copy feedback");
  return null;
}

function CopyMark({
  copied,
  size,
}: {
  readonly copied: boolean;
  readonly size: number;
}): ReactNode {
  const Icon = copied ? CopiedIcon : CopyIcon;
  return <Icon size={size} aria-hidden="true" />;
}

/**
 * The one copy button (design-system/files.html#copy), in Chat, the Coding Workbench and every
 * dialog. It says "Copied" where the person looks, and a status region says it once to a screen
 * reader, since a changed accessible name alone is not announced again (WCAG 4.1.3).
 */
export function CopyButton({
  text,
  what,
  place = "block",
  onOutcome = REPORTED[what],
}: CopyButtonProps): ReactNode {
  const words = useLocale() === "de" ? COPY_TEXT_DE : COPY_TEXT_EN;
  const { state, copy } = useCopy(text, onOutcome);
  const copied = state === "copied";
  const label = copied ? words.copied : words[what];
  return (
    <span className={styles.cmpCopy} data-place={place}>
      {state === "idle" ? null : <CopyFeedbackEvidence />}
      <output className={state === "failed" ? styles.cmpCopyFailed : "sr-only"}>
        {state === "idle" ? "" : words[state]}
      </output>
      <button
        type="button"
        className={styles.cmpCopyButton}
        aria-label={label}
        title={label}
        data-copy={what}
        data-state={state}
        onClick={copy}
      >
        <CopyMark copied={copied} size={place === "row" ? 20 : 15} />
        {copied ? <span aria-hidden="true">{words.copied}</span> : null}
      </button>
    </span>
  );
}

/** A block of output with its copy button at the top right, over the block's own first line. */
export function CopyFrame({
  children,
  ...button
}: Omit<CopyButtonProps, "place"> & { readonly children: ReactNode }): ReactNode {
  return (
    <div className={styles.cmpCopyFrame}>
      {children}
      <CopyButton {...button} />
    </div>
  );
}
