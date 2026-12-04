import { expect, it, vi } from "vitest";
import { createManagedMcpHost } from "@oscharko-dev/keiko-mcp";
import {
  requestGatewayGitHubRead,
  verifyGatewayGitHubConnection,
  type GitHubGatewayHttpOptions,
} from "@oscharko-dev/keiko-connector-runtime";
import {
  createGitHubReadProvider,
  createGitHubRepositoryScope,
  GITHUB_REVIEW_THREADS_QUERY,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";

const TOKEN = "synthetic-github-management-token";

function modelContext(): ManagedMcpInvocationContext {
  return {
    invocationId: "github-managed-read",
    correlationId: "github-managed-read",
    signal: new AbortController().signal,
    beforeEffect: (): boolean => true,
  };
}

it("admits a host-independent provider and executes only scoped, bound GitHub reads", async () => {
  const write = vi.fn<(event: unknown) => void>();
  const fetchImpl = vi.fn((url: unknown, _options: RequestInit | undefined) =>
    Promise.resolve(
      typeof url === "string" && url.endsWith("/user")
        ? Response.json({ id: 8, login: "synthetic-reviewer" })
        : Response.json({ id: 22, number: 12, title: "Synthetic pull request", state: "open" }),
    ),
  );
  const gateway = {
    baseUrl: "https://github.com",
    gatewayLog: (): ReturnType<GitHubGatewayHttpOptions["gatewayLog"]> => ({ write }),
    resolveToken: (): string => TOKEN,
    fetchImpl,
  };
  const verification = await verifyGatewayGitHubConnection(gateway);
  if (verification.status !== "verified") throw new TypeError("Invalid fixture connection");
  const binding = {
    endpoints: verification.target.endpoints,
    scope: createGitHubRepositoryScope([{ id: 7, owner: "fixture", name: "allowed" }], 7, 1),
    accountId: verification.account.id,
  };
  const provider = createGitHubReadProvider({
    binding: () => binding,
    request: (_binding, request, context) =>
      requestGatewayGitHubRead(
        { ...gateway, signal: context.signal },
        verification.target,
        request,
      ),
    maxTextBytes: () => 2048,
    activity: { recordRead: vi.fn() },
  });
  const host = createManagedMcpHost({ providers: [provider], log: { write } });
  try {
    await host.admit("github-managed-test");
    const result = await host.call("github.pull-request", { number: 12 }, modelContext());
    expect(result).toMatchObject({
      outcome: "succeeded",
      repository: "fixture/allowed",
      items: [{ number: 12, title: "Synthetic pull request" }],
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/user",
      "https://api.github.com/repositories/7/pulls/12",
    ]);
    expect(JSON.stringify(write.mock.calls)).not.toContain(TOKEN);
  } finally {
    await host.close();
  }
});

it("keeps the GraphQL document fixed and follows no advertised pagination URL", async () => {
  const target = {
    addressClass: "public" as const,
    endpoints: {
      deployment: "github-com" as const,
      webUrl: "https://github.com",
      restUrl: "https://api.github.com",
      graphqlUrl: "https://api.github.com/graphql",
    },
  };
  const fetchImpl = vi.fn((_url: unknown, _options: RequestInit | undefined) =>
    Promise.resolve(
      Response.json(
        { data: {} },
        {
          headers: { link: '<https://outside.invalid/request>; rel="next"' },
        },
      ),
    ),
  );
  const variables = { repository: "R_fixture", number: 9, first: 6, cursor: null };
  const result = await requestGatewayGitHubRead(
    { gatewayLog: () => ({ write: vi.fn() }), resolveToken: () => TOKEN, fetchImpl },
    target,
    { kind: "review-threads", variables },
  );
  expect(result).toMatchObject({ kind: "response", more: true });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const call = fetchImpl.mock.calls[0];
  expect(call?.[0]).toBe(target.endpoints.graphqlUrl);
  expect(call?.[1]?.method).toBe("POST");
  expect(call?.[1]?.body).toBe(JSON.stringify({ query: GITHUB_REVIEW_THREADS_QUERY, variables }));
});

it("keeps the review-thread query validated against the six official GitHub schemas", () => {
  // Source snapshots and revalidation steps are in docs/local-knowledge/github-api-coverage/README.md.
  expect(sha256Hex(GITHUB_REVIEW_THREADS_QUERY)).toBe(
    "8175f56f101dc1232ce14132394b76fbc7a10b9f15fa7e77e6bfd6272fc4d1f3",
  );
});

// The managed host validates a result against the operation's result schema. A projection that
// emits a field the schema does not name is rejected there, whatever its own tests say.
it("returns a comparison with its summary, commits and files through the managed host", async () => {
  const write = vi.fn<(event: unknown) => void>();
  const comparison = {
    status: "ahead",
    ahead_by: 2,
    behind_by: 0,
    total_commits: 2,
    commits: [{ sha: "c".repeat(40), commit: { message: "Synthetic commit" } }],
    files: [{ filename: "src/fixture.ts", status: "modified", additions: 1, deletions: 0 }],
  };
  const fetchImpl = vi.fn((url: unknown, _options: RequestInit | undefined) =>
    Promise.resolve(
      typeof url === "string" && url.endsWith("/user")
        ? Response.json({ id: 8, login: "synthetic-reviewer" })
        : Response.json(comparison),
    ),
  );
  const gateway = {
    baseUrl: "https://github.com",
    gatewayLog: (): ReturnType<GitHubGatewayHttpOptions["gatewayLog"]> => ({ write }),
    resolveToken: (): string => TOKEN,
    fetchImpl,
  };
  const verification = await verifyGatewayGitHubConnection(gateway);
  if (verification.status !== "verified") throw new TypeError("Invalid fixture connection");
  const binding = {
    endpoints: verification.target.endpoints,
    scope: createGitHubRepositoryScope([{ id: 7, owner: "fixture", name: "allowed" }], 7, 1),
    accountId: verification.account.id,
  };
  const provider = createGitHubReadProvider({
    binding: () => binding,
    request: (_binding, request, context) =>
      requestGatewayGitHubRead(
        { ...gateway, signal: context.signal },
        verification.target,
        request,
      ),
    maxTextBytes: () => 2048,
    activity: { recordRead: vi.fn() },
  });
  const host = createManagedMcpHost({ providers: [provider], log: { write } });
  try {
    await host.admit("github-managed-compare");
    const result = await host.call(
      "github.compare",
      { base: "b".repeat(40), head: "c".repeat(40) },
      modelContext(),
    );
    expect(result).toMatchObject({
      outcome: "succeeded",
      items: [
        { status: "ahead", aheadBy: 2, behindBy: 0, commitCount: 2 },
        { commit: "c".repeat(40) },
        { path: "src/fixture.ts", status: "modified" },
      ],
    });
  } finally {
    await host.close();
  }
});

const LIST_HEAD = "a".repeat(40);
const LIST_BASE = "c".repeat(40);

// The pull request's own read names its head and base; the file list links its rows at that head.
function listResponse(url: string): Response {
  if (!url.includes("/files"))
    return Response.json({ number: 12, head: { sha: LIST_HEAD }, base: { sha: LIST_BASE } });
  const file = {
    filename: "src/fixture.ts",
    status: "added",
    patch: "+fixture",
    contents_url: `https://api.github.com/repos/fixture/allowed/contents/src/fixture.ts?ref=${LIST_HEAD}`,
  };
  return Response.json([file], {
    headers: { link: '<https://api.github.com/next>; rel="next"' },
  });
}

// The same holds for the rule an incomplete result carries: the host must admit it.
it("returns an incomplete page with its rule through the managed host", async () => {
  const write = vi.fn<(event: unknown) => void>();
  const fetchImpl = vi.fn((url: unknown, _options: RequestInit | undefined) =>
    Promise.resolve(
      typeof url === "string" && url.endsWith("/user")
        ? Response.json({ id: 8, login: "synthetic-reviewer" })
        : listResponse(String(url)),
    ),
  );
  const gateway = {
    baseUrl: "https://github.com",
    gatewayLog: (): ReturnType<GitHubGatewayHttpOptions["gatewayLog"]> => ({ write }),
    resolveToken: (): string => TOKEN,
    fetchImpl,
  };
  const verification = await verifyGatewayGitHubConnection(gateway);
  if (verification.status !== "verified") throw new TypeError("Invalid fixture connection");
  const binding = {
    endpoints: verification.target.endpoints,
    scope: createGitHubRepositoryScope([{ id: 7, owner: "fixture", name: "allowed" }], 7, 1),
    accountId: verification.account.id,
  };
  const provider = createGitHubReadProvider({
    binding: () => binding,
    request: (_binding, request, context) =>
      requestGatewayGitHubRead(
        { ...gateway, signal: context.signal },
        verification.target,
        request,
      ),
    maxTextBytes: () => 2048,
    activity: { recordRead: vi.fn() },
  });
  const host = createManagedMcpHost({ providers: [provider], log: { write } });
  try {
    await host.admit("github-managed-incomplete");
    const result = await host.call("github.pull-request-files", { number: 12 }, modelContext());
    expect(result).toMatchObject({
      outcome: "succeeded",
      truncated: true,
      nextPage: 2,
      rule: expect.stringContaining("you read only this part") as unknown,
      revision: LIST_HEAD,
      baseRevision: LIST_BASE,
      items: [{ path: "src/fixture.ts" }],
    });
    expect(fetchImpl.mock.calls.map(([url]) => String(url).replace(/\?.*$/u, ""))).toEqual([
      "https://api.github.com/user",
      "https://api.github.com/repositories/7/pulls/12",
      "https://api.github.com/repositories/7/pulls/12/files",
      "https://api.github.com/repositories/7/pulls/12",
    ]);
  } finally {
    await host.close();
  }
});
