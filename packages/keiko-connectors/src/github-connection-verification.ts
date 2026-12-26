import {
  GITHUB_REPOSITORY_PERMISSIONS,
  type GitHubConnectionFailure,
  type GitHubConnectionFailureReason,
  type GitHubConnectionVerificationFailure,
  type GitHubPermissionObservation,
  type GitHubRepositoryPermission,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitHubConnectionEndpoints } from "./github-connection-url.js";

export type { GitHubConnectionFailure } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

export const GITHUB_REST_API_VERSION = "2022-11-28";
/**
 * The Enterprise Server releases whose REST description the connector was qualified against. The
 * lowest is the supported floor. A later release is admitted as observed, as Jira Data Center is:
 * a customer's server must not wait for a Keiko release to connect, and the REST version Keiko
 * pins in every request is one GitHub keeps serving across releases.
 */
export const GITHUB_ENTERPRISE_SERVER_RELEASES: readonly string[] = [
  "3.20",
  "3.21",
  "3.22",
  "3.23",
];

const CLASSIC_SCOPES = new Set([
  "admin:org",
  "admin:org_hook",
  "admin:public_key",
  "admin:repo_hook",
  "admin:ssh_signing_key",
  "codespace",
  "delete:packages",
  "delete_repo",
  "gist",
  "notifications",
  "project",
  "public_repo",
  "read:discussion",
  "read:org",
  "read:packages",
  "read:project",
  "read:public_key",
  "read:repo_hook",
  "read:ssh_signing_key",
  "read:user",
  "repo",
  "repo:invite",
  "repo:status",
  "security_events",
  "user",
  "user:email",
  "user:follow",
  "workflow",
  "write:discussion",
  "write:org",
  "write:packages",
  "write:public_key",
  "write:repo_hook",
  "write:ssh_signing_key",
]);

type PlainFailureReason = Exclude<
  GitHubConnectionFailureReason,
  "missing-permission" | "primary-rate-limit" | "secondary-rate-limit"
>;

export interface GitHubProbeResponse {
  readonly kind: "response";
  readonly status: number;
  readonly body: unknown;
  readonly headers: Pick<Headers, "get">;
  /**
   * The request named one item inside a repository, such as a pull request or a ref, and not the
   * repository itself or one of its lists. The transport sets it: only there is the requested path
   * still known.
   */
  readonly insideRepository?: true;
}

type TransportFailure = "credential-reflected" | "target-refused" | "tls-untrusted" | "unreachable";
export type GitHubProbeResult =
  GitHubProbeResponse | { readonly kind: "transport-failure"; readonly reason: TransportFailure };
/**
 * Asks one verification resource. `/user` always carries the token. `/meta` carries it only when
 * `authenticated` is set: an Enterprise Server in private mode answers nothing without one.
 */
export type GitHubConnectionProbe = (
  resource: "meta" | "user",
  authenticated?: boolean,
) => Promise<GitHubProbeResult>;

interface GitHubAccount {
  readonly id: number;
  readonly login: string;
}

export type GitHubConnectionVerification =
  | GitHubConnectionVerificationFailure
  | {
      readonly status: "verified";
      readonly account: GitHubAccount;
      readonly permissions: GitHubPermissionObservation;
      readonly expiresAt?: string;
      readonly serverVersion?: string;
    };

function failure<Reason extends PlainFailureReason>(
  reason: Reason,
): { readonly status: "failed"; readonly reason: Reason } {
  return { status: "failed", reason };
}

function objectField(body: unknown, key: string): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body) || !Object.hasOwn(body, key))
    return undefined;
  return (body as Record<string, unknown>)[key];
}

function integerHeader(value: string | null): number | undefined {
  if (value === null || !/^\d{1,12}$/u.test(value)) return undefined;
  return Number(value);
}

function retryDelaySeconds(headers: Pick<Headers, "get">): number | undefined {
  const value = headers.get("retry-after");
  if (value === null) return undefined;
  const seconds = integerHeader(value);
  if (seconds !== undefined) return seconds;
  if (!value.endsWith(" GMT")) return undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : undefined;
}

