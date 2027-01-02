import { Buffer } from "node:buffer";
import { describe, expect, it, vi, type Mock } from "vitest";
import { createManagedMcpHost } from "@oscharko-dev/keiko-mcp";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { createGitHubSearchWindow } from "./searchWindow.js";
import { GitHubConnectionStorageError } from "../github-connection-custody.js";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import {
  createGitHubReadProvider,
  type GitHubHttpReadResult,
  type GitHubReadProviderOptions,
} from "./provider.js";
import {
  githubReadRefusal,
  GITHUB_READ_INCOMPLETE_RULE,
  GITHUB_READ_REFUSAL_RULES,
  GITHUB_READ_REFUSAL_SCHEMA,
} from "./refusals.js";
import { gitHubJsonObject, resolveGitHubReviewAccess } from "./reviewPull.js";
import { createGitHubRepositoryListTool } from "./repositoryListing.js";
import { githubPodReadOperations, type GitHubReadTool } from "./registry.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

const context: ManagedMcpInvocationContext = {
  invocationId: "github-read-invocation",
  correlationId: "github-read-correlation",
  signal: new AbortController().signal,
  beforeEffect: () => true,
};

type TestOptions = GitHubReadProviderOptions<ManagedMcpInvocationContext>;

function fixture(maxTextBytes = 2048): {
  readonly read: ManagedMcpProvider<ManagedMcpInvocationContext>;
  readonly detail: ManagedMcpTool<ManagedMcpInvocationContext>;
  readonly binding: Mock<TestOptions["binding"]>;
  readonly request: Mock<TestOptions["request"]>;
  readonly activity: { readonly recordRead: Mock<TestOptions["activity"]["recordRead"]> };
  /**
   * What the pull request's own read answers while a test reads its changed files. With `at` set
   * that read is answered here and counted, and `request` sees only the reads of the file list.
   */
  readonly snapshot: {
    at: { readonly head: string; readonly base: string } | undefined;
    /** What the composing host expects of a page, as its `fileList` binding would answer. */
    expected: (() => "unverified" | { readonly head: string; readonly base: string }) | undefined;
    /** The lists the provider told the host it returned a page for. */
    readonly returned: { readonly head: string; readonly base: string }[];
    reads: number;
  };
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
  const snapshot: ReturnType<typeof fixture>["snapshot"] = {
    at: undefined,
    expected: undefined,
    returned: [],
    reads: 0,
  };
  const routed: TestOptions["request"] = (target, operation, invocation) => {
    const { at } = snapshot;
    if (at === undefined || operation.kind !== "rest" || !/\/pulls\/\d+$/u.test(operation.path))
      return request(target, operation, invocation);
    snapshot.reads += 1;
    return Promise.resolve({
      kind: "response",
      status: 200,
      headers: new Headers(),
      body: { number: 42, head: { sha: at.head }, base: { sha: at.base } },
    });
  };
  const read = createGitHubReadProvider({
    binding,
    request: routed,
    activity,
    maxTextBytes: () => maxTextBytes,
    fileList: {
      expected: () => snapshot.expected?.(),
      returned: (_invocation, _target, list): void => {
        snapshot.returned.push(list);
      },
    },
  });
  const detail = read.tools().find(({ name }) => name === "github.pull-request");
  if (detail === undefined) throw new TypeError("Missing pull request read");
  return { read, detail, binding, request, activity, snapshot };
}

const LISTED = { head: "a".repeat(40), base: "c".repeat(40) };

describe("GitHub managed provider", () => {
  it("starts outside the server and lists closed read declarations before binding a connection", () => {
    const f = fixture();
    expect(f.read.id).toBe("github");
    expect(f.read.tools()).toHaveLength(28);
    expect(f.read.tools().every((tool) => tool.risk === "read")).toBe(true);
    expect(f.binding).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it("is admitted whole by the managed host, every title within the host's bound", async () => {
    const f = fixture();
    // The host refuses the whole provider for one tool it does not admit, so Chat would lose every
    // GitHub read for one over-long title.
    const tools = f.read.tools();
    for (const tool of tools) expect(tool.title?.length ?? 0).toBeLessThanOrEqual(128);
    const host = createManagedMcpHost({ providers: [f.read], log: { write: () => undefined } });
    try {
      await host.admit("provider-admission-correlation");
      expect(host.catalog().map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
    } finally {
      await host.close();
    }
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
        rule: GITHUB_READ_REFUSAL_RULES["repository-outside-scope"],
        operation: "github.pull-request",
      },
    });
    expect(f.request).not.toHaveBeenCalled();
    expect(f.activity.recordRead).toHaveBeenLastCalledWith(
      context.correlationId,
      "github.pull-request",
      {
        outcome: "refused",
        reason: "repository-outside-scope",
        hiddenContentCount: 0,
        trimmed: false,
      },
    );
  });

  it.each(["../../x", "a b/c", "owner/name/extra"])(
    "refuses the malformed repository %s as invalid arguments, never as a scope question",
    async (repository) => {
      const f = fixture();
      await expect(f.detail.execute({ number: 42, repository }, context)).resolves.toEqual({
        isError: true,
        data: {
          outcome: "refused",
          reason: "invalid-arguments",
          rule: GITHUB_READ_REFUSAL_RULES["invalid-arguments"],
          operation: "github.pull-request",
        },
      });
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it.each(["../../x", "a b/c", "owner/name/extra"])(
    "refuses the malformed repository %s of a pull request review read as invalid arguments",
    async (repository) => {
      const f = fixture();
      await expect(
        resolveGitHubReviewAccess(
          { binding: f.binding, request: f.request },
          "github.review-templates",
          { number: 42, repository },
          context,
        ),
      ).resolves.toEqual({ reason: "invalid-arguments" });
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it.each(["url", "method", "headers", "query", "credential"])(
    "refuses model-supplied %s",
    async (key) => {
      const f = fixture();
      await expect(f.detail.execute({ number: 42, [key]: "synthetic" }, context)).resolves.toEqual({
        isError: true,
        data: {
          outcome: "refused",
          reason: "invalid-arguments",
          operation: "github.pull-request",
          rule: GITHUB_READ_REFUSAL_RULES["invalid-arguments"],
        },
      });
      expect(f.binding).not.toHaveBeenCalled();
      expect(f.request).not.toHaveBeenCalled();
      expect(f.activity.recordRead).toHaveBeenLastCalledWith(
        context.correlationId,
        "github.pull-request",
        {
          outcome: "refused",
          reason: "invalid-arguments",
          hiddenContentCount: 0,
          trimmed: false,
        },
      );
    },
  );

  it("names conversation comments and review comments apart, so a model cannot read one as the other", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce({
      kind: "response",
      status: 200,
      headers: new Headers(),
      body: {
        id: 902,
        number: 43,
        title: "Reviewed",
        state: "open",
        comments: 1,
        review_comments: 2,
      },
    });
    const result = await f.detail.execute({ number: 43 }, context);
    const [item] = (result.data as { items: Record<string, unknown>[] }).items;
    expect(item).toMatchObject({ commentCount: 1, reviewCommentCount: 2 });
    expect(item).not.toHaveProperty("reviewCount");
  });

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
        path: "/repositories/33/pulls/42",
        query: new URLSearchParams(),
      },
      context,
    );
    expect(f.activity.recordRead).toHaveBeenCalledExactlyOnceWith(
      context.correlationId,
      "github.pull-request",
      { outcome: "completed", hiddenContentCount: 2, trimmed: false },
    );
  });
});

