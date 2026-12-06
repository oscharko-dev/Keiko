import {
  githubOperationRequest,
  githubReadOperations,
  githubRepositorySlug,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { githubResponseFailure } from "@oscharko-dev/keiko-connectors";
import { parseGitHubIssueNumber } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { DEFAULT_SANDBOX_POLICY } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { CommandTimeoutError, TimeoutError } from "@oscharko-dev/keiko-security";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { readGitRemoteUrl } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { UiHandlerDeps } from "../deps.js";
import { AbortDeadlineRaceError, raceAbort, raceAbortDeadline } from "../abort-race.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  bindGitHubWorkspaceRemote,
  type GitHubWorkspaceBinding,
} from "../github/workspaceBinding.js";
import { githubWorkspaceRepository } from "../github/workspaceRemote.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  buildGitHubCodeContextArgv,
  buildGitHubCodeContextCommentsArgv,
  type GitHubCodeContextRef,
} from "./codeContextConnector.js";
import type { GitHubCodeContextApiPort } from "./githubCodeContextConnector.js";
import { GitHubCodeContextPortError, recordRead } from "./githubCodeContextPort.js";

type Deps = Pick<UiHandlerDeps, "env" | "activityLog"> &
  Parameters<typeof bindGitHubWorkspaceRemote>[0] & {
    readonly githubConnections?:
      Pick<NonNullable<UiHandlerDeps["githubConnections"]>, "request"> | undefined;
  };
type Tool = "github.issue" | "github.pull-request" | "github.issue-comments";
interface ContextRead {
  readonly tool: Tool;
  readonly repository: string;
  readonly number: number;
}

const CODE_CONTEXT_OPERATIONS = new Map(
  githubReadOperations().map((operation) => [operation.tool, operation]),
);
const LEGACY_PATH =
  /^\/repos\/([^/]+\/[^/]+)\/(issues|pulls)\/([1-9]\d*)(\/comments\?per_page=50)?$/u;

function readTool(resource: string | undefined, comments: boolean): Tool {
  if (comments) return "github.issue-comments";
  return resource === "pulls" ? "github.pull-request" : "github.issue";
}

function validateContextArgv(
  argv: readonly string[],
  ref: GitHubCodeContextRef,
  comments: boolean,
): void {
  const expected = comments
    ? buildGitHubCodeContextCommentsArgv(ref)
    : buildGitHubCodeContextArgv(ref);
  if (argv.length !== expected.length || !expected.every((part, index) => argv[index] === part)) {
    throw new GitHubCodeContextPortError("connector-denied");
  }
}

function contextRead(argv: readonly string[]): ContextRead {
  const [, endpoint] = argv;
  const [, repository = "", resource, objectId, comments] = LEGACY_PATH.exec(endpoint ?? "") ?? [];
  const number = parseGitHubIssueNumber(objectId ?? "");
  const slug = githubRepositorySlug(repository);
  if (slug === undefined || number === undefined) {
    throw new GitHubCodeContextPortError("connector-denied");
  }
  const ref: GitHubCodeContextRef = {
    source: "github",
    objectKind: resource === "pulls" ? "pull-request" : "issue",
    ownerAndRepo: repository,
    objectId: String(number),
  };
  validateContextArgv(argv, ref, comments !== undefined);
  return {
    tool: readTool(resource, comments !== undefined),
    repository: slug,
    number,
  };
}

type NativeResponse = Extract<GitHubHttpReadResult, { kind: "response" }>;

function isTransientResponse(response: NativeResponse): boolean {
  const reason = githubResponseFailure(response)?.reason;
  return (
    reason === "primary-rate-limit" ||
    reason === "secondary-rate-limit" ||
    response.status >= 500 ||
    response.status === 429 ||
    response.headers.get("retry-after") !== null
  );
}

function responseBody(response: GitHubHttpReadResult): NativeResponse {
  if (response.kind === "stale-connection")
    throw new GitHubCodeContextPortError("connector-denied");
  if (response.timedOut === true)
    throw new GitHubCodeContextPortError("connector-transient-failure");
  if (response.kind !== "response") throw new GitHubCodeContextPortError("connector-unavailable");
  if (response.truncated) throw new GitHubCodeContextPortError("connector-output-truncated");
  if (isTransientResponse(response)) {
    throw new GitHubCodeContextPortError("connector-transient-failure");
  }
  if (response.status !== 200) throw new GitHubCodeContextPortError("connector-unavailable");
  return response;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new GitHubCodeContextPortError("connector-invalid-json");
  }
  return value as Record<string, unknown>;
}

function nativeId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return undefined;
}

