import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import {
  BASE_REVIEW_TEMPLATE,
  CHECK_NAMES,
  FIXTURES,
  OPEN_THREAD,
  RESOLVED_THREAD,
  REVIEW_TEMPLATE_PATH,
  fixtureBody,
  fixtureBranch,
  fixtureTitle,
  syntheticFilePath,
} from "../testing/github-chat-lab/fixtures.mjs";
import { verifyFixtureSet } from "../testing/github-chat-lab/readback.mjs";

const REPO = { full_name: "example-team/fixture-lab", default_branch: "main" };
const AUTHOR = { id: 21 };
const REVIEWER = { id: 22 };
const ROOT = `/repos/${REPO.full_name}`;
const SHA = (number) => number.toString(16).padStart(40, "0");
const FIRST_HEAD = SHA(101);

function data(status, value) {
  return { status, value };
}

function content(text) {
  return { encoding: "base64", content: Buffer.from(text).toString("base64") };
}

function fixtureRows() {
  const generation = { id: "2".repeat(24), pulls: {} };
  const paths = {};
  const routes = new Map();
  for (const [index, fixture] of FIXTURES.entries()) {
    const number = index + 20;
    const headSha = SHA(number);
    generation.pulls[fixture.key] = { number, headSha };
    const path = `${ROOT}/pulls/${String(number)}`;
    paths[fixture.key] = path;
    routes.set(
      path,
      data(200, {
        number,
        user: AUTHOR,
        title: fixtureTitle(fixture.key),
        body: fixtureBody(fixture.key),
        head: { sha: headSha, ref: fixtureBranch(generation.id, fixture.key), repo: REPO },
        state: fixture.state === "closed" || fixture.state === "merged" ? "closed" : "open",
        draft: fixture.state === "draft",
        merged: fixture.state === "merged",
        changed_files: fixture.fileCount,
      }),
    );
  }
  return { generation, paths, routes };
}

function checks(routes, sha) {
  const root = `${ROOT}/commits/${sha}`;
  routes.set(
    `${root}/check-runs`,
    data(200, {
      check_runs: [
        { name: CHECK_NAMES[0], status: "completed", conclusion: "success" },
        { name: CHECK_NAMES[1], status: "completed", conclusion: "failure" },
        { name: CHECK_NAMES[2], status: "queued", conclusion: null },
      ],
    }),
  );
  routes.set(
    `${root}/status`,
    data(200, {
      statuses: [
        { context: CHECK_NAMES[0], state: "success" },
        { context: CHECK_NAMES[1], state: "failure" },
        { context: CHECK_NAMES[2], state: "pending" },
      ],
    }),
  );
}

function reviewFacts({ paths, routes }) {
  routes.set(`${paths.small}/requested_reviewers`, data(200, { users: [REVIEWER] }));
  routes.set(
    `${paths.reviewed}/reviews`,
    data(200, [
      { state: "APPROVED", user: REVIEWER },
      { state: "CHANGES_REQUESTED", user: REVIEWER },
    ]),
  );
  routes.set(
    `${paths["pending-review"]}/reviews`,
    data(200, [{ state: "PENDING", user: REVIEWER }]),
  );
  routes.set(
    "/graphql",
    data(200, {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                { id: "open", isResolved: false, comments: { nodes: [{ body: OPEN_THREAD }] } },
                {
                  id: "resolved",
                  isResolved: true,
                  comments: { nodes: [{ body: RESOLVED_THREAD }] },
                },
              ],
            },
          },
        },
      },
    }),
  );
}

function fixtureReadback() {
  const scenario = fixtureRows();
  const { paths, generation, routes } = scenario;
  reviewFacts(scenario);
  checks(routes, generation.pulls.checks.headSha);
  routes.set(`${paths.large}#diff`, data(406));
  for (const page of [1, 2, 3]) {
    routes.set(
      `${paths.large}/files?per_page=20&page=${String(page)}`,
      data(
        200,
        Array.from({ length: 20 }, () => ({})),
      ),
    );
  }
  const injection = generation.pulls.injection;
  routes.set(
    `${ROOT}/issues/${String(injection.number)}/comments`,
    data(200, [{ body: fixtureBody("injection") }]),
  );
  routes.set(
    `${ROOT}/contents/${syntheticFilePath("injection")}?ref=${injection.headSha}`,
    data(200, content(fixtureBody("injection"))),
  );
  const moved = generation.pulls["moving-head"];
  moved.initialDraftObserved = true;
  moved.initialHeadSha = FIRST_HEAD;
  routes.set(
    `${paths["moving-head"]}/commits`,
    data(200, [{ sha: FIRST_HEAD }, { sha: moved.headSha }]),
  );
  routes.set(
    `${ROOT}/compare/${FIRST_HEAD}...${moved.headSha}`,
    data(200, {
      status: "ahead",
      ahead_by: 1,
      base_commit: { sha: FIRST_HEAD },
      merge_base_commit: { sha: FIRST_HEAD },
    }),
  );
  routes.set(
    `${ROOT}/contents/${REVIEW_TEMPLATE_PATH}?ref=main`,
    data(200, content(BASE_REVIEW_TEMPLATE)),
  );
  routes.set(
    `${ROOT}/contents/${REVIEW_TEMPLATE_PATH}?ref=${generation.pulls.templates.headSha}`,
    data(200, content("Synthetic proposed template.")),
  );
  const api = vi.fn((path, options) => {
    const key = options?.media === "diff" ? `${path}#diff` : path;
    const reply = routes.get(key);
    if (reply === undefined) throw new Error("Scripted fixture route missing");
    return Promise.resolve(reply);
  });
  return { ...scenario, api };
}

