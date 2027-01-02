// Read-only Git repository summary + remotes wire contract (Issue #1573, Epic #1572).
// Pure types + validation helpers only: no filesystem, no process, no clock, no crypto.
// Reuses GitRepositoryState / GitReadUnavailableReason / GitRepositoryValidation from git-repository.

import type {
  GitOperationInProgress,
  GitRepositoryState,
  GitReadUnavailableReason,
  GitRepositoryValidation,
} from "./git-repository.js";
import { githubConnectionEndpoints } from "./github-connection-url.js";
import { isGitHubOwnerAndRepo } from "./github-issue-reference.js";
import {
  GIT_REPOSITORY_STATES,
  validateGitBranchState,
  validateGitReadOptionals,
  validateHeadState,
} from "./git-repository.js";

export const GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION = "1" as const;

/** The GitHub repository a remote belongs to, decided by the server and never from the address. */
export interface GitRemoteGitHubRepository {
  /** Web root of github.com or of the connected GitHub server, without a trailing slash. */
  readonly webUrl: string;
  readonly ownerAndRepo: string;
}

export interface GitRemoteSummary {
  readonly name: string;
  readonly fetchUrl?: string | undefined;
  readonly pushUrl?: string | undefined;
  /** Where a fetch really connects when the person's Git settings redirect it; no sign-in part. */
  readonly redirectedTo?: string | undefined;
  /** The same for a push. */
  readonly pushRedirectedTo?: string | undefined;
  /** Absent when the remote is not on github.com and no GitHub Pod holds its repository. */
  readonly github?: GitRemoteGitHubRepository | undefined;
  /** Connection data could not be read, so this remote's GitHub identity is unknown. */
  readonly githubUnavailable?: true;
}

export interface GitRepositorySummaryRemote {
  readonly name: string;
}

export interface GitUpstreamSummary {
  readonly ref: string; // e.g. "origin/main"
  /** The branch still names an upstream whose tracking ref is absent. */
  readonly gone?: true | undefined;
  readonly remote?: string | undefined;
  readonly branch?: string | undefined;
}

export interface GitLastSyncMetadata {
  readonly lastFetchAtMs?: number | undefined; // FETCH_HEAD mtime when available
}

export interface GitRepositorySummary {
  readonly schemaVersion: typeof GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION;
  readonly root: string;
  readonly repositoryRoot?: string | undefined;
  readonly state: GitRepositoryState;
  readonly available: boolean;
  readonly reason?: GitReadUnavailableReason | undefined;
  readonly message?: string | undefined;
  readonly branch?: string | undefined;
  readonly detached: boolean;
  /** The commit HEAD names; absent on an unborn branch. A detached HEAD is named by it. */
  readonly headCommit?: string | undefined;
  /** The merge, rebase, cherry-pick or revert the repository is in the middle of, if any. */
  readonly operationInProgress?: GitOperationInProgress | undefined;
  readonly upstream?: GitUpstreamSummary | undefined;
  readonly ahead: number;
  readonly behind: number;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly conflictedCount: number;
  readonly clean: boolean;
  readonly remotes: readonly GitRepositorySummaryRemote[];
  readonly lastSync?: GitLastSyncMetadata | undefined;
  readonly truncated: boolean;
}

// Dedicated remotes response for GET /api/git/remotes (reuses GitRemoteSummary).
export interface GitRemotesResponse {
  readonly schemaVersion: typeof GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION;
  readonly root: string;
  readonly repositoryRoot?: string | undefined;
  readonly state: GitRepositoryState;
  readonly available: boolean;
  readonly reason?: GitReadUnavailableReason | undefined;
  readonly remotes: readonly GitRemoteSummary[];
  readonly truncated: boolean;
}

export type GitRepositorySummaryValidation = GitRepositoryValidation; // reuse ok/fail shape

function isRecord(input: unknown): input is Readonly<Record<string, unknown>> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function isString(input: unknown): input is string {
  return typeof input === "string";
}

function isBoolean(input: unknown): input is boolean {
  return typeof input === "boolean";
}

