import { ApiError, readAttachmentText } from "@/lib/api";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import { blobBase64 } from "./composerFiles";

/**
 * The text of an attached file the browser cannot read itself (owner decision 2026-11-29: Chat and
 * the Coding Workbench accept every format). Keiko's attachment reader on the local server reads
 * PDF, Word, Excel, PowerPoint, HTML and CSV, and any other file that is plain text; the answer is
 * the file's text, cut to the attachment text bound and marked when cut, or why no text came from it.
 * A model therefore receives what is in the file whether or not it reads such files itself.
 */

/** Why no text came from a file; closed, so a notice names it without the file's content. */
export type AttachmentTextFailure =
  "unsupported" | "no-text" | "protected" | "too-large" | "failed";

export type AttachmentTextRead =
  | {
      readonly ok: true;
      readonly text: string;
      readonly truncated: boolean;
      /** Whether the file itself is plain text, rather than text a reader took out of a format. */
      readonly plain: boolean;
    }
  | { readonly ok: false; readonly reason: AttachmentTextFailure };

const FAILURES: Readonly<Record<string, AttachmentTextFailure>> = {
  "unsupported-format": "unsupported",
  "no-text-layer": "no-text",
  empty: "no-text",
  encrypted: "protected",
  oversized: "too-large",
  malformed: "failed",
  "timed-out": "failed",
};

/**
 * An SVG file is XML text, and it is attached as that text under any type the browser names for it,
 * never as a picture: drawn it could run script, and image models do not take SVG (owner decision
 * 2026-11-29). Keiko never draws an attached SVG and never sends it as an image part.
 */
export function isSvgFile(file: Pick<File, "name" | "type">): boolean {
  const type = file.type.trim().toLowerCase();
  return type.startsWith("image/svg") || /\.svgz?$/iu.test(file.name);
}

/** The type an attached SVG file is sent under: its XML text, read in the browser like any text. */
export const SVG_TEXT_MIME = "text/xml";

/** The browser names no type for many text files (`.ts`, `.log`); the reader decides from bytes. */
function sentType(file: File): string {
  return file.type.length > 0 ? file.type : "application/octet-stream";
}

/**
 * `mimeType` is the type the caller decided the file's route by; the browser's own by default. A
 * `signal` the send aborted stops the upload, and a cancelled read is no failure to report.
 */
export async function readAttachmentTextOf(
  file: File,
  mimeType: string = sentType(file),
  signal?: AbortSignal,
): Promise<AttachmentTextRead> {
  try {
    const answer = await readAttachmentText(
      { name: file.name, mimeType, contentBase64: await blobBase64(file) },
      signal,
    );
    if (answer.outcome === "extracted" && answer.text !== undefined)
      return {
        ok: true,
        text: answer.text,
        truncated: answer.truncated === true,
        plain: answer.format === "text",
      };
    return { ok: false, reason: FAILURES[answer.outcome] ?? "failed" };
  } catch (error) {
    if (signal?.aborted === true) return { ok: false, reason: "failed" };
    reportClientDiagnostic("Attachment text could not be read.", {
      kind: "other",
      correlationId: error instanceof ApiError ? error.correlationId : undefined,
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    return { ok: false, reason: "failed" };
  }
}
