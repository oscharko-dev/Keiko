/**
 * Shared BFF fetch scaffold for the keiko-ui `lib/*-api.ts` modules (GEN-DUP-NEAR-004).
 *
 * Every satellite API client (api.ts, memory-api.ts, local-knowledge-api.ts, browser-api.ts,
 * quality-intelligence-api.ts, figma-snapshot-api.ts, commands-api.ts, container-api.ts,
 * task-workspace-api.ts, terminal-api.ts) had copy-pasted the same request scaffold: same-origin
 * relative paths, `Accept: application/json`, the CSRF header + JSON content-type on state-changing
 * methods, a `{ error: { code, message } }` envelope parse on non-2xx, and (mostly) a 204 → undefined
 * short-circuit. This helper is the SUPERSET of all those behaviors so each satellite can delegate to
 * it without any site regressing:
 *
 *  - Headers (union of the two historical styles):
 *      * `Accept: application/json` always.
 *      * `Content-Type: application/json` on state-changing methods AND whenever a body is present
 *        (the memory-api / local-knowledge-api `buildHeaders` rule).
 *      * `X-Keiko-CSRF: 1` on state-changing methods.
 *      * caller-supplied `init.headers` win last (the api.ts / browser-api.ts spread rule), so a
 *        caller can still override Accept for a non-JSON route.
 *  - Non-2xx → `ApiError(code, message, status)` parsed from the `{ error: { code, message } }`
 *    envelope; on an unparseable body the code is `INTERNAL` and the message comes from
 *    `opts.parseFailureMessage(status)` (default the machine `HTTP <status>` string;
 *    local-knowledge-api passes its friendly message — uiux-fix F033/C064).
 *  - `opts.enrichError` runs on the thrown ApiError before it is raised, with the parsed envelope
 *    (or `undefined` on a parse failure), so task-workspace-api can attach `.failureClass`.
 *  - 204 → `undefined as T` (always; folding this into the three former non-204 modules — memory,
 *    quality-intelligence, figma — is a safe-forward improvement).
 *  - On 2xx with a body: `res.json()`, optionally routed through `opts.validator` so Git routes keep
 *    contract-validating (throwing `ApiError('CONTRACT_VALIDATION_FAILED', …, 502)`).
 *  - On a 403 `DENIED`: a restarted BFF invalidates its in-memory app session (ADR-0141 D5), so a
 *    managed-task-workspace read was denied forever — the client never re-paired. The shared
 *    `repairLocalCodingAppSession()` runs once per denial burst, and a safe read (GET/HEAD) is
 *    replayed exactly once; a write is never replayed. `opts.repairSession: false` opts a request
 *    out (the app-session requests themselves).
 *
 * `ApiError` is imported FROM ./api (one-way): api.ts owns the canonical error class and MUST NOT
 * import this module (that would be a cycle). `repairLocalCodingAppSession` is loaded with a dynamic
 * `import()` inside the repair path below, for the same reason: `./coding-app-session-client` imports
 * `bffFetchJson` FROM this module, so a static import back here would be a cycle.
 */

import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { ApiError } from "./api";
import { reinspectSessionAfterMutationRefusal } from "./bff-session-reinspection";
import {
  buildBffHeaders,
  CORRELATION_HEADER,
  newClientCorrelationId,
  recordResponseCorrelationId,
} from "./bff-correlation";
import {
  reportClientDiagnostic,
  type ClientDiagnosticSessionRepairReport,
} from "./client-diagnostics";
import { clientErrorSummary } from "./client-error-summary";
import { coalescedFetch, mayJoinInflightRead } from "./inflight-reads";

// Re-exported for the consumers that import these from "./http" (SelectionAwareWorkspaceHosts.tsx,
// coding-app-session-channel-api.ts, GitClientWindow.tsx, AddRepositoryDialog.tsx). The
// implementation lives in ./bff-correlation so this file and ./api can both depend on it without the
// module cycle documented above.
export {
  CORRELATION_HEADER,
  newClientCorrelationId,
  responseCorrelationIdOf,
} from "./bff-correlation";

// The `{ error: { code, message, … } }` envelope every BFF route returns on a non-2xx. Extra
// fields (e.g. task-workspace `failureClass`) are surfaced to `opts.enrichError`.
export interface BffErrorEnvelope {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly [key: string]: unknown;
  };
}

