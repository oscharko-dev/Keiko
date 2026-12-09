import { setTimeout as delay } from "node:timers/promises";
import { expectGitHub, graphql } from "./lab-api.mjs";
import { requireLab } from "./lab-session.mjs";
import { advanceFixtureHead } from "./seed-author.mjs";
import { listReviewThreads } from "./readback.mjs";
import {
  AUDIT_TEMPLATE_NAME,
  AUDIT_TEMPLATE_VERSION,
  CHECK_NAMES,
  FIXTURES,
  OPEN_THREAD,
  RESOLVED_THREAD,
  fixtureBranch,
  fixtureTitle,
  syntheticFilePath,
} from "./fixtures.mjs";

const RESOLVE_THREAD = `
mutation LabResolveThread($id: ID!) {
  resolveReviewThread(input: {threadId: $id}) { thread { isResolved } }
}`;
const READY_PULL = `
mutation LabPublishFixture($id: ID!) {
  markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } }
}`;

function pullPath(repo, fixture) {
  return `/repos/${repo.full_name}/pulls/${fixture.number}`;
}

async function ensureReview(api, path, reviewer, state, data) {
  const route = `${path}/reviews`;
  const previous = expectGitHub(await api(route), 200, "review-read-permission-required");
  if (previous.some((row) => row.user?.id === reviewer.id && row.state === state)) return;
  expectGitHub(
    await api(route, { method: "POST", data }),
    200,
    "review-create-permission-required",
  );
}

function threadComment(body, line) {
  return { body, path: syntheticFilePath("reviewed"), line, side: "RIGHT" };
}

async function resolveFixtureThread(api, repo, number) {
  const threads = await listReviewThreads(api, repo.full_name, number);
  const target = threads.find((node) =>
    node.comments?.nodes?.some(({ body }) => body === RESOLVED_THREAD),
  );
  requireLab(typeof target?.id === "string", "review-thread-seed-incomplete");
  if (target.isResolved) return;
  const resolved = await graphql(
    api,
    RESOLVE_THREAD,
    { id: target.id },
    "review-thread-resolution-refused",
  );
  requireLab(
    resolved.resolveReviewThread?.thread?.isResolved === true,
    "review-thread-resolution-refused",
  );
}

export async function seedAuthorReview(api, repo, generation, author) {
  const fixture = generation.pulls.reviewed;
  const path = pullPath(repo, fixture);
  const comment = {
    body: "Synthetic author review comments",
    event: "COMMENT",
    commit_id: fixture.headSha,
    comments: [threadComment(OPEN_THREAD, 1), threadComment(RESOLVED_THREAD, 2)],
  };
  await ensureReview(api, path, author, "COMMENTED", comment);
  await resolveFixtureThread(api, repo, fixture.number);
}

async function seedExistingReviews(api, repo, generation, reviewer) {
  const fixture = generation.pulls.reviewed;
  const path = pullPath(repo, fixture);
  await ensureReview(api, path, reviewer, "APPROVED", {
    body: "Synthetic approved review",
    event: "APPROVE",
    commit_id: fixture.headSha,
  });
  await ensureReview(api, path, reviewer, "CHANGES_REQUESTED", {
    body: "Synthetic change request",
    event: "REQUEST_CHANGES",
    commit_id: fixture.headSha,
  });
}

const COMMIT_SHA = /^[0-9a-f]{40}$/u;

function auditTrailer(commit, head, check) {
  const name = `${AUDIT_TEMPLATE_NAME} v${String(AUDIT_TEMPLATE_VERSION)}`;
  return `Review provenance | Template ${name} | Template revision ${commit} | Head ${head} | Check ${check} | Prepared with Keiko`;
}

export function templatedReviewBody(commit, head) {
  return [
    "## Summary",
    "Synthetic review that follows the synthetic review template.",
    "",
    auditTrailer(commit, head, "conforms"),
  ].join("\n");
}

/**
 * A review that names `template` (a parsed Keiko review template) and leaves its last section empty,
 * as a person may publish a flagged draft: the review audit must name the template and the section
 * it lacks. Every other section carries text.
 */
export function lackingReviewBody(template, commit, head) {
  const last = template.sections.length - 1;
  const sections = template.sections.flatMap(({ heading }, index) =>
    index === last ? [`## ${heading}`, ""] : [`## ${heading}`, "Synthetic section text.", ""],
  );
  const name = `${template.name} v${String(template.version)}`;
  return [
    "Synthetic review whose last template section was left empty.",
    "",
    ...sections,
    `Review provenance | Template ${name} | Template revision ${commit} | Head ${head} | Check advisory 1 | Prepared with Keiko`,
  ].join("\n");
}

/**
 * A submitted review whose provenance trailer names the default-branch audit template at the
 * default branch's current commit, so the templated audit step has a verdict to find. A review
 * already carrying that exact trailer is kept.
 */
async function seedTemplatedReview(api, repo, generation, reviewer) {
  const fixture = generation.pulls.templates;
  const path = pullPath(repo, fixture);
  const commits = expectGitHub(
    await api(
      `/repos/${repo.full_name}/commits?sha=${encodeURIComponent(repo.default_branch)}&per_page=1`,
    ),
    200,
    "default-commit-read-refused",
  );
  const commit = commits?.[0]?.sha;
  requireLab(COMMIT_SHA.test(commit ?? ""), "default-commit-unavailable");
  const body = templatedReviewBody(commit, fixture.headSha);
  const previous = expectGitHub(
    await api(`${path}/reviews?per_page=100`),
    200,
    "review-read-permission-required",
  );
  if (previous.some((row) => row.user?.id === reviewer.id && row.body === body)) return;
  expectGitHub(
    await api(`${path}/reviews`, {
      method: "POST",
      data: { body, event: "COMMENT", commit_id: fixture.headSha },
    }),
    200,
    "review-create-permission-required",
  );
}

