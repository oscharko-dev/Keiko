// #3390 (ADR-0043 D11-D14): the OpenCode sidecar's governed tool facade rides THIS route instead
// of a second loopback listener. The Seatbelt `keiko-gateway` profile
// (packages/keiko-sandbox/src/backends.ts buildGatewaySeatbeltCommand) allows network-outbound to
// exactly one loopback destination -- the authenticated BFF port -- per ADR-0043 and the
// NetworkGatewayPolicy contract (packages/keiko-contracts/src/tools.ts). A prior design opened a
// SECOND ephemeral loopback listener for the tool bridge (opencodeRuntimeComposition.ts's
// `KEIKO_TOOL_FACADE_URL`); the sandboxed sidecar's connections to it were refused
// (`ConnectionRefused` / "Was there a typo in the url or port?"), so EVERY `keiko_*` tool call
// failed while only OpenCode-native tools worked. This route dispatches directly to the active
// run's tool bridge (`OpenCodeRuntimeComposition.toolBridge.handle`, exposed as
// `deps.toolFacadeBridge`), which already authenticates the bearer capability and enforces its own
// admission gate (maxInFlight, requestDeadlineMs, abort-on-close) -- this file builds no second
// authenticator, it only reads the request body under the bridge's existing byte budget and
// forwards it.
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "./correlation.js";
import {
  incomingHeaders,
  type OpenCodeToolBridgeResponse,
} from "./coding-runtime/opencodeRuntimeComposition.js";
import { CODING_TOOL_MAX_REQUEST_BODY_BYTES } from "./coding-runtime/codingToolIpc.js";
import type { CodingRuntimeToolFacadeBridge } from "./coding-runtime/codingRuntimeControlPlane.js";
import {
  CODING_CALL_GENERATION_HEADER,
  declaredBodyBytes,
  pauseEndedSettled,
  requestDisconnect,
  type CodingRunPausePass,
} from "./coding-runtime/codingRunPauseHold.js";
import type { UiHandlerDeps } from "./deps.js";
import { readJsonObject } from "./files.js";
import { getServerLogger } from "./observability/index.js";
import { errorBody, type RouteContext, type RouteResult, type HandlerOutcome } from "./routes.js";
import { STREAMING } from "./route-outcome.js";
import { SECURE_WORKSPACE_NATIVE_MAX_RESPONSE_BYTES } from "./coding-runtime/secureWorkspaceTextReadProtocol.js";
import { emitServerDiagnostic, contentFreeErrorClass } from "./diagnostics-log.js";

// Closed vocabulary (AGENTS.md §8): every rejection this route can hand back gets ONE body-free
// warn line naming WHY, never a raw message. A status the bridge can return that is not in this
// table (200 success, 502 a genuine facade-execution failure already diagnosed at its own source,
// 503 no run is currently active) intentionally emits no "rejected" line here. A refused governed
// ask names the human decision's outcome (#3610): denied, expired, cancelled, or unavailable when it
// could not be put to the human. A denied or expired step answers 409 with the call's own refusal
// result, which the plugin returns to the model in place of the call, so the run goes on without it
// (owner decision 2026-09-26, ADR-0124 D6); a cancelled or unavailable ask stays a bare 403.
type CodingSidecarToolFacadeRejectionReason =
  | "native-read-refused"
  | "native-initialization-refused"
  | "native-response-failed"
  | "origin-not-allowed"
  | "capability-invalid"
  | "body-too-large"
  | "body-invalid"
  | "busy"
  | "deadline"
  | "pause-ended"
  | NonNullable<OpenCodeToolBridgeResponse["rejection"]>;

const CODING_SIDECAR_TOOL_FACADE_REJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-sidecar.tool-facade.rejected",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-sidecar-tool-facade.logToolFacadeRejection",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "native-read-refused",
        "native-initialization-refused",
        "native-response-failed",
        "origin-not-allowed",
        "capability-invalid",
        "body-too-large",
        "body-invalid",
        "busy",
        "deadline",
        "pause-ended",
        "approval-denied",
        "approval-expired",
        "approval-cancelled",
        "approval-unavailable",
        "branch-name-refused",
      ],
    },
    // A refused governed ask names its run and its permission request, so the line joins the run's
    // approval.waiting and approval.decided lines (PR #3617 review).
    runId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    requestId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-sidecar-tool-facade-rejection"],
  proofIds: ["coding-sidecar.tool-facade.rejected.line"],
  releaseImpact: "patch",
});

