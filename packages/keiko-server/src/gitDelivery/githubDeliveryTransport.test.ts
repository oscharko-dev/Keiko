import { describe, expect, it, vi } from "vitest";
import { readGitRemoteUrl } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { GitHubReviewWriteResult } from "@oscharko-dev/keiko-connectors/github-provider";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { connectedGitHubServer } from "../github/connectedServer.test-support.js";
import { githubOriginDigest } from "../github/repositoryOrigin.js";
import { createGitHubDeliveryScope, gitHubDeliveryCallResult } from "./githubDeliveryTransport.js";

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")>()),
  readGitRemoteUrl: vi.fn(),
}));

// #4614: the retired `gh` lane redacted provider output at the process boundary. Every connector
// delivery result (merge, observations) now passes through this one function, so its output safety
// is pinned here directly rather than only through the providers that call it.
const credential = "ghp_" + "DELIVERYTRANSPORTCANARY0123456789ABC";

function reply(
  status: number,
  body: unknown,
  exposesCredential?: (text: string) => boolean,
): GitHubReviewWriteResult {
  return {
    kind: "response",
    status,
    headers: new Headers(),
    body,
    ...(exposesCredential === undefined ? {} : { exposesCredential }),
  };
}

describe("GitHub delivery call result", () => {
  it("passes a clean refusal's message through with its status", () => {
    const result = gitHubDeliveryCallResult(reply(409, { message: "Head branch was modified" }), 0);
    expect(result).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: "HTTP 409 Head branch was modified",
    });
    expect(result.outputRedacted).toBeUndefined();
  });

  it("withholds a typed refusal whose message carries a credential and keeps the status", () => {
    const result = gitHubDeliveryCallResult(reply(405, { message: `Refused ${credential}` }), 0);
    expect(result).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: "HTTP 405",
      outputRedacted: true,
    });
  });

  it("does not accept a success whose typed projection carries a credential", () => {
    const result = gitHubDeliveryCallResult(
      reply(200, { ref: credential }),
      0,
      (body) => (body as { readonly ref: string }).ref,
    );
    expect(result).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: "HTTP 200",
      outputRedacted: true,
    });
  });

  it("keeps diagnostic text readable but scrubbed of a credential shape", () => {
    const result = gitHubDeliveryCallResult(
      reply(422, { message: `Refused ${credential}` }),
      0,
      undefined,
      "diagnostic-text",
    );
    expect(result).toMatchObject({ exitCode: 1, stdout: "", outputRedacted: true });
    expect(result.stderr).toMatch(/^HTTP 422 Refused /u);
    expect(result.stderr).not.toContain(credential);
  });

  it("withholds diagnostic text the connection recognizes as its own credential", () => {
    const result = gitHubDeliveryCallResult(
      reply(422, { message: "Refused stored-value" }, (text) => text.includes("stored-value")),
      0,
      undefined,
      "diagnostic-text",
    );
    expect(result).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: "HTTP 422",
      outputRedacted: true,
    });
  });
});

describe("GitHub delivery scope", () => {
  const SERVER = "https://git.example.test";
  const ADMITTED = githubOriginDigest({ webUrl: SERVER, ownerAndRepo: "acme/app" });

  async function acquire(
    webUrl: string,
    repositoryDigest: string | undefined,
  ): Promise<{ readonly admitted: boolean; readonly refusal: string | undefined }> {
    vi.mocked(readGitRemoteUrl).mockResolvedValue(`${webUrl}/acme/app.git`);
    const scope = createGitHubDeliveryScope(connectedGitHubServer(webUrl, ["acme/app"]), {
      workspace: contentFreeWorkspaceFor("/workspace"),
      repositoryDigest,
    });
    let refusal: string | undefined;
    const result = await scope("acme/app", new AbortController().signal, (reason) => {
      refusal = reason;
    });
    return { admitted: result !== undefined, refusal };
  }

  it("reaches the repository the operation was approved for", async () => {
    expect(await acquire(SERVER, ADMITTED)).toEqual({ admitted: true, refusal: undefined });
  });

  // `origin` is read again right before the write: the same name elsewhere is another repository.
  it("refuses the same name on another server before anything is sent", async () => {
    expect(await acquire("https://other.example.test", ADMITTED)).toEqual({
      admitted: false,
      refusal: "repository-mismatch",
    });
  });
});
