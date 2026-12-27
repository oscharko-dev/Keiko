// Deterministic naming/identity rules for managed task workspaces (Issue #445, Epic #443).
//
// Every identifier is a PURE function of (repository root, task id) so provisioning is idempotent: a
// retry for the same task in the same repository derives the identical workspace id, task branch, and
// managed worktree directory, and therefore resolves to the SAME persisted WorkspaceInstance instead
// of a duplicate (AC3). Ids are content-free: opaque hash-derived tokens, never source text.

import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  TASK_WORKSPACE_ID_DIGEST_LENGTH,
  TASK_WORKSPACE_ID_PREFIX,
} from "@oscharko-dev/keiko-contracts/task-workspace";

const REPOSITORY_ID_PREFIX = "repo_";
const TASK_BRANCH_PREFIX = "keiko/task/";

// The separator between the two id fields when deriving the workspace id. The repository id is a
// fixed-format `repo_<16 hex>` token that can never contain a space, so the field boundary stays
// unambiguous regardless of task-id content and distinct (repo, task) pairs cannot collide.
const ID_FIELD_SEPARATOR = "\0";

// The marker file Keiko writes into the managed-worktree root to prove it owns that directory before
// writing any worktree under it (SC2). Its presence is a precondition for provisioning.
export const MANAGED_ROOT_MARKER_FILENAME = ".keiko-managed-root";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// A stable, content-free id for a repository, derived from its realpath'd root. Same repository →
// same id across restarts and across tasks.
export function deriveRepositoryId(repositoryRoot: string): string {
  return REPOSITORY_ID_PREFIX + sha256Hex(repositoryRoot).slice(0, 16);
}

// The idempotency key for a task workspace. Deterministic in (repositoryId, taskId): the separator
// keeps the two fields unambiguous so distinct (repo, task) pairs cannot collide by concatenation.
export function deriveWorkspaceId(input: {
  readonly repositoryId: string;
  readonly taskId: string;
}): string {
  return (
    TASK_WORKSPACE_ID_PREFIX +
    sha256Hex(`${input.repositoryId}${ID_FIELD_SEPARATOR}${input.taskId}`).slice(
      0,
      TASK_WORKSPACE_ID_DIGEST_LENGTH,
    )
  );
}

// Trims leading/trailing characters found in `edgeChars` without a regex: `/^[-.]+/` and
// `/[-.]+$/` pair an unbounded quantifier with an anchor, a shape SonarCloud (S8786) flags on
// sight even though this small, fixed character class has no ambiguity of its own. A plain
// index scan can't backtrack at all.
function trimEdgeChars(value: string, edgeChars: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && edgeChars.includes(value[start] ?? "")) start++;
  while (end > start && edgeChars.includes(value[end - 1] ?? "")) end--;
  return value.slice(start, end);
}

// Slugifies an arbitrary task id into the bounded git-ref-safe character set, collapsing runs of
// unsafe characters and trimming separators. Empty/degenerate input falls back to "task".
function slugifyTaskId(taskId: string): string {
  const slug = trimEdgeChars(
    taskId
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/-+/gu, "-"),
    "-.",
  ).slice(0, 40);
  return slug.length === 0 ? "task" : slug;
}

// The dedicated task branch name: `keiko/task/<slug>-<hash8>`. The slug keeps the branch
// human-recognizable; the deterministic 8-char hash suffix of the raw task id guarantees uniqueness
// even when two different task ids slugify to the same string, and keeps the result stable across
// retries. The shape always satisfies the worktree adapter's `isSafeGitRefName` allowlist.
export function deriveTaskBranchName(input: { readonly taskId: string }): string {
  const suffix = sha256Hex(input.taskId).slice(0, 8);
  return `${TASK_BRANCH_PREFIX}${slugifyTaskId(input.taskId)}-${suffix}`;
}

// The managed worktree directory: `<managedRoot>/<repositoryId>/<workspaceId>`. Both path segments
// are hash-derived opaque tokens (no traversal, no separators), so the join stays inside managedRoot;
// the server still enforces lexical + realpath containment before writing (defense in depth).
export function deriveManagedWorktreePath(input: {
  readonly managedRoot: string;
  readonly repositoryId: string;
  readonly workspaceId: string;
}): string {
  return join(input.managedRoot, input.repositoryId, input.workspaceId);
}