const TOOL_FACADE_REJECTION_ERROR_KIND: Readonly<
  Record<CodingSidecarToolFacadeRejectionReason, ActivityLogErrorKind>
> = {
  "native-read-refused": "authority-denied",
  "native-initialization-refused": "authority-denied",
  "native-response-failed": "unavailable",
  "origin-not-allowed": "authority-denied",
  "capability-invalid": "permission-denied",
  "body-too-large": "invalid-request",
  "body-invalid": "invalid-request",
  busy: "unavailable",
  deadline: "timeout",
  "pause-ended": "cancelled",
  "approval-denied": "authority-denied",
  "approval-expired": "timeout",
  "approval-cancelled": "cancelled",
  "approval-unavailable": "unavailable",
  "branch-name-refused": "invalid-request",
};

interface ToolFacadeStatusMapping {
  readonly reason?: CodingSidecarToolFacadeRejectionReason;
  readonly code: string;
  readonly message: string;
}

const TOOL_FACADE_STATUS_MAPPINGS: ReadonlyMap<number, ToolFacadeStatusMapping> = new Map([
  [
    401,
    {
      reason: "capability-invalid",
      code: "UNAUTHORIZED",
      message: "Coding tool facade authentication failed.",
    },
  ],
  [
    403,
    {
      reason: "origin-not-allowed",
      code: "FORBIDDEN",
      message: "Coding tool facade request is denied.",
    },
  ],
  [
    400,
    { reason: "body-invalid", code: "BAD_REQUEST", message: "Request body is not valid JSON." },
  ],
  [
    413,
    {
      reason: "body-too-large",
      code: "PAYLOAD_TOO_LARGE",
      message: "Request body exceeds the size limit.",
    },
  ],
  [
    429,
    {
      reason: "busy",
      code: "CODING_TOOL_FACADE_BUSY",
      message: "Coding tool facade is busy; retry shortly.",
    },
  ],
  [
    408,
    {
      reason: "deadline",
      code: "CODING_TOOL_FACADE_DEADLINE_EXCEEDED",
      message: "Coding tool facade call exceeded its deadline.",
    },
  ],
]);

const TOOL_FACADE_DEFAULT_MAPPING: ToolFacadeStatusMapping = {
  code: "CODING_TOOL_FACADE_UNAVAILABLE",
  message: "Coding tool facade call failed.",
};

// The refused asks whose own result the model reads in place of the call (ADR-0124 D6).
const PASSED_THROUGH_REJECTIONS: ReadonlySet<OpenCodeToolBridgeResponse["rejection"]> = new Set([
  "approval-denied",
  "approval-expired",
  "branch-name-refused",
]);

// The 408 mapping is shared between the bridge-returned deadline (a call admitted then aborted
// mid-execution) and the route's own body-ingestion deadline below -- one message, not two.
const TOOL_FACADE_DEADLINE_MAPPING =
  TOOL_FACADE_STATUS_MAPPINGS.get(408) ?? TOOL_FACADE_DEFAULT_MAPPING;

