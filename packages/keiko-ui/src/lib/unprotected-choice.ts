import type { CodingWorkbenchUnprotectedReason } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeState } from "./coding-workbench-live-state";
import { sendUnprotectedAnswer, type UnprotectedDecision } from "./unprotected-choice-api";

// A start the server holds back until the person has said whether it may work without the Windows
// sandbox. The start stays pending in its own window, and every one of them waits here, because the
// answer to run holds for all windows of this Keiko.

/** What the Workbench asks the person now. */
export type UnprotectedQuestion = { readonly reason: CodingWorkbenchUnprotectedReason } & (
  | { readonly subject: "run"; readonly requestId: string }
  | { readonly subject: "check"; readonly runId: string }
);

type Settle = (decision: UnprotectedDecision) => void;

const waiting = new Map<string, Settle>();

/** Waits for the person. Rejects with the signal's reason when the start is given up meanwhile. */
export function waitForUnprotectedAnswer(
  requestId: string,
  signal: AbortSignal,
): Promise<UnprotectedDecision> {
  return new Promise((resolve, reject) => {
    const abandon = (): void => {
      waiting.delete(requestId);
      reject(signal.reason as Error);
    };
    if (signal.aborted) {
      abandon();
      return;
    }
    signal.addEventListener("abort", abandon, { once: true });
    waiting.set(requestId, (decision) => {
      signal.removeEventListener("abort", abandon);
      waiting.delete(requestId);
      resolve(decision);
    });
  });
}

/**
 * Sends the person's answer and lets what waited for it go on: a yes for every start of this page,
 * a no only for the start that asked. Rejects when the answer did not reach Keiko; the question
 * then stays open.
 */
export async function answerUnprotectedQuestion(
  question: UnprotectedQuestion,
  decision: UnprotectedDecision,
): Promise<void> {
  if (question.subject === "check") {
    await sendUnprotectedAnswer({ subject: "check", decision, runId: question.runId });
    return;
  }
  await sendUnprotectedAnswer({ subject: "run", decision });
  if (decision === "allow") for (const settle of [...waiting.values()]) settle(decision);
  else waiting.get(question.requestId)?.(decision);
}

/** The open question of this Workbench: about its pending start, or about the checks of its run. */
export function openUnprotectedQuestion(
  state: Pick<CodingWorkbenchRuntimeState, "mutation" | "run">,
): UnprotectedQuestion | undefined {
  const { status, requestId, unprotectedReason } = state.mutation;
  if (status === "pending" && requestId !== null && unprotectedReason !== undefined)
    return { subject: "run", requestId, reason: unprotectedReason };
  const run = state.run.value;
  return run?.runId !== undefined && run.unprotectedCheck !== undefined
    ? { subject: "check", runId: run.runId, reason: run.unprotectedCheck }
    : undefined;
}
