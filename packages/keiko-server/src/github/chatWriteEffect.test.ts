import { expect, it } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  githubWriteOperations,
  type GitHubEverydayWriteInput,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { validateToolArguments } from "@oscharko-dev/keiko-tool-catalog";
import { createCardlessRerunLimit, exactGitHubWriteEffect } from "./chatWriteEffect.js";
import { requestsGitHubChange } from "./reviewIntent.js";

type Operation = GitHubEverydayWriteInput["operation"];
type Fields = GitHubEverydayWriteInput["arguments"];
const first = { id: 1, owner: "team", name: "first" };
const second = { id: 2, owner: "team", name: "second" };
const endpoints = githubConnectionEndpoints("https://github.com");
if (endpoints === undefined) throw new Error("Missing fixture endpoints");
const binding = {
  endpoints,
  scope: createGitHubRepositoryScope([first, second], 1, 1),
  accountId: 7,
};
const commit = "a".repeat(40);

function write(operation: Operation, args: Fields): GitHubEverydayWriteInput {
  return {
    operation,
    arguments: args,
    repository: first,
    binding,
    argumentsDigest: "a".repeat(64),
  };
}

it.each<[Operation, string, Fields, Fields]>([
  [
    "github.create-pull-request",
    'Open a draft PR from topic into dev titled "Read me"',
    { title: "Read me", head: "topic", base: "dev", draft: true },
    { draft: false },
  ],
  [
    "github.create-pull-request",
    'Open a PR from topic into dev titled "Read me"',
    { title: "Read me", head: "topic", base: "dev", draft: false },
    { draft: true },
  ],
  [
    "github.update-pull-request",
    "Change the base of PR #7 to main",
    { number: 7, base: "main" },
    { base: "dev" },
  ],
  [
    "github.update-pull-request",
    "Rename pull request #7 to ‘Read me’.",
    { number: 7, title: "Read me" },
    { body: "edited" },
  ],
  [
    "github.update-issue",
    'Set the description of issue #7 to "Details"',
    { number: 7, body: "Details" },
    { state: "closed" },
  ],
  [
    "github.update-issue",
    "Set the labels on issue #7 to bug, tests",
    { number: 7, labels: ["bug", "tests"] },
    { labels: ["bug, tests"] },
  ],
  [
    "github.update-issue",
    "Replace the assignees on PR #7 with alice",
    { number: 7, assignees: ["alice"] },
    { assignees: ["bob"] },
  ],
  [
    "github.update-issue",
    "Clear the milestone on issue #7",
    { number: 7, milestone: null },
    { milestone: 4 },
  ],
  [
    "github.comment-issue",
    "Comment on issue #7: The tests pass.",
    { number: 7, body: "The tests pass." },
    { body: "The tests pass" },
  ],
  [
    "github.comment-issue",
    'Comment on PR #7: "The tests pass."',
    { number: 7, body: "The tests pass." },
    { body: '"The tests pass."' },
  ],
  [
    "github.request-reviewers",
    "Request review from @alice on PR #7",
    { number: 7, reviewers: ["alice"] },
    { reviewers: ["alice", "bob"] },
  ],
  [
    "github.remove-reviewers",
    "Remove reviewer alice on PR #7",
    { number: 7, reviewers: ["alice"] },
    { teamReviewers: ["alice"] },
  ],
  [
    "github.create-branch",
    "Create branch team/work at " + commit,
    { branch: "team/work", commit },
    { branch: "team/Work" },
  ],
  [
    "github.delete-branch",
    "Delete branch `team/work`",
    { branch: "team/work" },
    { branch: "team/other" },
  ],
  [
    "github.rerun-failed-jobs",
    "Run the failed jobs of workflow run 55 of pull request #7 again.",
    { number: 7, runId: 55 },
    { runId: 56 },
  ],
  ["github.mark-ready", "Mark pull request #7 ready for review", { number: 7 }, { number: 8 }],
  [
    "github.resolve-thread",
    "Resolve review thread PRRT_fixture on PR #7",
    { number: 7, threadId: "PRRT_fixture" },
    { threadId: "PRRT_other" },
  ],
  [
    "github.reopen-thread",
    "Reopen review thread PRRT_fixture on PR #7",
    { number: 7, threadId: "PRRT_fixture" },
    { number: 8 },
  ],
  [
    "github.create-release",
    "Create a draft release for tag v1.2.0",
    { tag: "v1.2.0" },
    { tag: "v1.2.1" },
  ],
  [
    "github.create-release",
    'Create a draft release for tag v1.2.0 titled "Spring"',
    { tag: "v1.2.0", title: "Spring" },
    { title: "Fall" },
  ],
  [
    "github.create-release",
    'Create a draft release for tag v1.2.0 titled "Spring" with body "Notes for the spring."',
    { tag: "v1.2.0", title: "Spring", body: "Notes for the spring." },
    { body: "Other notes." },
  ],
  [
    "github.create-release",
    'Erstelle einen Release-Entwurf für Tag v1.2.0 mit Titel "Frühling"',
    { tag: "v1.2.0", title: "Frühling" },
    { title: "Herbst" },
  ],
  [
    "github.create-release",
    "Erstelle einen Release-Entwurf für Tag v1.2.0 mit Titel „Frühling“ und Text „Notizen.“",
    { tag: "v1.2.0", title: "Frühling", body: "Notizen." },
    { title: "Herbst" },
  ],
])("matches only the requested effect and fields for %s", (operation, text, fields, altered) => {
  expect(requestsGitHubChange(text)).toBe(true);
  expect(exactGitHubWriteEffect(text, write(operation, fields))).toBe(true);
  expect(exactGitHubWriteEffect(text, write(operation, { ...fields, ...altered }))).toBe(false);
});