export interface BffResponseMetadata {
  readonly headers: Headers;
  /** Monotonic timestamp when fetch yields headers, before reading the body. */
  readonly receivedAtMs: number;
}

export interface BffFetchOptions<T> {
  /**
   * Contract validator for the route's success body (Step-01 Git validators). When supplied the
   * parsed 2xx body and actual response metadata are routed through it; a failure throws
   * `ApiError('CONTRACT_VALIDATION_FAILED')`.
   */
  readonly validator?: (path: string, value: unknown, response: BffResponseMetadata) => T;
  /**
   * Message used when the non-2xx body is not a parseable error envelope. Defaults to the machine
   * `HTTP <status>` string. local-knowledge-api passes a friendly message (uiux-fix F033/C064).
   */
  readonly parseFailureMessage?: (status: number) => string;
  /**
   * Hook invoked on the thrown `ApiError` just before it is raised, with the parsed envelope (or
   * `undefined` when the body was not a parseable envelope). Lets a caller attach extra typed fields
   * — e.g. task-workspace-api copies `error.failureClass` off the envelope onto the ApiError.
   */
  readonly enrichError?: (error: ApiError, envelope: BffErrorEnvelope | undefined) => void;
  /** Called after a mutation starts in the transport, before its outcome is known. */
  readonly onWriteDispatched?: (() => void) | undefined;
  /**
   * `false` for the app-session requests themselves (pair, local session): their denial is final,
   * and a repair started from inside the repair would join its own attempt and never settle.
   */
  readonly repairSession?: boolean;
  /**
   * The correlation id this request carries, when the caller must name it in evidence (the session
   * repair's own request, a replay that joins the denied request's timeline). Minted otherwise.
   */
  readonly correlationId?: string;
  /**
   * A mount-time read that several panes issue at once may share one network request with an
   * identical read still in flight (`inflight-reads.ts`). Opt in only for an idempotent read where
   * a response a few milliseconds old is as good as a fresh one; a deliberate refresh never opts
   * in. Ignored when the caller names its correlation id or owns the abort signal.
   */
  readonly shareInflight?: boolean;
  /**
   * A session channel's constant unpaired projection. The BFF refuses every unpaired browser
   * request at ingress (ADR-0141), so a window whose session is gone (a restarted Keiko) and could
   * not be repaired reads this projection, one stated pairing state instead of a per-surface
   * failure (U-22).
   */
  readonly unpairedProjection?: () => T;
}

function defaultParseFailureMessage(status: number): string {
  return `HTTP ${status.toString()}`;
}

/**
 * The shared BFF fetch scaffold. Kept as a referenceable generic function so satellite modules can
 * bind it as their `fetchImpl = bffFetchJson<T>` default-param test seam.
 */
function isBffErrorEnvelope(value: unknown): value is BffErrorEnvelope {
  if (typeof value !== "object" || value === null || !("error" in value)) return false;
  const error: unknown = value.error;
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    "message" in error &&
    typeof error.message === "string"
  );
}

interface BffErrorBody {
  readonly code: string;
  readonly message: string;
  readonly envelope: BffErrorEnvelope | undefined;
}

// The `{ error: { code, message } }` envelope of a non-2xx body, or the classified fallback when
// the body is not one. A body that is JSON but not the envelope (an empty object, a bare string) is
// a parse failure too: it must never be read as one, or the read itself throws a TypeError that
// replaces the classified error the caller is about to render. The body itself never leaves here.
export async function parseBffErrorBody<T>(
  res: Response,
  opts: BffFetchOptions<T> | undefined,
): Promise<BffErrorBody> {
  const fallback: BffErrorBody = {
    code: "INTERNAL",
    message: (opts?.parseFailureMessage ?? defaultParseFailureMessage)(res.status),
    envelope: undefined,
  };
  try {
    const parsed: unknown = await res.json();
    if (!isBffErrorEnvelope(parsed)) return fallback;
    return { code: parsed.error.code, message: parsed.error.message, envelope: parsed };
  } catch {
    // parse failure — keep the (possibly friendly) fallback message, never log the body
    return fallback;
  }
}

