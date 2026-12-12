import { randomUUID } from "node:crypto";
import { compareGitHubText } from "./authoredText.js";
import {
  normalizeGitHubReviewHeading,
  type GitHubTemplateParseError,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitHubReviewFacts } from "./reviewFacts.js";
import type { GitHubReviewAccess } from "./reviewPull.js";
import type { GitHubReviewTemplateCandidate } from "./reviewTemplates.js";
import type { GitHubReadRefusal } from "./refusals.js";

const MAX_TARGETS = 8;
const MAX_OFFERED_TEMPLATES = 80;
// Result cards can outlive their model turn. Keep a bounded, read-only continuation window.
const MAX_CONTINUATIONS = 24;

export type GitHubTemplateNotice = GitHubTemplateParseError["code"] | GitHubReadRefusal;

export interface GitHubReviewTargetState {
  facts?: GitHubReviewFacts;
  templateNotice?: GitHubTemplateNotice | null;
  readonly rememberOffers: (
    templates: readonly GitHubReviewTemplateCandidate[],
    notice: GitHubTemplateNotice | null,
  ) => void;
  readonly offered: (name: string) => GitHubReviewTemplateCandidate | undefined;
}

interface ReviewPage {
  readonly page: number;
  readonly facts: GitHubReviewFacts;
}

export interface GitHubReviewTurnState {
  readonly target: (
    owner: object | undefined,
    access: GitHubReviewAccess,
  ) => GitHubReviewTargetState | undefined;
  readonly savePage: (access: GitHubReviewAccess, page: ReviewPage) => string;
  readonly openPage: (
    access: GitHubReviewAccess,
    token: string,
    page: number,
  ) => ReviewPage | undefined;
}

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
  const offered = new Map<string, GitHubReviewTemplateCandidate>();
  const state: GitHubReviewTargetState = {
    rememberOffers(templates, notice): void {
      state.templateNotice = notice;
      if (notice !== null) offered.clear();
      for (const candidate of templates) {
        const key = normalizeGitHubReviewHeading(candidate.template.name);
        rememberRecent(offered, key, candidate, MAX_OFFERED_TEMPLATES);
      }
    },
    offered: (name) => offered.get(normalizeGitHubReviewHeading(name)),
  };
  return state;
}

function targetKey({ binding, pull }: GitHubReviewAccess): string {
  return JSON.stringify([
    binding.accountId,
    binding.endpoints.restUrl,
    binding.scope.generation,
    binding.reviewScope,
    pull.repository.id,
    pull.number,
    pull.snapshot.head,
    pull.snapshot.base,
    pull.branch,
    [...pull.labels].sort(compareGitHubText),
  ]);
}

export function createGitHubReviewTurnState(): GitHubReviewTurnState {
  const turns = new WeakMap<object, Map<string, GitHubReviewTargetState>>();
  const pages = new Map<string, { readonly target: string; readonly page: ReviewPage }>();
  return {
    target(owner, access): GitHubReviewTargetState | undefined {
      if (owner === undefined) return undefined;
      const targets = turns.get(owner) ?? new Map<string, GitHubReviewTargetState>();
      turns.set(owner, targets);
      const key = targetKey(access);
      return rememberRecent(targets, key, targets.get(key) ?? targetState(), MAX_TARGETS);
    },
    savePage(access, page): string {
      const token = randomUUID();
      rememberRecent(pages, token, { target: targetKey(access), page }, MAX_CONTINUATIONS);
      return token;
    },
    openPage(access, token, page): ReviewPage | undefined {
      const stored = pages.get(token);
      return stored?.page.page === page && stored.target === targetKey(access)
        ? stored.page
        : undefined;
    },
  };
}
