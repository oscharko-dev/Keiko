import { describe, expect, it, vi, type Mock } from "vitest";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { createGitHubReadProvider, type GitHubReadProviderOptions } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

const context: ManagedMcpInvocationContext = {
  invocationId: "github-read-invocation",
  correlationId: "github-read-correlation",
  signal: new AbortController().signal,
  beforeEffect: () => true,
};

type TestOptions = GitHubReadProviderOptions<ManagedMcpInvocationContext>;

function fixture(): {
  readonly read: ManagedMcpProvider<ManagedMcpInvocationContext>;
  readonly detail: ManagedMcpTool<ManagedMcpInvocationContext>;
  readonly binding: Mock<TestOptions["binding"]>;
  readonly request: Mock<TestOptions["request"]>;
  readonly activity: { readonly recordRead: Mock<TestOptions["activity"]["recordRead"]> };
} {
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
  const binding = vi.fn<TestOptions["binding"]>(() => ({
    endpoints,
    scope: createGitHubRepositoryScope([{ id: 33, owner: "fixture", name: "allowed" }], 33, 2),
    accountId: 7,
  }));
  const request = vi.fn<GitHubReadProviderOptions<ManagedMcpInvocationContext>["request"]>(() =>
    Promise.resolve({
      kind: "response",
      status: 200,
      headers: new Headers(),
      body: {
        id: 901,
        number: 42,
        title: "Synthetic fixture",
        body: "Visible update<!-- discard this -->\u200B",
        state: "open",
        author_association: "COLLABORATOR",
        changed_files: 3,
      },
    }),
  );
  const activity = { recordRead: vi.fn<TestOptions["activity"]["recordRead"]>() };
  const read = createGitHubReadProvider({ binding, request, activity, maxTextBytes: () => 2048 });
  const detail = read.tools().find(({ name }) => name === "github.pull-request");
  if (detail === undefined) throw new TypeError("Missing pull request read");
  return { read, detail, binding, request, activity };
}

describe("GitHub managed provider", () => {
  it("starts outside the server and lists closed read declarations before binding a connection", () => {
    const f = fixture();
    expect(f.read.id).toBe("github");
    expect(f.read.tools()).toHaveLength(15);
    expect(f.read.tools().every((tool) => tool.risk === "read")).toBe(true);
    expect(f.binding).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it("refuses an unbound repository before any request", async () => {
    const f = fixture();
    await expect(
      f.detail.execute({ number: 42, repository: "fixture/other" }, context),
    ).resolves.toEqual({
      isError: true,
      data: {
        outcome: "refused",
        reason: "repository-outside-scope",
        operation: "github.pull-request",
      },
    });
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each(["url", "method", "headers", "query", "credential"])(
    "refuses model-supplied %s",
    async (key) => {
      const f = fixture();
      await expect(f.detail.execute({ number: 42, [key]: "synthetic" }, context)).resolves.toEqual({
        isError: true,
        data: { outcome: "refused", reason: "invalid-arguments", operation: "github.pull-request" },
      });
      expect(f.binding).not.toHaveBeenCalled();
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it("makes one exact default-repository read and counts hidden content in its projection", async () => {
    const f = fixture();
    await expect(f.detail.execute({ number: 42 }, context)).resolves.toMatchObject({
      data: {
        outcome: "succeeded",
        repository: "fixture/allowed",
        hiddenContentCount: 2,
        items: [
          {
            number: 42,
            text: "Visible update",
            title: "Synthetic fixture",
            url: "https://github.com/fixture/allowed/pull/42",
            fileCount: 3,
            authorAssociation: "COLLABORATOR",
          },
        ],
      },
    });
    expect(f.request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ accountId: 7 }),
      {
        kind: "rest",
        accept: "json",
        path: "/repos/fixture/allowed/pulls/42",
        query: new URLSearchParams(),
      },
      context,
    );
    expect(f.activity.recordRead).toHaveBeenCalledExactlyOnceWith(
      context.correlationId,
      "github.pull-request",
      "completed",
      2,
      false,
    );
  });
});
