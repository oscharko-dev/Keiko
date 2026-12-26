import { describe, expect, it, vi, type Mock } from "vitest";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { gitHubReviewWriteWire } from "./requests.js";
import { previewGitHubBranchDeletion, type GitHubBranchDeletionPin } from "./branchDeletion.js";
import {
  executeGitHubMutation,
  gitHubCreationReceipt,
  verifyGitHubCreationReceipt,
} from "./everydayMutation.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import type { GitHubReviewSubmitPorts } from "./reviewPublication.js";

const repository = { id: 17, owner: "fixture", name: "sample" };
const endpoints = githubConnectionEndpoints("https://github.com");
if (!endpoints) throw new Error("Missing endpoints");
const binding = {
  accountId: 31,
  endpoints,
  scope: createGitHubRepositoryScope([repository], 17, 1),
};
function response(
  body: unknown,
  status = 200,
): { kind: "response"; status: number; body: unknown; headers: Headers } {
  return { kind: "response" as const, body, status, headers: new Headers() };
}

function fixture(): {
  read: Mock<GitHubReviewSubmitPorts["read"]>;
  write: Mock<GitHubReviewSubmitPorts["write"]>;
  current: Mock<() => boolean>;
} {
  const read = vi.fn<GitHubReviewSubmitPorts["read"]>();
  const write = vi.fn<GitHubReviewSubmitPorts["write"]>();
  return { read, write, current: vi.fn(() => true) };
}

describe("confirmed GitHub mutations", () => {
  it("refuses an unselected repository before any request", async () => {
    const ports = fixture();
    await expect(
      executeGitHubMutation(
        "github.create-issue",
        { repository: "other/project", title: "sample" },
        binding,
        ports,
      ),
    ).resolves.toMatchObject({ outcome: "refused", reason: "repository-outside-scope" });
    expect(ports.read).not.toHaveBeenCalled();
    expect(ports.write).not.toHaveBeenCalled();
  });

  it("requires independent readback of a created issue's content and identity", async () => {
    const ports = fixture();
    ports.write.mockResolvedValue(response({ number: 7, id: 42 }, 201));
    ports.read.mockResolvedValue(response({ number: 7, id: 42, title: "Changed", body: null }));
    await expect(
      executeGitHubMutation("github.create-issue", { title: "Original" }, binding, ports),
    ).resolves.toMatchObject({ outcome: "refused", reason: "outcome-unknown" });
    expect(ports.read).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/repositories/17/issues/7" }),
    );
  });

  // #4659 review: a native 422/409 document was reported as `unreachable`, which reads as an
  // unverifiable API; GitHub rejected the write.
  it.each([422, 409])(
    "reports GitHub's native %i rejection of a write as review-rejected",
    async (status) => {
      const ports = fixture();
      ports.write.mockResolvedValue(
        response(
          {
            message: "Reference already exists",
            documentation_url: "https://docs.github.com/rest",
          },
          status,
        ),
      );
      await expect(
        executeGitHubMutation("github.create-issue", { title: "Original" }, binding, ports),
      ).resolves.toMatchObject({ outcome: "refused", reason: "review-rejected" });
    },
  );
});

it("reports a change to a missing issue as a missing target, not an unreachable repository", async () => {
  const ports = fixture();
  ports.write.mockResolvedValue({
    ...response({ message: "Not Found", documentation_url: "https://docs.github.com/rest" }, 404),
    insideRepository: true,
  });
  await expect(
    executeGitHubMutation("github.comment-issue", { number: 999, body: "Hi" }, binding, ports),
  ).resolves.toMatchObject({ outcome: "refused", reason: "github-target-not-found" });
});

