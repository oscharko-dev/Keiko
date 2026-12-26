import { describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { checkProperty, type Random } from "../../../tests/support/property-testing.js";
import {
  GitHubConnectionStorageError,
  githubConnectionEndpoints,
  githubTargetFailure,
} from "@oscharko-dev/keiko-connectors";
import {
  GITHUB_BRANCH_DELETION_QUERY,
  GITHUB_MERGE_READINESS_QUERY,
  githubDeliveryObservationRequest,
  githubOperationRequest,
  githubReadOperations,
  githubReviewThreadAnchorOperation,
  type GitHubOperationRequest,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  requestGatewayGitHubRead,
  requestGatewayGitHubWrite,
  verifyGatewayGitHubConnection,
  type GitHubGatewayHttpOptions,
} from "./githubHttpProbe.js";

const TOKEN = "synthetic-connection-token-only";
const gatewayLog = (): { write: () => void } => ({ write: () => undefined });

it("records a body-free release to GitHub only after the credential floor admits the write", async () => {
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (endpoints === undefined) throw new Error("Missing GitHub target");
  const write = vi.fn<ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"]>();
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ id: 1 })));
  const options: GitHubGatewayHttpOptions = {
    fetchImpl,
    gatewayLog: () => ({ write }),
    resolveToken: () => TOKEN,
  };
  const target = { endpoints, addressClass: "public" } as const;
  const draft = { kind: "reply-review-comment", repositoryId: 8, number: 2, comment: 44 } as const;
  await expect(
    requestGatewayGitHubWrite(options, target, { ...draft, body: TOKEN }),
  ).resolves.toMatchObject({
    notDispatched: true,
  });
  expect(write.mock.calls.some(([event]) => event.op === "github.transport.write")).toBe(false);
  const body = "Synthetic reply";
  await expect(
    requestGatewayGitHubWrite(options, target, { ...draft, body }),
  ).resolves.toMatchObject({
    kind: "response",
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const event = write.mock.calls.find(([entry]) => entry.op === "github.transport.write")?.[0];
  if (event === undefined) throw new Error("Write dispatch was not recorded");
  const line = formatActivityLogProofLine(event);
  expect(expectActivityLogProof("github.transport.write.body-free", line)).toMatchObject({
    phase: "dispatch",
  });
  expect(line).not.toContain(body);
  expect(line).not.toContain(TOKEN);
});

it.each(["before", "after"] as const)(
  "distinguishes cancellation %s a GitHub write can dispatch",
  async (timing) => {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new Error("Missing fixture target");
    const controller = new AbortController();
    const cancellation = new DOMException("Test stopped the request.", "AbortError");
    const resolveToken = vi.fn(() => TOKEN);
    const fetchImpl = vi.fn<typeof fetch>(() => {
      controller.abort(cancellation);
      return Promise.reject(cancellation);
    });
    const write = vi.fn<ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"]>();
    const pending = requestGatewayGitHubWrite(
      { fetchImpl, resolveToken, signal: controller.signal, gatewayLog: () => ({ write }) },
      { endpoints, addressClass: "public" },
      { kind: "reply-review-comment", repositoryId: 8, number: 2, comment: 44, body: "Fixture" },
    );
    if (timing === "before") {
      queueMicrotask(() => {
        controller.abort(cancellation);
      });
      await expect(pending).resolves.toEqual({ kind: "cancelled", notDispatched: true });
      expect(resolveToken).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(write.mock.calls.some(([event]) => event.op === "github.transport.write")).toBe(false);
    } else {
      await expect(pending).rejects.toBe(cancellation);
      expect(resolveToken).toHaveBeenCalledOnce();
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(write.mock.calls.some(([event]) => event.op === "github.transport.write")).toBe(true);
    }
  },
);

