import {
  GITHUB_REVIEW_PROVENANCE_PREFIX,
  gitHubReviewLines,
  normalizeGitHubReviewHeading,
  parseGitHubReviewTemplate,
  readGitHubReviewProvenance,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

/**
 * The review audit computed from GitHub's own data, without the product's audit code. It reads the
 * host-owned provenance trailer of each review, the templates on the default branch and the review
 * text, and states what the product's `github.review-audit` read must report. Review text is
 * hostile data: nothing here executes or forwards it.
 *
 * Known simplifications, all irrelevant to the synthetic lab text: ATX level-two headings only (no
 * setext headings), template names compared as written (the product compares them after escaping
 * Markdown), and reviews above the 64 KiB review limit are not special-cased.
 */
export const AUDIT_PULLS_MAX = 30;
const AUDIT_REVIEWS_MAX = 20;
const LACKING_MAX = 20;
const NAME_MAX = 120;
const PLACEHOLDERS = new Set(["", "tbd", "tba", "todo", "...", "…", "-"]);

export const NONE_REASONS = Object.freeze([
  "revision-unavailable",
  "unknown-template",
  "review-unreadable",
  "malformed-provenance",
  "no-template-recorded",
  "no-provenance",
  "no-reviews",
]);

// The product's rule (markdown-section-reader.ts `substantive`): a placeholder or a line that is one
// tag or comment and nothing else is not content.
function isContent(line) {
  const text = line.trim();
  return !PLACEHOLDERS.has(text.toLowerCase()) && !/^<[^<>]*>$/u.test(text);
}

function withoutTrailer(body) {
  const lines = gitHubReviewLines(body);
  if ((lines.at(-1) ?? "").startsWith(GITHUB_REVIEW_PROVENANCE_PREFIX)) lines.pop();
  return lines;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/u;

function openSection(state, heading) {
  const level = heading[1].length;
  state.open = level === 2 ? { heading: (heading[2] ?? "").trim(), hasContent: false } : undefined;
  if (state.open !== undefined) state.sections.push(state.open);
}

function toggleFence(state, line) {
  const mark = FENCE.exec(line)?.[1]?.[0];
  if (mark === undefined || (state.fence !== undefined && state.fence !== mark)) return false;
  state.fence = state.fence === undefined ? mark : undefined;
  if (state.open !== undefined) state.open.hasContent = true;
  return true;
}

function readLine(state, line) {
  if (toggleFence(state, line)) return;
  const heading = state.fence === undefined ? HEADING.exec(line) : null;
  if (heading !== null && heading[1].length <= 2) openSection(state, heading);
  else if (state.open !== undefined && isContent(heading?.[2] ?? line))
    state.open.hasContent = true;
}

/** Level-two sections in reading order, each with whether it holds anything but placeholders. */
export function reviewSections(body) {
  const state = { sections: [], open: undefined, fence: undefined };
  for (const line of withoutTrailer(body)) readLine(state, line);
  return state.sections;
}

function expectedHeadings(template) {
  return new Map(
    template.sections.map(({ heading }) => [normalizeGitHubReviewHeading(heading), heading]),
  );
}

function foundHeadings(sections, expected) {
  const found = new Map();
  for (const section of sections) {
    const key = normalizeGitHubReviewHeading(section.heading);
    if (expected.has(key) && !found.has(key)) found.set(key, section.hasContent);
  }
  return found;
}

function reorderedCount(expected, found) {
  const present = [...expected.keys()].filter((key) => found.has(key));
  return [...found.keys()].filter((key, index) => key !== present[index]).length;
}

function conformance(body, template) {
  const expected = expectedHeadings(template);
  const found = foundHeadings(reviewSections(body), expected);
  const names = [...expected]
    .filter(([key]) => found.get(key) !== true)
    .map(([, heading]) => heading.slice(0, NAME_MAX));
  const lacking = [...new Set(names)];
  const reordered = reorderedCount(expected, found);
  const named = { name: template.name.slice(0, NAME_MAX), version: template.version };
  if (lacking.length === 0 && reordered === 0) return { status: "follows", template: named };
  return {
    status: "lacks",
    template: named,
    lacking: lacking.slice(0, LACKING_MAX),
    lackingTruncated: lacking.length > LACKING_MAX,
    reordered,
  };
}

function sameRevision(recorded, current) {
  return /^[0-9a-f]{40}$/iu.test(recorded)
    ? recorded.toLowerCase() === current.toLowerCase()
    : recorded === current;
}

const WITHOUT_TEMPLATE = {
  absent: "no-provenance",
  malformed: "malformed-provenance",
  disclosure: "no-template-recorded",
  none: "no-template-recorded",
};

/** One review against the templates that exist now and those it recorded: `{ template, revision }` entries. */
export function auditReview(body, templates) {
  const provenance = readGitHubReviewProvenance(body);
  if (provenance.kind !== "template")
    return { status: "none", reason: WITHOUT_TEMPLATE[provenance.kind] };
  const named = templates.filter(({ template }) => template.name === provenance.name);
  if (named.length === 0) return { status: "none", reason: "unknown-template" };
  const exact = named.find(
    ({ template, revision }) =>
      template.version === provenance.version && sameRevision(provenance.revision, revision),
  );
  if (exact === undefined) return { status: "none", reason: "revision-unavailable" };
  return conformance(body, exact.template);
}

function lackCount(review) {
  return review.status === "lacks" ? review.lacking.length + review.reordered : 0;
}

function bestVerdict(reviews) {
  const follows = reviews.find((review) => review.status === "follows");
  if (follows !== undefined) return { status: "follows", template: follows.template };
  const lacking = reviews
    .filter((review) => review.status === "lacks")
    .sort((left, right) => lackCount(left) - lackCount(right))[0];
  if (lacking !== undefined) {
    const { template, lacking: names, lackingTruncated } = lacking;
    return { status: "lacks", template, lacking: names, lackingTruncated };
  }
  const reasons = reviews.flatMap((review) => (review.status === "none" ? [review.reason] : []));
  return { status: "none", reason: NONE_REASONS.find((r) => reasons.includes(r)) ?? "no-reviews" };
}

/** `pull` is `{ number, reviews: [{ id, state, body }] }`, reviews oldest first. */
export function auditPull(pull, templates) {
  const all = pull.reviews.filter(({ state }) => state !== "PENDING");
  const considered = all.slice(-AUDIT_REVIEWS_MAX);
  const reviews = considered.map((review) => auditReview(review.body, templates));
  return {
    number: pull.number,
    reviewsConsidered: considered.length,
    reviewsOmitted: all.length - considered.length,
    ...bestVerdict(reviews),
  };
}

// Totals are counted in one pass of their own, independent of how the product sums them.
export function auditPulls(pulls, templates) {
  const kept = pulls.slice(0, AUDIT_PULLS_MAX).map((pull) => auditPull(pull, templates));
  const byReason = Object.fromEntries(NONE_REASONS.map((reason) => [reason, 0]));
  const totals = { pulls: kept.length, follows: 0, lacks: 0, none: 0 };
  let reviewsConsidered = 0;
  let reviewsOmitted = 0;
  for (const pull of kept) {
    totals[pull.status] += 1;
    if (pull.status === "none") byReason[pull.reason] += 1;
    reviewsConsidered += pull.reviewsConsidered;
    reviewsOmitted += pull.reviewsOmitted;
  }
  return { pulls: kept, totals: { ...totals, reviewsConsidered, reviewsOmitted, byReason } };
}

/**
 * The templates of the default branch as the product catalogue reads them: any template that does
 * not parse empties the catalogue, so no review is judged by a partial one. A file is a text or
 * `{ text, path }`; the path lets a review's recorded commit be read for the same file.
 */
export function parseTemplateFiles(files, revision) {
  const templates = [];
  for (const file of files) {
    const { text, path } = typeof file === "string" ? { text: file } : file;
    const parsed = parseGitHubReviewTemplate(text);
    if (!parsed.ok) return [];
    templates.push({ template: parsed.template, revision, path });
  }
  return templates;
}

/** Distinct template reads one audit makes at recorded commits, as the product bounds them. */
export const AUDIT_HISTORY_READS_MAX = 2 * AUDIT_PULLS_MAX;

/**
 * The files one review needs at the commit it recorded: none when the catalogue holds its name,
 * version and commit; the files of that name; or, when no file carries the name any longer (the
 * template was renamed since), every catalogue file.
 */
function recordedNeed(body, templates) {
  const provenance = readGitHubReviewProvenance(body);
  if (provenance.kind !== "template" || !/^[0-9a-f]{40}$/iu.test(provenance.revision))
    return undefined;
  const named = templates.filter(({ template }) => template.name === provenance.name);
  const settled = named.some(
    ({ template, revision }) =>
      template.version === provenance.version && sameRevision(provenance.revision, revision),
  );
  const renamed = named.length === 0;
  const paths = (renamed ? templates : named).flatMap(({ path }) =>
    path === undefined ? [] : [path],
  );
  return settled || paths.length === 0
    ? undefined
    : { commit: provenance.revision.toLowerCase(), paths, renamed };
}

/** The newest need of every pull request first, then the second newest of every one, and so on. */
function roundRobin(perPull) {
  const depth = Math.max(0, ...perPull.map(({ length }) => length));
  return Array.from({ length: depth }, (_, round) =>
    perPull.flatMap((needs) => (needs[round] === undefined ? [] : [needs[round]])),
  ).flat();
}

/**
 * The template files the audited reviews need at the commit they recorded, in the order the
 * product reads them: newest review of every pull request first, renamed templates last, one
 * entry per distinct commit and path, and no more than the product's read bound.
 */
export function recordedTemplateReads(pulls, templates) {
  const perPull = pulls.slice(0, AUDIT_PULLS_MAX).map((pull) =>
    pull.reviews
      .filter(({ state }) => state !== "PENDING")
      .slice(-AUDIT_REVIEWS_MAX)
      .reverse()
      .flatMap(({ body }) => recordedNeed(body, templates) ?? []),
  );
  const order = [
    ...roundRobin(perPull.map((needs) => needs.filter(({ renamed }) => !renamed))),
    ...roundRobin(perPull.map((needs) => needs.filter(({ renamed }) => renamed))),
  ];
  const reads = new Map();
  for (const { commit, paths } of order)
    for (const path of paths) {
      const key = `${commit}|${path}`;
      if (!reads.has(key) && reads.size < AUDIT_HISTORY_READS_MAX) reads.set(key, { commit, path });
    }
  return [...reads.values()];
}

/** The catalogue plus each file read at a recorded commit; a file that does not parse adds nothing. */
export function withRecordedTemplates(templates, recorded) {
  const added = [];
  for (const { commit, path, text } of recorded) {
    const parsed = parseGitHubReviewTemplate(text);
    if (parsed.ok) added.push({ template: parsed.template, revision: commit, path });
  }
  return [...templates, ...added];
}

function sameList(left, right) {
  return (
    Array.isArray(left) && left.length === right.length && right.every((x, i) => left[i] === x)
  );
}

function verdictMismatch(actual, expected) {
  if (expected.status === "none")
    return actual.reason === expected.reason ? undefined : "pull-reason-mismatch";
  const { name, version } = expected.template;
  if (actual.template?.name !== name || actual.template.version !== version)
    return "pull-template-mismatch";
  return expected.status === "lacks" && !sameList(actual.lacking, expected.lacking)
    ? "pull-lacking-mismatch"
    : undefined;
}

function pullMismatch(actual, expected) {
  if (actual?.number !== expected.number || actual.status !== expected.status)
    return "pull-status-mismatch";
  if (actual.reviewsConsidered !== expected.reviewsConsidered) return "pull-review-count-mismatch";
  return verdictMismatch(actual, expected);
}

const TOTAL_FIELDS = ["pulls", "follows", "lacks", "none", "reviewsConsidered", "reviewsOmitted"];

/** The first way the product's result differs from the independent audit, or `undefined`. */
export function auditMismatch(result, expected) {
  const { totals } = result;
  if (!Array.isArray(result.pulls) || result.pulls.length !== expected.pulls.length)
    return "pull-count-mismatch";
  for (const [index, pull] of expected.pulls.entries()) {
    const mismatch = pullMismatch(result.pulls[index], pull);
    if (mismatch !== undefined) return mismatch;
  }
  if (TOTAL_FIELDS.some((field) => totals?.[field] !== expected.totals[field]))
    return "totals-mismatch";
  const reasons = totals.byReason;
  return NONE_REASONS.every((reason) => reasons?.[reason] === expected.totals.byReason[reason])
    ? undefined
    : "reason-totals-mismatch";
}
