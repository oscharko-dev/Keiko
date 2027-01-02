import { makeTempDirectory, lendTempDirectories, redact } from "@oscharko-dev/keiko-security";
// A Chat fetch or pull runs against the address the person approved on its card, never against a
// remote read again after that approval (#4617). The remote's configuration can change between the
// check that it still names the reviewed address and the moment Git contacts the network: a pull
// waits for the workspace write gate, Git waits for its credential helpers. The run therefore reads
// the remote's effective address once, compares it with the reviewed one, and hands Git a private
// remote pinned to exactly that address. Every other setting of the remote carries over to the
// private one (its refspecs, tag option and pruning, and its upload-pack command,
// helper, partial-clone filter, server options), and a pull merges exactly the upstream branch its
// card showed, named to Git.
import type { PullJoinWitness } from "./syncPullRecovery.js";
import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  GIT_BASE_ARGS,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import {
  ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
  thrownActivityFields,
} from "../activity-line-fields.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { readGitHubFetchRefspecs, type FetchRefspecs } from "./githubFetchRefspecs.js";
import {
  headChangedBeforeJoin,
  ignoredFileCheckUnavailable,
  integrateTracking,
  trackingRef,
  IGNORED_FILE_IN_THE_WAY,
} from "./syncIntegration.js";

/** How a pull joins a diverged branch: rebasing onto or merging the card's upstream branch. */
type PullJoinStrategy = "rebase" | "merge";

/** The remote and the one fetch address a fetch or pull card showed the person. */
export interface SyncDestinationPin {
  readonly remoteAlias: string;
  /** The address as the card read it, under the credential floor. */
  readonly url: string;
  /**
   * The upstream a pull's card showed: a pull merges exactly that remote branch, named to Git, and
   * stops when the branch tracks another one by the time it runs.
   */
  readonly upstream?: ReviewedUpstream | undefined;
  /**
   * How a pull joins a diverged branch. Absent, a pull only fast-forwards; set, it rebases onto or
   * merges the card's upstream branch, and the caller undoes a run that stops on a conflict.
   */
  readonly pullStrategy?: PullJoinStrategy | undefined;
  /**
   * A fetch of this one explicit refspec (a pull request's head) instead of the remote's configured
   * ones, recorded in FETCH_HEAD alone. A remote bound to a connected GitHub Pod fetches it through
   * the connection; every other remote through Git.
   */
  readonly fetchRefspec?: string | undefined;
  /** Told when the remote no longer reaches that address: the run stops before the network. */
  readonly onChanged: () => void;
}

/** What a pinned run reads the checkout with and where it reports why it stopped. */
export interface SyncDestinationPinScope {
  /**
   * A local Git run with the network run's own configuration scope, the person's own Git
   * configuration included: it reads the address Git would reach and every setting of the remote,
   * and records the remote's HEAD as the remote's own fetch would.
   */
  readonly resolve: GitProcessRunner;
  readonly removeScratch?: typeof rm | undefined;
  readonly activityLog: ServerLogSink;
  readonly correlationId: string | undefined;
  /** Told when the pull's own join starts, so only an operation it created is ever undone. */
  readonly joinWitness?: PullJoinWitness | undefined;
}

/** The upstream a pull's card showed: its name (`origin/main`) and the remote branch it names. */
export interface ReviewedUpstream {
  readonly name: string;
  readonly ref: string;
}

/** A branch's upstream as Git reads it now: its name, its remote and the remote branch it names. */
export interface PullUpstream {
  readonly name: string;
  readonly remote: string | undefined;
  readonly ref: string | undefined;
}

/**
 * The remote branch a pull merges: the card's and the remote-tracking ref its fetch updates, the
 * branch tracking another one now, or unread.
 */
export type PullMerge =
  { readonly ref: string; readonly tracking?: string | undefined } | "changed" | undefined;

