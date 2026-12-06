import {
  isGitObjectId,
  isSafeGitRefName,
} from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  GIT_BASE_ARGS,
  gitSubcommand,
  type GitProcessOptions,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";

interface FetchRefspecs {
  readonly sources: readonly string[];
  readonly tags: readonly string[];
}

async function configValues(
  read: GitProcessRunner,
  key: string,
  options: GitProcessOptions,
): Promise<readonly string[] | undefined> {
  const result = await read([...GIT_BASE_ARGS, "config", "--null", "--get-all", key], {
    ...options,
    expectedExitCodes: [0, 1],
    maxBytes: 16_384,
    timeoutMs: Math.min(options.timeoutMs, 5_000),
  });
  if (result.truncated || result.timedOut === true || result.aborted === true) return undefined;
  if (result.exitCode === 1 && result.stdout === "") return [];
  if (result.exitCode !== 0 || !result.stdout.endsWith("\0")) return undefined;
  return result.stdout.slice(0, -1).split("\0");
}

function admittedSource(source: string): boolean {
  const wildcard = source.indexOf("*");
  if (wildcard < 0) return isSafeGitRefName(source);
  return (
    wildcard === source.lastIndexOf("*") &&
    source.startsWith("refs/") &&
    isSafeGitRefName(source.slice(0, wildcard) + "match" + source.slice(wildcard + 1))
  );
}

function sourceOf(refspec: string): string | undefined {
  const [source, , extra] = refspec.startsWith("+")
    ? refspec.slice(1).split(":")
    : refspec.split(":");
  if (source === undefined || extra !== undefined) return undefined;
  const negative = source.startsWith("^");
  if (negative && source !== refspec) return undefined;
  const ref = negative ? source.slice(1) : source;
  return admittedSource(ref) ? source : undefined;
}

/** Use the sources the checkout's existing fetch and pull expect, with no remote-controlled argv. */
export async function readGitHubFetchRefspecs(
  read: GitProcessRunner,
  remoteAlias: string,
  args: readonly string[],
  options: GitProcessOptions,
): Promise<FetchRefspecs | undefined> {
  const pull = gitSubcommand(args) === "pull";
  const config = await configValues(read, `remote.${remoteAlias}.fetch`, options);
  if (config === undefined) return undefined;
  const sources = [...new Set(config.map(sourceOf))];
  if (sources.includes(undefined)) return undefined;
  const tagOptions = pull
    ? await configValues(read, `remote.${remoteAlias}.tagopt`, options)
    : ["--no-tags"];
  if (tagOptions === undefined) return undefined;
  const configuredTags = tagOptions.at(-1);
  const tags =
    configuredTags === "--tags" || configuredTags === "--no-tags" ? [configuredTags] : [];
  return { sources: sources.filter((source): source is string => source !== undefined), tags };
}

export function privateFetchRefspecs(plan: FetchRefspecs, privateHead: string): readonly string[] {
  const sources = plan.sources.some((source) => !source.startsWith("^"))
    ? plan.sources
    : ["HEAD", ...plan.sources];
  return sources.map((source) => {
    if (source.startsWith("^")) return source;
    if (source === "HEAD") return `+HEAD:refs/heads/${privateHead}`;
    const ref = source.startsWith("refs/") ? source : `refs/heads/${source}`;
    const destination = isGitObjectId(source) ? `refs/keiko-fetch/${source}` : ref;
    return `+${source}:${destination}`;
  });
}
