import { contentFreeErrorClass } from "@oscharko-dev/keiko-activity-log";
import { CODING_SESSION_READ_FAILURE_CODES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  OpenCodeV2HttpStatusError,
  type OpenCodeSessionReadFailure,
} from "./opencodeV2HttpClient.js";

// The socket condition under a failed readiness request, as Node and undici name it (#4068). A
// confined runtime that announced its server but cannot be reached leaves no Keiko-code frame,
// so this code is what tells a refused connection from a reset, a timeout or a denied socket.
export const OPEN_CODE_READINESS_TRANSPORT_CODES = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EACCES",
  "EPERM",
  "EADDRNOTAVAIL",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "other",
] as const;

/** What a thrown readiness failure was, in closed words: its class, socket code and HTTP status. */
export function readinessFailureFacts(error: unknown): {
  readonly errorClass: string;
  readonly transportCode?: (typeof OPEN_CODE_READINESS_TRANSPORT_CODES)[number];
  readonly httpStatus?: number;
} {
  const transportCode = readinessTransportCode(error);
  const httpStatus = error instanceof OpenCodeV2HttpStatusError ? error.status : undefined;
  return {
    errorClass: contentFreeErrorClass(error),
    ...(transportCode === undefined ? {} : { transportCode }),
    ...(httpStatus === undefined ? {} : { httpStatus }),
  };
}

const TRANSPORT_CODES: ReadonlySet<string> = new Set(OPEN_CODE_READINESS_TRANSPORT_CODES);

// The first `code` on the error or its causes; undici puts the socket's code on `cause`.
function readinessTransportCode(
  error: unknown,
): (typeof OPEN_CODE_READINESS_TRANSPORT_CODES)[number] | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth += 1) {
    const code: unknown = Reflect.get(current, "code");
    if (typeof code === "string")
      return TRANSPORT_CODES.has(code)
        ? (code as (typeof OPEN_CODE_READINESS_TRANSPORT_CODES)[number])
        : "other";
    current = Reflect.get(current, "cause");
  }
  return undefined;
}

export type SessionReadFailureCode = (typeof CODING_SESSION_READ_FAILURE_CODES)[number];

export function isSessionReadFailureCode(code: string): code is SessionReadFailureCode {
  return (CODING_SESSION_READ_FAILURE_CODES as readonly string[]).includes(code);
}

export type SessionReadFacts = ReturnType<typeof readinessFailureFacts> &
  Omit<OpenCodeSessionReadFailure, "error"> & { readonly readFailure: SessionReadFailureCode };

export function sessionReadFacts({ error, ...read }: OpenCodeSessionReadFailure): SessionReadFacts {
  const facts = readinessFailureFacts(error);
  return { ...read, ...facts, readFailure: readFailureCode(error, facts, read.httpStatus) };
}

function readFailureCode(
  error: unknown,
  facts: ReturnType<typeof readinessFailureFacts>,
  status: number | undefined,
): SessionReadFailureCode {
  if (
    facts.errorClass === "TimeoutError" ||
    facts.transportCode === "ETIMEDOUT" ||
    facts.transportCode?.endsWith("_TIMEOUT") === true
  )
    return "session-read-timeout";
  if (facts.httpStatus !== undefined || status === undefined) return "session-read-unavailable";
  return responseFailure(error, facts.transportCode);
}

function responseFailure(error: unknown, code: string | undefined): SessionReadFailureCode {
  switch (error instanceof Error ? error.message : undefined) {
    case "opencode-v2-response-oversized":
    case "opencode-v2-history-oversized":
    case "opencode-v2-sessions-oversized":
      return "session-read-oversized";
    case "opencode-v2-response-incomplete":
      return "session-read-incomplete";
    default:
      return code === undefined || code === "other"
        ? "session-read-invalid"
        : "session-read-incomplete";
  }
}

// Only transient loopback failures justify a second GET. A malformed complete document,
// an expired budget, an authority refusal and an oversized page are final.
export function retryableSessionRead(facts: SessionReadFacts): boolean {
  if (facts.readFailure === "session-read-timeout") return true;
  if (facts.readFailure === "session-read-incomplete" && facts.transportCode === undefined)
    return true;
  if (facts.httpStatus !== undefined && [408, 500, 502, 503, 504].includes(facts.httpStatus))
    return true;
  return ["ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "UND_ERR_SOCKET"].includes(
    facts.transportCode ?? "",
  );
}
