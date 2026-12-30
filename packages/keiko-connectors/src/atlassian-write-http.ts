// Bounded write-request execution over the injected transport port (Issue #2244, Epic #2238,
// ADR-0128 D3). One helper serves BOTH write executors (Jira and Confluence), so the timeout,
// retry, byte-bound, and status-classification discipline is identical by construction.
//
// Egress discipline (ADR-0128 D3):
//   - 30 000 ms per request (the D3 interactive write/read budget), clamped by the adapter.
//   - Bounded backoff reusing the sync lane's D3 constants: 500 ms base, factor 2, 8 000 ms
//     per-attempt cap, at most 5 attempts total, `Retry-After` honored and capped at the same
//     ceiling.
//   - Only GET may retry 429/5xx. POST, PUT and DELETE are dispatched at most once, even
//     with Retry-After: a response can be lost or replaced after the mutation committed.
//     Replaying PUT can also overwrite a concurrent actor's intervening change.
//     Mutation outcome reconciliation and any explicit new intent belong to the caller.
//   - 4xx other than 429 never retries (D3), mapping to closed content-free reasons.
//
// Byte bounds: the serialized JSON request body is checked against
// `ATLASSIAN_HTTP_REQUEST_BODY_MAX_BYTES` here (typed `bounds-exceeded`, no port call) and again
// fail-closed inside the server adapter; write responses are read under a small cap — a
// truncated or unparseable JSON response classifies as `malformed-payload`, never as partial
// content.

import type { AtlassianConnectorWriteFailureReason } from "@oscharko-dev/keiko-contracts";
import {
  JIRA_ATTACHMENT_MAX_BYTES,
  sanitizeJiraMutationFailureDetail,
  type JiraMutationFailureDetail,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  ATLASSIAN_HTTP_REQUEST_BODY_MAX_BYTES,
  ATLASSIAN_HTTP_UPLOAD_MAX_BYTES,
  isAtlassianApplicationRoleVersion,
  type AtlassianApplicationRoleRequest,
  type AtlassianHttpBodyPort,
  type AtlassianHttpBodyRequest,
  type AtlassianHttpBodyResult,
  type AtlassianHttpUpload,
} from "./atlassian-http-port.js";
import { ATLASSIAN_SYNC_RETRY_MAX_ATTEMPTS, retryDelayMs } from "./atlassian-sync-lane.js";
import {
  asRecord,
  identityDecisionReason,
  parseAtlassianJsonValue,
  parseJsonArray,
  parseJsonObjectOrArray,
  parseJsonRecord,
  parseJsonScalar,
} from "./atlassian-sync-classify.js";
import type { JiraHumanInputHttpRequest } from "./jira-private-identity-ports.js";

// ADR-0128 D3: interactive write/read actions (issue and page CRUD, transitions, comments).
export const ATLASSIAN_WRITE_ACTION_TIMEOUT_MS = 30_000;
// A file upload moves megabytes, not a JSON body: its one request may use the transport's ceiling.
export const ATLASSIAN_UPLOAD_ACTION_TIMEOUT_MS = 60_000;
// KEIKO-0318: aggregate deadline across the entire retry loop for one write action. Sized to
// bound the loop below the 3-minute worst case (5 × 30s per-request + 4 × 8s backoff = 182s)
// that a hostile upstream could otherwise sustain by hanging every request at the per-request
// ceiling. 90 s allows a legitimate slow request plus two full retries with 8 s backoff; a
// pathological upstream is cut off well before the "minutes" symptom the finding named.
export const ATLASSIAN_WRITE_ACTION_TOTAL_TIMEOUT_MS = 90_000;
// Write responses are minimal (created ids/keys, version numbers, transition lists); the cap is
// generous for those payloads and small enough that a hostile upstream cannot flood the lane.
export const ATLASSIAN_WRITE_RESPONSE_MAX_BYTES = 262_144;
// A read is as large as the instance: the unpaged project list, a field catalog or a full search
// page runs to several MiB on a big Jira. What reaches a model or the UI is still projected and
// paged; this only bounds the memory one answer may take.
export const ATLASSIAN_READ_RESPONSE_MAX_BYTES = 8_388_608;

