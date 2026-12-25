// Wire contracts for the authenticated local app-session channel (ADR-0141, promoted from
// keiko-server in W1.5 per the ADR's D12 batching guidance).
//
// These are the shapes that cross the loopback wire between the Keiko UI, the trusted launcher,
// and the BFF: the bounded channel content and fail-closed snapshot, the content-free
// acknowledgement, the launcher-minted pairing attestation, and the URL-fragment codec the
// launcher-automatic pairing flow uses to hand the attestation to the browser. The session bearer
// is an HttpOnly cookie and is never represented here.

import type { CodingWorkbenchValidationResult } from "./coding-workbench.js";
import {
  exactKeys,
  invalid,
  isRecord,
  result,
  validateUntrustedDisplayText,
  validateSafeId,
} from "./coding-workbench-runtime-api-validation.js";
import {
  validateCodingSafeActivityAnswerPage,
  validateCodingSafeActivitySentPicture,
  validateCodingSafeActivityToolDetail,
  validateCodingSafeActivityFeed,
  validateCodingSafeActivityTextDeltas,
  type CodingSafeActivityAnswerPage,
  type CodingSafeActivitySentPicture,
  type CodingSafeActivityToolDetail,
  type CodingSafeActivityFeed,
  type CodingSafeActivityTextDelta,
} from "./coding-safe-activity.js";

export {
  CODING_APP_SESSION_PAIRING_REQUEST_ID_MAX_CHARS,
  CODING_APP_SESSION_PAIRING_CLAIM_MAX_CHARS,
  CODING_APP_SESSION_PAIRING_PRINCIPAL_LABEL_MAX_CHARS,
  CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX,
  isWellFormedCodingAppSessionPairingAttestation,
  encodeCodingAppSessionPairingFragment,
  decodeCodingAppSessionPairingFragment,
} from "./coding-app-session-pairing.js";
export type { CodingAppSessionPairingAttestation } from "./coding-app-session-pairing.js";
export {
  BROWSER_APPROVAL_VERSION,
  BROWSER_APPROVAL_REQUEST_TTL_MS,
  BROWSER_APPROVAL_CHALLENGE_TTL_MS,
  BROWSER_APPROVAL_REMEMBER_TTL_MS,
  BROWSER_APPROVAL_MAX_RECORDS,
  BROWSER_APPROVAL_MAX_CHALLENGES,
  browserApprovalChallengeText,
  isBrowserApprovalPublicKey,
  isBrowserApprovalId,
  isBrowserApprovalOrigin,
  isBrowserApprovalRequestId,
  validateBrowserApprovalRequestInput,
  validateBrowserApprovalDecisionInput,
  validateBrowserApprovalChallengeInput,
  validateBrowserApprovalProofInput,
  validateBrowserApprovalChallenge,
  isBrowserApprovalRequestDescriptor,
  isBrowserApprovalDescriptor,
  validateBrowserApprovalRequestResult,
  validateBrowserApprovalChallengeResult,
  validateBrowserApprovalDecisionResult,
  validateBrowserApprovalManagementResult,
  validateBrowserApprovalProofResult,
} from "./browser-approval.js";
export type {
  BrowserApprovalPublicKey,
  BrowserApprovalRequestInput,
  BrowserApprovalDecisionInput,
  BrowserApprovalChallengeInput,
  BrowserApprovalProofInput,
  BrowserApprovalChallenge,
  BrowserApprovalRequestDescriptor,
  BrowserApprovalDescriptor,
  BrowserApprovalManagementSnapshot,
  BrowserApprovalManagementResult,
  BrowserApprovalDecisionResult,
  BrowserApprovalRequestResult,
  BrowserApprovalChallengeResult,
  BrowserApprovalProofResult,
} from "./browser-approval.js";

/** Contract version for the authenticated app-session channel wire shapes (ADR-0141). */
export const CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION = "1" as const;
export { CODING_APP_SESSION_PERSON_ACTION_HEADER } from "./coding-app-session-pairing.js";

