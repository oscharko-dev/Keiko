import { ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS } from "./activity-line-fields.js";
import { DECLARED_MODEL_MODES } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import {
  activityLogErrorKindOr,
  activityLogEvent,
  defineActivityLogOperation,
  recordActivityLogLoss,
  type ActivityLogFields,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { providerErrorDetail } from "@oscharko-dev/keiko-model-gateway";

import { editDiagnosticCode } from "./editor/editFileDiagnostic.js";
import { isValidCorrelationId } from "./correlation.js";
import {
  ROLLBACK_INCOMPLETE_MESSAGE,
  WRITE_ROLLED_BACK_MESSAGE,
} from "./editor/changesetWriteFailure.js";

import {
  contentFreeErrorClass,
  machineToken,
  safeProperty,
  closeReasonVocabulary,
  redactLogFields,
  reportServerLogFailure,
  type ServerLogEvent,
  createActivityLogSink,
  resolveActivityLogStateDir,
  causeChain,
  keikoStackFrames,
} from "@oscharko-dev/keiko-activity-log";
import { redactRoutePath } from "./observability/route-template.js";

const SERVER_DIAGNOSTIC_STAGES = ["grounded-pack-validation", "grounded-turn-completion"] as const;
export type ServerDiagnosticStage = (typeof SERVER_DIAGNOSTIC_STAGES)[number];
const DIAGNOSTIC_STAGE_SET: ReadonlySet<string> = new Set(SERVER_DIAGNOSTIC_STAGES);

const RUNTIME_STARTUP_FAILURES = [
  "database-open-failed",
  "filesystem-access-denied",
  "filesystem-path-missing",
  "listener-unavailable",
  "module-load-failed",
  "multiple-startup-errors",
  "no-startup-output",
  "startup-output-incomplete",
  "unclassified-startup-output",
] as const;
export type RuntimeStartupFailure = (typeof RUNTIME_STARTUP_FAILURES)[number];

const RUNTIME_STARTUP_PHASES = ["awaiting-sidecar-readiness"] as const;
type RuntimeStartupPhase = (typeof RUNTIME_STARTUP_PHASES)[number];

export const RUNTIME_STARTUP_ERRNOS = ["EACCES", "EPERM", "ENOENT"] as const;
type RuntimeStartupErrno = (typeof RUNTIME_STARTUP_ERRNOS)[number];

export const RUNTIME_STARTUP_FS_OPERATIONS = [
  "access",
  "mkdir",
  "open",
  "read",
  "realpath",
  "rename",
  "stat",
  "unlink",
  "write",
] as const;
export type RuntimeStartupFsOperation = (typeof RUNTIME_STARTUP_FS_OPERATIONS)[number];

export const RUNTIME_STARTUP_PATH_ROLES = [
  "run-config",
  "run-state",
  "run-home",
  "run-temp",
  "workspace",
  "runtime-image",
] as const;
export type RuntimeStartupPathRole = (typeof RUNTIME_STARTUP_PATH_ROLES)[number];

const RUNTIME_STARTUP_PATH_DISPOSITIONS = [
  "omitted",
  "unsupported-form",
  "outside-known-roots",
  "conflicting",
] as const;
type RuntimeStartupPathDisposition = (typeof RUNTIME_STARTUP_PATH_DISPOSITIONS)[number];

export interface RuntimeStartupFields {
  readonly runtimeStartupFailure?: RuntimeStartupFailure | undefined;
  readonly runtimeStartupPhase?: RuntimeStartupPhase | undefined;
  readonly runtimeStartupErrno?: RuntimeStartupErrno | undefined;
  readonly runtimeStartupFsOperation?: RuntimeStartupFsOperation | undefined;
  readonly runtimeStartupPathRole?: RuntimeStartupPathRole | undefined;
  readonly runtimeStartupPathDisposition?: RuntimeStartupPathDisposition | undefined;
}

function diagnosticRuntimeStartupFields(record: ServerDiagnosticRecord): RuntimeStartupFields {
  const runtimeStartupFailure = RUNTIME_STARTUP_FAILURES.find(
    (reason) => reason === record.runtimeStartupFailure,
  );
  const runtimeStartupFsOperation =
    runtimeStartupFailure === "filesystem-access-denied"
      ? RUNTIME_STARTUP_FS_OPERATIONS.find((value) => value === record.runtimeStartupFsOperation)
      : undefined;
  const runtimeStartupPathRole =
    runtimeStartupFsOperation === undefined
      ? undefined
      : RUNTIME_STARTUP_PATH_ROLES.find((value) => value === record.runtimeStartupPathRole);
  return {
    runtimeStartupFailure,
    runtimeStartupPhase:
      runtimeStartupFailure === undefined
        ? undefined
        : RUNTIME_STARTUP_PHASES.find((value) => value === record.runtimeStartupPhase),
    runtimeStartupErrno:
      runtimeStartupFailure === "filesystem-access-denied" ||
      runtimeStartupFailure === "filesystem-path-missing"
        ? RUNTIME_STARTUP_ERRNOS.find((value) => value === record.runtimeStartupErrno)
        : undefined,
    runtimeStartupFsOperation,
    runtimeStartupPathRole,
    runtimeStartupPathDisposition:
      runtimeStartupFsOperation === undefined || runtimeStartupPathRole !== undefined
        ? undefined
        : RUNTIME_STARTUP_PATH_DISPOSITIONS.find(
            (value) => value === record.runtimeStartupPathDisposition,
          ),
  };
}

function diagnosticStage(value: unknown): ServerDiagnosticStage | undefined {
  return typeof value === "string" && DIAGNOSTIC_STAGE_SET.has(value)
    ? (value as ServerDiagnosticStage)
    : undefined;
}

export const PACK_VALIDATION_REASONS = [
  "schema-version",
  "stable-id",
  "scope",
  "query",
  "files",
  "excerpts",
  "budget",
  "omissions",
  "omissions-invalid-path",
  "omissions-overlap",
  "omissions-duplicate",
  "omissions-outside-scope",
  "uncertainty",
  "timestamp",
  "ledger",
  "diagnostics",
  "invalid-shape",
  "other",
] as const;
export type PackValidationReason = (typeof PACK_VALIDATION_REASONS)[number];
const PACK_VALIDATION_REASON_SET: ReadonlySet<string> = new Set(PACK_VALIDATION_REASONS);
const DIAGNOSTIC_OUTCOMES = [
  "request-failed",
  "source-skipped",
  "request-refused",
  "provider-busy",
  "request-cancelled",
  "routine",
] as const;

const SERVER_DIAGNOSTIC_FAILURE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "server.diagnostic.failure",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "diagnostics-log.diagnosticActivityLogEvent",
  fields: {
    diagnosticOperation: {
      type: "string",
      dataClass: "opaque-id",
      required: true,
      maxLength: 160,
    },
    diagnosticStage: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: SERVER_DIAGNOSTIC_STAGES,
    },
    runtimeStartupFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: RUNTIME_STARTUP_FAILURES,
    },
    runtimeStartupPhase: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: RUNTIME_STARTUP_PHASES,
    },
    runtimeStartupErrno: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: RUNTIME_STARTUP_ERRNOS,
    },
    runtimeStartupFsOperation: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: RUNTIME_STARTUP_FS_OPERATIONS,
    },
    runtimeStartupPathRole: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: RUNTIME_STARTUP_PATH_ROLES,
    },
    runtimeStartupPathDisposition: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: RUNTIME_STARTUP_PATH_DISPOSITIONS,
    },
    diagnosticOutcome: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: DIAGNOSTIC_OUTCOMES,
    },
    validationReasons: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      values: PACK_VALIDATION_REASONS,
      maxItems: 18,
    },
    violationCount: { type: "integer", dataClass: "count", required: false },
    validatorThrew: { type: "boolean", dataClass: "closed-enum", required: false },
    sourceIndex: { type: "integer", dataClass: "count", required: false },
    originalCode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["CONTEXT_PACK_OMISSIONS_INVALID"],
    },
    completionKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["conflict"],
    },
    diagnosticErrorClass: {
      type: "string",
      dataClass: "error-kind",
      required: true,
      maxLength: 64,
    },
    source: { type: "string", dataClass: "opaque-id", required: true, maxLength: 160 },
    code: { type: "string", dataClass: "opaque-id", required: false, maxLength: 256 },
    parentCorrelationId: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 128,
    },
    gatewayRequestId: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 160,
    },
    httpStatus: { type: "integer", dataClass: "count", required: false },
    retryAfterMs: { type: "integer", dataClass: "duration", required: false },
    deadlineMs: { type: "integer", dataClass: "duration", required: false },
    occurrenceCount: { type: "integer", dataClass: "count", required: false },
    frameBytes: { type: "integer", dataClass: "count", required: false },
    retainedModelCount: { type: "integer", dataClass: "count", required: false },
    unsupportedModelCount: { type: "integer", dataClass: "count", required: false },
    unverifiedEmbeddingModelCount: { type: "integer", dataClass: "count", required: false },
    droppedEmbeddingModelCount: { type: "integer", dataClass: "count", required: false },
    unverifiedChatModelCount: { type: "integer", dataClass: "count", required: false },
    droppedChatModelCount: { type: "integer", dataClass: "count", required: false },
    skippedChatModelCount: { type: "integer", dataClass: "count", required: false },
    chatSmokeRoundDeadlineMs: { type: "integer", dataClass: "duration", required: false },
    semanticSkippedCount: { type: "integer", dataClass: "count", required: false },
    semanticCandidateCount: { type: "integer", dataClass: "count", required: false },
    quarantinePruneFailedCount: { type: "integer", dataClass: "count", required: false },
    audioBytesBucket: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["empty", "q1-of-4", "q2-of-4", "q3-of-4", "q4-of-4", "over-limit"],
    },
    diagnosticSummary: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 256,
    },
    unsupportedReasons: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 16,
      values: [
        "chat",
        "completion",
        "responses",
        "embedding",
        "rerank",
        "image_generation",
        "audio_transcription",
        "audio_speech",
        "moderation",
        "unrecognised-mode",
        "not-chat-capable",
      ],
    },
    promptTokens: { type: "integer", dataClass: "count", required: false },
    completionTokens: { type: "integer", dataClass: "count", required: false },
    ...ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["server-diagnostic"],
  proofIds: ["server.diagnostic.failure.activity-log-line"],
  releaseImpact: "patch",
});