export type AtlassianWriteHttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface AtlassianWriteHttpRequest {
  readonly method: AtlassianWriteHttpMethod;
  // Absolute https URL built by the executor through the shared single-host URL builder.
  readonly url: string;
  // Serialized JSON request body (POST/PUT only).
  readonly bodyJson?: string | undefined;
  readonly expectsCreationReceipt?: true | undefined;
  // One governed multipart upload (POST only, #4176); never combined with `bodyJson`.
  readonly upload?: AtlassianHttpUpload | undefined;
  /** Closed native opt-in; never a caller-provided header map. */
  readonly jiraExperimental?: true | undefined;
  /** The same true/false bytes use text/plain only on the fixed permission attribute PUT. */
  readonly jiraPermissionAttribute?: true | undefined;
  /** Fixed email-template ZIP GET/POST; the server independently verifies method/path/media. */
  readonly jiraEmailTemplateArchive?: true | undefined;
  readonly jiraApplicationRole?: AtlassianApplicationRoleRequest | undefined;
  readonly jiraUserApplication?: true | undefined;
  readonly jiraUserColumns?: true | undefined;
  readonly jiraIdentityExperimental?: true | undefined;
  readonly jiraProjectPriority?: true | undefined;
  readonly jiraHumanInput?: JiraHumanInputHttpRequest | undefined;
  readonly jiraAvatarImage?: true | undefined;
  // Closed JSON response shapes, or status only; every JSON mode shares the same byte cap.
  readonly expect:
    | "json"
    | "json-array"
    | "json-object-or-array"
    | "json-scalar"
    | "text-scalar"
    | "none"
    | "jira-email-template-zip";
}

export interface AtlassianWriteHttpDeps {
  readonly http: AtlassianHttpBodyPort;
  // Injected backoff sleep (real timer in production, recorded no-op in tests).
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  // Injected clock for the aggregate-deadline check. Defaults to Date.now; tests inject.
  readonly now?: (() => number) | undefined;
  // Optional cancellation for the whole write action (KEIKO-0318). Not required — the aggregate
  // deadline is the load-bearing bound.
  readonly signal?: AbortSignal | undefined;
}

export type AtlassianWriteHttpOutcome =
  | {
      readonly ok: true;
      readonly status: number;
      readonly body: Record<string, unknown> | undefined;
      readonly items?: readonly unknown[];
      /** Present only for the explicit json-scalar response mode; null, false and zero are values. */
      readonly scalar?: string | number | boolean | null;
      /** Private fixed-route archive bytes; never a model result, diagnostic or raw header. */
      readonly bytes?: Uint8Array<ArrayBuffer>;
      readonly applicationRoleVersion?: string;
    }
  | {
      readonly ok: false;
      readonly reason: AtlassianConnectorWriteFailureReason;
      readonly httpStatus?: number | undefined;
      /** Jira's own bounded explanation of a client error (#4176); never logged. */
      readonly remote?: JiraMutationFailureDetail;
    };

const UTF8_ENCODER = new TextEncoder();

