import type { AtlassianHttpLifecycleOptions } from "./httpComposition.js";
// Issue #2241 — Atlassian connector credential custody BFF routes (ADR-0128 D2/D3, ADR-0129 D3).
//
//   POST   /api/atlassian-connectors/credentials                  create (write-only: responds
//                                                                 authRef + metadata, never the
//                                                                 secret — the request body is the
//                                                                 ONLY hop the token ever makes)
//   GET    /api/atlassian-connectors/credentials                  list metadata
//   DELETE /api/atlassian-connectors/credentials/:authRef         delete (removes ciphertext;
//                                                                 invalidates the authRef)
//   POST   /api/atlassian-connectors/credentials/:authRef/verify  bounded connection probe →
//                                                                 closed union ok | auth-failed |
//                                                                 forbidden | unreachable | timeout
//
// CSRF + JSON content-type are enforced by the server's state-changing-request gate (POST/DELETE
// flow through it). Expected failures answer typed 4xx codes whose messages are content-free by
// construction (custody errors carry field NAMES, never submitted values). Unexpected failures
// (vault or metadata-store faults) propagate to the server's top-level catch, which answers an
// opaque 500 carrying the request correlation id and routes the redacted cause to the operator
// diagnostic sink — the exact contract `check:error-observability` enforces.

import type { IncomingMessage } from "node:http";
import { verifyStoredCredential } from "./credentialVerification.js";
import {
  AtlassianCredentialCustodyError,
  type AtlassianCredentialCustody,
  type AtlassianCredentialMetadata,
  type AtlassianHttpBodyPort,
  type AtlassianHttpPort,
} from "@oscharko-dev/keiko-connectors";
import { isAtlassianConnectorAuthRef } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  contentFreeErrorClass,
  emitServerDiagnostic,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { errorBody, type RouteContext, type RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  recordCredentialCreated,
  recordCredentialsListed,
  recordCredentialUpdated,
} from "./credentialActivity.js";
import {
  jiraChatActorDigest,
  ownsAtlassianCredential,
  publicAtlassianCredential,
} from "./jiraPodAccess.js";

const MAX_CREDENTIAL_BODY_BYTES = 16_000;

const ATLASSIAN_CREDENTIAL_REJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "atlassian.credential.rejected",
  category: "security",
  owner: "keiko-server",
  emitter: "atlassian.credentialRoutes.recordCustodyRejection",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "invalid-input",
        "unsupported-auth-scheme",
        "credential-not-found",
        "credential-limit-exceeded",
        "creation-conflict",
        "credential-changed",
        "credential-unreadable",
        "vault-unavailable",
      ],
    },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["atlassian-credential-custody"],
  proofIds: ["atlassian.credential.rejected.reason"],
  releaseImpact: "patch",
});

// The injected handler dependencies (composed in deps.ts via wiring.ts). The custody surface is
// write-only; the narrow execution resolver is NOT here — it lives inside the two port-factory
// closures, so no route can reach a stored secret (ADR-0128 D2). The body-less port serves the
// verify probe; the bounded-body port serves the sync lane (Issue #2242).
export interface AtlassianCredentialHttpOptions extends AtlassianHttpLifecycleOptions {
  /** Server-owned invocation purpose; explicit probes own their verification observation. */
  readonly purpose?: "request" | "verification";
}

