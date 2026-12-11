import {
  GitHubConnectionCustodyError,
  GitHubConnectionStorageError,
  isGitHubConnectionId,
  type GitHubConnectionWriteContext,
} from "@oscharko-dev/keiko-connectors";
import type { GitHubConnectionSaveResponse } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { readJsonRequestBodyOutcome, RequestBodyCancelledError } from "../bounded-request-body.js";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  defaultServerDiagnosticSink,
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { createRequestCancellation } from "../request-cancellation.js";
import { errorBody } from "../route-error.js";
import type { RouteContext, RouteDefinition, RouteResult } from "../routes.js";
import { recordGitHubConnectionActivity } from "./connectionActivity.js";
import { GitHubPodStorageError } from "./podStore.js";
import { gitHubStorageFailure } from "./storageFailure.js";
import type { GitHubConnectionRuntime } from "./wiring.js";

type SettingsDeps = Pick<
  UiHandlerDeps,
  "codingAppSessionChannel" | "githubConnections" | "githubPods" | "diagnostics"
>;
type Action = "create" | "update" | "verify" | "delete";
const BASE = "/api/github-connectors/connections";
const NO_STORE = { "cache-control": "no-store" };
const CREATE_FIELDS = new Set(["baseUrl", "token"]);
const UPDATE_FIELDS = new Set(["baseUrl", "token", "generation"]);
const IDENTITY_FIELDS = new Set(["generation"]);

function failure(
  status: number,
  code: string,
  message: string,
  context: RouteContext,
): RouteResult {
  return { status, headers: NO_STORE, body: errorBody(code, message, context.correlationId) };
}

function denied(context: RouteContext): RouteResult {
  return failure(403, "DENIED", "An active app session is required.", context);
}

function unavailable(context: RouteContext): RouteResult {
  return failure(
    503,
    "GITHUB_CONNECTIONS_UNAVAILABLE",
    "GitHub connection storage is unavailable.",
    context,
  );
}

function invalid(context: RouteContext): RouteResult {
  return failure(400, "BAD_REQUEST", "GitHub connection settings are invalid.", context);
}

function reportRefusal(
  runtime: GitHubConnectionRuntime | undefined,
  context: RouteContext,
  action: Action | "list",
  reason: "invalid-request" | "authorization-changed",
): void {
  if (runtime === undefined) return;
  recordGitHubConnectionActivity(
    runtime.activityLog,
    correlationIdOrUnknown(context.correlationId),
    action,
    "refused",
    reason,
    reason === "invalid-request" ? "validation-failed" : "authority-denied",
  );
}

// The connection store names its closed kind. The Pod store is read to protect a connection in
// use and written when a removal is finished: a failed read could not open it, a failed write
// could not make it durable.
function storageErrorKind(error: unknown): Parameters<typeof recordGitHubConnectionActivity>[5] {
  if (error instanceof GitHubConnectionStorageError) return error.kind;
  if (error instanceof GitHubPodStorageError)
    return error.phase === "read" ? "open-failed" : "durability-failed";
  return "internal";
}

function reportUnexpectedError(
  context: RouteContext,
  runtime: GitHubConnectionRuntime,
  action: Action | "list",
  diagnostics: ServerDiagnosticSink | undefined,
  error: unknown,
): RouteResult {
  const correlationId = correlationIdOrUnknown(context.correlationId);
  const storage = gitHubStorageFailure(error);
  const reason = storage === undefined ? "internal" : "storage-unavailable";
  recordGitHubConnectionActivity(
    runtime.activityLog,
    correlationId,
    action,
    "refused",
    reason,
    storageErrorKind(error),
  );
  emitServerDiagnostic(
    diagnostics ?? defaultServerDiagnosticSink,
    serverDiagnosticFromError({
      correlationId,
      operation: storage?.operation ?? "github.connection.route",
      source: "github-connection-routes",
      error,
      redact: () => "server-operation-failed",
    }),
  );
  return storage === undefined
    ? failure(
        500,
        "INTERNAL_ERROR",
        "The GitHub connection request could not be completed.",
        context,
      )
    : unavailable(context);
}