it("distinguishes the connector's deadline from an ordinary failed read", async () => {
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (endpoints === undefined) throw new Error("Missing GitHub target");
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const write = vi.fn<ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"]>();
  const fetchImpl = vi.fn<typeof fetch>(() => {
    const elapsed = new DOMException("Synthetic GitHub deadline", "TimeoutError");
    deadline.abort(elapsed);
    return Promise.reject(elapsed);
  });
  try {
    await expect(
      requestGatewayGitHubRead(
        { fetchImpl, gatewayLog: () => ({ write }), resolveToken: () => TOKEN },
        { endpoints, addressClass: "public" },
        {
          kind: "rest",
          path: "/repositories/8/issues/2",
          accept: "json",
          query: new URLSearchParams(),
        },
      ),
    ).resolves.toMatchObject({ kind: "transport-failure", reason: "unreachable", timedOut: true });
    const event = write.mock.calls.find(([entry]) => entry.op === "github.transport.failed")?.[0];
    if (event === undefined) throw new Error("Transport failure was not recorded");
    expect(
      expectActivityLogProof(
        "github.transport.failed.body-free",
        formatActivityLogProofLine(event),
      ),
    ).toMatchObject({
      phase: "read",
      reason: "unreachable",
      timedOut: true,
    });
  } finally {
    timeout.mockRestore();
  }
});