export interface AtlassianConnectorCredentialDeps {
  /** Fixed private Identity/Avatar ports; cookie and human secret resolvers stay inside wiring. */
  readonly jiraPrivatePortFactory?: (
    metadata: AtlassianCredentialMetadata,
    context: import("@oscharko-dev/keiko-contracts/runtime/managed-mcp").ManagedMcpInvocationContext,
    options: import("./httpPrivateIdentity.js").JiraPrivatePortOptions,
    lifecycle?: AtlassianCredentialHttpOptions,
  ) => import("./httpPrivateIdentity.js").JiraPrivatePortFactoryResult;
  /** Listener lifecycle owned by the BFF, never exposed through an HTTP request. */
  readonly registerListener?: (port: number) => () => void;
  readonly custody: AtlassianCredentialCustody;
  readonly httpPortFactory: (
    metadata: AtlassianCredentialMetadata,
    correlationId?: string,
    lifecycle?: AtlassianCredentialHttpOptions,
  ) => AtlassianHttpPort;
  readonly httpBodyPortFactory: (
    metadata: AtlassianCredentialMetadata,
    correlationId?: string,
    lifecycle?: AtlassianCredentialHttpOptions,
  ) => AtlassianHttpBodyPort;
  // KEIKO-0826 follow-up: optional sink for body-free activity events emitted on every typed
  // custody-error path (`credential-not-found` 404, `unsupported-auth-scheme` 400, `invalid-input`
  // 400, `credential-limit-exceeded` 429). Support bundles reconstruct why a credential operation
  // was rejected from these lines; without them the analyzer sees an opaque client-visible 4xx
  // and cannot tell a benign cap ceiling apart from a validation failure. Optional so the many
  // in-file tests that build deps directly stay backward-compatible; the production wiring
  // always passes `processServerLogSink()`.
  readonly activityLog?: ServerLogSink | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

class BodyTooLargeError extends Error {
  public constructor() {
    super("atlassian connector credential request body too large");
    this.name = "BodyTooLargeError";
  }
}

// KEIKO-0534: unavailable/requireCustody thread the request's correlation id into the 503
// response body, matching manual-pod-routes.ts's convention.
function unavailable(correlationId?: string): RouteResult {
  return {
    status: 503,
    body: errorBody(
      "ATLASSIAN_CONNECTORS_UNAVAILABLE",
      "Atlassian connector credential custody is not configured for this BFF.",
      correlationId,
    ),
  };
}

type DepsOrResult = AtlassianConnectorCredentialDeps | RouteResult;

function requireCustody(deps: UiHandlerDeps, correlationId?: string): DepsOrResult {
  return deps.atlassianConnectorCredentials ?? unavailable(correlationId);
}

function isRouteResult(value: DepsOrResult): value is RouteResult {
  return typeof (value as { status?: unknown }).status === "number";
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_CREDENTIAL_BODY_BYTES) {
        if (!capped) {
          capped = true;
          chunks.length = 0;
          reject(new BodyTooLargeError());
          req.resume();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!capped) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AtlassianCredentialCustodyError("invalid-input", ["request body must be valid JSON"]);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AtlassianCredentialCustodyError("invalid-input", [
      "request body must be a JSON object",
    ]);
  }
  return parsed as Record<string, unknown>;
}

// Maps the closed custody error codes to typed HTTP results. Messages join the content-free
// field-level details (field names + rules only — never submitted values). Custody-storage health
// codes are NOT mapped: they rethrow to the top-level catch (opaque 500 + correlation id +
// redacted operator diagnostic).
function custodyErrorResult(
  error: AtlassianCredentialCustodyError,
  correlationId?: string,
): RouteResult | undefined {
  switch (error.code) {
    case "invalid-input":
      return {
        status: 400,
        body: errorBody(
          "VALIDATION_FAILED",
          error.details.length > 0 ? error.details.join("; ") : error.message,
          correlationId,
        ),
      };
    case "unsupported-auth-scheme":
      return {
        status: 400,
        body: errorBody("AUTH_SCHEME_UNSUPPORTED", error.message, correlationId),
      };
    case "credential-not-found":
      return { status: 404, body: errorBody("CREDENTIAL_NOT_FOUND", error.message, correlationId) };
    case "creation-conflict":
      return { status: 409, body: errorBody("CREATION_CONFLICT", error.message, correlationId) };
    case "credential-changed":
      return { status: 409, body: errorBody("CREDENTIAL_CHANGED", error.message, correlationId) };
    // KEIKO-0826: reject once the custody storage cap
    // (ATLASSIAN_CREDENTIAL_CUSTODY_MAX_ENTRIES) is reached. 429 (Too Many Requests) is the
    // conventional shape for a per-resource rate/cap ceiling — distinct from a validation
    // failure (400) or a not-found (404), and safe for a client to surface as "try again after
    // freeing a slot" rather than as a permanent failure.
    case "credential-limit-exceeded":
      return {
        status: 429,
        body: errorBody("CREDENTIAL_LIMIT_EXCEEDED", error.message, correlationId),
      };
    case "credential-unreadable":
    case "vault-unavailable":
      return undefined;
  }
}