function response(
  body: unknown,
  status = 200,
  headers?: HeadersInit,
): Extract<GitHubHttpReadResult, { kind: "response" }> {
  return { kind: "response", status, headers: new Headers(headers), body };
}

function tool(
  f: ReturnType<typeof fixture>,
  name: GitHubReadTool,
): ManagedMcpTool<ManagedMcpInvocationContext> {
  const entry = f.read.tools().find((candidate) => candidate.name === name);
  if (entry === undefined) throw new TypeError("GitHub test operation is unavailable");
  return entry;
}

const SHA = "a".repeat(40);
const LIVE_IDENTITY = { id: 33, full_name: "fixture/allowed", node_id: "R_fixture" };
const PULL = { number: 42, title: "Synthetic title", body: "Synthetic body", state: "open" };
const QUEUE_ITEM = { ...PULL, node_id: "PR_fixture" };
const FILE = { filename: "src/fixture.ts", patch: "+fixture" };
const COMMENT = { id: 17, body: "Synthetic comment", author_association: "MEMBER" };
const OWN_PENDING = { state: "PENDING", user: { id: 7 }, body: "Own pending review" };
const OTHER_PENDING = { state: "PENDING", user: { id: 8 }, body: "Another pending review" };
const GRAPH = {
  data: {
    node: {
      databaseId: 33,
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: true, endCursor: "fixture-cursor" },
          nodes: [
            { id: "thread", isResolved: true, comments: { totalCount: 1, nodes: [COMMENT] } },
          ],
        },
      },
    },
  },
};

const OPERATION_CASES = [
  [
    "github.pull-requests",
    { state: "open" },
    [PULL],
    [{ number: 42, text: "Synthetic body", untrusted: true }],
  ],
  [
    "github.review-queue",
    {},
    { items: [QUEUE_ITEM] },
    [{ number: 42, state: "open", untrusted: true }],
  ],
  [
    "github.pull-request",
    { number: 42 },
    PULL,
    [{ number: 42, text: "Synthetic body", untrusted: true }],
  ],
  [
    "github.pull-request-diff",
    { number: 42 },
    "+fixture",
    [{ patch: "+fixture", untrusted: true }],
  ],
  [
    "github.pull-request-commits",
    { number: 42 },
    [{ sha: SHA, commit: { message: "Synthetic commit" } }],
    [{ commit: SHA, text: "Synthetic commit", untrusted: true }],
  ],
  [
    "github.pull-request-files",
    { number: 42, path: FILE.filename },
    [FILE, { filename: "other.ts" }],
    [{ path: FILE.filename, patch: "+fixture", untrusted: true }],
  ],
  [
    "github.content",
    { commit: SHA, path: FILE.filename },
    { type: "file", path: FILE.filename, encoding: "base64", content: "Zml4dHVyZQ==" },
    [{ path: FILE.filename, text: "fixture", untrusted: true }],
  ],
  [
    "github.compare",
    { base: SHA, head: "b".repeat(40) },
    { files: [FILE] },
    [{ path: FILE.filename, patch: "+fixture", untrusted: true }],
  ],
  [
    "github.check-runs",
    { commit: SHA, checkName: "checks" },
    {
      check_runs: [{ name: "checks", conclusion: "failure", output: { summary: "Check details" } }],
    },
    [{ name: "checks", conclusion: "failure", text: "Check details", untrusted: true }],
  ],
  [
    "github.commit-status",
    { commit: SHA },
    { statuses: [{ id: 8, state: "success" }] },
    [{ id: "8", state: "success" }],
  ],
  [
    "github.reviews",
    { number: 42 },
    [
      {
        ...COMMENT,
        state: "CHANGES_REQUESTED",
        commit_id: "a".repeat(40),
        submitted_at: "2026-12-01T10:20:30Z",
      },
    ],
    [
      {
        text: COMMENT.body,
        state: "CHANGES_REQUESTED",
        reviewCommit: "a".repeat(40),
        submittedAt: "2026-12-01T10:20:30Z",
        untrusted: true,
      },
    ],
  ],
  [
    "github.reviews",
    { number: 42 },
    [{ ...COMMENT, state: "APPROVED", commit_id: "not-a-sha", submitted_at: "yesterday" }],
    [{ text: COMMENT.body, state: "APPROVED", untrusted: true }],
  ],
  [
    "github.pending-review",
    { number: 42 },
    [OWN_PENDING, OTHER_PENDING],
    [{ text: OWN_PENDING.body, untrusted: true }],
  ],
  [
    "github.review-comments",
    { number: 42 },
    [COMMENT],
    [{ text: COMMENT.body, authorAssociation: "MEMBER", untrusted: true }],
  ],
  ["github.issue-comments", { number: 42 }, [COMMENT], [{ text: COMMENT.body, untrusted: true }]],
  [
    "github.review-threads",
    { number: 42, cursor: "previous" },
    GRAPH,
    [
      { id: "thread", resolved: true },
      { threadId: "thread", text: COMMENT.body, untrusted: true },
    ],
  ],
] as const satisfies readonly (readonly [
  GitHubReadTool,
  CatalogJsonObject,
  unknown,
  readonly CatalogJsonObject[],
])[];

const EVERYDAY_READS = [
  [
    "github.issue",
    { number: 42 },
    {
      ...PULL,
      id: 401,
      labels: [{ name: "bug" }],
      assignees: [{ login: "fixture" }],
      milestone: { title: "next" },
    },
    { number: 42, title: PULL.title, labels: ["bug"], assignees: ["fixture"], milestone: "next" },
  ],
  [
    "github.commits",
    { commit: SHA },
    [{ sha: SHA, commit: { message: "summary" } }],
    { commit: SHA, text: "summary" },
  ],
  [
    "github.branches",
    {},
    [{ name: "feature/one", commit: { sha: SHA } }],
    { name: "feature/one", commit: SHA },
  ],
  [
    "github.search-pulls",
    { query: "literal" },
    { items: [QUEUE_ITEM] },
    { number: 42, title: PULL.title },
  ],
  [
    "github.search-issues",
    { query: "literal" },
    { items: [QUEUE_ITEM] },
    { number: 42, title: PULL.title },
  ],
  [
    "github.search-code",
    { query: "literal" },
    { items: [{ name: "sample.ts", path: "src/sample.ts", sha: SHA, repository: { id: 33 } }] },
    { name: "sample.ts", path: "src/sample.ts", blobSha: SHA },
  ],
] as const satisfies readonly (readonly [
  GitHubReadTool,
  CatalogJsonObject,
  unknown,
  CatalogJsonObject,
])[];

