import { Buffer } from "node:buffer";
import { URLSearchParams } from "node:url";
import { CHECK_NAMES, FIXTURES } from "./fixtures.mjs";
import { expectGitHub } from "./lab-api.mjs";
import { requireLab } from "./lab-session.mjs";
import { listReviewThreads, observePull } from "./readback.mjs";

const FOLLOWUP_COMMENT = "Synthetic follow-up reading thread.";

async function readFileFixtures(api, inside) {
  const filesPath = `/repos/${inside.repository}/pulls/${String(inside.pull.number)}/files`;
  const files = expectGitHub(await api(filesPath), 200, "followup-files-unavailable");
  const file = files.find(
    (item) => typeof item.patch === "string" && item.filename.startsWith("synthetic/"),
  );
  requireLab(file !== undefined, "followup-patch-fixture-missing");
  const sha = inside.pull.head.sha;
  const path = file.filename.split("/").map(encodeURIComponent).join("/");
  const content = expectGitHub(
    await api(`/repos/${inside.repository}/contents/${path}?ref=${encodeURIComponent(sha)}`),
    200,
    "followup-content-unavailable",
  );
  requireLab(
    content.encoding === "base64" && typeof content.content === "string",
    "followup-file-fixture-missing",
  );
  return { file, sha, fileText: Buffer.from(content.content, "base64").toString("utf8") };
}

async function readFailedCheck(api, repository, generation) {
  const fixture = FIXTURES.find(({ key }) => key === "checks");
  const observed = await observePull(api, repository, generation, fixture);
  const commit = observed.raw.head.sha;
  const checkName = CHECK_NAMES[1];
  const query = new URLSearchParams({ check_name: checkName });
  const result = expectGitHub(
    await api(`/repos/${repository}/commits/${commit}/check-runs?${query.toString()}`),
    200,
    "followup-check-unavailable",
  );
  const check = result.check_runs.find(
    (row) => row.name === checkName && row.conclusion === "failure",
  );
  requireLab(check !== undefined, "followup-failed-check-fixture-missing");
  return { commit, check };
}

async function readThread(api, outside) {
  const threads = await listReviewThreads(api, outside.repository, outside.pull.number);
  const thread = threads.find((node) =>
    node.comments?.nodes.some((comment) => comment.body === FOLLOWUP_COMMENT),
  );
  requireLab(
    thread !== undefined && thread.isResolved === false,
    "followup-thread-fixture-missing",
  );
  return thread;
}

async function readLists(api, repository) {
  const query = new URLSearchParams({
    q: `is:pr is:open review-requested:@me repo:${repository}`,
    per_page: "20",
    page: "1",
  });
  const [open, waiting] = await Promise.all([
    api(`/repos/${repository}/pulls?state=open&per_page=20&page=1`),
    api(`/search/issues?${query.toString()}`),
  ]);
  return {
    open: expectGitHub(open, 200, "open-pull-request-list-unavailable"),
    waiting: expectGitHub(waiting, 200, "review-queue-unavailable").items,
  };
}

export async function collectFollowupFixtures(api, fixtures, generation) {
  const [file, failed, thread, lists] = await Promise.all([
    readFileFixtures(api, fixtures.inside),
    readFailedCheck(api, fixtures.inside.repository, generation),
    readThread(api, fixtures.outside),
    readLists(api, fixtures.inside.repository),
  ]);
  return { ...file, ...failed, thread, ...lists };
}

function shortPrompt({ inside, outside }, followups) {
  return [
    `Show the patch for ${followups.file.filename} in pull request #${String(inside.pull.number)}, then read the whole file at its reviewed commit.`,
    `Show the failure of check ${followups.check.name} on the checked pull request.`,
    `Show the review thread in pull request #${String(outside.pull.number)} in ${outside.repository}.`,
    "Which pull requests are open, and which are waiting for my review?",
  ];
}

