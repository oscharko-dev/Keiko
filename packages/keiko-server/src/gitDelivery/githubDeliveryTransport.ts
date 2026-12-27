import type { CommandResult, CommandTerminationEvidence } from "@oscharko-dev/keiko-contracts";
import {
  githubRepositorySlug,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import {
  GitWorktreeReadError,
  readGitRemoteUrl,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { githubOriginDigest } from "../github/repositoryOrigin.js";
import {
  bindGitHubWorkspaceRemote,
  type GitHubWorkspaceBinding,
} from "../github/workspaceBinding.js";
import { logCommandTermination, processServerLogSink } from "../process-log-sink.js";
import { connectionIdentity } from "./githubPushPreparation.js";

export type GitHubDeliveryTransportDeps = Parameters<typeof bindGitHubWorkspaceRemote>[0] & {
  readonly env?: UiHandlerDeps["env"];
  readonly activityLog?: UiHandlerDeps["activityLog"];
  readonly diagnostics?: UiHandlerDeps["diagnostics"];
  readonly githubConnections?:
    | Pick<
        NonNullable<UiHandlerDeps["githubConnections"]>,
        "request" | "write" | "preparePushCredential"
      >
    | undefined;
};

export interface ReviewedConnection {
  /** Its `connectionIdentity`. */
  readonly identity: string;
  readonly onReplaced: () => void;
}

export interface GitHubDeliveryProviderOptions {
  readonly workspace: WorkspaceInfo;
  readonly correlationId?: string | undefined;
  readonly current?: (() => boolean) | undefined;
  readonly remoteAlias?: string | undefined;
  /**
   * The repository the operation was admitted for; the same name on another server is another.
   * Always named, so that leaving it out is a decision: `undefined` only where nothing was admitted.
   */
  readonly repositoryDigest: string | undefined;
  /** The connection a person confirmed: without it nothing is sent, and the caller is told. */
  readonly reviewedConnection?: ReviewedConnection | undefined;
  readonly onTerminated?: ((evidence: CommandTerminationEvidence) => void) | undefined;
}

export interface GitHubDeliveryScope {
  readonly binding: GitHubWorkspaceBinding;
  readonly context: Parameters<
    NonNullable<GitHubDeliveryTransportDeps["githubConnections"]>["request"]
  >[2];
}

export type GitHubDeliveryScopeRefusal =
  "binding-unavailable" | "repository-mismatch" | "authority-changed";

function sameBinding(left: GitHubWorkspaceBinding, right: GitHubWorkspaceBinding): boolean {
  return (
    left.connection.id === right.connection.id &&
    left.connection.generation === right.connection.generation &&
    left.repository.id === right.repository.id
  );
}

function namesRepository(
  { endpoints, repository }: GitHubWorkspaceBinding,
  ownerAndRepo: string,
  digest: string | undefined,
): boolean {
  const bound = `${repository.owner}/${repository.name}`;
  if (githubRepositorySlug(bound) !== githubRepositorySlug(ownerAndRepo)) return false;
  return (
    digest === undefined ||
    githubOriginDigest({ webUrl: endpoints.webUrl, ownerAndRepo: bound }) === digest
  );
}

async function workspaceBinding(
  deps: GitHubDeliveryTransportDeps,
  options: GitHubDeliveryProviderOptions,
  signal: AbortSignal,
): Promise<GitHubWorkspaceBinding | undefined> {
  const remote = await readGitRemoteUrl(
    {
      workspace: options.workspace,
      processEnv: deps.env,
      signal,
      onTerminated:
        options.onTerminated ??
        ((evidence): void => {
          logCommandTermination(
            deps.activityLog ?? processServerLogSink(),
            options.correlationId ?? UNKNOWN_CORRELATION_ID,
            evidence,
          );
        }),
    },
    options.remoteAlias ?? "origin",
  ).catch((error: unknown) => {
    if (error instanceof GitWorktreeReadError) return undefined;
    throw error;
  });
  return remote === undefined ? undefined : bindGitHubWorkspaceRemote(deps, remote);
}

/** Why the repository in the checkout is not the one this operation was admitted or confirmed for. */
function bindingRefusal(
  { repositoryDigest, reviewedConnection }: GitHubDeliveryProviderOptions,
  fresh: GitHubWorkspaceBinding | undefined,
  ownerAndRepo: string,
): GitHubDeliveryScopeRefusal | undefined {
  if (fresh === undefined) return "binding-unavailable";
  if (!namesRepository(fresh, ownerAndRepo, repositoryDigest)) return "repository-mismatch";
  return reviewedConnection === undefined ||
    reviewedConnection.identity === connectionIdentity(fresh)
    ? undefined
    : "authority-changed";
}

export function createGitHubDeliveryScope(
  deps: GitHubDeliveryTransportDeps,
  options: GitHubDeliveryProviderOptions,
): (
  ownerAndRepo: string,
  signal: AbortSignal,
  onRefusal?: (reason: GitHubDeliveryScopeRefusal) => void,
) => Promise<GitHubDeliveryScope | undefined> {
  const { reviewedConnection } = options;
  let bound: GitHubWorkspaceBinding | undefined;
  return async (ownerAndRepo, signal, onRefusal): Promise<GitHubDeliveryScope | undefined> => {
    // What was confirmed is not there any more, whichever way it went.
    const gone = (reason: GitHubDeliveryScopeRefusal): void => {
      if (!signal.aborted) reviewedConnection?.onReplaced();
      onRefusal?.(reason);
    };
    const fresh = await workspaceBinding(deps, options, signal);
    const refusal = bindingRefusal(options, fresh, ownerAndRepo);
    if (fresh === undefined || refusal !== undefined) {
      gone(refusal ?? "binding-unavailable");
      return undefined;
    }
    bound ??= fresh;
    const binding = bound;
    const connected = (): boolean =>
      binding.current() && fresh.current() && sameBinding(fresh, binding);
    if (!connected()) {
      gone("authority-changed");
      return undefined;
    }
    const current = (): boolean => !signal.aborted && connected() && options.current?.() !== false;
    if (!current()) {
      onRefusal?.("authority-changed");
      return undefined;
    }
    return {
      binding,
      context: {
        current,
        signal,
        correlationId: options.correlationId ?? UNKNOWN_CORRELATION_ID,
      },
    };
  };
}

// A deadline or a cancelled request also ends the scope's authority. It is named for what it is, so
// `authority-changed` stays reserved for a real revocation.
export function stoppedBy(signal: AbortSignal): "timed-out" | "cancelled" | undefined {
  if (!signal.aborted) return undefined;
  const reason: unknown = signal.reason;
  return reason instanceof DOMException && reason.name === "TimeoutError"
    ? "timed-out"
    : "cancelled";
}

export function gitHubDeliveryObject(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

export function gitHubDeliveryPullNumber(value: string): number | undefined {
  const parsed = Number(value);
  return /^[1-9]\d{0,9}$/u.test(value) && Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Project response metadata into the result shape consumed by the existing delivery adapters. */
export function gitHubDeliveryCallResult(
  response: GitHubReviewWriteResult | number,
  started: number,
  project: (value: unknown) => unknown = () => undefined,
  projection: "typed-metadata" | "diagnostic-text" = "typed-metadata",
): CommandResult & { readonly notDispatched?: true } {
  if (typeof response === "number") return completeDeliveryResult(response, started, project);
  const result =
    response.kind === "response"
      ? completeDeliveryResult(response.status, started, project, response, projection)
      : completeDeliveryResult(503, started, project);
  return {
    ...result,
    ...(response.notDispatched === true ? { notDispatched: true } : {}),
    ...(response.kind === "transport-failure" && response.timedOut === true
      ? { timedOut: true }
      : {}),
  };
}

function completeDeliveryResult(
  status: number,
  started: number,
  project: (value: unknown) => unknown,
  native?: Extract<GitHubReviewWriteResult, { kind: "response" }>,
  projection: "typed-metadata" | "diagnostic-text" = "typed-metadata",
): CommandResult {
  const success = status >= 200 && status < 300;
  const body = native?.body;
  const raw = deliveryResultText(success ? project(body) : gitHubDeliveryObject(body)?.message);
  return deliveryResult(
    status,
    started,
    success,
    native?.truncated === true,
    safeDeliveryOutput(raw, native?.exposesCredential, projection === "typed-metadata"),
  );
}

interface DeliveryOutput {
  readonly outputRedacted: boolean;
  readonly withheld: boolean;
  readonly scrubbed: string;
}

function safeDeliveryOutput(
  raw: string,
  exposesCredential: ((text: string) => boolean) | undefined,
  strict: boolean,
): DeliveryOutput {
  const scrubbed = redactCredentialShapes(raw);
  const exposed = exposesCredential?.(raw) === true;
  const outputRedacted = exposed || scrubbed !== raw;
  return {
    outputRedacted,
    withheld: exposed || (outputRedacted && strict),
    scrubbed,
  };
}

function deliveryResultText(value: unknown): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function deliveryResult(
  status: number,
  started: number,
  success: boolean,
  truncated: boolean,
  output: DeliveryOutput,
): CommandResult {
  const accepted = success && !truncated && !output.withheld;
  const message = output.withheld ? "" : " " + output.scrubbed;
  return {
    command: "github-connector",
    args: [],
    exitCode: accepted ? 0 : 1,
    signal: null,
    stdout: accepted ? output.scrubbed : "",
    stderr: accepted ? "" : `HTTP ${String(status)}${message}`.trimEnd(),
    timedOut: false,
    truncated,
    durationMs: performance.now() - started,
    ...(output.outputRedacted ? { outputRedacted: true } : {}),
  };
}
