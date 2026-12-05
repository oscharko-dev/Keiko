import { isGitHubConnectionId } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  parseGitHubRepositoryIdentity as gitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  GITHUB_REVIEW_TEMPLATE_DIRECTORY,
  isGitHubReviewTemplateDirectory,
  MAX_GITHUB_POD_REPOSITORIES,
  type GitHubConnectionIdentity,
  type GitHubPodRepository,
  type GitHubPodSelection,
  type GitHubPodTemplateSource,
  type GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";

export const DEFAULT_GITHUB_TEMPLATE_SOURCE = { kind: "repository" } as const;

export const VERIFIED_GITHUB_POD_PERMISSIONS: GitHubPodRepository["permissions"] = {
  metadata: "verified-read",
  pull_requests: "verified-read",
  contents: "not-yet-verified",
  checks: "not-yet-verified",
  statuses: "not-yet-verified",
  pullRequestWrite: "not-yet-verified",
};

export function podRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function positivePodInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isGitHubPodOwner(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

export function gitHubPodDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 120 || /[\p{Cc}\p{Cf}]/u.test(value))
    return undefined;
  const name = value.trim();
  return name.length > 0 && redactCredentialShapes(name) === name ? name : undefined;
}

export function isGitHubPodConnection(value: unknown): value is GitHubConnectionIdentity {
  const identity = podRecord(value);
  return (
    identity !== undefined &&
    Object.keys(identity).length === 2 &&
    isGitHubConnectionId(identity.id) &&
    positivePodInteger(identity.generation)
  );
}

export { gitHubRepositoryIdentity };

function isGitHubRepositorySelection(value: unknown): value is GitHubRepositoryIdentity {
  const row = podRecord(value);
  return (
    row !== undefined &&
    Object.keys(row).length === 3 &&
    gitHubRepositoryIdentity(row.id, row.owner, row.name) !== undefined
  );
}

export function isVerifiedGitHubRepository(value: unknown): value is GitHubPodRepository {
  const row = podRecord(value);
  if (row === undefined || Object.keys(row).length !== 4) return false;
  const permissions = podRecord(row.permissions);
  return (
    gitHubRepositoryIdentity(row.id, row.owner, row.name) !== undefined &&
    permissions !== undefined &&
    Object.keys(permissions).length === Object.keys(VERIFIED_GITHUB_POD_PERMISSIONS).length &&
    Object.entries(VERIFIED_GITHUB_POD_PERMISSIONS).every(
      ([permission, observation]) => permissions[permission] === observation,
    )
  );
}

export function gitHubTemplateSource(value: unknown): GitHubPodTemplateSource | undefined {
  const record = podRecord(value);
  if (record === undefined) return undefined;
  const { directory } = record;
  if (directory !== undefined && !isGitHubReviewTemplateDirectory(directory)) return undefined;
  const source = templateSourceKind(
    record,
    Object.keys(record).length - Number(directory !== undefined),
  );
  if (source === undefined) return undefined;
  return directory === undefined || directory === GITHUB_REVIEW_TEMPLATE_DIRECTORY
    ? source
    : { ...source, directory };
}

function templateSourceKind(
  record: Readonly<Record<string, unknown>>,
  keys: number,
): GitHubPodTemplateSource | undefined {
  if (record.kind === "repository" && keys === 1) return DEFAULT_GITHUB_TEMPLATE_SOURCE;
  if (
    record.kind === "organization-repository" &&
    keys === 2 &&
    positivePodInteger(record.repositoryId)
  )
    return { kind: "organization-repository", repositoryId: record.repositoryId };
  return undefined;
}

export function gitHubTemplateInScope(
  source: GitHubPodTemplateSource,
  repositories: readonly GitHubRepositoryIdentity[],
  defaultRepositoryId: number,
): boolean {
  if (source.kind === "repository") return true;
  const defaultRepo = repositories.find(({ id }) => id === defaultRepositoryId);
  const templateRepo = repositories.find(({ id }) => id === source.repositoryId);
  return (
    defaultRepo !== undefined &&
    templateRepo?.owner.toLowerCase() === defaultRepo.owner.toLowerCase()
  );
}

function isRepositorySelection(value: unknown): value is readonly GitHubRepositoryIdentity[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_GITHUB_POD_REPOSITORIES &&
    value.every(isGitHubRepositorySelection)
  );
}

export function gitHubPodSelection(body: Record<string, unknown>): GitHubPodSelection | undefined {
  const { connection, repositories, defaultRepositoryId, templateSource } = body;
  if (
    !isGitHubPodConnection(connection) ||
    !isRepositorySelection(repositories) ||
    !positivePodInteger(defaultRepositoryId)
  )
    return undefined;
  const source = templateSource === undefined ? undefined : gitHubTemplateSource(templateSource);
  if (templateSource !== undefined && source === undefined) return undefined;
  if (
    !hasValidGitHubScope(
      repositories,
      defaultRepositoryId,
      source ?? DEFAULT_GITHUB_TEMPLATE_SOURCE,
    )
  )
    return undefined;
  return {
    connection,
    repositories,
    defaultRepositoryId,
    ...(source === undefined ? {} : { templateSource: source }),
  };
}

export function hasValidGitHubScope(
  repositories: readonly GitHubRepositoryIdentity[],
  defaultRepositoryId: number,
  templateSource: GitHubPodTemplateSource,
): boolean {
  if (!gitHubTemplateInScope(templateSource, repositories, defaultRepositoryId)) return false;
  try {
    createGitHubRepositoryScope(repositories, defaultRepositoryId, 1);
    return true;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}