function sendBffRequest<T>(
  path: string,
  init: RequestInit | undefined,
  opts: BffFetchOptions<T> | undefined,
  correlationId: string,
): Promise<Response> {
  return coalescedFetch(
    path,
    { ...init, headers: buildBffHeaders(init, correlationId) },
    {
      joinable: mayJoinInflightRead({
        shareInflight: opts?.shareInflight,
        correlationId: opts?.correlationId,
        signal: init?.signal,
      }),
      onWriteDispatched: isReplayableRead(init) ? undefined : opts?.onWriteDispatched,
    },
  );
}

async function performBffFetch<T>(
  path: string,
  init: RequestInit | undefined,
  opts: BffFetchOptions<T> | undefined,
): Promise<T> {
  const correlationId = opts?.correlationId ?? newClientCorrelationId();
  const res = await sendBffRequest(path, init, opts, correlationId);
  const receivedAtMs = performance.now();

  if (!res.ok) {
    const { code, message, envelope } = await parseBffErrorBody(res, opts);
    const error = new ApiError(code, message, res.status);
    // RB-6: attach the correlation id the failure is traceable by — prefer the server's echoed id
    // (header or envelope), else the client id we sent (the server honours it). Surfaces as a
    // copyable support id and never regresses the { code, message } envelope contract.
    const envelopeId = envelope?.error.correlationId;
    error.correlationId =
      res.headers.get(CORRELATION_HEADER) ??
      (typeof envelopeId === "string" ? envelopeId : correlationId);
    // The hook decorates the classified error; a hook that throws on an unexpected envelope shape
    // must not replace that error with its own — the caller would then render a raw TypeError.
    try {
      opts?.enrichError?.(error, envelope);
    } catch (hookError) {
      // The ApiError below already carries code, status and correlation id, so the request stays
      // renderable — but the CLASSIFICATION step failed, and the hook is the only place
      // `failureClass` is attached. Swallowing that silently made every refusal of a broken hook
      // degrade to an unclassified error with nothing recording why (AGENTS.md §7/§8, #3381
      // review). Body-free: the hook's error class and the failed request's correlation id.
      reportClientDiagnostic(
        `[keiko] bff error enrichment failed: ${clientErrorSummary(hookError)}`,
        {
          correlationId: error.correlationId,
        },
      );
    }
    throw error;
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const value = (await res.json()) as unknown;
  recordResponseCorrelationId(value, res.headers.get(CORRELATION_HEADER));
  if (opts?.validator === undefined) return value as T;
  try {
    return opts.validator(path, value, { headers: res.headers, receivedAtMs });
  } catch (error) {
    // RB-6 (#2768): a contract-validation failure is as traceable as a non-2xx — the request DID
    // reach the server and produced a server-side record under this id. Attaching it here, at the
    // layer that owns the correlation id, means every validator gets it without each one having to
    // thread the id through; a validator throwing a coded ApiError otherwise reached the surface
    // with no support id at all.
    if (error instanceof ApiError && error.correlationId === undefined) {
      error.correlationId = res.headers.get(CORRELATION_HEADER) ?? correlationId;
    }
    throw error;
  }
}

// A stale app session after a BFF restart answers 403 `DENIED` (ADR-0141 D5; `resolveRequestRoot`'s
// `managed-root-session-authority-missing`), but so does a genuine refusal: an EACCES/EPERM file, a
// denied sensitive path, an unclaimed managed root. The client cannot tell them apart. Every other
// 403 code (`PATH_ESCAPE`, `HOT_EXIT_REF_MISMATCH`, …) is a refusal a session cannot change.
// Exported so a surface that reads a root names this refusal instead of re-deriving it: once the
// one session repair below has run, a `DENIED` that still reaches the caller is the server's access
// decision — the Git window shows its code, and the Coding Workbench names it (#3873 F1).
export function isDeniedError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 403 && error.code === "DENIED";
}

// Only a safe read may run twice. A denied write may have started before it was refused (a
// multi-file write hitting EACCES), so replaying it could apply part of it again.
function isReplayableRead(init: RequestInit | undefined): boolean {
  const method = (init?.method ?? "GET").toUpperCase();
  return method === "GET" || method === "HEAD";
}