// Expected capability states and per-turn summaries are observations, never failure clusters.
const SERVER_DIAGNOSTIC_OBSERVATION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "server.diagnostic.observation",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "diagnostics-log.diagnosticObservationEvent",
  fields: {
    diagnosticOperation: { type: "string", dataClass: "opaque-id", required: true, maxLength: 160 },
    diagnosticErrorClass: {
      type: "string",
      dataClass: "error-kind",
      required: true,
      maxLength: 64,
    },
    source: { type: "string", dataClass: "opaque-id", required: true, maxLength: 160 },
    parentCorrelationId: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 128,
    },
    code: { type: "string", dataClass: "opaque-id", required: false, maxLength: 256 },
    semanticCandidateCount: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["server-diagnostic"],
  proofIds: ["server.diagnostic.observation.activity-log-line"],
  releaseImpact: "patch",
});

// The error-classification primitives below (`contentFreeErrorClass`, `safeProperty`,
// `machineToken`, and the shapes/sets they use) used to live in this file. They moved to
// `./observability/error-classification.js` (ADR-0173 D11) so `server-log.ts`'s `errorKindOf`
// could delegate to the same hardened reflection helpers instead of maintaining a second,
// less-hardened regex-based reader — `server-log.ts` cannot import THIS file (it already imports
// `server-log.ts` for `createFileServerLogSink`, so the reverse edge would cycle), but both can
// import a leaf that imports neither. Re-exported here so every import site that already reads
// `contentFreeErrorClass` (and friends) from `./diagnostics-log.js` keeps working unchanged.
export {
  contentFreeErrorClass,
  declaredErrorClassName,
  DECLARED_ERROR_CLASS_SHAPE,
  machineToken,
  MACHINE_TOKEN_SHAPE,
  safeProperty,
  SPECIFIC_BUILT_IN_ERROR_NAMES,
} from "@oscharko-dev/keiko-activity-log";
// Server-side operator diagnostics sink (RB-6 / GEN-OBS-DIAGNOSTICS-901/602/603, STATUS-403).
//
// Before this module the top-level route-error catch, the buffered-send rethrow, and the streamed
// mid-stream failure all discarded the underlying cause: an unexpected throw became an opaque 500 (or
// a relabelled `GATEWAY_ERROR` SSE frame) with the error object dropped and nothing logged anywhere.
// This module turns those failures into a structured, correlation-keyed operator record. It never
// surfaces raw content to the browser; the response body stays opaque and the record is emitted only
// to the server's own diagnostic channel. `defaultServerDiagnosticSink` — the one production sink,
// and the only code that writes a record to stderr and the activity log — is the redaction-safe
// choke point: it sanitizes the record's correlation ids itself, so a caller that invokes
// `.record()` directly is protected exactly like one that goes through `emitServerDiagnostic`.

