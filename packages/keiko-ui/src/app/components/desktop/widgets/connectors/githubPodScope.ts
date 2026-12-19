// The repository selection a GitHub Pod form is editing. Every change is applied to the draft as
// it is at that moment, so an answer that arrives late acts on what the person sees then.
import {
  MAX_GITHUB_POD_REPOSITORIES,
  type GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

export interface GitHubPodScope {
  readonly repositories: readonly GitHubRepositoryIdentity[];
  readonly defaultId: number | undefined;
  readonly templateId: number | undefined;
  readonly templateDirectory?: string | undefined;
}

/** The template repository stays only while it belongs to the default repository's owner. */
export function eligibleTemplate(
  scope: GitHubPodScope,
  defaultId: number | undefined,
  templateId: number | undefined,
): number | undefined {
  const primary = scope.repositories.find(({ id }) => id === defaultId);
  const template = scope.repositories.find(({ id }) => id === templateId);
  return primary?.owner.toLowerCase() === template?.owner.toLowerCase() ? template?.id : undefined;
}

// The default keeps its repository while that is selected; the first selected one takes over
// otherwise.
function scopeWith(
  scope: GitHubPodScope,
  repositories: readonly GitHubRepositoryIdentity[],
): GitHubPodScope {
  const defaultId = repositories.some(({ id }) => id === scope.defaultId)
    ? scope.defaultId
    : repositories[0]?.id;
  const next = { ...scope, repositories, defaultId };
  return { ...next, templateId: eligibleTemplate(next, defaultId, next.templateId) };
}

export function sameRepository(
  left: GitHubRepositoryIdentity,
  right: GitHubRepositoryIdentity,
): boolean {
  return left.id === right.id && left.owner === right.owner && left.name === right.name;
}

/** Refresh a selected repository in place, even at the limit. Only new IDs need a free slot. */
export function scopeAfterAdd(
  scope: GitHubPodScope,
  repo: GitHubRepositoryIdentity,
): GitHubPodScope {
  const selected = scope.repositories.find(({ id }) => id === repo.id);
  if (selected !== undefined) {
    if (sameRepository(selected, repo)) return scope;
    return scopeWith(
      scope,
      scope.repositories.map((item) => (item.id === repo.id ? repo : item)),
    );
  }
  if (scope.repositories.length >= MAX_GITHUB_POD_REPOSITORIES) return scope;
  return scopeWith(scope, [...scope.repositories, repo]);
}

/** A checkbox: a selected repository leaves the selection, any other one is added. */
export function scopeAfterToggle(
  scope: GitHubPodScope,
  repo: GitHubRepositoryIdentity,
): GitHubPodScope {
  if (!scope.repositories.some(({ id }) => id === repo.id)) return scopeAfterAdd(scope, repo);
  return scopeWith(
    scope,
    scope.repositories.filter(({ id }) => id !== repo.id),
  );
}
