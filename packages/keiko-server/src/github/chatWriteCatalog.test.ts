import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { githubChatToolDefinitions } from "./chatCatalogRuntime.js";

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
    ].sort(),
  );
  expect(Buffer.byteLength(JSON.stringify(definitions))).toBeLessThanOrEqual(8192);
});