/** Jira's `{ errorMessages, errors }` client-error body, bounded and control-free. */
function jiraRemoteErrors(bodyText: string): JiraMutationFailureDetail | undefined {
  const body = parseJsonRecord(bodyText);
  if (body === undefined) return undefined;
  const errors = asRecord(body.errors);
  const fieldErrors =
    errors === undefined
      ? []
      : Object.entries(errors).map(([fieldId, message]) => ({ fieldId, message }));
  return sanitizeJiraMutationFailureDetail({
    fromJira: true,
    fieldErrors,
    messages: body.errorMessages,
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 4xx→closed reason (D3: no retry); 5xx and everything else unclassified → unavailable.
function failureReasonForWriteStatus(status: number): AtlassianConnectorWriteFailureReason {
  if (status === 400) return "field-validation";
  if (status === 401) return "auth-failed";
  if (status === 403) return "permission-denied";
  if (status === 404) return "not-found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate-limited";
  return "unavailable";
}

// Read retries retain D3's bounded pacing; a mutation never enters the retry loop.
function isRetryable(method: AtlassianWriteHttpMethod, result: AtlassianHttpBodyResult): boolean {
  return (
    method === "GET" &&
    result.kind === "response" &&
    (result.status === 429 || (result.status >= 500 && result.status < 600))
  );
}

function classifyTransport(
  result: Extract<AtlassianHttpBodyResult, { kind: "timeout" | "network-error" }>,
  initial: AtlassianHttpBodyResult,
): AtlassianWriteHttpOutcome {
  // A lost retry does not erase the response that triggered the retry.
  return {
    ok: false,
    reason: result.kind === "timeout" ? "timeout" : "unavailable",
    ...(initial.kind === "response" ? { httpStatus: initial.status } : {}),
  };
}

function failureReason(
  result: Extract<AtlassianHttpBodyResult, { kind: "response" }>,
): AtlassianConnectorWriteFailureReason {
  return identityDecisionReason(result) ?? failureReasonForWriteStatus(result.status);
}

function classifyFailure(
  result: Extract<AtlassianHttpBodyResult, { kind: "response" }>,
): AtlassianWriteHttpOutcome {
  const remote =
    result.status >= 400 && result.status < 500 && !result.truncated
      ? jiraRemoteErrors(result.bodyText)
      : undefined;
  return {
    ok: false,
    reason: failureReason(result),
    httpStatus: result.status,
    ...(remote === undefined ? {} : { remote }),
  };
}

/** Jira serves some scalar resources (getAvailableMetrics, mypreferences) as text/plain. A JSON
 * string is unquoted; anything else is the literal text, bounded and free of control characters
 * other than line breaks and tabs. */
function hasForbiddenControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const lineBreakOrTab = code === 0x09 || code === 0x0a || code === 0x0d;
    if ((code < 0x20 && !lineBreakOrTab) || code === 0x7f) return true;
  }
  return false;
}
function plainTextScalar(bodyText: string): string | undefined {
  if (hasForbiddenControl(bodyText)) return undefined;
  const decoded = parseAtlassianJsonValue(bodyText);
  return typeof decoded === "string" ? decoded : bodyText;
}
type JsonResponsePayload = Pick<
  Extract<AtlassianWriteHttpOutcome, { readonly ok: true }>,
  "body" | "items" | "scalar"
>;
function jsonResponsePayload(
  bodyText: string,
  expect: Exclude<AtlassianWriteHttpRequest["expect"], "none" | "jira-email-template-zip">,
): JsonResponsePayload | undefined {
  switch (expect) {
    case "json-array": {
      const items = parseJsonArray(bodyText);
      return items === undefined ? undefined : { body: undefined, items };
    }
    case "text-scalar": {
      const scalar = plainTextScalar(bodyText);
      return scalar === undefined ? undefined : { body: undefined, scalar };
    }
    case "json-scalar": {
      const scalar = parseJsonScalar(bodyText);
      return scalar === undefined ? undefined : { body: undefined, scalar };
    }
    case "json-object-or-array":
      return parseJsonObjectOrArray(bodyText);
    case "json": {
      const body = parseJsonRecord(bodyText);
      return body === undefined ? undefined : { body };
    }
  }
}
function classifyResponse(
  result: Extract<AtlassianHttpBodyResult, { kind: "response" }>,
  expect: AtlassianWriteHttpRequest["expect"],
): AtlassianWriteHttpOutcome {
  if (result.status < 200 || result.status >= 300) return classifyFailure(result);
  if (expect === "none") return { ok: true, status: result.status, body: undefined };
  if (expect === "jira-email-template-zip") return classifyArchive(result);
  const parsed = result.truncated ? undefined : jsonResponsePayload(result.bodyText, expect);
  return parsed === undefined
    ? { ok: false, reason: "malformed-payload", httpStatus: result.status }
    : { ok: true, status: result.status, ...parsed };
}

function classifyArchive(
  result: Extract<AtlassianHttpBodyResult, { kind: "response" }>,
): AtlassianWriteHttpOutcome {
  if (result.truncated || result.bodyBytes > JIRA_ATTACHMENT_MAX_BYTES)
    return { ok: false, reason: "bounds-exceeded", httpStatus: result.status };
  const bytes = result.archiveBytes;
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength !== result.bodyBytes ||
    result.bodyText !== ""
  )
    return { ok: false, reason: "malformed-payload", httpStatus: result.status };
  return { ok: true, status: result.status, body: undefined, bytes };
}

