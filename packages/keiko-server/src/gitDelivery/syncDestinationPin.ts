// A Chat fetch or pull runs against the address the person approved on its card, never against a
// remote read again after that approval (#4617). The remote's configuration can change between the
// check that it still names the reviewed address and the moment Git contacts the network: a pull
// waits for the workspace write gate, Git waits for its credential helpers. The run therefore reads
// the remote's effective address once, compares it with the reviewed one, and hands Git a private
// remote pinned to exactly that address. Every other setting of the remote carries over to the
// private one (its refspecs, tag option and pruning, and its transport: proxy, upload-pack command,
// helper, partial-clone filter, server options), and a pull still merges its branch's configured
// upstream branch.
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

function remoteSetting(entry: string, prefix: string): RemoteSetting | undefined {
  const separator = entry.indexOf("\n");
  const name = separator < 0 ? entry : entry.slice(0, separator);
  const key = name.startsWith(prefix) ? name.slice(prefix.length) : "";
  const value = separator < 0 ? undefined : entry.slice(separator + 1);
  if (!REMOTE_KEY.test(key) || (value !== undefined && UNSAFE_VALUE.test(value))) return undefined;
  return [key, value];
}

/** Every `remote.<alias>.*` setting the network run's Git reads, or none when one cannot be carried. */
async function remoteSettings(
  scope: SyncDestinationPinScope,
  remoteAlias: string,
  options: GitProcessOptions,
): Promise<readonly RemoteSetting[] | undefined> {
  const prefix = `remote.${remoteAlias}.`;
  const result = await scope.resolve(
    [
      ...GIT_BASE_ARGS,
      "-C",
      options.cwd,
      "config",
      "--null",
      "--get-regexp",
      `^${prefix.replaceAll(REGEXP_SPECIAL, ESCAPED_MATCH)}`,
    ],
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
  const settings = result.stdout
    .slice(0, -1)
    .split("\0")
    .map((entry) => remoteSetting(entry, prefix));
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
  const values = [...plan.refspecs, ...plan.pruning.map(([, value]) => value), plan.branch ?? ""];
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
    ...(plan.branch === undefined
      ? []
      : [`[branch ${quoted(plan.branch)}]`, `\tremote = ${remote.name}`]),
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
  plan: FetchRefspecs,
): readonly string[] {
  const command = plan.branch === undefined ? ["fetch"] : ["pull", "--ff-only", "--no-edit"];
  return [
    ...GIT_BASE_ARGS,
    "-C",
    cwd,
    "-c",
    `include.path=${configuration}`,
    ...command,
    ...plan.tags,
    "--",
    privateRemote,
  ];
}

/** What the pinned run is handed: the remote's plan and settings, and the reviewed address. */
interface PinnedTarget {
  readonly plan: FetchRefspecs;
  readonly settings: readonly RemoteSetting[];
  readonly address: string;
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
    return await runner(pinnedArgs(options.cwd, path, remote.name, target.plan), options);
  } finally {
    await removePinScratch(directory, scope);
  }
}

/** The reviewed address as the card showed it: the same address, or it under the floor. */
function reviewedAddress(address: string, reviewed: string): boolean {
  return address === reviewed || redact(address) === reviewed;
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
        const plan = await readGitHubFetchRefspecs(scope.resolve, pin.remoteAlias, args, options);
        if (plan === undefined) return stopped(scope, "plan-unavailable");
        const address = await effectiveAddress(scope, pin.remoteAlias, options);
        if (address === undefined) return stopped(scope, "plan-unavailable");
        if (!reviewedAddress(address, pin.url)) return stop();
        const settings = await remoteSettings(scope, pin.remoteAlias, options);
        if (settings === undefined) return stopped(scope, "plan-unavailable");
        return runPinned(runner, scope, { plan, settings, address }, options);
      },
  };
}