/** Maximum characters for a bounded content item's `kind` label. */
export const CODING_APP_SESSION_CHANNEL_KIND_MAX_CHARS = 64;
/** Maximum characters for a bounded content item's untrusted `body`. Mirrors the question budget. */
export const CODING_APP_SESSION_CHANNEL_BODY_MAX_CHARS = 4_096;
/** Aggregate UTF-8 byte ceiling for a serialized channel snapshot. Mirrors the question budget. */
export const CODING_APP_SESSION_CHANNEL_MAX_UTF8_BYTES = 64 * 1_024;

/**
 * Environment variable through which the trusted launcher provisions the BFF's process-scoped
 * pairing secret (ADR-0141 D2): an inherited environment value only — never a disk file, never a
 * URL. Part of the launcher↔server contract, so the keiko-cli launcher and the server-side pairing
 * port resolve one name.
 */
export const CODING_APP_SESSION_LAUNCHER_SECRET_ENV = "KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET";
/** Minimum launcher-secret length before the server-side pairing port resolves (fail-closed). */
export const CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS = 32;
/**
 * How long a launcher pairing attestation may wait for its browser after the launcher minted it
 * (ADR-0141 F3). The launcher mints before the browser starts, so the bound has to cover a slow cold
 * browser start on a slow or busy machine (#4801). Redemption stays single-use; the server that
 * redeems the attestation and the handoff page that carries it both read this one value.
 */
export const CODING_APP_SESSION_PAIRING_MAX_AGE_MS = 120_000;
/**
 * How long a page waits for the server's answer to "Connect browser". It is longer than any bound the
 * server puts on its platform openers, so the page never gives up before the server has answered.
 */
export const CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS = 90_000;
/** Maximum launcher-secret size, in UTF-8 bytes, on every channel and at both ends. */
export const CODING_APP_SESSION_LAUNCHER_SECRET_MAX_BYTES = 512;

/**
 * The launcher pairing secret as both the launcher that signs with it and the process that verifies
 * with it accept it: surrounding whitespace removed, at least the minimum number of characters and
 * at most the maximum number of UTF-8 bytes. Any other value is `undefined` (fail closed). Both ends
 * apply this one rule, so no transport verifies a value other than the one the launcher signed
 * with (#4673).
 */
export function acceptedCodingAppSessionLauncherSecret(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const secret = value.trim();
  if (secret.length < CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS) return undefined;
  return new TextEncoder().encode(secret).byteLength <= CODING_APP_SESSION_LAUNCHER_SECRET_MAX_BYTES
    ? secret
    : undefined;
}
/**
 * Names how a launcher hands the pairing secret to the process it starts. Production launchers set
 * it to `stdin` and write the secret to the child's standard input instead of its environment:
 * macOS lets any process of the same account read another process's exec environment
 * (`KERN_PROCARGS2`), the shell of a native Coding run included, so the secret never enters one.
 */
export const CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV =
  "KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL";
/** The one channel value: the secret arrives on standard input, which the launcher then closes. */
export const CODING_APP_SESSION_LAUNCHER_SECRET_STDIN_CHANNEL = "stdin";
/**
 * For a launcher that cannot hand over standard input (the native UI supervisor): the absolute path
 * of an owner-only file in Keiko's state directory, which a native run cannot read. The started
 * process reads the secret once and deletes the file.
 */
export const CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV =
  "KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET_FILE";

/**
 * The operator capability of `keiko task-workspace` (#4673): the request header that carries it,
 * and the name of the owner-only file in the UI's state directory that holds it for one port.
 */
export const OPERATOR_CAPABILITY_HEADER = "x-keiko-operator-capability";
/** The one file schema both the BFF writer and the CLI reader accept. */
export const OPERATOR_CAPABILITY_SCHEMA_VERSION = 1;
/** The largest capability file the CLI reads; a real one is well under 100 bytes. */
export const OPERATOR_CAPABILITY_FILE_MAX_BYTES = 1024;
export function operatorCapabilityFileName(port: number): string {
  return `operator-capability-${String(port)}.json`;
}
const OPERATOR_CAPABILITY_FILE_NAME = /^operator-capability-([1-9]\d{0,4})\.json$/u;
/**
 * The capability's staging file, `operator-capability-<stem>.json` with the stem
 * `<pid>.<base-36 time>.<uuid>`, in a staging directory of its own,
 * `operator-capability-staging-<stem>/`, that exactly one publication creates exclusively in the
 * state directory and removes after the atomic rename; a process that ended in between leaves
 * both behind. The file keeps the capability's own name prefix, so every subprocess profile denies
 * it, and repair and uninstall own exactly these shapes.
 */
