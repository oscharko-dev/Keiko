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
      "https://api.github.com/repos/fixture/allowed/pulls/12",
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
  const variables = { owner: "fixture", repository: "allowed", number: 9, first: 6, cursor: null };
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
    "ca69a5f9399297f9b2ce2b392a0d2b461823adf5ff5bca505384a95bd5790591",
  );
});
