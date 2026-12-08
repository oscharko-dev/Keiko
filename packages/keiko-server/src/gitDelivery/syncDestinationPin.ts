// A Chat fetch or pull runs against the address the person approved on its card, never against a
// remote read again after that approval (#4617). The remote's configuration can change between the
// check that it still names the reviewed address and the moment Git contacts the network: a pull
// waits for the workspace write gate, Git waits for its credential helpers. The run therefore reads
// the remote's effective address once, compares it with the reviewed one, and hands Git a private
// remote pinned to exactly that address. Every other setting of the remote carries over to the
// private one (its refspecs, tag option and pruning, and its transport: proxy, upload-pack command,
// helper, partial-clone filter, server options), and a pull merges exactly the upstream branch its
// card showed, named to Git.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
import { redact } from "@oscharko-dev/keiko-security";
import {
  ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
  thrownActivityFields,
} from "../activity-line-fields.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { readGitHubFetchRefspecs, type FetchRefspecs } from "./githubFetchRefspecs.js";

/** The remote and the one fetch address a fetch or pull card showed the person. */
export interface SyncDestinationPin {
  readonly remoteAlias: string;
  /** The address as the card read it, under the credential floor. */
  readonly url: string;
  /**
   * The upstream the card showed (`origin/main`): a pull merges exactly that remote branch, named
   * to Git, and stops when the branch tracks another one by the time it runs.
   */
  readonly upstream?: string | undefined;
  /** Told when the remote no longer reaches that address: the run stops before the network. */
  readonly onChanged: () => void;
}

/** What a pinned run reads the checkout with and where it reports why it stopped. */
export interface SyncDestinationPinScope {
  /**
   * A local read with the network run's own configuration scope, the person's own Git
   * configuration included: the address Git would reach and every setting of the remote.
   */
  readonly resolve: GitProcessRunner;
  readonly removeScratch?: typeof rm | undefined;
  readonly activityLog: ServerLogSink;
  readonly correlationId: string | undefined;
}

export interface PinnedSyncDestination {
  /** Whether a fetch from `url` through `remoteAlias` is the one the person approved. */
  readonly admits: (remoteAlias: string, url: string) => boolean;
  /** Stops a run whose transport would reach another address than the reviewed one. */
  readonly stop: () => GitProcessResult;
  /** Runs `runner`'s fetch or pull against the reviewed address only. */
  readonly wrap: (runner: GitProcessRunner) => GitProcessRunner;
}

