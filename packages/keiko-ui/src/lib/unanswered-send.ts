// A send whose answer never came. What it carried may be on the server already, so the person looks
// there first; Keiko never sends it again by itself.
import { ApiError } from "./api-shared-primitives";

export class UnansweredSendError extends Error {
  constructor(cause: unknown) {
    super("The send was not answered.", { cause });
    this.name = "UnansweredSendError";
  }
}

/** Runs the one request that sends. A refusal below 500 was decided before anything left. */
export async function sendOnce<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof ApiError && error.status < 500) throw error;
    throw new UnansweredSendError(error);
  }
}
