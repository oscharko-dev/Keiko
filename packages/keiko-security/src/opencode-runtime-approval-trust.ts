import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { canonicalise } from "./hashing.js";
import {
  portableReleaseTrustKeyId,
  type PortableReleaseTrustedKey,
} from "./portable-release-trust.js";

/**
 * The owner's signature over one OpenCode runtime approval (#4679). A signed approval lets an
 * installed Keiko admit a newer OpenCode release without a Keiko rebuild, but only when the
 * release keeps the admitted protocol surface the build was qualified against; the server checks
 * that, this module only proves who approved the bytes.
 *
 * The role is separate from the portable release key, so the key that approves a runtime cannot
 * publish a Keiko release and the other way round. An approval carries no expiry: it names exact
 * bytes, and a Keiko release withdraws it by trusting a different key.
 */
const ROLE = "keiko-opencode-runtime-approval";
const ALGORITHM = "ed25519";
const KEY_ID = /^[a-f0-9]{64}$/u;
const BASE64_SIGNATURE = /^[A-Za-z0-9+/]{86}==$/u;
const DOCUMENT_KEYS = ["approval", "trust"] as const;
const TRUST_KEYS = [
  "algorithm",
  "keyId",
  "role",
  "schemaVersion",
  "signature",
  "signedAt",
] as const;
/** The largest approval document read; a real one is about 1 KiB. */
export const OPENCODE_RUNTIME_APPROVAL_MAX_BYTES = 16_384;

export type OpenCodeRuntimeApprovalTrustedKey = PortableReleaseTrustedKey;