function projectRead(read: ContextRead, result: NativeResponse): unknown {
  const text = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    if (result.exposesCredential?.(value) === true)
      throw new GitHubCodeContextPortError("connector-unavailable");
    return value;
  };
  if (read.tool === "github.issue-comments") {
    if (!Array.isArray(result.body)) throw new GitHubCodeContextPortError("connector-invalid-json");
    return result.body.map((value: unknown) => {
      const row = object(value);
      const id = nativeId(row.id);
      const body = text(row.body);
      if (id === undefined || body === undefined)
        throw new GitHubCodeContextPortError("connector-invalid-json");
      return { id, body };
    });
  }
  const row = object(result.body);
  return {
    id: nativeId(row.id),
    nodeId: text(row.node_id),
    state: text(row.state),
    isPullRequest: read.tool === "github.pull-request" || row.pull_request != null,
    title: text(row.title),
    body: text(row.body),
    comments: row.comments,
    url: text(row.html_url),
  };
}

function classifyTimeout(
  error: unknown,
  signal: AbortSignal | undefined,
): GitHubCodeContextPortError | undefined {
  if (signal?.aborted === true) return undefined;
  if (
    error instanceof TimeoutError ||
    error instanceof CommandTimeoutError ||
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof AbortDeadlineRaceError && error.reason === "timeout")
  )
    return new GitHubCodeContextPortError("connector-transient-failure", error);
  return undefined;
}

async function checkoutRemote(deps: Deps, workspace: WorkspaceInfo): Promise<string> {
  const nowMs = (): number => performance.now();
  try {
    return await raceAbortDeadline(
      ({ signal }) => readGitRemoteUrl({ workspace, processEnv: deps.env, signal }, "origin"),
      {
        deadlineAtMs: nowMs() + DEFAULT_SANDBOX_POLICY.defaultTimeoutMs,
        nowMs,
      },
    );
  } catch (error) {
    throw (
      classifyTimeout(error, undefined) ??
      new GitHubCodeContextPortError("connector-unavailable", error)
    );
  }
}

async function bindWorkspace(
  deps: Deps,
  workspace: WorkspaceInfo,
): Promise<GitHubWorkspaceBinding | undefined> {
  const remote = await checkoutRemote(deps, workspace);
  // The legacy context reference contains only the slug and implies github.com.
  return githubWorkspaceRepository(remote, "https://github.com") === undefined
    ? undefined
    : bindGitHubWorkspaceRemote(deps, remote);
}

function workspaceBindingProbe(
  deps: Deps,
  workspace: WorkspaceInfo,
): (signal: AbortSignal) => Promise<GitHubWorkspaceBinding | undefined> {
  let pending: Promise<GitHubWorkspaceBinding | undefined> | undefined;
  return (signal) => {
    signal.throwIfAborted();
    // Concurrent reads share a checkout probe and binding. Callers cancel only their own wait.
    pending ??= bindWorkspace(deps, workspace).finally(() => {
      pending = undefined;
    });
    return raceAbort(pending, signal);
  };
}

function isBoundRepository(binding: GitHubWorkspaceBinding, read: ContextRead): boolean {
  const { owner, name } = binding.repository;
  return githubRepositorySlug(`${owner}/${name}`) === read.repository;
}

async function dispatch(
  connections: Deps["githubConnections"],
  binding: GitHubWorkspaceBinding | undefined,
  read: ContextRead,
  context: { readonly signal: AbortSignal; readonly correlationId: string },
): Promise<unknown> {
  const operation = CODE_CONTEXT_OPERATIONS.get(read.tool);
  if (
    connections === undefined ||
    binding === undefined ||
    operation === undefined ||
    !isBoundRepository(binding, read)
  ) {
    throw new GitHubCodeContextPortError("connector-denied");
  }
  const request = githubOperationRequest(operation, binding.repository, { number: read.number });
  if (request?.kind !== "rest") throw new GitHubCodeContextPortError("connector-denied");
  if (read.tool === "github.issue-comments") request.query.set("per_page", "50");
  const response = await connections.request(binding.connection, request, {
    ...context,
    current: binding.current,
  });
  return projectRead(read, responseBody(response));
}

/** Bridges the existing context projection to closed, ID-addressed connector operations. */
export function createGitHubConnectorCodeContextPort(
  deps: Deps,
  workspace: WorkspaceInfo,
): GitHubCodeContextApiPort {
  const log = deps.activityLog ?? processServerLogSink();
  const acquireBinding = workspaceBindingProbe(deps, workspace);
  return {
    readJson: async (argv, context = {}): Promise<unknown> => {
      try {
        const read = contextRead(argv);
        const signal = context.signal ?? new AbortController().signal;
        const binding = await acquireBinding(signal);
        signal.throwIfAborted();
        const projected = await dispatch(deps.githubConnections, binding, read, {
          signal,
          correlationId: context.correlationId ?? UNKNOWN_CORRELATION_ID,
        });
        signal.throwIfAborted();
        recordRead(log, context, undefined, Buffer.byteLength(JSON.stringify(projected)));
        return projected;
      } catch (error) {
        const timeout = classifyTimeout(error, context.signal);
        recordRead(log, context, timeout ?? error);
        if (timeout !== undefined) throw timeout;
        throw error;
      }
    },
  };
}
