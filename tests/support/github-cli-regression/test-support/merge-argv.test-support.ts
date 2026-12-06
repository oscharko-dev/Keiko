import type { CommandRule, GitDeliveryMergeStrategyHint } from "@oscharko-dev/keiko-contracts";
import type {
  GitMergeExecRequest,
  GitMergeReadinessRequest,
  GitBranchProtectionRequest,
} from "../../../../packages/keiko-tools/src/git-merge-gateway.js";

// ─── Dedicated gh-api allowlist ──────────────────────────────────────────────────────────────────────
// A closed allowlist permitting ONLY the `api` subcommand of `gh`. Structurally separate from the git
// mutation rules, the publish rules, and the PR rules. The specific REST endpoints/methods (the merge
// PUT, the readiness GETs, and the guarded branch DELETE) are enforced by the pure argv builders below;
// the allowlist denies any flag that could read an arbitrary file (`--input`) or paginate.

export const GIT_MERGE_ALLOWED_SUBCOMMANDS: readonly string[] = Object.freeze(["api"]);

export const GIT_MERGE_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "gh",
    allowedSubcommands: GIT_MERGE_ALLOWED_SUBCOMMANDS,
    valueFlags: Object.freeze([
      "--method",
      "-X",
      "--hostname",
      "--jq",
      "-q",
      "-f",
      "--raw-field",
      "-F",
      "--field",
      "-H",
      "--header",
    ]),
    denyFlags: Object.freeze(["--input", "--paginate"]),
  },
]);

// ─── Pure argv builders (merge PUT, readiness GETs, guarded branch DELETE) ────────────────────────────

export class GitMergeArgvError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GitMergeArgvError";
  }
}

// NUL + the C0 control range + DEL, enumerated via \u escapes (no literal control chars in
// source). A ref / repo slug never legitimately contains one.
// eslint-disable-next-line no-control-regex -- intentionally matches control chars to REJECT them
const REF_CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
const OWNER_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const PR_NUMBER_RE = /^[1-9]\d{0,9}$/;
const SHA_RE = /^[0-9a-fA-F]{7,64}$/;

function assertRef(value: string, label: string): string {
  if (value === "" || value.startsWith("-") || REF_CONTROL_CHAR.test(value) || /[\s:]/u.test(value))
    throw new GitMergeArgvError(
      `${label} must be a nonempty ref without controls, whitespace or colon`,
    );
  return value;
}

function assertOwnerAndRepo(value: string): string {
  if (!OWNER_REPO_RE.test(value)) {
    throw new GitMergeArgvError('ownerAndRepo must match "owner/repo"');
  }
  return value;
}

function assertPrNumber(value: string): string {
  if (!PR_NUMBER_RE.test(value)) {
    throw new GitMergeArgvError("prExternalId must be a positive PR number");
  }
  return value;
}

function assertSha(value: string): string {
  if (!SHA_RE.test(value)) {
    throw new GitMergeArgvError("expectedHeadRefHash must be a hex commit SHA");
  }
  return value;
}

// Content-free GitHub `merge_method` for each strategy hint. provider-default omits the field so GitHub
// uses the repository's default merge method. Total Record: a new strategy is a compile error here.
const MERGE_METHOD_BY_STRATEGY: Readonly<Record<GitDeliveryMergeStrategyHint, string | undefined>> =
  {
    squash: "squash",
    rebase: "rebase",
    "merge-commit": "merge",
    "provider-default": undefined,
  };

// `gh api --method PUT /repos/{owner}/{repo}/pulls/{number}/merge [-f merge_method=…] [-f sha=…] --jq .merged`.
// The merge endpoint is metadata-only from this builder's perspective: it never reads a file or paginates.
export function buildMergeArgv(req: GitMergeExecRequest): readonly string[] {
  const repo = assertOwnerAndRepo(req.ownerAndRepo);
  const number = assertPrNumber(req.prExternalId);
  const method = MERGE_METHOD_BY_STRATEGY[req.mergeStrategy];
  const argv: string[] = ["api", "--method", "PUT", `/repos/${repo}/pulls/${number}/merge`];
  if (method !== undefined) {
    argv.push("-f", `merge_method=${method}`);
  }
  if (req.expectedHeadRefHash !== undefined) {
    argv.push("-f", `sha=${assertSha(req.expectedHeadRefHash)}`);
  }
  argv.push("--jq", ".merged");
  return argv;
}

// `gh api /repos/{owner}/{repo}/pulls/{number} --jq <projection>`. Reads only the content-free fields the
// readiness mapper needs (state, merged, draft, mergeable, mergeable_state, base ref, head sha).
const PR_READINESS_JQ =
  "{state:.state,merged:.merged,draft:.draft,mergeable:.mergeable,mergeable_state:.mergeable_state,base:.base.ref,head:.head.sha,headRef:.head.ref}";

export function buildMergeReadinessArgv(req: GitMergeReadinessRequest): readonly string[] {
  const repo = assertOwnerAndRepo(req.ownerAndRepo);
  const number = assertPrNumber(req.prExternalId);
  return ["api", `/repos/${repo}/pulls/${number}`, "--jq", PR_READINESS_JQ];
}

// `gh api /repos/{owner}/{repo} --jq <projection>`. Reads the repository's allowed merge strategies.
const REPO_MERGE_CONFIG_JQ =
  "{squash:.allow_squash_merge,merge:.allow_merge_commit,rebase:.allow_rebase_merge}";

