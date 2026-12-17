// Owner-signed admission of a newer OpenCode runtime (#4679). A Keiko build compiles in exactly one
// OpenCode pin. When upstream publishes a release that keeps the protocol surface Keiko admits, the
// owner measures it on the release machine, signs an approval for each runtime package, and ships
// the approval inside the runtime package. An installed Keiko then runs the newer release without
// being rebuilt. The approval cannot widen anything: the protocol surface must be the compiled
// pin's, the helper, supervisor and step Node stay the compiled ones, the version must be newer than
// the pin, and the live service is still checked against the same surface digest before each run.
import { createHash } from "node:crypto";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  OPENCODE_PINNED_PROTOCOL_SURFACE_SHA256,
  OPENCODE_PINNED_VERSION,
} from "@oscharko-dev/keiko-contracts/runtime/opencode-runtime-pins";
import {
  KEIKO_OPENCODE_RUNTIME_APPROVAL_TRUSTED_KEYS,
  OPENCODE_RUNTIME_APPROVAL_MAX_BYTES,
  verifyOpenCodeRuntimeApproval,
  type OpenCodeRuntimeApprovalTrustedKey,
} from "@oscharko-dev/keiko-security/opencode-runtime-approval-trust";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import type { NpmLaneOpenCodeTarget, NpmLaneRuntimeApproval } from "./npmLaneRuntimeApprovals.js";
import { OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256 } from "./opencodeKeikoRuntimeContract.js";
import {
  openCodeRuntimeVersionPin,
  rememberSignedOpenCodeRuntime,
  type OpenCodeRuntimeVersionPin,
} from "./opencodeRuntimeVersions.js";

/** Where a runtime package carries its signed approval, beside the payload it approves. */
export const OPENCODE_RUNTIME_APPROVAL_FILE = "opencode-runtime-approval.json";
export const OPENCODE_RUNTIME_APPROVAL_KIND = "keiko-opencode-runtime-approval";

const DIGEST = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const PLAIN_VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/u;

const ADMISSION_REFUSALS = [
  "unreadable",
  "document-malformed",
  "key-untrusted",
  "signature-invalid",
  "approval-malformed",
  "target-mismatch",
  "qualification-mismatch",
  "not-newer",
  "package-unverified",
  "package-superseded",
] as const;
export type OpenCodeRuntimeAdmissionRefusal = (typeof ADMISSION_REFUSALS)[number];

const OPENCODE_RUNTIME_ADMISSION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.signed-runtime-admission",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRuntimeAdmission.recordAdmission",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["admitted", "refused"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...ADMISSION_REFUSALS],
    },
    // The approval a settled verdict is about, once its signature held: the signing key's id and
    // the digest of the approval document, so a log tells which approval authorized the runtime
    // that runs and which one each other copy carried (#4698 review).
    keyId: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    approvalSha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    target: {
      type: "string",
      dataClass: "safe-platform-class",
      required: false,
      values: ["macos-arm64", "macos-x64", "windows-x64"],
    },
    upstreamVersion: { type: "string", dataClass: "safe-version", required: false, maxLength: 64 },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["refused"] }],
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-signed-admission"],
  proofIds: ["coding-runtime.signed-runtime-admission.body-free"],
  releaseImpact: "minor",
});

/** The approval a settled verdict is about: its signing key and the document's digest. */
export interface SignedRuntimeApprovalIdentity {
  readonly keyId: string;
  readonly sha256: string;
  readonly target: NpmLaneOpenCodeTarget;
  readonly upstreamVersion: string;
}

function recordAdmission(
  log: ServerLogSink,
  correlationId: string | undefined,
  reason: OpenCodeRuntimeAdmissionRefusal | undefined,
  approval?: SignedRuntimeApprovalIdentity,
): void {
  log.write(
    activityLogEvent(
      OPENCODE_RUNTIME_ADMISSION_OPERATION,
      {
        correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
        level: reason === undefined ? "info" : "warn",
      },
      {
        outcome: reason === undefined ? "admitted" : "refused",
        completeness: "complete",
        loss: "none",
        ...(reason === undefined ? {} : { reason }),
        ...(approval === undefined
          ? {}
          : {
              keyId: approval.keyId,
              approvalSha256: approval.sha256,
              target: approval.target,
              upstreamVersion: approval.upstreamVersion,
            }),
      },
    ),
  );
}