export interface ServerDiagnosticRecord extends RuntimeStartupFields {
  readonly correlationId: string;
  // The correlation id of the request/run that SPAWNED this one, set only when this record
  // belongs to a background job/HarnessEvent run whose own `correlationId` was minted fresh at
  // that job's start (ADR-0173 D5 / g12) — a request-scoped record already has continuity through
  // `correlationId` alone and never sets this. Shape-guarded, not merely redacted, the same way
  // `server-log.ts`'s `applyEnvelopeFields` guards its own `parentCorrelationId` envelope field:
  // `diagnosticActivityLogFields` only projects this into `extra` when it satisfies
  // `isValidCorrelationId`; a value that does not fit the shape is dropped outright rather than
  // written under a marker — an unshaped value here is evidence of a producer bug, never content
  // worth preserving a trace of. `defaultServerDiagnosticSink.record()` ALSO sanitizes this field
  // (and `correlationId`, for symmetry) on the record itself before writing — see
  // `sanitizeDiagnosticRecord` — because `diagnosticActivityLogFields`'s guard only protects the
  // activity-log projection; without the writer-side check, the sink's `JSON.stringify(record)`
  // would still serialize an invalid value straight to stderr. `emitServerDiagnostic` applies the
  // same sanitizer before handing a record to a caller-supplied sink.
  readonly parentCorrelationId?: string | undefined;
  readonly timestamp: string;
  // A coarse operation label, e.g. `GET /api/projects` or `chat.stream`.
  readonly operation: string;
  // Where the failure was observed, e.g. `server.top-level-catch` or `chat.stream`.
  readonly source: string;
  // The content-free error class (never the raw message), e.g. `Error`, `TransportError`.
  readonly errorClass: string;
  /** Code-declared stage preserved by canonical export; never derived from error text. */
  readonly diagnosticStage?: ServerDiagnosticStage | undefined;
  readonly diagnosticOutcome?: (typeof DIAGNOSTIC_OUTCOMES)[number] | undefined;
  readonly validationReasons?: readonly PackValidationReason[] | undefined;
  readonly violationCount?: number | undefined;
  readonly validatorThrew?: boolean | undefined;
  readonly sourceIndex?: number | undefined;
  readonly originalCode?: "CONTEXT_PACK_OMISSIONS_INVALID" | undefined;
  readonly completionKind?: "conflict" | undefined;
  // A code-declared, allowlisted summary. Foreign error/provider/customer text is never read.
  // Typed as the closed `ServerDiagnosticSummary` union (Issue #3245) rather than `string`, so a
  // producer that assigns free text no longer compiles — `allowlistedSummary`'s runtime check
  // below remains as defence in depth for a record built without going through the type checker
  // (e.g. `JSON.parse`d input, or a caller that casts around the type).
  readonly message: ServerDiagnosticSummary;
  // A stable machine-readable code when the error carries one (coded errors, GatewayError.code).
  readonly code?: string | undefined;
  // Usage a streaming gateway call had accumulated before failing mid-stream
  // (GatewayError.partialUsage). Counts only — never content — so interrupted
  // turns stay visible to cost accounting instead of vanishing with the error.
  readonly partialUsage?:
    { readonly promptTokens: number; readonly completionTokens: number } | undefined;
  // The upstream model-gateway request id when the failure originated from a gateway call — this is
  // what links a UI/server correlation id to the gateway's own record (GEN-OBS-CORRELATION-503).
  readonly gatewayRequestId?: string | undefined;
  // The provider HTTP status a `ProviderError`/`RateLimitError` carried (ADR-0173 D5 g26), derived
  // through the SAME `providerErrorDetail` helper `resilience.ts`'s retry lines already use — one
  // implementation of "what HTTP status did the provider report", not a second one bolted on here.
  // Removes the reconstruction ambiguity a bare `GATEWAY_PROVIDER_ERROR`/`GATEWAY_RATE_LIMIT`
  // `errorClass` leaves behind (which of 429/500/502/503/504/529 actually happened).
  readonly httpStatus?: number | undefined;
  // The deadline a request was admitted under, when that deadline (not a fault) ended it: the tool
  // bridge's own request deadline (PR #3452, F44). A duration only, never content.
  readonly deadlineMs?: number | undefined;
  // The provider-supplied retry delay a `ProviderError` or `RateLimitError` carried (ADR-0173 D5 g26), same
  // `providerErrorDetail` derivation. A count only — never content.
  readonly retryAfterMs?: number | undefined;
  // Bounded numeric occurrence for rate-limited diagnostics; never parsed from content.
  readonly occurrenceCount?: number | undefined;
  // Serialized byte count of the SSE frame that was rejected when a stream was destroyed for
  // backpressure (SseBackpressureKill). A count only — never body bytes — so it cannot leak
  // model tokens if logged.
  readonly frameBytes?: number | undefined;
  // How many models survived the discovery cap when a gateway-setup discovery was truncated
  // (GATEWAY_DISCOVERY_TRUNCATED). Kept separate from `occurrenceCount`, which counts how often a
  // rate-limited diagnostic fired — an aggregator summing that field must not pick up a model
  // count. A bounded count only; never a model id or an endpoint.
  readonly retainedModelCount?: number | undefined;
  // How many discovered models setup refused to configure because the gateway declared a mode
  // Keiko has no lane for (GATEWAY_DISCOVERY_UNUSABLE_MODELS), and how many declared embedding
  // models failed their setup probe. Bounded counts plus the reason CODES only — never a model
  // id or an endpoint; the ids belong in the setup response the operator reads.
  readonly unsupportedModelCount?: number | undefined;
  // Reason codes come from a CLOSED vocabulary (the declared modes Keiko knows, plus fixed
  // markers). A gateway-supplied mode string is never echoed: an unrecognised one collapses to
  // "unrecognised-mode" at classification time, so no foreign text reaches this record.
  readonly unsupportedReasons?: readonly string[] | undefined;
  // Embedding models that failed their setup probe: `unverified` were kept (their role was
  // explicitly asserted), `dropped` were removed (Keiko had only inferred the role).
  readonly unverifiedEmbeddingModelCount?: number | undefined;
  readonly droppedEmbeddingModelCount?: number | undefined;
  // Chat candidates the smoke test could not resolve (#3591): `unverified` never got an answer
  // (timeout, transport/proxy/TLS) and stay configured; `dropped` were answered and rejected.
  readonly unverifiedChatModelCount?: number | undefined;
  readonly droppedChatModelCount?: number | undefined;
  // Of the unverified chat candidates, how many the smoke round's deadline never tried, and that
  // deadline (PR #3602 review): a skipped model is not one that timed out.
  readonly skippedChatModelCount?: number | undefined;
  readonly chatSmokeRoundDeadlineMs?: number | undefined;
  // How many candidate memories the conversation-retrieval semantic reranker skipped for a stored
  // embedding whose identity did not match the query's, and how many candidates were in play when
  // it did. Bounded counts only; never a memory id, model id, or embedding vector.
  readonly semanticSkippedCount?: number | undefined;
  readonly semanticCandidateCount?: number | undefined;
  // How many corrupt-lock quarantine files (update-session-lock.ts's `.corrupt.<iso-stamp>`
  // forensic evidence) a prune sweep could not remove -- a directory/stat/unlink failure that used
  // to be swallowed outright (#2906 round 3). The successful removal count for the SAME sweep
  // reuses `occurrenceCount` for "how many things this pass removed"; this field is present only
  // when at least one
  // entry could not be removed, so support can tell "nothing left to prune" apart from "pruning is
  // failing repeatedly" (the latter can otherwise accumulate indefinitely with no operator signal).
  readonly quarantinePruneFailedCount?: number | undefined;
  // A coarse, closed classification of a rejected request's decoded audio size relative to the
  // dictation endpoint's MAX_AUDIO_BYTES cap (voice-handlers.ts's audioBytesBucket, #2895 audit
  // Finding 2) -- one of "empty", "q1-of-4".."q4-of-4", or "over-limit". Present only on a
  // voice-dictation request-validation rejection where the audio had already been decoded when the
  // rejection fired. Never the exact byte count, the declared duration, the audio, or its base64
  // encoding -- a bucket, not a measurement.
  readonly audioBytesBucket?: string | undefined;
  // Keiko-code stack frames the error passed through, nearest-to-throw-site first, reduced by
  // `keikoStackFrames` (ADR-0173 D3) to their dist/src-anchored form — never an absolute path, never
  // a `node_modules`/`node:internal` frame. Capped at 8; absent when the error carried no `.stack`
  // this reducer could anchor.
  readonly frames?: readonly string[] | undefined;
  // The content-free CLASS of each link in the error's `.cause` chain (never the raw cause itself),
  // reduced by `causeChain`. Capped at 5; absent when the error carried no `.cause`.
  readonly causeChain?: readonly string[] | undefined;
}

export interface ServerDiagnosticSink {
  readonly record: (record: ServerDiagnosticRecord) => void;
}

// The default sink writes one structured JSON line to stderr AND appends the same record to the
// Activity Log of the runtime state directory (`KEIKO_STATE_DIR`, else the CLI's default
// `<cwd>/.keiko`). The two-track design is deliberate: unit tests that capture the sink via
// UiHandlerDeps.diagnostics keep observing stderr, while the shipped server writes a file the
// operator can read directly. Only an explicitly injected test writer skips the file track.
//
// This sink is the sanitizing choke point for the two ids a hostile or buggy producer can shape:
// `sanitizeDiagnosticRecord` runs HERE, on the writer, so a record handed straight to `.record()`
// — as grounded-entailment-stage, codingRuntimeEventHub and sessionChannel do — is protected
// exactly like one routed through `emitServerDiagnostic`.
export const defaultServerDiagnosticSink: ServerDiagnosticSink = {
  record(record: ServerDiagnosticRecord): void {
    // Two guarantees, applied in order. First the record's correlation ids are sanitized
    // (`sanitizeDiagnosticRecord`: a CRLF-bearing or otherwise out-of-shape id never reaches
    // either track — this sink is the choke point for the three direct `.record()` callers as
    // much as for `emitServerDiagnostic`). Then the stderr line carries the SAME redaction
    // guarantee as the activity-log file line: `diagnosticActivityLogFields` projects the record
    // onto allowlisted, bounded FIELD NAMES (ADR-0173 D11 g29), but a field name allowlist alone
    // does not check what a caller put IN a field's value — that is `redactLogFields`'s job, and
    // the file sink already runs every `extra` field through it (`formatServerLogLine`). Running
    // the same projected fields through `redactLogFields` here, not just through the name
    // projection, is what actually makes the two channels share one contract instead of only
    // sharing the field list.
    const sanitized = sanitizeDiagnosticRecord(record);
    const safeLine = {
      correlationId: sanitized.correlationId,
      timestamp: sanitized.timestamp,
      operation: sanitized.operation,
      errorClass: sanitized.errorClass,
      ...redactLogFields(diagnosticActivityLogFields(sanitized)),
    };
    // eslint-disable-next-line no-console
    console.error(`[keiko-server:diagnostic] ${JSON.stringify(safeLine)}`);
    appendDiagnosticToActivityLog(sanitized);
  },
};