export function buildRepoMergeConfigArgv(
  req: Pick<GitMergeReadinessRequest, "ownerAndRepo">,
): readonly string[] {
  const repo = assertOwnerAndRepo(req.ownerAndRepo);
  return ["api", `/repos/${repo}`, "--jq", REPO_MERGE_CONFIG_JQ];
}

// `gh api /repos/{owner}/{repo}/commits/{sha}/check-runs --jq <projection>`. Reads the head commit's
// per-run status/conclusion from the modern Checks API (NOT the legacy combined-status endpoint this
// replaces): the legacy `/commits/{sha}/status` read reported only a single aggregate "state" string
// with no breakdown, so a caller could never tell "3 of 5 required checks passed" from "the one
// Actions summary check happened to succeed" — it just proxied a lossy verdict. Bounded to a single
// page (`per_page=100`, no `--paginate`, matching every other read in this gateway) since a commit
// with more than 100 check runs is not a shape this projection needs to enumerate exactly.
export function buildCheckRunsArgv(repoSlug: string, headSha: string): readonly string[] {
  const repo = assertOwnerAndRepo(repoSlug);
  const sha = assertSha(headSha);
  return [
    "api",
    `/repos/${repo}/commits/${sha}/check-runs?per_page=100`,
    "--jq",
    "[.check_runs[] | {id:.id,name:.name,providerId:.app.id,status:.status,conclusion:.conclusion}]",
  ];
}

// `gh api /repos/{owner}/{repo}/pulls/{number}/reviews --jq <projection>`. Reads the PR's review
// history (reviewer login + review state) so the caller can derive a REAL received-approval count
// instead of the previously hardcoded 0. GitHub does not dedupe by reviewer server-side (a reviewer's
// second review supersedes their first) — the caller must reduce this to "latest state per reviewer"
// (see `approvedReviewCountFrom` in git-merge-node.ts).
export function buildPullRequestReviewsArgv(req: GitMergeReadinessRequest): readonly string[] {
  const repo = assertOwnerAndRepo(req.ownerAndRepo);
  const number = assertPrNumber(req.prExternalId);
  return [
    "api",
    `/repos/${repo}/pulls/${number}/reviews?per_page=100`,
    "--jq",
    "[.[] | {user:.user.login, state:.state}]",
  ];
}

// `gh api /repos/{owner}/{repo}/branches/{branch}/protection --jq <projection>`. Reads the base
// branch's required-approving-review-count so the caller can derive a REAL required-approval count
// instead of the previously hardcoded 0. A 403 or opaque 404 cannot establish absence of requirements;
// the owning reader preserves unknown visibility and never substitutes a trusted zero count.
export function buildBranchProtectionRequiredReviewsArgv(
  req: GitBranchProtectionRequest,
): readonly string[] {
  const repo = assertOwnerAndRepo(req.ownerAndRepo);
  const branch = assertRef(req.baseBranchName, "baseBranchName");
  return [
    "api",
    `/repos/${repo}/branches/${branch}/protection`,
    "--jq",
    ".required_pull_request_reviews.required_approving_review_count // 0",
  ];
}

const BRANCH_PROTECTION_JQ =
  "{deletionAllowed:(.allow_deletions.enabled // false),forcePushAllowed:(.allow_force_pushes.enabled // false),linearHistoryRequired:(.required_linear_history.enabled // false),signaturesRequired:(.required_signatures.enabled // false),requiredReviewCount:(.required_pull_request_reviews.required_approving_review_count // 0),requiredChecks:[(.required_status_checks.checks // [])[] | {name:.context,providerId:.app_id}]}";

// Reads only the content-free branch rules needed to classify required checks. Provider-specific
// names and application identifiers are consumed inside the GitHub adapter and never cross the
// provider-neutral contract boundary.
export function buildBranchProtectionArgv(req: GitBranchProtectionRequest): readonly string[] {
  const repo = assertOwnerAndRepo(req.ownerAndRepo);
  const branch = assertRef(req.baseBranchName, "baseBranchName");
  return ["api", `/repos/${repo}/branches/${branch}/protection`, "--jq", BRANCH_PROTECTION_JQ];
}

export function buildBranchMetadataArgv(req: GitBranchProtectionRequest): readonly string[] {
  const repo = assertOwnerAndRepo(req.ownerAndRepo);
  const branch = encodeURIComponent(assertRef(req.baseBranchName, "baseBranchName"));
  return ["api", `/repos/${repo}/branches/${branch}`, "--jq", "{name,protected}"];
}

// `gh api --method DELETE /repos/{owner}/{repo}/git/refs/heads/{branch}`. The guarded branch deletion
// performed only after a successful merge when deleteBranchAfterMerge is set.
export function buildDeleteMergedBranchArgv(
  repoSlug: string,
  headBranchName: string,
): readonly string[] {
  const repo = assertOwnerAndRepo(repoSlug);
  const branch = assertRef(headBranchName, "headBranchName");
  return ["api", "--method", "DELETE", `/repos/${repo}/git/refs/heads/${branch}`];
}

// True iff the argv begins with the single allowed `api` subcommand. Lets tests prove the
// no-generic-fallback property structurally for the merge authority.
export function gitMergeArgvIsGoverned(argv: readonly string[]): boolean {
  return argv.length > 0 && GIT_MERGE_ALLOWED_SUBCOMMANDS.includes(argv[0] ?? "");
}
