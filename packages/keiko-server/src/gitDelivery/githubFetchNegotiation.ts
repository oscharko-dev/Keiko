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

async function localObjectStore(
  read: GitProcessRunner,
  options: GitProcessOptions,
): Promise<string | undefined> {
  const result = await read(
    [...GIT_BASE_ARGS, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    options,
  );
  if (result.exitCode !== 0 || result.truncated) return undefined;
  const gitDirectory = result.stdout.replace(/\r?\n$/u, "");
  if (!isAbsolute(gitDirectory) || /[\0\r\n]/u.test(gitDirectory)) return undefined;
  const objects = join(gitDirectory, "objects");
  const metadata = lstatSync(objects, { throwIfNoEntry: false });
  if (metadata?.isDirectory() !== true) return undefined;
  // Existing alternates may name another repository. The network operation may negotiate only
  // with the selected checkout's own objects.
  const nested = lstatSync(join(objects, "info", "alternates"), { throwIfNoEntry: false });
  return nested === undefined ? objects : undefined;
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
): Promise<readonly string[]> {
  const options = {
    ...invocation,
    maxBytes: 16_384,
    timeoutMs: Math.min(5_000, invocation.timeoutMs),
  };
  const [objects, tips] = await Promise.all([
    localObjectStore(read, options),
    trackingTips(read, options, remoteAlias),
  ]);
  if (objects === undefined || tips.length === 0 || invocation.abortSignal?.aborted === true)
    return [];
  await writeFile(join(privateDirectory, "objects", "info", "alternates"), `${objects}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return tips.map((tip) => `--negotiation-tip=${tip}`);
}