// `code` is a producer-declared machine token: coded-error codes, `GatewayError.code`, or a
// colon-joined `key=value` detail string (#3245 moved per-invocation counts and closed labels here
// when `message` became a closed vocabulary). Bounded at the writer, not only at each producer: no
// whitespace, a fixed alphabet, at most 256 characters — a value outside the shape is dropped, never
// written under a marker, because an out-of-shape code is evidence of a producer bug, not content
// worth preserving.
const DIAGNOSTIC_CODE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:=/-]{0,255}$/u;

function boundedDiagnosticCode(code: string | undefined): string | undefined {
  return code !== undefined && DIAGNOSTIC_CODE_SHAPE.test(code) ? code : undefined;
}

// Omits an absent value rather than writing it as `null`; see the projection contract below.
function addBoundedField(
  fields: Record<string, unknown>,
  name: string,
  value: string | number | undefined,
): void {
  if (value !== undefined) fields[name] = value;
}

// The closed vocabulary `unsupportedReasons` is allowed to carry: every declared mode Keiko
// recognises (the same set `boundedUnsupportedReason` in keiko-contracts already narrows a gateway
// declaration onto), plus the two fixed markers a producer falls back to when a declaration is
// unrecognised or names a non-chat capability. `boundedUnsupportedReason` already closes this
// vocabulary AT THE PRODUCER (gateway-setup.ts) — this is the SAME closure applied again,
// structurally, at the point that actually writes the value to disk: a future producer of this
// field that never calls `boundedUnsupportedReason`, or a bug that stops calling it, must not be
// able to put unbounded third-party text onto this record's activity-log line. The generic value
// guards in `log-redaction.ts` cannot backstop this on their own — a short, space-free vendor string
// like `"vendor-private-mode"` is indistinguishable from a legitimate reason code by shape alone.
export const UNSUPPORTED_REASON_VOCABULARY: ReadonlySet<string> = new Set([
  ...DECLARED_MODEL_MODES,
  "unrecognised-mode",
  "not-chat-capable",
]);
const UNSUPPORTED_REASON_FALLBACK = "unrecognised-mode";

// A diagnostic record is a CALLER-SUPPLIED object, so handing it to the activity log whole
// (`extra: { record }`) made every field of it — including every field added to the type later —
// a log field by default, and made the log's value guards the only thing standing between a
// future producer and a leaked value. The record is PROJECTED onto the fields an operator reads
// instead: counts, codes, hashes and labels, each named here in code. Anything not on this list
// never reaches the file, whatever a producer puts on the record.
//
// `message` is never projected under ITS OWN name: `message` is on `log-redaction.ts`'s
// `DENIED_FIELD_NAMES`, so a field literally named `message` would collapse to `[redacted:key]`
// even though the value is already safe — a code-declared, allowlisted summary, never foreign
// error/provider/customer text (see the field's own doc comment above). It is instead projected
// under `diagnosticSummary` (ADR-0173 D11 g29), and re-validated against the SAME closed
// vocabulary a second time here — the same "closure applied again, structurally, at the point
// that actually writes the value" `unsupportedReasons` above already uses — so a future producer
// that sets `.message` without going through `serverDiagnosticFromError`'s allowlist check cannot
// put arbitrary text on this line either. `timestamp` is absent because the line already carries
// `ts`; `correlationId`, `operation` and `errorClass` ride on the envelope.
function diagnosticActivityLogFields(record: ServerDiagnosticRecord): Record<string, unknown> {
  const fields: Record<string, unknown> = { source: record.source };
  const boundedFields = {
    ...diagnosticValidationFields(record),
    ...diagnosticRuntimeStartupFields(record),
    diagnosticStage: diagnosticStage(record.diagnosticStage),
  };
  for (const [key, value] of Object.entries(boundedFields)) {
    if (value !== undefined) fields[key] = value;
  }
  addBoundedField(fields, "code", boundedDiagnosticCode(record.code));
  if (
    record.parentCorrelationId !== undefined &&
    isValidCorrelationId(record.parentCorrelationId)
  ) {
    addBoundedField(fields, "parentCorrelationId", record.parentCorrelationId);
  }
  addBoundedField(fields, "gatewayRequestId", record.gatewayRequestId);
  addBoundedField(fields, "httpStatus", record.httpStatus);
  addBoundedField(fields, "retryAfterMs", record.retryAfterMs);
  addBoundedField(fields, "deadlineMs", record.deadlineMs);
  addBoundedField(fields, "occurrenceCount", record.occurrenceCount);
  addBoundedField(fields, "frameBytes", record.frameBytes);
  addBoundedField(fields, "retainedModelCount", record.retainedModelCount);
  addBoundedField(fields, "unsupportedModelCount", record.unsupportedModelCount);
  addBoundedField(fields, "unverifiedEmbeddingModelCount", record.unverifiedEmbeddingModelCount);
  addBoundedField(fields, "droppedEmbeddingModelCount", record.droppedEmbeddingModelCount);
  addBoundedField(fields, "unverifiedChatModelCount", record.unverifiedChatModelCount);
  addBoundedField(fields, "droppedChatModelCount", record.droppedChatModelCount);
  addBoundedField(fields, "skippedChatModelCount", record.skippedChatModelCount);
  addBoundedField(fields, "chatSmokeRoundDeadlineMs", record.chatSmokeRoundDeadlineMs);
  addBoundedField(fields, "semanticSkippedCount", record.semanticSkippedCount);
  addBoundedField(fields, "semanticCandidateCount", record.semanticCandidateCount);
  addBoundedField(fields, "quarantinePruneFailedCount", record.quarantinePruneFailedCount);
  addBoundedField(fields, "audioBytesBucket", record.audioBytesBucket);
  addBoundedField(fields, "diagnosticSummary", allowlistedSummary(record.message));
  if (record.unsupportedReasons !== undefined) {
    fields.unsupportedReasons = record.unsupportedReasons.map((reason) =>
      closeReasonVocabulary(UNSUPPORTED_REASON_VOCABULARY, reason, UNSUPPORTED_REASON_FALLBACK),
    );
  }
  if (record.partialUsage !== undefined) {
    fields.promptTokens = record.partialUsage.promptTokens;
    fields.completionTokens = record.partialUsage.completionTokens;
  }
  if (record.frames !== undefined) fields.frames = record.frames;
  if (record.causeChain !== undefined) fields.causeChain = record.causeChain;
  return fields;
}

// Ordered class rules: the first matching pattern wins. A class name is code-declared, so a
// pattern here classifies the KIND of failure without ever reading error text.
const DIAGNOSTIC_CLASS_KIND_RULES: readonly Readonly<{
  pattern: RegExp;
  result: ActivityLogErrorKind;
}>[] = [
  { pattern: /timeout/iu, result: "timeout" },
  { pattern: /cancel|abort/iu, result: "cancelled" },
  { pattern: /rate.?limit/iu, result: "rate-limited" },
  { pattern: /permission|forbidden|authority/iu, result: "permission-denied" },
  { pattern: /unavailable|connection|transport/iu, result: "unavailable" },
  // A model answer Keiko could not read: told apart from a provider failure in support analysis.
  { pattern: /^Unreadable[A-Za-z]*AnswerError$/u, result: "validation-failed" },
];

// Node reports a lost connection as `TypeError: fetch failed` whose CAUSE carries the system code,
// so the class alone ("TypeError") cannot tell an outage from a Keiko defect. The code is a bounded
// machine token (never text); only these reachability and deadline families are recognised.
const DIAGNOSTIC_CODE_KIND_RULES: readonly Readonly<{
  pattern: RegExp;
  result: ActivityLogErrorKind;
}>[] = [
  { pattern: /^(?:ETIMEDOUT|UND_ERR_(?:HEADERS|BODY|CONNECT)_TIMEOUT)$/u, result: "timeout" },
  {
    pattern:
      /^(?:ECONN[A-Z]+|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|EAI_AGAIN|UND_ERR_(?:SOCKET|CLOSED))$/u,
    result: "unavailable",
  },
];