describe("GitHub everyday reads", () => {
  it.each([{ ...PULL, id: 401, number: 41 }, [PULL], { ...PULL, id: 0 }])(
    "refuses an issue detail response for another target or kind",
    async (body) => {
      const f = fixture();
      f.request.mockResolvedValueOnce(response(body));
      const result = await tool(f, "github.issue").execute({ number: 42 }, context);
      expect(result.data).toMatchObject({
        outcome: "refused",
        reason: "github-response-unavailable",
      });
      expect(result.data).not.toHaveProperty("items");
    },
  );
  it("refuses a pull request body as an issue when the pull request read fails too", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(response({ ...PULL, id: 401, number: 42, pull_request: {} }));
    f.request.mockResolvedValueOnce({ ...response({}, 404), insideRepository: true });
    const result = await tool(f, "github.issue").execute({ number: 42 }, context);
    expect(result.data).toMatchObject({ outcome: "refused", numberIs: "pull-request" });
    expect(result.data).not.toHaveProperty("items");
  });
  it.each(EVERYDAY_READS)("projects a scoped %s result", async (name, args, upstream, item) => {
    const f = fixture();
    if (name.startsWith("github.search-")) f.request.mockResolvedValueOnce(response(LIVE_IDENTITY));
    f.request.mockResolvedValueOnce(response(upstream));
    if (name === "github.search-pulls" || name === "github.search-issues")
      f.request.mockResolvedValueOnce(response(QUEUE_ITEM));
    const result = await tool(f, name).execute(args, context);
    expect(result.data).toMatchObject({ outcome: "succeeded", items: [item] });
  });
  it.each(EVERYDAY_READS)("refuses %s outside the Pod before any request", async (name, args) => {
    const f = fixture();
    const result = await tool(f, name).execute({ ...args, repository: "fixture/other" }, context);
    expect(result.data.reason).toBe("repository-outside-scope");
    expect(f.request).not.toHaveBeenCalled();
  });
  it.each(["github.search-pulls", "github.search-issues", "github.search-code"] as const)(
    "refuses search qualifiers before reading a repository with %s",
    async (name) => {
      const f = fixture();
      const result = await tool(f, name).execute({ query: "repo:fixture/other" }, context);
      expect(result.data.reason).toBe("invalid-arguments");
      expect(f.request).not.toHaveBeenCalled();
    },
  );
  it.each(["github.search-pulls", "github.search-issues", "github.search-code"] as const)(
    "refuses out-of-scope search rows for %s",
    async (name) => {
      const f = fixture();
      f.request
        .mockResolvedValueOnce(response(LIVE_IDENTITY))
        .mockResolvedValueOnce(response({ items: [{ ...QUEUE_ITEM, repository: { id: 41 } }] }))
        .mockResolvedValueOnce(response({ node_id: "other" }));
      const result = await tool(f, name).execute({ query: "literal" }, context);
      expect(result.data.reason).toBe("repository-unavailable");
      expect(result.data).not.toHaveProperty("items");
    },
  );
});

describe("GitHub code search scope and native limits", () => {
  it.each(["repo", "org", "user", "owner", "in"])(
    "refuses caller qualifier %s before the identity probe",
    async (qualifier) => {
      const f = fixture();
      const result = await tool(f, "github.search-code").execute(
        { query: "example " + qualifier + ":other" },
        context,
      );
      expect(result.data.reason).toBe("invalid-arguments");
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it("counts foreign hits without returning any content from a mixed search page", async () => {
    const f = fixture();
    const rows = [33, 72, 81].map((id) => ({ path: "sample.txt", repository: { id } }));
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: rows }));
    const result = await tool(f, "github.search-code").execute({ query: "sample" }, context);
    expect(result.data).toMatchObject({ reason: "repository-unavailable" });
    expect(result.data).not.toHaveProperty("scopeMismatchCount");
    expect(result.data).not.toHaveProperty("items");
    expect(f.activity.recordRead).toHaveBeenLastCalledWith(
      context.correlationId,
      "github.search-code",
      expect.objectContaining({ outcome: "refused", scopeMismatchCount: 2 }),
    );
  });

  it("returns only bounded untrusted file facts, withholding native snippets and unexpected fields", async () => {
    const f = fixture();
    const path = "p".repeat(900);
    const upstream = {
      name: "file.txt",
      path,
      sha: SHA,
      message: "arbitrary response",
      text_matches: [{ fragment: "raw snippet" }],
      repository: { id: 33 },
    };
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: [upstream] }));
    const result = await tool(f, "github.search-code").execute({ query: "sample" }, context);
    expect(result.data).toMatchObject({
      truncated: true,
      items: [{ name: "file.txt", untrusted: true, blobSha: SHA }],
    });
    expect(JSON.stringify(result.data)).not.toContain("raw snippet");
    expect(JSON.stringify(result.data)).not.toContain("arbitrary response");
    expect(JSON.stringify(result.data)).not.toContain(path);
  });

  it("reads a search hit at an independently observed commit and identifies the same blob", async () => {
    const f = fixture();
    const blob = "e".repeat(40);
    const path = "src/sample.ts";
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: [{ path, sha: blob, repository: { id: 33 } }] }))
      .mockResolvedValueOnce(response([{ sha: SHA, commit: { message: "Synthetic commit" } }]))
      .mockResolvedValueOnce(
        response({ type: "file", path, sha: blob, encoding: "base64", content: "Zml4dHVyZQ==" }),
      );
    const search = await tool(f, "github.search-code").execute({ query: "sample" }, context);
    const items = search.data.items;
    const hit = gitHubJsonObject(Array.isArray(items) ? items[0] : undefined);
    expect(hit).toMatchObject({ blobSha: blob, path });
    expect(hit).not.toHaveProperty("commit");
    const history = await tool(f, "github.commits").execute({}, context);
    const commits = history.data.items;
    const commit = gitHubJsonObject(Array.isArray(commits) ? commits[0] : undefined)?.commit;
    if (typeof commit !== "string" || typeof hit?.path !== "string")
      throw new Error("Missing GitHub target");
    const contents = await tool(f, "github.content").execute({ path: hit.path, commit }, context);
    expect(contents.data.items).toMatchObject([
      { path, text: "fixture", blobSha: blob, commit: SHA },
    ]);
    const request = f.request.mock.calls.at(-1)?.[1];
    expect(request?.kind === "rest" && request.query.get("ref")).toBe(SHA);
    expect(commit).not.toBe(blob);
  });
  it("preserves both native wait hints on an exhausted primary search quota", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(response(LIVE_IDENTITY)).mockResolvedValueOnce({
      kind: "response",
      status: 403,
      headers: new Headers({
        "retry-after": "11",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "100",
      }),
      body: {},
    });
    const result = await tool(f, "github.search-code").execute({ query: "sample" }, context);
    expect(result.data).toMatchObject({
      reason: "primary-rate-limit",
      resetAt: 100,
      retryAfterSeconds: 11,
    });
    expect(f.request).toHaveBeenCalledTimes(2);
  });
  it.each([403, 429])(
    "surfaces search quota HTTP %d and Retry-After without retrying",
    async (status) => {
      const f = fixture();
      f.request.mockResolvedValueOnce(response(LIVE_IDENTITY)).mockResolvedValueOnce({
        kind: "response",
        status,
        headers: new Headers({ "retry-after": "11" }),
        body: {},
      });
      const result = await tool(f, "github.search-code").execute({ query: "sample" }, context);
      expect(result.data).toMatchObject({
        outcome: "refused",
        reason: "secondary-rate-limit",
        retryAfterSeconds: 11,
      });
      expect(f.request).toHaveBeenCalledTimes(2);
    },
  );
});

