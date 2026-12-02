import { describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { verifyGatewayGitHubConnection, type GitHubGatewayHttpOptions } from "./githubHttpProbe.js";

const TOKEN = "synthetic-connection-token-only";
const gatewayLog = (): { write: () => void } => ({ write: () => undefined });

describe("GitHub connector connection over governed HTTP", () => {
  it("correlates a transport exception using only a closed failure reason", async () => {
    const write = vi.fn<ReturnType<GitHubGatewayHttpOptions["gatewayLog"]>["write"]>();
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await verifyGatewayGitHubConnection({
      baseUrl: "https://enterprise.fixture.invalid",
      correlationId: "github-transport-fixture",
      gatewayLog: () => ({ write }),
      resolveToken: () => TOKEN,
      signal: AbortSignal.abort(new Error(TOKEN)),
      fetchImpl,
    });
    expect(result).toEqual({ status: "failed", reason: "unreachable" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    const failure = write.mock.calls[0]?.[0];
    if (failure === undefined) throw new Error("GitHub transport failure was not recorded");
    expect(failure.correlationId).toBe("github-transport-fixture");
    const line = formatActivityLogProofLine(failure);
    expect(expectActivityLogProof("github.transport.failed.body-free", line)).toMatchObject({
      phase: "verify",
      reason: "unreachable",
    });
    expect(line).not.toContain(TOKEN);
    expect(line).not.toContain("enterprise.fixture.invalid");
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