// The owner's key, generated 2026-12-12 into the login keychain of the release machine
// (service "keiko-opencode-runtime-approval"). Only its public half is here.
const OWNER_KEY_ID = "8e15a3acf65b6b588239d7e2e7f3c85993ab8c613ec0a9d43d1224310cd7c231";
const OWNER_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAA6xxlWYtFsmLGjMlICKgMvqnl/0bRc/y/4hS7JqEDcA=
-----END PUBLIC KEY-----
`;

/**
 * Keys whose signature admits a runtime. Add a successor in a normal reviewed release before
 * signing with it; removing a key withdraws every approval it signed. The private half never
 * enters this repository, a package or a log.
 */
export const KEIKO_OPENCODE_RUNTIME_APPROVAL_TRUSTED_KEYS: readonly OpenCodeRuntimeApprovalTrustedKey[] =
  Object.freeze([Object.freeze({ keyId: OWNER_KEY_ID, publicKeyPem: OWNER_PUBLIC_KEY })]);

export type OpenCodeRuntimeApprovalTrustFailureReason =
  "document-malformed" | "key-untrusted" | "signature-invalid";

export type OpenCodeRuntimeApprovalTrustVerification =
  | {
      readonly ok: true;
      readonly keyId: string;
      readonly approval: Readonly<Record<string, unknown>>;
    }
  | { readonly ok: false; readonly reason: OpenCodeRuntimeApprovalTrustFailureReason };

interface ApprovalTrust {
  readonly algorithm: typeof ALGORITHM;
  readonly keyId: string;
  readonly role: typeof ROLE;
  readonly schemaVersion: 1;
  readonly signature: string;
  readonly signedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort((left, right) => left.localeCompare(right, "en-US"));
  const expected = [...keys].sort((left, right) => left.localeCompare(right, "en-US"));
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function canonicalInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const instant = new Date(value);
  return Number.isFinite(instant.valueOf()) && instant.toISOString() === value;
}

function canonicalSignature(value: unknown): value is string {
  return (
    typeof value === "string" &&
    BASE64_SIGNATURE.test(value) &&
    Buffer.from(value, "base64").toString("base64") === value
  );
}

function trustOf(value: unknown): ApprovalTrust | undefined {
  if (!isRecord(value) || !exactKeys(value, TRUST_KEYS)) return undefined;
  const valid =
    value.schemaVersion === 1 &&
    value.role === ROLE &&
    value.algorithm === ALGORITHM &&
    typeof value.keyId === "string" &&
    KEY_ID.test(value.keyId) &&
    canonicalInstant(value.signedAt) &&
    canonicalSignature(value.signature);
  return valid ? (value as unknown as ApprovalTrust) : undefined;
}

function signingPayload(
  approval: Readonly<Record<string, unknown>>,
  trust: Omit<ApprovalTrust, "signature">,
): Buffer {
  return Buffer.from(canonicalise({ approval, trust }), "utf8");
}

function trustedPublicKey(
  keyId: string,
  trustedKeys: readonly OpenCodeRuntimeApprovalTrustedKey[],
): KeyObject | undefined {
  const candidate = trustedKeys.find((key) => key.keyId === keyId);
  if (candidate === undefined) return undefined;
  // A trusted key is compiled in or handed in by a test; one that does not parse is a defect of
  // that list and throws rather than quietly trusting nothing.
  if (portableReleaseTrustKeyId(candidate.publicKeyPem) !== keyId) return undefined;
  return createPublicKey(candidate.publicKeyPem);
}

/** The key id an approval names: SHA-256 of the public key's SPKI DER, as for release keys. */
export function openCodeRuntimeApprovalKeyId(publicKeyPem: string): string {
  return portableReleaseTrustKeyId(publicKeyPem);
}

/** Signs `approval` with an Ed25519 private key. Used only by the owner's signing script. */
export function signOpenCodeRuntimeApproval(
  approval: Readonly<Record<string, unknown>>,
  options: { readonly privateKeyPem: string; readonly signedAt: string },
): { readonly approval: Readonly<Record<string, unknown>>; readonly trust: ApprovalTrust } {
  if (!canonicalInstant(options.signedAt)) {
    throw new TypeError("runtime approval signing time must be a canonical ISO instant");
  }
  const privateKey = createPrivateKey(options.privateKeyPem);
  if (privateKey.asymmetricKeyType !== ALGORITHM) {
    throw new TypeError("runtime approval signing key must be an Ed25519 private key");
  }
  const publicKeyPem = createPublicKey(privateKey).export({ format: "pem", type: "spki" });
  const trust: Omit<ApprovalTrust, "signature"> = {
    algorithm: ALGORITHM,
    keyId: openCodeRuntimeApprovalKeyId(publicKeyPem),
    role: ROLE,
    schemaVersion: 1,
    signedAt: options.signedAt,
  };
  const copy = structuredClone(approval);
  const signature = sign(null, signingPayload(copy, trust), privateKey).toString("base64");
  return { approval: copy, trust: { ...trust, signature } };
}

/**
 * Verifies a parsed approval document `{ approval, trust }`. Never throws: a document of any other
 * shape is malformed, a key outside `trustedKeys` is untrusted, and a signature that does not cover
 * the exact canonical approval is invalid.
 */
export function verifyOpenCodeRuntimeApproval(
  document: unknown,
  trustedKeys: readonly OpenCodeRuntimeApprovalTrustedKey[],
): OpenCodeRuntimeApprovalTrustVerification {
  if (!isRecord(document) || !exactKeys(document, DOCUMENT_KEYS) || !isRecord(document.approval)) {
    return { ok: false, reason: "document-malformed" };
  }
  const trust = trustOf(document.trust);
  if (trust === undefined) return { ok: false, reason: "document-malformed" };
  const publicKey = trustedPublicKey(trust.keyId, trustedKeys);
  if (publicKey === undefined) return { ok: false, reason: "key-untrusted" };
  const { signature, ...unsigned } = trust;
  const valid = verify(
    null,
    signingPayload(document.approval, unsigned),
    publicKey,
    Buffer.from(signature, "base64"),
  );
  return valid
    ? { ok: true, keyId: trust.keyId, approval: document.approval }
    : { ok: false, reason: "signature-invalid" };
}
