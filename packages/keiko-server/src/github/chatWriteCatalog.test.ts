import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { gitHubChatGuidance, githubChatToolDefinitions } from "./chatCatalogRuntime.js";

it("publishes the flat GitHub write fields to the model within the serialized catalog budget", () => {
  const definitions = githubChatToolDefinitions(true);
  const write = definitions.find(({ name }) => name === "github_write");
  expect(Object.keys(write?.parameters.properties ?? {}).sort()).toEqual(
    [
      "operation",
      "repository",
      "number",
      "title",
      "body",
      "state",
      "assignees",
      "labels",
      "reviewers",
      "teamReviewers",
      "milestone",
      "branch",
      "head",
      "base",
      "draft",
      "commit",
      "threadId",
      "strategy",
      "tag",
      "target",
      "prerelease",
      "releaseId",
      "runId",
    ].sort(),
  );
  expect(Buffer.byteLength(JSON.stringify(definitions))).toBeLessThanOrEqual(8192);
});

// Release 2 Workbench walk, 2026-12-07: asked to merge, the verified local model answered "please
// confirm" in prose instead of calling the tool whose card asks the person, as Jira's did in #4287.
it("tells the model that Keiko asks for a GitHub write's confirmation itself", () => {
  const guidance = gitHubChatGuidance("en");
  expect(guidance).toContain("shows a confirmation card itself when required");
  expect(guidance).toContain("never ask the person to confirm in your answer");
});