/** A request without effect: every GET, and Jira's search resource, which takes its query by POST. */
function isRead(request: AtlassianWriteHttpRequest): boolean {
  if (request.method === "GET") return true;
  return request.method === "POST" && new URL(request.url).pathname.endsWith("/rest/api/2/search");
}
function responseCap(request: AtlassianWriteHttpRequest): number {
  if (request.expect === "jira-email-template-zip") return JIRA_ATTACHMENT_MAX_BYTES;
  return isRead(request) ? ATLASSIAN_READ_RESPONSE_MAX_BYTES : ATLASSIAN_WRITE_RESPONSE_MAX_BYTES;
}

async function issueOnce(
  deps: AtlassianWriteHttpDeps,
  request: AtlassianWriteHttpRequest,
  timeoutMs: number,
): Promise<AtlassianHttpBodyResult> {
  const native: AtlassianHttpBodyRequest = {
    method: request.method,
    url: request.url,
    timeoutMs,
    maxBodyBytes: responseCap(request),
    // Cancellation reaches the transport so an abort tears down the in-flight request.
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  };
  // This closed projection preserves absence and never forwards arbitrary request properties.
  for (const field of [
    "bodyJson",
    "expectsCreationReceipt",
    "upload",
    "jiraExperimental",
    "jiraPermissionAttribute",
    "jiraEmailTemplateArchive",
    "jiraApplicationRole",
    "jiraUserApplication",
    "jiraUserColumns",
    "jiraIdentityExperimental",
    "jiraProjectPriority",
    "jiraHumanInput",
    "jiraAvatarImage",
  ] as const) {
    const value = request[field];
    if (value !== undefined) Object.assign(native, { [field]: value });
  }
  return deps.http(native);
}

// KEIKO-0318: clamp the per-request timeout to whatever budget the aggregate deadline still
// permits, but never below a small floor that guarantees the request has time to arrive.
const PER_REQUEST_TIMEOUT_FLOOR_MS = 1_000;
function clampedPerRequestTimeoutMs(
  deadlineAt: number,
  now: () => number,
  ceilingMs: number = ATLASSIAN_WRITE_ACTION_TIMEOUT_MS,
): number {
  const remaining = deadlineAt - now();
  return Math.max(PER_REQUEST_TIMEOUT_FLOOR_MS, Math.min(ceilingMs, remaining));
}
function requestTimeoutCeilingMs(request: AtlassianWriteHttpRequest): number {
  return request.upload === undefined
    ? ATLASSIAN_WRITE_ACTION_TIMEOUT_MS
    : ATLASSIAN_UPLOAD_ACTION_TIMEOUT_MS;
}

// KEIKO-0318: refuse to sleep past the aggregate deadline OR while a caller-requested abort is
// pending. Returns the reason the retry loop must stop, or undefined when a next attempt is safe.
function reasonToStopRetrying(
  now: () => number,
  isAborted: () => boolean,
  deadlineAt: number,
  delay: number,
  phase: "before-sleep" | "after-sleep",
): "deadline" | "aborted" | undefined {
  if (phase === "before-sleep") {
    if (now() + delay > deadlineAt) return "deadline";
    if (isAborted()) return "aborted";
    return undefined;
  }
  if (isAborted()) return "aborted";
  if (now() >= deadlineAt) return "deadline";
  return undefined;
}

interface RetryLoop {
  readonly deps: AtlassianWriteHttpDeps;
  readonly request: AtlassianWriteHttpRequest;
  readonly deadlineAt: number;
  readonly now: () => number;
  readonly isAborted: () => boolean;
  readonly sleep: (ms: number) => Promise<void>;
}

/** One retry step: attempts run one after another as a tail call, never in parallel. */
async function retryFrom(
  loop: RetryLoop,
  result: AtlassianHttpBodyResult,
  attempt: number,
): Promise<AtlassianHttpBodyResult> {
  const { deps, request, deadlineAt, now, isAborted, sleep } = loop;
  if (attempt >= ATLASSIAN_SYNC_RETRY_MAX_ATTEMPTS || !isRetryable(request.method, result))
    return result;
  const retryAfterMs = result.kind === "response" ? result.retryAfterMs : undefined;
  const delay = retryDelayMs(attempt, retryAfterMs);
  if (reasonToStopRetrying(now, isAborted, deadlineAt, delay, "before-sleep") !== undefined)
    return result;
  await sleep(delay);
  if (reasonToStopRetrying(now, isAborted, deadlineAt, delay, "after-sleep") !== undefined)
    return result;
  const next = await issueOnce(
    deps,
    request,
    clampedPerRequestTimeoutMs(deadlineAt, now, requestTimeoutCeilingMs(request)),
  );
  return retryFrom(loop, next, attempt + 1);
}

