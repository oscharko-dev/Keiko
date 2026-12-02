import { createSecretSpellingStreamRedactor } from "@oscharko-dev/keiko-security";
import { describe, expect, it, vi } from "vitest";
import {
  createGatewayAtlassianHttpBodyPort,
  type CreateAtlassianHttpPortOptions,
} from "./httpPort.js";

vi.mock("@oscharko-dev/keiko-security", { spy: true });

const TOKEN = "synthetic-credential-for-http-observability";
const CORRELATION_ID = "runtime-credential-scan";
const REQUEST = {
  method: "GET",
  url: "https://jira.example/rest/api/2/project",
  timeoutMs: 1000,
  maxBodyBytes: 1024,
} as const;

function fixture(): CreateAtlassianHttpPortOptions {
  return {
    baseUrl: "https://jira.example",
    authRef: "atlassian-cred:synthetic-reference",
    credentials: {
      resolveForExecution: () => ({ scheme: "bearer-pat", apiToken: TOKEN }),
    },
    correlationId: CORRELATION_ID,
    fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ value: TOKEN }))),
    activity: {
      recordTargetAdmission: vi.fn(),
      recordCredentialReflection: vi.fn(),
    },
    reportCredentialScanFailure: vi.fn(),
    reportObservationFailure: vi.fn(),
    gatewayLog: () => ({ write: vi.fn() }),
  };
}

describe("the host-independent HTTP activity reporters", () => {
  it("reports one reflected credential and withholds the response", async () => {
    const options = fixture();
    const port = createGatewayAtlassianHttpBodyPort(options);

    await expect(port(REQUEST)).resolves.toMatchObject({
      kind: "response",
      status: 200,
      bodyText: "",
      truncated: true,
    });
    expect(options.activity.recordCredentialReflection).toHaveBeenCalledExactlyOnceWith(
      CORRELATION_ID,
      200,
      "reflected-secret",
      1,
    );
  });

  it("reports an unexpected credential scan failure", async () => {
    const options = fixture();
    const failure = new Error("synthetic scan failed");
    vi.mocked(createSecretSpellingStreamRedactor).mockImplementationOnce(() => {
      throw failure;
    });
    const port = createGatewayAtlassianHttpBodyPort(options);

    await expect(port(REQUEST)).resolves.toEqual({ kind: "network-error" });
    expect(options.reportCredentialScanFailure).toHaveBeenCalledExactlyOnceWith(
      CORRELATION_ID,
      failure,
    );
    expect(options.activity.recordCredentialReflection).not.toHaveBeenCalled();
  });
});
