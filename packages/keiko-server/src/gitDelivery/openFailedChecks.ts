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
import { answersRed } from "./checkOrder.js";
import type { VerifiedCommitFacts } from "./verifiedCommitTypes.js";

/** What a caller knows about the check of one report beyond the report itself. */
export interface VerificationCheckScope {
  /** The package folder the check ran in, as `VerificationCheckRecord.packageDir` names it. */
  readonly packageDir?: string | undefined;
  /** Which check a result of this report is; absent, its kind names it. */
  readonly targetOf?: ((kind: VerificationKind) => string) | undefined;
  /** The run's code-edit revision when the check started. */
  readonly editRevision?: number | undefined;
  /** When the check started, on the order of `checkOrderNowMs`; absent, the report's own start. */
  readonly admittedAtMs?: number | undefined;
  /** When the report arrived, stamped once by a caller that also shows it. */
  readonly arrivedAtMs?: (() => number) | undefined;
}

export interface CheckState {
  readonly checkout: string;
  readonly runId: string;
  readonly candidate: VerifiedCommitFacts | undefined;
  readonly editRevision: number | undefined;
}

interface OpenFailure extends CheckState {
  readonly target: string;
  readonly kind: VerificationKind;
  /** The package folder the red check ran in, when known. */
  readonly packageDir: string | undefined;
  /** When the red result arrived; only a run that started later can answer it. */
  readonly arrivedAtMs: number;
  /** Other candidates of the same revision the check has passed on since: not held there. */
  readonly answered: readonly VerifiedCommitFacts[];
}

// A bound for memory. Reaching it drops a red check, and from then on the dropped kind counts as
// red everywhere until a restart: capacity never counts as a passing run.
export const MAX_OPEN_FAILURES = 65_536;
// Forgetting an answered candidate only holds it again.
const MAX_ANSWERED = 16;

// The same staged candidate on the same head and base; untracked files outside it are not compared.
export function sameCommitCandidate(a: VerifiedCommitFacts, b: VerifiedCommitFacts): boolean {
  return (
    a.checkout === b.checkout &&
    sameGitHeadState(a.head, b.head) &&
    sameGitHeadState(a.base, b.base) &&
    a.stagedTreeDigest === b.stagedTreeDigest &&
    a.repositoryDigest === b.repositoryDigest
  );
}

// A check that started and ended red. A denied or cancelled step did not run, and a step whose
// script file Windows refused did not either: none of them is a failure to hold against a commit.
export function ranRed(result: VerificationResult): boolean {
  return (
    (result.status === "failed" ||
      result.status === "timed-out" ||
      result.status === "resource-exceeded") &&
    windowsScriptRefusal(result.detail) === undefined
  );
}

function onSameCandidate(failure: OpenFailure, state: CheckState): boolean {
  return (
    failure.candidate !== undefined &&
    state.candidate !== undefined &&
    sameCommitCandidate(failure.candidate, state.candidate)
  );
}

function inSameRevision(failure: OpenFailure, state: CheckState): boolean {
  return (
    failure.runId === state.runId &&
    failure.editRevision !== undefined &&
    failure.editRevision === state.editRevision
  );
}

function answeredOn(failure: OpenFailure, state: CheckState): boolean {
  const { candidate } = state;
  return (
    candidate !== undefined &&
    failure.answered.some((other) => sameCommitCandidate(other, candidate))
  );
}

function sameState(failure: OpenFailure, state: CheckState): boolean {
  if (onSameCandidate(failure, state)) return true;
  return inSameRevision(failure, state) && !answeredOn(failure, state);
}

// What a new red entry takes the place of: the same check in the same run and revision, on the
// same candidate. Another candidate, run or revision keeps its own, which may still hold there.
function replaces(state: CheckState, failure: OpenFailure): boolean {
  if (failure.runId !== state.runId || failure.editRevision !== state.editRevision) return false;
  if (failure.candidate === undefined) return state.candidate === undefined;
  return onSameCandidate(failure, state);
}

// A record without a candidate is matched by its revision alone, and a run's revision only rises.
function outdated(state: CheckState, failure: OpenFailure): boolean {
  return (
    failure.candidate === undefined &&
    failure.runId === state.runId &&
    failure.editRevision !== undefined &&
    state.editRevision !== undefined &&
    failure.editRevision < state.editRevision
  );
}

// Releasing is stricter than holding: a failure of a staged candidate is released only on that
// candidate. A pass on another candidate of the same revision answers it for that one alone.
function afterPass(failure: OpenFailure, state: CheckState): OpenFailure | undefined {
  if (failure.candidate === undefined) return sameState(failure, state) ? undefined : failure;
  if (onSameCandidate(failure, state)) return undefined;
  if (state.candidate === undefined || !inSameRevision(failure, state)) return failure;
  if (answeredOn(failure, state)) return failure;
  const answered = [...failure.answered, state.candidate].slice(-MAX_ANSWERED);
  return { ...failure, answered };
}