// KEIKO-0826 follow-up: body-free activity event emitted on every typed custody-error path so a
// support bundle can reconstruct why a credential operation was rejected. Never carries submitted
// values — only the (already closed) `error.code`, the mapped HTTP `status`, and the request
// correlationId. Silent no-op when no `activityLog` was wired (test builds, historical callers).
function recordCustodyRejection(
  deps: AtlassianConnectorCredentialDeps,
  ctx: RouteContext,
  errorCode: AtlassianCredentialCustodyError["code"],
  status: number,
): void {
  try {
    deps.activityLog?.write(
      activityLogEvent(
        ATLASSIAN_CREDENTIAL_REJECTED_OPERATION,
        {
          ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
          status,
          errorKind: custodyRejectionErrorKind(errorCode),
        },
        { reason: errorCode },
      ),
    );
  } catch (error) {
    emitServerDiagnostic(deps.diagnostics, {
      correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
      timestamp: new Date().toISOString(),
      operation: "atlassian.credential.rejected",
      source: "atlassian.credential-routes.record-custody-rejection",
      errorClass: contentFreeErrorClass(error),
      message: "atlassian-credential-rejection-activity-log-failed",
    });
  }
}

function custodyRejectionErrorKind(
  errorCode: AtlassianCredentialCustodyError["code"],
): ActivityLogErrorKind {
  switch (errorCode) {
    case "credential-limit-exceeded":
      return "rate-limited";
    case "credential-not-found":
    case "vault-unavailable":
      return "unavailable";
    case "credential-unreadable":
      return "read-failed";
    case "invalid-input":
    case "unsupported-auth-scheme":
    case "creation-conflict":
    case "credential-changed":
      return "validation-failed";
  }
}

async function runHandler(
  deps: AtlassianConnectorCredentialDeps,
  ctx: RouteContext,
  work: () => Promise<RouteResult> | RouteResult,
): Promise<RouteResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return {
        status: 413,
        body: errorBody(
          "PAYLOAD_TOO_LARGE",
          "Request body exceeds the size limit.",
          ctx.correlationId,
        ),
      };
    }
    if (error instanceof AtlassianCredentialCustodyError) {
      const mapped = custodyErrorResult(error, ctx.correlationId);
      if (mapped !== undefined) {
        recordCustodyRejection(deps, ctx, error.code, mapped.status);
        return mapped;
      }
    }
    throw error;
  }
}

// Route params arrive percent-encoded; decode defensively, then validate against the contracts'
// authRef pattern. Malformed and unknown references both answer 404 (fail closed, no oracle
// distinguishing "never existed" from "wrong shape").
function decodeAuthRefParam(ctx: RouteContext): string | undefined {
  const raw = ctx.params.authRef ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  return isAtlassianConnectorAuthRef(decoded) ? decoded : undefined;
}

function credentialNotFound(correlationId?: string): RouteResult {
  return {
    status: 404,
    body: errorBody(
      "CREDENTIAL_NOT_FOUND",
      "Atlassian connector credential is not available.",
      correlationId,
    ),
  };
}

// POST /api/atlassian-connectors/credentials — accepts the raw secret exactly once, seals it into
// the dedicated vault, and answers the non-secret metadata (authRef included). The parsed body is
// handed to custody and never echoed, logged, or attached to an error.
export async function handleCreateAtlassianConnectorCredential(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireCustody(deps, ctx.correlationId);
  if (isRouteResult(guard)) return guard;
  return runHandler(guard, ctx, async () => {
    const body = await readJsonObject(ctx.req);
    const metadata = guard.custody.create(body, jiraChatActorDigest(deps), ctx.correlationId);
    recordCredentialCreated(guard, metadata, ctx.correlationId ?? UNKNOWN_CORRELATION_ID);
    return { status: 200, body: publicAtlassianCredential(metadata) };
  });
}

