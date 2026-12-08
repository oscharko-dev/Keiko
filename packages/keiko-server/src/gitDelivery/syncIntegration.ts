// How a pull joins the commits its fetch brought in, once the fetch is done: Git is handed the
// local remote-tracking branch the fetch updated, never the remote again. The integration runs with
// the person's own Git configuration and hooks off, never overwrites a file Git ignores, and a
// rebase keeps Git's fork-point detection, so a commit the remote removed after the branch pulled it
// is not replayed (#4659 review).
import {
  GIT_BASE_ARGS,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";

/** How a pull joins the branch: a fast-forward only, a merge commit, or a rebase of the commits. */
export type PullIntegration = "fast-forward" | "merge" | "rebase";

const REMOTES = "refs/remotes/";

// A full remote-tracking ref Git can be given by name: never an option, a pattern or a refspec.
const TRACKING_REF = /^refs\/remotes\/[^\s:*?[\\^~-][^\s:*?[\\^~]*$/u;

/** The remote-tracking ref an upstream (`origin/main`) names, or none when it is not a safe one. */
export function trackingRef(upstream: string | undefined): string | undefined {
  if (upstream === undefined || upstream === "") return undefined;
  const ref = `${REMOTES}${upstream}`;
  return TRACKING_REF.test(ref) && !ref.includes("..") && !ref.endsWith("/") ? ref : undefined;
}

// What Git prints when a file it does not track would be overwritten; with `--no-overwrite-ignore`
// that includes a file `.gitignore` names.
export const UNTRACKED_OVERWRITE_PHRASE = "untracked working tree files would be overwritten";

/** The flags of a merge; its commit message is Git's own wording for a remote-tracking branch. */
function mergeFlags(integration: "fast-forward" | "merge", tracking: string): readonly string[] {
  if (integration === "fast-forward") return ["--ff-only"];
  const name = tracking.startsWith(REMOTES) ? tracking.slice(REMOTES.length) : tracking;
  return ["--ff", "--no-edit", "-m", `Merge remote-tracking branch '${name}'`];
}

function refusal(stderr: string): GitProcessResult {
  return { exitCode: 1, signal: null, stdout: "", stderr, truncated: false };
}

const UNREADABLE: GitProcessResult = {
  exitCode: 128,
  signal: null,
  stdout: "",
  stderr: "",
  truncated: false,
};

/**
 * Whether `result` is the stop made because the ignored-file read before a merge or rebase was not
 * whole, so the caller can record that stage rather than a generic Git failure.
 */
export function ignoredFileCheckUnavailable(result: GitProcessResult): boolean {
  return result === UNREADABLE;
}

function git(options: GitProcessOptions, ...args: string[]): readonly string[] {
  return [...GIT_BASE_ARGS, "-C", options.cwd, ...args];
}

function bounded(options: GitProcessOptions): GitProcessOptions {
  return { ...options, maxBytes: 1_048_576, expectedExitCodes: [0, 1] };
}

// Every path is named from the top of the repository (`--full-name`, the `:/` pathspec), as `diff`
// names its own, so a pull from a subdirectory compares like with like and sees the whole tree.
const IGNORED_LISTING = [
  "ls-files",
  "-z",
  "--others",
  "--ignored",
  "--exclude-standard",
  "--directory",
  "--full-name",
  "--",
  ":/",
];

/**
 * Whether an incoming `path` meets an ignored file or directory the listing names: the same path,
 * an ignored file where a directory of the path is to be written, or an ignored directory or
 * ignored files below where a file is to be written.
 */
function isListed(path: string, ignored: ReadonlySet<string>): boolean {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const prefix = parts.slice(0, depth).join("/");
    if (ignored.has(prefix) || ignored.has(`${prefix}/`)) return true;
  }
  return [...ignored].some((entry) => entry.startsWith(`${path}/`));
}

/**
 * A rebase cannot be told to keep ignored files, so what it would write is read first: the files
 * the tracking branch has that HEAD has not, against the ignored files present. Undefined when
 * either read is not whole; the rebase then does not run.
 */
async function ignoredFileInTheWay(
  run: GitProcessRunner,
  tracking: string,
  options: GitProcessOptions,
): Promise<boolean | undefined> {
  const added = await run(
    git(
      options,
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
      "-z",
      "HEAD",
      tracking,
      "--",
    ),
    bounded(options),
  );
  if (added.exitCode !== 0 || added.truncated) return undefined;
  const incoming = added.stdout.split("\0").filter((path) => path.length > 0);
  if (incoming.length === 0) return false;
  const listing = await run(git(options, ...IGNORED_LISTING), bounded(options));
  if (listing.exitCode !== 0 || listing.truncated) return undefined;
  const ignored = new Set(listing.stdout.split("\0").filter((path) => path.length > 0));
  return incoming.some((path) => isListed(path, ignored));
}

async function rebaseOnto(
  run: GitProcessRunner,
  tracking: string,
  options: GitProcessOptions,
): Promise<GitProcessResult> {
  const inTheWay = await ignoredFileInTheWay(run, tracking, options);
  if (inTheWay === undefined) return UNREADABLE;
  if (inTheWay) return refusal(`error: The following ${UNTRACKED_OVERWRITE_PHRASE} by rebase`);
  // Git's own pull rebases from the fork point of the tracking branch's reflog, so a commit the
  // remote removed after this branch pulled it is not replayed.
  return run(
    git(options, "rebase", "--fork-point", "--no-autostash", "--end-of-options", tracking),
    options,
  );
}

/**
 * Joins the fetched tracking branch into the checked-out branch the way the card said. `run` is a
 * runner for the person's checkout with hooks off.
 */
export async function integrateTracking(
  run: GitProcessRunner,
  integration: PullIntegration,
  tracking: string,
  options: GitProcessOptions,
): Promise<GitProcessResult> {
  if (integration === "rebase") return rebaseOnto(run, tracking, options);
  // The merge strategy has no safe flag: Git's merge machinery replaces an ignored file when it
  // merges rather than fast-forwards, so what it would write is read first, as for a rebase.
  if (integration === "merge") {
    const inTheWay = await ignoredFileInTheWay(run, tracking, options);
    if (inTheWay === undefined) return UNREADABLE;
    if (inTheWay) return refusal(`error: The following ${UNTRACKED_OVERWRITE_PHRASE} by merge`);
  }
  return run(
    git(
      options,
      "merge",
      "--no-overwrite-ignore",
      ...mergeFlags(integration, tracking),
      "--end-of-options",
      tracking,
    ),
    options,
  );
}
