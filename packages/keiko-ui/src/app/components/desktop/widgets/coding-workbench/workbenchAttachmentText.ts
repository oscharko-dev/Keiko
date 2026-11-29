import { MAX_ATTACHMENT_BYTES } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { readAttachmentTextOf, type AttachmentTextFailure } from "../../composer/attachmentText";
import {
  DOCUMENT_TRUNCATION_MARKER,
  isTextExtractableMime,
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
  "unsupported" | "no-text" | "protected" | "too-large" | "unreadable";

export interface WorkbenchText {
  readonly text: string;
  /** Whether the file itself is plain text, so it keeps its own name. */
  readonly plain: boolean;
}

const FAILURES: Readonly<Record<AttachmentTextFailure, WorkbenchTextFailure>> = {
  unsupported: "unsupported",
  "no-text": "no-text",
  protected: "protected",
  "too-large": "too-large",
  failed: "unreadable",
};

const MARKER_BYTES = utf8ByteLength(DOCUMENT_TRUNCATION_MARKER);

/** The text within one attached text file's bound, the cut marked. */
function fitted(text: string, truncated: boolean): string {
  const max = CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES;
  if (!truncated && utf8ByteLength(text) <= max) return text;
  return `${truncateToUtf8Budget(text, max - MARKER_BYTES)}${DOCUMENT_TRUNCATION_MARKER}`;
}

async function browserText(file: File): Promise<string> {
  // Only the bound and a little more is read: the rest is cut anyway, so a large log stays cheap.
  return await file.slice(0, CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES + 4).text();
}

export async function workbenchTextOf(file: File): Promise<WorkbenchText | WorkbenchTextFailure> {
  if (file.size > MAX_ATTACHMENT_BYTES) return "too-large";
  if (isTextExtractableMime(file.type)) {
    const text = await browserText(file);
    // A NUL byte marks a binary file under a text type: the runtime would refuse it as text.
    if (text.includes("\u0000")) return "unsupported";
    if (text.trim().length === 0) return "no-text";
    return { text: fitted(text, file.size > utf8ByteLength(text)), plain: true };
  }
  const read = await readAttachmentTextOf(file);
  if (!read.ok) return FAILURES[read.reason];
  return { text: fitted(read.text, read.truncated), plain: read.plain };
}
