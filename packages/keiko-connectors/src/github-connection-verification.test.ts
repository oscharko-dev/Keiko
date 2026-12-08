import { describe, expect, it, vi } from "vitest";
import {
  githubResponseFailure,
  verifyGitHubConnection,
  type GitHubProbeResponse,
} from "./github-connection-verification.js";
import { githubConnectionEndpoints } from "./github-connection-url.js";

function response(
  status: number,
  body: unknown = {},
  headers: Record<string, string> = {},
): GitHubProbeResponse {
  return { kind: "response", status, body, headers: new Headers(headers) };
}

function endpoints(url: string): NonNullable<ReturnType<typeof githubConnectionEndpoints>> {
  const resolved = githubConnectionEndpoints(url);
  if (resolved === undefined) throw new TypeError("Invalid fixture URL");
  return resolved;
}

describe("GitHub connection verification", () => {
  it("uses the authenticated GitHub identity and leaves fine-grained permissions unknown", async () => {
    const probe = vi.fn(() =>
      Promise.resolve(response(200, { id: 123, login: "synthetic-reviewer" })),
    );
    await expect(verifyGitHubConnection(endpoints("https://github.com"), probe)).resolves.toEqual({
      status: "verified",
      account: { id: 123, login: "synthetic-reviewer" },
      permissions: { state: "not-yet-verified" },
    });
    expect(probe.mock.calls).toEqual([["user"]]);
  });

  it("verifies the Enterprise Server version before interpreting token facts", async () => {
    const probe = vi.fn((path: "user" | "meta") =>
      Promise.resolve(
        path === "meta"
          ? response(200, { installed_version: "3.23.1" })
          : response(
              200,
              { id: 123, login: "synthetic-reviewer", ignored: "synthetic-private-value" },
              {
                "x-oauth-scopes": "repo, read:org",
                "github-authentication-token-expiration": "2030-01-02 03:04:05 UTC",
              },
            ),
      ),
    );
    const result = await verifyGitHubConnection(endpoints("https://forge.example.test"), probe);
    expect(result).toEqual({
      status: "verified",
      account: { id: 123, login: "synthetic-reviewer" },
      permissions: { state: "classic-scopes-observed", scopes: ["read:org", "repo"] },
      expiresAt: "2030-01-02T03:04:05.000Z",
      serverVersion: "3.23.1",
    });
    expect(probe.mock.calls).toEqual([["meta"], ["user"]]);
  });

  it("reports an empty classic scope header as observed and never turns it into a grant", async () => {
    const result = await verifyGitHubConnection(endpoints("https://example.ghe.com"), () =>
      Promise.resolve(response(200, { id: 123, login: "fixture" }, { "x-oauth-scopes": "" })),
    );
    expect(result).toMatchObject({
      status: "verified",
      permissions: { state: "classic-scopes-observed", scopes: [] },
    });
  });

  it.each(["3.20.0", "3.23.4", "3.24.0", "4.0.1"])(
    "admits Enterprise Server %s, the supported floor and every later release",
    async (version) => {
      const probe = vi.fn((path: "user" | "meta") =>
        Promise.resolve(
          path === "meta"
            ? response(200, { installed_version: version })
            : response(200, { id: 7, login: "synthetic-reviewer" }),
        ),
      );
      await expect(
        verifyGitHubConnection(endpoints("https://ghe.corp.example"), probe),
      ).resolves.toMatchObject({ status: "verified", serverVersion: version });
    },
  );

  it("reads the release with the token when the server is in private mode", async () => {
    // Private mode answers every anonymous request with 401.
    const probe = vi.fn((path: "user" | "meta", authenticated?: boolean) =>
      Promise.resolve(
        path === "user"
          ? response(200, { id: 7, login: "synthetic-reviewer" })
          : authenticated === true
            ? response(200, { installed_version: "3.21.2" })
            : response(401, { message: "Must authenticate to access this API." }),
      ),
    );
    await expect(
      verifyGitHubConnection(endpoints("https://ghe.corp.example"), probe),
    ).resolves.toMatchObject({ status: "verified", serverVersion: "3.21.2" });
    expect(probe.mock.calls).toEqual([["meta"], ["meta", true], ["user"]]);
  });

  it("names the token when the private-mode server refuses it for the release too", async () => {
    const probe = vi.fn((path: "user" | "meta") =>
      Promise.resolve(path === "meta" ? response(401) : response(200, { id: 7, login: "x" })),
    );
    await expect(
      verifyGitHubConnection(endpoints("https://ghe.corp.example"), probe),
    ).resolves.toEqual({ status: "failed", reason: "invalid-or-expired-token" });
    // The identity is never asked for with a token the server refused.
    expect(probe.mock.calls).toEqual([["meta"], ["meta", true]]);
  });

  it.each([
    ["3.19.99", "unsupported-enterprise-server"],
    ["2.22.1", "unsupported-enterprise-server"],
    [undefined, "not-github-api"],
  ] as const)("fails closed on Enterprise Server version %s", async (version, reason) => {
    const probe = vi.fn(() => Promise.resolve(response(200, { installed_version: version })));
    await expect(
      verifyGitHubConnection(endpoints("https://forge.example.test"), probe),
    ).resolves.toEqual({ status: "failed", reason });
    expect(probe.mock.calls).toEqual([["meta"]]);
  });

  it.each([null, {}, "html", { id: 0, login: "synthetic" }, { id: 8, login: "bad\nlogin" }])(
    "refuses a response without a safe GitHub identity",
    async (body) => {
      await expect(
        verifyGitHubConnection(endpoints("https://github.com"), () =>
          Promise.resolve(response(200, body)),
        ),
      ).resolves.toEqual({ status: "failed", reason: "not-github-api" });
    },
  );
});