const PIN_STOP_ERROR = {
  "plan-unavailable": "unavailable",
  "destination-changed": "target-mutated",
  "scratch-unavailable": "write-failed",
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
      values: ["plan-unavailable", "destination-changed", "scratch-unavailable", "cleanup"],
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

function recordPinStop(scope: SyncDestinationPinScope, stage: PinStopStage, error?: unknown): void {
  scope.activityLog.write(
    activityLogEvent(
      PIN_STOPPED,
      {
        level: "warn",
        correlationId: correlationIdOrUnknown(scope.correlationId),
        errorKind: PIN_STOP_ERROR[stage],
      },
      { stage, ...thrownActivityFields(error) },
    ),
  );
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
  scope: SyncDestinationPinScope,
  pattern: string,
  options: GitProcessOptions,
): Promise<readonly ConfigEntry[] | undefined> {
  const result = await scope.resolve(
    [...GIT_BASE_ARGS, "-C", options.cwd, "config", "--null", "--get-regexp", pattern],
    {
      cwd: options.cwd,
      expectedExitCodes: [0, 1],
      maxBytes: 65_536,
      timeoutMs: Math.min(options.timeoutMs, 5_000),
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
 * carried. A variable name never holds a dot, so the pattern ends the name there: the settings of
 * a remote whose name continues the alias with a dot (`origin.backup` beside `origin`) are not read.
 */
async function remoteSettings(
  scope: SyncDestinationPinScope,
  remoteAlias: string,
  options: GitProcessOptions,
): Promise<readonly RemoteSetting[] | undefined> {
  const prefix = `remote.${remoteAlias}.`;
  const pattern = `^${escapedPattern(prefix)}${VARIABLE_NAME_END}`;
  const entries = await configEntries(scope, pattern, options);
  if (entries === undefined) return undefined;
  const settings = entries.map((entry) => remoteSetting(entry, prefix));
  if (settings.includes(undefined)) return undefined;
  return settings.filter(
    (setting): setting is RemoteSetting =>
      setting !== undefined && !PLANNED_REMOTE_KEYS.has(setting[0]),
  );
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
      timeoutMs: Math.min(options.timeoutMs, 5_000),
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

/** The remote branch a pull merges: the card's, the branch tracking another one now, or unread. */
type PullMerge = { readonly ref: string } | "changed" | undefined;

/**
 * Reads, right before Git runs, which remote branch the pull's branch tracks. Git is then given
 * that ref by name, so a `branch.<name>.merge` written after this read is never followed.
 */
async function pullMerge(
  pin: SyncDestinationPin,
  scope: SyncDestinationPinScope,
  branch: string,
  options: GitProcessOptions,
): Promise<PullMerge> {
  const result = await scope.resolve(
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
      timeoutMs: Math.min(options.timeoutMs, 5_000),
      abortSignal: options.abortSignal,
    },
  );
  if (result.exitCode !== 0 || result.truncated) return undefined;
  // A branch with no commit yet, as in a clone of an empty repository, is no ref Git can list.
  if (result.stdout === "") return unbornPullMerge(pin, scope, branch, options);
  const [upstream, remote, ref, ...rest] = result.stdout.replace(/\r?\n$/u, "").split("\0");
  if (ref === undefined || rest.length > 0) return undefined;
  if (upstream !== pin.upstream || remote !== pin.remoteAlias) return "changed";
  return mergeRef(ref);
}

function mergeRef(ref: string | undefined): PullMerge {
  return ref !== undefined && MERGE_REF.test(ref) && !UNSAFE_VALUE.test(ref) ? { ref } : undefined;
}

/**
 * The upstream of a branch with no commit yet, read from its settings in one Git run. Only the
 * default refspec says which remote branch the card's upstream names, so any other stops the run.
 */
async function unbornPullMerge(
  pin: SyncDestinationPin,
  scope: SyncDestinationPinScope,
  branch: string,
  options: GitProcessOptions,
): Promise<PullMerge> {
  const section = `branch.${branch}.`;
  const fetch = `remote.${pin.remoteAlias}.fetch`;
  const pattern = `^(${escapedPattern(section)}(remote|merge)|${escapedPattern(fetch)})$`;
  const entries = await configEntries(scope, pattern, options);
  if (entries === undefined) return undefined;
  const values = (name: string): readonly (string | undefined)[] =>
    entries.filter(([key]) => key === name).map(([, value]) => value);
  const refspecs = values(fetch);
  if (refspecs.length !== 1 || refspecs[0] !== `+refs/heads/*:refs/remotes/${pin.remoteAlias}/*`) {
    return undefined;
  }
  const [merge, ...more] = values(`${section}merge`);
  const remote = values(`${section}remote`).at(-1);
  const upstream = defaultUpstream(pin.remoteAlias, merge);
  if (more.length > 0 || remote !== pin.remoteAlias || upstream !== pin.upstream) return "changed";
  return mergeRef(merge);
}

/**
 * The upstream the default refspec gives a remote branch: `refs/heads/main` of `origin` is
 * `origin/main`.
 */
function defaultUpstream(remoteAlias: string, merge: string | undefined): string | null {
  return merge?.startsWith(BRANCH_REFS) === true
    ? `${remoteAlias}/${merge.slice(BRANCH_REFS.length)}`
    : null;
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
    ...settings.map(([key, value]) =>
      value === undefined ? `\t${key}` : `\t${key} = ${quoted(value)}`,
    ),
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

async function pinScratch(scope: SyncDestinationPinScope): Promise<string | undefined> {
  try {
    return await mkdtemp(join(tmpdir(), "keiko-sync-pin-"));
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

function pinnedArgs(
  cwd: string,
  configuration: string,
  privateRemote: string,
  target: PinnedTarget,
): readonly string[] {
  const command = target.merge === undefined ? ["fetch"] : ["pull", "--ff-only", "--no-edit"];
  return [
    ...GIT_BASE_ARGS,
    "-C",
    cwd,
    "-c",
    `include.path=${configuration}`,
    ...command,
    ...target.plan.tags,
    "--",
    privateRemote,
    ...(target.merge === undefined ? [] : [target.merge]),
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
  /** The remote branch a pull merges, as the card showed it; none for a fetch. */
  readonly merge: string | undefined;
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
  const directory = await pinScratch(scope);
  // `pinScratch` has recorded why it could not make the directory.
  if (directory === undefined) return NOT_STARTED;
  try {
    const path = await writePinConfiguration(scope, directory, configuration);
    // `writePinConfiguration` has recorded why it could not write the file.
    if (path === undefined) return NOT_STARTED;
    // A pull names the remote branch it merges, which limits its own fetch to that branch. Every
    // refspec of the remote is fetched first, as a plain pull does, so the other remote-tracking
    // branches move and pruning applies; then the pull merges the card's upstream by name.
    const fetch = { ...target, merge: undefined };
    const fetched = await runner(pinnedArgs(options.cwd, path, remote.name, fetch), options);
    if (target.merge === undefined || fetched.exitCode !== 0) return fetched;
    return await runner(pinnedArgs(options.cwd, path, remote.name, target), options);
  } finally {
    await removePinScratch(directory, scope);
  }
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
  if (plan.branch === undefined) return { plan, settings, address, merge: undefined };
  const merge = await pullMerge(pin, scope, plan.branch, options);
  if (merge === undefined || merge === "changed") return merge;
  return { plan, settings, address, merge: merge.ref };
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