function closedDiagnosticErrorKind(errorClass: string, code?: string): ActivityLogErrorKind {
  if (code === "JIRA_AUTHENTICATION_FAILED") return "authority-denied";
  if (errorClass === "CallerAttemptAdmissionError") return "authority-denied";
  // By code, so every subclass of Keiko's own time limit is classified alike.
  if (code === "GATEWAY_CALLER_DEADLINE") return "timeout";
  const registered = activityLogErrorKindOr(errorClass, "internal");
  if (registered !== "internal" || errorClass === "internal") return registered;
  const byClass = DIAGNOSTIC_CLASS_KIND_RULES.find(({ pattern }) => pattern.test(errorClass));
  if (byClass !== undefined) return byClass.result;
  const byCode =
    code === undefined
      ? undefined
      : DIAGNOSTIC_CODE_KIND_RULES.find(({ pattern }) => pattern.test(code));
  return byCode?.result ?? "internal";
}

function activityLogDiagnosticOperation(operation: string): string {
  const label = diagnosticLabel(operation, OPERATION_LABEL_SHAPE, "server.operation");
  return label.replace(" ", ":");
}

function diagnosticObservationEvent(record: ServerDiagnosticRecord): ServerLogEvent {
  const code = boundedDiagnosticCode(record.code);
  return activityLogEvent(
    SERVER_DIAGNOSTIC_OBSERVATION_OPERATION,
    { level: "info", correlationId: record.correlationId },
    {
      diagnosticOperation: activityLogDiagnosticOperation(record.operation),
      diagnosticErrorClass: record.errorClass,
      source: record.source,
      ...(record.parentCorrelationId === undefined
        ? {}
        : { parentCorrelationId: record.parentCorrelationId }),
      ...(code === undefined ? {} : { code }),
      ...(record.semanticCandidateCount === undefined
        ? {}
        : { semanticCandidateCount: record.semanticCandidateCount }),
      completeness: "complete",
      loss: "none",
    },
  );
}

function diagnosticActivityLogEvent(record: ServerDiagnosticRecord): ServerLogEvent {
  if (record.diagnosticOutcome === "routine") return diagnosticObservationEvent(record);
  const fields = {
    diagnosticOperation: activityLogDiagnosticOperation(record.operation),
    diagnosticErrorClass: record.errorClass,
    ...diagnosticActivityLogFields(record),
    completeness: "complete",
    loss: "none",
  } as ActivityLogFields<typeof SERVER_DIAGNOSTIC_FAILURE_OPERATION>;
  return activityLogEvent(
    SERVER_DIAGNOSTIC_FAILURE_OPERATION,
    {
      level:
        record.diagnosticOutcome === "source-skipped" ||
        record.diagnosticOutcome === "request-refused" ||
        record.diagnosticOutcome === "provider-busy" ||
        record.diagnosticOutcome === "request-cancelled"
          ? "warn"
          : "error",
      correlationId: record.correlationId,
      errorKind: closedDiagnosticErrorKind(record.errorClass, record.code),
    },
    fields,
  );
}

// Lazy file-log writer. Resolved exactly like the process-wide logger (`KEIKO_STATE_DIR`, else the
// CLI's default state directory), so diagnostics emitted by code paths that do not go through
// createUiServer (background workers, capsule preflights) still reach the same file — and a process
// without `KEIKO_STATE_DIR` no longer drops them silently. The resolution is cached against the
// state directory it was resolved FOR, so a changed KEIKO_STATE_DIR rebuilds instead of writing to
// the previous process's file. Only an explicitly injected test writer keeps records stderr-only.
interface ActivityLogTarget {
  readonly stateDir: string | undefined;
  readonly write: (record: ServerDiagnosticRecord) => void;
}

let activityLogTarget: ActivityLogTarget | null = null;

function buildActivityLogTarget(stateDir: string | undefined): ActivityLogTarget {
  if (stateDir === undefined) {
    return {
      stateDir,
      write: (): void => {
        // Explicit test writer: records stay on the stderr track the test observes.
      },
    };
  }
  const sink = createActivityLogSink(stateDir);
  return {
    stateDir,
    write: (record: ServerDiagnosticRecord): void => {
      // Request failures are errors; a rejected source in a continuing request is a warning.
      // Both remain visible at the operator's warn threshold, without claiming a failed HTTP
      // request when a healthy source still provides the answer.
      try {
        sink.write(diagnosticActivityLogEvent(record));
      } catch (error) {
        recordActivityLogLoss("diagnostic-sink-failed");
        reportServerLogFailure(error, {
          correlationId: record.correlationId,
          loss: "event-dropped",
        });
      }
    },
  };
}

function appendDiagnosticToActivityLog(record: ServerDiagnosticRecord): void {
  const stateDir = resolveActivityLogStateDir();
  if (activityLogTarget === null || activityLogTarget.stateDir !== stateDir) {
    try {
      activityLogTarget = buildActivityLogTarget(stateDir);
    } catch (error) {
      // Same contract as getServerLogger(): record() never throws into the operation it describes.
      // The failed open is counted, reported body-free and throttled, and retried on the next record.
      activityLogTarget = null;
      recordActivityLogLoss("diagnostic-sink-failed");
      reportServerLogFailure(error, {
        op: "server-log.initialize",
        correlationId: record.correlationId,
        loss: "event-dropped",
      });
      return;
    }
  }
  activityLogTarget.write(record);
}

export const DEFAULT_SERVER_DIAGNOSTIC_SUMMARY = "server-operation-failed";

const WORKBENCH_DIAGNOSTIC_SUMMARIES = [
  WRITE_ROLLED_BACK_MESSAGE,
  ROLLBACK_INCOMPLETE_MESSAGE,
  // The Workbench uses the workspace package's contained descriptor. The closed error class
  // distinguishes a known absence from an OS refusal without recording a path or process text.
  "secure-read-contained",
  "windows-program-probe",
  // A file an edit ask names could not be read, so nobody can tell whether it is still the one the
  // edit was computed from; the edit is refused. The closed error class says why it was unreadable.
  "native-edit-base-unreadable",
  // The free space of an edit's volume could not be read: the edit went on without that look.
  "native-edit-room-unknown",
  // The waiting changes filled their room: the new ask kept its facts without its change, and its
  // card can only be denied.
  "approval-change-over-budget",
] as const;

