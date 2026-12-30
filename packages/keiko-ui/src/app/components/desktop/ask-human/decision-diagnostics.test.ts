import { afterEach, describe, expect, it, vi } from "vitest";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { CORRELATION_HEADER } from "@/lib/http";
import { sendDecision } from "./api";

const DRAFT = "Private handbook proof content";

function responseWithDraft(status: number): Promise<Response> {
  return Promise.resolve(
    Response.json(
      status === 422 ? { error: { code: "VALIDATION_FAILED", message: DRAFT } } : { body: DRAFT },
      { status },
    ),
  );
}

afterEach(() => {
  resetClientDiagnosticWriter();
  vi.unstubAllGlobals();
});

describe("Ask Human decisions at the browser transport boundary", () => {
  it.each([
    [
      "transport failure",
      (): Promise<Response> => Promise.reject(new TypeError(DRAFT)),
      "unavailable",
      "unavailable",
    ],
    [
      "validation refusal",
      (): Promise<Response> => responseWithDraft(422),
      "rejected",
      "invalid-request",
    ],
    [
      "unexpected success envelope",
      (): Promise<Response> => responseWithDraft(200),
      "unavailable",
      "unknown",
    ],
  ] as const)("records a body-free correlated %s", async (_case, respond, receipt, errorKind) => {
    const transport = vi.fn<typeof fetch>(respond);
    const diagnostic = vi.fn();
    vi.stubGlobal("fetch", transport);
    setClientDiagnosticWriter(diagnostic);

    await expect(
      sendDecision("chat", "chat-original", "synthetic-request", "send", DRAFT),
    ).resolves.toBe(receipt);

    const correlationId = new Headers(transport.mock.calls[0]?.[1]?.headers).get(
      CORRELATION_HEADER,
    );
    expect(correlationId).toMatch(/^[a-z0-9-]+$/u);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
      "Ask Human decision could not be completed.",
      {
        correlationId,
        kind: "other",
        errorKind,
      },
    );
  });
});
