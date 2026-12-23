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
import { windowsScriptRefusal } from "@oscharko-dev/keiko-tools/internal/exec";
import { sameGitHeadState } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { VerifiedCommitFacts } from "./verifiedCommitTypes.js";

/** What a caller knows about the check of one report beyond the report itself. */
export interface VerificationCheckScope {
  /** Which check a result of this report is; absent, its kind names it. */
  readonly targetOf?: ((kind: VerificationKind) => string) | undefined;
  /** The check that runs everything a result's line named a part of, when the line is one. */
  readonly wholeRunOf?: ((kind: VerificationKind) => string | undefined) | undefined;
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
  readonly wholeRun: string | undefined;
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

// Releasing is stricter than holding: a failure of a staged candidate is released only on that
// candidate, so a pass on other files never counts for it, whatever the edit revision says.
function releasableIn(failure: OpenFailure, state: CheckState): boolean {
  if (failure.candidate === undefined) return sameState(failure, state);
  return state.candidate !== undefined && sameCommitCandidate(failure.candidate, state.candidate);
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
          wholeRun: scope.wholeRunOf?.(result.kind),
        },
      ].slice(-MAX_OPEN_FAILURES);
    }
  }

  /** Releases what the passing checks of a report answer. Only for a report measured as passed. */
  recordPassed(report: VerificationReport, scope: VerificationCheckScope, state: CheckState): void {
    for (const result of report.results.filter(({ status }) => status === "passed")) {
      const target = scope.targetOf?.(result.kind) ?? result.kind;
      this.failures = this.failures.filter(
        (failure) =>
          !releasableIn(failure, state) ||
          (failure.target !== target && failure.wholeRun !== target),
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
