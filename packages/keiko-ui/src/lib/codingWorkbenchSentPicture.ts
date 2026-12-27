import { isActivityLogCorrelationId } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";
import { getCodingAppSessionSentPicture } from "./coding-app-session-channel-api";

export interface SentPictureRef {
  readonly runId: string;
  readonly messageId: string;
  /** The picture's place among the message's files. */
  readonly index: number;
}

/** Pictures kept for rows that scroll out of the timeline and back, and for the large view. */
const MAX_HELD_PICTURES = 24;
const held = new Map<string, Promise<string | undefined>>();

// Body-free: the run joins it to the server's read lines; never a name, a message id or a byte.
function reportFailure(runId: string, error: unknown): void {
  reportClientDiagnostic("Keiko Coding Workbench could not read a sent picture.", {
    correlationId: isActivityLogCorrelationId(runId) ? runId : undefined,
    errorKind: "unavailable",
    ...(error === undefined ? {} : { errorEvidence: clientErrorEvidence(error) }),
  });
}

/** Body-free: the picture was read, and the browser could not draw it. */
export function reportSentPictureNotDrawn(runId: string): void {
  reportClientDiagnostic("Keiko Coding Workbench could not show a sent picture it read.", {
    correlationId: isActivityLogCorrelationId(runId) ? runId : undefined,
    errorKind: "unavailable",
  });
}

async function read(ref: SentPictureRef): Promise<string | undefined> {
  try {
    const { picture } = await getCodingAppSessionSentPicture(ref);
    return picture === null ? undefined : `data:${picture.mime};base64,${picture.base64}`;
  } catch (error) {
    reportFailure(ref.runId, error);
    throw error;
  }
}

/**
 * The address of a picture sent with a Workbench message, or undefined when the server holds it no
 * longer. A read that fails is reported and rejects. Neither it nor an answer without a picture is
 * kept, so a later look asks again.
 */
export function readCodingWorkbenchSentPicture(ref: SentPictureRef): Promise<string | undefined> {
  const key = JSON.stringify([ref.runId, ref.messageId, ref.index]);
  const known = held.get(key);
  if (known !== undefined) return known;
  const reading = read(ref);
  const forget = (): void => {
    if (held.get(key) === reading) held.delete(key);
  };
  reading.then((url) => {
    if (url === undefined) forget();
  }, forget);
  held.set(key, reading);
  const [oldest] = held.keys();
  if (held.size > MAX_HELD_PICTURES && oldest !== undefined) held.delete(oldest);
  return reading;
}