describe("GitHub search across the active Pod", () => {
  function searchFixture(): ReturnType<typeof fixture> & {
    readonly scope: ReturnType<typeof createGitHubRepositoryScope>;
    readonly first: NonNullable<ReturnType<TestOptions["binding"]>>;
  } {
    const f = fixture();
    const first = f.binding(context);
    if (!first) throw new Error("Missing test binding");
    const next = { id: 77, owner: "fixture", name: "second" };
    const scope = createGitHubRepositoryScope([...first.scope.repositories, next], 33, 2);
    f.binding.mockReturnValue({ ...first, scope });
    return { ...f, scope, first };
  }

  it("shares the same account search allowance across distinct managed providers", async () => {
    const f = fixture();
    const options = {
      binding: f.binding,
      activity: f.activity,
      request: f.request,
      reserveSearch: createGitHubSearchWindow(),
      maxTextBytes: (): number => 4000,
    };
    const chat = createGitHubReadProvider(options);
    const coding = createGitHubReadProvider(options);
    f.request.mockImplementation((_binding, request) =>
      Promise.resolve(
        response(
          request.kind === "rest" && request.path === "/search/code"
            ? { items: [] }
            : LIVE_IDENTITY,
        ),
      ),
    );
    for (let index = 0; index < 8; index++) {
      const read = index % 2 === 0 ? chat : coding;
      const ran = await tool({ ...f, read }, "github.search-code").execute(
        { query: "fixture" },
        context,
      );
      expect(ran.isError).not.toBe(true);
    }
    const before = f.request.mock.calls.length;
    const stopped = await tool({ ...f, read: coding }, "github.search-code").execute(
      { query: "fixture" },
      context,
    );
    expect(stopped.data.reason).toBe("search-window-limit");
    expect(f.request).toHaveBeenCalledTimes(before);
  });

  it("carries search quota across calls for one account and resumes after its time window", async () => {
    vi.useFakeTimers();
    try {
      const f = searchFixture();
      const scope = createGitHubRepositoryScope(
        Array.from({ length: 12 }, (_, i) => ({
          id: i + 1,
          owner: "fixture",
          name: "repo" + String(i + 1),
        })),
        1,
        2,
      );
      f.binding.mockReturnValue({ ...f.first, scope });
      let searches = 0;
      f.request.mockImplementation((_binding, request) => {
        if (request.kind !== "rest") throw new Error("Unexpected graph read");
        if (request.path === "/search/code") {
          searches++;
          return Promise.resolve(response({ items: [] }));
        }
        const id = Number(request.path.split("/").at(-1));
        return Promise.resolve(response({ id, full_name: "fixture/repo" + String(id) }));
      });
      const run = tool(f, "github.search-code");
      let cursor: string | undefined;
      const next = async (): Promise<Awaited<ReturnType<typeof run.execute>>> => {
        const result = await run.execute(
          { query: "nohits", ...(cursor === undefined ? {} : { cursor }) },
          { ...context, invocationId: "call-" + String(searches) },
        );
        if (typeof result.data.nextCursor === "string") cursor = result.data.nextCursor;
        return result;
      };
      expect((await next()).data).toMatchObject({ searchedRepositories: 3, totalRepositories: 12 });
      expect((await next()).data).toMatchObject({ searchedRepositories: 6, totalRepositories: 12 });
      expect((await next()).data).toMatchObject({
        reason: "search-window-limit",
        repository: "fixture/repo9",
        searchedRepositories: 8,
        totalRepositories: 12,
        retryAfterSeconds: 60,
      });
      const before = f.request.mock.calls.length;
      expect((await next()).isError).toBe(true);
      expect(f.request.mock.calls).toHaveLength(before);
      expect(searches).toBe(8);
      vi.advanceTimersByTime(60_000);
      expect((await next()).data).toMatchObject({
        searchedRepositories: 11,
        totalRepositories: 12,
      });
      expect((await next()).data).toMatchObject({
        searchedRepositories: 12,
        totalRepositories: 12,
        truncated: false,
      });
      expect(searches).toBe(12);
    } finally {
      vi.useRealTimers();
    }
  });
  it("finds content in a second repository when the default repository has no results", async () => {
    const f = searchFixture();
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: [] }))
      .mockResolvedValueOnce(response({ id: 77, full_name: "fixture/second" }))
      .mockResolvedValueOnce(response({ items: [{ path: "found.ts", repository: { id: 77 } }] }));
    const result = await tool(f, "github.search-code").execute({ query: "literal" }, context);
    expect(result.data).toMatchObject({
      repository: "fixture/second",
      items: [{ path: "found.ts" }],
    });
  });

  it("continues after a matching repository and refuses a cursor from a different scope or query before transport", async () => {
    const f = searchFixture();
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: [{ path: "first.ts", repository: { id: 33 } }] }));
    const run = tool(f, "github.search-code");
    const first = await run.execute({ query: "literal" }, context);
    expect(first.data).toMatchObject({ repository: "fixture/allowed", truncated: true });
    const cursor = first.data.nextCursor;
    if (typeof cursor !== "string") throw new Error("Missing scope cursor");
    f.request.mockClear();
    const stale = await run.execute({ query: "different", cursor }, context);
    expect(stale.isError).toBe(true);
    expect(f.request).not.toHaveBeenCalled();
    f.binding.mockReturnValue(f.first);
    expect((await run.execute({ query: "literal", cursor }, context)).isError).toBe(true);
    expect(f.request).not.toHaveBeenCalled();
    f.binding.mockReturnValue({ ...f.first, scope: f.scope });
    f.request
      .mockResolvedValueOnce(response({ id: 77, full_name: "fixture/second" }))
      .mockResolvedValueOnce(response({ items: [] }));
    const last = await run.execute({ query: "literal", cursor }, context);
    expect(last.data).toMatchObject({ repository: "fixture/second", items: [], truncated: false });
    expect(last.data).not.toHaveProperty("nextCursor");
  });
});