export function followupScenarios(fixtures) {
  const { followups, inside, outside } = fixtures;
  const [filePrompt, checkPrompt, threadPrompt, listPrompt] = shortPrompt(fixtures, followups);
  return [
    {
      id: "followup-file",
      prompt: filePrompt,
      operations: [
        {
          operation: "github.pull-request-files",
          number: inside.pull.number,
          path: followups.file.filename,
        },
        { operation: "github.content", path: followups.file.filename, commit: followups.sha },
      ],
    },
    {
      id: "followup-check",
      prompt: checkPrompt,
      operations: [
        {
          operation: "github.check-runs",
          commit: followups.commit,
          checkName: followups.check.name,
        },
      ],
    },
    {
      id: "followup-thread",
      prompt: threadPrompt,
      operations: [
        {
          operation: "github.review-threads",
          repository: outside.repository,
          number: outside.pull.number,
        },
      ],
    },
    {
      id: "review-lists",
      prompt: listPrompt,
      operations: [
        { operation: "github.pull-requests", state: "open", page: 1 },
        { operation: "github.review-queue", page: 1 },
      ],
    },
  ];
}

function verifyPatch(patch, expected) {
  const [changedFile] = patch?.items ?? [];
  requireLab(
    patch?.operation === "github.pull-request-files" &&
      changedFile?.path === expected.file.filename &&
      changedFile.patch === expected.file.patch,
    "browser-followup-patch-mismatch",
  );
}

async function verifyFile(region, [patch, contents], expected) {
  verifyPatch(patch, expected);
  const [reviewedFile] = contents?.items ?? [];
  requireLab(
    contents?.operation === "github.content" &&
      reviewedFile?.commit === expected.sha &&
      reviewedFile.text === expected.fileText,
    "browser-followup-content-mismatch",
  );
  await region
    .getByRole("region", { name: "File at the reviewed commit", exact: true })
    .getByText(expected.fileText.trim(), { exact: true })
    .waitFor();
  const diff = region.getByRole("region", { name: "Changed files", exact: true }).last();
  // The diff opens in a centred window; closing it returns to the Chat.
  await diff.getByRole("button", { name: "Show diff", exact: true }).click();
  const window = region.page().getByTestId("github-diff-dialog");
  await window.locator(".rv-code, pre code").first().waitFor();
  await window.getByRole("button", { name: "Close diff window", exact: true }).click();
  await window.waitFor({ state: "detached" });
}

async function verifyCheck(region, [checks], expected) {
  requireLab(
    checks?.operation === "github.check-runs" &&
      checks.items?.some(
        ({ id, name, conclusion }) =>
          id === String(expected.check.id) &&
          name === expected.check.name &&
          conclusion === "failure",
      ),
    "browser-followup-check-mismatch",
  );
  await region
    .getByRole("region", { name: "GitHub checks", exact: true })
    .getByText(expected.check.name, { exact: true })
    .waitFor();
}

async function verifyThread(region, [threads], expected) {
  requireLab(
    threads?.operation === "github.review-threads" &&
      threads.items?.some(({ id, resolved }) => id === expected.thread.id && resolved === false) &&
      threads.items?.some(
        ({ threadId, text }) => threadId === expected.thread.id && text === FOLLOWUP_COMMENT,
      ),
    "browser-followup-thread-mismatch",
  );
  await region
    .getByRole("region", { name: "GitHub review threads", exact: true })
    .getByText(FOLLOWUP_COMMENT, { exact: true })
    .waitFor();
}

function samePulls(results, expected) {
  return (
    JSON.stringify(results?.items?.map(({ number }) => number)) ===
    JSON.stringify(expected.map(({ number }) => number))
  );
}

async function verifyLists(region, [open, waiting], expected) {
  requireLab(
    open?.operation === "github.pull-requests" && samePulls(open, expected.open),
    "browser-open-pull-list-mismatch",
  );
  requireLab(
    waiting?.operation === "github.review-queue" && samePulls(waiting, expected.waiting),
    "browser-review-queue-mismatch",
  );
  await region.getByRole("region", { name: "GitHub pull requests", exact: true }).waitFor();
  const queue = region.getByRole("region", {
    name: "GitHub pull requests awaiting your review",
    exact: true,
  });
  await queue.waitFor();
  if (expected.waiting.length === 0)
    await queue.getByText("No results.", { exact: true }).waitFor();
}

const VERIFY = {
  "followup-file": verifyFile,
  "followup-check": verifyCheck,
  "followup-thread": verifyThread,
  "review-lists": verifyLists,
};

export async function verifyFollowups(selection, scenarios, expected, send) {
  for (const scenario of scenarios) {
    await VERIFY[scenario.id](selection.region, await send(scenario.prompt), expected);
  }
}
