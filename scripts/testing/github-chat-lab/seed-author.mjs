import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertLabRepository,
  expectGitHub,
  SYNTHETIC_LAB_REPOSITORY_DESCRIPTION,
} from "./lab-api.mjs";
import { COMMIT_SHA } from "./fixture-registry.mjs";
import {
  AUDIT_TEMPLATE,
  AUDIT_TEMPLATE_PATH,
  BASE_REVIEW_TEMPLATE,
  CHECK_NAMES,
  FIXTURES,
  REVIEW_TEMPLATE_PATH,
  fixtureBody,
  fixtureBranch,
  fixtureTitle,
  fixtureTree,
  largeFileBody,
} from "./fixtures.mjs";
import { AUTHOR_WORKFLOW_NAME, tokenPullAuthor } from "./lab-roles.mjs";
import { labRepositoryName, requireLab } from "./lab-session.mjs";

export const CHECK_WORKFLOW_NAME = "keiko-lab-checks.yml";
const PREVIOUS_CHECK_WORKFLOW_DIGESTS = new Set([
  "28daafe81a8b154844f57f3cc3b1b941632e8f93d59a064492ce9145f122f8ff",
  "1e664cbc754629cf6fe9f776dd48c3cc873fa07512ed553efcb5b6b1b6347c2c",
]);
const PREVIOUS_AUTHOR_WORKFLOW_DIGESTS = new Set([
  "87b0158a47d21ef111c329cc3be854236c28d415230bb84999194252cf790dad",
]);
const WORKFLOW_BODY = readFileSync(
  new URL("./check-fixture.workflow.yml", import.meta.url),
  "utf8",
);
const AUTHOR_WORKFLOW_BODY = readFileSync(
  new URL("./author-fixture.workflow.yml", import.meta.url),
  "utf8",
);

function root(repo) {
  return `/repos/${repo.full_name}`;
}

export async function provisionRepository(api, repository) {
  const [owner, name] = labRepositoryName(repository).split("/");
  const existing = await api(`/repos/${repository}`, { statusOnly: true });
  if (existing.status === 404) {
    await expectGitHub(
      await api(`/orgs/${owner}/repos`, {
        method: "POST",
        data: {
          name,
          private: true,
          auto_init: true,
          description: SYNTHETIC_LAB_REPOSITORY_DESCRIPTION,
        },
      }),
      201,
      "private-lab-create-refused",
    );
  }
  return assertLabRepository(api, repository);
}

async function ensureExactContent(api, repo, path, text, previousDigests) {
  const route = `${root(repo)}/contents/${path}`;
  const prior = await api(`${route}?ref=${encodeURIComponent(repo.default_branch)}`);
  let replacement;
  if (prior.status === 200) {
    const stored = prior.value;
    requireLab(
      stored?.encoding === "base64" && typeof stored.content === "string",
      "synthetic-base-file-conflict",
    );
    const current = Buffer.from(stored.content, "base64").toString("utf8");
    if (current === text) return;
    requireLab(
      previousDigests?.has(createHash("sha256").update(current).digest("hex")) === true &&
        COMMIT_SHA.test(stored.sha),
      "synthetic-base-file-conflict",
    );
    replacement = stored.sha;
  }
  requireLab(prior.status === 404 || replacement !== undefined, "synthetic-base-file-read-refused");
  expectGitHub(
    await api(route, {
      method: "PUT",
      data: {
        message: "Add synthetic GitHub qualification fixture",
        content: Buffer.from(text).toString("base64"),
        branch: repo.default_branch,
        ...(replacement === undefined ? {} : { sha: replacement }),
      },
    }),
    replacement === undefined ? 201 : 200,
    "synthetic-base-file-create-refused",
  );
}

async function branchSha(api, repo, branch) {
  const value = await api(`${root(repo)}/git/ref/heads/${branch}`);
  if (value.status === 404) return undefined;
  const ref = expectGitHub(value, 200, "fixture-branch-read-refused");
  requireLab(COMMIT_SHA.test(ref?.object?.sha), "fixture-branch-invalid");
  return ref.object.sha;
}

/** Runs before every Actions-author seed, so a resumed generation also gets the current file. */
export async function ensureAuthorWorkflow(api, repository) {
  await ensureExactContent(
    api,
    repository,
    `.github/workflows/${AUTHOR_WORKFLOW_NAME}`,
    AUTHOR_WORKFLOW_BODY,
    PREVIOUS_AUTHOR_WORKFLOW_DIGESTS,
  );
}

export async function prepareDefaultBranch(api, repository) {
  await ensureExactContent(api, repository, REVIEW_TEMPLATE_PATH, BASE_REVIEW_TEMPLATE);
  await ensureExactContent(api, repository, AUDIT_TEMPLATE_PATH, AUDIT_TEMPLATE);
  await ensureExactContent(
    api,
    repository,
    `.github/workflows/${CHECK_WORKFLOW_NAME}`,
    WORKFLOW_BODY,
    PREVIOUS_CHECK_WORKFLOW_DIGESTS,
  );
  const sha = await branchSha(api, repository, repository.default_branch);
  requireLab(sha !== undefined, "synthetic-base-branch-missing");
  return sha;
}

