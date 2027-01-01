"use client";

import {
  useEffect,
  type ChangeEventHandler,
  type ClipboardEvent,
  type KeyboardEventHandler,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import type { ComposerKeyEvent } from "./composer-editor-types";
import { clipboardFiles } from "./clipboardFiles";
import { Icons } from "../Icons";
import styles from "./composerParts.module.css";

export const COMPOSER_BOX_CLASS = styles.cmpComposerBox ?? "";
export const COMPOSER_SEND_CLASS = styles.cmpComposerSend ?? "";
export const COMPOSER_CANCEL_CLASS = styles.cmpComposerCancel ?? "";

const NOTICE_MARKS = {
  info: Icons.info,
  hint: Icons.info,
  warning: Icons.warning,
  error: Icons.error,
} as const;

export function ComposerNotice({
  tone,
  actionable = false,
  children,
  id,
}: {
  readonly tone: keyof typeof NOTICE_MARKS;
  readonly actionable?: boolean;
  readonly children: ReactNode;
  readonly id?: string;
}): ReactNode {
  const Mark = NOTICE_MARKS[tone];
  return (
    <output
      className={styles.cmpComposerNotice}
      data-tone={tone}
      data-actionable={actionable || tone === "warning" || tone === "error"}
      id={id}
      role={tone === "error" ? "alert" : undefined}
    >
      <Mark size={16} aria-hidden="true" />
      <span>{children}</span>
    </output>
  );
}

/**
 * The one composer shell every conversational surface renders: the input stack (optional content
 * above the textarea, the textarea itself, optional content below it) and the footer row. The
 * desktop chat and the Coding Workbench share this markup and the Enter-submits rule, so the two
 * cannot drift apart (AGENTS.md §5). Everything a surface does with the draft — mention pickers,
 * attachments, model choice, voice, run controls — lives in the surface and is passed in as slots or
 * handlers.
 */
export interface ComposerShellProps {
  readonly value: string;
  readonly placeholder: string;
  readonly onChange?: ChangeEventHandler<HTMLTextAreaElement>;
  readonly onKeyDown?: KeyboardEventHandler<HTMLTextAreaElement>;
  readonly input?: ReactNode;
  readonly onSelect?: ((event: SyntheticEvent<HTMLTextAreaElement>) => void) | undefined;
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  readonly id?: string | undefined;
  readonly ariaLabel?: string | undefined;
  readonly ariaControls?: string | undefined;
  readonly ariaDescribedBy?: string | undefined;
  readonly disabled?: boolean | undefined;
  /** Keeps the text visible and focusable but not editable (a start waiting for its answer). */
  readonly readOnly?: boolean | undefined;
  readonly maxLength?: number | undefined;
  readonly aboveInput?: ReactNode;
  readonly belowInput?: ReactNode;
  readonly footer: ReactNode;
  /**
   * Takes the files a paste carries (a copied screenshot or file); absent, a paste stays the input's
   * own. A paste of text alone never reaches it.
   */
  readonly onPasteFiles?: ((files: readonly File[]) => void) | undefined;
}

/**
 * Enter submits, Shift+Enter inserts a newline, and Enter during an IME composition (Japanese,
 * Chinese, Korean, …) confirms the composition and must never submit (uiux-fix F041 C206).
 * Returns true when the event was a submit request (already default-prevented).
 */
export function composerEnterSubmits(event: ComposerKeyEvent): boolean {
  if (event.isComposing || event.nativeEvent?.isComposing) return false;
  if (event.key !== "Enter" || event.shiftKey) return false;
  event.preventDefault();
  return true;
}

export function useComposerAutoGrow(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  value: string,
): void {
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea === null) return;
    const release = holdHeight(textarea.parentElement);
    textarea.style.height = "auto";
    // Let rows and the shared input styles size an empty draft. Scroll height includes the
    // placeholder when it wraps, but only draft text should grow the composer.
    if (value.length > 0) textarea.style.height = `${String(textarea.scrollHeight)}px`;
    release();
  }, [textareaRef, value]);
}

/**
 * Keeps an element's height while something inside it is measured at another size. The input is one
 * line high for that moment; a scrolling region around it would lose its place on every keystroke.
 */
function holdHeight(element: HTMLElement | null): () => void {
  if (element === null) return () => undefined;
  const { minHeight } = element.style;
  element.style.minHeight = `${String(element.offsetHeight)}px`;
  return (): void => {
    element.style.minHeight = minHeight;
  };
}

type ComposerTextareaProps = Omit<
  ComposerShellProps,
  "aboveInput" | "belowInput" | "footer" | "input" | "onPasteFiles"
>;

function ComposerTextarea({
  value,
  placeholder,
  onChange,
  onKeyDown,
  onSelect,
  textareaRef,
  id,
  ariaLabel,
  ariaControls,
  ariaDescribedBy,
  disabled,
  readOnly,
  maxLength,
}: ComposerTextareaProps): ReactNode {
  return (
    <textarea
      id={id}
      className={`cmp-input ${styles.cmpComposerTextarea ?? ""}`}
      ref={textareaRef}
      rows={1}
      value={value}
      aria-label={ariaLabel}
      aria-controls={ariaControls}
      aria-describedby={ariaDescribedBy}
      placeholder={placeholder}
      disabled={disabled}
      readOnly={readOnly}
      aria-busy={readOnly === true ? true : undefined}
      maxLength={maxLength}
      // The composer opts into shell chord dispatch (SHELL_CHORD_BYPASS_ATTRIBUTE in
      // hooks/useKeyboardShortcuts.ts) so Cmd/Ctrl+P, Cmd/Ctrl+Shift+P and Cmd/Ctrl+Shift+F
      // keep working inside the product's primary input while its own text-editing chords
      // (Cmd/Ctrl+Z undoes typing) stay with the field.
      data-shell-chord-bypass=""
      onChange={onChange}
      onSelect={onSelect}
      onKeyDown={onKeyDown}
    />
  );
}

// The paste reaches the stack from the textarea or the rich editor alike, as paste events bubble;
// only a paste that carries files is taken, so its text is never pasted as a file name too. A paste
// the editor already handled (it inserted the text) is that editor's, and no file rides along.
function pastedFilesHandler(
  onPasteFiles: ComposerShellProps["onPasteFiles"],
  pastesMarkdown: boolean,
): ((event: ClipboardEvent<HTMLDivElement>) => void) | undefined {
  if (onPasteFiles === undefined) return undefined;
  return (event) => {
    if (event.defaultPrevented) return;
    const files = clipboardFiles(event.clipboardData, pastesMarkdown);
    if (files.length === 0) return;
    event.preventDefault();
    onPasteFiles(files);
  };
}

export function ComposerShell({
  aboveInput,
  belowInput,
  footer,
  input,
  onPasteFiles,
  ...textarea
}: ComposerShellProps): ReactNode {
  return (
    <>
      {/* Only a supplied input (the rich editor) pastes Markdown; the fallback textarea does not. */}
      <div
        className={`cmp-input-stack ${styles.cmpComposerInputStack ?? ""}`}
        onPaste={pastedFilesHandler(onPasteFiles, input !== undefined && input !== null)}
      >
        {aboveInput}
        <div className="cmp-input-combobox">{input ?? <ComposerTextarea {...textarea} />}</div>
        {belowInput}
      </div>
      <div className={`cmp-footer-row ${styles.cmpComposerFooter ?? ""}`}>{footer}</div>
    </>
  );
}
