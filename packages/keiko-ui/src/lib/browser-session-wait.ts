// The refusal of a browser that is no longer connected, for example after Keiko was restarted. The
// header says so once and offers the way back; a window says no more than one calm sentence, and
// never the code. `ApiError` carries that sentence as its message. Kept out of the first load.
import { ApiError } from "./api-shared-primitives";
import { translate } from "./i18n";

export const BROWSER_SESSION_LOST_CODE = "BROWSER_SESSION_REQUIRED";

const KEY = "browserApproval.windowWaiting";

/** Whether this failure, or its already formatted text, is only the wait for a connected browser. */
export function isBrowserSessionWait(error: unknown): boolean {
  if (error instanceof ApiError) return error.code === BROWSER_SESSION_LOST_CODE;
  // A read that wraps its failure for its own timeline keeps it as the cause.
  if (error instanceof Error && error.cause !== undefined) return isBrowserSessionWait(error.cause);
  // In either language: the person may switch while the sentence is on screen.
  return error === translate("en", KEY) || error === translate("de", KEY);
}

/** The code a person may see beside a message: none for a browser that has to connect again. */
export function shownErrorCode(code: string): string | undefined {
  return code === BROWSER_SESSION_LOST_CODE ? undefined : code;
}

/** `message (CODE)`, the form every window prints, without the code of a lost browser connection. */
export function codedMessage(message: string, code: string): string {
  return shownErrorCode(code) === undefined ? message : `${message} (${code})`;
}
