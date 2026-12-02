import { GitHubConnectionCustodyError, isGitHubConnectionId } from "@oscharko-dev/keiko-connectors";
import {
  isGitHubPodId,
  type GitHubPodSaveResponse,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { jiraChatActorDigest } from "../atlassian/jiraPodAccess.js";
import { readJsonRequestBodyOutcome } from "../bounded-request-body.js";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { createRequestCancellation } from "../request-cancellation.js";
import { errorBody } from "../route-error.js";
import type { RouteContext, RouteDefinition, RouteResult } from "../routes.js";
import {
  recordGitHubPodActivity,
  type GitHubPodAction,
  type GitHubPodFailure,
} from "./podActivity.js";
import { gitHubPodDisplayName, gitHubPodSelection, positivePodInteger } from "./podData.js";
import { MAX_GITHUB_REPOSITORY_PAGE } from "./podRepositories.js";
import { GitHubPodError, type GitHubPodRuntime } from "./podRuntime.js";

type Deps = Pick<UiHandlerDeps, "codingAppSessionChannel" | "serverPrincipal"> & {
  readonly githubPods?: GitHubPodRuntime | undefined;
};
type OperationContext = Parameters<GitHubPodRuntime["create"]>[1];
type Action = Extract<
  GitHubPodAction,
  "create" | "rename" | "change-scope" | "add-repository" | "delete"
>;

const BASE = "/api/github-connectors";
const NO_STORE = { "cache-control": "no-store" };
const SCOPE_FIELDS = new Set([
  "connection",
  "repositories",
  "defaultRepositoryId",
  "templateSource",
]);
const CREATE_FIELDS = new Set([...SCOPE_FIELDS, "displayName"]);
const UPDATE_FIELDS = new Set([...CREATE_FIELDS, "expectedRevision"]);

function result(body: RouteResult["body"]): RouteResult {
  return { status: 200, headers: NO_STORE, body };
}

function refusal(ctx: RouteContext, status: number, code: string, message: string): RouteResult {
  return { status, headers: NO_STORE, body: errorBody(code, message, ctx.correlationId) };
}

function denied(ctx: RouteContext): RouteResult {
  return refusal(ctx, 403, "DENIED", "An active app session is required.");
}

function unavailable(ctx: RouteContext): RouteResult {
  return refusal(ctx, 503, "GITHUB_PODS_UNAVAILABLE", "GitHub Pod storage is unavailable.");
}

function invalid(ctx: RouteContext): RouteResult {
  return refusal(ctx, 400, "BAD_REQUEST", "The GitHub Pod request is invalid.");
}

function reportFailure(
  ctx: RouteContext,
  pods: GitHubPodRuntime,
  action: GitHubPodAction,
  reason: GitHubPodFailure,
): void {
  recordGitHubPodActivity(
    pods.activityLog,
    correlationIdOrUnknown(ctx.correlationId),
    action,
    "refused",
    reason,
  );
}

function reportRouteError(
  ctx: RouteContext,
  pods: GitHubPodRuntime,
  action: GitHubPodAction,
  error: unknown,
): RouteResult {
  if (error instanceof GitHubPodError) {
    reportFailure(ctx, pods, action, error.code);
    switch (error.code) {
      case "authorization-changed":
        return denied(ctx);
      case "changed":
        return refusal(ctx, 409, "GITHUB_POD_CHANGED", "The GitHub Pod changed. Reload and retry.");
      case "limit":
        return refusal(ctx, 409, "GITHUB_POD_LIMIT", "The GitHub Pod limit has been reached.");
      case "invalid-scope":
        return invalid(ctx);
    }
  }
  if (error instanceof GitHubConnectionCustodyError && error.code === "storage-busy") {
    reportFailure(ctx, pods, action, "storage-busy");
    return refusal(ctx, 503, "GITHUB_PODS_BUSY", "The GitHub Pod store is busy. Retry shortly.");
  }
  reportFailure(ctx, pods, action, "storage-unavailable");
  return unavailable(ctx);
}

function requestAuthority(
  ctx: RouteContext,
  deps: Deps,
): (OperationContext & { dispose: () => void }) | undefined {
  const session = resolveAppSessionReadAuthority(deps, ctx.req);
  const ownerDigest = jiraChatActorDigest(deps);
  if (session === undefined || ownerDigest === undefined) return undefined;
  const cancellation = createRequestCancellation(ctx, "GitHub Pod request closed");
  return {
    ownerDigest,
    correlationId: correlationIdOrUnknown(ctx.correlationId),
    signal: cancellation.signal,
    current: (): boolean => {
      const current = resolveAppSessionReadAuthority(deps, ctx.req);
      return (
        !cancellation.signal.aborted &&
        current?.sessionId === session.sessionId &&
        current.rotationCount === session.rotationCount &&
        jiraChatActorDigest(deps) === ownerDigest
      );
    },
    dispose: cancellation.dispose,
  };
}

async function withPodRequest(
  ctx: RouteContext,
  deps: Deps,
  action: GitHubPodAction,
  run: (pods: GitHubPodRuntime, authority: OperationContext) => RouteResult | Promise<RouteResult>,
): Promise<RouteResult> {
  const pods = deps.githubPods;
  const authority = requestAuthority(ctx, deps);
  if (authority === undefined) {
    if (pods !== undefined) reportFailure(ctx, pods, action, "authorization-changed");
    return denied(ctx);
  }
  try {
    return pods === undefined ? unavailable(ctx) : await run(pods, authority);
  } catch (error) {
    if (pods === undefined) throw error;
    return reportRouteError(ctx, pods, action, error);
  } finally {
    authority.dispose();
  }
}

function listPods(ctx: RouteContext, deps: Deps): Promise<RouteResult> {
  return withPodRequest(ctx, deps, "list", (pods, authority) => {
    const listed = pods.list(authority.ownerDigest);
    recordGitHubPodActivity(
      pods.activityLog,
      authority.correlationId,
      "list",
      "completed",
      undefined,
      listed.length,
    );
    return result({ pods: listed });
  });
}

function decodedId(value: string | undefined): string | undefined {
  try {
    return value === undefined ? undefined : decodeURIComponent(value);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

function positiveParameter(value: string | null): number | undefined {
  if (value === null || !/^[1-9]\d{0,15}$/u.test(value)) return undefined;
  const numeric = Number(value);
  return positivePodInteger(numeric) ? numeric : undefined;
}

function repositoryPageInput(
  ctx: RouteContext,
): { readonly id: string; readonly generation: number; readonly page: number } | undefined {
  const id = decodedId(ctx.params.id);
  if (!isGitHubConnectionId(id)) return undefined;
  const params = ctx.url.searchParams;
  if (params.getAll("generation").length !== 1 || params.getAll("page").length > 1)
    return undefined;
  if ([...params.keys()].some((key) => key !== "generation" && key !== "page")) return undefined;
  const generation = positiveParameter(params.get("generation"));
  const page = positiveParameter(params.get("page") ?? "1");
  if (generation === undefined || page === undefined || page > MAX_GITHUB_REPOSITORY_PAGE)
    return undefined;
  return { id, generation, page };
}

function listRepositories(ctx: RouteContext, deps: Deps): Promise<RouteResult> {
  return withPodRequest(ctx, deps, "list-repositories", async (pods, authority) => {
    const input = repositoryPageInput(ctx);
    if (input === undefined) return invalidRequest(ctx, pods, "list-repositories");
    const page = await pods.repositories(
      { id: input.id, generation: input.generation },
      input.page,
      authority,
    );
    if (!authority.current()) throw new GitHubPodError("authorization-changed");
    if (page.status === "failed") reportFailure(ctx, pods, "list-repositories", page.reason);
    else
      recordGitHubPodActivity(
        pods.activityLog,
        authority.correlationId,
        "list-repositories",
        "completed",
        undefined,
        page.repositories.length,
      );
    return result(page);
  });
}

function saveResponse(
  ctx: RouteContext,
  pods: GitHubPodRuntime,
  action: Action,
  response: GitHubPodSaveResponse,
): RouteResult {
  if (response.status === "failed") reportFailure(ctx, pods, action, response.reason);
  else
    recordGitHubPodActivity(
      pods.activityLog,
      correlationIdOrUnknown(ctx.correlationId),
      action,
      "completed",
      undefined,
      response.pod.repositories.length,
    );
  return result(response);
}

function invalidRequest(
  ctx: RouteContext,
  pods: GitHubPodRuntime,
  action: GitHubPodAction,
): RouteResult {
  reportFailure(ctx, pods, action, "invalid-request");
  return invalid(ctx);
}

async function createPod(
  ctx: RouteContext,
  pods: GitHubPodRuntime,
  authority: OperationContext,
  body: Record<string, unknown>,
): Promise<RouteResult> {
  if (Object.keys(body).some((key) => !CREATE_FIELDS.has(key)))
    return invalidRequest(ctx, pods, "create");
  const displayName = gitHubPodDisplayName(body.displayName);
  const selection = gitHubPodSelection(body);
  if (displayName === undefined || selection === undefined)
    return invalidRequest(ctx, pods, "create");
  return saveResponse(
    ctx,
    pods,
    "create",
    await pods.create({ displayName, ...selection }, authority),
  );
}

function patchName(body: Record<string, unknown>): string | undefined {
  if (body.displayName === undefined) return undefined;
  const name = gitHubPodDisplayName(body.displayName);
  if (name === undefined) throw new GitHubPodError("invalid-scope");
  return name;
}

async function updatePod(
  ctx: RouteContext,
  pods: GitHubPodRuntime,
  authority: OperationContext,
  body: Record<string, unknown>,
  podId: string,
  expectedRevision: number,
): Promise<RouteResult> {
  const touchesScope = Object.keys(body).some((key) => SCOPE_FIELDS.has(key));
  const action = touchesScope ? "change-scope" : "rename";
  if (Object.keys(body).some((key) => !UPDATE_FIELDS.has(key)))
    return invalidRequest(ctx, pods, action);
  try {
    const displayName = patchName(body);
    const common = { expectedRevision, ...(displayName === undefined ? {} : { displayName }) };
    if (!touchesScope) {
      if (displayName === undefined) return invalidRequest(ctx, pods, action);
      return saveResponse(ctx, pods, action, await pods.update(podId, common, authority));
    }
    const selection = gitHubPodSelection(body);
    if (selection === undefined) return invalidRequest(ctx, pods, action);
    return saveResponse(
      ctx,
      pods,
      action,
      await pods.update(podId, { ...common, ...selection }, authority),
    );
  } catch (error) {
    return reportRouteError(ctx, pods, action, error);
  }
}

async function updateExisting(
  ctx: RouteContext,
  pods: GitHubPodRuntime,
  authority: OperationContext,
  body: Record<string, unknown>,
  action: Exclude<Action, "create">,
): Promise<RouteResult> {
  const podId = ctx.params.id;
  const { expectedRevision } = body;
  if (!isGitHubPodId(podId) || !positivePodInteger(expectedRevision))
    return invalidRequest(ctx, pods, action);
  if (action === "delete") {
    if (Object.keys(body).length !== 1) return invalidRequest(ctx, pods, action);
    pods.remove(podId, expectedRevision, authority);
    recordGitHubPodActivity(pods.activityLog, authority.correlationId, action, "completed");
    return result({ ok: true });
  }
  if (action === "add-repository") {
    if (Object.keys(body).length !== 2 || typeof body.repository !== "string")
      return invalidRequest(ctx, pods, action);
    const response = await pods.addRepository(
      podId,
      { expectedRevision, repository: body.repository },
      authority,
    );
    return saveResponse(ctx, pods, action, response);
  }
  return updatePod(ctx, pods, authority, body, podId, expectedRevision);
}

function mutation(action: Action): (ctx: RouteContext, deps: Deps) => Promise<RouteResult> {
  return (ctx, deps) =>
    withPodRequest(ctx, deps, action, async (pods, authority) => {
      const body = await readJsonRequestBodyOutcome(ctx.req, 16_384, authority.correlationId);
      if (!authority.current()) throw new GitHubPodError("authorization-changed");
      if (body.kind === "rejected") return body.response;
      return action === "create"
        ? createPod(ctx, pods, authority, body.value)
        : updateExisting(ctx, pods, authority, body.value, action);
    });
}

export const githubPodRoutes = [
  { method: "GET", pattern: `${BASE}/pods`, handler: listPods },
  { method: "POST", pattern: `${BASE}/pods`, handler: mutation("create") },
  { method: "PATCH", pattern: `${BASE}/pods/:id`, handler: mutation("change-scope") },
  { method: "DELETE", pattern: `${BASE}/pods/:id`, handler: mutation("delete") },
  { method: "POST", pattern: `${BASE}/pods/:id/repositories`, handler: mutation("add-repository") },
  {
    method: "GET",
    pattern: `${BASE}/connections/:id/repositories`,
    handler: listRepositories,
  },
] satisfies readonly RouteDefinition[];
