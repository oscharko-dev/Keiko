import { randomUUID } from "node:crypto";
import { compareGitHubText } from "./authoredText.js";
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
// Result cards can outlive their model turn. Keep a bounded, read-only continuation window.
const MAX_CONTINUATIONS = 24;

interface GitHubReviewTargetState {
  facts?: GitHubReviewFacts;
  readonly listing: (
    page: number,
    name: string | undefined,
  ) => GitHubReviewTemplateSnapshot | undefined;
  readonly rememberOffers: (templates: readonly GitHubReviewTemplateCandidate[]) => void;
  readonly offered: (name: string) => GitHubReviewTemplateCandidate | undefined;
}

type ReviewPage =
  | { readonly page: number; readonly kind: "summary"; readonly facts: GitHubReviewFacts }
  | {
      readonly page: number;
      readonly kind: "templates";
      readonly snapshot: GitHubReviewTemplateSnapshot;
    };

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
      rememberRecent(
        pages,
        token,
        { target: targetKey(access), page: copyPage(page) },
        MAX_CONTINUATIONS,
      );
      return token;
    },
    openPage(access, token, page): ReviewPage | undefined {
      const stored = pages.get(token);
      return stored?.page.page === page && stored.target === targetKey(access)
        ? copyPage(stored.page)
        : undefined;
    },
  };
}

function copyPage(page: ReviewPage): ReviewPage {
  if (page.kind === "summary") return page;
  const listing = page.snapshot.listing;
  return listing === undefined ? page : { ...page, snapshot: { listing: { ...listing } } };
}
