import type { GitHubConnectionEndpoints } from "./github-connection-url.js";

export const GITHUB_REST_API_VERSION = "2022-11-28";
export const GITHUB_ENTERPRISE_SERVER_RELEASES: readonly string[] = [
  "3.20",
  "3.21",
  "3.22",
  "3.23",
];

const REPOSITORY_PERMISSIONS = [
  "checks",
  "contents",
  "metadata",
  "pull_requests",
  "statuses",
] as const;
type RepositoryPermission = (typeof REPOSITORY_PERMISSIONS)[number];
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

type PlainFailureReason =
  | "access-forbidden"
  | "credential-reflected"
  | "invalid-or-expired-token"
  | "not-github-api"
  | "redirect-refused"
  | "repository-unavailable"
  | "sso-authorization-required"
  | "target-refused"
  | "tls-untrusted"
  | "unreachable"
  | "unsupported-enterprise-server";

export type GitHubConnectionFailure =
  | { readonly status: "failed"; readonly reason: PlainFailureReason }
  | {
      readonly status: "failed";
      readonly reason: "missing-permission";
      readonly permissions: readonly RepositoryPermission[];
    }
  | { readonly status: "failed"; readonly reason: "primary-rate-limit"; readonly resetAt?: number }
  | {
      readonly status: "failed";
      readonly reason: "secondary-rate-limit";
      readonly retryAfterSeconds?: number;
    };

export interface GitHubProbeResponse {
  readonly kind: "response";
  readonly status: number;
  readonly body: unknown;
  readonly headers: Pick<Headers, "get">;
}

type TransportFailure = "credential-reflected" | "target-refused" | "tls-untrusted" | "unreachable";
export type GitHubProbeResult =
  GitHubProbeResponse | { readonly kind: "transport-failure"; readonly reason: TransportFailure };
export type GitHubConnectionProbe = (resource: "meta" | "user") => Promise<GitHubProbeResult>;

interface GitHubAccount {
  readonly id: number;
  readonly login: string;
}

type GitHubPermissionObservation =
  | { readonly state: "not-yet-verified" }
  | { readonly state: "classic-scopes-observed"; readonly scopes: readonly string[] };

export type GitHubConnectionVerification =
  | GitHubConnectionFailure
  | {
      readonly status: "verified";
      readonly account: GitHubAccount;
      readonly permissions: GitHubPermissionObservation;
      readonly expiresAt?: string;
      readonly serverVersion?: string;
    };

function failure(reason: PlainFailureReason): GitHubConnectionFailure {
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

function acceptedPermissions(header: string): readonly RepositoryPermission[] {
  const pairs = new Set(header.split(/[,;]/u).map((entry) => entry.trim()));
  return REPOSITORY_PERMISSIONS.filter(
    (permission) => pairs.has(`${permission}=read`) || pairs.has(`${permission}=write`),
  );
}

function primaryRateLimit(headers: Pick<Headers, "get">): GitHubConnectionFailure | undefined {
  if (headers.get("x-ratelimit-remaining") !== "0") return undefined;
  const resetAt = integerHeader(headers.get("x-ratelimit-reset"));
  return {
    status: "failed",
    reason: "primary-rate-limit",
    ...(resetAt === undefined ? {} : { resetAt }),
  };
}

function githubForbidden(response: GitHubProbeResponse): GitHubConnectionFailure {
  const { headers, body } = response;
  const sso = headers.get("x-github-sso");
  if (sso !== null && /^required(?:;|$)/iu.test(sso)) return failure("sso-authorization-required");
  const primary = primaryRateLimit(headers);
  if (primary !== undefined) return primary;
  const retryAfterSeconds = integerHeader(headers.get("retry-after"));
  const message = objectField(body, "message");
  const secondary = typeof message === "string" && /secondary rate limit/iu.test(message);
  if (response.status === 429 || retryAfterSeconds !== undefined || secondary) {
    return {
      status: "failed",
      reason: "secondary-rate-limit",
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
  }
  const permissions = headers.get("x-accepted-github-permissions");
  return permissions === null
    ? failure("access-forbidden")
    : {
        status: "failed",
        reason: "missing-permission",
        permissions: acceptedPermissions(permissions),
      };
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
  if (result.status === 404) return failure("repository-unavailable");
  return failure("unreachable");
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

async function observeEnterpriseServer(
  probe: GitHubConnectionProbe,
): Promise<string | GitHubConnectionFailure> {
  const response = await probe("meta");
  const refusal = githubResponseFailure(response);
  if (refusal !== undefined) {
    return refusal.reason === "repository-unavailable" ? failure("not-github-api") : refusal;
  }
  if (response.kind !== "response") return failure("unreachable");
  const version = objectField(response.body, "installed_version");
  if (typeof version !== "string" || !/^\d{1,2}\.\d{1,3}\.\d{1,4}$/u.test(version))
    return failure("not-github-api");
  const line = version.slice(0, version.lastIndexOf("."));
  return GITHUB_ENTERPRISE_SERVER_RELEASES.includes(line)
    ? version
    : failure("unsupported-enterprise-server");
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