export interface PinnedSyncDestination {
  /** Whether a fetch from `url` through `remoteAlias` is the one the person approved. */
  readonly admits: (remoteAlias: string, url: string) => boolean;
  /** Stops a run whose transport would reach another address than the reviewed one. */
  readonly stop: () => GitProcessResult;
  /** Runs `runner`'s fetch or pull against the reviewed address only. */
  readonly wrap: (runner: GitProcessRunner) => GitProcessRunner;
  /**
   * The one refspec a pull request checkout fetches (`refs/pull/<n>/head`), carried by the connected
   * transport as by Git; undefined for a fetch or pull of the configured refspecs.
   */
  readonly explicitRefspec: string | undefined;
  /** How the card said a pull joins a diverged branch; a fast-forward only when absent. */
  readonly pullStrategy: PullJoinStrategy | undefined;
  /** Told when the pull's own join starts; see {@link SyncDestinationPinScope.joinWitness}. */
  readonly joinWitness: PullJoinWitness | undefined;
  /** The remote branch a pull of `branch` merges, read now and held to the card's upstream. */
  readonly pullMerge: (branch: string, options: GitProcessOptions) => Promise<PullMerge>;
}

const PIN_STOP_ERROR = {
  "plan-unavailable": "unavailable",
  "destination-changed": "target-mutated",
  "scratch-unavailable": "write-failed",
  "ignored-file-overwrite": "conflict",
  "ignored-file-check-unavailable": "unavailable",
  "other-remote": "invalid-request",
  "join-undone": "conflict",
  cleanup: "write-failed",
} as const satisfies Readonly<Record<string, ActivityLogErrorKind>>;
type PinStopStage = keyof typeof PIN_STOP_ERROR;

const PIN_STOPPED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.sync.destination-pin.stopped",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitDelivery/syncDestinationPin.recordPinStop",
  fields: {
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "plan-unavailable",
        "destination-changed",
        "scratch-unavailable",
        "ignored-file-overwrite",
        "ignored-file-check-unavailable",
        "other-remote",
        "join-undone",
        "cleanup",
      ],
    },
    // What Keiko did to a merge or rebase its own join left half done: aborted it and proved the
    // head restored, or could not prove it. Only the `join-undone` stage carries it.
    undone: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["merge-aborted", "rebase-aborted", "abort-not-proven"],
    },
    // A stage a throw ended carries the error's class, frames and cause chain; never its message.
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    ...ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-delivery-precondition"],
  proofIds: ["git.sync.destination-pin.stopped.emitted-line"],
  releaseImpact: "patch",
});

function recordPinStop(
  scope: Pick<SyncDestinationPinScope, "activityLog" | "correlationId">,
  stage: PinStopStage,
  error?: unknown,
  undone?: PullUndone,
): void {
  scope.activityLog.write(
    activityLogEvent(
      PIN_STOPPED,
      {
        level: undone === "abort-not-proven" ? "error" : "warn",
        correlationId: correlationIdOrUnknown(scope.correlationId),
        errorKind: undone === "abort-not-proven" ? "write-failed" : PIN_STOP_ERROR[stage],
      },
      { stage, ...(undone === undefined ? {} : { undone }), ...thrownActivityFields(error) },
    ),
  );
}

/**
 * Records that a pull named another remote than its branch's upstream remote and was refused
 * before its upstream was joined: one closed reason for the connected and the unconnected path.
 */
export function recordOtherRemoteRefusal(
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): void {
  recordPinStop({ activityLog, correlationId }, "other-remote");
}

/**
 * Records that a pull's join did not run because HEAD left the reviewed branch after the fetch: the
 * same closed reason for the connected and the unconnected path.
 */
export function recordDestinationChanged(
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): void {
  recordPinStop({ activityLog, correlationId }, "destination-changed");
}

/** What Keiko did to the merge or rebase a pull's join left half done. */
export type PullUndone = "merge-aborted" | "rebase-aborted" | "abort-not-proven";

/** Records that Keiko aborted the merge or rebase its own join left in progress, and how it ended. */
export function recordPullUndone(
  scope: Pick<SyncDestinationPinScope, "activityLog" | "correlationId">,
  undone: PullUndone,
): void {
  recordPinStop(scope, "join-undone", undefined, undone);
}

