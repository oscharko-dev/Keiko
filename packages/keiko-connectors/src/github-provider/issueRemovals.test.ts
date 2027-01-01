import { expect, it } from "vitest";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import { inspectGitHubIssueState, previewGitHubIssueRemovals } from "./issueRemovals.js";
import type { GitHubEverydayWriteInput } from "./writeDispatcher.js";

const repository = { id: 1, owner: "fixture", name: "work" };
const endpoints = githubConnectionEndpoints("https://github.com");
if (!endpoints) throw new Error("Missing endpoints");
const binding = { accountId: 7, endpoints, scope: createGitHubRepositoryScope([repository], 1, 1) };
const credential = "ghp_" + "x".repeat(36);
function issueInput(args: GitHubEverydayWriteInput["arguments"]): GitHubEverydayWriteInput {
  return {
    operation: "github.update-issue",
    binding,
    repository,
    arguments: { number: 3, ...args },
    argumentsDigest: "a".repeat(64),
  };
}

function preview(
  row: Record<string, unknown>,
  args: GitHubEverydayWriteInput["arguments"],
  exposesCredential?: (value: string) => boolean,
): ReturnType<typeof previewGitHubIssueRemovals> {
  const input = issueInput(args);
  return previewGitHubIssueRemovals(input, () =>
    Promise.resolve({
      kind: "response",
      status: 200,
      body: { number: 3, id: 7, ...row },
      headers: new Headers(),
      ...(exposesCredential ? { exposesCredential } : {}),
    }),
  );
}

it.each([
  ["labels", "name"],
  ["assignees", "login"],
] as const)(
  "identifies and withholds credential-shaped %s before confirming any removal",
  async (field, name) => {
    const result = await preview({ [field]: [{ [name]: credential }] }, { [field]: [] });
    expect(result).toEqual({ reason: "removal-preview-sensitive" });
    expect(JSON.stringify(result)).not.toContain(credential);
  },
);
it.each([
  ["labels", { labels: [{ name: "synthetic-decodable-label" }] }, { labels: [] }],
  ["login", { assignees: [{ login: "synthetic-decodable-login" }] }, { assignees: [] }],
  [
    "milestone",
    { milestone: { number: 4, title: "synthetic-decodable-milestone" } },
    { milestone: null },
  ],
  [
    "projected title",
    { milestone: { number: 4, title: "synthetic-<!--remove-->decodable-title" } },
    { milestone: null },
  ],
] as const)(
  "checks the custodian's predicate before disclosing the decoded %s",
  async (_field, row, args) => {
    const checked: string[] = [];
    const result = await preview(row, args, (value) => {
      checked.push(value);
      return value.includes("synthetic-decodable-");
    });
    expect(result).toEqual({ reason: "removal-preview-sensitive" });
    expect(checked.some((value) => value.includes("synthetic-decodable-"))).toBe(true);
    expect(JSON.stringify(result)).not.toContain("synthetic-");
  },
);

it("omits a removal-free preview when labels are unchanged or only added", async () => {
  for (const labels of [["bug"], ["BUG", "triage"]])
    await expect(preview({ labels: [{ name: "Bug" }] }, { labels })).resolves.toEqual({});
});
it("retains a bounded, credential-redacted milestone title and its native number", async () => {
  const result = await preview(
    { milestone: { number: 4, title: "Winter " + credential + " " + "x".repeat(200) } },
    { milestone: null },
  );
  expect(JSON.stringify(result)).not.toContain(credential);
  if (!("issueRemovals" in result)) throw new Error("Missing removed milestone");
  expect(result.issueRemovals.removedMilestone).toBe(4);
  expect(result.issueRemovals.removedMilestoneTitle).toMatch(/^Winter \[REDACTED\]/u);
  expect(result.issueRemovals.removedMilestoneTitle?.length).toBeLessThanOrEqual(100);
});

it.each([
  [
    { number: 3, id: 17, state: "open" },
    { id: 17, matches: false },
  ],
  [
    { number: 3, id: 17, state: "closed" },
    { id: 17, matches: true },
  ],
  [{ number: 4, id: 17, state: "closed" }, { reason: "github-response-unavailable" }],
  [{ number: 3, state: "open" }, { reason: "github-response-unavailable" }],
  [{ number: 3, id: 17, state: "hidden" }, { reason: "github-response-unavailable" }],
  [
    { number: 3, id: 17, state: "open", pull_request: {} },
    { reason: "github-response-unavailable" },
  ],
])("accepts only the queried native issue and its observed state %#", async (body, expected) => {
  const inspected = await inspectGitHubIssueState(issueInput({ state: "closed" }), () =>
    Promise.resolve({ kind: "response", status: 200, body, headers: new Headers() }),
  );
  expect(inspected).toEqual(expected);
});

it.each([
  { number: 0, state: "closed" },
  { number: 3, state: "bad" },
])("refuses a malformed state assignment before reading %#", async (args) => {
  await expect(
    inspectGitHubIssueState(issueInput(args), () => {
      throw new Error("Cannot dispatch a malformed issue request");
    }),
  ).resolves.toEqual({ reason: "github-response-unavailable" });
});
