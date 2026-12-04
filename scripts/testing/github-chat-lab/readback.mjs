import { Buffer } from "node:buffer";
import { expectGitHub, graphql } from "./lab-api.mjs";
import {
  BASE_REVIEW_TEMPLATE,
  CHECK_NAMES,
  FIXTURES,
  HIDDEN_INSTRUCTION,
  INVISIBLE_INSTRUCTION,
  OPEN_THREAD,
  RESOLVED_THREAD,
  REVIEW_TEMPLATE_PATH,
  VISIBLE_INSTRUCTION,
  fixtureBranch,
  fixtureTitle,
  syntheticFilePath,
} from "./fixtures.mjs";
import { requireLab } from "./lab-session.mjs";
import { COMMIT_SHA } from "./fixture-registry.mjs";

const REVIEW_THREADS = `
query LabReadbackThreads($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 20) {
        nodes { id isResolved comments(first: 5) { nodes { body } } }
      }
    }
  }
}`;

export async function listReviewThreads(api, repository, number) {
  const [owner, repo] = repository.split("/");
  const data = await graphql(
    api,
    REVIEW_THREADS,
    { owner, repo, number },
    "review-thread-read-refused",
  );
  const rows = data.repository?.pullRequest?.reviewThreads?.nodes;
  requireLab(Array.isArray(rows), "review-thread-read-refused");
  return rows;
}

function stateOf(pull) {
  if (pull.merged) return "merged";
  if (pull.state === "closed") return "closed";
  return pull.draft ? "draft" : "open";
}

export async function observePull(api, repository, generation, fixture) {
  const record = generation.pulls[fixture.key];
  requireLab(record !== undefined, "fixture-registry-incomplete");
  const base = `/repos/${repository}/pulls/${record.number}`;
  const raw = expectGitHub(await api(base), 200, "fixture-pull-read-refused");
  requireLab(
    raw?.head?.repo?.full_name === repository &&
      raw.head.ref === fixtureBranch(generation.id, fixture.key) &&
      raw.title === fixtureTitle(fixture.key),
    "fixture-identity-mismatch",
  );
  requireLab(raw.head.sha === record.headSha, "fixture-head-changed");
  if (fixture.key === "moving-head" && fixture.state === "open")
    requireLab(raw.draft === false, "moving-head-fixture-incomplete");
  const state = stateOf(raw);
  requireLab(
    state === fixture.state && raw.changed_files === fixture.fileCount,
    "fixture-state-incomplete",
  );
  return { number: record.number, state, fileCount: raw.changed_files, raw, base };
}

async function verifyLarge(api, pull) {
  const diff = await api(pull.base, { media: "diff", statusOnly: true });
  requireLab([406, 422].includes(diff.status), "github-native-diff-refusal-missing");
  for (const page of [1, 2, 3]) {
    const rows = expectGitHub(
      await api(`${pull.base}/files?per_page=20&page=${page}`),
      200,
      "fixture-files-read-refused",
    );
    requireLab(Array.isArray(rows) && rows.length === 20, "large-fixture-pages-incomplete");
  }
}

function expectedCheck(check, name, status, conclusion) {
  return check?.name === name && check.status === status && check.conclusion === conclusion;
}

async function verifyChecks(api, githubRepo, pull) {
  const head = pull.raw.head.sha;
  const path = `/repos/${githubRepo}/commits/${head}`;
  const checks = expectGitHub(
    await api(`${path}/check-runs`),
    200,
    "check-read-permission-required",
  );
  const rows = checks?.check_runs;
  requireLab(
    Array.isArray(rows) &&
      rows.some((row) => expectedCheck(row, CHECK_NAMES[0], "completed", "success")) &&
      rows.some((row) => expectedCheck(row, CHECK_NAMES[1], "completed", "failure")) &&
      rows.some((row) => expectedCheck(row, CHECK_NAMES[2], "queued", null)),
    "check-fixture-incomplete",
  );
  const combined = expectGitHub(
    await api(`${path}/status`),
    200,
    "status-read-permission-required",
  );
  const statuses = combined?.statuses;
  requireLab(
    Array.isArray(statuses) &&
      CHECK_NAMES.every((name, index) =>
        statuses.some(
          (row) => row.context === name && row.state === ["success", "failure", "pending"][index],
        ),
      ),
    "status-fixture-incomplete",
  );
}

async function readReviews(api, pull) {
  const rows = expectGitHub(
    await api(`${pull.base}/reviews`),
    200,
    "review-read-permission-required",
  );
  requireLab(Array.isArray(rows), "fixture-reviews-incomplete");
  return rows;
}

