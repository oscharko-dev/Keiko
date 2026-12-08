import {
  readGitHubReviewProvenance,
  type GitHubReviewTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitHubReadRefusal } from "./refusals.js";
import {
  GITHUB_REVIEW_AUDIT_PULLS_MAX,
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
 * Template files one audit reads at a commit a review recorded, each (commit, file) once: two per
 * pull request a page can hold, so the newest review of every pull request is judged even when its
 * template sits in both the repository and the organization catalog. A review the bound leaves
 * unread stays unjudged and its pull request is marked truncated.
 */
export const GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX = 2 * GITHUB_REVIEW_AUDIT_PULLS_MAX;
const COMMIT = /^[0-9a-f]{40}$/iu;

interface Need {
  readonly commit: string;
  readonly version: number;
  readonly entries: readonly GitHubAuditTemplate[];
  /** No current template carries the recorded name: any catalog file may have, at that commit. */
  readonly renamed: boolean;
}

/** A review that needs its recorded template, by the index of its pull request. */
interface Wanted {
  readonly pull: number;
  readonly need: Need;
}

interface History {
  readonly request: GitHubReviewTemplateRequest;
  /** One entry per (commit, repository, path): the template there, or undefined when absent. */
  readonly cache: Map<string, GitHubReviewTemplate | undefined>;
  readonly read: GitHubAuditTemplate[];
  reads: number;
  /** Set by the first read GitHub refused; no read follows it. */
  refused?: GitHubReadRefusal;
}

/**
 * The commit a review recorded, when it differs from every template the catalog holds under the
 * recorded name and version, with the repository files to read there: the files of that name, or,
 * when the template was renamed since and no current file carries the name, every catalog file.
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
  const renamed = named.length === 0;
  const entries = (renamed ? templates : named).filter(({ origin }) => origin !== undefined);
  return settled || entries.length === 0
    ? undefined
    : { commit: provenance.revision.toLowerCase(), version: provenance.version, entries, renamed };
}

/** True when the file is read or cached; false when the bound or a refused read stopped it. */
async function resolveEntry(
  history: History,
  commit: string,
  { origin }: GitHubAuditTemplate,
): Promise<boolean> {
  if (origin === undefined) return true;
  const key = `${commit}|${String(origin.repository.id)}|${origin.path}`;
  if (history.cache.has(key)) return true;
  if (history.refused !== undefined || history.reads >= GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX)
    return false;
  history.reads += 1;
  const found = await readGitHubReviewTemplateAtCommit(history.request, { ...origin, commit });
  if (found.kind === "refused") {
    history.refused = found.reason;
    return false;
  }
  const template = found.kind === "template" ? found.template : undefined;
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

function needs(pull: GitHubAuditPull, templates: readonly GitHubAuditTemplate[]): readonly Need[] {
  return pull.reviews
    .filter(({ state }) => state !== "PENDING")
    .slice(-GITHUB_REVIEW_AUDIT_REVIEWS_MAX)
    .reverse()
    .flatMap(({ body }) => {
      const found = need(body, templates);
      return found === undefined ? [] : [found];
    });
}

/** The newest need of every pull request first, then the second newest of every one, and so on. */
function rounds(perPull: readonly (readonly Need[])[]): readonly Wanted[] {
  const depth = Math.max(0, ...perPull.map(({ length }) => length));
  return Array.from({ length: depth }, (_, round) =>
    perPull.flatMap((wanted, pull) => {
      const found = wanted[round];
      return found === undefined ? [] : [{ pull, need: found }];
    }),
  ).flat();
}

/**
 * The reviews to read: a verdict needs one judged review, so one busy pull request must not spend
 * the bound the others need. A renamed template's search reads every catalog file, so those
 * reviews come after every review whose template still carries its name.
 */
function queue(
  pulls: readonly GitHubAuditPull[],
  templates: readonly GitHubAuditTemplate[],
): readonly Wanted[] {
  const perPull = pulls.map((pull) => needs(pull, templates));
  const named = perPull.map((wanted) => wanted.filter(({ renamed }) => !renamed));
  const renamed = perPull.map((wanted) => wanted.filter(({ renamed: moved }) => moved));
  return [...rounds(named), ...rounds(renamed)];
}

/** Resolve the queue in order and collect the pull requests it left short. */
async function resolveQueue(
  history: History,
  wanted: readonly Wanted[],
  short: Set<number>,
  index = 0,
): Promise<void> {
  const item = wanted[index];
  if (item === undefined) return;
  if (!(await resolve(history, item.need))) short.add(item.pull);
  if (history.refused === undefined) await resolveQueue(history, wanted, short, index + 1);
}

export type GitHubRecordedTemplates =
  | {
      readonly pulls: readonly GitHubAuditPull[];
      readonly templates: readonly GitHubAuditTemplate[];
    }
  | { readonly refused: GitHubReadRefusal };

/**
 * A review records the default branch's commit its template was read at, so a later commit leaves
 * the current catalog at another revision. Read each template file such a review names at the
 * recorded commit and add it to the catalog, so the review is judged against the template it was
 * written for. A commit or file that does not exist there adds nothing: the review stays unjudged.
 * A read GitHub refuses (a rate limit, an expired token, a lost connection) refuses the audit, as
 * the current catalog read does, instead of turning every later review into an unjudged one.
 */
export async function withRecordedTemplates(
  request: GitHubReviewTemplateRequest,
  pulls: readonly GitHubAuditPull[],
  templates: readonly GitHubAuditTemplate[],
): Promise<GitHubRecordedTemplates> {
  const history: History = { request, cache: new Map(), read: [], reads: 0 };
  const short = new Set<number>();
  await resolveQueue(history, queue(pulls, templates), short);
  if (history.refused !== undefined) return { refused: history.refused };
  return {
    pulls: pulls.map((pull, index) =>
      short.has(index) ? { ...pull, reviewsTruncated: true } : pull,
    ),
    templates: [...templates, ...history.read],
  };
}