describe("GitHub connector connection over governed HTTP", () => {
  it.each([403, 429])(
    "preserves code search quota headers without a second HTTP call after %d",
    async (status) => {
      const endpoints = githubConnectionEndpoints("https://github.com");
      if (!endpoints) throw new Error("Missing GitHub target");
      const headers = {
        "retry-after": "11",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "100",
      };
      const fetchImpl = vi.fn<typeof fetch>(() =>
        Promise.resolve(Response.json({ message: "quota" }, { status, headers })),
      );
      const result = await requestGatewayGitHubRead(
        { fetchImpl, gatewayLog, resolveToken: () => TOKEN },
        { endpoints, addressClass: "public" },
        {
          kind: "rest",
          path: "/search/code",
          accept: "json",
          query: new URLSearchParams({ q: '"phrase" repo:fixture/allowed' }),
        },
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(result.kind).toBe("response");
      if (result.kind === "response") {
        expect(result.status).toBe(status);
        expect(result.headers.get("retry-after")).toBe("11");
        expect(result.headers.get("x-ratelimit-reset")).toBe("100");
      }
    },
  );

  it("proves a changed address class prevented the write before credentials were acquired", async () => {
    const endpoints = githubConnectionEndpoints("https://127.0.0.1");
    if (endpoints === undefined) throw new Error("Missing fixture target");
    const resolveToken = vi.fn(() => TOKEN);
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      requestGatewayGitHubWrite(
        { fetchImpl, gatewayLog, resolveToken },
        { endpoints, addressClass: "public" },
        { kind: "reply-review-comment", repositoryId: 8, number: 2, comment: 44, body: "Fixture" },
      ),
    ).resolves.toMatchObject({ kind: "transport-failure", notDispatched: true });
    expect(resolveToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("leaves a transport failure after a possible write dispatch unverified", async () => {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new Error("Missing fixture target");
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.reject(new Error("Synthetic lost reply")));
    await expect(
      requestGatewayGitHubWrite(
        { fetchImpl, gatewayLog, resolveToken: () => TOKEN },
        { endpoints, addressClass: "public" },
        { kind: "reply-review-comment", repositoryId: 8, number: 2, comment: 44, body: "Fixture" },
      ),
    ).resolves.toEqual({ kind: "transport-failure", reason: "unreachable" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("keeps a locally invalid credential distinguishable from a native 401", async () => {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new Error("Missing fixture target");
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      requestGatewayGitHubWrite(
        { fetchImpl, gatewayLog, resolveToken: () => "not a valid credential" },
        { endpoints, addressClass: "public" },
        { kind: "reply-review-comment", repositoryId: 8, number: 2, comment: 44, body: "Fixture" },
      ),
    ).resolves.toMatchObject({ kind: "response", status: 401, notDispatched: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps the local storage fault and non-dispatch proof when credential materialization fails", async () => {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new Error("Missing fixture target");
    const fault = new GitHubConnectionStorageError("read", "permission-denied", new Error(TOKEN));
    const fetchImpl = vi.fn<typeof fetch>();
    const write = vi.fn<ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"]>();
    await expect(
      requestGatewayGitHubWrite(
        {
          fetchImpl,
          gatewayLog: () => ({ write }),
          resolveToken: () => {
            throw fault;
          },
        },
        { endpoints, addressClass: "public" },
        { kind: "reply-review-comment", repositoryId: 8, number: 2, comment: 44, body: "Fixture" },
      ),
    ).resolves.toEqual({ kind: "storage-unavailable", error: fault, notDispatched: true });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(write.mock.calls.some(([event]) => event.op === "github.transport.write")).toBe(false);
  });

  it("reports a byte-truncated review comment page and preserves a smaller native page", async () => {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new Error("Missing fixture target");
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = input instanceof Request ? input.url : input;
      const size = Number(new URL(url).searchParams.get("per_page"));
      const comments = Array.from({ length: size }, (_, index) => ({
        id: index + 1,
        body: "Review evidence ".repeat(730),
      }));
      return Promise.resolve(Response.json(comments));
    });
    const transport = { fetchImpl, gatewayLog, resolveToken: (): string => TOKEN };
    const target = { endpoints, addressClass: "public" } as const;
    const page = (size: string): ReturnType<typeof requestGatewayGitHubRead> =>
      requestGatewayGitHubRead(transport, target, {
        kind: "rest",
        path: "/repositories/8/pulls/2/reviews/42/comments",
        accept: "json",
        query: new URLSearchParams({ per_page: size, page: "1" }),
      });
    await expect(page("100")).resolves.toMatchObject({ kind: "response", truncated: true });
    const small = await page("50");
    expect(small).toMatchObject({ kind: "response", truncated: false });
    if (small.kind !== "response") throw new Error("Expected a complete native page");
    expect(small.body).toHaveLength(50);
  });

  it("sends only the registered readback document through the GraphQL transport", async () => {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new Error("Missing GitHub target");
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({})));
    const resolveToken = vi.fn(() => TOKEN);
    const options = { fetchImpl, gatewayLog, resolveToken };
    const target = { endpoints, addressClass: "public" } as const;
    const variables = { repository: "fixture-node", number: 2, last: 50, cursor: null };
    const operation = { kind: "review-thread-anchors", variables } as const;

    await expect(
      requestGatewayGitHubRead(options, target, { ...operation, contractDigest: "0".repeat(64) }),
    ).resolves.toMatchObject({ reason: "target-refused" });
    expect(resolveToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    const { contractDigest, document } = githubReviewThreadAnchorOperation;
    await expect(
      requestGatewayGitHubRead(options, target, { ...operation, contractDigest }),
    ).resolves.toMatchObject({ kind: "response" });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      endpoints.graphqlUrl,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ query: document, variables }),
      }),
    );
  });

  it("refuses a stale read before dispatch without inventing a GitHub 401", async () => {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new Error("Missing fixture target");
    const fetchImpl = vi.fn<typeof fetch>();
    const write = vi.fn<ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"]>();
    await expect(
      requestGatewayGitHubRead(
        { fetchImpl, gatewayLog: () => ({ write }), resolveToken: () => undefined },
        { endpoints, addressClass: "public" },
        {
          kind: "rest",
          path: "/repos/fixture/source/pulls",
          accept: "json",
          query: new URLSearchParams(),
        },
      ),
    ).resolves.toEqual({ kind: "stale-connection" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(write.mock.calls.some(([line]) => line.op === "github.transport.failed")).toBe(false);
  });

  it("propagates a mid-probe client abort without logging an unreachable host", async () => {
    const request = new AbortController();
    const cancellation = new DOMException("The operation was aborted.", "AbortError");
    const write = vi.fn<ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"]>();
    const fetchImpl = vi.fn<typeof fetch>(() => {
      request.abort(cancellation);
      return Promise.reject(cancellation);
    });
    await expect(
      verifyGatewayGitHubConnection({
        baseUrl: "https://github.com",
        gatewayLog: () => ({ write }),
        resolveToken: () => TOKEN,
        fetchImpl,
        signal: request.signal,
      }),
    ).rejects.toBe(cancellation);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(write.mock.calls.some(([line]) => line.op === "github.transport.failed")).toBe(false);
  });

  it("propagates a local storage fault before sending a GitHub verification request", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const write = vi.fn<ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"]>();
    const fault = new GitHubConnectionStorageError("read", "permission-denied", new Error(TOKEN));
    await expect(
      verifyGatewayGitHubConnection({
        baseUrl: "https://github.com",
        fetchImpl,
        gatewayLog: () => ({ write }),
        resolveToken: () => {
          throw fault;
        },
      }),
    ).rejects.toBe(fault);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(write.mock.calls.some(([line]) => line.op === "github.transport.failed")).toBe(false);
  });

  it("correlates a transport exception using only a closed failure reason", async () => {
    const write = vi.fn<ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"]>();
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.reject(new Error(TOKEN)));
    const result = await verifyGatewayGitHubConnection({
      baseUrl: "https://github.com",
      correlationId: "github-transport-fixture",
      gatewayLog: () => ({ write }),
      resolveToken: () => TOKEN,
      fetchImpl,
    });
    expect(result).toEqual({ status: "failed", reason: "unreachable" });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const failure = write.mock.calls.find(([event]) => event.op === "github.transport.failed")?.[0];
    if (failure === undefined) throw new Error("GitHub transport failure was not recorded");
    expect(failure.correlationId).toBe("github-transport-fixture");
    const line = formatActivityLogProofLine(failure);
    expect(expectActivityLogProof("github.transport.failed.body-free", line)).toMatchObject({
      phase: "verify",
      reason: "unreachable",
    });
    expect(line).not.toContain(TOKEN);
    expect(line).not.toContain("api.github.com");
  });

  it("uses the mapped hosted API, Bearer custody, and the pinned API version", async () => {
    const fetchImpl = vi.fn((_url: unknown, _options: RequestInit | undefined) =>
      Promise.resolve(Response.json({ id: 101, login: "fixture" })),
    );
    const resolveToken = vi.fn(() => TOKEN);
    await expect(
      verifyGatewayGitHubConnection({
        baseUrl: "https://github.com",
        gatewayLog,
        resolveToken,
        fetchImpl,
      }),
    ).resolves.toMatchObject({
      status: "verified",
      target: { addressClass: "public", endpoints: { restUrl: "https://api.github.com" } },
      permissions: { state: "not-yet-verified" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const call = fetchImpl.mock.calls[0];
    expect(call?.[0]).toBe("https://api.github.com/user");
    const headers = new Headers(call?.[1]?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("user-agent")).toBe("Keiko-GitHub-Connector");
    expect(headers.get("x-github-api-version")).toBe("2022-11-28");
    expect(resolveToken).toHaveBeenCalledTimes(1);
  });

  it.each(["https://127.0.0.1:1983", "https://169.254.169.254", "https://[::1]:1983"])(
    "refuses %s before it obtains a token or dispatches",
    async (baseUrl) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const resolveToken = vi.fn(() => TOKEN);
      await expect(
        verifyGatewayGitHubConnection({ baseUrl, gatewayLog, resolveToken, fetchImpl }),
      ).resolves.toEqual({ status: "failed", reason: "target-refused" });
      expect(resolveToken).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("never follows a redirect or returns its target", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://other.invalid/private" } }),
      ),
    );
    const result = await verifyGatewayGitHubConnection({
      baseUrl: "https://github.com",
      resolveToken: () => TOKEN,
      gatewayLog,
      fetchImpl,
    });
    expect(result).toEqual({ status: "failed", reason: "redirect-refused" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("projects Enterprise Server without sending its token to the version probe", async () => {
    const fetchImpl = vi.fn((url: unknown, _options: RequestInit | undefined) =>
      Promise.resolve(
        url === "https://192.168.10.2/forge/api/v3/meta"
          ? Response.json({ installed_version: "3.23.1" })
          : Response.json({ id: 101, login: "fixture" }),
      ),
    );
    await expect(
      verifyGatewayGitHubConnection({
        baseUrl: "https://192.168.10.2/forge",
        resolveToken: () => TOKEN,
        gatewayLog,
        fetchImpl,
      }),
    ).resolves.toMatchObject({
      status: "verified",
      target: { addressClass: "private" },
      serverVersion: "3.23.1",
    });
    expect(
      fetchImpl.mock.calls.map(([url, request]) => [
        url,
        new Headers(request?.headers).get("authorization"),
      ]),
    ).toEqual([
      ["https://192.168.10.2/forge/api/v3/meta", null],
      ["https://192.168.10.2/forge/api/v3/user", `Bearer ${TOKEN}`],
    ]);
  });

  it("reads the release of a private-mode Enterprise Server in the customer network with the token", async () => {
    // Private mode answers anonymous API requests with 401; a single-label internal host name.
    const fetchImpl = vi.fn((url: unknown, request: RequestInit | undefined) => {
      const signedIn = new Headers(request?.headers).get("authorization") !== null;
      if (url === "https://10.20.30.40/api/v3/meta")
        return Promise.resolve(
          signedIn
            ? Response.json({ installed_version: "3.22.0" })
            : Response.json({ message: "Must authenticate to access this API." }, { status: 401 }),
        );
      return Promise.resolve(Response.json({ id: 101, login: "fixture" }));
    });
    await expect(
      verifyGatewayGitHubConnection({
        baseUrl: "https://10.20.30.40",
        resolveToken: () => TOKEN,
        gatewayLog,
        fetchImpl,
      }),
    ).resolves.toMatchObject({
      status: "verified",
      target: { addressClass: "private" },
      serverVersion: "3.22.0",
    });
    expect(
      fetchImpl.mock.calls.map(([url, request]) => [
        url,
        new Headers(request?.headers).get("authorization"),
      ]),
    ).toEqual([
      ["https://10.20.30.40/api/v3/meta", null],
      ["https://10.20.30.40/api/v3/meta", `Bearer ${TOKEN}`],
      ["https://10.20.30.40/api/v3/user", `Bearer ${TOKEN}`],
    ]);
  });

  it("pins data-resident Enterprise Cloud to its public API host and refuses a foreign redirect", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 101, login: "fixture" }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://different-tenant.ghe.com/private" },
        }),
      );
    const options = {
      baseUrl: "https://enterprise-fixture.ghe.com",
      gatewayLog,
      resolveToken: (): string => TOKEN,
      fetchImpl,
    };
    await expect(verifyGatewayGitHubConnection(options)).resolves.toMatchObject({
      status: "verified",
      target: {
        addressClass: "public",
        endpoints: {
          deployment: "enterprise-cloud",
          restUrl: "https://api.enterprise-fixture.ghe.com",
        },
      },
    });
    await expect(verifyGatewayGitHubConnection(options)).resolves.toEqual({
      status: "failed",
      reason: "redirect-refused",
    });
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.redirect])).toEqual([
      ["https://api.enterprise-fixture.ghe.com/user", "manual"],
      ["https://api.enterprise-fixture.ghe.com/user", "manual"],
    ]);
  });

  it("rejects a credential reflected as an otherwise plausible account name", async () => {
    const result = await verifyGatewayGitHubConnection({
      baseUrl: "https://github.com",
      resolveToken: () => TOKEN,
      gatewayLog,
      fetchImpl: () => Promise.resolve(Response.json({ id: 101, login: TOKEN })),
    });
    expect(result).toEqual({ status: "failed", reason: "credential-reflected" });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("denies a changed persisted address class before obtaining the saved credential", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const resolveToken = vi.fn(() => TOKEN);
    await expect(
      verifyGatewayGitHubConnection({
        baseUrl: "https://192.168.10.2/forge",
        expectedAddressClass: "public",
        fetchImpl,
        gatewayLog,
        resolveToken,
      }),
    ).resolves.toEqual({ status: "failed", reason: "target-refused" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resolveToken).not.toHaveBeenCalled();
  });
});

