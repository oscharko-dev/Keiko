import { describe, expect, it, vi } from "vitest";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { createGitHubReadProvider, type GitHubReadProviderOptions } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

// A person names a number, not a kind: "Fasse #151 zusammen" may name an issue or a pull request.

type Options = GitHubReadProviderOptions<ManagedMcpInvocationContext>;

const context: ManagedMcpInvocationContext = {
  invocationId: "number-kind",
  correlationId: "number-kind",
  signal: new AbortController().signal,
  beforeEffect: () => true,
};

const ISSUE = { id: 9, number: 151, title: "Synthetic issue", body: "Visible", state: "open" };

function upstream(kind: "issue" | "pull" | "neither"): Options["request"] {
  return (_binding, operation) => {
    const path = operation.kind === "rest" ? operation.path : "";
    if (!/\/(?:pulls|issues)\/151$/u.test(path))
      return Promise.resolve({
        kind: "response",
        status: 200,
        headers: new Headers(),
        body: {
          id: 33,
          name: "allowed",
          full_name: "fixture/allowed",
          owner: { login: "fixture" },
        },
      });
    const pull = path.endsWith("/pulls/151");
    const found = kind === "issue" ? path.endsWith("/issues/151") : kind === "pull";
    const body =
      kind === "pull" && !pull
        ? { ...ISSUE, pull_request: { url: "x" } }
        : { ...ISSUE, changed_files: 1 };
    return Promise.resolve({
      kind: "response",
      status: found ? 200 : 404,
      insideRepository: true,
      headers: new Headers(),
      body: found ? body : { message: "Not Found" },
    });
  };
}

async function read(
  tool: string,
  kind: "issue" | "pull" | "neither",
): Promise<{ readonly data: Readonly<Record<string, unknown>>; readonly recorded: string[] }> {
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
  const recorded: string[] = [];
  const provider = createGitHubReadProvider<ManagedMcpInvocationContext>({
    binding: () => ({
      endpoints,
      scope: createGitHubRepositoryScope([{ id: 33, owner: "fixture", name: "allowed" }], 33, 2),
      accountId: 7,
    }),
    request: upstream(kind),
    maxTextBytes: () => 2048,
    activity: {
      recordRead: (_id, operation, observation) => {
        recorded.push(`${operation}:${observation.outcome}`);
      },
    },
    recordReviewFacts: vi.fn(),
  });
  const found = provider.tools().find(({ name }) => name === tool);
  if (found === undefined) throw new TypeError("Missing fixture tool");
  const result = await found.execute({ number: 151 }, context);
  return { data: result.data, recorded };
}

describe("a number of the other kind", () => {
  it.each(["github.review-summary", "github.pull-request"])(
    "%s answers with the issue when the number names one",
    async (tool) => {
      const { data, recorded } = await read(tool, "issue");

      expect(data).toMatchObject({ outcome: "succeeded", operation: tool });
      expect(data.numberIs).toBe("issue");
      expect(JSON.stringify(data.items)).toContain("Synthetic issue");
      expect(recorded).toContain("github.issue:completed");
    },
  );

  it("github.issue answers with the pull request when the number names one", async () => {
    const { data, recorded } = await read("github.issue", "pull");

    expect(data).toMatchObject({ outcome: "succeeded", operation: "github.issue" });
    expect(data.numberIs).toBe("pull-request");
    expect(recorded).toContain("github.pull-request:completed");
  });

  it.each(["github.review-summary", "github.pull-request", "github.issue"])(
    "%s keeps its refusal when the number names nothing",
    async (tool) => {
      const { data } = await read(tool, "neither");

      expect(data).toMatchObject({ outcome: "refused", reason: "github-target-not-found" });
      expect(data.numberIs).toBeUndefined();
    },
  );
});