function settingsList(context: RouteContext, deps: SettingsDeps): RouteResult {
  const runtime = deps.githubConnections;
  if (resolveAppSessionReadAuthority(deps, context.req) === undefined) {
    reportRefusal(runtime, context, "list", "authorization-changed");
    return denied(context);
  }
  if (runtime === undefined) return unavailable(context);
  const correlation = correlationIdOrUnknown(context.correlationId);
  try {
    const connections = runtime.custody.list(correlation);
    recordGitHubConnectionActivity(runtime.activityLog, correlation, "list", "completed");
    return { status: 200, headers: NO_STORE, body: { connections } };
  } catch (error) {
    return reportUnexpectedError(context, runtime, "list", deps.diagnostics, error);
  }
}

function editId(
  context: RouteContext,
  body: Record<string, unknown>,
): { id: string; generation: number } | undefined {
  let id: string;
  try {
    id = decodeURIComponent(context.params.id ?? "");
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
  const { generation } = body;
  return isGitHubConnectionId(id) &&
    typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    generation > 0
    ? { id, generation }
    : undefined;
}

function documentedError(context: RouteContext, error: GitHubConnectionCustodyError): RouteResult {
  if (error.code === "authorization-changed") return denied(context);
  if (error.code === "changed")
    return failure(
      409,
      "GITHUB_CONNECTION_CHANGED",
      "The connection changed. Reload Settings and retry.",
      context,
    );
  if (error.code === "credential-limit")
    return failure(
      409,
      "GITHUB_CONNECTION_LIMIT",
      "Remove an unused connection before adding another.",
      context,
    );
  return failure(
    503,
    "GITHUB_CONNECTIONS_BUSY",
    "The connection store is busy. Retry shortly.",
    context,
  );
}

function recordSave(
  runtime: GitHubConnectionRuntime,
  correlation: string,
  action: Action,
  result: GitHubConnectionSaveResponse,
): RouteResult {
  recordGitHubConnectionActivity(
    runtime.activityLog,
    correlation,
    action,
    result.status === "saved" ? "completed" : "refused",
    result.status === "failed" ? result.reason : undefined,
  );
  return { status: 200, headers: NO_STORE, body: result };
}

function actionFields(action: Action): ReadonlySet<string> {
  if (action === "create") return CREATE_FIELDS;
  return action === "update" ? UPDATE_FIELDS : IDENTITY_FIELDS;
}

function reportInterrupted(
  context: RouteContext,
  runtime: GitHubConnectionRuntime,
  action: Action,
  correlationId: string,
  reason: "request-cancelled" | "authorization-changed",
): RouteResult {
  const cancelled = reason === "request-cancelled";
  recordGitHubConnectionActivity(
    runtime.activityLog,
    correlationId,
    action,
    "refused",
    reason,
    cancelled ? "cancelled" : "authority-denied",
  );
  return cancelled
    ? failure(499, "REQUEST_CANCELLED", "The GitHub connection request was cancelled.", context)
    : denied(context);
}

function recordMutationError(
  context: RouteContext,
  runtime: GitHubConnectionRuntime,
  action: Action,
  write: GitHubConnectionWriteContext,
  diagnostics: ServerDiagnosticSink | undefined,
  error: unknown,
): RouteResult {
  if (write.signal?.aborted === true) {
    // The client is gone, but a store that failed while it left is still a fault to diagnose.
    const lost = gitHubStorageFailure(error);
    if (lost !== undefined)
      emitServerDiagnostic(
        diagnostics ?? defaultServerDiagnosticSink,
        serverDiagnosticFromError({
          correlationId: write.correlationId,
          operation: lost.operation,
          source: "github-connection-routes",
          error,
          redact: () => "server-operation-failed",
        }),
      );
    return reportInterrupted(context, runtime, action, write.correlationId, "request-cancelled");
  }
  if (error instanceof GitHubConnectionCustodyError) {
    recordGitHubConnectionActivity(
      runtime.activityLog,
      write.correlationId,
      action,
      "refused",
      error.code,
    );
    return documentedError(context, error);
  }
  return reportUnexpectedError(context, runtime, action, diagnostics, error);
}

function refuseInvalid(
  context: RouteContext,
  runtime: GitHubConnectionRuntime,
  action: Action,
): RouteResult {
  reportRefusal(runtime, context, action, "invalid-request");
  return invalid(context);
}

// A connection is removed only while no Pod names it. The Pod runtime decides that under the same
// lease as every Pod write, so no client can remove a token a saved Pod uses.
function removeConnection(
  context: RouteContext,
  runtime: GitHubConnectionRuntime,
  pods: SettingsDeps["githubPods"],
  identity: { readonly id: string; readonly generation: number },
  write: GitHubConnectionWriteContext,
): RouteResult {
  const correlation = write.correlationId;
  if (pods === undefined) runtime.custody.remove(identity, write);
  else if (pods.removeUnusedConnection(identity, write) === "in-use") {
    recordGitHubConnectionActivity(
      runtime.activityLog,
      correlation,
      "delete",
      "refused",
      "connection-in-use",
    );
    return failure(
      409,
      "GITHUB_CONNECTION_IN_USE",
      "A GitHub Pod uses this connection. Remove the Pod instead.",
      context,
    );
  }
  recordGitHubConnectionActivity(runtime.activityLog, correlation, "delete", "completed");
  return { status: 200, headers: NO_STORE, body: { ok: true } };
}

async function applyMutation(
  context: RouteContext,
  runtime: GitHubConnectionRuntime,
  action: Action,
  body: Record<string, unknown>,
  write: GitHubConnectionWriteContext,
  pods: SettingsDeps["githubPods"],
): Promise<RouteResult> {
  const correlation = write.correlationId;
  const fields = actionFields(action);
  if (Object.keys(body).some((key) => !fields.has(key)))
    return refuseInvalid(context, runtime, action);
  const edit = editId(context, body);
  if (action === "delete" || action === "verify") {
    if (edit === undefined) return refuseInvalid(context, runtime, action);
    if (action === "verify") {
      return recordSave(runtime, correlation, action, await runtime.custody.verify(edit, write));
    }
    return removeConnection(context, runtime, pods, edit, write);
  }
  if (action === "update" && edit === undefined) return refuseInvalid(context, runtime, action);
  const result = await runtime.custody.save(body.baseUrl, body.token, edit, write);
  return recordSave(runtime, correlation, action, result);
}

async function mutate(
  context: RouteContext,
  deps: SettingsDeps,
  action: Action,
): Promise<RouteResult> {
  const authority = resolveAppSessionReadAuthority(deps, context.req);
  const runtime = deps.githubConnections;
  if (authority === undefined) {
    reportRefusal(runtime, context, action, "authorization-changed");
    return denied(context);
  }
  if (runtime === undefined) return unavailable(context);
  const correlationId = correlationIdOrUnknown(context.correlationId);
  const cancellation = createRequestCancellation(context, "GitHub connection request closed");
  const current = (): boolean => {
    const session = resolveAppSessionReadAuthority(deps, context.req);
    return (
      !cancellation.signal.aborted &&
      session?.sessionId === authority.sessionId &&
      session.rotationCount === authority.rotationCount
    );
  };
  const write = { correlationId, current, signal: cancellation.signal };
  try {
    write.signal.throwIfAborted();
    const body = await readJsonRequestBodyOutcome(context.req, 8192, correlationId);
    if (!current())
      return reportInterrupted(
        context,
        runtime,
        action,
        correlationId,
        write.signal.aborted ? "request-cancelled" : "authorization-changed",
      );
    if (body.kind === "rejected") {
      reportRefusal(runtime, context, action, "invalid-request");
      return body.response;
    }
    return await applyMutation(context, runtime, action, body.value, write, deps.githubPods);
  } catch (error) {
    if (error instanceof RequestBodyCancelledError)
      return reportInterrupted(context, runtime, action, correlationId, "request-cancelled");
    return recordMutationError(context, runtime, action, write, deps.diagnostics, error);
  } finally {
    cancellation.dispose();
  }
}

function mutationHandler(
  action: Action,
): (context: RouteContext, deps: SettingsDeps) => Promise<RouteResult> {
  return (context, deps) => mutate(context, deps, action);
}

export const githubConnectionRoutes = [
  { authority: "human", method: "GET", pattern: BASE, handler: settingsList },
  { authority: "human", method: "POST", pattern: BASE, handler: mutationHandler("create") },
  {
    authority: "human",
    method: "PATCH",
    pattern: `${BASE}/:id`,
    handler: mutationHandler("update"),
  },
  {
    authority: "human",
    method: "POST",
    pattern: `${BASE}/:id/verify`,
    handler: mutationHandler("verify"),
  },
  {
    authority: "human",
    method: "DELETE",
    pattern: `${BASE}/:id`,
    handler: mutationHandler("delete"),
  },
] satisfies readonly RouteDefinition[];
