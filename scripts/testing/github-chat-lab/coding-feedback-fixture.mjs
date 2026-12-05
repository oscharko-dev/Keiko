import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertLabRepository, expectGitHub } from "./lab-api.mjs";
import { labRoles } from "./lab-roles.mjs";
import { requireLab } from "./lab-session.mjs";
import { listReviewThreads } from "./readback.mjs";
export const feedbackPath = "qualification/release2-coding-4613.txt";
export const startText = "Status: pending\n",
  finalText = "Status: complete\n";
const title = "Keiko synthetic fixture: Release 2 Coding feedback";
const feedback = "Please change the status from pending to complete.";
export const verificationDir = "qualification/release2-coding-check";
const name = "keiko-synthetic-coding-check",
  version = "0.0.0";
const packageText =
  JSON.stringify(
    { name, version, private: true, scripts: { test: "node --test verify.test.mjs" } },
    null,
    2,
  ) + "\n";
const lockText =
  JSON.stringify(
    { name, version, lockfileVersion: 3, requires: true, packages: { "": { name, version } } },
    null,
    2,
  ) + "\n";
const checkText = `import { strictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
test('the review feedback is addressed', () => {
  strictEqual(readFileSync(new URL('../release2-coding-4613.txt', import.meta.url), 'utf8'), 'Status: complete\\n');
});
`;
const checkFiles = [
  [feedbackPath, startText],
  ...[
    ["package.json", packageText],
    ["package-lock.json", lockText],
    ["verify.test.mjs", checkText],
  ].map(([file, text]) => [`${verificationDir}/${file}`, text]),
];

async function seedFiles(api, root, branch) {
  for (const [file, text] of checkFiles) {
    const route = `${root}/contents/${file}`;
    const content = Buffer.from(text).toString("base64");
    const current = await api(`${route}?ref=${encodeURIComponent(branch)}`);
    if (current.status === 200) {
      requireLab(
        current.value?.content.replaceAll("\n", "") === content,
        "feedback-fixture-content-mismatch",
      );
      continue;
    }
    requireLab(current.status === 404, "feedback-fixture-content-unavailable");
    expectGitHub(
      await api(route, {
        method: "PUT",
        data: { branch, content, message: "Add synthetic review feedback fixture" },
      }),
      201,
      "feedback-fixture-create-refused",
    );
  }
}

export function exactCheck(root) {
  return (
    readFileSync(join(root, verificationDir, "package.json"), "utf8") === packageText &&
    readFileSync(join(root, verificationDir, "package-lock.json"), "utf8") === lockText &&
    readFileSync(join(root, verificationDir, "verify.test.mjs"), "utf8") === checkText
  );
}
async function sourceComment(api, root, pull) {
  const commentsRoot = `${root}/pulls/${pull.number}/comments`;
  const comment = expectGitHub(
    await api(commentsRoot, {
      method: "POST",
      data: {
        body: feedback,
        commit_id: pull.head.sha,
        path: feedbackPath,
        line: 1,
        side: "RIGHT",
      },
    }),
    201,
    "feedback-review-create-refused",
  );
  requireLab(
    Number.isSafeInteger(comment.id) && comment.path === feedbackPath,
    "feedback-comment-identity-mismatch",
  );
  return { commentsRoot, comment: comment.id };
}

async function nativeThread(fixture) {
  const rows = await listReviewThreads(fixture.api, fixture.repo.full_name, fixture.pull);
  requireLab(
    rows.length === 1 && rows[0].comments.nodes[0].body === feedback,
    "feedback-thread-identity-mismatch",
  );
  return rows[0];
}

async function inspect(fixture) {
  const { root, pull, api, commentsRoot, comment } = fixture;
  const pr = expectGitHub(await api(`${root}/pulls/${pull}`), 200, "feedback-pull-read-refused");
  requireLab(
    pr.head.repo.id === fixture.repo.id && pr.head.ref === fixture.branch,
    "feedback-head-target-mismatch",
  );
  const content = expectGitHub(
    await api(`${root}/contents/${feedbackPath}?ref=${pr.head.sha}`),
    200,
    "feedback-file-read-refused",
  );
  const native = expectGitHub(await api(commentsRoot), 200, "feedback-review-read-refused");
  const replies = native.filter((row) => row.in_reply_to_id === comment);
  requireLab(
    replies.every(
      (row) =>
        row.user?.id === fixture.reviewerId &&
        row.body === "Addressed in the verified commit.\n\nPrepared with Keiko",
    ),
    "feedback-reply-readback-mismatch",
  );
  return {
    sha: pr.head.sha,
    fixed: Buffer.from(content.content, "base64").toString() === finalText,
    replies: replies.length,
    resolved: (await nativeThread(fixture)).isResolved,
  };
}

export async function makeFixture(session, signal) {
  const roles = await labRoles(session, { signal });
  const api = roles.authorApi;
  const repo = await assertLabRepository(api, session.repository);
  const branch = `keiko-lab/${randomBytes(12).toString("hex")}/release-coding-feedback`;
  const root = `/repos/${repo.full_name}`;
  const base = expectGitHub(
    await api(`${root}/git/ref/heads/${repo.default_branch}`),
    200,
    "feedback-base-refused",
  );
  expectGitHub(
    await api(`${root}/git/refs`, {
      method: "POST",
      data: { ref: `refs/heads/${branch}`, sha: base.object.sha },
    }),
    201,
    "feedback-ref-create-refused",
  );
  await seedFiles(api, root, branch);
  const pull = await roles.openPull(repo, {
    head: branch,
    base: repo.default_branch,
    title,
    body: "Synthetic Coding Workbench feedback fixture.",
    draft: false,
  });
  requireLab(
    pull.head.repo.id === repo.id &&
      pull.base.repo.id === repo.id &&
      pull.head.ref === branch &&
      pull.title === title &&
      pull.user.id === roles.author.id,
    "feedback-pull-identity-mismatch",
  );
  const fixture = {
    root,
    repo,
    branch,
    pull: pull.number,
    initial: pull.head.sha,
    api: roles.reviewerApi,
    reviewerId: roles.reviewer.id,
    ...(await sourceComment(roles.reviewerApi, root, pull)),
    signal,
  };
  const thread = await nativeThread(fixture);
  requireLab(!thread.isResolved, "feedback-thread-already-resolved");
  return { ...fixture, thread: thread.id, inspect: () => inspect(fixture) };
}
