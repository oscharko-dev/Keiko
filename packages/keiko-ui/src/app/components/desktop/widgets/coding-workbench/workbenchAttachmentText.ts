import { MAX_ATTACHMENT_BYTES } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { readAttachmentTextOf, type AttachmentTextFailure } from "../../composer/attachmentText";
import { isSvgFile } from "../../composer/svgAttachment";
import {
  DOCUMENT_TRUNCATION_MARKER,
  readPlainText,
  readsAsPlainText,
  truncateToUtf8Budget,
  utf8ByteLength,
} from "../../hooks/documentContext";

/**
 * A file a Workbench prompt sends as its text: every file that is not an image or a PDF the selected
 * model reads itself (owner decision 2026-11-29: every format is accepted). A text file is read in
 * the browser, any other by Keiko's attachment reader; the text is cut to one attached text file's
 * bound and marked when cut, like a Chat document's text.
 */

/** Why no text came from the file; closed, so the composer's notice names it without the file. */
export type WorkbenchTextFailure =
  "empty" | "unsupported" | "no-text" | "protected" | "too-large" | "damaged" | "unreadable";

export interface WorkbenchText {
  readonly text: string;
  /** Whether the file itself is plain text, so it keeps its own name. */
  readonly plain: boolean;
  /** Whether only the beginning fits; the text ends with the mark of the cut. */
  readonly truncated: boolean;
}

const FAILURES: Readonly<Record<AttachmentTextFailure, WorkbenchTextFailure>> = {
  unsupported: "unsupported",
  "no-text": "no-text",
  protected: "protected",
  "too-large": "too-large",
  malformed: "damaged",
  failed: "unreadable",
};

const MARKER_BYTES = utf8ByteLength(DOCUMENT_TRUNCATION_MARKER);

/** The text within one attached text file's bound, the cut marked. */
function fitted(text: string, truncated: boolean): Pick<WorkbenchText, "text" | "truncated"> {
  const max = CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES;
  if (!truncated && utf8ByteLength(text) <= max) return { text, truncated: false };
  const cut = truncateToUtf8Budget(text, max - MARKER_BYTES);
  return { text: cut + DOCUMENT_TRUNCATION_MARKER, truncated: true };
}

/** `signal` ends with the draft the file was added to: its upload and the reader's parse stop. */
export async function workbenchTextOf(
  file: File,
  signal?: AbortSignal,
): Promise<WorkbenchText | WorkbenchTextFailure> {
  if (file.size > MAX_ATTACHMENT_BYTES) return "too-large";
  // An SVG file is its XML text, never a picture (owner decision 2026-11-29). Only the bound is
  // read: the rest is cut anyway, so a large log stays cheap.
  if (readsAsPlainText(file.name, file.type) || isSvgFile(file)) {
    const read = await readPlainText(file, CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES);
    // A NUL byte marks a binary file under a text type: the runtime would refuse it as text.
    if (read === "not-utf8" || read.text.includes("\u0000")) return "unsupported";
    if (read.text.trim().length === 0) return "empty";
    return { ...fitted(read.text, read.truncated), plain: true };
  }
  const read = await readAttachmentTextOf(file, undefined, signal);
  if (!read.ok) return FAILURES[read.reason];
  return { ...fitted(read.text, read.truncated), plain: read.plain };
}