// GET /api/atlassian-connectors/credentials — non-secret metadata projection only.
export function handleListAtlassianConnectorCredentials(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> | RouteResult {
  const guard = requireCustody(deps, ctx.correlationId);
  if (isRouteResult(guard)) return guard;
  return runHandler(guard, ctx, () => {
    const credentials = guard.custody
      .list(ctx.correlationId)
      .filter((metadata) => ownsAtlassianCredential(deps, metadata))
      .map(publicAtlassianCredential);
    recordCredentialsListed(guard, ctx.correlationId ?? UNKNOWN_CORRELATION_ID, credentials.length);
    return { status: 200, body: { credentials } };
  });
}

// DELETE /api/atlassian-connectors/credentials/:authRef — removes ciphertext and metadata in one
// server-side operation; the authRef is invalidated (later resolution fails closed).
export function handleDeleteAtlassianConnectorCredential(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> | RouteResult {
  const guard = requireCustody(deps, ctx.correlationId);
  if (isRouteResult(guard)) return guard;
  return runHandler(guard, ctx, () => {
    const authRef = decodeAuthRefParam(ctx);
    const metadata = authRef === undefined ? undefined : guard.custody.getMetadata(authRef);
    if (metadata === undefined || !ownsAtlassianCredential(deps, metadata))
      throw new AtlassianCredentialCustodyError("credential-not-found");
    if (!guard.custody.delete(metadata.authRef, ctx.correlationId)) {
      return credentialNotFound(ctx.correlationId);
    }
    return { status: 200, body: { ok: true } };
  });
}

// POST /api/atlassian-connectors/credentials/:authRef/verify — one bounded, read-only probe
// against the credential's configured base URL through the injected transport port. Always
// answers the closed status union on 200; no response body is read, persisted, or echoed.
export function handleVerifyAtlassianConnectorCredential(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> | RouteResult {
  const guard = requireCustody(deps, ctx.correlationId);
  if (isRouteResult(guard)) return guard;
  return runHandler(guard, ctx, async () => {
    const authRef = decodeAuthRefParam(ctx);
    const metadata = authRef === undefined ? undefined : guard.custody.getMetadata(authRef);
    if (metadata === undefined || !ownsAtlassianCredential(deps, metadata))
      throw new AtlassianCredentialCustodyError("credential-not-found");
    const status = await verifyStoredCredential(
      guard,
      metadata,
      ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    );
    return { status: 200, body: { authRef: metadata.authRef, status } };
  });
}

// A replaced token is verified by the same request that stored it, through the same probe, bounds
// and credential-epoch check as an explicit verification, so no client has to remember a second
// call and a closed tab cannot leave the Pod silently unverified (#4353). The answer carries the
// state the probe left: verified, a closed failure status, or unverified when a newer change
// superseded this token before the probe ended (its own check owns the Pod then). The token stays
// stored whatever the probe finds; any other fault propagates to the opaque, correlated 500.
// The request's abort is deliberately not passed to the probe: a client that left (a closed tab) must
// still find the Pod verified or truthfully failed, never half-checked, and the probe is bounded anyway.
async function verifyReplacedToken(
  deps: AtlassianConnectorCredentialDeps,
  updated: AtlassianCredentialMetadata,
  correlationId: string,
): Promise<void> {
  try {
    await verifyStoredCredential(deps, updated, correlationId, "verify-after-replace");
  } catch (error) {
    if (error instanceof AtlassianCredentialCustodyError && error.code === "credential-changed")
      return;
    throw error;
  }
}

/** PATCH updates the owned Live-Pod resource; secret-bearing input never enters the response. */
export function handleUpdateAtlassianConnectorCredential(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> | RouteResult {
  const guard = requireCustody(deps, ctx.correlationId);
  if (isRouteResult(guard)) return guard;
  return runHandler(guard, ctx, async () => {
    const body = await readJsonObject(ctx.req);
    const authRef = decodeAuthRefParam(ctx);
    const metadata = authRef === undefined ? undefined : guard.custody.getMetadata(authRef);
    if (metadata === undefined || !ownsAtlassianCredential(deps, metadata))
      throw new AtlassianCredentialCustodyError("credential-not-found");
    const updated = guard.custody.updateLivePod(metadata.authRef, body, ctx.correlationId);
    let updateKind: "rename" | "replace-token" | "rename-and-replace-token" = "rename";
    if (body.apiToken !== undefined)
      updateKind = body.displayName === undefined ? "replace-token" : "rename-and-replace-token";
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    recordCredentialUpdated(guard, correlationId, updated.generation ?? 1, updateKind);
    if (body.apiToken !== undefined) await verifyReplacedToken(guard, updated, correlationId);
    return {
      status: 200,
      body: publicAtlassianCredential(guard.custody.getMetadata(updated.authRef) ?? updated),
    };
  });
}
