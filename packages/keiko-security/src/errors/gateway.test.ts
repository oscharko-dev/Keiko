import { describe, expect, it } from "vitest";
import {
  AuthenticationError,
  CancelledError,
  CircuitOpenError,
  ConfigInvalidError,
  ContextOverflowError,
  CallerAttemptAdmissionError,
  ERROR_CODES,
  GatewayEgressError,
  GatewayError,
  MalformedToolCallError,
  ModelRefusalError,
  ProviderEmptyAnswerError,
  ProviderError,
  RateLimitError,
  TimeoutError,
  TransportError,
  UnknownModelError,
} from "./gateway.js";

describe("error code constants", () => {
  it("maps each name to its stable string code", () => {
    expect(ERROR_CODES.AUTHENTICATION).toBe("GATEWAY_AUTHENTICATION");
    expect(ERROR_CODES.TRANSPORT).toBe("GATEWAY_TRANSPORT");
    expect(ERROR_CODES.MODEL_REFUSAL).toBe("GATEWAY_MODEL_REFUSAL");
    expect(ERROR_CODES.MALFORMED_TOOL_CALL).toBe("GATEWAY_MALFORMED_TOOL_CALL");
    expect(ERROR_CODES.CONTEXT_OVERFLOW).toBe("GATEWAY_CONTEXT_OVERFLOW");
    expect(ERROR_CODES.ATTEMPT_ADMISSION_DENIED).toBe("GATEWAY_ATTEMPT_ADMISSION_DENIED");
    expect(ERROR_CODES.RATE_LIMIT).toBe("GATEWAY_RATE_LIMIT");
    expect(ERROR_CODES.TIMEOUT).toBe("GATEWAY_TIMEOUT");
    expect(ERROR_CODES.CANCELLED).toBe("GATEWAY_CANCELLED");
    expect(ERROR_CODES.CIRCUIT_OPEN).toBe("GATEWAY_CIRCUIT_OPEN");
    expect(ERROR_CODES.PROVIDER_ERROR).toBe("GATEWAY_PROVIDER_ERROR");
    expect(ERROR_CODES.CONFIG_INVALID).toBe("GATEWAY_CONFIG_INVALID");
    expect(ERROR_CODES.UNKNOWN_MODEL).toBe("GATEWAY_UNKNOWN_MODEL");
    expect(ERROR_CODES.PROXY_UNREACHABLE).toBe("GATEWAY_PROXY_UNREACHABLE");
    expect(ERROR_CODES.PROXY_AUTH_REQUIRED).toBe("GATEWAY_PROXY_AUTH_REQUIRED");
    expect(ERROR_CODES.PROXY_EGRESS_FAILED).toBe("GATEWAY_PROXY_EGRESS_FAILED");
    expect(ERROR_CODES.PROXY_BLOCKED_BY_POLICY).toBe("GATEWAY_PROXY_BLOCKED_BY_POLICY");
    expect(ERROR_CODES.TLS_CA_FAILURE).toBe("GATEWAY_TLS_CA_FAILURE");
  });
});