function driveRetryLoop(
  deps: AtlassianWriteHttpDeps,
  request: AtlassianWriteHttpRequest,
  initial: AtlassianHttpBodyResult,
  deadlineAt: number,
  now: () => number,
  isAborted: () => boolean,
  sleep: (ms: number) => Promise<void>,
): Promise<AtlassianHttpBodyResult> {
  return retryFrom({ deps, request, deadlineAt, now, isAborted, sleep }, initial, 1);
}

// A body over its byte ceiling, or a body shape the method cannot carry, never reaches the port.
function requestBodyRefusal(
  request: AtlassianWriteHttpRequest,
): Extract<AtlassianWriteHttpOutcome, { ok: false }> | undefined {
  if (!validArchiveRequest(request)) return { ok: false, reason: "malformed-payload" };
  if (request.bodyJson !== undefined && !new Set(["POST", "PUT"]).has(request.method))
    return { ok: false, reason: "malformed-payload" };
  if (request.upload !== undefined) {
    if (request.method !== "POST" || request.bodyJson !== undefined)
      return { ok: false, reason: "malformed-payload" };
    return request.upload.bytes.byteLength > ATLASSIAN_HTTP_UPLOAD_MAX_BYTES
      ? { ok: false, reason: "bounds-exceeded" }
      : undefined;
  }
  return request.bodyJson !== undefined &&
    UTF8_ENCODER.encode(request.bodyJson).byteLength > ATLASSIAN_HTTP_REQUEST_BODY_MAX_BYTES
    ? { ok: false, reason: "bounds-exceeded" }
    : undefined;
}

function validArchiveRequest(
  request: Omit<AtlassianWriteHttpRequest, "jiraEmailTemplateArchive"> & {
    readonly jiraEmailTemplateArchive?: unknown;
  },
): boolean {
  if (request.jiraEmailTemplateArchive === undefined)
    return request.expect !== "jira-email-template-zip";
  if (
    request.jiraEmailTemplateArchive !== true ||
    request.bodyJson !== undefined ||
    request.jiraExperimental !== undefined ||
    request.jiraPermissionAttribute !== undefined
  )
    return false;
  return archiveRequestShape(request);
}
function archiveRequestShape(
  request: Pick<AtlassianWriteHttpRequest, "method" | "expect" | "upload">,
): boolean {
  if (request.method === "GET")
    return request.expect === "jira-email-template-zip" && request.upload === undefined;
  return (
    request.method === "POST" &&
    request.expect === "none" &&
    request.upload?.contentType === "application/zip" &&
    request.upload.bytes instanceof Uint8Array
  );
}

// Execute one bounded write-lane request with the method-aware D3 retry discipline. Returns a
// typed, content-free outcome; never throws for provider or transport failures.
export async function executeAtlassianWriteRequest(
  deps: AtlassianWriteHttpDeps,
  request: AtlassianWriteHttpRequest,
): Promise<AtlassianWriteHttpOutcome> {
  const refusal = requestBodyRefusal(request);
  if (refusal !== undefined) return refusal;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? ((): number => Date.now());
  const deadlineAt = now() + ATLASSIAN_WRITE_ACTION_TOTAL_TIMEOUT_MS;
  const isAborted = (): boolean => deps.signal?.aborted === true;
  if (isAborted()) return { ok: false, reason: "timeout" };
  const initial = await issueOnce(
    deps,
    request,
    clampedPerRequestTimeoutMs(deadlineAt, now, requestTimeoutCeilingMs(request)),
  );
  const result = await driveRetryLoop(deps, request, initial, deadlineAt, now, isAborted, sleep);
  if (result.kind !== "response") return classifyTransport(result, initial);
  const classified = classifyResponse(result, request.expect);
  if (
    request.jiraApplicationRole === "version" &&
    classified.ok &&
    isAtlassianApplicationRoleVersion(result.applicationRoleVersion)
  )
    return { ...classified, applicationRoleVersion: result.applicationRoleVersion };
  return classified;
}
