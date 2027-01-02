// Which calm notice a failed request to a package source asks for (#4931). Only closed codes are
// read, never a message or a body.

import type { PackageSourceCause } from "@oscharko-dev/keiko-contracts";

const UNKNOWN_AUTHORITY = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  // What Keiko's outbound egress reports for any of the above.
  "TLS_CA_FAILURE",
]);
const INVALID_CERTIFICATE = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

export function packageSourceCauseForStatus(
  status: number,
  signedIn: boolean,
): PackageSourceCause | undefined {
  if (status === 429) return "rate-limited";
  if (status === 401) return signedIn ? "login-rejected" : "login-missing";
  if (status === 403) return "access-denied";
  return status >= 500 ? "unreachable" : undefined;
}

// A fetch reports the TLS code on the error or on its cause.
function errorCodes(error: unknown, depth = 0): readonly string[] {
  if (typeof error !== "object" || error === null || depth > 3) return [];
  const { code, cause, proxyConnectStatus } = error as {
    readonly code?: unknown;
    readonly cause?: unknown;
    readonly proxyConnectStatus?: unknown;
  };
  if (code === "PROXY_BLOCKED_BY_POLICY" && proxyConnectStatus === 403) return ["CONNECT_403"];
  if (code === "PROXY_AUTH_REQUIRED" && proxyConnectStatus === 407) return ["CONNECT_407"];
  return [...(typeof code === "string" ? [code] : []), ...errorCodes(cause, depth + 1)];
}

/** The cause of a request that threw: a certificate problem, or a source that did not answer. */
export function packageSourceCauseForError(error: unknown): PackageSourceCause | undefined {
  const codes = errorCodes(error);
  if (codes.includes("CONNECT_407")) return "proxy-auth-required";
  if (codes.includes("CONNECT_403")) return "proxy-blocked";
  if (codes.includes("PROXY_BLOCKED_BY_POLICY") || codes.includes("PROXY_AUTH_REQUIRED"))
    return undefined;
  if (codes.some((code) => UNKNOWN_AUTHORITY.has(code))) return "certificate-unknown";
  if (codes.some((code) => INVALID_CERTIFICATE.has(code))) return "certificate-invalid";
  return "unreachable";
}
