import type { GitSyncPreview } from "@oscharko-dev/keiko-contracts";
import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  GIT_BASE_ARGS,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { bindGitHubWorkspaceRemote } from "../github/workspaceBinding.js";
import {
  classifyWorkspaceRemoteHost,
  isHostedGitHubHostname,
  type WorkspaceRemoteHost,
} from "../github/workspaceRemote.js";
import { createGitHubNativeFetch } from "./githubNativeFetch.js";

export type GitHubNativeSyncDeps = Parameters<typeof bindGitHubWorkspaceRemote>[0] & {
  readonly githubConnections?:
    Pick<NonNullable<UiHandlerDeps["githubConnections"]>, "prepareFetchCredential"> | undefined;
};

interface SyncInvocation {
  readonly options: GitProcessOptions;
  readonly args: readonly string[];
  readonly preview: GitSyncPreview;
  readonly read: GitProcessRunner;
  readonly fallback: GitProcessRunner;
  readonly activityLog?: ServerLogSink | undefined;
  readonly correlationId?: string | undefined;
}

function addressedToGitHub(
  host: WorkspaceRemoteHost | undefined,
  webUrls: GitProcessOptions["githubCredentialWebUrls"],
): boolean {
  return (
    host?.kind === "host" &&
    (isHostedGitHubHostname(host.hostname) || connectionOwned(host.hostname, webUrls))
  );
}

async function localRead(
  args: readonly string[],
  { options, read }: SyncInvocation,
): Promise<string | undefined> {
  const result = await read([...GIT_BASE_ARGS, "-C", options.cwd, ...args], {
    ...options,
    timeoutMs: Math.min(options.timeoutMs, 5000),
    maxBytes: 16_384,
    expectedExitCodes: [0, 1],
  });
  return result.exitCode === 0 && !result.truncated ? result.stdout : undefined;
}

async function syncAlias(invocation: SyncInvocation): Promise<string | undefined> {
  const { preview } = invocation;
  if (preview.remote !== undefined) return preview.remote;
  if (preview.branch !== undefined && isSafeGitRefName(preview.branch)) {
    const config = await localRead(
      ["config", "--get", `branch.${preview.branch}.remote`],
      invocation,
    );
    if (config !== undefined) return config.trim();
  }
  const remotes = (await localRead(["remote"], invocation))?.trim().split(/\r?\n/u);
  return remotes?.length === 1 ? remotes[0] : "origin";
}

async function fetchTarget(
  invocation: SyncInvocation,
): Promise<{ readonly alias: string; readonly url: string } | undefined> {
  const alias = await syncAlias(invocation);
  if (alias === undefined || !isSafeGitRefName(alias) || alias === ".") return undefined;
  const listing = await localRead(["remote", "get-url", "--", alias], invocation);
  const url = listing?.trim();
  return url === undefined || url === "" || /[\r\n]/u.test(url) ? undefined : { alias, url };
}

function connectionOwned(
  hostname: string,
  webUrls: GitProcessOptions["githubCredentialWebUrls"],
): boolean {
  return (
    webUrls?.some((url) => {
      const origin = classifyWorkspaceRemoteHost(url);
      return origin.kind === "host" && origin.hostname === hostname;
    }) === true
  );
}

function directHttps(url: string): boolean {
  const parsed = URL.parse(url);
  return parsed?.protocol === "https:" && parsed.username === "" && parsed.password === "";
}

async function samePullBranch(invocation: SyncInvocation): Promise<boolean> {
  const { preview } = invocation;
  if (preview.operation !== "pull") return true;
  const [branch, upstream] = await Promise.all([
    localRead(["symbolic-ref", "--quiet", "--short", "HEAD"], invocation),
    localRead(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], invocation),
  ]);
  return branch?.trim() === preview.branch && upstream?.trim() === preview.upstream?.ref;
}

function unavailableSync(timedOut: boolean): GitProcessResult {
  return {
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    truncated: true,
    aborted: !timedOut,
    timedOut,
  };
}

async function scopedFetch(
  deps: GitHubNativeSyncDeps,
  invocation: SyncInvocation,
  target: { readonly alias: string; readonly url: string },
): Promise<GitProcessResult | undefined> {
  if (!directHttps(target.url)) return undefined;
  const binding = bindGitHubWorkspaceRemote(deps, target.url);
  if (binding === undefined) return undefined;
  const { options, args, correlationId } = invocation;
  const signal = options.abortSignal ?? new AbortController().signal;
  const current = (): boolean =>
    !signal.aborted && binding.current() && options.beforeNetworkDispatch?.() !== false;
  if (!current()) return unavailableSync(false);
  const credential = deps.githubConnections?.prepareFetchCredential?.(binding, {
    signal,
    current,
    correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
  });
  if (credential === undefined) return undefined;
  const { owner, name } = binding.repository;
  return await createGitHubNativeFetch({
    remoteAlias: target.alias,
    remoteUrl: `${binding.endpoints.webUrl}/${owner}/${name}.git`,
    credential,
    fetchIsCurrent: current,
    activityLog: invocation.activityLog,
    correlationId,
    importIsCurrent: async () => {
      const live = await fetchTarget(invocation);
      return (
        live?.alias === target.alias &&
        live.url === target.url &&
        (await samePullBranch(invocation)) &&
        current()
      );
    },
  })(args, options);
}

async function dispatchSync(
  deps: GitHubNativeSyncDeps,
  invocation: SyncInvocation,
): Promise<GitProcessResult> {
  const { args, options, fallback } = invocation;
  if (options.githubCredentialWebUrls === null) return fallback(args, options);
  const target = await fetchTarget(invocation);
  const host = target === undefined ? undefined : classifyWorkspaceRemoteHost(target.url);
  const github = addressedToGitHub(host, options.githubCredentialWebUrls);
  if (options.abortSignal?.aborted === true) return unavailableSync(false);
  if (target !== undefined && github) {
    const result = await scopedFetch(deps, invocation, target);
    if (result !== undefined) return result;
  }
  return fallback(args, {
    ...options,
    withoutCredentialHelpers: github || host?.kind === "unrecognized",
  });
}

/** GitHub uses its own fetch grant or an anonymous request. Other remotes keep normal Git auth. */
export async function runGitHubNativeSync(
  deps: GitHubNativeSyncDeps,
  invocation: SyncInvocation,
): Promise<GitProcessResult> {
  const { options } = invocation;
  const deadline = AbortSignal.timeout(Math.ceil(options.timeoutMs));
  const signal =
    options.abortSignal === undefined ? deadline : AbortSignal.any([options.abortSignal, deadline]);
  const result = await dispatchSync(deps, {
    ...invocation,
    options: { ...options, abortSignal: signal },
  });
  return result.aborted === true && deadline.aborted && options.abortSignal?.aborted !== true
    ? unavailableSync(true)
    : result;
}