export function operatorCapabilityStagingFileName(stem: string): string {
  return `operator-capability-${stem}.json`;
}
const OPERATOR_CAPABILITY_STAGING_DIRECTORY_PREFIX = "operator-capability-staging-";
export function operatorCapabilityStagingDirectoryName(stem: string): string {
  return `${OPERATOR_CAPABILITY_STAGING_DIRECTORY_PREFIX}${stem}`;
}
const OPERATOR_CAPABILITY_STAGING_STEM = String.raw`[1-9]\d{0,9}\.[\da-z]{1,11}\.[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}`;
const OPERATOR_CAPABILITY_STAGING_FILE_NAME = new RegExp(
  String.raw`^operator-capability-${OPERATOR_CAPABILITY_STAGING_STEM}\.json$`,
  "u",
);
const OPERATOR_CAPABILITY_STAGING_DIRECTORY_NAME = new RegExp(
  `^operator-capability-staging-${OPERATOR_CAPABILITY_STAGING_STEM}$`,
  "u",
);
export function isOperatorCapabilityStagingFileName(name: string): boolean {
  return OPERATOR_CAPABILITY_STAGING_FILE_NAME.test(name);
}
export function isOperatorCapabilityStagingDirectoryName(name: string): boolean {
  return OPERATOR_CAPABILITY_STAGING_DIRECTORY_NAME.test(name);
}
/**
 * The one staging file a staging directory's own publication writes, derived from the directory's
 * stem; `undefined` for a name that is not a staging directory.
 */
export function operatorCapabilityStagingFileNameIn(directoryName: string): string | undefined {
  if (!isOperatorCapabilityStagingDirectoryName(directoryName)) return undefined;
  return operatorCapabilityStagingFileName(
    directoryName.slice(OPERATOR_CAPABILITY_STAGING_DIRECTORY_PREFIX.length),
  );
}
/** Whether `name` is exactly a capability file name for a TCP port; repair and uninstall own it. */
export function isOperatorCapabilityFileName(name: string): boolean {
  const port = OPERATOR_CAPABILITY_FILE_NAME.exec(name)?.[1];
  return port !== undefined && Number(port) <= 65_535;
}

/**
 * One bounded content item served over the authenticated channel to a paired session. `body` is
 * untrusted runtime text for transient browser rendering only; it reuses the runtime-question
 * bounding discipline (bounded, non-empty, aggregate-capped).
 */
export interface CodingAppSessionTextContent {
  readonly kind: string;
  /** Untrusted runtime text for transient browser rendering only. */
  readonly body: string;
}

/** Structured #2479 activity content; never encoded as JSON inside the generic text body. */
export interface CodingAppSessionSafeActivityContent {
  readonly kind: "safe-activity";
  readonly feed: CodingSafeActivityFeed;
  /**
   * The model text appended since the previous live update, for a reader to append in place. Only a
   * live update carries deltas, and never more than the snapshot budget admits: what one leaves
   * out, the reader reads as pages.
   */
  readonly textDeltas?: readonly CodingSafeActivityTextDelta[];
}

/** Live only. Never copy a model response or an activity snapshot for a gauge reading. */
export interface CodingAppSessionModelProgress {
  readonly kind: "model-progress";
  readonly turnId?: string | undefined;
  readonly runId: string;
  readonly step: number;
  readonly chars: number;
}

export type CodingAppSessionChannelContent =
  CodingAppSessionModelProgress | CodingAppSessionTextContent | CodingAppSessionSafeActivityContent;

/**
 * The authenticated channel snapshot. Fail-closed (ADR-0141 D6): an unpaired caller receives the
 * same `content: null` shape a paired caller with no available content receives, so the response
 * never reveals whether a session or protected content exists.
 */
export interface CodingAppSessionChannelSnapshot {
  readonly schemaVersion: typeof CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION;
  readonly content: CodingAppSessionChannelContent | null;
}