const NOT_STARTED: GitProcessResult = {
  exitCode: 128,
  signal: null,
  stdout: "",
  stderr: "",
  truncated: false,
};

function stopped(
  scope: SyncDestinationPinScope,
  stage: PinStopStage,
  error?: unknown,
): GitProcessResult {
  recordPinStop(scope, stage, error);
  return NOT_STARTED;
}

/** The remote's settings Git would apply, beside the ones the private remote sets itself. */
type RemoteSetting = readonly [key: string, value: string | undefined];

// The private remote sets its own address; refspecs, tag option and pruning come from the plan, and
// whether Git follows the remote's HEAD concerns the remote-tracking refs of the remote's own name.
const PLANNED_REMOTE_KEYS: ReadonlySet<string> = new Set([
  "url",
  "fetch",
  "tagopt",
  "prune",
  "prunetags",
  "followremotehead",
  "proxy",
  "proxyauthmethod",
]);
const REMOTE_KEY = /^[a-z][a-z0-9-]*$/u;
const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/gu;
const ESCAPED_MATCH = String.raw`\$&`;
const VARIABLE_NAME_END = "[^.]+$";

function remoteSetting([name, value]: ConfigEntry, prefix: string): RemoteSetting | undefined {
  const key = name.startsWith(prefix) ? name.slice(prefix.length) : "";
  if (!REMOTE_KEY.test(key) || (value !== undefined && UNSAFE_VALUE.test(value))) return undefined;
  return [key, value];
}

/** One `name` and `value` of `git config --null --get-regexp`; a key written without a value has none. */
type ConfigEntry = readonly [name: string, value: string | undefined];

function escapedPattern(text: string): string {
  return text.replaceAll(REGEXP_SPECIAL, ESCAPED_MATCH);
}

/** Every configuration entry whose name matches `pattern`, or none when the answer is not whole. */
async function configEntries(
  resolve: GitProcessRunner,
  pattern: string,
  options: GitProcessOptions,
): Promise<readonly ConfigEntry[] | undefined> {
  const result = await resolve(
    [...GIT_BASE_ARGS, "-C", options.cwd, "config", "--null", "--get-regexp", pattern],
    {
      cwd: options.cwd,
      expectedExitCodes: [0, 1],
      maxBytes: 65_536,
      timeoutMs: options.timeoutMs,
      abortSignal: options.abortSignal,
    },
  );
  if (result.truncated || result.timedOut === true || result.aborted === true) return undefined;
  if (result.exitCode === 1 && result.stdout === "") return [];
  if (result.exitCode !== 0 || !result.stdout.endsWith("\0")) return undefined;
  return result.stdout
    .slice(0, -1)
    .split("\0")
    .map((entry): ConfigEntry => {
      const separator = entry.indexOf("\n");
      return separator < 0
        ? [entry, undefined]
        : [entry.slice(0, separator), entry.slice(separator + 1)];
    });
}

/**
 * Every `remote.<alias>.<key>` setting the network run's Git reads, or none when one cannot be
 * read. A variable name never holds a dot, so the pattern ends the name there: the settings of
 * a remote whose name continues the alias with a dot (`origin.backup` beside `origin`) are not read.
 */
async function remoteSettings(
  scope: SyncDestinationPinScope,
  remoteAlias: string,
  options: GitProcessOptions,
): Promise<readonly RemoteSetting[] | undefined> {
  const prefix = `remote.${remoteAlias}.`;
  const pattern = `^${escapedPattern(prefix)}${VARIABLE_NAME_END}`;
  const entries = await configEntries(scope.resolve, pattern, options);
  if (entries === undefined) return undefined;
  const settings = entries.map((entry) => remoteSetting(entry, prefix));
  if (settings.includes(undefined)) return undefined;
  return settings.filter((setting): setting is RemoteSetting => setting !== undefined);
}