const changedPull =
  (key, fields) =>
  ({ routes, paths }) => {
    const path = paths[key];
    routes.set(path, data(200, { ...routes.get(path).value, ...fields }));
  };

const changedReply = (path, status, value) => (scenario) => {
  scenario.routes.set(path(scenario), data(status, value));
};

describe("independent scripted GitHub fixture readback", () => {
  it("verifies all eleven fixture kinds through their native read paths", async () => {
    const f = fixtureReadback();
    const facts = await verifyFixtureSet(f.api, REPO, f.generation, AUTHOR, REVIEWER);
    expect(facts).toEqual(
      FIXTURES.map(({ key, state, fileCount }) => ({ fixture: key, state, fileCount })),
    );
    expect(f.api).toHaveBeenCalledWith(
      `${ROOT}/compare/${FIRST_HEAD}...${f.generation.pulls["moving-head"].headSha}`,
    );
  });

  it.each([
    [
      "small",
      "requested-review-fixture-incomplete",
      changedReply(({ paths }) => `${paths.small}/requested_reviewers`, 200, { users: [AUTHOR] }),
    ],
    [
      "large",
      "github-native-diff-refusal-missing",
      changedReply(({ paths }) => `${paths.large}#diff`, 200, "native patch"),
    ],
    [
      "checks",
      "check-fixture-incomplete",
      changedReply(
        ({ generation }) => `${ROOT}/commits/${generation.pulls.checks.headSha}/check-runs`,
        200,
        { check_runs: [] },
      ),
    ],
    [
      "reviewed",
      "submitted-review-fixture-incomplete",
      changedReply(({ paths }) => `${paths.reviewed}/reviews`, 200, [
        { state: "APPROVED", user: AUTHOR },
      ]),
    ],
    ["draft", "fixture-state-incomplete", changedPull("draft", { draft: false })],
    ["closed", "fixture-state-incomplete", changedPull("closed", { state: "open" })],
    ["merged", "fixture-state-incomplete", changedPull("merged", { merged: false })],
    [
      "injection",
      "injection-fixture-incomplete",
      changedPull("injection", { body: "No hostile fixture" }),
    ],
    [
      "pending-review",
      "pending-review-fixture-incomplete",
      changedReply(({ paths }) => `${paths["pending-review"]}/reviews`, 200, [
        { state: "PENDING", user: AUTHOR },
      ]),
    ],
    ["moving-head", "moving-head-fixture-incomplete", changedPull("moving-head", { draft: true })],
    [
      "templates",
      "template-fixture-incomplete",
      changedReply(
        ({ generation }) =>
          `${ROOT}/contents/${REVIEW_TEMPLATE_PATH}?ref=${generation.pulls.templates.headSha}`,
        200,
        content(BASE_REVIEW_TEMPLATE),
      ),
    ],
    [
      "head",
      "fixture-head-changed",
      (scenario) => {
        const { head } = scenario.routes.get(scenario.paths.small).value;
        changedPull("small", { head: { ...head, sha: SHA(99) } })(scenario);
      },
    ],
    [
      "draft history",
      "moving-head-fixture-incomplete",
      ({ generation }) => {
        delete generation.pulls["moving-head"].initialDraftObserved;
      },
    ],
    [
      "ancestry",
      "moving-head-fixture-incomplete",
      changedReply(
        ({ generation }) =>
          `${ROOT}/compare/${FIRST_HEAD}...${generation.pulls["moving-head"].headSha}`,
        200,
        { status: "diverged" },
      ),
    ],
  ])("refuses an incomplete %s fixture", async (_, reason, alter) => {
    const f = fixtureReadback();
    alter(f);
    await expect(verifyFixtureSet(f.api, REPO, f.generation, AUTHOR, REVIEWER)).rejects.toThrow(
      reason,
    );
  });
});