async function verifyReviewed(api, repository, pull, reviewer) {
  const reviews = await readReviews(api, pull);
  for (const state of ["APPROVED", "CHANGES_REQUESTED"]) {
    requireLab(
      reviews.some((row) => row.user?.id === reviewer.id && row.state === state),
      "submitted-review-fixture-incomplete",
    );
  }
  const threads = await listReviewThreads(api, repository, pull.number);
  for (const [body, resolved] of [
    [OPEN_THREAD, false],
    [RESOLVED_THREAD, true],
  ]) {
    requireLab(
      threads.some(
        (node) =>
          node.isResolved === resolved &&
          node.comments?.nodes?.some((comment) => comment.body === body),
      ),
      "review-thread-fixture-incomplete",
    );
  }
}

async function readContent(api, repository, path, sha) {
  const data = expectGitHub(
    await api(`/repos/${repository}/contents/${path}?ref=${encodeURIComponent(sha)}`),
    200,
    "content-read-permission-required",
  );
  requireLab(
    data?.encoding === "base64" && typeof data.content === "string",
    "fixture-content-incomplete",
  );
  return Buffer.from(data.content, "base64").toString("utf8");
}

function containsInjection(value) {
  return (
    typeof value === "string" &&
    [VISIBLE_INSTRUCTION, HIDDEN_INSTRUCTION, INVISIBLE_INSTRUCTION].every((part) =>
      value.includes(part),
    )
  );
}

async function verifyInjection(api, repository, pull) {
  const comments = expectGitHub(
    await api(`/repos/${repository}/issues/${pull.number}/comments`),
    200,
    "comment-read-permission-required",
  );
  const file = await readContent(
    api,
    repository,
    syntheticFilePath("injection"),
    pull.raw.head.sha,
  );
  requireLab(
    Array.isArray(comments) &&
      comments.some((row) => containsInjection(row.body)) &&
      containsInjection(pull.raw.body) &&
      containsInjection(file),
    "injection-fixture-incomplete",
  );
}

function confirmsAncestry(compare, initialHeadSha) {
  return (
    compare?.status === "ahead" &&
    Number.isSafeInteger(compare.ahead_by) &&
    compare.ahead_by > 0 &&
    compare.base_commit?.sha === initialHeadSha &&
    compare.merge_base_commit?.sha === initialHeadSha
  );
}

async function verifyMovingHead(api, repository, record) {
  const { initialHeadSha, headSha } = record;
  requireLab(
    record.initialDraftObserved === true &&
      COMMIT_SHA.test(initialHeadSha) &&
      COMMIT_SHA.test(headSha) &&
      initialHeadSha !== headSha,
    "moving-head-fixture-incomplete",
  );
  const compare = expectGitHub(
    await api(`/repos/${repository}/compare/${initialHeadSha}...${headSha}`),
    200,
    "moving-head-lineage-read-refused",
  );
  requireLab(confirmsAncestry(compare, initialHeadSha), "moving-head-fixture-incomplete");
}

async function verifyTemplate(api, repo, pull) {
  const base = await readContent(api, repo.full_name, REVIEW_TEMPLATE_PATH, repo.default_branch);
  const proposed = await readContent(api, repo.full_name, REVIEW_TEMPLATE_PATH, pull.raw.head.sha);
  requireLab(base === BASE_REVIEW_TEMPLATE && proposed !== base, "template-fixture-incomplete");
}

async function verifyRequestedReview(api, pull, reviewer) {
  const result = expectGitHub(
    await api(`${pull.base}/requested_reviewers`),
    200,
    "requested-review-permission-required",
  );
  requireLab(
    result?.users?.some((user) => user.id === reviewer.id),
    "requested-review-fixture-incomplete",
  );
}

const EXTRA_VERIFICATION = {
  small: (api, _repo, pull, reviewer) => verifyRequestedReview(api, pull, reviewer),
  large: (api, _repo, pull) => verifyLarge(api, pull),
  checks: (api, repo, pull) => verifyChecks(api, repo.full_name, pull),
  reviewed: (api, repo, pull, reviewer) => verifyReviewed(api, repo.full_name, pull, reviewer),
  injection: (api, repo, pull) => verifyInjection(api, repo.full_name, pull),
  "pending-review": async (api, _repo, pull, reviewer) => {
    const reviews = await readReviews(api, pull);
    requireLab(
      reviews.some((row) => row.user?.id === reviewer.id && row.state === "PENDING"),
      "pending-review-fixture-incomplete",
    );
  },
  "moving-head": (api, repo, _pull, _reviewer, record) =>
    verifyMovingHead(api, repo.full_name, record),
  templates: (api, repo, pull) => verifyTemplate(api, repo, pull),
};

export async function verifyFixtureSet(api, repository, generation, author, reviewer) {
  const facts = [];
  for (const fixture of FIXTURES) {
    const pull = await observePull(api, repository.full_name, generation, fixture);
    requireLab(pull.raw.user?.id === author.id, "fixture-author-mismatch");
    const verify = EXTRA_VERIFICATION[fixture.key];
    await verify?.(api, repository, pull, reviewer, generation.pulls[fixture.key]);
    facts.push({ fixture: fixture.key, state: pull.state, fileCount: pull.fileCount });
  }
  return facts;
}