/**
 * The content-free acknowledgement returned by pairing and session-lifecycle endpoints. It never
 * carries bearer material; the session, when issued, is delivered only as an `HttpOnly` cookie.
 */
export interface CodingAppSessionAcknowledgement {
  readonly schemaVersion: typeof CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION;
}

/** The single source of the fail-closed content-free snapshot shape (ADR-0141 D6). */
export function contentFreeCodingAppSessionChannelSnapshot(): CodingAppSessionChannelSnapshot {
  return { schemaVersion: CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION, content: null };
}

interface NullableFieldResponse {
  readonly noun: string;
  readonly path: string;
  readonly field: string;
  readonly valid: (held: unknown) => boolean;
}

/** The one shape of a fail-closed read: exact keys, correct version, and one valid field or `null`. */
function validateNullableFieldResponse<T>(
  value: unknown,
  { noun, path, field, valid }: NullableFieldResponse,
): CodingWorkbenchValidationResult<T> {
  if (!isRecord(value)) return invalid(`${noun} must be an object`);
  const errors = exactKeys(value, ["schemaVersion", field], path);
  if (value.schemaVersion !== CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION) {
    errors.push(`${path}.schemaVersion is invalid`);
  }
  if (!(field in value)) errors.push(`${path}.${field} is required`);
  else if (value[field] !== null && !valid(value[field])) {
    errors.push(`${path}.${field} is invalid`);
  }
  return result(value, errors);
}

/**
 * One page of a retained assistant answer the feed names (`fullAnswer`), read over the authenticated
 * channel. Fail-closed like the snapshot (ADR-0141 D6): an unpaired caller, an unknown run or
 * message and an expired projection all receive the same `page: null` shape.
 */
export interface CodingAppSessionAnswerResponse {
  readonly schemaVersion: typeof CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION;
  readonly page: CodingSafeActivityAnswerPage | null;
}

/** The single source of the fail-closed page-free answer response. */
export function contentFreeCodingAppSessionAnswerResponse(): CodingAppSessionAnswerResponse {
  return { schemaVersion: CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION, page: null };
}

/** Validate an answer response: exact keys, correct version, and a valid page or `null`. */
export function validateCodingAppSessionAnswerResponse(
  value: unknown,
): CodingWorkbenchValidationResult<CodingAppSessionAnswerResponse> {
  return validateNullableFieldResponse(value, {
    noun: "answer response",
    path: "answerResponse",
    field: "page",
    valid: (held) => validateCodingSafeActivityAnswerPage(held).ok,
  });
}

/**
 * The detail of one tool call whose row the feed shed (`detailOmitted`), read over the authenticated
 * channel. Fail-closed like the snapshot (ADR-0141 D6): an unpaired caller, an unknown run or call
 * and detail no longer held all receive the same `detail: null` shape.
 */
export interface CodingAppSessionToolDetailResponse {
  readonly schemaVersion: typeof CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION;
  readonly detail: CodingSafeActivityToolDetail | null;
}

/** The single source of the fail-closed detail-free tool detail response. */
export function contentFreeCodingAppSessionToolDetailResponse(): CodingAppSessionToolDetailResponse {
  return { schemaVersion: CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION, detail: null };
}

/** Validate a tool detail response: exact keys, correct version, and a valid detail or `null`. */
export function validateCodingAppSessionToolDetailResponse(
  value: unknown,
): CodingWorkbenchValidationResult<CodingAppSessionToolDetailResponse> {
  return validateNullableFieldResponse(value, {
    noun: "tool detail response",
    path: "toolDetailResponse",
    field: "detail",
    valid: (held) => validateCodingSafeActivityToolDetail(held).ok,
  });
}

/**
 * One picture a person sent with a message, read over the authenticated channel. Fail-closed like
 * the snapshot (ADR-0141 D6): an unpaired caller, an unknown run or message, a file that is no
 * picture and a picture no longer held all receive the same `picture: null` shape.
 */
export interface CodingAppSessionSentPictureResponse {
  readonly schemaVersion: typeof CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION;
  readonly picture: CodingSafeActivitySentPicture | null;
}

/** The single source of the fail-closed picture-free response. */
export function contentFreeCodingAppSessionSentPictureResponse(): CodingAppSessionSentPictureResponse {
  return { schemaVersion: CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION, picture: null };
}