// Compatibility summaries are accepted only by exact match. Existing producers may still supply
// the historical `redact` callback, but it receives only DEFAULT_SERVER_DIAGNOSTIC_SUMMARY; it is
// never handed foreign error text. A callback that returns request/provider content therefore
// degrades to the default rather than extending the diagnostic trust boundary.
//
// Every literal `message` this module (or a caller building a `ServerDiagnosticRecord` by hand)
// ever assigns MUST be a member of this list.
// `ServerDiagnosticRecord.message` is typed `ServerDiagnosticSummary` (Issue #3245), so a producer
// assigning a string that is not a member of this array fails `npm run typecheck` outright — the
// vocabulary is now closed at compile time, not merely by convention. `allowlistedSummary` (and
// `diagnosticActivityLogFields`'s use of it below) remains as runtime defence in depth for a
// record that reaches this module without having gone through the type checker (e.g. a value
// reconstructed from persisted/JSON-parsed data, or a caller that casts around the type): since
// ADR-0173 D11 g29 the activity log projects `message` (as `diagnosticSummary`) through
// `allowlistedSummary`, so a record whose `message` fails the runtime check does not leak — it
// silently loses its summary on the log line instead of ever being echoed as-is.
const SERVER_DIAGNOSTIC_SUMMARIES = [
  ...WORKBENCH_DIAGNOSTIC_SUMMARIES,
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  "jira-private-input-activity-log-failed",
  "jira-private-input-cleanup-failed",
  "Provider verification failed without exposing upstream response details.",
  "Workspace index key resolution or initialization failed.",
  "Encrypted workspace index snapshot was rejected.",
  "Encrypted workspace index snapshot write was rejected.",
  "Stale workspace index generation was rejected after key rotation.",
  "Debug activation resolver failed.",
  "Persisting debug instrumentation state failed.",
  "DAP production background operation failed.",
  "DAP live-evidence projection failed.",
  "Changeset preview derivation failed.",
  "Patch preview derivation failed.",
  "The selected changeset could not be projected.",
  "The selected changeset projection failed.",
  "The selected changeset no longer passes patch validation.",
  "The changeset could not be applied atomically.",
  "The bounded status read was unavailable.",
  "The bounded diff read was unavailable.",
  "The bounded blame read was unavailable.",
  "The server-resolved editor operation failed.",
  "Local knowledge vector-index search failed.",
  "The editor inline-completion model tier failed.",
  "Editor test generation failed.",
  "A gateway readiness probe could not be completed.",
  "A detached capsule indexing run failed before reaching a terminal state.",
  "A central embedding-model migration run failed.",
  "The coding sidecar gateway stream failed mid-response.",
  "The coding sidecar gateway stream failed before the first response chunk.",
  "Audit or evidence persistence failed.",
  "The memory vault could not be opened with the available key.",
  "The memory vault could not be opened or migrated. Memory is withheld.",
  "Private context checkpoint persistence failed.",
  "Debug production service composition failed.",
  "Managed task-workspace boundary materialization failed.",
  "Semantic memory retrieval skipped incompatible embeddings.",
  "Semantic memory retrieval was disabled for this turn.",
  "Harness run reached a terminal completed state.",
  "Harness run reached a terminal failed state.",
  "Harness run reached a terminal cancelled state.",
  "Bug-investigation workflow reached a terminal completed state.",
  "Bug-investigation workflow reached a terminal failed state.",
  "Unit-test workflow reached a terminal completed state.",
  "Unit-test workflow reached a terminal failed state.",
  // Issue #3245: `message` narrowed from `string` to this closed union surfaced every producer
  // that had been assigning free/bounded-but-uncatalogued text. Each entry below is the literal
  // a real producer already assigned (or, where the producer used to embed per-invocation
  // dynamic data via a template literal, the fixed condition label that replaced it — the
  // dynamic detail moved to the record's existing `code` field, which already exists for exactly
  // this "stable machine-readable code" purpose, or was dropped outright where it was unbounded
  // free text, e.g. figmaSnapshotRoutes.ts's former `err.message` echo).
  "chat-memory-auto-maintenance-failed",
  "chat-memory-post-commit-side-effect-failed",
  "sse-backpressure",
  "sse-subscriber-write-failed",
  "sse-listener-failed",
  "runtime-event-invalid",
  "runtime-exit-code",
  "runtime-stderr-counts",
  "runtime-stream-drain-failed",
  "runtime-approval-revocation-failed",
  "runtime-approval-resolution-failed",
  "runtime-handshake-failed",
  "runtime-history-failed",
  "runtime-lifecycle-failed",
  "runtime-start-failed",
  "runtime-turn-expired",
  "runtime-turn-failed",
  // #4346: an operator still sets the retired `KEIKO_CODING_RUNTIME_MAX_PROMPT_TOKENS`, which
  // Keiko no longer reads because it does not cap prompt tokens.
  "retired-setting-ignored",
  "safe-activity-dropped-validation-rejected",
  "safe-activity-dropped-redactor-collapsed",
  "safe-activity-dropped-projection-rejected",
  "safe-activity-dropped-subscriber-rejected",
  // #2906 round 3: replaces the former "safe-activity-purged-expiry" -- that code was only ever
  // used by codingSafeActivityProjection.ts's KEIKO-0878 invariant-violation branch (real TTL
  // expiry purges silently via expireCurrent(), with no diagnostic at all), so the label
  // misreported every invariant/projection failure it fired for as an expiry.
  "safe-activity-purged-invariant-violation",
  "workspace-discovery-failed",
  "workspace-read-failed",
  // The editor-agent root containment port could not complete its authority proof at all (the
  // resolver threw rather than returning a classified verdict). Every classified denial is already
  // on the activity log as `workspace.root.denied`; this covers the one refusal that had no record.
  "editor-agent-root-authority-unresolvable",
  "edit-transport-failed",
  "edit-refused",
  "verification-refused",
  "verification-failed",
  "verification-proof-unavailable",
  "prepare-bridge-close",
  "prepare-run-root-remove",
  "tool-facade-failed",
  // Routine bookkeeping of the governed tool bridge (audit 2026-11-06): settled replay identities
  // moved to a run's replay filter, and an approval ask refused for the per-run bound or merged into
  // the prompt already open for the same thing. Counts in `code` only, never a path or a command.
  "tool-invocation-identities-evicted",
  "approval-ask-run-bound-refused",
  "approval-ask-coalesced",
  // The approval card of a governed verification could not show the command it would run; the
  // closed reason travels in `errorClass`, never a command line or a path (ADR-0124 D6).
  "approval-preview-unavailable",
  // One complete point-of-use verification of the secure-read helper ran (the unchanged helper is
  // otherwise served from its identity-bound verdict); the run it served is not known here.
  "secure-read-helper-verified",
  // The point-of-use verification of the secure-read helper threw instead of answering; the read is
  // refused, and the closed error class, Keiko frames and cause chain say why.
  "secure-read-helper-verification-failed",
  // A governed tool request body was not JSON: the bridge answers 400 and records only that.
  "tool-bridge-request-body-invalid",
  // The sidecar tool bridge could not record how a delivered tool result renders for the model: the
  // activity-log sink refused the line. The answer, which the facade had already produced, is
  // delivered unchanged and settled once; only the record is lost (PR #3876 review).
  "tool-result-render-log-failed",
  // The sidecar tool bridge's own request deadline stopped a call (PR #3452, F44).
  "tool-bridge-deadline",
  // A native OpenCode child session's ancestry could not be read from the runtime's session list;
  // the child's permission ask is refused because nothing proves it belongs to the run (#3897).
  "native-session-ancestry-failed",
  // A subagent's live question signal failed after its session was classified; the Workbench still
  // reads the child's question on its next question read (#4271).
  "child-question-signal-failed",
  // #3903 AC4: the managed task-workspace owner failed an approved Code Mode `worktree_create`
  // without a classified answer; the request is refused and the producer's own call stays blocked.
  "native-worktree-provision-failed",
  // KfQ 3954841973: a coding-runtime backend process (plus its HTTP/SSE client and tool bridge)
  // that was already spawned when launch failed later (lease-broker unavailable, launch-shape
  // validation) is disposed on the failure path -- mirrors opencodeRuntimeComposition.ts's
  // `recordPrepareDisposalFailure` (KEIKO-0320): the disposal call can itself throw, and
  // swallowing that would leave the same class of leak with no diagnostic and no retry hook.
  "coding-runtime-backend-disposal-failed",
  "coding-runtime-operator-decision-event-rejected",
  "coding-runtime-project-memory-context-failed",
  // #3416: the governed repository rerank threw -- an embedding-provider timeout, a corrupted index,
  // a bug in the ranking path. The one fallback reason that is a real failure rather than a clean
  // absence of capability, so it carries an error class, frames and a cause chain; the search itself
  // still answers in its deterministic lexical order.
  "repository-rerank-failed",
  "sidecar-gateway-evidence-aggregation-failed",
  "coding-sidecar-gateway-profile-unavailable",
  "coding-sidecar-gateway-tool-contract-rejected",
  "coding-sidecar-gateway-tool-adoption-gap",
  "Local credential migration failed; plaintext config remains in place.",
  "The gateway configs in this folder could not all be read; no stored credential is pruned.",
  "Editor local-history capture failed.",
  "Verification execution failed unexpectedly.",
  "A verification event subscriber failed.",
  "A verification package folder could not be read.",
  "Gateway tool-calling verification could not be persisted.",
  "The verified gateway context window could not be persisted.",
  "The provider-reported gateway context window could not be adopted.",
  "The gateway context-window probe could not be completed.",
  "A Knowledge Pod question did not fit the model's context window with a single reference.",
  "Model discovery exceeded the discovery cap; setup continued with the retained models.",
  "Stored gateway egress configuration was invalid; setup omitted it from the rewritten file.",
  "Setup skipped models the gateway declared as unsupported modes or that failed the embedding probe.",
  // #3591: chat counterpart — a candidate the smoke probe never got an answer from is kept
  // unverified instead of dropped; one the gateway answered and rejected is dropped.
  "Setup kept chat candidates the smoke test never got an answer from and dropped candidates the gateway answered and rejected.",
  "gateway-setup-audit-validation-failed",
  "entailment-claim-judging-incomplete",
  "entailment stage failed; degraded to WARN",
  "model-incompatible",
  "capability-unenriched",
  "model-port-unavailable",
  "grounded-memory-enrichment-failed",
  "grounded-context-pack-validation-failed",
  "grounded-turn-completion-conflicted",
  "salience-extraction-diagnostic",
  "salience-capture-dropped-queue-full",
  "salience-capture-summary",
  "figma-internal-error",
  "Network isolation probe failed; verification enforcement defaults to fail-closed.",
  "SSE stream destroyed because the client stopped draining.",
  "grounded-preview-citations-row-dropped",
  "turn-image-name-withheld",
  "turn-images-row-dropped",
  "release-impact-bundled-catalog-corrupted",
  "memory-consolidation-scheduled-job-failed",
  "functional-workspace-read-not-found",
  "functional-workspace-read-permission-denied",
  "atlassian-credential-rejection-activity-log-failed",
  "atlassian-credential-created-activity-log-failed",
  "atlassian-credential-list-activity-log-failed",
  "atlassian-credential-updated-activity-log-failed",
  "atlassian-connection-check-activity-log-failed",
  "atlassian-target-admission-activity-log-failed",
  // #2906 round 3: update-session-lock.ts's corrupt-lock quarantine prune used to swallow
  // directory/stat/unlink failures outright. "-pruned" reports a clean sweep (occurrenceCount is
  // the removed count); "-prune-degraded" reports one where at least one entry could not be
  // removed (occurrenceCount stays the removed count, quarantinePruneFailedCount carries the rest).
  "update-session-quarantine-pruned",
  "update-session-quarantine-prune-degraded",
  // #2906 round 3 (P1): debugSessionRegistry.ts's terminal-evidence reconciliation gives up after
  // a bounded number of appendEvidence() failures rather than retrying forever -- see
  // dapProductionService.ts's reportEvidenceAbandoned.
  "dap-session-terminal-evidence-abandoned",
  // #2895 audit Finding 2: voice-handlers.ts's dictation request-validation rejections (a bad MIME
  // type, malformed/oversized/empty audio, an invalid durationMs, or an invalid language tag) used
  // to return straight to the browser with no activity-log trace. The specific reason lives in the
  // record's own `code` (the same closed value the browser response already carries); this one
  // summary covers every rejection reason emitted through emitVoiceValidationRejected.
  "Voice dictation request rejected during request validation.",
  // #3532: the Quality Intelligence capsule resolver used to swallow a knowledge-store open or read
  // failure and degrade silently to QI_CAPSULE_UNAVAILABLE.
  "Quality Intelligence could not open the knowledge store for a capsule source.",
  "Quality Intelligence could not read a capsule source from the knowledge store.",
] as const;

