import { ApiError } from "./api-shared-primitives";
import { bffFetchJson } from "./http";

// The answer to working without the Windows sandbox (design-system/messages.html#in-product).
const UNPROTECTED_CHOICE_PATH = "/api/coding-workbench/unprotected-choice";

/** Keiko is not asking this, so it is settled already or Keiko was started again in between. */
const NOT_ASKED_CODE = "UNPROTECTED_CHOICE_NOT_ASKED";

export type UnprotectedDecision = "allow" | "decline";

export type UnprotectedAnswer =
  | { readonly subject: "run"; readonly decision: UnprotectedDecision }
  | { readonly subject: "check"; readonly decision: UnprotectedDecision; readonly runId: string };

/** Resolves once Keiko has the answer, or no longer asks. An unasked answer allows nothing there. */
export async function sendUnprotectedAnswer(answer: UnprotectedAnswer): Promise<void> {
  try {
    await bffFetchJson<unknown>(UNPROTECTED_CHOICE_PATH, {
      method: "PUT",
      body: JSON.stringify(answer),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== NOT_ASKED_CODE) throw error;
  }
}