function acceptedPermissions(header: string): readonly GitHubRepositoryPermission[] {
  const pairs = new Set(header.split(/[,;]/u).map((entry) => entry.trim()));
  return GITHUB_REPOSITORY_PERMISSIONS.filter(
    (permission) => pairs.has(`${permission}=read`) || pairs.has(`${permission}=write`),
  );
}

function primaryRateLimit(headers: Pick<Headers, "get">): GitHubConnectionFailure | undefined {
  if (headers.get("x-ratelimit-remaining") !== "0") return undefined;
  const resetAt = integerHeader(headers.get("x-ratelimit-reset"));
  const retryAfterSeconds = retryDelaySeconds(headers);
  return {
    status: "failed",
    reason: "primary-rate-limit",
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    ...(resetAt === undefined ? {} : { resetAt }),
  };
}

const IP_ALLOW_LIST_MESSAGE = /\bIP allow ?list\b/iu;

function blockedByIpAllowList(message: unknown): boolean {
  return typeof message === "string" && IP_ALLOW_LIST_MESSAGE.test(message);
}

function missingPermission(headers: Pick<Headers, "get">): GitHubConnectionFailure {
  const permissions = headers.get("x-accepted-github-permissions");
  return permissions === null
    ? failure("access-forbidden")
    : {
        status: "failed",
        reason: "missing-permission",
        permissions: acceptedPermissions(permissions),
      };
}

function githubForbidden(response: GitHubProbeResponse): GitHubConnectionFailure {
  const { headers, body } = response;
  const sso = headers.get("x-github-sso");
  if (sso !== null && /^required(?:;|$)/iu.test(sso)) return failure("sso-authorization-required");
  const primary = primaryRateLimit(headers);
  if (primary !== undefined) return primary;
  const retryAfterSeconds = retryDelaySeconds(headers);
  const message = objectField(body, "message");
  const secondary = typeof message === "string" && /secondary rate limit/iu.test(message);
  if (response.status === 429 || retryAfterSeconds !== undefined || secondary) {
    return {
      status: "failed",
      reason: "secondary-rate-limit",
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
  }
  // GitHub documents no code for an organization's IP allow list; its 403 says so in words. Only
  // that wording is read, and anything else stays the generic refusal.
  return blockedByIpAllowList(message)
    ? failure("ip-allow-list-blocked")
    : missingPermission(headers);
}

// GitHub answered, and what was asked for is not there for this token: not found, removed for
// good, or withheld for legal reasons. None of them is a connection problem a retry could cure.
const GONE_STATUSES: ReadonlySet<number> = new Set([404, 410, 451]);

// GitHub answered with a fault of its own: nothing the person entered is wrong, and a later retry may work.
const SERVER_FAULT_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 504]);

function otherStatusFailure(status: number): GitHubConnectionFailure {
  if (GONE_STATUSES.has(status)) return failure("repository-unavailable");
  return failure(SERVER_FAULT_STATUSES.has(status) ? "github-unavailable" : "unreachable");
}

/** Project only closed failures and bounded header facts. Upstream messages and URLs stay private. */
export function githubResponseFailure(
  result: GitHubProbeResult,
): GitHubConnectionFailure | undefined {
  if (result.kind === "transport-failure") return failure(result.reason);
  if (result.status >= 200 && result.status < 300) return undefined;
  if (result.status >= 300 && result.status < 400) return failure("redirect-refused");
  if (result.status === 401) return failure("invalid-or-expired-token");
  if (result.status === 403 || result.status === 429) return githubForbidden(result);
  return otherStatusFailure(result.status);
}

/** A connection failure, or a target inside a repository that GitHub did not find. */
export type GitHubTargetFailure =
  | GitHubConnectionFailure
  | { readonly status: "failed"; readonly reason: "github-target-not-found" };

/**
 * The failure of an operation on a bound repository. GitHub answers a missing pull request, issue,
 * file or tag like a repository the token cannot reach, so the status alone cannot tell them apart.
 */