/** What an owner signs for one runtime package. */
export interface OpenCodeRuntimeApprovalBody {
  readonly schemaVersion: 1;
  readonly kind: typeof OPENCODE_RUNTIME_APPROVAL_KIND;
  readonly target: NpmLaneOpenCodeTarget;
  readonly packageName: string;
  readonly upstream: {
    readonly version: string;
    readonly tag: string;
    readonly commit: string;
    readonly rawSchemaSha256: string;
  };
  readonly payload: {
    readonly executableTreeSha256: string;
    readonly licenseSha256: string;
    readonly sbomSha256: string;
  };
  /**
   * The compiled pin the release was measured against; its surface must be this build's, and so
   * must the Keiko runtime contract it was qualified under (`OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256`).
   */
  readonly qualifiedAgainst: {
    readonly version: string;
    readonly protocolSurfaceSha256: string;
    readonly keikoContractSha256: string;
  };
}

const BODY_KEYS = [
  "kind",
  "packageName",
  "payload",
  "qualifiedAgainst",
  "schemaVersion",
  "target",
  "upstream",
];
const UPSTREAM_KEYS = ["commit", "rawSchemaSha256", "tag", "version"];
const PAYLOAD_KEYS = ["executableTreeSha256", "licenseSha256", "sbomSha256"];
const QUALIFIED_KEYS = ["keikoContractSha256", "protocolSurfaceSha256", "version"];
const TARGETS: ReadonlySet<unknown> = new Set(["macos-arm64", "macos-x64", "windows-x64"]);

function recordOf(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const actual = Object.keys(value).sort((left, right) => left.localeCompare(right, "en-US"));
  const expected = [...keys].sort((left, right) => left.localeCompare(right, "en-US"));
  const exact =
    actual.length === expected.length && actual.every((key, index) => key === expected[index]);
  return exact ? (value as Record<string, unknown>) : undefined;
}

function digests(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => typeof record[key] === "string" && DIGEST.test(record[key]));
}

function validUpstream(value: unknown): boolean {
  const upstream = recordOf(value, UPSTREAM_KEYS);
  return (
    upstream !== undefined &&
    typeof upstream.version === "string" &&
    PLAIN_VERSION.test(upstream.version) &&
    upstream.tag === `v${upstream.version}` &&
    typeof upstream.commit === "string" &&
    COMMIT.test(upstream.commit) &&
    digests(upstream, ["rawSchemaSha256"])
  );
}

function validQualification(value: unknown): boolean {
  const qualified = recordOf(value, QUALIFIED_KEYS);
  return (
    qualified !== undefined &&
    typeof qualified.version === "string" &&
    PLAIN_VERSION.test(qualified.version) &&
    digests(qualified, ["keikoContractSha256", "protocolSurfaceSha256"])
  );
}

function validIdentity(body: Record<string, unknown>): boolean {
  return (
    body.schemaVersion === 1 &&
    body.kind === OPENCODE_RUNTIME_APPROVAL_KIND &&
    TARGETS.has(body.target) &&
    typeof body.packageName === "string" &&
    body.packageName.length > 0
  );
}

function validPayload(value: unknown): boolean {
  const payload = recordOf(value, PAYLOAD_KEYS);
  return payload !== undefined && digests(payload, PAYLOAD_KEYS);
}

/** The approval body, exactly in its version-1 shape, or undefined. */
export function parseOpenCodeRuntimeApprovalBody(
  value: unknown,
): OpenCodeRuntimeApprovalBody | undefined {
  const body = recordOf(value, BODY_KEYS);
  if (body === undefined) return undefined;
  const valid =
    validIdentity(body) &&
    validPayload(body.payload) &&
    validUpstream(body.upstream) &&
    validQualification(body.qualifiedAgainst);
  return valid ? (body as unknown as OpenCodeRuntimeApprovalBody) : undefined;
}

