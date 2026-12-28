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

export interface FetchRefspecs {
  readonly sources: readonly string[];
  readonly refspecs: readonly string[];
  readonly tags: readonly string[];
  readonly pruning: readonly (readonly [string, string])[];
  readonly pruneTags: boolean;
  readonly pruneTrackingRefs?: true;
  readonly branch: string | undefined;
  /** The one refspec a pull request checkout fetches into FETCH_HEAD alone, never configured ones. */
  readonly explicit?: string | undefined;
}

// A pull request's head and nothing else: no force mark, no leading zero, and no destination but a
// ref the checkout owns (`refs/keiko/pr-checkout/<random>`), so no other fetch can replace it.
const PULL_REQUEST_HEAD =
  /^(refs\/pull\/[1-9]\d{0,9}\/head)(?::refs\/keiko\/pr-checkout\/[0-9a-f]{24})?$/u;

/**
 * The plan for a pull request checkout's fetch: exactly one `refs/pull/<n>/head`, recorded in the
 * ref the checkout owns (or in FETCH_HEAD alone). Anything else is no plan, so the fetch stops before anything reaches GitHub.
 */
export function explicitFetchRefspecs(refspec: string): FetchRefspecs | undefined {
  const source = PULL_REQUEST_HEAD.exec(refspec)?.[1];
  if (source === undefined) return undefined;
  return {
    sources: [source],
    refspecs: [],
    tags: ["--no-tags"],
    pruning: [],
    pruneTags: false,
    branch: undefined,
    explicit: refspec,
  };
}

const PRUNING_KEYS = ["prune", "prunetags"] as const;

