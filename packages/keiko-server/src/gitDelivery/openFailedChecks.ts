// The checks that ran red and have not passed again on the same state of the files. A commit proof
// is what the latest verification recorded, so without this a later, narrower green check (lint
// after failing tests) replaced the red one and the change read as verified.
//
// "The same state" is the staged candidate the red check ran on, or the code-edit revision of the
// run that saw it. One instance serves every run of a server, so a follow-up run on the same files
// still owes the check; it is kept in memory only. A later state is not held here: what it still
// owes is the run ledger's to say (#4492).

import type {
  VerificationKind,
  VerificationReport,
  VerificationResult,
} from "@oscharko-dev/keiko-contracts";
import { codingVerificationTargetDigest } from "../coding-runtime/projectCheckTargets.js";
import { windowsScriptRefusal } from "@oscharko-dev/keiko-tools/internal/exec";
import { sameGitHeadState } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { VerifiedCommitFacts } from "./verifiedCommitTypes.js";

/** What a caller knows about the check of one report beyond the report itself. */
export interface VerificationCheckScope {
  /** Which check a result of this report is; absent, its kind names it. */
  readonly targetOf?: ((kind: VerificationKind) => string) | undefined;
  /** A shell line the project's whole check of its kind answers, such as a mistyped file name. */
  readonly answeredByWholeCheck?: boolean | undefined;
  /** The run's code-edit revision when the check started. */
  readonly editRevision?: number | undefined;
}

export interface CheckState {
  readonly runId: string;
  readonly candidate: VerifiedCommitFacts | undefined;
  readonly editRevision: number | undefined;
}

interface OpenFailure extends CheckState {
  readonly target: string;
  readonly kind: VerificationKind;
  readonly answeredByWholeCheck: boolean;
}

// A bound for memory alone: far above what the distinct checks of the states of one server reach.
const MAX_OPEN_FAILURES = 512;

// The same staged candidate on the same head and base; untracked files outside it are not compared.
export function sameCommitCandidate(a: VerifiedCommitFacts, b: VerifiedCommitFacts): boolean {
  return (
    sameGitHeadState(a.head, b.head) &&
    sameGitHeadState(a.base, b.base) &&
    a.stagedTreeDigest === b.stagedTreeDigest &&
    a.repositoryDigest === b.repositoryDigest
  );
}

// A check that started and ended red. A denied or cancelled step did not run, and a step whose
// script file Windows refused did not either: none of them is a failure to hold against a commit.
function ranRed(result: VerificationResult): boolean {
  return (
    (result.status === "failed" ||
      result.status === "timed-out" ||
      result.status === "resource-exceeded") &&
    windowsScriptRefusal(result.detail) === undefined
  );
}

function sameState(failure: OpenFailure, state: CheckState): boolean {
  if (
    failure.candidate !== undefined &&
    state.candidate !== undefined &&
    sameCommitCandidate(failure.candidate, state.candidate)
  ) {
    return true;
  }
  return (
    failure.runId === state.runId &&
    failure.editRevision !== undefined &&
    failure.editRevision === state.editRevision
  );
}

// A passing check answers its own earlier failure. The project's whole check of a kind also answers
// a single command of that kind on the same project, which may name a file that can never pass.
function answers(target: string, kind: VerificationKind, failure: OpenFailure): boolean {
  return (
    failure.target === target ||
    (failure.answeredByWholeCheck &&
      failure.kind === kind &&
      target === codingVerificationTargetDigest(kind))
  );
}

export class OpenFailedChecks {
  private failures: readonly OpenFailure[] = [];

  /** Holds every check of the report that ran red, whether or not the report counts as proof. */
  recordRed(report: VerificationReport, scope: VerificationCheckScope, state: CheckState): void {
    for (const result of report.results.filter(ranRed)) {
      const target = scope.targetOf?.(result.kind) ?? result.kind;
      this.failures = [
        ...this.failures.filter(
          (failure) => failure.target !== target || !sameState(failure, state),
        ),
        {
          ...state,
          target,
          kind: result.kind,
          answeredByWholeCheck: scope.answeredByWholeCheck === true,
        },
      ].slice(-MAX_OPEN_FAILURES);
    }
  }

  /** Releases what the passing checks of a report answer. Only for a report measured as passed. */
  recordPassed(report: VerificationReport, scope: VerificationCheckScope, state: CheckState): void {
    for (const result of report.results.filter(({ status }) => status === "passed")) {
      const target = scope.targetOf?.(result.kind) ?? result.kind;
      this.failures = this.failures.filter(
        (failure) => !sameState(failure, state) || !answers(target, result.kind, failure),
      );
    }
  }

  /** The kinds of the checks still red for this state, one entry per check. */
  open(state: CheckState): readonly VerificationKind[] {
    const byTarget = new Map(
      this.failures
        .filter((failure) => sameState(failure, state))
        .map(({ target, kind }) => [target, kind]),
    );
    return [...byTarget.values()];
  }
}