describe("GitHub managed read response shapes", () => {
  it.each(OPERATION_CASES)(
    "projects an upstream %s result",
    async (name, args, upstream, items) => {
      const f = fixture();
      const checked = name === "github.review-queue" || name === "github.review-threads";
      if (name === "github.pull-request-files") f.snapshot.at = LISTED;
      if (checked) f.request.mockResolvedValueOnce(response(LIVE_IDENTITY));
      f.request.mockResolvedValueOnce(response(upstream));
      if (name === "github.review-queue") f.request.mockResolvedValueOnce(response(QUEUE_ITEM));
      const result = await tool(f, name).execute(args, context);
      expect(result.data).toMatchObject({ outcome: "succeeded", operation: name, items });
      expect(result.data.items).toHaveLength(items.length);
      expect(f.request).toHaveBeenCalledTimes(name === "github.review-queue" ? 3 : checked ? 2 : 1);
    },
  );

  it("only emits supported continuations and respects the last allowed REST page", async () => {
    const f = fixture();
    f.request.mockResolvedValue({ ...response([PULL]), more: true });
    const list = tool(f, "github.pull-requests");
    const first = await list.execute({ page: 99 }, context);
    expect(first.data).toMatchObject({ nextPage: 100, truncated: true });
    const last = await list.execute({ page: 100 }, context);
    expect(last.data).not.toHaveProperty("nextPage");
    f.request.mockResolvedValueOnce(response(LIVE_IDENTITY));
    f.request.mockResolvedValueOnce(response(GRAPH));
    const threads = await tool(f, "github.review-threads").execute({ number: 42 }, context);
    expect(threads.data).toMatchObject({ nextCursor: "fixture-cursor", truncated: true });
  });

  it("tells the model what an incomplete result asks of it, and nothing on a complete one", async () => {
    const f = fixture();
    const list = tool(f, "github.pull-requests");
    f.request.mockResolvedValueOnce({ ...response([PULL]), more: true });
    const paged = await list.execute({}, context);
    expect(paged.data).toMatchObject({ truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE });
    f.request.mockResolvedValueOnce(response(Array.from({ length: 61 }, () => PULL)));
    const capped = await list.execute({}, context);
    expect(capped.data).toMatchObject({ truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE });
    f.request.mockResolvedValueOnce(response([PULL]));
    const complete = await list.execute({}, context);
    expect(complete.data.truncated).toBe(false);
    expect(complete.data).not.toHaveProperty("rule");
    // The rule is part of the closed result schema, so the managed host admits it.
    expect(GITHUB_READ_REFUSAL_SCHEMA.rule.enum).toContain(GITHUB_READ_INCOMPLETE_RULE);
    expect(GITHUB_READ_REFUSAL_RULES["github-diff-unavailable"]).toMatch(/Tell the person/u);
  });

  const HEAD_A = LISTED.head;
  const HEAD_B = "b".repeat(40);
  function changedFile(
    index: number,
    head = HEAD_A,
    patchBytes = 8000,
    status = "modified",
  ): Record<string, unknown> {
    const filename = `src/file-${String(index).padStart(4, "0")}.txt`;
    return {
      filename,
      status,
      // Quotes and line feeds double in JSON, as a real patch does.
      patch: '"\n'.repeat(Math.floor(patchBytes / 2)),
      contents_url: `https://api.github.com/repos/fixture/allowed/contents/${filename}?ref=${head}`,
    };
  }
  /** A fixture whose pull request stands at `LISTED` and whose file list the test supplies. */
  function listed(maxTextBytes?: number): ReturnType<typeof fixture> {
    const f = fixture(maxTextBytes);
    f.snapshot.at = LISTED;
    return f;
  }

  it("keeps every changed-file identity across two upstream pages under the byte ceiling", async () => {
    const f = listed(100_000);
    const files = tool(f, "github.pull-request-files");
    const upstream = Array.from({ length: 40 }, (_, index) => changedFile(index + 1));
    const seen: string[] = [];
    for (const page of [1, 2]) {
      f.request.mockResolvedValueOnce({
        ...response(upstream.slice((page - 1) * 20, page * 20)),
        more: page === 1,
      });
      const { data } = await files.execute({ number: 42, page }, context);
      expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(65_536);
      const items = data.items as readonly CatalogJsonObject[];
      seen.push(...items.map((item) => (typeof item.path === "string" ? item.path : "")));
      // The page says of each row whether its diff is on it; no row is dropped for another's diff.
      expect(items.some((item) => item.patchState === "left-out")).toBe(true);
      expect(items.some((item) => typeof item.patch === "string")).toBe(true);
      expect(data).toMatchObject({ truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE });
    }
    expect(seen).toEqual(upstream.map((file) => file.filename));
  });

  it("reaches GitHub's 3,000 changed files and keeps the ordinary ceiling for other lists", async () => {
    const f = listed();
    const files = tool(f, "github.pull-request-files");
    f.request.mockResolvedValue({ ...response([changedFile(1, HEAD_A, 10)]), more: true });
    expect((await files.execute({ number: 42, page: 100 }, context)).data).toMatchObject({
      nextPage: 101,
    });
    expect((await files.execute({ number: 42, page: 149 }, context)).data).toMatchObject({
      nextPage: 150,
    });
    expect((await files.execute({ number: 42, page: 150 }, context)).data).not.toHaveProperty(
      "nextPage",
    );
    const schema = (name: GitHubReadTool): unknown =>
      githubPodReadOperations().find((entry) => entry.tool === name)?.declaration.descriptor
        .inputSchema.properties;
    expect(schema("github.pull-request-files")).toMatchObject({ page: { maximum: 150 } });
    expect(schema("github.pull-request-commits")).toMatchObject({ page: { maximum: 100 } });
  });

  it("names the head and base the pull request itself reports, whatever its rows link", async () => {
    const f = listed();
    const files = tool(f, "github.pull-request-files");
    // A removed file links the commit it was removed from, not the head; it comes first here.
    f.request.mockResolvedValueOnce({
      ...response([changedFile(1, HEAD_B, 10, "removed"), changedFile(2, HEAD_A, 10)]),
      more: true,
    });
    const first = await files.execute({ number: 42 }, context);
    expect(first.data).toMatchObject({
      outcome: "succeeded",
      revision: LISTED.head,
      baseRevision: LISTED.base,
      nextPage: 2,
    });
    // The pull request is read before and after the page; the page itself is one request.
    expect(f.snapshot.reads).toBe(2);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.snapshot.returned).toEqual([LISTED]);
  });

  it("refuses a page when the base moves while it is read, although its rows link the head", async () => {
    const f = listed();
    // The head stays, so the rows still link it; only the second read of the pull request sees
    // that the list is now compared with another base.
    f.request.mockImplementation(() => {
      f.snapshot.at = { head: LISTED.head, base: HEAD_B };
      return Promise.resolve(response([changedFile(1, LISTED.head, 10)]));
    });
    const result = await tool(f, "github.pull-request-files").execute({ number: 42 }, context);
    expect(result.data).toMatchObject({ outcome: "refused", reason: "pull-request-changed" });
    expect(result.data).not.toHaveProperty("items");
    expect(f.snapshot.reads).toBe(2);
    expect(f.snapshot.returned).toEqual([]);
  });

  it.each([
    ["a new head", { head: HEAD_B, base: LISTED.base }],
    ["a new base", { head: LISTED.head, base: HEAD_B }],
  ])("refuses a continued file list whose pull request has %s", async (_label, now) => {
    const f = listed();
    const files = tool(f, "github.pull-request-files");
    // The host's own continuation context names the list; the caller cannot.
    f.snapshot.expected = (): typeof LISTED => LISTED;
    f.request.mockResolvedValue(response([changedFile(21, LISTED.head, 10)]));
    const same = await files.execute({ number: 42, page: 2 }, context);
    expect(same.data).toMatchObject({ outcome: "succeeded", revision: LISTED.head });
    f.request.mockResolvedValue(response([changedFile(21, now.head, 10)]));
    f.snapshot.at = now;
    const moved = await files.execute({ number: 42, page: 2 }, context);
    expect(moved).toMatchObject({
      isError: true,
      data: { outcome: "refused", reason: "pull-request-changed" },
    });
    expect(moved.data).not.toHaveProperty("items");
  });

  it("refuses a continuation whose list the host cannot name", async () => {
    const f = listed();
    f.snapshot.expected = (): "unverified" => "unverified";
    f.request.mockResolvedValue(response([changedFile(21, HEAD_A, 10)]));
    const result = await tool(f, "github.pull-request-files").execute(
      { number: 42, page: 2 },
      context,
    );
    expect(result.data).toMatchObject({ outcome: "refused", reason: "pull-request-changed" });
  });

  it("refuses a page whose rows are at another head than the pull request reported", async () => {
    // The pull request moved between its own read and the read of the page.
    const f = listed();
    f.request.mockResolvedValue(response([changedFile(1, HEAD_B, 10)]));
    const result = await tool(f, "github.pull-request-files").execute({ number: 42 }, context);
    expect(result.data).toMatchObject({ outcome: "refused", reason: "pull-request-changed" });
  });

  it.each([
    ["only removed files", [changedFile(1, HEAD_B, 10, "removed")]],
    ["no files", []],
  ])("confirms a page of %s by reading the pull request once more", async (_label, rows) => {
    const f = listed();
    const files = tool(f, "github.pull-request-files");
    f.request.mockResolvedValue(response(rows));
    const steady = await files.execute({ number: 42, page: 3 }, context);
    expect(steady.data).toMatchObject({ outcome: "succeeded", revision: LISTED.head });
    expect(f.snapshot.reads).toBe(2);
    // The second read reports another head: the page cannot be placed in the first list.
    let reads = 0;
    f.request.mockImplementation(() => {
      reads += 1;
      f.snapshot.at = { head: HEAD_B, base: LISTED.base };
      return Promise.resolve(response(rows));
    });
    f.snapshot.at = LISTED;
    const moved = await files.execute({ number: 42, page: 3 }, context);
    expect(reads).toBe(1);
    expect(moved.data).toMatchObject({ outcome: "refused", reason: "pull-request-changed" });
  });

  it("returns no file list when the pull request's own read names no usable commits", async () => {
    const f = fixture();
    // No snapshot source: the pull request's read answers with the default body, without commits.
    const result = await tool(f, "github.pull-request-files").execute({ number: 42 }, context);
    expect(result.data).toMatchObject({
      outcome: "refused",
      reason: "github-response-unavailable",
    });
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it("takes no expected head from the caller of the changed-file read", async () => {
    const f = listed();
    const files = tool(f, "github.pull-request-files");
    f.request.mockResolvedValue(response([changedFile(1, HEAD_A, 10)]));
    // A guessed commit is not an argument of this read, so nothing is requested or compared.
    const guessed = await files.execute({ number: 42, commit: HEAD_B }, context);
    expect(guessed.data).toMatchObject({ outcome: "refused", reason: "invalid-arguments" });
    expect(f.request).not.toHaveBeenCalled();
    expect(f.snapshot.reads).toBe(0);
    const plain = await files.execute({ number: 42 }, context);
    expect(plain.data).toMatchObject({ outcome: "succeeded", revision: HEAD_A });
    // The genuine commit of the file read keeps its meaning.
    const schema = (name: GitHubReadTool): unknown =>
      githubPodReadOperations().find((entry) => entry.tool === name)?.declaration.descriptor
        .inputSchema.properties;
    expect(schema("github.pull-request-files")).not.toHaveProperty("commit");
    expect(schema("github.content")).toHaveProperty("commit");
  });

  it("enforces text bytes, item count, serialized result bytes and unavailable patches", async () => {
    const f = fixture(100_000);
    f.request.mockResolvedValueOnce(response("é".repeat(30_000)));
    const diff = await tool(f, "github.pull-request-diff").execute({ number: 42 }, context);
    expect(diff.data).toMatchObject({ truncated: true, items: [{ patch: "é".repeat(24_000) }] });
    const changes = tool(f, "github.pull-request-files");
    f.snapshot.at = LISTED;
    f.request.mockResolvedValueOnce(response([{ filename: "binary-fixture.dat" }]));
    const missing = await changes.execute({ number: 42 }, context);
    expect(missing.data).toMatchObject({ nativeRefused: true, items: [{ patchState: "omitted" }] });
    f.request.mockResolvedValueOnce(
      response([{ filename: "large-fixture.txt", patch: "a".repeat(10_000) }]),
    );
    const patch = await changes.execute({ number: 42 }, context);
    expect(patch.data).toMatchObject({
      truncated: true,
      items: [{ patch: "a".repeat(8192), patchState: "trimmed" }],
    });
    f.snapshot.at = undefined;
    f.request.mockResolvedValueOnce(response(Array.from({ length: 61 }, () => PULL)));
    const count = await tool(f, "github.pull-requests").execute({}, context);
    f.snapshot.at = LISTED;
    expect(count.data.items).toHaveLength(60);
    expect(count.data.truncated).toBe(true);
    f.request.mockResolvedValueOnce(
      response(Array.from({ length: 12 }, () => ({ ...FILE, patch: '"'.repeat(8192) }))),
    );
    const bytes = await changes.execute({ number: 42 }, context);
    expect(Buffer.byteLength(JSON.stringify(bytes.data))).toBeLessThanOrEqual(65_536);
    expect(bytes.data.truncated).toBe(true);
  });
});

describe("GitHub managed read refusals", () => {
  it.each([
    ["github.pull-request-diff", 406, {}, "github-diff-unavailable", { nativeRefused: true }],
    ["github.pull-request-diff", 422, {}, "github-diff-unavailable", { nativeRefused: true }],
    [
      "github.pull-request",
      302,
      { location: "https://forge.example.test" },
      "redirect-refused",
      {},
    ],
    ["github.pull-request", 401, {}, "invalid-or-expired-token", {}],
    ["github.pull-request", 403, {}, "access-forbidden", {}],
    ["github.pull-request", 404, {}, "github-target-not-found", {}],
    [
      "github.pull-request",
      403,
      { "x-accepted-github-permissions": "pull_requests=read" },
      "missing-permission",
      {},
    ],
    [
      "github.pull-request",
      403,
      { "x-github-sso": "required; url=https://forge.example.test" },
      "sso-authorization-required",
      {},
    ],
    [
      "github.pull-request",
      403,
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "100" },
      "primary-rate-limit",
      { resetAt: 100 },
    ],
    [
      "github.pull-request",
      429,
      { "retry-after": "5" },
      "secondary-rate-limit",
      { retryAfterSeconds: 5 },
    ],
    ["github.pull-request", 503, {}, "github-unavailable", {}],
  ] as const)(
    "projects %s HTTP %i with its closed reason and rule",
    async (name, status, headers, reason, facts) => {
      const f = fixture();
      f.request.mockResolvedValue({
        ...response({ message: "Synthetic upstream detail" }, status, { ...headers }),
        // Each of these reads names one item, which the transport records on its answer.
        insideRepository: true,
      });
      await expect(tool(f, name).execute({ number: 42 }, context)).resolves.toEqual({
        isError: true,
        data: {
          outcome: "refused",
          operation: name,
          reason,
          rule: GITHUB_READ_REFUSAL_RULES[reason],
          ...facts,
        },
      });
      // A pull request GitHub does not find is also tried as an issue, with a line of its own.
      expect(f.activity.recordRead).toHaveBeenCalledTimes(status === 404 ? 2 : 1);
      expect(f.activity.recordRead).toHaveBeenNthCalledWith(1, context.correlationId, name, {
        outcome: "refused",
        reason,
        hiddenContentCount: 0,
        trimmed: false,
      });
    },
  );

  // A missing pull request was reported as a repository the token cannot reach.
  it.each([
    ["github.pull-request", { number: 999 }],
    ["github.pull-request-files", { number: 999 }],
    ["github.issue", { number: 999 }],
    ["github.release-by-tag", { tag: "v9.9.9" }],
    ["github.check-failures", { number: 999 }],
  ] as const)(
    "does not call the repository unreachable when %s finds nothing",
    async (name, args) => {
      const f = fixture();
      f.snapshot.at = undefined;
      f.request.mockResolvedValue({ ...response({}, 404), insideRepository: true });
      const result = await tool(f, name).execute(args, context);
      expect(result.data).toMatchObject({
        outcome: "refused",
        reason: "github-target-not-found",
        rule: GITHUB_READ_REFUSAL_RULES["github-target-not-found"],
      });
      // A pull request number is also tried as an issue, and that read has its own line.
      expect(f.activity.recordRead).toHaveBeenCalledTimes(name === "github.pull-request" ? 2 : 1);
      expect(f.activity.recordRead).toHaveBeenCalledWith(
        context.correlationId,
        name,
        expect.objectContaining({ outcome: "refused", reason: "github-target-not-found" }),
      );
    },
  );

  it.each([
    "github.pull-requests",
    "github.branches",
    "github.releases",
    "github.commits",
  ] as const)("names the repository when the list %s is not found", async (name) => {
    const f = fixture();
    f.request.mockResolvedValueOnce(response({}, 404));
    const result = await tool(f, name).execute({}, context);
    expect(result.data).toMatchObject({
      outcome: "refused",
      reason: "repository-unavailable",
      rule: GITHUB_READ_REFUSAL_RULES["repository-unavailable"],
    });
  });

  // GitHub's 404 does not show whether the target or the repository is missing.
  it("tells the model that a missing target leaves the repository undecided", () => {
    expect(GITHUB_READ_REFUSAL_RULES["github-target-not-found"]).toContain(
      "Do not claim that the repository is unreachable: GitHub's answer does not show which it is.",
    );
  });

  it.each(Object.keys(GITHUB_READ_REFUSAL_RULES) as (keyof typeof GITHUB_READ_REFUSAL_RULES)[])(
    "keeps %s in the fixed outcome contract",
    (reason) => {
      expect(githubReadRefusal(reason, { rule: "synthetic upstream text" })).toEqual({
        isError: true,
        data: { outcome: "refused", reason, rule: GITHUB_READ_REFUSAL_RULES[reason] },
      });
    },
  );

  it("distinguishes stale scope from an unusable response", async () => {
    const f = fixture();
    f.binding.mockReturnValueOnce(undefined);
    await expect(f.detail.execute({ number: 42 }, context)).resolves.toMatchObject({
      data: { outcome: "refused", reason: "connector-scope-missing" },
    });
    expect(f.activity.recordRead).toHaveBeenLastCalledWith(
      context.correlationId,
      "github.pull-request",
      {
        outcome: "refused",
        reason: "connector-scope-missing",
        hiddenContentCount: 0,
        trimmed: false,
      },
    );
    expect(f.request).not.toHaveBeenCalled();
    f.request.mockResolvedValueOnce({ kind: "stale-connection" });
    f.request.mockResolvedValueOnce(response(null));
    await expect(f.detail.execute({ number: 42 }, context)).resolves.toMatchObject({
      data: { outcome: "refused", reason: "connection-changed" },
    });
    await expect(f.detail.execute({ number: 42 }, context)).resolves.toMatchObject({
      data: { outcome: "refused", reason: "github-response-unavailable" },
    });
  });

  it("records a local implementation failure with an internal reason", async () => {
    const f = fixture();
    const error = new Error("Synthetic local binding failure");
    f.binding.mockImplementationOnce(() => {
      throw error;
    });
    await expect(f.detail.execute({ number: 42 }, context)).rejects.toThrow(error);
    expect(f.activity.recordRead).toHaveBeenCalledExactlyOnceWith(
      context.correlationId,
      "github.pull-request",
      {
        outcome: "refused",
        reason: "internal",
        hiddenContentCount: 0,
        trimmed: false,
      },
    );
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each(["aborted", "storage-unavailable", "transport"] as const)(
    "records exactly one %s failure when a read throws",
    async (reason) => {
      const f = fixture();
      const controller = new AbortController();
      const detail = new Error("Synthetic private read detail");
      const error =
        reason === "storage-unavailable"
          ? new GitHubConnectionStorageError("read", "permission-denied", detail)
          : detail;
      const invocation = { ...context, signal: controller.signal };
      if (reason === "aborted") controller.abort(error);
      else f.request.mockRejectedValueOnce(error);
      await expect(f.detail.execute({ number: 42 }, invocation)).rejects.toThrow(error);
      expect(f.activity.recordRead).toHaveBeenCalledExactlyOnceWith(
        context.correlationId,
        "github.pull-request",
        {
          outcome: "refused",
          reason,
          hiddenContentCount: 0,
          trimmed: false,
        },
      );
    },
  );
});

it("routes repository listing through a Settings-only managed declaration", async () => {
  const f = fixture();
  const request = vi.fn().mockResolvedValue({
    ...response([
      {
        id: 33,
        owner: { login: "fixture" },
        name: "allowed",
        description: "Synthetic private text",
      },
      { id: 34, owner: { login: "fixture" }, name: "../outside" },
    ]),
    more: true,
  });
  const list = createGitHubRepositoryListTool({ request, activity: f.activity });
  expect(f.read.tools().map(({ name }) => name)).not.toContain(list.name);
  expect(list.descriptor.effects).toEqual(["connector-access"]);
  const args = { page: 2 };
  await expect(list.execute(args, context)).resolves.toEqual({
    data: {
      status: "listed",
      operation: "github.repositories",
      nextPage: 3,
      repositories: [{ id: 33, owner: "fixture", name: "allowed" }],
    },
  });
  expect(request).toHaveBeenCalledExactlyOnceWith(
    {
      kind: "rest",
      accept: "json",
      path: "/user/repos",
      query: new URLSearchParams({
        per_page: "30",
        page: "2",
        affiliation: "owner,collaborator,organization_member",
        sort: "full_name",
      }),
    },
    context,
  );
  await expect(
    list.execute(args, { ...context, beforeEffect: () => false }),
  ).resolves.toMatchObject({
    data: { status: "failed", reason: "authorization-changed" },
  });
  await expect(list.execute({ page: 0 }, context)).resolves.toMatchObject({
    data: { status: "failed", reason: "invalid-arguments" },
  });
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce({ kind: "stale-connection" });
  await expect(list.execute(args, context)).resolves.toMatchObject({
    data: { status: "failed", reason: "connection-changed" },
  });
});

describe("GitHub managed read repository identity", () => {
  it("addresses an ID-supporting REST read by the approved repository ID", async () => {
    const f = fixture();
    f.snapshot.at = LISTED;
    await tool(f, "github.pull-request-files").execute({ number: 42 }, context);
    expect(f.request).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ kind: "rest", path: "/repositories/33/pulls/42/files" }),
      context,
    );
  });

  it.each([
    ["github.review-queue", {}],
    ["github.review-threads", { number: 42 }],
  ] as const)(
    "refuses %s with no content when the slug now names a different repository",
    async (name, args) => {
      const f = fixture();
      f.request.mockResolvedValueOnce(response({ id: 34, full_name: "fixture/allowed" }));
      const result = await tool(f, name).execute(args, context);
      expect(result).toEqual({
        isError: true,
        data: {
          outcome: "refused",
          operation: name,
          reason: "repository-unavailable",
          rule: GITHUB_READ_REFUSAL_RULES["repository-unavailable"],
        },
      });
      expect(f.request).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ kind: "rest", path: "/repositories/33" }),
        context,
      );
    },
  );

  it("reads a slug-addressed route only after the live identity matches", async () => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce(response({ ...LIVE_IDENTITY, full_name: "Fixture/Allowed" }))
      .mockResolvedValueOnce(response({ items: [QUEUE_ITEM] }))
      .mockResolvedValueOnce(response(QUEUE_ITEM));
    const result = await tool(f, "github.review-queue").execute({}, context);
    expect(result.data).toMatchObject({ outcome: "succeeded", items: [{ number: 42 }] });
    expect(f.request).toHaveBeenCalledTimes(3);
  });
});

