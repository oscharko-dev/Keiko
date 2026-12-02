export type GitHubDeployment = "github-com" | "enterprise-cloud" | "enterprise-server";
export const MAX_GITHUB_POD_REPOSITORIES = 50;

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

export type GitHubConnectionVerificationFailure =
  | {
      readonly status: "failed";
      readonly reason: Exclude<
        GitHubConnectionFailureReason,
        | "missing-permission"
        | "primary-rate-limit"
        | "secondary-rate-limit"
        | "repository-unavailable"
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

export type GitHubConnectionFailure =
  | GitHubConnectionVerificationFailure
  | { readonly status: "failed"; readonly reason: "repository-unavailable" };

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
  | GitHubConnectionVerificationFailure
  | { readonly status: "saved"; readonly connection: GitHubConnectionView };

export function isGitHubPodId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
  );
}

export interface GitHubConnectionIdentity {
  readonly id: string;
  readonly generation: number;
}

export interface GitHubRepositoryIdentity {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}

export interface GitHubPodRepository extends GitHubRepositoryIdentity {
  readonly permissions: {
    readonly metadata: "verified-read";
    readonly pull_requests: "verified-read";
    readonly contents: "not-yet-verified";
    readonly checks: "not-yet-verified";
    readonly statuses: "not-yet-verified";
    readonly pullRequestWrite: "not-yet-verified";
  };
}

export type GitHubPodTemplateSource =
  | { readonly kind: "repository" }
  | { readonly kind: "organization-repository"; readonly repositoryId: number };

export interface GitHubPodSelection {
  readonly connection: GitHubConnectionIdentity;
  readonly repositories: readonly GitHubRepositoryIdentity[];
  readonly defaultRepositoryId: number;
  readonly templateSource?: GitHubPodTemplateSource;
}

export interface GitHubPodCreateRequest extends GitHubPodSelection {
  readonly displayName: string;
}

export type GitHubPodUpdateRequest = {
  readonly expectedRevision: number;
  readonly displayName?: string;
} & (GitHubPodSelection | { readonly connection?: never });

export interface GitHubPodView {
  readonly id: string;
  readonly displayName: string;
  /** Advances for every saved change, including a rename. */
  readonly revision: number;
  /** Advances when the selected connection, repositories, default or template source changes. */
  readonly generation: number;
  readonly connection: GitHubConnectionIdentity;
  readonly connectionCurrent: boolean;
  readonly repositories: readonly GitHubPodRepository[];
  readonly defaultRepositoryId: number;
  readonly templateSource: GitHubPodTemplateSource;
}

export interface GitHubPodListResponse {
  readonly pods: readonly GitHubPodView[];
}

export type GitHubPodSaveResponse =
  GitHubConnectionFailure | { readonly status: "saved"; readonly pod: GitHubPodView };

export interface GitHubPodAddRepositoryRequest {
  readonly expectedRevision: number;
  readonly repository: string;
}

export type GitHubRepositoryPageRefusal =
  "authorization-changed" | "connection-changed" | "invalid-arguments";

export type GitHubRepositoryPageFailure =
  | GitHubConnectionFailure
  | { readonly status: "failed"; readonly reason: GitHubRepositoryPageRefusal };

export type GitHubRepositoryPageResponse =
  | GitHubRepositoryPageFailure
  | {
      readonly status: "listed";
      readonly repositories: readonly GitHubRepositoryIdentity[];
      readonly nextPage?: number;
    };
