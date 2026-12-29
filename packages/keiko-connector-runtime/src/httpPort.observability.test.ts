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
  it.each([
    ["/wiki/api/v2/footer-comments", true],
    ["/context/wiki/api/v2/pages", true],
    ["/rest/api/2/project", false],
  ] as const)("handles an interrupted creation receipt at %s", async (path, accepted) => {
    const options = fixture();
    const port = createGatewayAtlassianHttpBodyPort({
      ...options,
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              pull(controller): void {
                controller.error(new Error("stream interrupted"));
              },
            }),
            { status: 201 },
          ),
        ),
    });
    const result = await port({
      ...REQUEST,
      method: "POST",
      url: new URL(path, REQUEST.url).href,
      ...(accepted ? { expectsCreationReceipt: true } : {}),
    });
    expect(options.reportObservationFailure).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(result).toEqual(
      accepted
        ? { kind: "response", status: 201, bodyText: "", bodyBytes: 0, truncated: true }
        : { kind: "network-error" },
    );
  });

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
