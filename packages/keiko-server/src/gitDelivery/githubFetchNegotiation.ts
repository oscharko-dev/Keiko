import { lstatSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  GIT_BASE_ARGS,
  type GitProcessOptions,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";

const MAX_TIPS = 64;

export const GITHUB_FETCH_NEGOTIATION_OUTCOMES = [
  "shared",
  "none-shallow",
  "none-promisor",
  "none-alternates",
  "none-no-tracking-tips",
  "none-unavailable",
] as const;
export type GitHubFetchNegotiationOutcome = (typeof GITHUB_FETCH_NEGOTIATION_OUTCOMES)[number];
type NegotiationFallback = Exclude<GitHubFetchNegotiationOutcome, "shared">;

interface GitHubFetchNegotiation {
  readonly outcome: GitHubFetchNegotiationOutcome;
  readonly args: readonly string[];
}

async function gitCommonDirectory(
  read: GitProcessRunner,
  options: GitProcessOptions,
): Promise<string | undefined> {
  const result = await read(
    [...GIT_BASE_ARGS, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    options,
  );
  if (result.exitCode !== 0 || result.truncated) return undefined;
  const directory = result.stdout.replace(/\r?\n$/u, "");
  return isAbsolute(directory) && !/[\0\r\n]/u.test(directory) ? directory : undefined;
}

function inspectLocalObjects(
  gitDirectory: string,
  reportNegotiation: ((outcome: GitHubFetchNegotiationOutcome) => void) | undefined,
): { readonly objects: string } | { readonly outcome: NegotiationFallback } {
  const objects = join(gitDirectory, "objects");
  try {
    if (lstatSync(join(gitDirectory, "shallow"), { throwIfNoEntry: false }) !== undefined)
      return { outcome: "none-shallow" };
    if (lstatSync(objects, { throwIfNoEntry: false })?.isDirectory() !== true)
      return { outcome: "none-unavailable" };
    // Existing alternates may name another repository.
    if (lstatSync(join(objects, "info", "alternates"), { throwIfNoEntry: false }) !== undefined)
      return { outcome: "none-alternates" };
    return { objects };
  } catch {
    reportNegotiation?.("none-unavailable");
    return { outcome: "none-unavailable" };
  }
}

async function inspectPromisorConfig(
  read: GitProcessRunner,
  options: GitProcessOptions,
): Promise<"none-promisor" | "none-unavailable" | undefined> {
  // A checkout can keep promised objects on a different remote from the selected fetch target.
  const result = await read(
    [
      ...GIT_BASE_ARGS,
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      String.raw`^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$`,
    ],
    { ...options, expectedExitCodes: [0, 1] },
  );
  if (result.truncated || result.timedOut === true || result.aborted === true)
    return "none-unavailable";
  if (result.exitCode === 1 && result.stdout === "") return undefined;
  return result.exitCode === 0 && result.stdout.endsWith("\0")
    ? "none-promisor"
    : "none-unavailable";
}

async function trackingTips(
  read: GitProcessRunner,
  options: GitProcessOptions,
  remoteAlias: string,
): Promise<readonly string[]> {
  const result = await read(
    [
      ...GIT_BASE_ARGS,
      "for-each-ref",
      `--count=${String(MAX_TIPS)}`,
      "--format=%(objectname)",
      `refs/remotes/${remoteAlias}/`,
    ],
    options,
  );
  if (result.exitCode !== 0 || result.truncated) return [];
  return [...new Set(result.stdout.trimEnd().split(/\r?\n/u).filter(isGitObjectId))];
}

/** Use this checkout's tracking tips in the isolated fetch without modifying its object store. */
export async function prepareGitHubFetchNegotiation(
  read: GitProcessRunner,
  privateDirectory: string,
  remoteAlias: string,
  invocation: GitProcessOptions,
  reportNegotiation?: (outcome: GitHubFetchNegotiationOutcome) => void,
): Promise<GitHubFetchNegotiation> {
  const options = {
    ...invocation,
    maxBytes: 16_384,
    timeoutMs: Math.min(5_000, invocation.timeoutMs),
  };
  const directory = await gitCommonDirectory(read, options);
  if (directory === undefined) return { args: [], outcome: "none-unavailable" };
  const store = inspectLocalObjects(directory, reportNegotiation);
  if ("outcome" in store) return { args: [], outcome: store.outcome };
  const promisor = await inspectPromisorConfig(read, options);
  if (promisor !== undefined) return { args: [], outcome: promisor };
  const tips = await trackingTips(read, options, remoteAlias);
  if (invocation.abortSignal?.aborted === true) return { args: [], outcome: "none-unavailable" };
  if (tips.length === 0) return { args: [], outcome: "none-no-tracking-tips" };
  await writeFile(join(privateDirectory, "objects", "info", "alternates"), `${store.objects}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return { args: tips.map((tip) => `--negotiation-tip=${tip}`), outcome: "shared" };
}
