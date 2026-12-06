import type { CommandResult, CommandTerminationEvidence } from "@oscharko-dev/keiko-contracts";
import {
  githubRepositorySlug,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import { readGitRemoteUrl } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  bindGitHubWorkspaceRemote,
  type GitHubWorkspaceBinding,
} from "../github/workspaceBinding.js";
import { logCommandTermination, processServerLogSink } from "../process-log-sink.js";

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

export interface GitHubDeliveryProviderOptions {
  readonly workspace: WorkspaceInfo;
  readonly correlationId?: string | undefined;
  readonly current?: (() => boolean) | undefined;
  readonly remoteAlias?: string | undefined;
  readonly onTerminated?: ((evidence: CommandTerminationEvidence) => void) | undefined;
}

export interface GitHubDeliveryScope {
  readonly binding: GitHubWorkspaceBinding;
  readonly context: Parameters<
    NonNullable<GitHubDeliveryTransportDeps["githubConnections"]>["request"]
  >[2];
}

function sameBinding(left: GitHubWorkspaceBinding, right: GitHubWorkspaceBinding): boolean {
  return (
    left.connection.id === right.connection.id &&
    left.connection.generation === right.connection.generation &&
    left.repository.id === right.repository.id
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
  );
  return bindGitHubWorkspaceRemote(deps, remote);
}

export function createGitHubDeliveryScope(
  deps: GitHubDeliveryTransportDeps,
  options: GitHubDeliveryProviderOptions,
): (ownerAndRepo: string, signal: AbortSignal) => Promise<GitHubDeliveryScope | undefined> {
  let bound: GitHubWorkspaceBinding | undefined;
  return async (ownerAndRepo, signal): Promise<GitHubDeliveryScope | undefined> => {
    const fresh = await workspaceBinding(deps, options, signal);
    if (fresh === undefined) return undefined;
    const { owner, name } = fresh.repository;
    if (githubRepositorySlug(`${owner}/${name}`) !== githubRepositorySlug(ownerAndRepo))
      return undefined;
    bound ??= fresh;
    const binding = bound;
    const current = (): boolean =>
      !signal.aborted &&
      binding.current() &&
      fresh.current() &&
      sameBinding(fresh, binding) &&
      options.current?.() !== false;
    return current()
      ? {
          binding,
          context: {
            current,
            signal,
            correlationId: options.correlationId ?? UNKNOWN_CORRELATION_ID,
          },
        }
      : undefined;
  };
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
): CommandResult & { readonly notDispatched?: true } {
  if (typeof response === "number") return completeDeliveryResult(response, started, project);
  const result =
    response.kind === "response"
      ? completeDeliveryResult(response.status, started, project, response)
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
): CommandResult {
  const success = status >= 200 && status < 300;
  const projected = success ? project(native?.body) : gitHubDeliveryObject(native?.body)?.message;
  const raw = deliveryResultText(projected);
  const scrubbed = redactCredentialShapes(raw);
  const outputRedacted = native?.exposesCredential?.(raw) === true || scrubbed !== raw;
  const truncated = native?.truncated === true;
  return deliveryResult(status, started, success, truncated, outputRedacted, scrubbed);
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
  outputRedacted: boolean,
  scrubbed: string,
): CommandResult {
  const accepted = success && !truncated && !outputRedacted;
  const message = outputRedacted ? "" : " " + scrubbed;
  return {
    command: "github-connector",
    args: [],
    exitCode: accepted ? 0 : 1,
    signal: null,
    stdout: accepted ? scrubbed : "",
    stderr: accepted ? "" : `HTTP ${String(status)}${message}`.trimEnd(),
    timedOut: false,
    truncated,
    durationMs: performance.now() - started,
    ...(outputRedacted ? { outputRedacted } : {}),
  };
}