/** Validate a sent picture response: exact keys, correct version, a valid picture or `null`. */
export function validateCodingAppSessionSentPictureResponse(
  value: unknown,
): CodingWorkbenchValidationResult<CodingAppSessionSentPictureResponse> {
  return validateNullableFieldResponse(value, {
    noun: "sent picture response",
    path: "sentPictureResponse",
    field: "picture",
    valid: (held) => validateCodingSafeActivitySentPicture(held).ok,
  });
}

/** The content-free acknowledgement shape returned by pairing and lifecycle endpoints. */
export function codingAppSessionAcknowledgement(): CodingAppSessionAcknowledgement {
  return { schemaVersion: CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION };
}

function checkBoundedText(value: unknown, path: string, max: number, errors: string[]): void {
  if (typeof value !== "string" || value.length < 1 || value.length > max) {
    errors.push(`${path} must be a bounded non-empty string`);
  }
}

function serializedUtf8Bytes(value: object): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function checkModelProgress(value: Record<string, unknown>, path: string, errors: string[]): void {
  errors.push(...exactKeys(value, ["kind", "runId", "turnId", "step", "chars"], path));
  if ("turnId" in value) validateSafeId(value.turnId, path + ".turnId", errors, 128);
  validateSafeId(value.runId, path + ".runId", errors, 128);
  for (const [field, minimum] of [
    ["step", 1],
    ["chars", 0],
  ] as const) {
    const count = value[field];
    if (
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < minimum ||
      count > 1_000_000_000
    ) {
      errors.push(path + "." + field + " must be a bounded count");
    }
  }
}

function checkChannelContent(value: unknown, path: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object or null`);
    return;
  }
  if (value.kind === "model-progress") {
    checkModelProgress(value, path, errors);
    return;
  }
  if (value.kind === "safe-activity") {
    errors.push(...exactKeys(value, ["kind", "feed", "textDeltas"], path));
    if (!validateCodingSafeActivityFeed(value.feed).ok) {
      errors.push(`${path}.feed is invalid`);
    }
    if ("textDeltas" in value) {
      validateCodingSafeActivityTextDeltas(value.textDeltas, `${path}.textDeltas`, errors);
    }
    return;
  }
  errors.push(...exactKeys(value, ["kind", "body"], path));
  checkBoundedText(value.kind, `${path}.kind`, CODING_APP_SESSION_CHANNEL_KIND_MAX_CHARS, errors);
  if (!validateUntrustedDisplayText(value.body, CODING_APP_SESSION_CHANNEL_BODY_MAX_CHARS)) {
    errors.push(`${path}.body must be bounded non-empty display text`);
  }
}

/** Validate a single bounded content item in isolation (used before projecting it into a snapshot). */
export function validateCodingAppSessionChannelContent(
  value: unknown,
): CodingWorkbenchValidationResult<CodingAppSessionChannelContent> {
  if (!isRecord(value)) return invalid("channel content must be an object");
  const errors: string[] = [];
  checkChannelContent(value, "channelContent", errors);
  return result(value, errors);
}

/**
 * Validate a channel snapshot: exact keys, correct version, a bounded content item or `null`, and an
 * aggregate UTF-8 budget. The server validates every projected snapshot before it crosses the wire.
 */
export function validateCodingAppSessionChannelSnapshot(
  value: unknown,
): CodingWorkbenchValidationResult<CodingAppSessionChannelSnapshot> {
  if (!isRecord(value)) return invalid("channel snapshot must be an object");
  const errors = exactKeys(value, ["schemaVersion", "content"], "channelSnapshot");
  if (value.schemaVersion !== CODING_APP_SESSION_CHANNEL_CONTRACT_VERSION) {
    errors.push("channelSnapshot.schemaVersion is invalid");
  }
  if (value.content !== null) checkChannelContent(value.content, "channelSnapshot.content", errors);
  if (
    errors.length === 0 &&
    serializedUtf8Bytes(value) > CODING_APP_SESSION_CHANNEL_MAX_UTF8_BYTES
  ) {
    errors.push("channel snapshot exceeds the aggregate UTF-8 byte budget");
  }
  return result(value, errors);
}
