// Which attempts of a tag build a staged portable target may come from.
//
// "Re-run failed jobs" keeps what already succeeded: a release can then hold targets that were staged
// in an earlier attempt of the same run. The run id, the commit and the tag are compared beside this,
// and every archive is bound by its digest. An attempt newer than the one being judged is refused.
export function isStageAttemptOfRun(stageAttempt, judgedAttempt) {
  if (stageAttempt === judgedAttempt) return true;
  return Number.isSafeInteger(stageAttempt) && stageAttempt >= 1 && stageAttempt < judgedAttempt;
}