function repositoryUnavailable(name: GitHubReadTool): unknown {
  return {
    isError: true,
    data: {
      outcome: "refused",
      operation: name,
      reason: "repository-unavailable",
      rule: GITHUB_READ_REFUSAL_RULES["repository-unavailable"],
    },
  };
}

describe("GitHub managed review threads bind content to the repository node", () => {
  it("looks the repository up by the node ID the identity check returned", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(response(LIVE_IDENTITY)).mockResolvedValueOnce(response(GRAPH));
    const result = await tool(f, "github.review-threads").execute({ number: 42 }, context);
    expect(result.data).toMatchObject({ outcome: "succeeded" });
    expect(f.request).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        kind: "review-threads",
        variables: { repository: "R_fixture", number: 42, first: 6, cursor: null },
      },
      context,
    );
  });

  it("refuses without a graph request when the identity response has no node ID", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(response({ id: 33, full_name: "fixture/allowed" }));
    const result = await tool(f, "github.review-threads").execute({ number: 42 }, context);
    expect(result).toEqual(repositoryUnavailable("github.review-threads"));
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it.each([34, undefined])(
    "returns no content when the graph answers for repository %s",
    async (databaseId) => {
      const f = fixture();
      const foreign = { data: { node: { ...GRAPH.data.node, databaseId } } };
      f.request
        .mockResolvedValueOnce(response(LIVE_IDENTITY))
        .mockResolvedValueOnce(response(foreign));
      const result = await tool(f, "github.review-threads").execute({ number: 42 }, context);
      expect(result).toMatchObject({
        isError: true,
        data: { reason: "github-response-unavailable" },
      });
      expect(JSON.stringify(result)).not.toContain(COMMENT.body);
    },
  );
});

