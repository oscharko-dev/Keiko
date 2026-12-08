// Undoes a pull with an explicit strategy (rebase or merge) that stopped on a conflict, so the
// working tree is exactly as it was before the pull and the person learns which files conflicted.
// A pull that stops this way leaves Git in the middle of a merge or rebase; this module reads the
// conflicted files, aborts that operation and proves the abort restored the head and left no
// operation behind. Pure orchestration over an injected local Git run and state reader.

import type { GitOperationInProgressKind } from "@oscharko-dev/keiko-workspace/internal/git-index";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import type { GitProcessResult } from "../gitRoutes.js";

/** The most conflicted files one result names; the count still says how many there were. */
export const PULL_CONFLICT_FILES_MAX = 50;

/** What the recovery found and whether the repository is back as it was. */
export interface PullConflictRecovery {
  /** The conflicted files, up to the bound; a path Keiko may not name is counted, never listed. */
  readonly files: readonly string[];
  readonly fileCount: number;
  /** True when the abort ran, no operation is left in progress and HEAD is the commit it was. */
  readonly restored: boolean;
  /**
   * An operation was in progress that this pull did not start (the person began their own while
   * the pull waited on the network): it was left untouched, and nothing here was undone.
   */
  readonly foreign?: true;
}

/** What the pull that stopped was asked to create: the strategy and the branch it fetched. */
export interface StoppedPullKind {
  readonly strategy: "merge" | "rebase";
  /**
   * Whether Keiko's own join (the `git merge` or `git rebase` after the fetch) actually started: it
   * found no operation in progress immediately before it ran. A pull whose fetch failed never
   * started one, so whatever operation is there is the person's.
   */
  readonly joinStarted: boolean;
  /** The remote-tracking ref the pull joined, whose tip its merge or rebase names. */
  readonly tracking: string | undefined;
}

export interface PullRecoveryPorts {
  readonly run: (args: readonly string[]) => Promise<GitProcessResult>;
  /**
   * The undo itself, run as the pull ran: with the person's own Git configuration, hooks off. Each
   * read stays on `run`; a recovery given no abort port aborts through `run`.
   */
  readonly abort?: ((args: readonly string[]) => Promise<GitProcessResult>) | undefined;
  readonly operationInProgress: () => Promise<GitOperationInProgressKind | undefined>;
  /** The commit the operation in progress merges or rebases onto, when its state names one. */
  readonly operationTarget: (kind: GitOperationInProgressKind) => Promise<string | undefined>;
  /** Whether a path is one Keiko may show a person. */
  readonly nameable: (path: string) => boolean;
  /** Told once Keiko aborted a merge or rebase its own join left in progress, and how it ended. */
  readonly undone?: ((kind: "merge" | "rebase", restored: boolean) => void) | undefined;
}

/**
 * What one pull's join reports about itself, written by the join inside the pinned run and read by
 * the recovery after the run ends.
 */
export interface PullJoinWitness {
  /**
   * Asked immediately before the join runs: whether it may start. False when an operation is
   * already in progress (the person's own); the join then does not run and is not recorded.
   */
  readonly beforeJoin: (operationInProgress: () => Promise<boolean>) => Promise<boolean>;
  /**
   * Told after the join ran: Git refused to start it (exit 128, for example because the person
   * began a merge or rebase after the check), so no operation in progress is the join's.
   */
  readonly refusedToStart: () => void;
  /** Whether a join was started by this pull. */
  readonly started: () => boolean;
  /** The branch the pull was reviewed for; the join runs only while HEAD is still that branch. */
  readonly reviewedBranch?: string | undefined;
  /** Told when the join did not run because HEAD left the reviewed branch after the fetch. */
  readonly headChanged?: (() => void) | undefined;
}

/** What a join's witness is created with: the reviewed branch and who learns it was left. */
export interface PullJoinWitnessOptions {
  readonly reviewedBranch?: string | undefined;
  readonly onHeadChanged?: (() => void) | undefined;
}

export function createPullJoinWitness(options: PullJoinWitnessOptions = {}): PullJoinWitness {
  let started = false;
  return {
    reviewedBranch: options.reviewedBranch,
    headChanged: options.onHeadChanged,
    beforeJoin: async (operationInProgress): Promise<boolean> => {
      if (await operationInProgress()) return false;
      started = true;
      return true;
    },
    refusedToStart: (): void => {
      started = false;
    },
    started: () => started,
  };
}

/** The commit HEAD names now, or undefined on an unborn branch or an unreadable answer. */
export async function readHeadCommit(run: PullRecoveryPorts["run"]): Promise<string | undefined> {
  const result = await run(["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD"]);
  const sha = result.exitCode === 0 ? result.stdout.trim() : "";
  return isGitObjectId(sha) ? sha : undefined;
}