describe("error subclasses", () => {
  const cases = [
    [new AuthenticationError("a"), ERROR_CODES.AUTHENTICATION, false],
    [new TransportError("a"), ERROR_CODES.TRANSPORT, true],
    [new ModelRefusalError("a"), ERROR_CODES.MODEL_REFUSAL, false],
    [new MalformedToolCallError("a"), ERROR_CODES.MALFORMED_TOOL_CALL, false],
    [new ContextOverflowError("a"), ERROR_CODES.CONTEXT_OVERFLOW, false],
    [new CallerAttemptAdmissionError("a"), ERROR_CODES.ATTEMPT_ADMISSION_DENIED, false],
    [new RateLimitError("a"), ERROR_CODES.RATE_LIMIT, true],
    [new TimeoutError("a"), ERROR_CODES.TIMEOUT, true],
    [new CancelledError("a"), ERROR_CODES.CANCELLED, false],
    [new CircuitOpenError("a"), ERROR_CODES.CIRCUIT_OPEN, false],
    [new ProviderError("a", 400), ERROR_CODES.PROVIDER_ERROR, false],
    [new ConfigInvalidError("a"), ERROR_CODES.CONFIG_INVALID, false],
    [new UnknownModelError("a"), ERROR_CODES.UNKNOWN_MODEL, false],
    [
      new GatewayEgressError(ERROR_CODES.PROXY_BLOCKED_BY_POLICY, "a"),
      ERROR_CODES.PROXY_BLOCKED_BY_POLICY,
      false,
    ],
  ] as const;

  it.each(cases)("%s carries the right code and is a GatewayError", (err, code, retryable) => {
    expect(err).toBeInstanceOf(GatewayError);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe(code);
    expect(err.retryable).toBe(retryable);
    expect(err.name).toBe(err.constructor.name);
  });

  it("RateLimitError.retryAfterMs defaults to null when not provided", () => {
    expect(new RateLimitError("rate").retryAfterMs).toBeNull();
  });

  it("keeps legacy provider header availability unknown instead of inventing absence", () => {
    expect(new RateLimitError("rate").retryAfterHeader).toBeUndefined();
    expect(new ProviderError("provider", 503).retryAfterHeader).toBeUndefined();
  });

  it("RateLimitError.retryAfterMs carries the supplied value", () => {
    expect(new RateLimitError("rate", 5000).retryAfterMs).toBe(5000);
  });

  it("RateLimitError.httpStatus defaults to 429 when not provided", () => {
    expect(new RateLimitError("rate").httpStatus).toBe(429);
    expect(new RateLimitError("rate", 5000).httpStatus).toBe(429);
  });

  it("RateLimitError.httpStatus carries an explicitly supplied value", () => {
    // A distinct, non-default status (503, not 429) proves the constructor argument actually
    // reaches httpStatus rather than the test merely observing the built-in default.
    expect(new RateLimitError("rate", 5000, [], 503).httpStatus).toBe(503);
  });

  it("ProviderError carries the http status", () => {
    expect(new ProviderError("boom", 503).httpStatus).toBe(503);
  });

  it("GatewayEgressError carries a distinct non-retryable egress code", () => {
    const err = new GatewayEgressError(ERROR_CODES.TLS_CA_FAILURE, "TLS verification failed");
    expect(err.code).toBe(ERROR_CODES.TLS_CA_FAILURE);
    expect(err.retryable).toBe(false);
    expect(err).toBeInstanceOf(GatewayError);
  });

  it("redacts secrets in the message at construction time", () => {
    const key = ["sk-", "SECRETKEY1234567890abcdef"].join("");
    const err = new AuthenticationError(`auth failed with key ${key}`);
    expect(err.message).not.toContain(key);
    expect(err.message).not.toContain("apiKey");
    expect(err.message).toContain("[REDACTED]");
  });

  it("scrubs caller-supplied secrets from the message", () => {
    const err = new TransportError("connect to https://host?token=opaque-1", ["opaque-1"]);
    expect(err.message).not.toContain("opaque-1");
  });

  it("redacts a provider URL passed as a caller-supplied additional secret (AC #1)", () => {
    // The product treats provider base URLs as private runtime values. When the caller hands the
    // URL to the error as an additional secret, it must NEVER appear in the rendered message — the
    // safe-error contract is what keeps a browser-displayed error from leaking the internal host.
    const providerUrl = "https://internal.corp.example/v1";
    const err = new TransportError(`upstream failure talking to ${providerUrl}`, [providerUrl]);
    expect(err.message).not.toContain(providerUrl);
    expect(err.message).not.toContain("internal.corp.example");
    expect(err.message).toContain("[REDACTED]");
  });
});

describe("ProviderError retry classification by HTTP status", () => {
  it("preserves an optional provider cooldown without changing legacy construction", () => {
    expect(new ProviderError("upstream", 503).retryAfterMs).toBeNull();
    expect(new ProviderError("upstream", 503, [], 120_000)).toMatchObject({
      retryAfterMs: 120_000,
      retryable: true,
      httpStatus: 503,
    });
  });

  // Provider 5xx responses are transient by the providers' own contracts and must
  // re-enter bounded retries before output; every other status stays terminal.
  // 504 joined by owner decision (2026-12-12, "Slow gateways and MCP servers"): a gateway such as
  // LiteLLM answers 504 when the upstream model took too long, the peak-hour case Keiko must wait
  // out. It is an HTTP status, so it always arrives before any content.
  it.each([
    [500, true],
    [502, true],
    [503, true],
    [504, true],
    [529, true],
    [400, false],
    [401, false],
    [404, false],
    [422, false],
    [408, false],
    [501, false],
  ] as const)("status %d → retryable %s", (status, retryable) => {
    expect(new ProviderError("upstream", status).retryable).toBe(retryable);
    expect(new ProviderError("upstream", status).httpStatus).toBe(status);
  });
});

// #3873 (F23): the gateway steers one repair for an answer that ended after reasoning without text
// or a tool call. The error says whether reasoning preceded it — a flag, never the reasoning itself —
// and keeps the provider error code, message and (non-)retryability the chat surfaces already read.
describe("ProviderEmptyAnswerError", () => {
  it("is not marked as ended after reasoning unless the adapter says so", () => {
    expect(new ProviderEmptyAnswerError("m").afterReasoning).toBe(false);
    expect(new ProviderEmptyAnswerError("m", []).afterReasoning).toBe(false);
    expect(new ProviderEmptyAnswerError("m", [], true).afterReasoning).toBe(true);
  });

  it("keeps the provider error contract whichever way it is marked", () => {
    for (const afterReasoning of [false, true]) {
      const error = new ProviderEmptyAnswerError("m", [], afterReasoning);
      expect(error.code).toBe(ERROR_CODES.PROVIDER_ERROR);
      expect(error.httpStatus).toBe(200);
      expect(error.retryable).toBe(false);
      expect(error.emptyAnswer).toBe(true);
      expect(error.message).toBe("provider returned an empty assistant response for 'm'");
    }
  });

  it("redacts a configured secret from its message at construction", () => {
    const error = new ProviderEmptyAnswerError("model-fixture-secret", ["fixture-secret"], true);
    expect(error.message).not.toContain("fixture-secret");
  });
});