export function githubTargetFailure(result: GitHubProbeResult): GitHubTargetFailure | undefined {
  const refusal = githubResponseFailure(result);
  return refusal?.reason === "repository-unavailable" &&
    result.kind === "response" &&
    // 451 withholds the whole repository for legal reasons: nothing inside it is merely missing.
    result.status !== 451 &&
    result.insideRepository === true
    ? { status: "failed", reason: "github-target-not-found" }
    : refusal;
}

function accountFromBody(body: unknown): GitHubAccount | undefined {
  const id = objectField(body, "id");
  const login = objectField(body, "login");
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return undefined;
  if (typeof login !== "string" || !/^[a-z0-9][a-z0-9_-]{0,62}$/iu.test(login)) return undefined;
  return { id, login };
}

function expiresAtFromHeader(header: string | null): string | undefined {
  if (header === null || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/u.test(header))
    return undefined;
  const iso = `${header.slice(0, 10)}T${header.slice(11, 19)}.000Z`;
  const timestamp = Date.parse(iso);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === iso ? iso : undefined;
}

function permissionsFromHeader(header: string | null): GitHubPermissionObservation {
  if (header === null) return { state: "not-yet-verified" };
  const scopes = header.split(",").map((scope) => scope.trim());
  return {
    state: "classic-scopes-observed",
    scopes: [...new Set(scopes.filter((scope) => CLASSIC_SCOPES.has(scope)))].sort((left, right) =>
      left.localeCompare(right, "en"),
    ),
  };
}

/** Whether a release line such as "3.21" is at least the supported floor. */
function supportedRelease(line: string): boolean {
  const [floorMajor = 0, floorMinor = 0] = (GITHUB_ENTERPRISE_SERVER_RELEASES[0] ?? "")
    .split(".")
    .map(Number);
  const [major = 0, minor = 0] = line.split(".").map(Number);
  return major > floorMajor || (major === floorMajor && minor >= floorMinor);
}

// An Enterprise Server in private mode answers an anonymous request with 401: the release is then
// read with the token, from the same address the person entered for it.
async function enterpriseMetadata(probe: GitHubConnectionProbe): Promise<GitHubProbeResult> {
  const anonymous = await probe("meta");
  return anonymous.kind === "response" && anonymous.status === 401
    ? probe("meta", true)
    : anonymous;
}

async function observeEnterpriseServer(
  probe: GitHubConnectionProbe,
): Promise<string | GitHubConnectionVerificationFailure> {
  const response = await enterpriseMetadata(probe);
  const refusal = githubResponseFailure(response);
  if (refusal !== undefined) {
    return refusal.reason === "repository-unavailable" ? failure("not-github-api") : refusal;
  }
  if (response.kind !== "response") return failure("unreachable");
  const version = objectField(response.body, "installed_version");
  if (typeof version !== "string" || !/^\d{1,2}\.\d{1,3}\.\d{1,4}$/u.test(version))
    return failure("not-github-api");
  const line = version.slice(0, version.lastIndexOf("."));
  return supportedRelease(line) ? version : failure("unsupported-enterprise-server");
}

export async function verifyGitHubConnection(
  endpoints: GitHubConnectionEndpoints,
  probe: GitHubConnectionProbe,
): Promise<GitHubConnectionVerification> {
  const serverVersion =
    endpoints.deployment === "enterprise-server" ? await observeEnterpriseServer(probe) : undefined;
  if (typeof serverVersion === "object") return serverVersion;
  const response = await probe("user");
  const refusal = githubResponseFailure(response);
  if (refusal !== undefined) {
    return refusal.reason === "repository-unavailable" ? failure("not-github-api") : refusal;
  }
  if (response.kind !== "response") return failure("unreachable");
  const account = accountFromBody(response.body);
  if (account === undefined) return failure("not-github-api");
  const expiresAt = expiresAtFromHeader(
    response.headers.get("github-authentication-token-expiration"),
  );
  return {
    status: "verified",
    account,
    permissions: permissionsFromHeader(response.headers.get("x-oauth-scopes")),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(serverVersion === undefined ? {} : { serverVersion }),
  };
}
