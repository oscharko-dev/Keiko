import type { DatabaseSync } from "node:sqlite";

// One yes-or-no decision a person made for one repository, kept with a revision. "Yes" is always the
// wider answer (more access, less protection), so only "yes" needs a caller who saw the current state.

export interface RepositoryDecisionRecord {
  readonly repositoryId: string;
  readonly granted: boolean;
  readonly revision: number;
}

/** The closed list of decision tables; their names are the only text that reaches the SQL. */
export type RepositoryDecisionTable =
  | { readonly name: "github_issue_reader_authorization"; readonly column: "authorized" }
  | { readonly name: "windows_run_choice"; readonly column: "standalone" };

// The repository identity the task workspace already derives (`deriveRepositoryId`): a fixed prefix
// plus a truncated sha256 of the repository root. Bounding it here keeps an unbounded or
// path-shaped value out of the database even if a caller above ever stops deriving it.
const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export function isStorableRepositoryId(value: string): boolean {
  return REPOSITORY_ID.test(value);
}

/** Reads one row of a decision table whose yes-or-no column is selected as `granted`. */
export function decisionRecord(row: unknown): RepositoryDecisionRecord | undefined {
  if (typeof row !== "object" || row === null) return undefined;
  const { repository_id: repositoryId, granted, revision } = row as Record<string, unknown>;
  if (
    typeof repositoryId !== "string" ||
    (granted !== 0 && granted !== 1) ||
    !Number.isSafeInteger(revision) ||
    Number(revision) < 0
  ) {
    return undefined;
  }
  return { repositoryId, granted: granted === 1, revision: Number(revision) };
}

export function readRepositoryDecision(
  db: DatabaseSync,
  table: RepositoryDecisionTable,
  repositoryId: string,
): RepositoryDecisionRecord | undefined {
  if (!isStorableRepositoryId(repositoryId)) return undefined;
  const row = db
    .prepare(
      `SELECT repository_id, ${table.column} AS granted, revision FROM ${table.name} WHERE repository_id = ?`,
    )
    .get(repositoryId);
  return decisionRecord(row);
}

/**
 * The revision a write would store, or undefined when it is refused. Read inside the write's own
 * transaction.
 */
export function admittedDecisionRevision(
  db: DatabaseSync,
  table: RepositoryDecisionTable,
  next: Pick<RepositoryDecisionRecord, "repositoryId" | "granted"> & {
    readonly expectedRevision: number;
  },
): number | undefined {
  const currentRevision = readRepositoryDecision(db, table, next.repositoryId)?.revision ?? 0;
  if (next.granted && next.expectedRevision !== currentRevision) return undefined;
  return currentRevision + 1;
}

/**
 * Conditional write against the caller's observed revision.
 *
 * Taking a decision back is always admitted, whatever revision the caller last saw. Only GRANTING
 * requires the caller to have seen the current state, so a stale client cannot widen again what
 * someone else has just withdrawn, while a stale withdrawal, which can only ever narrow, is never
 * rejected on staleness grounds. This is the same asymmetry `updateMemoryAutonomyPolicy` applies to
 * a strictly safer downgrade.
 */
export function updateRepositoryDecision(
  db: DatabaseSync,
  // A Windows run choice also names its project and folder, so its own module writes it.
  table: Exclude<RepositoryDecisionTable, { readonly name: "windows_run_choice" }>,
  next: {
    readonly repositoryId: string;
    readonly granted: boolean;
    readonly expectedRevision: number;
    readonly updatedAt: string;
  },
): RepositoryDecisionRecord | undefined {
  const { repositoryId, granted } = next;
  if (!isStorableRepositoryId(repositoryId)) return undefined;
  db.exec("BEGIN IMMEDIATE");
  try {
    const revision = admittedDecisionRevision(db, table, next);
    if (revision === undefined) {
      db.exec("COMMIT");
      return undefined;
    }
    db.prepare(
      `INSERT INTO ${table.name} (repository_id, ${table.column}, revision, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(repository_id) DO UPDATE SET ${table.column} = excluded.${table.column},
         revision = excluded.revision, updated_at = excluded.updated_at`,
    ).run(repositoryId, granted ? 1 : 0, revision, next.updatedAt);
    db.exec("COMMIT");
    return { repositoryId, granted, revision };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Takes a decision back inside the caller's open transaction, so a repository's removal and the end
 * of what was decided for it are one atomic write. The revision moves on (a stale client can never
 * grant over it) and an absent or already withdrawn decision stays untouched. True when one ended.
 */
export function withdrawRepositoryDecisionInTransaction(
  db: DatabaseSync,
  table: RepositoryDecisionTable,
  repositoryId: string,
  updatedAt: string,
): boolean {
  if (!isStorableRepositoryId(repositoryId)) return false;
  const result = db
    .prepare(
      `UPDATE ${table.name}
       SET ${table.column} = 0, revision = revision + 1, updated_at = ?
       WHERE repository_id = ? AND ${table.column} = 1`,
    )
    .run(updatedAt, repositoryId);
  return Number(result.changes) > 0;
}
