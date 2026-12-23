// The checks of a run that ran red and have not passed again on the same state of the files. A
// commit proof is what the latest verification recorded, so without this a later, narrower green
// check (lint after failing tests) replaced the red one and the change read as verified.
//
// "The same state" is the staged candidate the red check ran on, or, for a check of work that was
// not staged, the run's code-edit revision. A later edit is a new state: what it still owes is the
// run ledger's to say (#4492), not the commit proof's.

import type {
  VerificationKind,
  VerificationReport,
  VerificationResult,
} from "@oscharko-dev/keiko-contracts";
import { windowsScriptRefusal } from "@oscharko-dev/keiko-tools/internal/exec";
import { sameGitHeadState } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { VerifiedCommitFacts } from "./verifiedCommitTypes.js";

/** What a caller knows about the checks of one report beyond the report itself. */
export interface VerificationCheckScope {
  /** Which check each result is, aligned with `report.results`; absent, its kind names it. */
  readonly targets?: readonly string[] | undefined;
  /** The run's code-edit revision when the checks started. */
  readonly editRevision?: number | undefined;
}

interface CheckState {
  readonly candidate: VerifiedCommitFacts | undefined;
  readonly editRevision: number | undefined;
}

interface OpenFailure extends CheckState {
  readonly target: string;
  readonly kind: VerificationKind;
}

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
  if (failure.candidate !== undefined) {
    return state.candidate !== undefined && sameCommitCandidate(failure.candidate, state.candidate);
  }
  return failure.editRevision !== undefined && failure.editRevision === state.editRevision;
}

export class OpenFailedChecks {
  private failures: readonly OpenFailure[] = [];

  record(
    report: VerificationReport,
    scope: VerificationCheckScope,
    candidate: VerifiedCommitFacts | undefined,
  ): void {
    const state = { candidate, editRevision: scope.editRevision };
    report.results.forEach((result, index) => {
      const target = scope.targets?.[index] ?? result.kind;
      if (result.status !== "passed" && !ranRed(result)) return;
      this.failures = this.failures.filter(
        (failure) => failure.target !== target || !sameState(failure, state),
      );
      if (ranRed(result)) {
        this.failures = [...this.failures, { target, kind: result.kind, ...state }];
      }
    });
  }

  /** The checks still red for this candidate at this edit revision, one entry per check. */
  open(
    candidate: VerifiedCommitFacts,
    editRevision: number | undefined,
  ): readonly VerificationKind[] {
    const state = { candidate, editRevision };
    const byTarget = new Map(
      this.failures
        .filter((failure) => sameState(failure, state))
        .map(({ target, kind }) => [target, kind]),
    );
    return [...byTarget.values()];
  }
}