function gitSha(response, status, code) {
  const token = expectGitHub(response, status, code)?.sha;
  requireLab(COMMIT_SHA.test(token), code);
  return token;
}

async function createBlob(api, repo, text) {
  const result = await api(`${root(repo)}/git/blobs`, {
    method: "POST",
    data: { content: text, encoding: "utf-8" },
  });
  return gitSha(result, 201, "fixture-blob-create-refused");
}

async function createFixtureCommit(api, repo, parentSha, files, message) {
  const path = `${root(repo)}/git`;
  const commit = expectGitHub(
    await api(`${path}/commits/${parentSha}`),
    200,
    "fixture-parent-read-refused",
  );
  requireLab(COMMIT_SHA.test(commit?.tree?.sha), "fixture-parent-invalid");
  const tree = await api(`${path}/trees`, {
    method: "POST",
    data: { base_tree: commit.tree.sha, tree: files },
  });
  const sha = gitSha(tree, 201, "fixture-tree-create-refused");
  const result = await api(`${path}/commits`, {
    method: "POST",
    data: { message, tree: sha, parents: [parentSha] },
  });
  return gitSha(result, 201, "fixture-commit-create-refused");
}

async function createBranch(api, repo, branch, sha) {
  expectGitHub(
    await api(`${root(repo)}/git/refs`, {
      method: "POST",
      data: { ref: `refs/heads/${branch}`, sha },
    }),
    201,
    "fixture-branch-create-refused",
  );
}

function validatePullIdentity(pull, repo, branch, key, author) {
  requireLab(
    pull?.user?.id === author.id &&
      pull.head?.repo?.full_name === repo.full_name &&
      pull.head.ref === branch &&
      pull.title === fixtureTitle(key),
    "fixture-pull-identity-mismatch",
  );
}

async function existingFixturePull(api, repo, branch, key, author) {
  const [owner] = labRepositoryName(repo.full_name).split("/");
  const head = encodeURIComponent(`${owner}:${branch}`);
  const rows = expectGitHub(
    await api(`${root(repo)}/pulls?state=all&head=${head}`),
    200,
    "fixture-pull-list-refused",
  );
  requireLab(Array.isArray(rows) && rows.length <= 1, "fixture-pull-ambiguous");
  if (rows.length === 0) return undefined;
  validatePullIdentity(rows[0], repo, branch, key, author);
  const number = rows[0].number;
  requireLab(Number.isSafeInteger(number) && number > 0, "fixture-pull-identity-mismatch");
  return expectGitHub(await api(`${root(repo)}/pulls/${number}`), 200, "fixture-pull-read-refused");
}

async function openFixturePull(api, repo, generation, fixture, author, openPull) {
  const branch = fixtureBranch(generation.id, fixture.key);
  const existing = await existingFixturePull(api, repo, branch, fixture.key, author);
  if (existing !== undefined) return existing;
  const base =
    fixture.state === "merged" ? fixtureBranch(generation.id, "merged-base") : repo.default_branch;
  if (fixture.state === "merged" && (await branchSha(api, repo, base)) === undefined) {
    await createBranch(api, repo, base, generation.baseSha);
  }
  if ((await branchSha(api, repo, branch)) === undefined) {
    const blob = fixture.key === "large" ? await createBlob(api, repo, largeFileBody()) : undefined;
    const commit = await createFixtureCommit(
      api,
      repo,
      generation.baseSha,
      fixtureTree(fixture.key, blob),
      fixtureTitle(fixture.key),
    );
    await createBranch(api, repo, branch, commit);
  }
  return openPull(repo, {
    head: branch,
    base,
    title: fixtureTitle(fixture.key),
    body: fixtureBody(fixture.key),
    draft: fixture.key === "moving-head" || fixture.state === "draft",
  });
}

async function mergeability(api, path) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const pull = expectGitHub(await api(path), 200, "fixture-merge-read-refused");
    if (pull.merged || pull.mergeable !== null) return pull;
    if (attempt < 19) await delay(500);
  }
  requireLab(false, "fixture-mergeability-unavailable");
}

async function ensureMerged(api, repo, pull) {
  const path = `${root(repo)}/pulls/${pull.number}`;
  const current = await mergeability(api, path);
  if (current.merged) return;
  requireLab(
    current.mergeable === true && current.head.sha === pull.head.sha,
    "fixture-merge-not-admitted",
  );
  const result = expectGitHub(
    await api(`${path}/merge`, {
      method: "PUT",
      data: { sha: pull.head.sha, merge_method: "merge" },
    }),
    200,
    "fixture-merge-refused",
  );
  requireLab(result?.merged === true, "fixture-merge-refused");
}

async function ensureClosed(api, repo, pull) {
  if (pull.state === "closed") return;
  expectGitHub(
    await api(`${root(repo)}/pulls/${pull.number}`, {
      method: "PATCH",
      data: { state: "closed" },
    }),
    200,
    "fixture-close-refused",
  );
}