/** Body-free: `reason` is closed, `status` is a number -- never the request or facade body. */
function logToolFacadeRejection(
  ctx: RouteContext,
  status: number,
  reason: CodingSidecarToolFacadeRejectionReason,
  approval?: OpenCodeToolBridgeResponse["approval"],
  runId?: string,
): void {
  const owningRun = runId ?? approval?.runId;
  getServerLogger().warn(
    activityLogEvent(
      CODING_SIDECAR_TOOL_FACADE_REJECTED_OPERATION,
      {
        correlationId: correlationIdOrUnknown(runId ?? ctx.correlationId),
        ...(runId === undefined && approval !== undefined
          ? { parentCorrelationId: approval.runId }
          : {}),
        status,
        errorKind: TOOL_FACADE_REJECTION_ERROR_KIND[reason],
      },
      {
        reason,
        ...(owningRun === undefined ? {} : { runId: owningRun }),
        ...(approval === undefined ? {} : { requestId: approval.requestId }),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function hasBrowserOrigin(ctx: RouteContext): boolean {
  return ctx.req.headers.origin !== undefined;
}

function isRouteResult(value: unknown): value is RouteResult {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { status?: unknown }).status === "number" &&
    "body" in value
  );
}

function unavailableToolFacadeRequest(ctx: RouteContext): RouteResult {
  return {
    status: 503,
    body: errorBody(
      "CODING_TOOL_FACADE_UNAVAILABLE",
      "No coding run is currently active.",
      ctx.correlationId,
    ),
  };
}

// Mirrors the retired raw-listener bridge's own disconnect handling (opencodeRuntimeComposition.ts
// `bindToolDisconnect`, pre-#3390), now driven from the ROUTE's request/response instead of an
// internal admission object: the bridge's `handle` merges this signal with its own deadline abort
// through the ONE existing cancellation path, so "abort-on-close" stays effective end-to-end.
function bodyReadRejectionReason(status: number): CodingSidecarToolFacadeRejectionReason {
  if (status === 413) return "body-too-large";
  if (status === 408) return "deadline";
  return "body-invalid";
}

/**
 * Bounds body ingestion by the SAME per-run deadline the admission gate applies to execution
 * (`bridge.requestDeadlineMs`) -- previously a slow/partial POST buffered for as long as Node's
 * generic socket defaults allowed, because the gate's own deadline timer only starts once
 * `bridge.handle` is called, i.e. after the whole body has already arrived (#3390 follow-up).
 * On timeout this settles 408 WITHOUT touching `ctx.req` (unlike the other route handlers'
 * `req.resume()`-to-drain convention, `req.destroy()` here would tear down the socket the 408
 * response itself needs to go out on, since request and response share one connection) -- the
 * abandoned `readJsonObject` read is left to finish or error on its own; whichever settles this
 * promise first (body finishes, or the deadline fires) wins, and the loser is a no-op.
 */
function readToolFacadeBody(
  ctx: RouteContext,
  deadlineMs: number,
): Promise<Record<string, unknown> | RouteResult> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        status: 408,
        body: errorBody(
          TOOL_FACADE_DEADLINE_MAPPING.code,
          TOOL_FACADE_DEADLINE_MAPPING.message,
          ctx.correlationId,
        ),
      });
    }, deadlineMs);
    timer.unref();
    void readJsonObject(ctx.req, CODING_TOOL_MAX_REQUEST_BODY_BYTES).then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          status: 400,
          body: errorBody("BAD_REQUEST", "Request body could not be read.", ctx.correlationId),
        });
      },
    );
  });
}

function toolFacadeRouteResult(
  ctx: RouteContext,
  result: OpenCodeToolBridgeResponse,
  runId: string | undefined,
): RouteResult {
  if (result.status === 200) {
    return { status: 200, body: JSON.parse(result.body) as unknown };
  }
  const mapping = TOOL_FACADE_STATUS_MAPPINGS.get(result.status) ?? TOOL_FACADE_DEFAULT_MAPPING;
  // Only a bare 403 is an origin refusal; a refused governed ask names its decision (#3610).
  const reason = result.rejection ?? mapping.reason;
  if (reason !== undefined)
    logToolFacadeRejection(ctx, result.status, reason, result.approval, runId);
  // The model reads a refused step's own result in place of the call (ADR-0124 D6). Only the
  // denied or expired ask's own result passes; any other 409 gets the mapped refusal (PR #3625
  // review).
  if (result.status === 409 && PASSED_THROUGH_REJECTIONS.has(result.rejection)) {
    return { status: 409, body: JSON.parse(result.body) as unknown };
  }
  return {
    status: result.status,
    body: errorBody(mapping.code, mapping.message, ctx.correlationId),
  };
}

function authenticatedToolRunId(ctx: RouteContext, deps: UiHandlerDeps): string | undefined {
  const header = ctx.req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return undefined;
  return toolRunId(
    deps.runtimeCapabilityAuthenticator?.authenticate(header.slice(7), "tool-facade"),
  );
}

