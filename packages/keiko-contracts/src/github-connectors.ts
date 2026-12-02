export type GitHubDeployment = "github-com" | "enterprise-cloud" | "enterprise-server";

export const GITHUB_CONNECTION_FAILURE_REASONS = [
  "access-forbidden",
  "credential-reflected",
  "invalid-or-expired-token",
  "missing-permission",
  "not-github-api",
  "primary-rate-limit",
  "redirect-refused",
  "repository-unavailable",
  "secondary-rate-limit",
  "sso-authorization-required",
  "target-refused",
  "tls-untrusted",
  "unreachable",
  "unsupported-enterprise-server",
] as const;
export type GitHubConnectionFailureReason = (typeof GITHUB_CONNECTION_FAILURE_REASONS)[number];
export const GITHUB_REPOSITORY_PERMISSIONS = [
  "checks",
  "contents",
  "metadata",
  "pull_requests",
  "statuses",
] as const;
export type GitHubRepositoryPermission = (typeof GITHUB_REPOSITORY_PERMISSIONS)[number];

export type GitHubConnectionFailure =
  | {
      readonly status: "failed";
      readonly reason: Exclude<
        GitHubConnectionFailureReason,
        "missing-permission" | "primary-rate-limit" | "secondary-rate-limit"
      >;
    }
  | {
      readonly status: "failed";
      readonly reason: "missing-permission";
      readonly permissions: readonly GitHubRepositoryPermission[];
    }
  | { readonly status: "failed"; readonly reason: "primary-rate-limit"; readonly resetAt?: number }
  | {
      readonly status: "failed";
      readonly reason: "secondary-rate-limit";
      readonly retryAfterSeconds?: number;
    };

export type GitHubPermissionObservation =
  | { readonly state: "not-yet-verified" }
  | { readonly state: "classic-scopes-observed"; readonly scopes: readonly string[] };

export interface GitHubConnectionView {
  readonly id: string;
  readonly generation: number;
  readonly baseUrl: string;
  readonly deployment: GitHubDeployment;
  readonly accountLogin: string;
  readonly permissions: GitHubPermissionObservation;
  readonly verifiedAt: number;
  readonly expiresAt?: string;
  readonly serverVersion?: string;
}

export interface GitHubConnectionListResponse {
  readonly connections: readonly GitHubConnectionView[];
}

export type GitHubConnectionSaveResponse =
  GitHubConnectionFailure | { readonly status: "saved"; readonly connection: GitHubConnectionView };