// Keep the server-wide limit on detailed records. Only a checkout which actually lost
// detail retains an overflow marker. No workspace paths appear in evidence.
export class OpenFailedChecks {
  // Shared by runs on this checkout. Only verification and commit exclude each other.
  private readonly checks = new Map<string, Set<object>>();
  private readonly committing = new Map<string, object>();

  public busy(checkout: string): boolean {
    return this.checks.has(checkout) || this.committing.has(checkout);
  }

  public admitCheck(checkout: string): (() => void) | undefined {
    if (this.committing.has(checkout)) return undefined;
    const checks = this.checks.get(checkout) ?? new Set<object>();
    this.checks.set(checkout, checks);
    const token = {};
    checks.add(token);
    return (): void => {
      if (checks.delete(token) && checks.size === 0) this.checks.delete(checkout);
    };
  }

  public admitCommit(checkout: string): (() => void) | undefined {
    if (this.busy(checkout)) return undefined;
    const token = {};
    this.committing.set(checkout, token);
    return (): void => {
      if (this.committing.get(checkout) === token) this.committing.delete(checkout);
    };
  }

  private failures: readonly OpenFailure[] = [];
  private readonly dropped = new Map<string, Set<VerificationKind>>();

  public constructor(private readonly limit: number = MAX_OPEN_FAILURES) {}

  /** Holds every check of the report that ran red, whether or not the report counts as proof. */
  recordRed(
    report: VerificationReport,
    scope: VerificationCheckScope,
    state: CheckState,
    arrivedAtMs: number,
  ): boolean {
    const red = report.results.filter(ranRed);
    for (const result of red) {
      const target = scope.targetOf?.(result.kind) ?? result.kind;
      const failure = {
        ...state,
        target,
        kind: result.kind,
        packageDir: scope.packageDir,
        arrivedAtMs,
        answered: [],
      };
      this.hold(failure, state);
    }
    return red.length > 0;
  }

  private hold(added: OpenFailure, state: CheckState): void {
    const live = this.failures.filter(
      (failure) => failure.checkout !== state.checkout || !outdated(state, failure),
    );
    const replaced = (failure: OpenFailure): boolean =>
      failure.checkout === state.checkout &&
      failure.target === added.target &&
      replaces(state, failure);
    // Two reports may be recorded in the other order than they arrived: the newest instant counts.
    const arrivedAtMs = Math.max(
      added.arrivedAtMs,
      ...live.filter(replaced).map((failure) => failure.arrivedAtMs),
    );
    const next = [...live.filter((failure) => !replaced(failure)), { ...added, arrivedAtMs }];
    const excess = Math.max(0, next.length - this.limit);
    for (const { checkout, kind } of next.slice(0, excess)) {
      const dropped = this.dropped.get(checkout) ?? new Set<VerificationKind>();
      dropped.add(kind);
      this.dropped.set(checkout, dropped);
    }
    this.failures = next.slice(excess);
  }

  /** Releases what the passing checks of a report answer. Only for a passed, unchanged run. */
  recordPassed(report: VerificationReport, scope: VerificationCheckScope, state: CheckState): void {
    for (const result of report.results.filter(({ status }) => status === "passed")) {
      const target = scope.targetOf?.(result.kind) ?? result.kind;
      this.failures = this.failures.flatMap((failure) => {
        if (failure.checkout !== state.checkout || failure.target !== target) return [failure];
        const startedAtMs = scope.admittedAtMs ?? report.startedAtMs;
        if (!answersRed(startedAtMs, failure.arrivedAtMs)) return [failure];
        return afterPass(failure, state) ?? [];
      });
    }
  }

  /** The kinds of the checks still red for this state, one entry per check. */
  open(state: CheckState): readonly VerificationKind[] {
    return [...this.openByTarget(state).values(), ...(this.dropped.get(state.checkout) ?? [])];
  }

  /**
   * The package folders of the checks still red for this state, each kind and folder once; "" for
   * one whose folder is not known.
   */
  openPackages(state: CheckState): readonly { kind: VerificationKind; packageDir: string }[] {
    const named = this.failures
      .filter((failure) => failure.checkout === state.checkout && sameState(failure, state))
      .map(({ kind, packageDir = "" }) => {
        return [`${kind} ${packageDir}`, { kind, packageDir }] as const;
      });
    const forgotten = [...(this.dropped.get(state.checkout) ?? [])].map((kind) => ({
      kind,
      packageDir: "",
    }));
    return [...new Map(named).values(), ...forgotten];
  }

  /** Which checks are still red for this state: the identities behind `open`. */
  openTargets(state: CheckState): readonly string[] {
    const dropped = [...(this.dropped.get(state.checkout) ?? [])].map((kind) => `dropped:${kind}`);
    return [...this.openByTarget(state).keys(), ...dropped];
  }

  private openByTarget(state: CheckState): ReadonlyMap<string, VerificationKind> {
    return new Map(
      this.failures
        .filter((failure) => failure.checkout === state.checkout && sameState(failure, state))
        .map(({ target, kind }) => [target, kind]),
    );
  }
}