async function ensureInjectionComment(api, repo, pull) {
  const route = `${root(repo)}/issues/${pull.number}/comments`;
  const comments = expectGitHub(await api(route), 200, "fixture-comments-read-refused");
  const body = fixtureBody("injection");
  if (comments.some((row) => row.body === body)) return;
  expectGitHub(
    await api(route, { method: "POST", data: { body } }),
    201,
    "fixture-comment-create-refused",
  );
}

async function ensureCommitStatuses(api, repo, sha) {
  const prefix = `${root(repo)}/commits/${sha}`;
  const read = expectGitHub(await api(`${prefix}/status`), 200, "fixture-status-read-refused");
  const states = ["success", "failure", "pending"];
  for (const [index, context] of CHECK_NAMES.entries()) {
    if (
      read.statuses.some((status) => status.context === context && status.state === states[index])
    )
      continue;
    expectGitHub(
      await api(`${root(repo)}/statuses/${sha}`, {
        method: "POST",
        data: { context, state: states[index], description: "Synthetic qualification fixture" },
      }),
      201,
      "fixture-status-create-refused",
    );
  }
}

async function ensureChecks(api, repo, pull) {
  await ensureCommitStatuses(api, repo, pull.head.sha);
  const prefix = `${root(repo)}/commits/${pull.head.sha}`;
  const read = expectGitHub(
    await api(`${prefix}/check-runs`),
    200,
    "check-read-permission-required",
  );
  if (CHECK_NAMES.every((name) => read.check_runs.some((value) => value.name === name))) return;
  const response = await api(`${root(repo)}/actions/workflows/${CHECK_WORKFLOW_NAME}/dispatches`, {
    method: "POST",
    data: { ref: repo.default_branch, inputs: { head: pull.head.sha } },
  });
  requireLab(response.status === 204 || response.status === 200, "fixture-check-dispatch-refused");
}

const AFTER_PULL = {
  checks: ensureChecks,
  closed: ensureClosed,
  merged: ensureMerged,
  injection: ensureInjectionComment,
};

function observedMovingDraft(pull) {
  requireLab(pull.draft === true, "moving-head-fixture-incomplete");
  return { number: pull.number, headSha: pull.head.sha, initialDraftObserved: true };
}

async function recoverObservedDraft(api, repo, generation, author, record) {
  const fixture = generation.pulls["moving-head"];
  if (fixture.initialDraftObserved === true) return;
  const pull = expectGitHub(
    await api(`${root(repo)}/pulls/${fixture.number}`),
    200,
    "moving-head-pull-read-refused",
  );
  const branch = fixtureBranch(generation.id, "moving-head");
  validatePullIdentity(pull, repo, branch, "moving-head", author);
  requireLab(pull.head.sha === fixture.headSha, "moving-head-fixture-incomplete");
  record("moving-head", observedMovingDraft(pull));
}

/**
 * `api` performs repository changes. `openPull` decides whose pull requests the fixtures are:
 * the credential holder's by default, or the workflow identity's in the Actions author mode.
 */
export async function seedAuthorFixtures(
  api,
  repo,
  generation,
  author,
  record,
  openPull = tokenPullAuthor(api),
) {
  for (const fixture of FIXTURES) {
    if (generation.pulls[fixture.key] !== undefined) {
      if (fixture.key === "moving-head")
        await recoverObservedDraft(api, repo, generation, author, record);
      continue;
    }
    const pull = await openFixturePull(api, repo, generation, fixture, author, openPull);
    requireLab(
      Number.isSafeInteger(pull?.number) && COMMIT_SHA.test(pull.head?.sha),
      "fixture-create-invalid",
    );
    validatePullIdentity(
      pull,
      repo,
      fixtureBranch(generation.id, fixture.key),
      fixture.key,
      author,
    );
    await AFTER_PULL[fixture.key]?.(api, repo, pull);
    record(
      fixture.key,
      fixture.key === "moving-head"
        ? observedMovingDraft(pull)
        : { number: pull.number, headSha: pull.head.sha },
    );
  }
}

export async function advanceFixtureHead(api, repo, generation, draft) {
  const branch = fixtureBranch(generation.id, "moving-head");
  const current = await branchSha(api, repo, branch);
  requireLab(current !== undefined, "moving-head-branch-missing");
  if (current !== draft.headSha) {
    const commit = expectGitHub(
      await api(`${root(repo)}/git/commits/${current}`),
      200,
      "moving-head-read-refused",
    );
    requireLab(
      commit.parents?.some((parent) => parent.sha === draft.headSha) &&
        commit.message === "Update synthetic moving-head fixture",
      "moving-head-branch-changed",
    );
    return current;
  }
  const changed = await createFixtureCommit(
    api,
    repo,
    draft.headSha,
    fixtureTree("moving-head", undefined, true),
    "Update synthetic moving-head fixture",
  );
  expectGitHub(
    await api(`${root(repo)}/git/refs/heads/${branch}`, {
      method: "PATCH",
      data: { sha: changed, force: false },
    }),
    200,
    "moving-head-update-refused",
  );
  return changed;
}
