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

/** `late`: a no to checks that is taken, but another window's yes had already started one. */
export type UnprotectedAnswerOutcome = "taken" | "late" | "not-asked";

/**
 * Resolves once Keiko has the answer, or no longer asks. An unasked answer allows nothing there. A
 * no to checks is taken for the rest of its run, also after another window's yes.
 */
export async function sendUnprotectedAnswer(
  answer: UnprotectedAnswer,
): Promise<UnprotectedAnswerOutcome> {
  try {
    const { checkBegun } = await bffFetchJson<{ readonly checkBegun?: true }>(
      UNPROTECTED_CHOICE_PATH,
      {
        method: "PUT",
        body: JSON.stringify(answer),
        signal: AbortSignal.timeout(15_000),
      },
    );
    return checkBegun === true ? "late" : "taken";
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== NOT_ASKED_CODE) throw error;
    return "not-asked";
  }
}
