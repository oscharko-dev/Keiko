// The one place every read of the two shared BFF transports passes (`inflight-reads.ts`); a few older
// readers call `fetch` themselves and still collect their own refusal. A restarted Keiko drops the
// app session while its windows stay open, and each poll and each panel of such a window used to
// collect its own 401: about 200 refused requests from one page. A window has one session, so one
// refusal answers for all of these reads: one shared repair runs, the refused reads are sent once
// more when it succeeded, and the reads issued meanwhile wait for it instead of being refused as
// well (`session-read-recovery.ts`).

import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";

/** Sends the read; a correlation id joins a repeated read to the refused one's timeline. */
export type SendRead = (correlationId?: string) => Promise<Response>;

type Recovery = typeof import("./session-read-recovery");

let recovery: Recovery | undefined;

// Read without a session: the server answers it before it looks for one.
const SESSION_FREE_PATHS: ReadonlySet<string> = new Set(["/api/health"]);

/**
 * Loads the recovery ahead of its first use, because a restarted Keiko may be a newer one that no
 * longer serves this page's chunks.
 */
export async function loadSessionReadRecovery(): Promise<Recovery | undefined> {
  if (recovery !== undefined) return recovery;
  try {
    recovery = await import("./session-read-recovery");
  } catch (error) {
    // i18n-exempt: body-free diagnostic message for the activity log, never rendered
    reportClientDiagnostic("[keiko] session read recovery could not be loaded", {
      errorKind: "unavailable",
      errorEvidence: clientErrorEvidence(error),
    });
  }
  return recovery;
}

/** Whether the server refused this window's session and the next attempt is not due yet. */
export function appSessionRefused(): boolean {
  return recovery?.sessionRefused() ?? false;
}

export async function sessionBoundRead(
  path: string,
  send: SendRead,
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (SESSION_FREE_PATHS.has(path)) return send();
  if (recovery?.readsHeld() === true) return recovery.heldRead(send, signal);
  const sentAt = performance.now();
  const response = await send();
  if (response.status !== 401) return response;
  const loaded = await loadSessionReadRecovery();
  return loaded === undefined ? response : loaded.refusedRead({ response, send, signal, sentAt });
}
