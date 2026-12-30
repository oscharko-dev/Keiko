import type { GitChangedFile, GitRepositoryStatusResponse } from "@oscharko-dev/keiko-contracts";

// The wire contract also serves older servers. A paired Git window requires a verified owner.
type PairedStatus = GitRepositoryStatusResponse & {
  readonly commitDraftOwner: string;
  readonly repositoryRoot: string;
};

export function gitStatus(
  root: string,
  branch: string | undefined,
  changes: readonly GitChangedFile[] = [],
): PairedStatus {
  return {
    schemaVersion: "1",
    root,
    repositoryRoot: root,
    state: "available",
    available: true,
    commitDraftOwner: "a".repeat(64),
    branch,
    detached: branch === undefined,
    clean: changes.length === 0,
    stagedCount: changes.filter((change) => change.staged).length,
    unstagedCount: changes.filter((change) => change.unstaged).length,
    untrackedCount: changes.filter((change) => change.untracked).length,
    conflictedCount: changes.filter((change) => change.conflicted).length,
    changes,
    truncated: false,
    maxChanges: 500,
  };
}