async function configValues(
  read: GitProcessRunner,
  key: string,
  options: GitProcessOptions,
  flags: readonly string[] = [],
): Promise<readonly string[] | undefined> {
  const result = await read([...GIT_BASE_ARGS, "config", ...flags, "--null", "--get-all", key], {
    ...options,
    expectedExitCodes: [0, 1],
    maxBytes: 16_384,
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

async function pullBranch(
  read: GitProcessRunner,
  options: GitProcessOptions,
): Promise<string | undefined> {
  const result = await read([...GIT_BASE_ARGS, "symbolic-ref", "--quiet", "HEAD"], {
    ...options,
    maxBytes: 1024,
  });
  const ref = result.stdout.replace(/\r?\n$/u, "");
  if (result.exitCode !== 0 || result.truncated || !ref.startsWith("refs/heads/")) return undefined;
  const checked = await read([...GIT_BASE_ARGS, "check-ref-format", ref], {
    ...options,
    maxBytes: 1024,
    expectedExitCodes: [0, 1],
  });
  return checked.exitCode === 0 && !checked.truncated ? ref.slice("refs/heads/".length) : undefined;
}

async function readPruningConfig(
  read: GitProcessRunner,
  remoteAlias: string,
  options: GitProcessOptions,
): Promise<Pick<FetchRefspecs, "pruning" | "pruneTags"> | undefined> {
  const flags = ["--type=bool"];
  const [settings, defaultTags] = await Promise.all([
    Promise.all(
      PRUNING_KEYS.map(async (key) => ({
        key,
        values: await configValues(read, `remote.${remoteAlias}.${key}`, options, flags),
      })),
    ),
    configValues(read, "fetch.prunetags", options, flags),
  ]);
  if (defaultTags === undefined || settings.some(({ values }) => values === undefined)) {
    return undefined;
  }
  const pruning = settings.flatMap(({ key, values }) => {
    const value = values?.at(-1);
    return value === undefined ? [] : [[key, value] as const];
  });
  const tagOverride = pruning.find(([key]) => key === "prunetags")?.[1];
  return { pruning, pruneTags: (tagOverride ?? defaultTags.at(-1)) === "true" };
}

async function pullTags(
  read: GitProcessRunner,
  remoteAlias: string,
  options: GitProcessOptions,
): Promise<readonly string[] | undefined> {
  const tagOptions = await configValues(read, `remote.${remoteAlias}.tagopt`, options);
  if (tagOptions === undefined) return undefined;
  const tag = tagOptions.at(-1);
  return tag === "--tags" || tag === "--no-tags" ? [tag] : [];
}

/** Automatic pruning is limited to the conventional remote-tracking namespace. */
export function standardTrackingRefspec(
  alias: string,
  refspecs: readonly string[],
): string | undefined {
  const expected = `refs/heads/*:refs/remotes/${alias}/*`;
  const [refspec] = refspecs;
  return isSafeGitRefName(alias) &&
    alias !== "." &&
    refspecs.length === 1 &&
    (refspec === expected || refspec === `+${expected}`)
    ? refspec
    : undefined;
}

async function ownsTrackingNamespace(
  read: GitProcessRunner,
  alias: string,
  options: GitProcessOptions,
): Promise<boolean> {
  const configured = await read(
    [...GIT_BASE_ARGS, "config", "--null", "--get-regexp", "^remote[.].+[.]fetch$"],
    {
      ...options,
      expectedExitCodes: [0, 1],
      maxBytes: 16_384,
    },
  );
  if (configured.truncated || configured.exitCode !== 0 || !configured.stdout.endsWith("\0"))
    return false;
  return configured.stdout
    .slice(0, -1)
    .split("\0")
    .every((line) => {
      const [key = "", mapping = ""] = line.split("\n");
      const name = key.slice("remote.".length, -".fetch".length);
      if (name !== alias && (name.startsWith(`${alias}/`) || alias.startsWith(`${name}/`)))
        return false;
      return standardTrackingRefspec(name, [mapping]) !== undefined;
    });
}

async function safeToPrune(
  read: GitProcessRunner,
  alias: string,
  options: GitProcessOptions,
  {
    pull,
    refspecs,
    pruneTags,
  }: { readonly pull: boolean; readonly refspecs: readonly string[]; readonly pruneTags: boolean },
): Promise<boolean> {
  return (
    !pull &&
    !pruneTags &&
    standardTrackingRefspec(alias, refspecs) !== undefined &&
    (await ownsTrackingNamespace(read, alias, options))
  );
}

/** Use the sources the checkout's existing fetch and pull expect, with no remote-controlled argv. */
export async function readGitHubFetchRefspecs(
  read: GitProcessRunner,
  remoteAlias: string,
  args: readonly string[],
  options: GitProcessOptions,
): Promise<FetchRefspecs | undefined> {
  const pull = gitSubcommand(args) === "pull";
  const refspecs = await configValues(read, `remote.${remoteAlias}.fetch`, options);
  if (refspecs === undefined) return undefined;
  const sources = [...new Set(refspecs.map(sourceOf))];
  if (sources.includes(undefined)) return undefined;
  const tags = pull ? await pullTags(read, remoteAlias, options) : ["--no-tags"];
  if (tags === undefined) return undefined;
  const branch = pull ? await pullBranch(read, options) : undefined;
  if (pull && branch === undefined) return undefined;
  const pruningConfig = await readPruningConfig(read, remoteAlias, options);
  if (pruningConfig === undefined) return undefined;
  const shouldPrune = await safeToPrune(read, remoteAlias, options, {
    pull,
    refspecs,
    pruneTags: pruningConfig.pruneTags,
  });
  return {
    sources: sources.filter((source): source is string => source !== undefined),
    refspecs,
    tags,
    ...pruningConfig,
    ...(shouldPrune ? { pruneTrackingRefs: true } : {}),
    branch,
  };
}

export function privateFetchRefspecs(plan: FetchRefspecs, privateHead: string): readonly string[] {
  const sources = plan.sources.some((source) => !source.startsWith("^"))
    ? plan.sources
    : ["HEAD", ...plan.sources];
  const refspecs = sources.map((source) => {
    if (source.startsWith("^")) return source;
    if (source === "HEAD") return `+HEAD:refs/heads/${privateHead}`;
    const ref = source.startsWith("refs/") ? source : `refs/heads/${source}`;
    const destination = isGitObjectId(source) ? `refs/keiko-fetch/${source}` : ref;
    return `+${source}:${destination}`;
  });
  if (plan.pruneTags) refspecs.push("+refs/tags/*:refs/tags/*");
  return refspecs;
}