// A tool call enters its run's pause gate before its body is read (#4698 review), so a paused run
// parks a bounded number of calls. A retry after a busy answer carries the generation that answer
// handed it, so a replaced task's retry is still its own call and is ended like it.
function enterToolPause(ctx: RouteContext, deps: UiHandlerDeps): CodingRunPausePass | undefined {
  const header = ctx.req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return undefined;
  const carried = carriedCallGeneration(ctx.req.headers[CODING_CALL_GENERATION_HEADER]);
  return deps.runtimeCapabilityAuthenticator?.enterPause?.(header.slice(7), {
    kind: "tool",
    correlationId: correlationIdOrUnknown(ctx.correlationId),
    ...(carried === undefined ? {} : { carriedGeneration: carried }),
  });
}

// A header that is not one decimal generation is still a retry the gate cannot place: it carries
// generation 0, which the gate retires (fail closed).
function carriedCallGeneration(value: string | readonly string[] | undefined): number | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value) ? Number(value) : 0;
}

// Only a call that starts new work waits in a pause. A native read's later packets (its byte, stat
// and list requests and its close) settle an invocation already admitted, so once read they pass at
// once and meet their own invocation-specific validation (#4698 review). While the paused run's gate
// is full such a packet is read in the gate's bounded lifecycle lane and still never waits for
// Resume (#4698 lab audit).
function startsNewWork(parsed: Record<string, unknown>): boolean {
  return parsed.action !== "native-read-invocation" || parsed.phase === "begin";
}

/**
 * A tool call of a paused run waits for Resume (#4698 R10), its deadline starting once it may run.
 * A pause that ends any other way first lets the stopping runtime's own abort end the call; one
 * still waiting then gets `410` with the closed code `CODING_RUN_PAUSE_ENDED`, which the plugin's
 * clients read as an interruption, never as a failed tool.
 */
async function pauseAnswer(
  ctx: RouteContext,
  pass: CodingRunPausePass | undefined,
  parsed: Record<string, unknown>,
  signal: AbortSignal,
  runId: string | undefined,
): Promise<RouteResult | undefined> {
  if (pass === undefined || !startsNewWork(parsed)) return undefined;
  if ((await pass.wait(signal)) !== "ended") return undefined;
  await pauseEndedSettled(signal);
  return pauseEndedAnswer(ctx, runId);
}

function pauseEndedAnswer(ctx: RouteContext, runId: string | undefined): RouteResult {
  logToolFacadeRejection(ctx, 410, "pause-ended", undefined, runId);
  return {
    status: 410,
    body: errorBody(
      "CODING_RUN_PAUSE_ENDED",
      "The run's pause ended without Resume.",
      ctx.correlationId,
    ),
  };
}

function toolRunId(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("ok" in result) || result.ok !== true)
    return undefined;
  const binding = "binding" in result ? result.binding : undefined;
  return typeof binding === "object" &&
    binding !== null &&
    "runId" in binding &&
    typeof binding.runId === "string"
    ? binding.runId
    : undefined;
}

/**
 * POST /api/coding-sidecar/tool -- the ONE loopback destination the sandboxed OpenCode sidecar's
 * governed tool calls (`keiko_workspace_discover`, `keiko_git_status`, …) reach, riding the SAME
 * attested BFF port as `/api/coding-sidecar/gateway/*` instead of a second listener the Seatbelt
 * profile denies.
 */