/** The address a fetch from this remote reaches now, as the network run's own Git reads it. */
async function effectiveAddress(
  scope: SyncDestinationPinScope,
  remoteAlias: string,
  options: GitProcessOptions,
): Promise<string | undefined> {
  const result = await scope.resolve(
    [...GIT_BASE_ARGS, "-C", options.cwd, "remote", "get-url", "--", remoteAlias],
    {
      cwd: options.cwd,
      maxBytes: 16_384,
      timeoutMs: options.timeoutMs,
      abortSignal: options.abortSignal,
    },
  );
  const address = result.stdout.replace(/\r?\n$/u, "");
  return result.exitCode === 0 && !result.truncated && address !== "" && !UNSAFE_VALUE.test(address)
    ? address
    : undefined;
}

// A configuration value or section name may not carry a line break or a NUL byte.
const UNSAFE_VALUE = /[\0\r\n]/u;

// A full ref name Git can be given as the one source of a pull: never a refspec with a destination
// (`:`), a forced (`+`) or negative (`^`) one, or a pattern.
const MERGE_REF = /^refs\/[^\s:*?[\\^~]+$/u;
const BRANCH_REFS = "refs/heads/";
const PULL_UPSTREAM_FORMAT =
  "--format=%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)";

/**
 * Reads, in one Git run, the upstream a pull of `branch` merges: its name, its remote and the
 * remote branch it names; none when it cannot be read whole.
 */
export async function readPullUpstream(
  resolve: GitProcessRunner,
  remoteAlias: string,
  branch: string,
  options: GitProcessOptions,
): Promise<PullUpstream | undefined> {
  const result = await resolve(
    [
      ...GIT_BASE_ARGS,
      "-C",
      options.cwd,
      "for-each-ref",
      PULL_UPSTREAM_FORMAT,
      `refs/heads/${branch}`,
    ],
    {
      cwd: options.cwd,
      maxBytes: 16_384,
      timeoutMs: options.timeoutMs,
      abortSignal: options.abortSignal,
    },
  );
  if (result.exitCode !== 0 || result.truncated) return undefined;
  // A branch with no commit yet, as in a clone of an empty repository, is no ref Git can list.
  if (result.stdout === "") return unbornPullUpstream(resolve, remoteAlias, branch, options);
  const [name = "", remote, ref, ...rest] = result.stdout.replace(/\r?\n$/u, "").split("\0");
  return ref === undefined || rest.length > 0 ? undefined : { name, remote, ref };
}

/** A full ref Git can be given by name as the one source of a pull. */
function isMergeRef(ref: string | undefined): ref is string {
  return ref !== undefined && MERGE_REF.test(ref) && !UNSAFE_VALUE.test(ref);
}

/**
 * The upstream a pull's card shows, from the upstream read while planning: the one the branch's
 * status names, on the remote the card names, merging a remote branch Git can be given by name.
 */
export function plannedUpstream(
  live: PullUpstream | undefined,
  shown: string | undefined,
  remoteAlias: string,
): ReviewedUpstream | undefined {
  if (
    live === undefined ||
    live.name !== shown ||
    live.remote !== remoteAlias ||
    !isMergeRef(live.ref)
  ) {
    return undefined;
  }
  return { name: live.name, ref: live.ref };
}

/**
 * Reads, right before Git runs, which remote branch the pull's branch tracks, and holds it to the
 * card's upstream: its name, its remote and the remote branch it names. Git is then given that ref
 * by name, so a `branch.<name>.merge` written after this read is never followed.
 */
async function pullMerge(
  pin: SyncDestinationPin,
  scope: SyncDestinationPinScope,
  branch: string,
  options: GitProcessOptions,
): Promise<PullMerge> {
  // A pull whose card showed no upstream has nothing to hold the branch to: it is never run.
  const reviewed = pin.upstream;
  if (reviewed === undefined) return undefined;
  const live = await readPullUpstream(scope.resolve, pin.remoteAlias, branch, options);
  if (live === undefined) return undefined;
  if (live.name !== reviewed.name || live.remote !== pin.remoteAlias || live.ref !== reviewed.ref) {
    return "changed";
  }
  return isMergeRef(reviewed.ref)
    ? { ref: reviewed.ref, tracking: trackingRef(reviewed.name) }
    : undefined;
}

/**
 * The upstream of a branch with no commit yet, read from its settings in one Git run. Only the
 * default refspec says which upstream name a remote branch has, so any other leaves it unread.
 */
async function unbornPullUpstream(
  resolve: GitProcessRunner,
  remoteAlias: string,
  branch: string,
  options: GitProcessOptions,
): Promise<PullUpstream | undefined> {
  const section = `branch.${branch}.`;
  const fetch = `remote.${remoteAlias}.fetch`;
  const pattern = `^(${escapedPattern(section)}(remote|merge)|${escapedPattern(fetch)})$`;
  const entries = await configEntries(resolve, pattern, options);
  if (entries === undefined) return undefined;
  const values = (name: string): readonly (string | undefined)[] =>
    entries.filter(([key]) => key === name).map(([, value]) => value);
  const refspecs = values(fetch);
  if (refspecs.length !== 1 || refspecs[0] !== `+refs/heads/*:refs/remotes/${remoteAlias}/*`) {
    return undefined;
  }
  const merges = values(`${section}merge`);
  const ref = merges.length === 1 ? merges[0] : undefined;
  const remote = values(`${section}remote`).at(-1);
  return { name: defaultUpstream(remoteAlias, ref), remote, ref };
}

/**
 * The upstream the default refspec gives a remote branch: `refs/heads/main` of `origin` is
 * `origin/main`; none (`""`) for anything else.
 */
function defaultUpstream(remoteAlias: string, merge: string | undefined): string {
  return merge?.startsWith(BRANCH_REFS) === true
    ? `${remoteAlias}/${merge.slice(BRANCH_REFS.length)}`
    : "";
}

const ESCAPED_BACKSLASH = String.raw`\\`;
const ESCAPED_QUOTE = String.raw`\"`;

function quoted(value: string): string {
  const escaped = value.replaceAll("\\", ESCAPED_BACKSLASH).replaceAll('"', ESCAPED_QUOTE);
  return `"${escaped}"`;
}

/** The private remote's name and the address placeholder only its own rewrite rule knows. */
interface PrivateRemote {
  readonly name: string;
  readonly placeholder: string;
}

function privateRemote(): PrivateRemote {
  const token = randomBytes(12).toString("hex");
  return { name: `keiko-sync-${token}`, placeholder: `keiko-sync-${token}:pinned` };
}

/**
 * A private remote reaching exactly `address` with the original remote's settings. Its URL is a
 * random placeholder that one rewrite rule maps to the address: Git rewrites a URL once, by the
 * longest matching rule, so no rule of the user's, written before or during the run, can match the
 * placeholder as long or redirect the address it yields.
 */
function pinConfiguration(
  remote: PrivateRemote,
  address: string,
  plan: FetchRefspecs,
  settings: readonly RemoteSetting[],
): string | undefined {
  const values = [...plan.refspecs, ...plan.pruning.map(([, value]) => value)];
  if (values.some((value) => UNSAFE_VALUE.test(value))) return undefined;
  const lines = [
    `[remote "${remote.name}"]`,
    `\turl = ${quoted(remote.placeholder)}`,
    ...plan.refspecs.map((refspec) => `\tfetch = ${quoted(refspec)}`),
    ...plan.pruning.map(([key, value]) => `\t${key} = ${quoted(value)}`),
    // Git follows a remote's HEAD under the remote's own name; the run records it for the original
    // remote itself (`followRemoteHead`), so the private remote follows nothing.
    '\tfollowremotehead = "never"',
    ...settings
      .filter(([key]) => !PLANNED_REMOTE_KEYS.has(key))
      .map(([key, value]) => (value === undefined ? `\t${key}` : `\t${key} = ${quoted(value)}`)),
    `[url ${quoted(address)}]`,
    `\tinsteadOf = ${quoted(remote.placeholder)}`,
  ];
  return `${lines.join("\n")}\n`;
}

async function writePinConfiguration(
  scope: SyncDestinationPinScope,
  directory: string,
  configuration: string,
): Promise<string | undefined> {
  const path = join(directory, "keiko-sync-pin.config");
  try {
    await writeFile(path, configuration, { flag: "wx", mode: 0o600 });
    return path;
  } catch (error) {
    recordPinStop(scope, "scratch-unavailable", error);
    return undefined;
  }
}

function pinScratch(scope: SyncDestinationPinScope): string | undefined {
  try {
    return makeTempDirectory("keiko-sync-pin-");
  } catch (error) {
    recordPinStop(scope, "scratch-unavailable", error);
    return undefined;
  }
}

async function removePinScratch(directory: string, scope: SyncDestinationPinScope): Promise<void> {
  try {
    await (scope.removeScratch ?? rm)(directory, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    recordPinStop(scope, "cleanup", error);
  }
}

/**
 * What the fetch names after the remote. A pull names the card's own branch too, so a remote that
 * deleted it (a merged and removed branch) fails the fetch instead of leaving a stale remote-tracking
 * ref that a join reads as "already up to date"; the remote's configured refspecs travel with it, so
 * every other branch is fetched as before.
 */
function pinnedRefspecs(target: PinnedTarget): readonly string[] {
  if (target.refspec !== undefined) return [target.refspec];
  if (target.merge === undefined || target.tracking === undefined) return [];
  return [...new Set([...target.plan.refspecs, `+${target.merge}:${target.tracking}`])];
}

function pinnedArgs(
  cwd: string,
  configuration: string,
  privateRemote: string,
  target: PinnedTarget,
): readonly string[] {
  return [
    ...GIT_BASE_ARGS,
    "-C",
    cwd,
    "-c",
    `include.path=${configuration}`,
    "fetch",
    ...target.plan.tags,
    ...(target.refspec === undefined && target.plan.pruneTrackingRefs === true
      ? ["--prune", "--no-prune-tags"]
      : []),
    "--",
    privateRemote,
    ...pinnedRefspecs(target),
  ];
}

/**
 * What the pinned run is handed: the remote's plan and settings, the reviewed address and the
 * remote branch a pull merges.
 */
interface PinnedTarget {
  readonly plan: FetchRefspecs;
  readonly settings: readonly RemoteSetting[];
  readonly address: string;
  /** The remote the card named, whose remote-tracking refs the run updates. */
  readonly alias: string;
  /** The remote branch a pull merges, as the card showed it; none for a fetch. */
  readonly merge: string | undefined;
  /** The remote-tracking ref the fetch updates for that branch, which the pull then joins. */
  readonly tracking?: string | undefined;
  /** How a pull joins the branch; a fast-forward when absent. */
  readonly strategy?: PullJoinStrategy | undefined;
  /** The one refspec a fetch is limited to; the remote's configured ones when absent. */
  readonly refspec?: string | undefined;
}

function pinTransport(
  options: GitProcessOptions,
  target: PinnedTarget,
  dispatchAlias: string,
): GitProcessOptions {
  return {
    ...options,
    transportTarget: { alias: target.alias, url: target.address, dispatchAlias },
  };
}

async function runPinned(
  runner: GitProcessRunner,
  scope: SyncDestinationPinScope,
  target: PinnedTarget,
  options: GitProcessOptions,
): Promise<GitProcessResult> {
  const remote = privateRemote();
  const configuration = pinConfiguration(remote, target.address, target.plan, target.settings);
  if (configuration === undefined) return stopped(scope, "plan-unavailable");
  const directory = pinScratch(scope);
  // `pinScratch` has recorded why it could not make the directory.
  if (directory === undefined) return NOT_STARTED;
  try {
    const path = await writePinConfiguration(scope, directory, configuration);
    // `writePinConfiguration` has recorded why it could not write the file.
    if (path === undefined) return NOT_STARTED;
    // Every refspec of the remote is fetched first, as a plain pull does, so the remote-tracking
    // branches move and pruning applies; a pull then joins the card's upstream from the local
    // remote-tracking branch the fetch updated, never from the remote again.
    lendTempDirectories([directory]);
    const transfer = pinTransport(options, target, remote.name);
    const fetched = await runner(pinnedArgs(options.cwd, path, remote.name, target), transfer);
    if (fetched.exitCode !== 0) return fetched;
    await followRemoteHead(runner, scope, { path, remote, target }, transfer);
    if (target.merge === undefined) return fetched;
    return await joinFetched(runner, scope, target, transfer);
  } finally {
    await removePinScratch(directory, scope);
  }
}

/** A pull's second step: the fetched remote-tracking branch joined into the checked-out branch. */
async function joinFetched(
  runner: GitProcessRunner,
  scope: SyncDestinationPinScope,
  target: PinnedTarget,
  options: GitProcessOptions,
): Promise<GitProcessResult> {
  if (target.tracking === undefined) return stopped(scope, "plan-unavailable");
  const joined = await integrateTracking(
    runner,
    target.strategy ?? "fast-forward",
    target.tracking,
    options,
    { witness: scope.joinWitness, read: scope.resolve },
  );
  if (joined.stderr.includes(IGNORED_FILE_IN_THE_WAY))
    recordPinStop(scope, "ignored-file-overwrite");
  // The read of the ignored files was not whole, so Git did not run: not a refusal by Git.
  if (ignoredFileCheckUnavailable(joined)) recordPinStop(scope, "ignored-file-check-unavailable");
  // HEAD left the reviewed branch after the fetch: nothing was joined, and the card is stale.
  if (headChangedBeforeJoin(joined)) recordPinStop(scope, "destination-changed");
  return joined;
}

/** One pinned run: its include file, its private remote and what it was handed. */
interface PinnedRun {
  readonly path: string;
  readonly remote: PrivateRemote;
  readonly target: PinnedTarget;
}

const REMOTE_HEAD_LINE = /^ref: refs\/heads\/(\S+)\tHEAD$/mu;

/** A local ref as it is now: the ref it names, `""` when it is a plain ref, or none when missing. */
async function localRef(
  scope: SyncDestinationPinScope,
  name: string,
  options: GitProcessOptions,
): Promise<string | undefined> {
  const result = await scope.resolve(
    [...GIT_BASE_ARGS, "-C", options.cwd, "for-each-ref", "--format=%(refname)%00%(symref)", name],
    localReadOptions(options),
  );
  const line = result.stdout.split("\n").find((entry) => entry.startsWith(`${name}\0`));
  return line?.slice(name.length + 1);
}

function localReadOptions(options: GitProcessOptions): GitProcessOptions {
  return {
    cwd: options.cwd,
    expectedExitCodes: [0, 1],
    maxBytes: 16_384,
    timeoutMs: options.timeoutMs,
    abortSignal: options.abortSignal,
  };
}

/**
 * Git (2.48 and later) records `refs/remotes/<remote>/HEAD` on a fetch, under the remote's own
 * name, as `remote.<name>.followRemoteHEAD` says: `create` (also when unset) and the `warn` forms
 * record a missing one, `always` also moves it, `never` leaves it alone. The private remote has
 * another name, so the run asks the reviewed address for its HEAD through the same include file and
 * records it the same way, naming only a remote-tracking branch that exists.
 */
async function followRemoteHead(
  runner: GitProcessRunner,
  scope: SyncDestinationPinScope,
  run: PinnedRun,
  options: GitProcessOptions,
): Promise<void> {
  const mode = followMode(run.target.settings);
  if (mode === "never") return;
  const head = `refs/remotes/${run.target.alias}/HEAD`;
  const current = await localRef(scope, head, options);
  if (current !== undefined && mode !== "always") return;
  const tracking = await remoteHeadTracking(runner, run, options);
  if (tracking === undefined || tracking === current) return;
  // Only a remote-tracking branch the fetch wrote is named, never one that is missing or symbolic.
  if ((await localRef(scope, tracking, options)) !== "") return;
  await scope.resolve(
    [...GIT_BASE_ARGS, "-C", options.cwd, "symbolic-ref", head, tracking],
    localReadOptions(options),
  );
}

/** The last `followRemoteHEAD` setting wins, as in Git; `create` when there is none. */
function followMode(settings: readonly RemoteSetting[]): string {
  let last: RemoteSetting | undefined;
  for (const setting of settings) if (setting[0] === "followremotehead") last = setting;
  return last?.[1] ?? "create";
}

/** The remote-tracking branch of the branch the reviewed address names as its HEAD. */
async function remoteHeadTracking(
  runner: GitProcessRunner,
  { path, remote, target }: PinnedRun,
  options: GitProcessOptions,
): Promise<string | undefined> {
  const listed = await runner(
    [
      ...GIT_BASE_ARGS,
      "-C",
      options.cwd,
      "-c",
      `include.path=${path}`,
      "ls-remote",
      "--symref",
      "--",
      remote.name,
      "HEAD",
    ],
    pinTransport(options, target, remote.name),
  );
  const branch = listed.exitCode === 0 ? REMOTE_HEAD_LINE.exec(listed.stdout)?.[1] : undefined;
  return branch === undefined ? undefined : `refs/remotes/${target.alias}/${branch}`;
}

/** The reviewed address as the card showed it: the same address, or it under the floor. */
function reviewedAddress(address: string, reviewed: string): boolean {
  return address === reviewed || redact(address) === reviewed;
}

/**
 * What the network run's Git would do now, read once: the target the pinned run is handed, the
 * destination or a pull's upstream changed since the card, or a plan that cannot be read.
 */
async function readPinnedTarget(
  pin: SyncDestinationPin,
  scope: SyncDestinationPinScope,
  args: readonly string[],
  options: GitProcessOptions,
): Promise<PinnedTarget | "changed" | undefined> {
  const plan = await readGitHubFetchRefspecs(scope.resolve, pin.remoteAlias, args, options);
  if (plan === undefined) return undefined;
  const address = await effectiveAddress(scope, pin.remoteAlias, options);
  if (address === undefined) return undefined;
  if (!reviewedAddress(address, pin.url)) return "changed";
  const settings = await remoteSettings(scope, pin.remoteAlias, options);
  if (settings === undefined) return undefined;
  const alias = pin.remoteAlias;
  if (plan.branch === undefined)
    return { plan, settings, address, alias, merge: undefined, refspec: pin.fetchRefspec };
  const merge = await pullMerge(pin, scope, plan.branch, options);
  if (merge === undefined || merge === "changed") return merge;
  return {
    plan,
    settings,
    address,
    alias,
    merge: merge.ref,
    tracking: merge.tracking,
    strategy: pin.pullStrategy,
  };
}

/** A fetch or pull bound to the remote and the address the person approved on its card. */
export function pinSyncDestination(
  pin: SyncDestinationPin,
  scope: SyncDestinationPinScope,
): PinnedSyncDestination {
  const stop = (): GitProcessResult => {
    pin.onChanged();
    return stopped(scope, "destination-changed");
  };
  return {
    admits: (remoteAlias, url) => remoteAlias === pin.remoteAlias && reviewedAddress(url, pin.url),
    stop,
    pullMerge: (branch, options) => pullMerge(pin, scope, branch, options),
    explicitRefspec: pin.fetchRefspec,
    pullStrategy: pin.pullStrategy,
    joinWitness: scope.joinWitness,
    wrap:
      (runner) =>
      async (args, options): Promise<GitProcessResult> => {
        const target = await readPinnedTarget(pin, scope, args, options);
        if (target === "changed") return stop();
        if (target === undefined) return stopped(scope, "plan-unavailable");
        return runPinned(runner, scope, target, options);
      },
  };
}