async function conflictedFiles(
  ports: PullRecoveryPorts,
): Promise<{ readonly files: readonly string[]; readonly count: number }> {
  const result = await ports.run(["diff", "--name-only", "--diff-filter=U", "-z"]);
  if (result.exitCode !== 0) return { files: [], count: 0 };
  const all = result.stdout.split("\0").filter((path) => path.length > 0);
  const nameable = all.filter((path) => ports.nameable(path));
  return { files: nameable.slice(0, PULL_CONFLICT_FILES_MAX), count: all.length };
}

const ABORT_ARGS: Readonly<Record<GitOperationInProgressKind, readonly string[]>> = {
  merge: ["merge", "--abort"],
  rebase: ["rebase", "--abort"],
  "cherry-pick": ["cherry-pick", "--abort"],
  revert: ["revert", "--abort"],
};

/**
 * Whether the operation in progress is the one this pull created: the strategy's own kind, onto the
 * tip of the branch the pull fetched. A pull never creates a cherry-pick or a revert, and a merge or
 * rebase the person began while the pull waited names another commit or another kind.
 */
async function startedByThisPull(
  ports: PullRecoveryPorts,
  kind: GitOperationInProgressKind,
  pull: StoppedPullKind,
): Promise<boolean> {
  if (kind !== pull.strategy || pull.tracking === undefined) return false;
  const result = await ports.run([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${pull.tracking}^{commit}`,
  ]);
  const tip = result.exitCode === 0 ? result.stdout.trim() : "";
  return isGitObjectId(tip) && (await ports.operationTarget(kind)) === tip;
}

/**
 * After a strategy pull that did not succeed: when it left the merge or rebase it creates in
 * progress, reads the conflicted files and aborts it. Undefined when nothing was left in progress
 * (the pull stopped before it changed anything). An operation that is not provably this pull's own
 * is never aborted: it is the person's, and the answer says so. A head Keiko could not read before
 * the pull can never be proven restored, and an operation state Keiko cannot read throws to the
 * caller, which reports it.
 */
export async function recoverStoppedPull(
  ports: PullRecoveryPorts,
  headBefore: string | undefined,
  pull: StoppedPullKind,
): Promise<PullConflictRecovery | undefined> {
  const kind = await ports.operationInProgress();
  if (kind === undefined) return undefined;
  // A join that never started (the fetch failed first) left nothing of Keiko's to undo.
  if (!pull.joinStarted || !(await startedByThisPull(ports, kind, pull)))
    return { files: [], fileCount: 0, restored: false, foreign: true };
  const conflicts = await conflictedFiles(ports);
  const restored = await abortOperation(ports, kind, headBefore);
  return { files: conflicts.files, fileCount: conflicts.count, restored };
}

/** Aborts the operation and proves it: the abort ran, nothing is left and HEAD is where it was. */
async function abortOperation(
  ports: PullRecoveryPorts,
  kind: GitOperationInProgressKind,
  headBefore: string | undefined,
): Promise<boolean> {
  const aborted = await (ports.abort ?? ports.run)(ABORT_ARGS[kind]);
  const left = await ports.operationInProgress();
  const headAfter = await readHeadCommit(ports.run);
  const restored =
    aborted.exitCode === 0 &&
    left === undefined &&
    headBefore !== undefined &&
    headAfter === headBefore;
  // A pull only ever starts a merge or a rebase, and that is all the abort here undoes.
  if (kind === "merge" || kind === "rebase") ports.undone?.(kind, restored);
  return restored;
}

/** What a strategy pull that stopped in the middle of a merge or rebase reports after the undo. */
export interface StoppedPullReport<R extends string> {
  readonly outcome: "blocked" | "failed";
  readonly reason: R | "pull-abort-failed" | "pull-conflicts" | "operation-in-progress";
  readonly paths?: readonly string[];
  /** How many files conflicted, also those the list leaves out (bounded or not nameable). */
  readonly pathCount?: number;
}

/**
 * Only a stop with conflicted files is a conflict; a timeout or any other stop keeps its own outcome
 * once undone, and an undo Keiko could not prove is a failure that names the files it found.
 */
export function stoppedPullReport<R extends string>(
  conflict: PullConflictRecovery,
  outcome: R,
): StoppedPullReport<R> {
  // The person's own merge or rebase is still there, untouched: neither undone nor a pull conflict.
  if (conflict.foreign === true) return { outcome: "blocked", reason: "operation-in-progress" };
  if (!conflict.restored)
    return {
      outcome: "failed",
      reason: "pull-abort-failed",
      paths: conflict.files,
      pathCount: conflict.fileCount,
    };
  if (conflict.fileCount === 0) return { outcome: "failed", reason: outcome };
  return {
    outcome: "blocked",
    reason: "pull-conflicts",
    paths: conflict.files,
    pathCount: conflict.fileCount,
  };
}
