import type {
  GitHubConnectionFailureReason,
  GitHubRepositoryPageRefusal,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";

type LocalRefusal =
  | "connector-scope-missing"
  | "github-diff-unavailable"
  | "github-response-unavailable"
  | "github-target-not-found"
  | "operation-not-supported"
  | "pull-request-changed"
  | "repository-outside-scope"
  | "search-window-limit"
  | "review-page-expired"
  | "unknown-operation";

type SupportedReadRefusal =
  GitHubConnectionFailureReason | GitHubRepositoryPageRefusal | LocalRefusal;

/**
 * What a model is told when it asks for a GitHub operation Keiko knows from the official inventory
 * but does not run yet. The grade and the reason travel with it, so the answer neither claims the
 * operation is absent from GitHub nor invents a way to do it.
 */
export const GITHUB_NOT_SUPPORTED_RULE =
  "Keiko does not support this GitHub operation yet. Tell the person so and give the grade and the reason. Do not say GitHub lacks it. Do not try another operation in its place unless the reason names the one to use.";

// Runtime catalog and Activity Log share one closed vocabulary. The rules below verify that
// the list also covers every native and local refusal accepted by the read provider.
export const GITHUB_READ_REFUSAL_REASONS = [
  "access-forbidden",
  "authorization-changed",
  "connection-changed",
  "connector-scope-missing",
  "credential-reflected",
  "github-diff-unavailable",
  "github-response-unavailable",
  "github-target-not-found",
  "github-unavailable",
  "invalid-arguments",
  "invalid-or-expired-token",
  "ip-allow-list-blocked",
  "missing-permission",
  "not-github-api",
  "operation-not-supported",
  "pull-request-changed",
  "primary-rate-limit",
  "redirect-refused",
  "repository-outside-scope",
  "repository-unavailable",
  "review-page-expired",
  "search-window-limit",
  "secondary-rate-limit",
  "sso-authorization-required",
  "target-refused",
  "tls-untrusted",
  "unknown-operation",
  "unreachable",
  "unsupported-enterprise-server",
] as const satisfies readonly SupportedReadRefusal[];

export type GitHubReadRefusal = (typeof GITHUB_READ_REFUSAL_REASONS)[number];

export const GITHUB_READ_REFUSAL_RULES = {
  "access-forbidden": "Use a connection whose token is allowed to perform this read.",
  "authorization-changed": "Ask the person to restore authority for this GitHub read.",
  "connection-changed": "Reload the current GitHub connection before retrying this read.",
  "connector-scope-missing":
    "Use a current connection and a Pod that is still bound to this session.",
  "credential-reflected":
    "The connection is unavailable because the response reflected a credential.",
  "github-diff-unavailable":
    "GitHub refused the combined diff. Tell the person so, and read one page of changed files or one file's patch instead of retrying it.",
  "github-response-unavailable": "No usable response was available. Report the missing data.",
  "github-target-not-found":
    "GitHub did not find this target: it does not exist, or the token may not see it. Tell the person so and ask them to check the number, name or path. Do not claim that the repository is unreachable: GitHub's answer does not show which it is.",
  "github-unavailable":
    "GitHub reports a problem on its side. Tell the person so and do not retry in this turn.",
  "invalid-arguments": "Use the declared arguments and types for this operation.",
  "ip-allow-list-blocked":
    "The organization's IP allow list blocks this machine. Ask the person to have the organization admin allow this machine's address.",
  "invalid-or-expired-token":
    "Ask the person to verify or replace the connection token in Settings.",
  "missing-permission":
    "Ask the person to grant the required read permission and verify the connection.",
  "not-github-api": "Use a verified GitHub API connection.",
  "operation-not-supported": GITHUB_NOT_SUPPORTED_RULE,
  "pull-request-changed":
    "The pull request changed after the first page was read. Tell the person so and read the list again from its first page.",
  "primary-rate-limit":
    "Do not retry before resetAt when present. Otherwise report the rate limit.",
  "redirect-refused": "Use the verified GitHub API endpoint without following a redirect.",
  "repository-outside-scope":
    "Only bound Pod repositories can be read. The person can add an allowed repository.",
  "repository-unavailable": "Use a repository that is available to this connection.",
  "review-page-expired": "Open a new summary or template list to continue from GitHub.",
  "search-window-limit":
    "Report the partial search and wait retryAfterSeconds before continuing the search cursor.",
  "secondary-rate-limit":
    "Wait at least retryAfterSeconds when present. Otherwise report the rate limit.",
  "sso-authorization-required": "Ask the person to authorize the token for organization SSO.",
  "target-refused": "Use the verified endpoint allowed by the local network policy.",
  "tls-untrusted": "Use a connection with a certificate trusted by the local network policy.",
  "unknown-operation": "Choose a read listed by GitHub discovery.",
  unreachable: "Report the unavailable GitHub API. Do not invent a result.",
  "unsupported-enterprise-server": "Use a supported GitHub Enterprise Server release.",
} as const satisfies Readonly<Record<GitHubReadRefusal, string>>;

/**
 * What a successful read that is not everything asks of the model. Without it the model sees only
 * a flag and a page number, and an answer can pass a part off as the whole or read every page of
 * a very large pull request before it answers.
 */
export const GITHUB_READ_INCOMPLETE_RULE =
  "This is only one part of the result. Say in the answer that you read only this part and that the rest was left out. Do not describe items you did not read. Read a further page only when the question needs it.";

/**
 * Generating release notes is a POST on GitHub, so its permission is Contents: write even though
 * Keiko only reads the result: a refusal says so instead of asking for a read permission.
 */
export const GITHUB_RELEASE_NOTES_PERMISSION_RULE =
  "Generating release notes needs the Contents: Read and write permission (contents:write) on the connection, although nothing is written. Ask the person to grant it and verify the connection.";

export const GITHUB_READ_REFUSAL_SCHEMA = {
  reason: { type: "string", enum: GITHUB_READ_REFUSAL_REASONS },
  rule: {
    type: "string",
    enum: [
      ...Object.values(GITHUB_READ_REFUSAL_RULES),
      GITHUB_READ_INCOMPLETE_RULE,
      GITHUB_RELEASE_NOTES_PERMISSION_RULE,
    ],
  },
} as const;

export function isGitHubReadRefusal(reason: unknown): reason is GitHubReadRefusal {
  return typeof reason === "string" && Object.hasOwn(GITHUB_READ_REFUSAL_RULES, reason);
}

/** The closed grades a not-supported answer can carry. */
const GITHUB_NOT_SUPPORTED_GRADES = ["deferred", "unavailable", "not-planned"] as const;

/** The facts a not-supported answer adds to the refusal: the route, its grade and the ledger's reason. */
export const GITHUB_NOT_SUPPORTED_FIELDS = {
  route: { type: "string", maxLength: 200 },
  grade: { type: "string", enum: GITHUB_NOT_SUPPORTED_GRADES },
  why: { type: "string", maxLength: 400 },
} as const;

export function githubReadRefusal(
  reason: GitHubReadRefusal,
  facts: CatalogJsonObject = {},
): ManagedMcpToolResult {
  return {
    isError: true,
    data: { ...facts, outcome: "refused", reason, rule: GITHUB_READ_REFUSAL_RULES[reason] },
  };
}
