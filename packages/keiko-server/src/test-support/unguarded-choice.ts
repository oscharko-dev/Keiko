import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  answerUnguardedChoice,
  openUnguardedCheckQuestion,
  requireUnguardedRunChoice,
  resetUnguardedChoice,
  UnguardedChoiceRequiredError,
  type UnguardedSubject,
} from "../coding-runtime/unguardedRunChoice.js";

const SILENT: ServerLogSink = { write: () => undefined };

/** A Keiko whose person was asked and allowed working without the Windows sandbox. */
export function allowUnguardedForTest(subject: UnguardedSubject): void {
  resetUnguardedChoice();
  if (subject === "check") {
    openUnguardedCheckQuestion("asked-before", "spawn-refused", SILENT);
    answerUnguardedChoice({ subject, decision: "allow", runId: "asked-before" }, SILENT);
    return;
  }
  try {
    requireUnguardedRunChoice("spawn-refused", undefined, SILENT);
  } catch (error) {
    // The question itself is answered right below.
    if (!(error instanceof UnguardedChoiceRequiredError)) throw error;
  }
  answerUnguardedChoice({ subject, decision: "allow" }, SILENT);
}