it("keeps a vague, prohibited or questioned re-run subject to a decision", () => {
  const rerun = write("github.rerun-failed-jobs", { number: 7, runId: 55 });
  for (const text of [
    "Rerun the failed jobs",
    "Rerun the failed jobs of pull request #7",
    "Run the failed jobs of workflow run 55 again",
  ])
    expect(exactGitHubWriteEffect(text, rerun)).toBe(false);
  for (const text of [
    "Do not run the failed jobs of workflow run 55 of pull request #7 again.",
    "Run the failed jobs of workflow run 55 of pull request #7 again?",
  ])
    expect(requestsGitHubChange(text)).toBe(false);
});

// #4659 review: one exact sentence re-ran the same run again and again without a card when the run
// kept failing inside the turn.
it("lets one sentence lift the card for one re-run of each run in a turn", () => {
  const limit = createCardlessRerunLimit();
  const first = write("github.rerun-failed-jobs", { number: 7, runId: 55 });
  const other = write("github.rerun-failed-jobs", { number: 7, runId: 56 });
  expect(limit(first)).toBe(true);
  expect(limit(first)).toBe(false);
  expect(limit(first)).toBe(false);
  expect(limit(other)).toBe(true);
  expect(limit(write("github.update-issue", { number: 7, state: "closed" }))).toBe(true);
  expect(limit(write("github.update-issue", { number: 7, state: "closed" }))).toBe(true);
  expect(createCardlessRerunLimit()(first)).toBe(true);
});

it("keeps descriptive and underspecified effects subject to a decision", () => {
  expect(
    exactGitHubWriteEffect(
      "Add the bug label to issue #7",
      write("github.update-issue", { number: 7, labels: ["bug"] }),
    ),
  ).toBe(false);
  const update = {
    ...write("github.update-issue", { number: 7, title: "Example" }),
    repository: second,
  };
  expect(exactGitHubWriteEffect('Rename issue #7 to "Example"', update)).toBe(false);
  expect(exactGitHubWriteEffect('Rename issue #7 to "Example" in team/second', update)).toBe(true);
});

it("binds a comment's repository before its exact body", () => {
  const body = "The tests pass in team/first. See #8.";
  const fields = { number: 7, body };
  const defaultWrite = write("github.comment-issue", fields);
  const selectedWrite = {
    ...defaultWrite,
    repository: second,
    arguments: { ...fields, repository: "team/second" },
  };
  const command = `Comment on issue #7 in TEAM/second: ${body}`;
  expect(exactGitHubWriteEffect(command, selectedWrite)).toBe(true);
  expect(exactGitHubWriteEffect(command, defaultWrite)).toBe(false);
  expect(exactGitHubWriteEffect(`Comment on issue #7: ${body}`, defaultWrite)).toBe(true);
  expect(exactGitHubWriteEffect(`Comment on issue #7: ${body}`, selectedWrite)).toBe(false);
  expect(
    exactGitHubWriteEffect(command, {
      ...selectedWrite,
      arguments: { ...fields, body: "Changed." },
    }),
  ).toBe(false);
});

