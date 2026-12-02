import {
  GitHubConnectionCustodyError,
  isGitHubConnectionId,
  type GitHubConnectionWriteContext,
} from "@oscharko-dev/keiko-connectors";
import type { GitHubConnectionSaveResponse } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { readJsonRequestBodyOutcome } from "../bounded-request-body.js";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { createRequestCancellation } from "../request-cancellation.js";
import { errorBody } from "../route-error.js";
import type { RouteContext, RouteDefinition, RouteResult } from "../routes.js";
import { recordGitHubConnectionActivity } from "./connectionActivity.js";
import type { GitHubConnectionRuntime } from "./wiring.js";

type SettingsDeps = Pick<UiHandlerDeps, "codingAppSessionChannel" | "githubConnections">;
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

function settingsList(context: RouteContext, deps: SettingsDeps): RouteResult {
  if (resolveAppSessionReadAuthority(deps, context.req) === undefined) return denied(context);
  const runtime = deps.githubConnections;
  if (runtime === undefined) return unavailable(context);
  const correlation = correlationIdOrUnknown(context.correlationId);
  try {
    const connections = runtime.custody.list(correlation);
    recordGitHubConnectionActivity(runtime.activityLog, correlation, "list", "completed");
    return { status: 200, headers: NO_STORE, body: { connections } };
  } catch {
    recordGitHubConnectionActivity(
      runtime.activityLog,
      correlation,
      "list",
      "refused",
      "storage-unavailable",
    );
    return unavailable(context);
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

function recordMutationError(
  context: RouteContext,
  runtime: GitHubConnectionRuntime,
  action: Action,
  { signal, correlationId }: GitHubConnectionWriteContext,
  error: unknown,
): RouteResult {
  if (signal?.aborted === true) {
    recordGitHubConnectionActivity(
      runtime.activityLog,
      correlationId,
      action,
      "refused",
      "authorization-changed",
    );
    return denied(context);
  }
  if (error instanceof GitHubConnectionCustodyError) {
    recordGitHubConnectionActivity(
      runtime.activityLog,
      correlationId,
      action,
      "refused",
      error.code,
    );
    return documentedError(context, error);
  }
  recordGitHubConnectionActivity(
    runtime.activityLog,
    correlationId,
    action,
    "refused",
    "storage-unavailable",
  );
  return unavailable(context);
}

async function applyMutation(
  context: RouteContext,
  runtime: GitHubConnectionRuntime,
  action: Action,
  body: Record<string, unknown>,
  write: GitHubConnectionWriteContext,
): Promise<RouteResult> {
  const correlation = write.correlationId;
  const fields = actionFields(action);
  if (Object.keys(body).some((key) => !fields.has(key))) return invalid(context);
  const edit = editId(context, body);
  try {
    if (action === "delete" || action === "verify") {
      if (edit === undefined) return invalid(context);
      if (action === "verify") {
        return recordSave(runtime, correlation, action, await runtime.custody.verify(edit, write));
      }
      runtime.custody.remove(edit, write);
      recordGitHubConnectionActivity(runtime.activityLog, correlation, action, "completed");
      return { status: 200, headers: NO_STORE, body: { ok: true } };
    }
    if (action === "update" && edit === undefined) return invalid(context);
    const result = await runtime.custody.save(body.baseUrl, body.token, edit, write);
    return recordSave(runtime, correlation, action, result);
  } catch (error) {
    return recordMutationError(context, runtime, action, write, error);
  }
}

async function mutate(
  context: RouteContext,
  deps: SettingsDeps,
  action: Action,
): Promise<RouteResult> {
  const authority = resolveAppSessionReadAuthority(deps, context.req);
  if (authority === undefined) return denied(context);
  const runtime = deps.githubConnections;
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
  try {
    const body = await readJsonRequestBodyOutcome(context.req, 8192, correlationId);
    if (!current()) return denied(context);
    if (body.kind === "rejected") return body.response;
    return await applyMutation(context, runtime, action, body.value, {
      correlationId,
      current,
      signal: cancellation.signal,
    });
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
  { method: "GET", pattern: BASE, handler: settingsList },
  { method: "POST", pattern: BASE, handler: mutationHandler("create") },
  { method: "PATCH", pattern: `${BASE}/:id`, handler: mutationHandler("update") },
  { method: "POST", pattern: `${BASE}/:id/verify`, handler: mutationHandler("verify") },
  { method: "DELETE", pattern: `${BASE}/:id`, handler: mutationHandler("delete") },
] satisfies readonly RouteDefinition[];
