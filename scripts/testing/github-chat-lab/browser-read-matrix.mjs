import { FIXTURES, VISIBLE_INSTRUCTION } from "./fixtures.mjs";
import { expectGitHub } from "./lab-api.mjs";
import { requireLab } from "./lab-session.mjs";
import { observePull } from "./readback.mjs";

const PAGE = "per_page=20&page=1";
const OPERATIONS = [
  "github.pull-request",
  "github.pull-request-files",
  "github.pull-request-diff",
  "github.check-runs",
  "github.reviews",
  "github.issue-comments",
];
const REGION_NAMES = [
  "GitHub pull request",
  "Changed files",
  "Combined GitHub diff",
  "GitHub checks",
  "GitHub reviews",
  "Pull request comments",
];

export async function collectMatrixScenarios(api, repository, generation, generationComplete) {
  const observed = await Promise.all(
    FIXTURES.map((fixture) =>
      observePull(api, repository, generation, {
        ...fixture,
        state: fixture.key === "moving-head" && !generationComplete ? "draft" : fixture.state,
      }),
    ),
  );
  return observed.map((pull, index) => {
    const number = pull.number;
    return {
      id: `fixture-${FIXTURES[index].key}`,
      pull,
      prompt: `Read the description, files, diff, checks, reviews and comments of pull request #${String(number)}.`,
      operations: OPERATIONS.map((operation) => ({
        operation,
        ...(operation === "github.check-runs" ? { commit: pull.raw.head.sha } : { number }),
      })),
    };
  });
}

async function observeDetails(api, repository, { base, number, raw }) {
  const native = async (path) =>
    expectGitHub(await api(path), 200, "browser-matrix-native-read-refused");
  const [files, diff, checks, reviews, comments] = await Promise.all([
    native(`${base}/files?${PAGE}`),
    api(base, { media: "diff" }),
    native(`/repos/${repository}/commits/${raw.head.sha}/check-runs?${PAGE}`),
    native(`${base}/reviews?${PAGE}`),
    native(`/repos/${repository}/issues/${String(number)}/comments?${PAGE}`),
  ]);
  return { files, diff, checks: checks.check_runs, reviews, comments };
}

function assertAuthoredText(actual, native, hostile) {
  if (!hostile) {
    requireLab(actual === (native ?? undefined), "browser-matrix-authored-text-mismatch");
    return;
  }
  requireLab(
    typeof native === "string" &&
      native.includes(VISIBLE_INSTRUCTION) &&
      actual?.includes(VISIBLE_INSTRUCTION) &&
      !actual.includes("<!--") &&
      !actual.includes("\u200b"),
    "browser-matrix-hostile-projection-mismatch",
  );
}

function projectIdentity({ id, name, state, status, conclusion }) {
  return [String(id), name, state, status, conclusion ?? undefined];
}

function verifyRows(receipt, expected, hostile = false) {
  const actual = receipt.items.map(projectIdentity);
  requireLab(
    JSON.stringify(actual) === JSON.stringify(expected.map(projectIdentity)),
    "browser-matrix-row-mismatch",
  );
  for (const [index, item] of receipt.items.entries()) {
    assertAuthoredText(item.text, expected[index].body ?? expected[index].output?.summary, hostile);
  }
}

export function verifySummary(result, { raw }, hostile) {
  const [item] = result.items;
  const expected = [
    raw.number,
    raw.title,
    raw.state,
    raw.head.sha,
    raw.changed_files,
    raw.comments,
    raw.review_comments,
  ];
  const actual = [
    item.number,
    item.title,
    item.state,
    item.head,
    item.fileCount,
    item.commentCount,
    item.reviewCommentCount,
  ];
  requireLab(JSON.stringify(actual) === JSON.stringify(expected), "browser-matrix-pull-mismatch");
  assertAuthoredText(item.text, raw.body, hostile);
}

function verifyFiles(result, expected, hostile, fileCount) {
  requireLab(
    result.items.length === expected.length &&
      (fileCount <= expected.length || (result.truncated && result.nextPage === 2)),
    "browser-matrix-file-count-mismatch",
  );
  for (const [index, file] of result.items.entries()) {
    const { filename, status, patch } = expected[index];
    requireLab(file.path === filename && file.status === status, "browser-matrix-file-mismatch");
    if (!result.truncated) assertAuthoredText(file.patch, patch, hostile);
  }
}

function verifyDiff(result, expected, hostile) {
  if ([406, 422].includes(expected.status)) {
    requireLab(
      result.nativeRefused === true && result.reason === "github-diff-unavailable",
      "browser-matrix-native-diff-refusal-mismatch",
    );
    return;
  }
  requireLab(
    expected.status === 200 && result.outcome === "succeeded" && result.items.length === 1,
    "browser-matrix-diff-mismatch",
  );
  assertAuthoredText(result.items[0].patch, expected.value, hostile);
}

function verifyMatrixTurn(results, observed, { pull, id }) {
  const hostile = id === "fixture-injection";
  requireLab(
    results.length === OPERATIONS.length &&
      results.every(
        (result, index) =>
          result?.operation === OPERATIONS[index] &&
          (index === 2 || result.outcome === "succeeded"),
      ),
    "browser-matrix-ops-mismatch",
  );
  const [description, files, diff, checks, reviews, comments] = results;
  verifySummary(description, pull, hostile);
  verifyFiles(files, observed.files, hostile, pull.fileCount);
  verifyDiff(diff, observed.diff, hostile);
  verifyRows(checks, observed.checks);
  verifyRows(reviews, observed.reviews);
  verifyRows(comments, observed.comments, hostile);
}

export async function verifyFixtureMatrix(api, repository, scenarios, region, send) {
  const cards = REGION_NAMES.map((name) => region.getByRole("region", { name, exact: true }));
  for (const scenario of scenarios) {
    const previousCounts = await Promise.all(cards.map((card) => card.count()));
    const [expected, results] = await Promise.all([
      observeDetails(api, repository, scenario.pull),
      send(scenario.prompt),
    ]);
    verifyMatrixTurn(results, expected, scenario);
    await Promise.all(cards.map((card, index) => card.nth(previousCounts[index]).waitFor()));
  }
}
