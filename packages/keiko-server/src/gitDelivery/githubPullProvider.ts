import type { CommandResult } from "@oscharko-dev/keiko-contracts";
import {
  githubDeliveryHeadRequest,
  githubPullVerificationRequest,
  githubRepositorySlug,
  type GitHubOperationRequest,
  type GitHubRepository,
  type GitHubReviewWriteRequest,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import {
  readGitRemoteUrl,
  type GitPullRequestProvider,
  type GitPullRequestProviderCall,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  bindGitHubWorkspaceRemote,
  type GitHubWorkspaceBinding,
} from "../github/workspaceBinding.js";
import { logCommandTermination, processServerLogSink } from "../process-log-sink.js";

type Deps = Parameters<typeof bindGitHubWorkspaceRemote>[0] & {
  readonly env?: UiHandlerDeps["env"];
  readonly activityLog?: UiHandlerDeps["activityLog"];
  readonly githubConnections?:
    Pick<NonNullable<UiHandlerDeps["githubConnections"]>, "request" | "write"> | undefined;
};

interface ProviderOptions {
  readonly workspace: WorkspaceInfo;
  readonly correlationId?: string | undefined;
  readonly current?: (() => boolean) | undefined;
}

type Plan =
  | { readonly kind: "read"; readonly operation: GitHubOperationRequest }
  | { readonly kind: "write"; readonly operation: GitHubReviewWriteRequest };

const EMPTY: Readonly<Record<string, unknown>> = Object.freeze({});

function row(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function pullNumber(value: string): number | undefined {
  const parsed = Number(value);
  return /^[1-9]\d{0,9}$/u.test(value) && Number.isSafeInteger(parsed) ? parsed : undefined;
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

function pullIdentity(value: unknown): Readonly<Record<string, unknown>> {
  const pull = row(value) ?? EMPTY;
  const base = row(pull.base) ?? EMPTY;
  const head = row(pull.head) ?? EMPTY;
  return {
    number: pull.number,
    externalId: pull.node_id,
    url: pull.html_url,
    repository: row(base.repo)?.full_name,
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
): unknown {
  if (call.view === "open-pulls") return Array.isArray(value) ? value.map(pullIdentity) : undefined;
  const ref = row(value);
  const target = row(ref?.object);
  return { ref: ref?.ref, sha: target?.sha, type: target?.type };
}

function pullProjection(
  call: Extract<GitPullRequestProviderCall, { kind: "pull" }>,
  value: unknown,
): unknown {
  const pull = row(value);
  if (call.view === "node-id") return pull?.node_id;
  if (call.view === "identity") return pullIdentity(value);
  return { identity: pullIdentity(value), body: pull?.body, updatedAt: pull?.updated_at };
}

function project(call: GitPullRequestProviderCall, value: unknown): unknown {
  if (call.kind === "head") return headProjection(call, value);
  if (call.kind === "pull") return pullProjection(call, value);
  if (call.kind === "create" && call.request.canonicalGitHubIdentity === true)
    return pullIdentity(value);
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
): CommandResult {
  if (response.kind !== "response") return result(1, "", "HTTP 503", started);
  if (response.truncated === true) return result(0, "", "", started, true);
  return completeResponse(call, response, started);
}

function serialized(value: unknown): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function completeResponse(
  call: GitPullRequestProviderCall,
  response: Extract<GitHubReviewWriteResult, { kind: "response" }>,
  started: number,
): CommandResult {
  const body = response.body;
  const success = response.status >= 200 && response.status < 300 && !graphRejected(call, body);
  const raw = serialized(success ? project(call, body) : body);
  const scrubbed = redactCredentialShapes(raw);
  if (response.exposesCredential?.(raw) === true || scrubbed !== raw) {
    return { ...result(1, "", "HTTP 503", started), outputRedacted: true };
  }
  const error = success ? "" : `HTTP ${String(response.status)}`;
  return result(success ? 0 : 1, raw, error, started);
}

function sameRepository(
  binding: GitHubWorkspaceBinding,
  call: GitPullRequestProviderCall,
): boolean {
  const { owner, name } = binding.repository;
  return (
    githubRepositorySlug(`${owner}/${name}`) === githubRepositorySlug(call.request.ownerAndRepo)
  );
}

function sameBinding(left: GitHubWorkspaceBinding, right: GitHubWorkspaceBinding): boolean {
  return (
    left.connection.id === right.connection.id &&
    left.connection.generation === right.connection.generation &&
    left.repository.id === right.repository.id
  );
}

async function bindWorkspaceForPull(
  deps: Deps,
  options: ProviderOptions,
  signal: AbortSignal,
): Promise<GitHubWorkspaceBinding | undefined> {
  const remote = await readGitRemoteUrl(
    {
      workspace: options.workspace,
      processEnv: deps.env,
      signal,
      onTerminated: (evidence): void => {
        logCommandTermination(
          deps.activityLog ?? processServerLogSink(),
          options.correlationId ?? UNKNOWN_CORRELATION_ID,
          evidence,
        );
      },
    },
    "origin",
  );
  return bindGitHubWorkspaceRemote(deps, remote);
}

type Connections = NonNullable<Deps["githubConnections"]>;

async function dispatchPlan(
  connections: Connections,
  binding: GitHubWorkspaceBinding,
  plan: Plan,
  context: Parameters<Connections["request"]>[2],
): Promise<GitHubReviewWriteResult> {
  if (plan.kind === "read")
    return await connections.request(binding.connection, plan.operation, context);
  if (connections.write === undefined)
    return { kind: "transport-failure", reason: "target-refused", notDispatched: true };
  return await connections.write(binding.connection, plan.operation, context);
}

/** Reuse the existing approval and live-head orchestration with a workspace-bound connector. */
export function createGitHubPullProvider(
  deps: Deps,
  options: ProviderOptions,
): GitPullRequestProvider {
  let bound: GitHubWorkspaceBinding | undefined;
  return async (call, signal): Promise<CommandResult> => {
    const started = performance.now();
    const fresh = await bindWorkspaceForPull(deps, options, signal);
    const connections = deps.githubConnections;
    if (fresh === undefined || connections === undefined || !sameRepository(fresh, call))
      return result(1, "", "HTTP 403", started);
    bound ??= fresh;
    const binding = bound;
    const plan = makePlan(call, binding.repository);
    const current = (): boolean =>
      !signal.aborted &&
      binding.current() &&
      fresh.current() &&
      sameBinding(fresh, binding) &&
      options.current?.() !== false;
    if (plan === undefined || !current()) return result(1, "", "HTTP 403", started);
    const context = {
      signal,
      current,
      correlationId: options.correlationId ?? UNKNOWN_CORRELATION_ID,
    };
    const response = await dispatchPlan(connections, binding, plan, context);
    return responseResult(call, response, started);
  };
}