describe("private receipts for a confirmed GitHub creation", () => {
  const request = {
    kind: "everyday",
    repositoryId: repository.id,
    tool: "github.create-pull-request",
    args: { title: "Synthetic title" },
  } as const;

  it("uses the native pull or issue number and the approved parent for a comment", () => {
    const accepted = response({ id: 155, number: 31, body: "private" }, 201);
    for (const tool of ["github.create-pull-request", "github.create-issue"] as const) {
      expect(gitHubCreationReceipt({ ...request, tool }, accepted)).toEqual({
        id: 155,
        number: 31,
      });
    }
    const comment = { ...request, tool: "github.comment-issue", args: { number: 8 } } as const;
    expect(gitHubCreationReceipt(comment, accepted)).toEqual({ id: 155, number: 8 });
    expect(
      gitHubCreationReceipt({ ...request, tool: "github.update-issue" }, accepted),
    ).toBeUndefined();
  });

  it.each([
    response({ number: 4, id: -1 }, 201),
    response({ number: 0, id: 1 }, 201),
    response({ number: 4, id: 1 }, 409),
    { ...response({ number: 4, id: 1 }, 201), truncated: true },
  ])("ignores a malformed or unconfirmed creation receipt", (result) => {
    expect(gitHubCreationReceipt(request, result)).toBeUndefined();
  });

  it("refuses reconciliation for unrelated writes before a read", async () => {
    const { read } = fixture();
    const input = {
      operation: "github.merge-pull-request" as const,
      arguments: {},
      argumentsDigest: "a".repeat(64),
      repository,
      binding,
    };
    expect(await verifyGitHubCreationReceipt(input, { id: 1, number: 1 }, read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});

const SHA = "a".repeat(40);
const ISSUE = {
  number: 7,
  id: 70,
  title: "Example",
  body: "Body",
  state: "open",
  labels: [{ name: "new" }],
  assignees: [{ login: "developer" }],
  milestone: { number: 4 },
};
const BASE = { ref: "main", repo: { id: 17 } };
const PULL = {
  ...ISSUE,
  number: 8,
  id: 80,
  base: BASE,
  head: { ref: "develop", repo: { id: 17 } },
  draft: true,
  node_id: "PR_8",
};
const COMMENT = {
  id: 123,
  body: "Comment",
  issue_url: "https://api.github.com/repos/fixture/sample/issues/7",
  user: { id: 31 },
};
const IDENTITY = { id: 17, node_id: "R_17", full_name: "fixture/sample" };
const THREAD_ID = "PRRT_sample";
function threads(resolved: boolean, count = 2, id = THREAD_ID): unknown {
  return {
    data: {
      node: {
        databaseId: 17,
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false },
            nodes: [{ id, isResolved: resolved, comments: { totalCount: count } }],
          },
        },
      },
    },
  };
}

function threadPage(page: number, rows: number): unknown {
  return {
    data: {
      node: {
        databaseId: 17,
        pullRequest: {
          reviewThreads: {
            nodes: Array.from({ length: rows }, (_, index) => ({
              id: "unrelated-" + String(index),
              isResolved: false,
              comments: { totalCount: 1 },
            })),
            pageInfo: { endCursor: String(page), hasNextPage: page < 11 },
          },
        },
      },
    },
  };
}

interface NativeCase {
  readonly tool: Parameters<typeof executeGitHubMutation>[0];
  readonly args: Parameters<typeof executeGitHubMutation>[1];
  readonly success: number;
  readonly receipt: unknown;
  readonly before?: readonly unknown[];
  readonly after: readonly unknown[];
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

async function branchGuard(
  c: NativeCase,
  ports: ReturnType<typeof fixture>,
): Promise<{ approvedBranch?: GitHubBranchDeletionPin }> {
  if (c.tool !== "github.delete-branch") return {};
  const name = c.args.branch;
  const rows = [
    { id: repository.id, full_name: "fixture/sample", node_id: "R_17" },
    { name, protected: false, commit: { sha: SHA } },
    {
      data: {
        node: {
          databaseId: repository.id,
          defaultBranchRef: { name: "main" },
          pullRequests: { totalCount: 0 },
          ref: {
            name,
            prefix: "refs/heads/",
            target: { oid: SHA },
            associatedPullRequests: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      },
    },
  ];
  for (const body of [...rows, ...rows]) ports.read.mockResolvedValueOnce(response(body));
  const pin = await previewGitHubBranchDeletion(binding, c.args, ports.read);
  if ("reason" in pin) throw new Error(pin.reason);
  return { approvedBranch: pin };
}

const CASES: readonly NativeCase[] = [
  {
    tool: "github.create-issue",
    args: { title: "Example", body: "Body" },
    success: 201,
    receipt: ISSUE,
    after: [ISSUE],
    method: "POST",
    path: "/repositories/17/issues",
    body: { title: "Example", body: "Body" },
  },
  {
    tool: "github.update-issue",
    args: { number: 7, state: "closed", assignees: ["developer"], labels: ["new"], milestone: 4 },
    success: 200,
    receipt: ISSUE,
    after: [{ ...ISSUE, state: "closed" }],
    method: "PATCH",
    path: "/repositories/17/issues/7",
    body: { state: "closed", assignees: ["developer"], labels: ["new"], milestone: 4 },
  },
  {
    tool: "github.comment-issue",
    args: { number: 7, body: COMMENT.body },
    success: 201,
    receipt: COMMENT,
    after: [COMMENT],
    method: "POST",
    path: "/repositories/17/issues/7/comments",
    body: { body: COMMENT.body },
  },
  {
    tool: "github.create-pull-request",
    args: { title: "Example", body: "Body", base: "main", head: "develop", draft: true },
    success: 201,
    receipt: PULL,
    after: [PULL],
    method: "POST",
    path: "/repositories/17/pulls",
    body: { title: "Example", body: "Body", base: "main", head: "develop", draft: true },
  },
  {
    tool: "github.update-pull-request",
    args: { number: 8, title: "New", body: "Edited", base: "dev" },
    success: 200,
    receipt: PULL,
    after: [{ ...PULL, title: "New", body: "Edited", base: { ...BASE, ref: "dev" } }],
    method: "PATCH",
    path: "/repositories/17/pulls/8",
    body: { title: "New", body: "Edited", base: "dev" },
  },
  {
    tool: "github.mark-ready",
    args: { number: 8 },
    success: 200,
    before: [PULL],
    receipt: {
      data: { markPullRequestReadyForReview: { pullRequest: { id: "PR_8", isDraft: false } } },
    },
    after: [{ ...PULL, draft: false }],
    method: "POST",
    path: "/graphql",
  },
  {
    tool: "github.request-reviewers",
    args: { number: 8, reviewers: ["developer"], teamReviewers: ["platform"] },
    success: 201,
    receipt: PULL,
    after: [
      {
        ...PULL,
        requested_reviewers: [{ login: "developer" }],
        requested_teams: [{ slug: "platform" }],
      },
    ],
    method: "POST",
    path: "/repositories/17/pulls/8/requested_reviewers",
    body: { reviewers: ["developer"], team_reviewers: ["platform"] },
  },
  {
    tool: "github.remove-reviewers",
    args: { number: 8, reviewers: ["developer"] },
    success: 200,
    receipt: PULL,
    after: [{ ...PULL, requested_reviewers: [], requested_teams: [] }],
    method: "DELETE",
    path: "/repositories/17/pulls/8/requested_reviewers",
    body: { reviewers: ["developer"] },
  },
  {
    tool: "github.create-branch",
    args: { branch: "team/one", commit: SHA },
    success: 201,
    receipt: {},
    after: [{ ref: "refs/heads/team/one", object: { sha: SHA } }],
    method: "POST",
    path: "/repositories/17/git/refs",
    body: { ref: "refs/heads/team/one", sha: SHA },
  },
  {
    tool: "github.delete-branch",
    args: { branch: "team/one" },
    success: 204,
    receipt: undefined,
    after: [[{ ref: "refs/heads/team/one-more" }]],
    method: "DELETE",
    path: "/repositories/17/git/refs/heads/team/one",
  },
  {
    tool: "github.resolve-thread",
    args: { number: 8, threadId: THREAD_ID },
    success: 200,
    before: [IDENTITY, threads(false)],
    receipt: { data: { resolveReviewThread: { thread: { id: THREAD_ID, isResolved: true } } } },
    after: [IDENTITY, threads(true)],
    method: "POST",
    path: "/graphql",
  },
  {
    tool: "github.reopen-thread",
    args: { number: 8, threadId: THREAD_ID },
    success: 200,
    before: [IDENTITY, threads(true)],
    receipt: { data: { unresolveReviewThread: { thread: { id: THREAD_ID, isResolved: false } } } },
    after: [IDENTITY, threads(false)],
    method: "POST",
    path: "/graphql",
  },
];

describe("GitHub native effect and independent readback", () => {
  it.each([true, false])(
    "verifies the resource of a comment after a repository rename: %s",
    async (matches) => {
      const ports = fixture();
      const moved = "https://api.github.com/repos/fixture/renamed/issues/7";
      ports.write.mockResolvedValue(response(COMMENT, 201));
      ports.read
        .mockResolvedValueOnce(response({ ...COMMENT, issue_url: moved }))
        .mockResolvedValueOnce(response({ ...ISSUE, url: matches ? moved : COMMENT.issue_url }));
      const result = await executeGitHubMutation(
        "github.comment-issue",
        { number: 7, body: COMMENT.body },
        binding,
        ports,
      );
      expect(result.outcome).toBe(matches ? "completed" : "refused");
      expect(ports.read).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: "/repositories/17/issues/7" }),
      );
      expect(ports.write).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    ["line endings", "A  \r\nB\r\n", "A  \nB\n", true],
    ["lost Markdown hard break", "A  \nB", "A\nB", false],
    ["lost final newline", "A\n", "A", false],
    ["Unicode sequence", "Caf" + "e\u0301 🧑‍💻", "Cafe\u0301 🧑‍💻", true],
    ["different code points", "Cafe\u0301", "Café", false],
    ["empty native issue body", "", null, true],
    ["missing body", "", undefined, false],
    ["full body", "x".repeat(65_536), "x".repeat(65_536), true],
    ["changed end of full body", "x".repeat(65_536), "x".repeat(65_535) + "y", false],
  ] as const)("verifies issue body fidelity for %s", async (_case, expected, actual, matches) => {
    const ports = fixture();
    ports.write.mockResolvedValue(response(ISSUE, 200));
    ports.read.mockResolvedValue(response({ ...ISSUE, body: actual }));
    const result = await executeGitHubMutation(
      "github.update-issue",
      { number: 7, body: expected },
      binding,
      ports,
    );
    expect(result.outcome).toBe(matches ? "completed" : "refused");
    expect(ports.write).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["  Fix login\n", "Fix login", true],
    ["Fix  login", "Fix login", false],
    ["Cafe\u0301", "Café", false],
    ["Title", undefined, false],
  ] as const)(
    "verifies only the outer whitespace of a native title",
    async (title, actual, matches) => {
      const ports = fixture();
      ports.write.mockResolvedValue(response(ISSUE, 200));
      ports.read.mockResolvedValue(response({ ...ISSUE, title: actual }));
      const result = await executeGitHubMutation(
        "github.update-issue",
        { number: 7, title },
        binding,
        ports,
      );
      expect(result.outcome).toBe(matches ? "completed" : "refused");
      expect(ports.write).toHaveBeenCalledOnce();
    },
  );

  it("verifies a comment after CRLF conversion with its exact Unicode and hard break", async () => {
    const ports = fixture();
    const text = "Cafe\u0301  \r\n👩‍🔬\r\n";
    ports.write.mockResolvedValue(response(COMMENT, 201));
    ports.read.mockResolvedValue(response({ ...COMMENT, body: "Cafe\u0301  \n👩‍🔬\n" }));
    const result = await executeGitHubMutation(
      "github.comment-issue",
      { number: 7, body: text },
      binding,
      ports,
    );
    expect(result.outcome).toBe("completed");
  });
  it.each(CASES)("verifies $tool by reading its scoped target", async (c) => {
    const ports = fixture();
    const branch = await branchGuard(c, ports);
    for (const body of [...(c.before ?? []), ...c.after])
      ports.read.mockResolvedValueOnce(response(body));
    ports.write.mockResolvedValue(response(c.receipt, c.success));
    expect(
      await executeGitHubMutation(c.tool, c.args, binding, { ...ports, ...branch }),
    ).toMatchObject({
      outcome: "completed",
    });
    const call = ports.write.mock.calls[0]?.[0];
    if (!call) throw new Error("Missing GitHub write");
    const wire = gitHubReviewWriteWire(call);
    expect(wire).toMatchObject({ method: c.method, path: c.path });
    if (c.body !== undefined) expect(JSON.parse(wire?.body ?? "null")).toEqual(c.body);
    expect(ports.write).toHaveBeenCalledTimes(1);
    expect(ports.read).toHaveBeenCalledTimes(
      c.after.length +
        (c.before?.length ?? 0) +
        6 * Number(Object.hasOwn(branch, "approvedBranch")),
    );
  });
  it.each(CASES)(
    "treats a failed readback of $tool as uncertain without repeating it",
    async (c) => {
      const ports = fixture();
      const branch = await branchGuard(c, ports);
      for (const body of c.before ?? []) ports.read.mockResolvedValueOnce(response(body));
      ports.read.mockResolvedValue(response({}, 503));
      ports.write.mockResolvedValue(response(c.receipt, c.success));
      expect(await executeGitHubMutation(c.tool, c.args, binding, { ...ports, ...branch })).toEqual(
        {
          outcome: "refused",
          reason: "outcome-unknown",
        },
      );
      expect(ports.write).toHaveBeenCalledTimes(1);
    },
  );
  it.each(CASES)("refuses $tool in another repository before reading or writing", async (c) => {
    const ports = fixture();
    expect(
      await executeGitHubMutation(
        c.tool,
        { ...c.args, repository: "fixture/other" },
        binding,
        ports,
      ),
    ).toMatchObject({ reason: "repository-outside-scope" });
    expect(ports.write).not.toHaveBeenCalled();
    expect(ports.read).not.toHaveBeenCalled();
  });
  it("allows an explicitly approved Chat resolution of a scoped one-comment thread", async () => {
    const ports = fixture();
    for (const body of [IDENTITY, threads(false, 1), IDENTITY, threads(true, 1)])
      ports.read.mockResolvedValueOnce(response(body));
    ports.write.mockResolvedValue(
      response({ data: { resolveReviewThread: { thread: { id: THREAD_ID, isResolved: true } } } }),
    );
    const result = await executeGitHubMutation(
      "github.resolve-thread",
      { number: 8, threadId: THREAD_ID },
      binding,
      ports,
    );
    expect(result.outcome).toBe("completed");
    expect(ports.write).toHaveBeenCalledOnce();
  });

  it.each([
    { result: threads(false, 1), requireThreadReply: true },
    { result: threads(false, 2, "different"), requireThreadReply: false },
  ])(
    "refuses an unanswered Coding thread or a foreign Chat thread without dispatch",
    async ({ result, requireThreadReply }) => {
      const ports = fixture();
      ports.read.mockResolvedValueOnce(response(IDENTITY)).mockResolvedValueOnce(response(result));
      expect(
        await executeGitHubMutation(
          "github.resolve-thread",
          { number: 8, threadId: THREAD_ID },
          binding,
          { ...ports, requireThreadReply },
        ),
      ).toMatchObject({ outcome: "refused" });
      expect(ports.write).not.toHaveBeenCalled();
    },
  );

  it.each(["preflight", "readback"] as const)(
    "bounds native thread %s even with fresh cursors",
    async (phase) => {
      const ports = fixture();
      if (phase === "readback") {
        ports.read
          .mockResolvedValueOnce(response(IDENTITY))
          .mockResolvedValueOnce(response(threads(false)));
        ports.write.mockResolvedValue(
          response({
            data: { resolveReviewThread: { thread: { id: THREAD_ID, isResolved: true } } },
          }),
        );
      }
      ports.read.mockResolvedValueOnce(response(IDENTITY));
      for (let page = 1; page <= 11; page++) {
        ports.read.mockResolvedValueOnce(response(threadPage(page, 1)));
      }
      const result = await executeGitHubMutation(
        "github.resolve-thread",
        { number: 8, threadId: THREAD_ID },
        binding,
        ports,
      );
      expect(result).toEqual({
        outcome: "refused",
        reason: phase === "preflight" ? "page-limit" : "outcome-unknown",
      });
      expect(ports.read).toHaveBeenCalledTimes(phase === "preflight" ? 11 : 13);
      expect(ports.write).toHaveBeenCalledTimes(phase === "preflight" ? 0 : 1);
    },
  );

  it.each([0, 41])("rejects a malformed %s-row thread page before dispatch", async (count) => {
    const ports = fixture();
    ports.read
      .mockResolvedValueOnce(response(IDENTITY))
      .mockResolvedValueOnce(response(threadPage(1, count)));
    const result = await executeGitHubMutation(
      "github.resolve-thread",
      { number: 8, threadId: THREAD_ID },
      binding,
      ports,
    );
    expect(result).toEqual({ outcome: "refused", reason: "github-response-unavailable" });
    expect(ports.read).toHaveBeenCalledTimes(2);
    expect(ports.write).not.toHaveBeenCalled();
  });

  it.each(["../private", "refs/tags/example", "owner:other", "HEAD"])(
    "refuses an invalid branch target %s",
    async (branch) => {
      const ports = fixture();
      expect(
        await executeGitHubMutation("github.delete-branch", { branch }, binding, ports),
      ).toMatchObject({ reason: "invalid-arguments" });
      expect(ports.write).not.toHaveBeenCalled();
    },
  );
});

it.each([
  [
    "a write GitHub answered",
    response({ message: "Refused", documentation_url: "https://docs.github.com/rest" }, 403),
    "access-forbidden",
  ],
  [
    "a write that was never sent",
    { kind: "transport-failure", reason: "unreachable", notDispatched: true },
    "unreachable",
  ],
] as const)("names why the repository refuses %s", async (_name, answer, reason) => {
  const ports = fixture();
  ports.write.mockResolvedValue(answer);
  const result = await executeGitHubMutation("github.create-issue", { title: "T" }, binding, ports);
  expect(result).toMatchObject({ outcome: "refused", reason });
});