it("matches explicit fields after capture by the production catalog", () => {
  const operation = "github.update-issue";
  const definition = githubWriteOperations.find(({ tool }) => tool === operation);
  if (definition === undefined) throw new Error("Missing issue change definition");
  const fields = { number: 7, title: "Read me" };
  const captured = validateToolArguments(fields, definition.declaration.descriptor) as Fields;
  const request = `Apply GitHub operation ${operation} with ${JSON.stringify(fields)}`;
  expect(Object.getPrototypeOf(captured)).toBeNull();
  expect(exactGitHubWriteEffect(request, write(operation, captured))).toBe(true);
});

it("leaves a release creation with undeclared fields, and every publication, to a decision", () => {
  const text = "Create a draft release for tag v1.2.0";
  expect(
    exactGitHubWriteEffect(
      text,
      write("github.create-release", { tag: "v1.2.0", body: "Notes", prerelease: true }),
    ),
  ).toBe(false);
  expect(exactGitHubWriteEffect(text, write("github.publish-release", { releaseId: 5 }))).toBe(
    false,
  );
  // A body the sentence never names, or a body without a title, is not the person's request.
  expect(
    exactGitHubWriteEffect(
      'Create a draft release for tag v1.2.0 titled "Spring"',
      write("github.create-release", { tag: "v1.2.0", title: "Spring", body: "Notes" }),
    ),
  ).toBe(false);
  expect(
    exactGitHubWriteEffect(
      'Create a draft release for tag v1.2.0 with body "Notes"',
      write("github.create-release", { tag: "v1.2.0", body: "Notes" }),
    ),
  ).toBe(false);
  // Each language pairs its own words; a mixed sentence is not a request Keiko recognises.
  for (const mixed of [
    'Erstelle einen Release-Entwurf für Tag v1.2.0 titled "Frühling"',
    'Create a draft release for tag v1.2.0 mit Titel "Spring"',
    'Create a draft release for tag v1.2.0 titled "Spring" und Text "Notes"',
    'Erstelle einen Release-Entwurf für Tag v1.2.0 mit Titel "Frühling" with body "Notizen."',
  ])
    expect(
      exactGitHubWriteEffect(
        mixed,
        write("github.create-release", {
          tag: "v1.2.0",
          title: mixed.includes("Spring") ? "Spring" : "Frühling",
          ...(mixed.includes("Notes") || mixed.includes("Notizen")
            ? { body: mixed.includes("Notes") ? "Notes" : "Notizen." }
            : {}),
        }),
      ),
      mixed,
    ).toBe(false);
  expect(requestsGitHubChange("Publish the release v1.2.0 in team/first")).toBe(true);
  expect(requestsGitHubChange("Show the release v1.2.0 in team/first")).toBe(false);
});

// #4659 review round 8: the trailing "?" is not stripped into a card-less write.
it("keeps a question about a delete or close subject to a decision", () => {
  const remove = write("github.delete-branch", { branch: "feature/x" });
  const close = write("github.update-issue", { number: 7, state: "closed" });
  expect(exactGitHubWriteEffect("Delete branch feature/x", remove)).toBe(true);
  expect(exactGitHubWriteEffect("Delete branch feature/x?", remove)).toBe(false);
  expect(exactGitHubWriteEffect("Close issue #7", close)).toBe(true);
  expect(exactGitHubWriteEffect("Close issue #7?", close)).toBe(false);
  expect(exactGitHubWriteEffect("Schließe issue #7?", close)).toBe(false);
  expect(exactGitHubWriteEffect("Can you close issue #7?", close)).toBe(true);
  expect(exactGitHubWriteEffect("Kannst du close issue #7?", close)).toBe(true);
});
