import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import {
  admittedDecisionRevision,
  decisionRecord,
  isStorableRepositoryId,
  withdrawRepositoryDecisionInTransaction,
} from "./repositoryDecision.js";
import { withImmediateTransaction } from "./transaction.js";
import type { WindowsRunChoiceRecord, WindowsRunChoiceUpdate } from "./types.js";

// Whether the runs of one repository work like OpenCode alone on Windows. Nothing stored means
// Keiko's sandbox. Going back to the sandbox is the narrowing answer, so it is never refused as stale.
// A choice is found by the repository's id, which follows the folder's name, and carries the identity
// of the folder itself: a reader lets it count only for that folder. It names the registered project
// it was made for, which it ends with whatever the folder is called by then.
const TABLE = { name: "windows_run_choice", column: "standalone" } as const;

export function readWindowsRunChoice(
  db: DatabaseSync,
  repositoryId: string,
): WindowsRunChoiceRecord | undefined {
  if (!isStorableRepositoryId(repositoryId)) return undefined;
  const row = db
    .prepare(
      `SELECT repository_id, standalone AS granted, revision, folder_identity
       FROM windows_run_choice WHERE repository_id = ?`,
    )
    .get(repositoryId);
  return storedChoice(row);
}

/** The saved preference for an exact project registration when its root cannot be resolved. */
export function readWindowsRunChoiceForRegisteredProject(
  db: DatabaseSync,
  projectPath: string,
  repositoryId: string | null = null,
): WindowsRunChoiceRecord | undefined {
  const row = db
    .prepare(
      `SELECT repository_id, standalone AS granted, revision, folder_identity
       FROM windows_run_choice
       WHERE project_path = ? AND (? IS NULL OR repository_id = ?)
       ORDER BY standalone DESC, revision DESC, repository_id LIMIT 1`,
    )
    .get(projectPath, repositoryId, repositoryId);
  return storedChoice(row);
}

function storedChoice(
  row: Readonly<Record<string, SQLOutputValue>> | undefined,
): WindowsRunChoiceRecord | undefined {
  const record = decisionRecord(row);
  if (record === undefined) return undefined;
  const identity = row?.folder_identity;
  return {
    repositoryId: record.repositoryId,
    choice: record.granted ? "standalone" : "sandbox",
    revision: record.revision,
    folderIdentity: typeof identity === "string" ? identity : undefined,
  };
}

/**
 * One project has one choice, and so has one folder: an accepted choice ends what either stored under
 * another folder name. The way out of the sandbox needs a folder that can be recognised again.
 */
export function updateWindowsRunChoice(
  db: DatabaseSync,
  update: WindowsRunChoiceUpdate,
  updatedAt: string,
): WindowsRunChoiceRecord | undefined {
  const { repositoryId, projectPath, folderIdentity, choice, expectedRevision } = update;
  const granted = choice === "standalone";
  if (!isStorableRepositoryId(repositoryId)) return undefined;
  if (granted && folderIdentity === undefined) return undefined;
  return withImmediateTransaction(db, () => {
    const next = { repositoryId, granted, expectedRevision };
    const revision = admittedDecisionRevision(db, TABLE, next);
    if (revision === undefined) return undefined;
    const identity = folderIdentity ?? null;
    db.prepare(
      `UPDATE windows_run_choice SET standalone = 0, revision = revision + 1, updated_at = ?
       WHERE (project_path = ? OR folder_identity = ?) AND repository_id <> ? AND standalone = 1`,
    ).run(updatedAt, projectPath, identity, repositoryId);
    db.prepare(
      `INSERT INTO windows_run_choice
         (repository_id, project_path, folder_identity, standalone, revision, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(repository_id) DO UPDATE SET project_path = excluded.project_path,
         folder_identity = excluded.folder_identity, standalone = excluded.standalone,
         revision = excluded.revision, updated_at = excluded.updated_at`,
    ).run(repositoryId, projectPath, identity, granted ? 1 : 0, revision, updatedAt);
    return { repositoryId, choice, revision, folderIdentity };
  });
}

/**
 * Ends the project's choices with its removal, so a later folder at any of its paths starts anew:
 * those made for this registration, and those stored under an id the removal knows as its own.
 */
export function endRemovedProjectChoicesInTransaction(
  db: DatabaseSync,
  projectPath: string,
  repositoryIds: readonly string[],
  updatedAt: string,
): void {
  db.prepare(
    `UPDATE windows_run_choice SET standalone = 0, revision = revision + 1, updated_at = ?
     WHERE project_path = ? AND standalone = 1`,
  ).run(updatedAt, projectPath);
  for (const repositoryId of repositoryIds)
    withdrawRepositoryDecisionInTransaction(db, TABLE, repositoryId, updatedAt);
}
