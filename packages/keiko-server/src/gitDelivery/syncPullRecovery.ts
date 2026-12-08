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
}

export interface PullRecoveryPorts {
  readonly run: (args: readonly string[]) => Promise<GitProcessResult>;
  /**
   * The undo itself, run as the pull ran: with the person's own Git configuration, hooks off. Each
   * read stays on `run`; a recovery given no abort port aborts through `run`.
   */
  readonly abort?: ((args: readonly string[]) => Promise<GitProcessResult>) | undefined;
  readonly operationInProgress: () => Promise<GitOperationInProgressKind | undefined>;
  /** Whether a path is one Keiko may show a person. */
  readonly nameable: (path: string) => boolean;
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
 * After a strategy pull that did not succeed: when it left a merge or rebase in progress, reads the
 * conflicted files and aborts it. Undefined when nothing was left in progress (the pull stopped
 * before it changed anything). A head Keiko could not read before the pull can never be proven
 * restored, and an operation state Keiko cannot read throws to the caller, which reports it.
 */
export async function recoverStoppedPull(
  ports: PullRecoveryPorts,
  headBefore: string | undefined,
): Promise<PullConflictRecovery | undefined> {
  const kind = await ports.operationInProgress();
  if (kind === undefined) return undefined;
  const conflicts = await conflictedFiles(ports);
  const aborted = await (ports.abort ?? ports.run)(ABORT_ARGS[kind]);
  const left = await ports.operationInProgress();
  const headAfter = await readHeadCommit(ports.run);
  const restored =
    aborted.exitCode === 0 &&
    left === undefined &&
    headBefore !== undefined &&
    headAfter === headBefore;
  return { files: conflicts.files, fileCount: conflicts.count, restored };
}

/** What a strategy pull that stopped in the middle of a merge or rebase reports after the undo. */
export interface StoppedPullReport<R extends string> {
  readonly outcome: "blocked" | "failed";
  readonly reason: R | "pull-abort-failed" | "pull-conflicts";
  readonly paths?: readonly string[];
}

/**
 * Only a stop with conflicted files is a conflict; a timeout or any other stop keeps its own outcome
 * once undone, and an undo Keiko could not prove is a failure that names the files it found.
 */
export function stoppedPullReport<R extends string>(
  conflict: PullConflictRecovery,
  outcome: R,
): StoppedPullReport<R> {
  if (!conflict.restored)
    return { outcome: "failed", reason: "pull-abort-failed", paths: conflict.files };
  if (conflict.fileCount === 0) return { outcome: "failed", reason: outcome };
  return { outcome: "blocked", reason: "pull-conflicts", paths: conflict.files };
}
