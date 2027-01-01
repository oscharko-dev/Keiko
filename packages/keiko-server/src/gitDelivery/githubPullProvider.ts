import type { CommandResult } from "@oscharko-dev/keiko-contracts";
import {
  githubDeliveryHeadRequest,
  githubPullVerificationRequest,
  type GitHubOperationRequest,
  type GitHubRepository,
  type GitHubReviewWriteRequest,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { gitPullRequestWebUrl } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import {
  type GitPullRequestProvider,
  type GitPullRequestProviderCall,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import {
  createGitHubDeliveryScope,
  gitHubDeliveryObject as row,
  gitHubDeliveryPullNumber as pullNumber,
  type GitHubDeliveryProviderOptions,
  type GitHubDeliveryScope,
  type GitHubDeliveryTransportDeps,
} from "./githubDeliveryTransport.js";

type Plan =
  | { readonly kind: "read"; readonly operation: GitHubOperationRequest }
  | { readonly kind: "write"; readonly operation: GitHubReviewWriteRequest };

const EMPTY: Readonly<Record<string, unknown>> = Object.freeze({});

export function gitHubPullFailureReporter(
  deps: { readonly diagnostics?: ServerDiagnosticSink | undefined },
  correlationId: string | undefined,
): (phase: "invocation" | "validation" | "inspection", error: unknown) => void {
  return (phase, error): void => {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
        operation: "git-delivery.github-pull",
        source: `github-pull-${phase}`,
        error,
        redact: redactCredentialShapes,
      }),
    );
  };
}

function pullPlan(
  call: Exclude<GitPullRequestProviderCall, { kind: "head" | "create" }>,
  repository: GitHubRepository,
): Plan | undefined {
  const number = pullNumber(call.request.prExternalId);
  if (number === undefined) return undefined;
  if (call.kind === "pull")
    return { kind: "read", operation: githubPullVerificationRequest(repository, number) };
  if (call.kind === "set-draft") {
    const operation: GitHubReviewWriteRequest = call.draft
      ? { kind: "delivery-convert-draft", repositoryId: repository.id, nodeId: call.nodeId }
      : {
          kind: "everyday",
          repositoryId: repository.id,
          tool: "github.mark-ready",
          args: { number },
          nodeId: call.nodeId,
        };
    return { kind: "write", operation };
  }
  return { kind: "write", operation: editPull(call, repository.id, number) };
}

function editPull(
  call: Extract<GitPullRequestProviderCall, { kind: "update" | "body-update" }>,
  repositoryId: number,
  number: number,
): GitHubReviewWriteRequest {
  const request = call.request;
  return {
    kind: "everyday",
    repositoryId,
    tool: "github.update-pull-request",
    args:
      call.kind === "body-update"
        ? { number, body: request.body }
        : {
            number,
            body: call.request.body,
            title: call.request.title,
            base: call.request.baseBranchName,
          },
  };
}

function makePlan(
  call: GitPullRequestProviderCall,
  repository: GitHubRepository,
): Plan | undefined {
  if (call.kind === "head") {
    const operation = githubDeliveryHeadRequest(repository, call.request.headBranchName, call.view);
    return operation === undefined ? undefined : { kind: "read", operation };
  }
  if (call.kind !== "create") return pullPlan(call, repository);
  const { title, body, baseBranchName: base, headBranchName: head, isDraft: draft } = call.request;
  return {
    kind: "write",
    operation: {
      kind: "everyday",
      repositoryId: repository.id,
      tool: "github.create-pull-request",
      args: { title, body, base, head, draft },
    },
  };
}

// A pull request address on any other server than the bound one is dropped, which leaves the identity
// unreadable: nothing is adopted, opened or stored from it. An address that names no pull request at
// all stays as sent, so the checks that follow can still say what is wrong with it.
function boundPullUrl(url: unknown, repository: unknown, number: unknown, webUrl: string): unknown {
  if (typeof url !== "string" || typeof repository !== "string" || typeof number !== "number")
    return url;
  const server = gitPullRequestWebUrl(url, repository, number);
  return server === undefined || server === webUrl ? url : undefined;
}

function pullIdentity(value: unknown, webUrl: string): Readonly<Record<string, unknown>> {
  const pull = row(value) ?? EMPTY;
  const base = row(pull.base) ?? EMPTY;
  const head = row(pull.head) ?? EMPTY;
  const repository = row(base.repo)?.full_name;
  return {
    number: pull.number,
    externalId: pull.node_id,
    url: boundPullUrl(pull.html_url, repository, pull.number, webUrl),
    repository,
    headRepository: row(head.repo)?.full_name,
    headRef: head.ref,
    headSha: head.sha,
    baseRef: base.ref,
    baseSha: base.sha,
    state: pull.state,
    isDraft: pull.draft,
  };
}

function headProjection(
  call: Extract<GitPullRequestProviderCall, { kind: "head" }>,
  value: unknown,
  webUrl: string,
): unknown {
  if (call.view === "open-pulls")
    return Array.isArray(value) ? value.map((pull) => pullIdentity(pull, webUrl)) : undefined;
  const ref = row(value);
  const target = row(ref?.object);
  return { ref: ref?.ref, sha: target?.sha, type: target?.type };
}