describe("GitHub managed review queue binds every item to the repository", () => {
  const second = { ...QUEUE_ITEM, number: 43, node_id: "PR_second" };

  /** A full page of twenty items, each of which verifies when asked. */
  function fullPage(count: number): readonly { number: number; node_id: string }[] {
    return Array.from({ length: count }, (_, index) => ({
      ...QUEUE_ITEM,
      number: 100 + index,
      node_id: `PR_${String(index)}`,
    }));
  }

  it("verifies a full page a few reads at a time, never as one burst", async () => {
    const f = fixture();
    const page = fullPage(20);
    let inFlight = 0;
    let peak = 0;
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: page }))
      .mockImplementation(async (_binding, request) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        const number = Number((request as { path: string }).path.split("/").at(-1));
        return response(page.find((item) => item.number === number));
      });
    const result = await tool(f, "github.review-queue").execute({}, context);
    expect(result.data.items).toHaveLength(20);
    expect(f.request).toHaveBeenCalledTimes(22);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("dispatches no verification read for a page larger than the one it asked for", async () => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: fullPage(60) }));
    const result = await tool(f, "github.review-queue").execute({}, context);
    expect(result.data).toMatchObject({ outcome: "refused" });
    expect(result.data.items).toBeUndefined();
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it("schedules no further verification read after the first refusal", async () => {
    const f = fixture();
    const page = fullPage(20);
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: page }))
      .mockResolvedValue(response({ ...QUEUE_ITEM, node_id: "PR_another_repository" }));
    const result = await tool(f, "github.review-queue").execute({}, context);
    expect(result.data).toMatchObject({ outcome: "refused", reason: "repository-unavailable" });
    expect(result.data.items).toBeUndefined();
    // Identity, search, and at most one read per worker before the refusal is known.
    expect(f.request.mock.calls.length).toBeLessThanOrEqual(2 + 4);
  });

  it("verifies each item by an ID-addressed pull read", async () => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: [QUEUE_ITEM, second] }))
      .mockResolvedValueOnce(response(QUEUE_ITEM))
      .mockResolvedValueOnce(response(second));
    const result = await tool(f, "github.review-queue").execute({}, context);
    expect(result.data.items).toHaveLength(2);
    const paths = f.request.mock.calls.map(([, request]) => (request as { path: string }).path);
    expect(paths).toEqual([
      "/repositories/33",
      "/search/issues",
      "/repositories/33/pulls/42",
      "/repositories/33/pulls/43",
    ]);
  });

  it("refuses the whole read when one item belongs to another repository", async () => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: [QUEUE_ITEM, second] }))
      .mockResolvedValueOnce(response(QUEUE_ITEM))
      .mockResolvedValueOnce(response({ ...second, node_id: "PR_elsewhere" }));
    const result = await tool(f, "github.review-queue").execute({}, context);
    expect(result).toEqual(repositoryUnavailable("github.review-queue"));
  });

  it.each([
    ["has no node ID", { number: 42 }],
    ["has no number", { node_id: "PR_fixture" }],
  ])("refuses the whole read when an item %s", async (_label, item) => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: [item] }));
    const result = await tool(f, "github.review-queue").execute({}, context);
    expect(result).toEqual(repositoryUnavailable("github.review-queue"));
  });

  it("refuses when an item's verification read is not a response", async () => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: [QUEUE_ITEM] }))
      .mockResolvedValueOnce({ kind: "transport-failure", reason: "unreachable" });
    const result = await tool(f, "github.review-queue").execute({}, context);
    expect(result).toMatchObject({ isError: true });
    expect(result.data).not.toHaveProperty("items");
  });

  it("makes no item request for an empty queue", async () => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce(response(LIVE_IDENTITY))
      .mockResolvedValueOnce(response({ items: [] }));
    const result = await tool(f, "github.review-queue").execute({}, context);
    expect(result.data).toMatchObject({ outcome: "succeeded", items: [] });
    expect(f.request).toHaveBeenCalledTimes(2);
  });
});

