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
import type { GitHubPushCredentialChannel } from "../github/pushCredentialChannel.js";

interface GitHubNativeFetchOptions {
  readonly remoteAlias: string;
  readonly remoteUrl: string;
  readonly credential: GitHubPushCredentialChannel;
  readonly fetchIsCurrent: () => boolean;
  readonly importIsCurrent: () => Promise<boolean>;
}

const QUIET_PRIVATE_CONFIG = [
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "fetch.recurseSubmodules=false",
] as const;

function nativeFetchRunner(credential: GitHubPushCredentialChannel): GitProcessRunner {
  const spawn = credential.wrapSpawn(nodeSpawnFn);
  return createGitConnectorFetchRunner(credential.configArgs, (command, args, cwd, environment) => {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(environment)) {
      if (value !== undefined) env[name] = value;
    }
    return spawn(command, args, { cwd, env, shell: false, windowsHide: true, detached: false });
  });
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
  { remoteUrl, credential, fetchIsCurrent }: GitHubNativeFetchOptions,
): Promise<GitProcessResult> {
  const started = performance.now();
  const initialization = await createGitProcessRunner(gitEnv)(
    [...GIT_BASE_ARGS, "init", "--bare", "--template=", "--initial-branch=main", "--quiet"],
    { ...options, cwd: directory },
  );
  if (initialization.exitCode !== 0 || initialization.truncated) return initialization;
  const timeoutMs = timeRemaining(options.timeoutMs, started);
  if (timeoutMs === 0) return timedOut();
  if (!fetchIsCurrent()) return cancelled();
  const result = await nativeFetchRunner(credential)(
    [
      ...GIT_BASE_ARGS,
      ...QUIET_PRIVATE_CONFIG,
      "-c",
      "http.followRedirects=false",
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--",
      remoteUrl,
      "+refs/heads/*:refs/heads/*",
    ],
    { ...options, timeoutMs, cwd: directory },
  );
  return result;
}

/** Use the connector credential only in a fresh bare repository over the verified HTTPS URL. */
export function createGitHubNativeFetch(options: GitHubNativeFetchOptions): GitProcessRunner {
  return async (args, invocation) => {
    const started = performance.now();
    const directory = await mkdtemp(join(tmpdir(), "keiko-github-fetch-"));
    try {
      const fetched = await fetchPrivately(directory, invocation, options);
      if (fetched.exitCode !== 0 || fetched.truncated) return fetched;
      if (!(await options.importIsCurrent())) return cancelled();
      const timeoutMs = timeRemaining(invocation.timeoutMs, started);
      if (timeoutMs === 0) return timedOut();
      return await gitFileOnlySyncRunner(
        [...QUIET_PRIVATE_CONFIG, ...localSourceArgs(options.remoteAlias, directory), ...args],
        { ...invocation, timeoutMs, beforeNetworkDispatch: options.fetchIsCurrent },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
}