export type ServerDiagnosticSummary = (typeof SERVER_DIAGNOSTIC_SUMMARIES)[number];

const SERVER_DIAGNOSTIC_SUMMARY_SET: ReadonlySet<string> = new Set(SERVER_DIAGNOSTIC_SUMMARIES);

const OPERATION_LABEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*(?: [A-Za-z0-9/][A-Za-z0-9._:/-]*)?$/;
const SOURCE_LABEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MAX_DIAGNOSTIC_LABEL_LENGTH = 160;

// `keikoStackFrames`/`causeChain` always return an array, empty when there is nothing to report
// (no stack, no cause). An empty array is still a VALUE, and writing `frames: []`/`causeChain: []`
// onto every diagnostic record — including the vast majority that carry no error object at all —
// would put a content-free but permanent field on every single line. Degrading empty to `undefined`
// keeps both fields doing what every other optional field on this record already does: present
// only when there is real evidence, `addBoundedField`'s omission contract downstream.
function nonEmpty(values: readonly string[]): readonly string[] | undefined {
  return values.length > 0 ? values : undefined;
}

// Extracts only the diagnosable, body-free shape of an unknown thrown value. In particular this
// function never reads `.message` or stringifies the value. Machine fields are read independently
// through fail-closed property access, then admitted only by their bounded shapes. `frames` and
// `causeChain` (ADR-0173 D3) reuse `stack-frames.ts`'s reducers rather than re-deriving them: a
// second stack reducer here would either duplicate that module's dist-anchoring and bounds, or,
// worse, drift from them.
// The first machine `code` along a bounded `cause` chain, for a wrapper that carries none of its
// own (undici's `TypeError: fetch failed` holds the socket code one level down). Hostile accessors
// degrade to absence through `safeProperty`; a cyclic chain stops at the first repeat.
function causeMachineCode(error: unknown): string | undefined {
  const seen = new Set<unknown>([error]);
  let current: unknown = safeProperty(error, "cause");
  for (let depth = 0; depth < 5 && current !== undefined && !seen.has(current); depth += 1) {
    seen.add(current);
    const code = machineToken(safeProperty(current, "code"));
    if (code !== undefined) return code;
    current = safeProperty(current, "cause");
  }
  return undefined;
}

export function describeError(error: unknown): {
  readonly errorClass: string;
  readonly code?: string | undefined;
  readonly gatewayRequestId?: string | undefined;
  readonly httpStatus?: number | undefined;
  readonly retryAfterMs?: number | undefined;
  readonly partialUsage?:
    { readonly promptTokens: number; readonly completionTokens: number } | undefined;
  readonly frames?: readonly string[] | undefined;
  readonly causeChain?: readonly string[] | undefined;
} {
  // `providerErrorDetail` (keiko-model-gateway/resilience.ts) is the SAME instanceof-based
  // derivation `gateway.retry.*` lines already use — reused, not re-implemented, so a diagnostic
  // record and its sibling retry line never disagree about what a `ProviderError`/`RateLimitError`
  // carried (ADR-0173 D5 g26).
  const detail = providerErrorDetail(error);
  return {
    errorClass: contentFreeErrorClass(error),
    code: machineToken(safeProperty(error, "code")) ?? causeMachineCode(error),
    gatewayRequestId: machineToken(safeProperty(error, "requestId")),
    httpStatus: detail.httpStatus,
    retryAfterMs: detail.retryAfterMs,
    partialUsage: partialUsageCounts(safeProperty(error, "partialUsage")),
    frames: nonEmpty(keikoStackFrames(error)),
    causeChain: nonEmpty(causeChain(error)),
  };
}

// Accepts only the numeric counts (GatewayError.partialUsage shape) — anything
// else is dropped so a hostile/foreign `partialUsage` value can never smuggle
// content into a diagnostic record.
function partialUsageCounts(
  value: unknown,
): { readonly promptTokens: number; readonly completionTokens: number } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const promptTokens = safeProperty(value, "promptTokens");
  const completionTokens = safeProperty(value, "completionTokens");
  if (
    typeof promptTokens !== "number" ||
    !Number.isFinite(promptTokens) ||
    typeof completionTokens !== "number" ||
    !Number.isFinite(completionTokens)
  ) {
    return undefined;
  }
  return { promptTokens, completionTokens };
}

function allowlistedSummary(value: unknown): ServerDiagnosticSummary | undefined {
  return typeof value === "string" && SERVER_DIAGNOSTIC_SUMMARY_SET.has(value)
    ? (value as ServerDiagnosticSummary)
    : undefined;
}

function compatibilitySummary(
  redact: (message: string) => string,
): ServerDiagnosticSummary | undefined {
  try {
    return allowlistedSummary(redact(DEFAULT_SERVER_DIAGNOSTIC_SUMMARY));
  } catch {
    return undefined;
  }
}

// An operation label shaped like `"GET /api/foo/bar"` (a method word, a space, then a path
// starting with `/`) carries a live request path in its trailing word, and a path segment can be
// a customer-chosen identifier — a project name, a repository, a capsule id — exactly the raw
// content this record's own contract (counts, hashes, closed-vocabulary labels; never customer
// content) forbids. `redactRoutePath` (route-template.ts) is the reducer the HTTP request line
// itself already uses for the same purpose; calling it here reuses that one reduction instead of
// writing a second one, so there is exactly one place that decides what a route "looks like" once
// redacted. `SOURCE_LABEL_SHAPE` never admits a `/`, so this only ever runs for `fallback ===
// "server.operation"`. A label with no path component (e.g. `"chat.stream"`) is returned as-is.
function pathReducedOperationLabel(value: string): string | undefined {
  const spaceIndex = value.indexOf(" ");
  const prefix = spaceIndex === -1 ? "" : value.slice(0, spaceIndex + 1);
  const path = spaceIndex === -1 ? value : value.slice(spaceIndex + 1);
  if (!path.startsWith("/")) return value;
  const template = redactRoutePath(path, MAX_DIAGNOSTIC_LABEL_LENGTH - prefix.length);
  return template === undefined ? undefined : `${prefix}${template}`;
}