describe("GitHub managed result byte budget", () => {
  it("keeps every comment page within the cap once the operation field is added", () => {
    const sizes: number[] = [];
    const run = async (quotes: number): Promise<number> => {
      const f = fixture(100_000);
      const comment = { ...COMMENT, body: '"'.repeat(quotes) };
      f.request.mockResolvedValueOnce(response(Array.from({ length: 60 }, () => comment)));
      const result = await tool(f, "github.issue-comments").execute({ number: 42 }, context);
      return Buffer.byteLength(JSON.stringify(result.data));
    };
    return (async (): Promise<void> => {
      for (let quotes = 500; quotes <= 800; quotes += 1) sizes.push(await run(quotes));
      expect(Math.max(...sizes)).toBeLessThanOrEqual(65_536);
      expect(sizes.some((size) => size > 65_400)).toBe(true);
    })();
  });
});

describe("a linked pull request that belongs to another GitHub", () => {
  it("refuses every read before any request and names only the Pod's host", async () => {
    const f = fixture();
    const request = vi.fn<TestOptions["request"]>();
    const read = createGitHubReadProvider<ManagedMcpInvocationContext>({
      binding: f.binding,
      request,
      activity: f.activity,
      maxTextBytes: () => 2048,
      foreignTarget: () => ({ podHost: "github.com", linkHost: "octo.ghe.com" }),
    });
    for (const tool of read.tools()) {
      f.binding.mockClear();
      const result = await tool.execute({ number: 42 }, context);
      expect(result.isError, tool.name).toBe(true);
      expect(result.data, tool.name).toMatchObject({
        outcome: "refused",
        reason: "repository-outside-scope",
        podHost: "github.com",
        linkHost: "octo.ghe.com",
      });
      expect(f.binding, tool.name).not.toHaveBeenCalled();
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("reads normally when no link is foreign", async () => {
    const f = fixture();
    await expect(f.detail.execute({ number: 42 }, context)).resolves.toMatchObject({
      data: { outcome: "succeeded" },
    });
  });
});