describe("GitHub failure interpretation", () => {
  it.each([
    [401, {}, {}, { status: "failed", reason: "invalid-or-expired-token" }],
    [
      302,
      {},
      { location: "https://redirect.example.test" },
      { status: "failed", reason: "redirect-refused" },
    ],
    [
      403,
      {},
      { "x-github-sso": "required; url=https://example.test/secret" },
      { status: "failed", reason: "sso-authorization-required" },
    ],
    [
      403,
      {},
      { "x-accepted-github-permissions": "pull_requests=read, contents=read; checks=read" },
      {
        status: "failed",
        reason: "missing-permission",
        permissions: ["checks", "contents", "pull_requests"],
      },
    ],
    [
      403,
      {},
      { "x-accepted-github-permissions": "issues=write" },
      { status: "failed", reason: "missing-permission", permissions: ["issues"] },
    ],
    [404, {}, {}, { status: "failed", reason: "repository-unavailable" }],
    [410, { message: "private" }, {}, { status: "failed", reason: "repository-unavailable" }],
    [451, { message: "private" }, {}, { status: "failed", reason: "repository-unavailable" }],
    [409, { message: "private" }, {}, { status: "failed", reason: "unreachable" }],
    [
      403,
      {},
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" },
      { status: "failed", reason: "primary-rate-limit", resetAt: 1900000000 },
    ],
    [
      429,
      {},
      { "retry-after": "120" },
      { status: "failed", reason: "secondary-rate-limit", retryAfterSeconds: 120 },
    ],
    [
      403,
      { message: "You have exceeded a secondary rate limit." },
      {},
      { status: "failed", reason: "secondary-rate-limit" },
    ],
    [
      500,
      { message: "arbitrary private text" },
      {},
      { status: "failed", reason: "github-unavailable" },
    ],
    [
      502,
      { message: "arbitrary private text" },
      {},
      { status: "failed", reason: "github-unavailable" },
    ],
    [503, {}, {}, { status: "failed", reason: "github-unavailable" }],
    [504, {}, {}, { status: "failed", reason: "github-unavailable" }],
    [
      403,
      {
        message:
          "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.",
      },
      {},
      { status: "failed", reason: "ip-allow-list-blocked" },
    ],
    [
      403,
      { message: "Resource not accessible by personal access token" },
      {},
      { status: "failed", reason: "access-forbidden" },
    ],
    [
      403,
      { message: "IP allow list" },
      { "x-github-sso": "required; url=https://example.test/secret" },
      { status: "failed", reason: "sso-authorization-required" },
    ],
    [
      401,
      { message: "has an IP allow list enabled" },
      {},
      { status: "failed", reason: "invalid-or-expired-token" },
    ],
  ])("interprets HTTP %s without forwarding upstream text", (status, body, headers, expected) => {
    expect(githubResponseFailure(response(status, body, headers))).toEqual(expected);
  });
});