export async function handleCodingSidecarToolFacade(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<HandlerOutcome> {
  if (hasBrowserOrigin(ctx)) {
    logToolFacadeRejection(ctx, 403, "origin-not-allowed");
    return {
      status: 403,
      body: errorBody("FORBIDDEN", "Coding tool facade request is denied.", ctx.correlationId),
    };
  }
  const runId = authenticatedToolRunId(ctx, deps);
  if (
    runId === undefined &&
    deps.runtimeCapabilityAuthenticator !== undefined &&
    deps.toolFacadeBridge !== undefined
  ) {
    return toolFacadeRouteResult(ctx, { status: 401, body: "" }, undefined);
  }
  const bridge = deps.toolFacadeBridge?.resolve(runId);
  if (bridge === undefined) {
    return unavailableToolFacadeRequest(ctx);
  }
  const entered = enterToolPause(ctx, deps);
  const disconnect = requestDisconnect(ctx.req, ctx.res);
  const read = onceToolFacadeBody(ctx, bridge.requestDeadlineMs);
  try {
    // Beyond the paused run's bound the call waits here, its body unread; only a caller that left
    // ends it. A small packet is read in the gate's lifecycle lane, and one that only settles an
    // admitted native read (or that no call can be made of) goes on at once.
    const probe = {
      declaredBytes: declaredBodyBytes(ctx.req),
      settlesOnly: async (): Promise<boolean> => {
        const parsed = await read();
        return isRouteResult(parsed) || !startsNewWork(parsed);
      },
    };
    if (entered !== undefined && !(await entered.ready(disconnect.signal, probe, ctx.req)))
      return pauseEndedAnswer(ctx, runId);
    return await readAndDispatchToolCall(ctx, read, entered, { bridge, runId }, disconnect.signal);
  } finally {
    entered?.release();
    disconnect.detach();
  }
}

// The body is read at most once, whether the gate's lifecycle lane or the dispatch reads it first.
function onceToolFacadeBody(
  ctx: RouteContext,
  deadlineMs: number,
): () => Promise<Record<string, unknown> | RouteResult> {
  let parsed: Promise<Record<string, unknown> | RouteResult> | undefined;
  return () => (parsed ??= readToolFacadeBody(ctx, deadlineMs));
}

async function readAndDispatchToolCall(
  ctx: RouteContext,
  read: () => Promise<Record<string, unknown> | RouteResult>,
  pass: CodingRunPausePass | undefined,
  {
    bridge,
    runId,
  }: { readonly bridge: CodingRuntimeToolFacadeBridge; readonly runId: string | undefined },
  signal: AbortSignal,
): Promise<HandlerOutcome> {
  const parsed = await read();
  if (isRouteResult(parsed)) {
    logToolFacadeRejection(
      ctx,
      parsed.status,
      bodyReadRejectionReason(parsed.status),
      undefined,
      runId,
    );
    return parsed;
  }
  const ended = await pauseAnswer(ctx, pass, parsed, signal, runId);
  pass?.release();
  if (ended !== undefined) return ended;
  const answer = await dispatchRunToolCall(ctx, bridge, parsed, runId, signal, pass?.heldMs() ?? 0);
  return withCallGeneration(answer, pass);
}

// A busy answer hands the call its generation, which its retry carries back (#4698 review).
function withCallGeneration(
  answer: HandlerOutcome,
  pass: CodingRunPausePass | undefined,
): HandlerOutcome {
  if (answer === STREAMING || answer.status !== 429 || pass === undefined) return answer;
  return {
    ...answer,
    headers: { ...answer.headers, [CODING_CALL_GENERATION_HEADER]: String(pass.generation) },
  };
}

async function dispatchRunToolCall(
  ctx: RouteContext,
  bridge: CodingRuntimeToolFacadeBridge,
  parsed: Record<string, unknown>,
  runId: string | undefined,
  signal: AbortSignal,
  heldMs: number,
): Promise<HandlerOutcome> {
  const deadlineAtMs = Date.now() + bridge.requestDeadlineMs;
  const result = await bridge.handle({
    method: "POST",
    headers: incomingHeaders(ctx.req.headers),
    body: JSON.stringify(parsed),
    signal,
    ...(heldMs > 0 ? { heldMs } : {}),
  });
  if (result.nativeBytes !== undefined)
    return await deliverNativeToolBytes(ctx, result, signal, deadlineAtMs);
  if (result.nativeResult === true) {
    if (result.status !== 200)
      logToolFacadeRejection(
        ctx,
        result.status,
        parsed.action === "native-read-invocation"
          ? "native-read-refused"
          : "native-initialization-refused",
        undefined,
        runId,
      );
    return { status: result.status, body: JSON.parse(result.body) as unknown };
  }
  return toolFacadeRouteResult(ctx, result, runId);
}

async function deliverNativeToolBytes(
  ctx: RouteContext,
  result: OpenCodeToolBridgeResponse,
  signal: AbortSignal,
  deadlineAtMs: number,
): Promise<HandlerOutcome> {
  const bytes = result.nativeBytes;
  if (bytes === undefined) throw new TypeError("native-response-missing");
  try {
    if (result.status !== 200 || bytes.byteLength > SECURE_WORKSPACE_NATIVE_MAX_RESPONSE_BYTES)
      throw new TypeError("native-response-invalid");
    ctx.res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    await writeNativeBytes(ctx, bytes, signal, deadlineAtMs);
  } catch (error) {
    reportNativeDeliveryFailure(ctx, error);
    ctx.res.destroy();
  } finally {
    bytes.fill(0);
  }
  return STREAMING;
}

function writeNativeBytes(
  ctx: RouteContext,
  bytes: Uint8Array,
  signal: AbortSignal,
  deadlineAtMs: number,
): Promise<void> {
  const refusal = nativeDeliveryRefusal(signal, deadlineAtMs);
  if (refusal !== undefined) return Promise.reject(refusal);
  return new Promise((resolve, reject) => {
    let offset = 0;
    let settled = false;
    let detachLifetime = (): void => undefined;
    const cleanup = (): void => {
      settled = true;
      detachLifetime();
      ctx.res.removeListener("drain", write);
      ctx.res.removeListener("finish", finished);
      ctx.res.removeListener("close", closed);
      ctx.res.removeListener("error", reportNativeWriteFailure);
    };
    const finished = (): void => {
      cleanup();
      resolve();
    };
    const reportNativeWriteFailure = (error: unknown): void => {
      cleanup();
      reject(error instanceof Error ? error : new TypeError("native-response-failed"));
    };
    const closed = (): void => {
      if (ctx.res.writableFinished) finished();
      else reportNativeWriteFailure(new Error("native-response-disconnected"));
    };
    const write = (): void => {
      if (settled) return;
      try {
        offset = writeNativeChunks(ctx, bytes, offset);
        if (!ctx.res.writableEnded) ctx.res.once("drain", write);
      } catch (error) {
        reportNativeWriteFailure(error);
      }
    };
    ctx.res.once("finish", finished);
    ctx.res.once("close", closed);
    ctx.res.once("error", reportNativeWriteFailure);
    detachLifetime = bindNativeDeliveryLifetime(signal, deadlineAtMs, reportNativeWriteFailure);
    if (ctx.res.destroyed) closed();
    else write();
  });
}

function nativeDeliveryRefusal(
  signal: AbortSignal,
  deadlineAtMs: number,
): DOMException | undefined {
  if (signal.aborted) return new DOMException("native-response-aborted", "AbortError");
  if (deadlineAtMs <= Date.now())
    return new DOMException("native-response-deadline", "TimeoutError");
  return undefined;
}

function writeNativeChunks(ctx: RouteContext, bytes: Uint8Array, start: number): number {
  let offset = start;
  while (offset < bytes.byteLength) {
    const end = Math.min(offset + 65536, bytes.byteLength);
    const part = bytes.subarray(offset, end);
    offset = end;
    if (!ctx.res.write(part)) return offset;
  }
  ctx.res.end();
  return offset;
}

function bindNativeDeliveryLifetime(
  signal: AbortSignal,
  deadlineAtMs: number,
  reportFailure: (error: unknown) => void,
): () => void {
  const onAbort = (): void => {
    reportFailure(new DOMException("native-response-aborted", "AbortError"));
  };
  const timer = setTimeout(
    () => {
      reportFailure(new DOMException("native-response-deadline", "TimeoutError"));
    },
    Math.max(0, deadlineAtMs - Date.now()),
  );
  signal.addEventListener("abort", onAbort, { once: true });
  return (): void => {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  };
}

function reportNativeDeliveryFailure(ctx: RouteContext, error: unknown): void {
  const timedOut = error instanceof DOMException && error.name === "TimeoutError";
  logToolFacadeRejection(
    ctx,
    timedOut ? 408 : 502,
    timedOut ? "deadline" : "native-response-failed",
  );
  emitServerDiagnostic(undefined, {
    correlationId: correlationIdOrUnknown(ctx.correlationId),
    timestamp: new Date().toISOString(),
    operation: "coding-runtime.tool-bridge",
    source: "coding-sidecar-tool-facade.native-response",
    errorClass: contentFreeErrorClass(error),
    message: "server-operation-failed",
  });
}
