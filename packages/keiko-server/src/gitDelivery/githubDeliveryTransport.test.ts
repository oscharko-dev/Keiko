import { describe, expect, it } from "vitest";
import type { GitHubReviewWriteResult } from "@oscharko-dev/keiko-connectors/github-provider";
import { gitHubDeliveryCallResult } from "./githubDeliveryTransport.js";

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