const HTTP_STATUS_ERROR_KINDS: Readonly<Record<number, ActivityLogErrorKind>> = {
  401: "authority-denied",
  403: "authority-denied",
  408: "timeout",
  409: "conflict",
  429: "rate-limited",
  499: "cancelled",
  500: "internal",
};

// Serialized/streamed notices lack an HTTP status. Classify only explicit stable codes; keep
// previously accepted generic aliases readable in stored errors. This map never parses prose.
const BFF_CODE_ERROR_KINDS: ReadonlyMap<string, ActivityLogErrorKind> = new Map([
  ["GATEWAY_TIMEOUT", "timeout"],
  ["DESKTOP_CHAT_STREAM_STALLED", "timeout"],
  ["REQUEST_CANCELLED", "cancelled"],
  ["GROUNDING_SCOPE_CHANGED", "conflict"],
  ["JIRA_AUTHENTICATION_FAILED", "authority-denied"],
  ["PAYLOAD_TOO_LARGE", "invalid-request"],
  ["INVALID_REQUEST", "invalid-request"],
  ["VALIDATION_FAILED", "invalid-request"],
  ["STATE_UNAVAILABLE", "unavailable"],
  // The model budget must change before retrying these requests; neither is a transport outage.
  ["GATEWAY_CONTEXT_OVERFLOW", "invalid-request"],
  ["GATEWAY_ATTEMPT_ADMISSION_DENIED", "authority-denied"],
  ["GATEWAY_OUTPUT_EXHAUSTED", "invalid-request"],
  ["CONVERSATION_OVERSIZED_CONTEXT", "invalid-request"],
  ["NO_MODEL", "unavailable"],
  ["BAD_REQUEST", "invalid-request"],
  ["CLARIFICATION_NEEDED", "invalid-request"],
  ["NOT_FOUND", "invalid-request"],
  ["DENIED", "authority-denied"],
  ["FORBIDDEN", "authority-denied"],
  ["UNAUTHORIZED", "authority-denied"],
  ["CONFLICT", "conflict"],
  ["RATE_LIMITED", "rate-limited"],
  ["CANCELLED", "cancelled"],
  ["TIMEOUT", "timeout"],
  ["INTERNAL", "internal"],
  ["UNAVAILABLE", "unavailable"],
  ["GATEWAY_UNAVAILABLE", "unavailable"],
]);

/** Classifies serialized BFF notices without guessing from their human-readable message. */
export function bffCodeErrorKind(code: string | undefined): ActivityLogErrorKind {
  if (code === GIT_READ_TIMEOUT) return "timeout";
  return code === undefined ? "unknown" : (BFF_CODE_ERROR_KINDS.get(code) ?? "unknown");
}

const GIT_READ_TIMEOUT = "GIT_READ_TIMEOUT";

/** A Git deadline can arrive in an unavailable read, a correlated HTTP failure,
 * or the browser's own deadline while waiting for the server. */
export function isGitReadTimeout(value: unknown): boolean {
  if (value instanceof DOMException) return value.name === "TimeoutError";
  if (typeof value !== "object" || value === null) return false;
  if ("code" in value && value.code === GIT_READ_TIMEOUT) return true;
  return (
    "available" in value &&
    value.available === false &&
    "reason" in value &&
    value.reason === "timeout"
  );
}

/**
 * The closed error kind of a failed BFF request, for evidence (#3557 review): an HTTP refusal by its
 * status, a cancellation, a transport failure. Never the error's message.
 */
function apiErrorKind(error: ApiError): ActivityLogErrorKind {
  // The local app session is valid; a revoked Jira credential invalidated this turn's binding.
  // Its 409 must retain the same authentication classification after serialization.
  if (error.code === "JIRA_AUTHENTICATION_FAILED") return bffCodeErrorKind(error.code);
  if (error.status === 504 && isGitReadTimeout(error)) return "timeout";
  const exact = HTTP_STATUS_ERROR_KINDS[error.status];
  if (exact !== undefined) return exact;
  if (error.status >= 500) return "unavailable";
  return error.status >= 400 ? "invalid-request" : bffCodeErrorKind(error.code);
}
export function bffRequestErrorKind(error: unknown): ActivityLogErrorKind {
  if (error instanceof ApiError) return apiErrorKind(error);
  if (error instanceof DOMException && error.name === "TimeoutError") return "timeout";
  if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
  // `fetch` rejects a transport failure (refused connection, lost network) with a TypeError.
  return error instanceof TypeError ? "unavailable" : "unknown";
}