function diagnosticLabel(
  value: unknown,
  shape: RegExp,
  fallback: "server.operation" | "server.diagnostic",
): string {
  if (
    typeof value !== "string" ||
    value.length > MAX_DIAGNOSTIC_LABEL_LENGTH ||
    !shape.test(value)
  ) {
    return fallback;
  }
  if (fallback !== "server.operation") return value;
  // A path this server does not serve (an unknown route) or one wearing traversal segments
  // (`redactRoutePath` fails closed on both) is not partially echoed — the whole label degrades
  // to the fallback, same fail-closed direction `redactRoutePath` itself documents.
  return pathReducedOperationLabel(value) ?? fallback;
}

// A fixed, content-free stand-in for a `correlationId` that fails `isValidCorrelationId`.
// `correlationId` is required by `ServerDiagnosticRecord`, so — unlike the optional
// `parentCorrelationId`, which can simply be omitted — an out-of-shape value cannot be dropped
// outright without leaving the field empty. Substituting this marker keeps the record's own shape
// intact while guaranteeing the value that reaches a sink is never the hostile original.
const INVALID_CORRELATION_ID_MARKER = "invalid-correlation-id";

function sanitizedCorrelationId(value: string): string {
  return isValidCorrelationId(value) ? value : INVALID_CORRELATION_ID_MARKER;
}

function sanitizedParentCorrelationId(value: string | undefined): string | undefined {
  return value !== undefined && isValidCorrelationId(value) ? value : undefined;
}

// `diagnosticActivityLogFields` already shape-guards `parentCorrelationId` when projecting a record
// into the activity-log `extra` object — but that guard runs too late to help the stderr track,
// which serializes the record via `JSON.stringify`. A `parentCorrelationId` (or, for symmetry, a
// `correlationId`) that fails `isValidCorrelationId` — e.g. one carrying an embedded CRLF — would
// otherwise reach that stderr line untouched, regardless of what the activity-log projection does
// with its own copy. The sanitizer is applied by `defaultServerDiagnosticSink.record()` itself, the
// one place that writes, so it covers every caller of the default sink whether or not it went
// through `emitServerDiagnostic` — three production sites call `.record()` directly.
// `emitServerDiagnostic` applies it as well so a caller-supplied sink never observes the hostile
// original; the operation is idempotent. `diagnosticActivityLogFields`'s own guard remains in place
// as defence in depth.
function validationCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function validationReasons(value: unknown): readonly PackValidationReason[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const reasons = value.filter(
    (item: unknown): item is PackValidationReason =>
      typeof item === "string" && PACK_VALIDATION_REASON_SET.has(item),
  );
  return [...new Set(reasons)].slice(0, PACK_VALIDATION_REASONS.length);
}

function diagnosticValidationFields(
  record: ServerDiagnosticRecord,
): Partial<ServerDiagnosticRecord> {
  return {
    diagnosticOutcome: DIAGNOSTIC_OUTCOMES.find((outcome) => outcome === record.diagnosticOutcome),
    validationReasons: validationReasons(record.validationReasons),
    violationCount: validationCount(record.violationCount),
    validatorThrew: typeof record.validatorThrew === "boolean" ? record.validatorThrew : undefined,
    sourceIndex: validationCount(record.sourceIndex),
    originalCode:
      record.originalCode === "CONTEXT_PACK_OMISSIONS_INVALID" ? record.originalCode : undefined,
    completionKind: record.completionKind === "conflict" ? record.completionKind : undefined,
  };
}

function sanitizeDiagnosticRecord(record: ServerDiagnosticRecord): ServerDiagnosticRecord {
  return {
    ...record,
    ...diagnosticValidationFields(record),
    correlationId: sanitizedCorrelationId(record.correlationId),
    parentCorrelationId: sanitizedParentCorrelationId(record.parentCorrelationId),
    diagnosticStage: diagnosticStage(record.diagnosticStage),
    ...diagnosticRuntimeStartupFields(record),
  };
}

// Emits a diagnostic record through the provided sink (falling back to the default stderr sink).
// Never throws — a diagnostic sink failure must not compound the original request failure. It is
// not silent either (#3532): the lost record is counted in the process loss ledger and reported
// once, body-free and throttled, on the independent stderr channel. The correlation id is read
// through the same fail-closed accessor the classifier uses, so a hostile record cannot turn the
// report itself into a second failure.
export function emitServerDiagnostic(
  sink: ServerDiagnosticSink | undefined,
  record: ServerDiagnosticRecord,
): void {
  try {
    (sink ?? defaultServerDiagnosticSink).record(sanitizeDiagnosticRecord(record));
  } catch (error) {
    recordActivityLogLoss("diagnostic-sink-failed");
    const correlationId = safeProperty(record, "correlationId");
    reportServerLogFailure(error, {
      op: "server.diagnostic.failure",
      ...(typeof correlationId === "string" ? { correlationId } : {}),
      loss: "event-dropped",
    });
  }
}

// The optional half of `describeError`'s output, each field omitted (never written as
// `undefined`) rather than always present — split out of `serverDiagnosticFromError` purely to
// keep that function's cyclomatic complexity under the repository's limit as the field set grows;
// the omission contract itself is unchanged from before this split.
function describedErrorFields(
  described: ReturnType<typeof describeError>,
): Partial<
  Pick<
    ServerDiagnosticRecord,
    | "code"
    | "gatewayRequestId"
    | "httpStatus"
    | "retryAfterMs"
    | "partialUsage"
    | "frames"
    | "causeChain"
  >
> {
  return {
    ...(described.code === undefined ? {} : { code: described.code }),
    ...(described.gatewayRequestId === undefined
      ? {}
      : { gatewayRequestId: described.gatewayRequestId }),
    ...(described.httpStatus === undefined ? {} : { httpStatus: described.httpStatus }),
    ...(described.retryAfterMs === undefined ? {} : { retryAfterMs: described.retryAfterMs }),
    ...(described.partialUsage === undefined ? {} : { partialUsage: described.partialUsage }),
    ...(described.frames === undefined ? {} : { frames: described.frames }),
    ...(described.causeChain === undefined ? {} : { causeChain: described.causeChain }),
  };
}

// Convenience: build a record from an unknown error with a current timestamp. Kept separate from
// emit so callers can enrich the record (e.g. add a gatewayRequestId) before emitting.
export function serverDiagnosticFromError(input: {
  readonly correlationId: string;
  readonly parentCorrelationId?: string | undefined;
  readonly operation: string;
  readonly source: string;
  readonly error: unknown;
  readonly summary?: ServerDiagnosticSummary | undefined;
  // Compatibility-only: invoked with the fixed default summary, never with foreign error text.
  readonly redact: (message: string) => string;
  readonly now?: () => number;
}): ServerDiagnosticRecord {
  const described = describeError(input.error);
  const millis = (input.now ?? Date.now)();
  const message =
    allowlistedSummary(input.summary) ??
    compatibilitySummary(input.redact) ??
    DEFAULT_SERVER_DIAGNOSTIC_SUMMARY;
  return {
    correlationId: input.correlationId,
    ...(input.parentCorrelationId === undefined
      ? {}
      : { parentCorrelationId: input.parentCorrelationId }),
    timestamp: new Date(millis).toISOString(),
    operation: diagnosticLabel(input.operation, OPERATION_LABEL_SHAPE, "server.operation"),
    source: diagnosticLabel(input.source, SOURCE_LABEL_SHAPE, "server.diagnostic"),
    errorClass: described.errorClass,
    message,
    ...describedErrorFields({
      ...described,
      code: editDiagnosticCode(input.operation, input.error, described.code),
    }),
  };
}
