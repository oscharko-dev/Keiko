import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  GIT_BASE_ARGS,
  createGitConnectorFetchRunner,
  createGitProcessRunner,
  gitEnv,
  gitFileOnlySyncRunner,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { observedGitRunner } from "../gitProcessActivity.js";
import type { GitHubPushCredentialChannel } from "../github/pushCredentialChannel.js";
import { processServerLogSink } from "../process-log-sink.js";

interface GitHubNativeFetchOptions {
  readonly remoteAlias: string;
  readonly remoteUrl: string;
  readonly credential: GitHubPushCredentialChannel;
  readonly fetchIsCurrent: () => boolean;
  readonly importIsCurrent: () => Promise<boolean>;
  readonly activityLog?: ServerLogSink | undefined;
  readonly correlationId?: string | undefined;
}

const QUIET_PRIVATE_CONFIG = [
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "fetch.recurseSubmodules=false",
] as const;

function nativeFetchRunner({
  credential,
  activityLog,
  correlationId,
}: GitHubNativeFetchOptions): GitProcessRunner {
  const spawn = credential.wrapSpawn(nodeSpawnFn);
  return observedGitRunner(
    createGitConnectorFetchRunner(credential.configArgs, (command, args, cwd, environment) => {
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(environment)) {
        if (value !== undefined) env[name] = value;
      }
      return spawn(command, args, { cwd, env, shell: false, windowsHide: true, detached: false });
    }),
    activityLog ?? processServerLogSink(),
    correlationId,
  );
}

function cancelled(): GitProcessResult {
  return { exitCode: 128, signal: null, stdout: "", stderr: "", truncated: true, aborted: true };
}

function timeRemaining(timeoutMs: number, started: number): number {
  return Math.max(0, timeoutMs - (performance.now() - started));
}

function timedOut(): GitProcessResult {
  return { exitCode: 128, signal: null, stdout: "", stderr: "", truncated: true, timedOut: true };
}

function localSourceArgs(remoteAlias: string, privateDirectory: string): readonly string[] {
  const privateUrl = pathToFileURL(privateDirectory).href;
  const key = `remote.${remoteAlias}.url`;
  return [
    "-c",
    `${key}=`,
    "-c",
    `${key}=${privateUrl}`,
    "-c",
    `url.${privateUrl}.insteadOf=${privateUrl}`,
    "-c",
    `remote.${remoteAlias}.uploadpack=git-upload-pack`,
  ];
}

async function fetchPrivately(
  directory: string,
  options: GitProcessOptions,
  scope: GitHubNativeFetchOptions,
): Promise<GitProcessResult> {
  const started = performance.now();
  const initialize = observedGitRunner(
    createGitProcessRunner(gitEnv),
    scope.activityLog ?? processServerLogSink(),
    scope.correlationId,
  );
  const initialization = await initialize(
    [...GIT_BASE_ARGS, "init", "--bare", "--template=", "--initial-branch=main", "--quiet"],
    { ...options, cwd: directory },
  );
  if (initialization.exitCode !== 0 || initialization.truncated) return initialization;
  const timeoutMs = timeRemaining(options.timeoutMs, started);
  if (timeoutMs === 0) return timedOut();
  if (!scope.fetchIsCurrent()) return cancelled();
  return await nativeFetchRunner(scope)(
    [
      ...GIT_BASE_ARGS,
      ...QUIET_PRIVATE_CONFIG,
      "-c",
      "http.followRedirects=false",
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--",
      scope.remoteUrl,
      "+refs/heads/*:refs/heads/*",
    ],
    { ...options, timeoutMs, cwd: directory },
  );
}

/** Use the connector credential only in a fresh bare repository over the verified HTTPS URL. */
export function createGitHubNativeFetch(options: GitHubNativeFetchOptions): GitProcessRunner {
  const importFetched = observedGitRunner(
    gitFileOnlySyncRunner,
    options.activityLog ?? processServerLogSink(),
    options.correlationId,
  );
  return async (args, invocation) => {
    const started = performance.now();
    const directory = await mkdtemp(join(tmpdir(), "keiko-github-fetch-"));
    try {
      const fetched = await fetchPrivately(directory, invocation, options);
      if (fetched.exitCode !== 0 || fetched.truncated) return fetched;
      if (!(await options.importIsCurrent())) return cancelled();
      const timeoutMs = timeRemaining(invocation.timeoutMs, started);
      if (timeoutMs === 0) return timedOut();
      return await importFetched(
        [...QUIET_PRIVATE_CONFIG, ...localSourceArgs(options.remoteAlias, directory), ...args],
        { ...invocation, timeoutMs, beforeNetworkDispatch: options.fetchIsCurrent },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
}