// The denied request, the repair and the replay are three requests; this report links them on the
// denied request's timeline (the replay reuses its id), names the outcome, and classifies the step
// that failed (#3557 review).
function reportSessionRepair(
  outcome: ClientDiagnosticSessionRepairReport["outcome"],
  deniedCorrelationId: string,
  repairCorrelationId: string,
  errorKind?: ActivityLogErrorKind,
): void {
  // i18n-exempt: body-free diagnostic message for the activity log, never rendered
  reportClientDiagnostic(`[keiko] stale session repair: ${outcome}`, {
    correlationId: deniedCorrelationId,
    sessionRepairReport: {
      outcome,
      repairCorrelationId,
      ...(errorKind === undefined ? {} : { errorKind }),
    },
  });
}

async function repairAndReplay<T>(
  denied: ApiError,
  path: string,
  init: RequestInit | undefined,
  opts: BffFetchOptions<T> | undefined,
): Promise<T> {
  const { repairLocalCodingAppSessionWithEvidence } = await import("./coding-app-session-client");
  const repair = await repairLocalCodingAppSessionWithEvidence(init?.signal ?? undefined);
  init?.signal?.throwIfAborted();
  const deniedCorrelationId = denied.correlationId ?? newClientCorrelationId();
  if (!repair.repaired) {
    reportSessionRepair(
      "repair-failed",
      deniedCorrelationId,
      repair.correlationId,
      repair.errorKind,
    );
    throw denied;
  }
  if (!isReplayableRead(init)) {
    // The write stays refused as it was: the original denial is the failure.
    reportSessionRepair(
      "replay-skipped",
      deniedCorrelationId,
      repair.correlationId,
      "authority-denied",
    );
    throw denied;
  }
  try {
    const value = await performBffFetch(path, init, {
      ...opts,
      correlationId: deniedCorrelationId,
    });
    reportSessionRepair("replayed", deniedCorrelationId, repair.correlationId);
    return value;
  } catch (replayError) {
    reportSessionRepair(
      "replay-failed",
      deniedCorrelationId,
      repair.correlationId,
      bffRequestErrorKind(replayError),
    );
    throw replayError;
  }
}

export function isBrowserSessionRequired(error: unknown): error is ApiError {
  return (
    error instanceof ApiError && error.status === 401 && error.code === "BROWSER_SESSION_REQUIRED"
  );
}

function canRepairSession(error: unknown): error is ApiError {
  return isDeniedError(error) || isBrowserSessionRequired(error);
}

/**
 * `performBffFetch`, self-healing a stale app session: on an authority refusal it runs the shared
 * `repairLocalCodingAppSession` (one local-session request per denial burst, a no-op on a valid
 * cookie) and replays a safe read exactly once, under the denied request's own correlation id. A
 * write is never replayed; the repair still runs, so the user's next attempt carries the session.
 * The replay's own result is returned as-is and a failed repair returns the original error, so this
 * never loops. A genuine denial costs one repeated read. Every repair outcome is reported.
 */
export async function bffFetchJson<T>(
  path: string,
  init?: RequestInit,
  opts?: BffFetchOptions<T>,
): Promise<T> {
  try {
    return await repairingBffFetch(path, init, opts);
  } catch (error) {
    if (opts?.unpairedProjection === undefined || !isBrowserSessionRequired(error)) throw error;
    return opts.unpairedProjection();
  }
}

async function repairingBffFetch<T>(
  path: string,
  init: RequestInit | undefined,
  opts: BffFetchOptions<T> | undefined,
): Promise<T> {
  try {
    return await performBffFetch(path, init, opts);
  } catch (error) {
    if (error instanceof ApiError && opts?.repairSession !== false && !canRepairSession(error))
      await reinspectSessionAfterMutationRefusal(error, init?.method, path);
    if (!canRepairSession(error) || opts?.repairSession === false) throw error;
    return repairAndReplay(error, path, init, opts);
  }
}