describe("typed GitHub everyday transport", () => {
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (!endpoints) throw new Error("Missing GitHub target");
  const target = { endpoints, addressClass: "public" } as const;
  const options: GitHubGatewayHttpOptions = { gatewayLog, resolveToken: () => TOKEN };

  it.each([
    {
      kind: "merge-readiness",
      variables: { repository: "R_8", number: 3, cursor: null },
      document: GITHUB_MERGE_READINESS_QUERY,
    },
    {
      kind: "branch-deletion",
      variables: {
        repository: "R_8",
        branch: "team/one",
        ref: "refs/heads/team/one",
        cursor: "second",
      },
      document: GITHUB_BRANCH_DELETION_QUERY,
    },
  ] as const)(
    "uses the immutable $kind document on the verified GraphQL endpoint",
    async ({ document, ...query }) => {
      const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ data: {} })));
      await requestGatewayGitHubRead({ ...options, fetchImpl }, target, query);
      expect(fetchImpl).toHaveBeenCalledWith(
        endpoints.graphqlUrl,
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ query: document, variables: query.variables }),
        }),
      );
    },
  );

  it.each([
    ["/repositories/8/pulls/999", 404, "github-target-not-found"],
    ["/repositories/8/issues/999", 410, "github-target-not-found"],
    ["/repositories/8/contents/missing.txt", 451, "github-target-not-found"],
    ["/repositories/8", 404, "repository-unavailable"],
    ["/repos/team/gone", 404, "repository-unavailable"],
    ["/repos/team/gone/pulls", 404, "repository-unavailable"],
    ["/repositories/8/pulls/999", 401, "invalid-or-expired-token"],
    ["/repositories/8/pulls/999", 503, "github-unavailable"],
  ])(
    "tells a missing target from an unreachable repository: %s, %i",
    async (path, status, reason) => {
      const fetchImpl = vi.fn<typeof fetch>(() =>
        Promise.resolve(Response.json({ message: "Synthetic" }, { status })),
      );
      const result = await requestGatewayGitHubRead({ ...options, fetchImpl }, target, {
        kind: "rest",
        accept: "json",
        path,
        query: new URLSearchParams(),
      });
      if (result.kind === "stale-connection") throw new Error("Expected a GitHub response");
      expect(githubTargetFailure(result)?.reason).toBe(reason);
    },
  );

  const REPOSITORY = { id: 8, owner: "team", name: "one" };
  const SHA = "a".repeat(40);
  const notFound = (): Promise<Response> =>
    Promise.resolve(Response.json({ message: "Synthetic" }, { status: 404 }));
  async function missedRead(request: GitHubOperationRequest | undefined): Promise<unknown> {
    if (request === undefined) throw new Error("Expected a GitHub request");
    const fetchImpl = vi.fn<typeof fetch>(notFound);
    const result = await requestGatewayGitHubRead({ ...options, fetchImpl }, target, request);
    if (result.kind === "stale-connection") throw new Error("Expected a GitHub response");
    return githubTargetFailure(result)?.reason;
  }

  // The requests come from the production encoder, so a changed route is judged as it is sent.
  it.each([
    ["github.pull-requests", { state: "open", page: 2 }, "repository-unavailable"],
    ["github.branches", {}, "repository-unavailable"],
    ["github.releases", {}, "repository-unavailable"],
    ["github.commits", {}, "repository-unavailable"],
    ["github.release-notes", { tag: "v1.0.0" }, "repository-unavailable"],
    ["github.commits", { commit: SHA }, "github-target-not-found"],
    ["github.content", { commit: SHA }, "github-target-not-found"],
    ["github.content", { commit: SHA, path: "docs/a.md" }, "github-target-not-found"],
    ["github.compare", { base: SHA, head: SHA }, "github-target-not-found"],
    ["github.check-runs", { commit: SHA }, "github-target-not-found"],
    ["github.commit-status", { commit: SHA }, "github-target-not-found"],
    ["github.pull-request-files", { number: 9 }, "github-target-not-found"],
    ["github.issue-comments", { number: 9 }, "github-target-not-found"],
    ["github.release", { releaseId: 9 }, "github-target-not-found"],
    ["github.release-by-tag", { tag: "v9" }, "github-target-not-found"],
  ] as const)("judges a 404 for %s %o by what it named", async (name, args, reason) => {
    const operation = githubReadOperations().find(({ tool }) => tool === name);
    if (operation === undefined) throw new Error("Unknown GitHub read");
    await expect(missedRead(githubOperationRequest(operation, REPOSITORY, args))).resolves.toBe(
      reason,
    );
  });

  it.each([
    ["workflow-runs", "repository-unavailable"],
    ["branch-rules", "github-target-not-found"],
    ["branch", "github-target-not-found"],
  ] as const)("judges a 404 for the delivery view %s by what it named", async (view, reason) => {
    const request = githubDeliveryObservationRequest(REPOSITORY, {
      kind: "ci",
      repository: "team/one",
      view,
      pull: "9",
      head: SHA,
      branch: "team/one",
      page: 1,
    });
    await expect(missedRead(request)).resolves.toBe(reason);
  });

  it.each([
    ["/actions/jobs/9", "github-target-not-found"],
    ["/git/ref/heads/team/one", "github-target-not-found"],
    ["/check-runs/9", "github-target-not-found"],
    ["/contents/", "repository-unavailable"],
    ["/git/refs", "repository-unavailable"],
  ])("judges a 404 for %s by what it named", async (suffix, reason) => {
    const path = `/repositories/8${suffix}`;
    const query = new URLSearchParams({ filter: "/ref=x&sha=x" });
    await expect(missedRead({ kind: "rest", accept: "json", path, query })).resolves.toBe(reason);
  });

  it("judges any route by whether it names an item below its collection or a ref", async () => {
    const word = (random: Random): string => random.pick(["a", "v9", "9", "x.txt", "a%2Fb"]);
    await checkProperty({
      name: "a 404 is about the repository only where the route names no item",
      runs: 100,
      generate: (random) => {
        const collection = random.pick(["pulls", "issues", "branches", "actions/runs", "git/refs"]);
        const items = Array.from({ length: random.integer(0, 3) }, () => word(random));
        const ref = random.pick(["", "ref", "sha"]);
        return { collection, items, ref, noise: word(random) };
      },
      property: async ({ collection, items, ref, noise }) => {
        const query = new URLSearchParams({ filter: `/${noise}&ref=${noise}` });
        if (ref !== "") query.set(ref, noise);
        const path = ["/repositories/8", collection, ...items].join("/");
        const reason = await missedRead({ kind: "rest", accept: "json", path, query });
        const named = items.length > 0 || ref !== "";
        expect(reason).toBe(named ? "github-target-not-found" : "repository-unavailable");
      },
    });
  });

  it.each([
    ["github.comment-issue", { number: 999, body: "Synthetic" }, "github-target-not-found"],
    ["github.delete-branch", { branch: "team/one" }, "github-target-not-found"],
    ["github.create-issue", { title: "Synthetic" }, "repository-unavailable"],
    ["github.create-branch", { branch: "team/one", commit: SHA }, "repository-unavailable"],
    [
      "github.create-pull-request",
      { title: "Synthetic", head: "team/one", base: "main" },
      "repository-unavailable",
    ],
    ["github.create-release", { tag: "v1.0.0" }, "repository-unavailable"],
  ] as const)(
    "judges a 404 for the confirmed change %s by what it named",
    async (tool, args, reason) => {
      const fetchImpl = vi.fn<typeof fetch>(notFound);
      const result = await requestGatewayGitHubWrite({ ...options, fetchImpl }, target, {
        kind: "everyday",
        tool,
        repositoryId: 8,
        args,
      });
      if (result.kind !== "response") throw new Error("Expected a GitHub response");
      expect(githubTargetFailure(result)?.reason).toBe(reason);
    },
  );

  it("checks a bodyless branch deletion and does not retry if GitHub's response is lost", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.reject(new Error("Fixture transport failure")),
    );
    const request = {
      kind: "everyday",
      tool: "github.delete-branch",
      repositoryId: 8,
      args: { branch: "team/one" },
    } as const;
    const result = await requestGatewayGitHubWrite({ ...options, fetchImpl }, target, request);
    expect(result).toMatchObject({ kind: "transport-failure", reason: "unreachable" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      endpoints.restUrl + "/repositories/8/git/refs/heads/team/one",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("suppresses the connection credential even in a branch name or search phrase", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const refused = await requestGatewayGitHubWrite({ ...options, fetchImpl }, target, {
      kind: "everyday",
      tool: "github.delete-branch",
      repositoryId: 8,
      args: { branch: TOKEN },
    });
    expect(refused).toMatchObject({
      kind: "transport-failure",
      reason: "credential-reflected",
      notDispatched: true,
    });
    const result = await requestGatewayGitHubRead({ ...options, fetchImpl }, target, {
      kind: "rest",
      accept: "json",
      path: "/search/issues",
      query: new URLSearchParams({ q: TOKEN }),
    });
    expect(result).toMatchObject({ kind: "transport-failure", reason: "credential-reflected" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