function versionParts(version: string): readonly number[] {
  return version.split(".").map(Number);
}

/** Whether plain version `left` orders after `right`. */
export function isNewerOpenCodeVersion(left: string, right: string): boolean {
  const [a, b] = [versionParts(left), versionParts(right)];
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** The Keiko runtime contract this build qualifies signed updates under (the signing script's). */
export { OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256 };

/**
 * Whether a signed approval may run under this build: it must be qualified against exactly this
 * build's pin, protocol surface and Keiko runtime contract, and name a strictly newer release. The owner's `verify` command
 * (scripts/opencode-runtime-approval.mjs) applies this same check, so an approval it accepts is one
 * an installed build of this version accepts too.
 */
export function signedApprovalEligibility(
  body: Pick<OpenCodeRuntimeApprovalBody, "upstream" | "qualifiedAgainst">,
): Extract<OpenCodeRuntimeAdmissionRefusal, "qualification-mismatch" | "not-newer"> | undefined {
  if (
    body.qualifiedAgainst.version !== OPENCODE_PINNED_VERSION ||
    body.qualifiedAgainst.protocolSurfaceSha256 !== OPENCODE_PINNED_PROTOCOL_SURFACE_SHA256 ||
    body.qualifiedAgainst.keikoContractSha256 !== OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256
  ) {
    return "qualification-mismatch";
  }
  return isNewerOpenCodeVersion(body.upstream.version, OPENCODE_PINNED_VERSION)
    ? undefined
    : "not-newer";
}

function bodyRefusal(
  body: OpenCodeRuntimeApprovalBody,
  target: NpmLaneOpenCodeTarget,
  compiled: NpmLaneRuntimeApproval,
): OpenCodeRuntimeAdmissionRefusal | undefined {
  if (body.target !== target || body.packageName !== compiled.packageName) {
    return "target-mismatch";
  }
  if (compiled.upstreamVersion !== OPENCODE_PINNED_VERSION) return "qualification-mismatch";
  return signedApprovalEligibility(body);
}

export interface OpenCodeRuntimeAdmissionInput {
  readonly runtimeRoot: string;
  readonly target: NpmLaneOpenCodeTarget;
  readonly compiled: NpmLaneRuntimeApproval;
  readonly log: ServerLogSink;
  readonly correlationId?: string | undefined;
  /** Receives the redacted diagnostic of an approval file that could not be read. */
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  /** Hermetic test seam; production always trusts the keys compiled into keiko-security. */
  readonly trustedKeys?: readonly OpenCodeRuntimeApprovalTrustedKey[] | undefined;
}

/**
 * The one bounded reader of a runtime approval document: no link followed, a regular file only,
 * the size bound enforced on the bytes read. `undefined` when no approval exists. The owner's
 * script reuses it for its optional key diagnostic, so both follow the same file-shape rules.
 */
export function readOpenCodeRuntimeApprovalDocument(path: string): unknown {
  return readOpenCodeRuntimeApprovalFile(path)?.document;
}

/**
 * {@link readOpenCodeRuntimeApprovalDocument} with the SHA-256 of the exact bytes it parsed: the
 * approval's identity in the Activity Log, which an operator reproduces with `sha256sum` on the
 * installed file.
 */
export function readOpenCodeRuntimeApprovalFile(
  path: string,
): { readonly document: unknown; readonly sha256: string } | undefined {
  let descriptor: number;
  try {
    // No link is followed, and the bound is enforced on the bytes actually read.
    // O_NONBLOCK keeps a FIFO or device planted under the approval's name from blocking the open;
    // the regular-file check below then refuses it. Where a platform lacks a flag, `|` reads it as 0.
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new TypeError("runtime approval is not a regular file");
    if (stat.size > OPENCODE_RUNTIME_APPROVAL_MAX_BYTES) {
      throw new TypeError("runtime approval exceeds its bound");
    }
    const buffer = Buffer.alloc(OPENCODE_RUNTIME_APPROVAL_MAX_BYTES + 1);
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    if (length > OPENCODE_RUNTIME_APPROVAL_MAX_BYTES) {
      throw new TypeError("runtime approval exceeds its bound");
    }
    const bytes = buffer.subarray(0, length);
    return {
      document: JSON.parse(bytes.toString("utf8")) as unknown,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } finally {
    closeSync(descriptor);
  }
}

type ApprovalDocument =
  | { readonly kind: "absent" }
  | { readonly kind: "read"; readonly document: unknown; readonly sha256: string }
  | { readonly kind: "unreadable" };

function approvalDocument(input: OpenCodeRuntimeAdmissionInput): ApprovalDocument {
  try {
    const read = readOpenCodeRuntimeApprovalFile(
      join(input.runtimeRoot, OPENCODE_RUNTIME_APPROVAL_FILE),
    );
    return read === undefined ? { kind: "absent" } : { kind: "read", ...read };
  } catch (error) {
    // A link, an oversized file or text that is not JSON approves nothing. Why it could not be
    // read is evidence of its own; the refusal line follows.
    emitServerDiagnostic(
      input.diagnostics,
      serverDiagnosticFromError({
        correlationId: input.correlationId ?? UNKNOWN_CORRELATION_ID,
        operation: "coding-runtime.signed-runtime-admission",
        source: "coding.runtime.discovery",
        error,
        redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      }),
    );
    return { kind: "unreadable" };
  }
}

type VerifiedBody = ReturnType<typeof verifyOpenCodeRuntimeApprovalDocument>;

/**
 * The one check of an approval document against a set of keys. The body is validated BEFORE its
 * signature is checked: the fixed-depth body parser bounds what the signature verifier
 * canonicalises, so a malformed optional approval is refused as `approval-malformed` and the
 * compiled approval stays, never an exception that would leave a pinned runtime unavailable. Then
 * the signature, then the body the signature covers. Discovery and the owner's
 * signature diagnostic (scripts/opencode-runtime-approval.mjs) both judge a document only here
 * (#4698 review).
 */
export function verifyOpenCodeRuntimeApprovalDocument(
  document: unknown,
  trustedKeys: readonly OpenCodeRuntimeApprovalTrustedKey[],
):
  | { readonly ok: true; readonly body: OpenCodeRuntimeApprovalBody; readonly keyId: string }
  | { readonly ok: false; readonly reason: OpenCodeRuntimeAdmissionRefusal } {
  const claimed = recordOf(document, ["approval", "trust"]);
  if (claimed !== undefined && parseOpenCodeRuntimeApprovalBody(claimed.approval) === undefined) {
    return { ok: false, reason: "approval-malformed" };
  }
  const trust = verifyOpenCodeRuntimeApproval(document, trustedKeys);
  if (!trust.ok) return { ok: false, reason: trust.reason };
  const body = parseOpenCodeRuntimeApprovalBody(trust.approval);
  return body === undefined
    ? { ok: false, reason: "approval-malformed" }
    : { ok: true, body, keyId: trust.keyId };
}

function verifiedBody(input: OpenCodeRuntimeAdmissionInput, document: unknown): VerifiedBody {
  const verified = verifyOpenCodeRuntimeApprovalDocument(
    document,
    input.trustedKeys ?? KEIKO_OPENCODE_RUNTIME_APPROVAL_TRUSTED_KEYS,
  );
  if (!verified.ok) return verified;
  const refusal = bodyRefusal(verified.body, input.target, input.compiled);
  return refusal === undefined ? verified : { ok: false, reason: refusal };
}

/** The approval a package is judged by, and the pin a signed admission asks to remember. */
export interface NpmLanePackageApproval {
  readonly approval: NpmLaneRuntimeApproval;
  readonly signedPin?: OpenCodeRuntimeVersionPin | undefined;
  /** The trusted key whose signature held, from the very bytes that were verified. */
  readonly signedKeyId?: string | undefined;
  /** The SHA-256 of the approval file's bytes whose signature held. */
  readonly approvalSha256?: string | undefined;
  /** Why an approval file the package carried does not hold (it is also logged). */
  readonly approvalRefusal?: OpenCodeRuntimeAdmissionRefusal | undefined;
}

/**
 * The approval a runtime package is verified against. Without an approval file it is the compiled
 * one. A signed approval that holds replaces only the OpenCode identity (version, payload, license,
 * SBOM, raw schema) and keeps every compiled helper pin; one that does not hold is logged and the
 * compiled approval stays, so the package is judged exactly as before. The signed pin is returned,
 * not remembered and not yet recorded as admitted: only a package whose bytes then verify may make
 * its version approved ({@link settleSignedRuntimeAdmission}).
 */
export function npmLaneApprovalForPackage(
  input: OpenCodeRuntimeAdmissionInput,
): NpmLanePackageApproval {
  const read = approvalDocument(input);
  if (read.kind === "absent") return { approval: input.compiled };
  const verified =
    read.kind === "read"
      ? verifiedBody(input, read.document)
      : ({ ok: false, reason: "unreadable" } as const);
  if (!verified.ok) {
    recordAdmission(input.log, input.correlationId, verified.reason);
    return { approval: input.compiled, approvalRefusal: verified.reason };
  }
  const { body, keyId } = verified;
  const approvalSha256 = read.kind === "read" ? read.sha256 : undefined;
  const compiledPin = openCodeRuntimeVersionPin(OPENCODE_PINNED_VERSION);
  return {
    approval: {
      ...input.compiled,
      upstreamVersion: body.upstream.version,
      protocolSchemaSha256: body.upstream.rawSchemaSha256,
      executableTreeSha256: body.payload.executableTreeSha256,
      licenseSha256: body.payload.licenseSha256,
      sbomSha256: body.payload.sbomSha256,
    },
    signedPin: {
      version: body.upstream.version,
      tag: body.upstream.tag,
      commit: body.upstream.commit,
      rawSchemaSha256: body.upstream.rawSchemaSha256,
      protocolSurfaceSha256: OPENCODE_PINNED_PROTOCOL_SURFACE_SHA256,
      ...(compiledPin?.decidesNestedEffects === undefined
        ? {}
        : { decidesNestedEffects: compiledPin.decidesNestedEffects }),
    },
    signedKeyId: keyId,
    approvalSha256,
  };
}

/**
 * How the package that carried a signed approval was judged: `selected` verified and runs,
 * `superseded` ranked below the copy that runs and was therefore never read, `unverified` was
 * read and did not verify (a verification that threw included).
 */
export type SignedRuntimePackageVerdict = "selected" | "superseded" | "unverified";

/**
 * Settles a signed admission once the package that carries it was judged: only the package that
 * verified and runs makes its version approved and is recorded as admitted; any other outcome is
 * recorded as refused, with its reason, and approves nothing.
 */
export function settleSignedRuntimeAdmission(input: {
  readonly log: ServerLogSink;
  readonly correlationId?: string | undefined;
  readonly pin: OpenCodeRuntimeVersionPin;
  readonly verdict: SignedRuntimePackageVerdict;
  readonly approval?: SignedRuntimeApprovalIdentity | undefined;
}): void {
  if (input.verdict === "selected") {
    rememberSignedOpenCodeRuntime(input.pin, OPENCODE_PINNED_VERSION);
  }
  recordAdmission(input.log, input.correlationId, SETTLED_REFUSAL[input.verdict], input.approval);
}

const SETTLED_REFUSAL: Readonly<
  Record<SignedRuntimePackageVerdict, OpenCodeRuntimeAdmissionRefusal | undefined>
> = { selected: undefined, superseded: "package-superseded", unverified: "package-unverified" };