function isNonNegativeInteger(input: unknown): input is number {
  return typeof input === "number" && Number.isInteger(input) && input >= 0;
}

// KEIKO-0904: bound a remote URL string on the wire in both length and content. Reject a URL
// carrying embedded userinfo (username or password) so a leaked fetchUrl/pushUrl cannot cross
// the redaction boundary the summary path already enforces by rejecting URLs outright. Length
// bounded at 2048 bytes — well above the longest real Git remote URL in the wild and short
// enough that the validator cannot be turned into a DoS amplifier by a very long echoed string.
//
// Two shapes `git remote -v` emits that `new URL()` cannot parse but ARE canonical and never
// carry a secret:
//   1. scp-like SSH:   git@github.com:org/repo.git    (git-scp form, RFC 3986 non-conformant)
//   2. ssh:// with SVC user:   ssh://git@github.com/org/repo.git  (username is the well-known
//      passwordless service account, not a credential)
// Both are the DEFAULT shape produced by `git clone git@...` and `git clone ssh://git@...` —
// rejecting them here would false-positive most SSH remotes.
const REMOTE_URL_MAX_CHARS = 2_048;
const SCP_LIKE_SSH_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]*$/u;
const SSH_SERVICE_USERS: ReadonlySet<string> = new Set(["git", "hg", "svn"]);

function isSafeRemoteUrl(value: string): boolean {
  if (value.length === 0 || value.length > REMOTE_URL_MAX_CHARS) return false;
  // scp-like SSH remotes never carry a password; the "user" part before `@` is always the
  // service account. Accept and stop before new URL() throws.
  if (SCP_LIKE_SSH_RE.test(value)) return true;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.password !== "") return false;
  if (parsed.username !== "" && !SSH_SERVICE_USERS.has(parsed.username)) return false;
  return true;
}

// KEIKO-0904: keep the per-field URL validation in its own helper so validateRemote stays under
// the complexity cap.
function validateRemoteUrl(
  input: Record<string, unknown>,
  field: "fetchUrl" | "pushUrl",
  reasons: string[],
  index: number,
): void {
  const value = input[field];
  if (value === undefined) return;
  if (!isString(value)) {
    reasons.push(`remotes[${String(index)}].${field} must be a string when present`);
    return;
  }
  if (!isSafeRemoteUrl(value)) {
    reasons.push(`remotes[${String(index)}].${field} is not a redaction-safe URL`);
  }
}

function isRemoteGitHubRepository(value: unknown): value is GitRemoteGitHubRepository {
  if (!isRecord(value) || !isString(value.webUrl) || !isString(value.ownerAndRepo)) return false;
  return (
    githubConnectionEndpoints(value.webUrl)?.webUrl === value.webUrl &&
    isGitHubOwnerAndRepo(value.ownerAndRepo)
  );
}

function validateRemoteGitHub(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
  index: number,
  allowed: boolean,
): void {
  if (input.github === undefined) return;
  if (!allowed) reasons.push(`remotes[${String(index)}].github is not allowed in summary`);
  else if (!isRemoteGitHubRepository(input.github))
    reasons.push(`remotes[${String(index)}].github must be { webUrl, ownerAndRepo } when present`);
}

function validateRemote(
  input: unknown,
  reasons: string[],
  index: number,
  options: { readonly allowUrls: boolean },
): void {
  if (!isRecord(input)) {
    reasons.push(`remotes[${String(index)}] must be an object`);
    return;
  }
  if (!isString(input.name)) reasons.push(`remotes[${String(index)}].name must be a string`);
  validateRemoteGitHub(input, reasons, index, options.allowUrls);
  if (!options.allowUrls) {
    if (input.fetchUrl !== undefined) {
      reasons.push(`remotes[${String(index)}].fetchUrl is not allowed in summary`);
    }
    if (input.pushUrl !== undefined) {
      reasons.push(`remotes[${String(index)}].pushUrl is not allowed in summary`);
    }
    return;
  }
  validateRemoteUrl(input, "fetchUrl", reasons, index);
  validateRemoteUrl(input, "pushUrl", reasons, index);
}

