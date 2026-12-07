import {
  readGitHubReviewProvenance,
  type GitHubReviewTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  GITHUB_REVIEW_AUDIT_REVIEWS_MAX,
  sameRevision,
  type GitHubAuditPull,
  type GitHubAuditTemplate,
} from "./reviewAudit.js";
import { gitHubReviewProse } from "./reviewProse.js";
import {
  readGitHubReviewTemplateAtCommit,
  type GitHubReviewTemplateRequest,
} from "./reviewTemplates.js";

/**
 * Template files one audit reads at a commit a review recorded, each (commit, file) once. A
 * review that needs more is left unjudged and its pull request is marked truncated.
 */
export const GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX = 20;
const COMMIT = /^[0-9a-f]{40}$/iu;

interface Need {
  readonly commit: string;
  readonly version: number;
  readonly entries: readonly GitHubAuditTemplate[];
}

interface History {
  readonly request: GitHubReviewTemplateRequest;
  /** One entry per (commit, repository, path): the template there, or undefined when unreadable. */
  readonly cache: Map<string, GitHubReviewTemplate | undefined>;
  readonly read: GitHubAuditTemplate[];
  reads: number;
}

/**
 * The commit a review recorded, when it differs from every template the catalog holds under the
 * recorded name and version and a repository file of that name could be read there.
 */
function need(body: string, templates: readonly GitHubAuditTemplate[]): Need | undefined {
  const provenance = readGitHubReviewProvenance(body);
  if (provenance.kind !== "template" || !COMMIT.test(provenance.revision)) return undefined;
  const named = templates.filter(
    ({ template }) => gitHubReviewProse(template.name) === provenance.name,
  );
  const settled = named.some(
    ({ template, revision }) =>
      template.version === provenance.version && sameRevision(provenance.revision, revision),
  );
  const entries = named.filter(({ origin }) => origin !== undefined);
  return settled || entries.length === 0
    ? undefined
    : { commit: provenance.revision.toLowerCase(), version: provenance.version, entries };
}

/** True when the file is read or cached; false when the read bound stopped it. */
async function resolveEntry(
  history: History,
  commit: string,
  { origin }: GitHubAuditTemplate,
): Promise<boolean> {
  if (origin === undefined) return true;
  const key = `${commit}|${String(origin.repository.id)}|${origin.path}`;
  if (history.cache.has(key)) return true;
  if (history.reads >= GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX) return false;
  history.reads += 1;
  const template = await readGitHubReviewTemplateAtCommit(history.request, { ...origin, commit });
  history.cache.set(key, template);
  if (template !== undefined) history.read.push({ template, revision: commit, origin });
  return true;
}

/**
 * True when every file this review needs was read or is cached; false when the bound stopped it.
 * Files are read one after another: the read bound and the cache are shared.
 */
async function resolve(history: History, wanted: Need, index = 0): Promise<boolean> {
  const entry = wanted.entries[index];
  if (entry === undefined) return true;
  if (!(await resolveEntry(history, wanted.commit, entry))) return false;
  return resolve(history, wanted, index + 1);
}

async function resolveReviews(
  history: History,
  reviews: readonly GitHubAuditPull["reviews"][number][],
  templates: readonly GitHubAuditTemplate[],
  index = 0,
): Promise<boolean> {
  const review = reviews[index];
  if (review === undefined) return true;
  const wanted = need(review.body, templates);
  const done = wanted === undefined || (await resolve(history, wanted));
  const rest = await resolveReviews(history, reviews, templates, index + 1);
  return done && rest;
}

async function resolvePull(
  history: History,
  pull: GitHubAuditPull,
  templates: readonly GitHubAuditTemplate[],
): Promise<GitHubAuditPull> {
  const considered = pull.reviews
    .filter(({ state }) => state !== "PENDING")
    .slice(-GITHUB_REVIEW_AUDIT_REVIEWS_MAX);
  const complete = await resolveReviews(history, considered, templates);
  return complete ? pull : { ...pull, reviewsTruncated: true };
}

async function resolvePulls(
  history: History,
  pulls: readonly GitHubAuditPull[],
  templates: readonly GitHubAuditTemplate[],
  index = 0,
): Promise<readonly GitHubAuditPull[]> {
  const pull = pulls[index];
  if (pull === undefined) return [];
  const resolved = await resolvePull(history, pull, templates);
  return [resolved, ...(await resolvePulls(history, pulls, templates, index + 1))];
}

/**
 * A review records the default branch's commit its template was read at, so a later commit leaves
 * the current catalog at another revision. Read each template file such a review names at the
 * recorded commit and add it to the catalog, so the review is judged against the template it was
 * written for. A commit or file that cannot be read adds nothing: the review stays unjudged.
 */
export async function withRecordedTemplates(
  request: GitHubReviewTemplateRequest,
  pulls: readonly GitHubAuditPull[],
  templates: readonly GitHubAuditTemplate[],
): Promise<{
  readonly pulls: readonly GitHubAuditPull[];
  readonly templates: readonly GitHubAuditTemplate[];
}> {
  const history: History = { request, cache: new Map(), read: [], reads: 0 };
  const audited = await resolvePulls(history, pulls, templates);
  return { pulls: audited, templates: [...templates, ...history.read] };
}
