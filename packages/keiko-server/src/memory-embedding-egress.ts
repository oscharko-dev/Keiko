// Which memory text may go to which embedding provider. Every memory embedding, a stored body as
// well as a retrieval question, passes this one rule before its request leaves Keiko (#4205 L1):
//   - a secret or a deployment-denied category never leaves, whatever the provider;
//   - text with any other egress concern (an email address or a telephone number) goes only to a
//     provider inside the tenant (loopback, a private address, a .local/.internal host);
//   - everything else goes to the configured provider.
// Capture no longer refuses email or telephone shapes, so this rule, not the stored sensitivity
// label, keeps such a body off an external embedding provider.

import { isIP } from "node:net";

import {
  memoryTextEgressRejectionReason,
  type CapturePolicyOptions,
  type RejectionReason,
} from "@oscharko-dev/keiko-memory-capture";

export type MemoryTextEgressConcern = "secret" | "tenant-only";
export type MemoryEmbeddingEgressRefusal = "secret" | "outside-tenant";

const SECRET_EGRESS_REJECTION_REASONS = new Set<RejectionReason>([
  "credential-shape",
  "private-credential-path",
  "provider-base-url",
  "raw-log-content",
  "customer-identifier",
  "denied-category",
]);

// An endpoint that does not parse as a URL has no host and is never inside the tenant.
function normalizedEndpointHost(baseUrl: string): string | undefined {
  const parsed = URL.parse(baseUrl);
  return parsed?.hostname.toLocaleLowerCase("en-US").replace(/^\[|\]$/gu, "");
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map((part) => Number.parseInt(part, 10));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  const [first, second] = parts as [number, number, number, number];
  return (
    first === 10 ||
    first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function isPrivateIpv6(host: string): boolean {
  const normalized = host.toLocaleLowerCase("en-US");
  return (
    normalized === "::1" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe80:")
  );
}

export function isInTenantEndpoint(baseUrl: string): boolean {
  const host = normalizedEndpointHost(baseUrl);
  if (host === undefined) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;
  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPrivateIpv4(host);
  if (ipVersion === 6) return isPrivateIpv6(host);
  return false;
}

/**
 * The egress concern a memory text raises before any provider is known: "secret" never leaves,
 * "tenant-only" leaves only to a provider inside the tenant, null leaves to any provider.
 */
export function memoryTextEgressConcern(
  text: string,
  policy: CapturePolicyOptions = {},
): MemoryTextEgressConcern | null {
  const rejection = memoryTextEgressRejectionReason(text, policy);
  if (rejection === null) return null;
  return SECRET_EGRESS_REJECTION_REASONS.has(rejection) ? "secret" : "tenant-only";
}

/** Why this text may not go to the provider at `baseUrl`, or null when it may. */
export function memoryEmbeddingEgressRefusal(
  text: string,
  baseUrl: string,
  policy: CapturePolicyOptions = {},
): MemoryEmbeddingEgressRefusal | null {
  const concern = memoryTextEgressConcern(text, policy);
  if (concern === null) return null;
  if (concern === "secret") return "secret";
  return isInTenantEndpoint(baseUrl) ? null : "outside-tenant";
}
