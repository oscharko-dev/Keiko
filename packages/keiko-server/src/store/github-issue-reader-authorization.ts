import type { DatabaseSync } from "node:sqlite";

import {
  readRepositoryDecision,
  updateRepositoryDecision,
  withdrawRepositoryDecisionInTransaction,
  type RepositoryDecisionRecord,
} from "./repositoryDecision.js";
import type { GitHubIssueReaderAuthorizationRecord } from "./types.js";

const TABLE = { name: "github_issue_reader_authorization", column: "authorized" } as const;

function authorizationRecord(
  record: RepositoryDecisionRecord | undefined,
): GitHubIssueReaderAuthorizationRecord | undefined {
  if (record === undefined) return undefined;
  const { repositoryId, granted, revision } = record;
  return { repositoryId, authorized: granted, revision };
}

export function readGitHubIssueReaderAuthorization(
  db: DatabaseSync,
  repositoryId: string,
): GitHubIssueReaderAuthorizationRecord | undefined {
  return authorizationRecord(readRepositoryDecision(db, TABLE, repositoryId));
}

export function updateGitHubIssueReaderAuthorization(
  db: DatabaseSync,
  repositoryId: string,
  authorized: boolean,
  expectedRevision: number,
  updatedAt: string,
): GitHubIssueReaderAuthorizationRecord | undefined {
  return authorizationRecord(
    updateRepositoryDecision(db, TABLE, {
      repositoryId,
      granted: authorized,
      expectedRevision,
      updatedAt,
    }),
  );
}

/** Ends the grant with the repository's removal; see the shared rule for what that keeps. */
export function revokeGitHubIssueReaderAuthorizationInTransaction(
  db: DatabaseSync,
  repositoryId: string,
  updatedAt: string,
): boolean {
  return withdrawRepositoryDecisionInTransaction(db, TABLE, repositoryId, updatedAt);
}
