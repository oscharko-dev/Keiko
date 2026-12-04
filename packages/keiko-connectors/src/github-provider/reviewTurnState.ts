import { normalizeGitHubReviewHeading } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitHubReviewFacts } from "./reviewFacts.js";
import type { GitHubReviewAccess } from "./reviewPull.js";
import type {
  GitHubReviewTemplateCandidate,
  GitHubReviewTemplateSnapshot,
} from "./reviewTemplates.js";

const MAX_TARGETS = 8;
const MAX_LISTINGS = 8;
const MAX_OFFERED_TEMPLATES = 80;

interface GitHubReviewTargetState {
  facts?: GitHubReviewFacts;
  readonly listing: (
    page: number,
    name: string | undefined,
  ) => GitHubReviewTemplateSnapshot | undefined;
  readonly rememberOffers: (templates: readonly GitHubReviewTemplateCandidate[]) => void;
  readonly offered: (name: string) => GitHubReviewTemplateCandidate | undefined;
}

export type GitHubReviewTurnState = (
  owner: object | undefined,
  access: GitHubReviewAccess,
) => GitHubReviewTargetState | undefined;

function rememberRecent<Key, Value>(
  entries: Map<Key, Value>,
  key: Key,
  value: Value,
  limit: number,
): Value {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > limit) {
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
  }
  return value;
}

function targetState(): GitHubReviewTargetState {
  const listings = new Map<string | undefined, GitHubReviewTemplateSnapshot>();
  const offered = new Map<string, GitHubReviewTemplateCandidate>();
  return {
    listing(page, name): GitHubReviewTemplateSnapshot | undefined {
      return page > 1 ? listings.get(name) : rememberRecent(listings, name, {}, MAX_LISTINGS);
    },
    rememberOffers(templates): void {
      for (const candidate of templates) {
        const key = normalizeGitHubReviewHeading(candidate.template.name);
        rememberRecent(offered, key, candidate, MAX_OFFERED_TEMPLATES);
      }
    },
    offered: (name) => offered.get(normalizeGitHubReviewHeading(name)),
  };
}

function targetKey({ binding, pull }: GitHubReviewAccess): string {
  return JSON.stringify([
    binding.accountId,
    binding.endpoints.restUrl,
    binding.scope.generation,
    pull.repository.id,
    pull.number,
    pull.snapshot.head,
    pull.snapshot.base,
    pull.branch,
    [...pull.labels].sort(),
  ]);
}

export function createGitHubReviewTurnState(): GitHubReviewTurnState {
  const turns = new WeakMap<object, Map<string, GitHubReviewTargetState>>();
  return (owner, access) => {
    if (owner === undefined) return undefined;
    const targets = turns.get(owner) ?? new Map<string, GitHubReviewTargetState>();
    turns.set(owner, targets);
    const key = targetKey(access);
    return rememberRecent(targets, key, targets.get(key) ?? targetState(), MAX_TARGETS);
  };
}
