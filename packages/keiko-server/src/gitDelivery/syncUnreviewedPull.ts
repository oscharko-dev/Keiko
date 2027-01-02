// A pull no card reviewed (the Git window, a plain connected import) joins what it fetched the way a
// pull with a card does: the fetch first, then the fast-forward of the branch's upstream with
// `--no-overwrite-ignore`. `git pull` has no such flag, so a file `.gitignore` names (a local `.env`)
// would be replaced by the incoming one with no copy kept. The fetch names the upstream branch too,
// so a remote that deleted it (a merged branch) stops the pull, as `git pull` itself does.
import {
  GIT_BASE_ARGS,
  gitSubcommand,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { readGitHubFetchRefspecs } from "./githubFetchRefspecs.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { processServerLogSink } from "../process-log-sink.js";
import { readPullUpstream, recordOtherRemoteRefusal } from "./syncDestinationPin.js";
import { integrateTracking, trackingRef } from "./syncIntegration.js";

/** The branch's own upstream, as Git resolves it: what a plain `git pull` joins. */
export const BRANCH_UPSTREAM = "@{upstream}";

/** A local read: it has the pull's whole time, so a stalled machine does not end a healthy pull. */
function readOptions(options: GitProcessOptions): GitProcessOptions {
  return {
    cwd: options.cwd,
    maxBytes: 16_384,
    timeoutMs: options.timeoutMs,
    abortSignal: options.abortSignal,
    expectedExitCodes: [0, 1],
  };
}

async function currentBranch(
  read: GitProcessRunner,
  options: GitProcessOptions,
): Promise<string | undefined> {
  // The full ref: `--short` prints `heads/<name>` when a tag carries the branch's name.
  const head = await read(
    [...GIT_BASE_ARGS, "-C", options.cwd, "symbolic-ref", "--quiet", "HEAD"],
    readOptions(options),
  );
  const ref = head.stdout.trim();
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";
  return head.exitCode === 0 && !head.truncated && branch !== "" ? branch : undefined;
}

/** What a pull of the checkout's branch fetches: the remote, its refspecs and the upstream's own. */
interface PullFetch {
  readonly remote: string;
  readonly tags: readonly string[];
  readonly refspecs: readonly string[];
  /** The remote-tracking ref the join reads. */
  readonly tracking: string;
}

/** The branch's upstream as a fetch can name it: its remote, branch and remote-tracking ref. */
async function readNamedUpstream(
  read: GitProcessRunner,
  args: readonly string[],
  branch: string,
  options: GitProcessOptions,
): Promise<{ remote: string; ref: string; tracking: string } | typeof OTHER_REMOTE | undefined> {
  const upstream = await readPullUpstream(read, "", branch, readOptions(options));
  const { remote, ref } = upstream ?? {};
  const tracking = trackingRef(upstream?.name);
  if (remote === undefined || remote === "." || ref === undefined || tracking === undefined)
    return undefined;
  const named = args.slice(args.indexOf("pull") + 1).filter((arg) => !arg.startsWith("-"));
  return named.length > 0 && named[0] !== remote ? OTHER_REMOTE : { remote, ref, tracking };
}

/** The pull names a remote that is not the one the branch tracks. */
const OTHER_REMOTE = "other-remote";

/**
 * Stops a pull that names another remote than the branch's upstream before it fetches anything:
 * joining the upstream would then fast-forward a branch Keiko never refreshed and report it current.
 */
export const OTHER_REMOTE_REFUSAL: GitProcessResult = {
  exitCode: 1,
  signal: null,
  stdout: "",
  stderr: "error: the remote named is not the upstream remote of this branch; nothing was fetched",
  truncated: false,
};

/**
 * The fetch a plain pull would make for the checkout's branch, with the upstream branch named, or
 * undefined when it cannot be read whole (the pull then fetches as Git does, unnamed).
 */
async function pullFetch(
  read: GitProcessRunner,
  args: readonly string[],
  options: GitProcessOptions,
): Promise<PullFetch | typeof OTHER_REMOTE | undefined> {
  const branch = await currentBranch(read, options);
  if (branch === undefined) return undefined;
  const upstream = await readNamedUpstream(read, args, branch, options);
  if (upstream === undefined || upstream === OTHER_REMOTE) return upstream;
  const { remote, ref, tracking } = upstream;
  const plan = await readGitHubFetchRefspecs(read, remote, args, readOptions(options));
  if (plan === undefined) return undefined;
  return {
    remote,
    tags: plan.tags,
    refspecs: [...new Set([...plan.refspecs, `+${ref}:${tracking}`])],
    tracking,
  };
}

function plainFetch(args: readonly string[], index: number): readonly string[] {
  return [
    ...args.slice(0, index),
    "fetch",
    ...args.slice(index + 1).filter((arg) => arg !== "--ff-only" && arg !== "--no-edit"),
  ];
}

/** Where a refused pull reports why: the sync's own log and correlation, the process log otherwise. */
export interface PullDiagnostics {
  readonly activityLog?: ServerLogSink | undefined;
  readonly correlationId?: string | undefined;
}

/**
 * Runs `pull` as its fetch and then the fast-forward join; any other command as given. `network`
 * runs the fetch, `worktree` the join (the person's own configuration, hooks off) and `read` the
 * local reads that name the upstream branch.
 */
export function pullInTwoSteps(
  network: GitProcessRunner,
  worktree: GitProcessRunner,
  read: GitProcessRunner,
  diagnostics: PullDiagnostics = {},
): GitProcessRunner {
  return async (args, options) => {
    const index = args.indexOf("pull");
    if (gitSubcommand(args) !== "pull" || index < 0) return network(args, options);
    const named = await pullFetch(read, args, options);
    if (named === OTHER_REMOTE) {
      recordOtherRemoteRefusal(
        diagnostics.activityLog ?? processServerLogSink(),
        diagnostics.correlationId,
      );
      return OTHER_REMOTE_REFUSAL;
    }
    const fetchArgs =
      named === undefined
        ? plainFetch(args, index)
        : [...args.slice(0, index), "fetch", ...named.tags, "--", named.remote, ...named.refspecs];
    const fetched = await network(fetchArgs, options);
    if (fetched.exitCode !== 0 || fetched.truncated) return fetched;
    const { remote: checkoutRemote, tracking = BRANCH_UPSTREAM } = named ?? {};
    // The join reaches no remote: nothing of the fetch's credential handling travels with it.
    return integrateTracking(
      worktree,
      "fast-forward",
      tracking,
      {
        ...options,
        checkoutRemote,
        githubCredentialWebUrls: undefined,
        withoutCredentialHelpers: undefined,
      },
      { read },
    );
  };
}