function pullProjection(
  call: Extract<GitPullRequestProviderCall, { kind: "pull" }>,
  value: unknown,
  webUrl: string,
): unknown {
  const pull = row(value);
  if (call.view === "node-id") return pull?.node_id;
  if (call.view === "identity") return pullIdentity(value, webUrl);
  return { identity: pullIdentity(value, webUrl), body: pull?.body, updatedAt: pull?.updated_at };
}

function project(call: GitPullRequestProviderCall, value: unknown, webUrl: string): unknown {
  if (call.kind === "head") return headProjection(call, value, webUrl);
  if (call.kind === "pull") return pullProjection(call, value, webUrl);
  if (call.kind === "create" && call.request.canonicalGitHubIdentity === true)
    return pullIdentity(value, webUrl);
  return row(value)?.number;
}

function graphRejected(call: GitPullRequestProviderCall, body: unknown): boolean {
  if (call.kind !== "set-draft") return false;
  const data = row(row(body)?.data);
  const mutation = call.draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  const pull = row(row(data?.[mutation])?.pullRequest);
  return (
    Array.isArray(row(body)?.errors) || pull?.id !== call.nodeId || pull.isDraft !== call.draft
  );
}

function result(
  exitCode: number,
  stdout: string,
  stderr: string,
  started: number,
  truncated = false,
): CommandResult {
  return {
    command: "github-connector",
    args: [],
    exitCode,
    signal: null,
    stdout,
    stderr,
    timedOut: false,
    truncated,
    durationMs: performance.now() - started,
  };
}

function responseResult(
  call: GitPullRequestProviderCall,
  response: GitHubReviewWriteResult,
  started: number,
  webUrl: string,
): CommandResult {
  if (response.kind !== "response") return result(1, "", "HTTP 503", started);
  if (response.truncated === true) {
    const error = statusSucceeded(response.status) ? "" : `HTTP ${String(response.status)}`;
    return result(1, "", error, started, true);
  }
  return completeResponse(call, response, started, webUrl);
}

function statusSucceeded(status: number): boolean {
  return status >= 200 && status < 300;
}

function serialized(value: unknown): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function completeResponse(
  call: GitPullRequestProviderCall,
  response: Extract<GitHubReviewWriteResult, { kind: "response" }>,
  started: number,
  webUrl: string,
): CommandResult {
  const body = response.body;
  const success = statusSucceeded(response.status) && !graphRejected(call, body);
  const raw = serialized(success ? project(call, body, webUrl) : body);
  const error = success ? "" : `HTTP ${String(response.status)}`;
  if (response.exposesCredential?.(raw) === true || redactCredentialShapes(raw) !== raw) {
    // The output is withheld, never passed on scrubbed, but the status stays: GitHub may have
    // accepted a create whose response carried a credential, so the adapter must report an
    // unreadable identity, not an unavailable provider a retry could duplicate (#4614).
    return { ...result(success ? 0 : 1, "", error, started), outputRedacted: true };
  }
  return result(success ? 0 : 1, raw, error, started);
}

type Connections = NonNullable<GitHubDeliveryTransportDeps["githubConnections"]>;

async function dispatchPlan(
  connections: Connections,
  binding: GitHubDeliveryScope["binding"],
  plan: Plan,
  context: Parameters<Connections["request"]>[2],
): Promise<GitHubReviewWriteResult> {
  if (plan.kind === "read")
    return await connections.request(binding.connection, plan.operation, context);
  if (connections.write === undefined)
    return { kind: "transport-failure", reason: "target-refused", notDispatched: true };
  return await connections.write(binding.connection, plan.operation, context);
}

/** The connection ended between the check and the request, or while GitHub answered a read. */
function connectionEnded(
  response: Awaited<ReturnType<typeof dispatchPlan>>,
  binding: GitHubDeliveryScope["binding"],
): boolean {
  const unsent = response.kind === "stale-connection" || response.notDispatched === true;
  return unsent && !binding.current();
}

interface PullProviderOptions extends GitHubDeliveryProviderOptions {
  /** The write reached dispatch and may have happened. */
  readonly onWrite?: (() => void) | undefined;
  /** The transport proved a write never left the computer. */
  readonly onUnsentWrite?: (() => void) | undefined;
}

function noteDispatch(
  options: PullProviderOptions,
  plan: Plan,
  response: GitHubReviewWriteResult,
  binding: GitHubDeliveryScope["binding"],
): void {
  if (plan.kind === "write" && response.notDispatched !== true) options.onWrite?.();
  if (connectionEnded(response, binding)) options.reviewedConnection?.onReplaced();
  else if (plan.kind === "write" && response.notDispatched === true) options.onUnsentWrite?.();
}

/** Reuse the existing approval and live-head orchestration with a workspace-bound connector. */
export function createGitHubPullProvider(
  deps: GitHubDeliveryTransportDeps,
  options: PullProviderOptions,
): GitPullRequestProvider {
  const acquire = createGitHubDeliveryScope(deps, options);
  return async (call, signal): Promise<CommandResult> => {
    const started = performance.now();
    const scope = await acquire(call.request.ownerAndRepo, signal);
    const connections = deps.githubConnections;
    if (scope === undefined || connections === undefined) return result(1, "", "HTTP 403", started);
    const { binding, context } = scope;
    const plan = makePlan(call, binding.repository);
    if (plan === undefined) return result(1, "", "HTTP 403", started);
    const response = await dispatchPlan(connections, binding, plan, context);
    noteDispatch(options, plan, response, binding);
    return responseResult(call, response, started, binding.endpoints.webUrl);
  };
}