function validateRemotesArray(
  input: unknown,
  reasons: string[],
  options: { readonly allowUrls: boolean },
): void {
  if (!Array.isArray(input)) {
    reasons.push("remotes must be an array");
    return;
  }
  input.forEach((remote, index) => {
    validateRemote(remote, reasons, index, options);
  });
}

// The producer (keiko-server gitPorcelainStatus.ts parseUpstreamRef) emits either { ref } alone or
// { ref, remote, branch } together -- remote/branch are always both present or both absent, never
// one without the other. Exported: git-sync.ts's GitSyncPreview.upstream is populated from the same
// parsePorcelainV2Branch parser (via syncExecution.ts), so it shares this exact shape rather than
// needing its own copy of the guard.
export function isGitUpstreamSummary(value: unknown): value is GitUpstreamSummary {
  if (!isRecord(value)) return false;
  if (!isString(value.ref) || (value.gone !== undefined && value.gone !== true)) return false;
  if (value.remote === undefined && value.branch === undefined) return true;
  return isString(value.remote) && isString(value.branch);
}

// The producer (keiko-server gitRepositoryReads.ts readLastSync) emits either undefined or
// { lastFetchAtMs } from Math.round(fs.stat(...).mtimeMs), always a non-negative integer.
function isGitLastSyncMetadata(value: unknown): value is GitLastSyncMetadata {
  if (!isRecord(value)) return false;
  return value.lastFetchAtMs === undefined || isNonNegativeInteger(value.lastFetchAtMs);
}

function validateSummaryBranchFields(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  validateGitBranchState(input, reasons);
  if (input.upstream !== undefined && !isGitUpstreamSummary(input.upstream)) {
    reasons.push("upstream must be { ref, remote?, branch? } when present");
  }
  if (input.lastSync !== undefined && !isGitLastSyncMetadata(input.lastSync)) {
    reasons.push("lastSync must be { lastFetchAtMs? } when present");
  }
}

function validateSummaryCounters(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (!isBoolean(input.truncated)) reasons.push("truncated must be a boolean");
  for (const key of [
    "ahead",
    "behind",
    "stagedCount",
    "unstagedCount",
    "untrackedCount",
    "conflictedCount",
  ] as const) {
    if (!isNonNegativeInteger(input[key])) reasons.push(`${key} must be a non-negative integer`);
  }
  validateHeadState(input, reasons);
}

// The schema version, root and state every summary-family response carries, then its optionals.
function validateRepositoryEnvelope(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
  checkMessage: boolean,
): void {
  if (input.schemaVersion !== GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION) {
    reasons.push("schemaVersion invalid");
  }
  if (!isString(input.root)) reasons.push("root must be a string");
  if (!GIT_REPOSITORY_STATES.includes(input.state as GitRepositoryState)) {
    reasons.push("state invalid");
  }
  validateGitReadOptionals(input, reasons, { checkMessage });
}

// The summary is a compact wire envelope with required counters, ahead/behind, and a remotes
// array; keeping the validator in one place makes failure messages predictable for callers.
export function validateGitRepositorySummary(input: unknown): GitRepositoryValidation {
  const reasons: string[] = [];
  if (!isRecord(input)) return { ok: false, reasons: ["response must be an object"] };
  validateRepositoryEnvelope(input, reasons, true);
  validateSummaryBranchFields(input, reasons);
  validateSummaryCounters(input, reasons);
  validateRemotesArray(input.remotes, reasons, { allowUrls: false });
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

export function validateGitRemotesResponse(input: unknown): GitRepositoryValidation {
  const reasons: string[] = [];
  if (!isRecord(input)) return { ok: false, reasons: ["response must be an object"] };
  validateRepositoryEnvelope(input, reasons, false);
  if (!isBoolean(input.available)) reasons.push("available must be a boolean");
  if (!isBoolean(input.truncated)) reasons.push("truncated must be a boolean");
  validateRemotesArray(input.remotes, reasons, { allowUrls: true });
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}