async function ensureReviewRequest(api, repo, fixture, reviewer) {
  const route = `${pullPath(repo, fixture)}/requested_reviewers`;
  const current = expectGitHub(await api(route), 200, "review-request-read-refused");
  if (current.users.some((user) => user.id === reviewer.id)) return;
  expectGitHub(
    await api(route, { method: "POST", data: { reviewers: [reviewer.login] } }),
    201,
    "review-request-create-refused",
  );
}

async function githubChecksReady(api, repo, fixture) {
  const uri = `/repos/${repo.full_name}/commits/${fixture.headSha}/check-runs`;
  for (let attempt = 0; attempt < 36; attempt += 1) {
    const response = expectGitHub(await api(uri), 200, "check-read-permission-required");
    if (CHECK_NAMES.every((name) => response.check_runs.some((value) => value.name === name)))
      return;
    if (attempt < 35) await delay(5000);
  }
  requireLab(false, "native-check-seeding-incomplete");
}

/** GitHub shows a moved branch on its pull request a moment after it accepts the ref update. */
const HEAD_POLL = { attempts: 24, intervalMs: 2500 };

async function movedPull(api, path, headSha, { attempts, intervalMs }) {
  for (let attempt = 1; ; attempt += 1) {
    const pull = expectGitHub(await api(path), 200, "moving-head-pull-read-refused");
    if (pull.head?.sha === headSha && typeof pull.node_id === "string") return pull;
    requireLab(attempt < attempts, "moving-head-pull-update-pending");
    await delay(intervalMs);
  }
}

async function publishMovedFixture(api, repo, generation, record, headPoll) {
  const original = generation.pulls["moving-head"];
  requireLab(original?.initialDraftObserved === true, "moving-head-fixture-incomplete");
  if (original.initialHeadSha !== undefined) return;
  const headSha = await advanceFixtureHead(api, repo, generation, original);
  const path = pullPath(repo, original);
  const pull = await movedPull(api, path, headSha, headPoll);
  if (pull.draft === true) {
    const result = await graphql(
      api,
      READY_PULL,
      { id: pull.node_id },
      "moving-head-publication-refused",
    );
    requireLab(
      result.markPullRequestReadyForReview?.pullRequest?.isDraft === false,
      "moving-head-publication-refused",
    );
  } else requireLab(pull.draft === false, "moving-head-publication-refused");
  record("moving-head", {
    number: original.number,
    headSha,
    initialHeadSha: original.headSha,
    initialDraftObserved: true,
  });
}

export async function completeReviewFixtures(
  authorApi,
  reviewerApi,
  repo,
  generation,
  reviewer,
  record,
  headPoll = HEAD_POLL,
) {
  await ensureReviewRequest(authorApi, repo, generation.pulls.small, reviewer);
  const pending = generation.pulls["pending-review"];
  await ensureReview(reviewerApi, pullPath(repo, pending), reviewer, "PENDING", {
    body: "Synthetic pending review",
    commit_id: pending.headSha,
  });
  await seedExistingReviews(reviewerApi, repo, generation, reviewer);
  await seedTemplatedReview(reviewerApi, repo, generation, reviewer);
  await publishMovedFixture(authorApi, repo, generation, record, headPoll);
  await githubChecksReady(reviewerApi, repo, generation.pulls.checks);
}

async function archiveFixture(api, repo, generation, fixture, author) {
  const entry = generation.pulls[fixture.key];
  requireLab(entry !== undefined, "previous-fixture-registry-incomplete");
  const path = pullPath(repo, entry);
  const pull = expectGitHub(await api(path), 200, "previous-fixture-read-refused");
  requireLab(
    pull?.user?.id === author.id &&
      pull.head?.repo?.full_name === repo.full_name &&
      pull.head.ref === fixtureBranch(generation.id, fixture.key) &&
      pull.title === fixtureTitle(fixture.key),
    "previous-fixture-identity-mismatch",
  );
  if (pull.state === "closed") return;
  expectGitHub(
    await api(path, { method: "PATCH", data: { state: "closed" } }),
    200,
    "previous-fixture-close-refused",
  );
}

/**
 * The identity that opened the previous generation. A registry written before the author was
 * recorded names it through its own pull requests: all of them must have one author, and each is
 * still bound to the generation by its branch and title when it is closed.
 */
export async function previousGenerationAuthor(api, repo, previous) {
  if (previous === undefined) return undefined;
  if (previous.authorId !== undefined) return { id: previous.authorId };
  const authors = new Set();
  for (const fixture of FIXTURES) {
    const entry = previous.pulls[fixture.key];
    requireLab(entry !== undefined, "previous-fixture-registry-incomplete");
    const pull = expectGitHub(
      await api(pullPath(repo, entry)),
      200,
      "previous-fixture-read-refused",
    );
    authors.add(pull?.user?.id);
  }
  const [id] = authors;
  requireLab(authors.size === 1 && Number.isSafeInteger(id), "previous-fixture-identity-mismatch");
  return { id };
}

export async function archivePreviousGeneration(authorApi, repo, previous, author) {
  if (previous === undefined) return;
  for (const fixture of FIXTURES) await archiveFixture(authorApi, repo, previous, fixture, author);
}
