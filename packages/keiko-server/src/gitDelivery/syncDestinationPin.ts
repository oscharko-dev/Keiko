// A Chat fetch or pull runs against the address the person approved on its card, never against a
// remote read again after that approval (#4617). The remote's configuration can change between the
// check that it still names the reviewed address and the moment Git contacts the network: a pull
// waits for the workspace write gate, Git waits for its credential helpers. The run therefore reads
// the remote's effective address once, compares it with the reviewed one, and hands Git a private
// remote pinned to exactly that address. The remote's own refspecs, tag option and pruning still
// apply, and a pull still merges its branch's configured upstream branch.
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
  /** The config-isolated local read of the remote's refspecs, tag option and pruning. */
  readonly read: GitProcessRunner;
  /** A local read with the network run's own configuration scope: the address Git would reach. */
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

/**
 * A private remote reaching exactly `address` with the original remote's refspecs and pruning; a
 * rewrite rule of the address to itself outranks every user rule that matches a shorter prefix.
 */
function pinConfiguration(
  privateRemote: string,
  address: string,
  plan: FetchRefspecs,
): string | undefined {
  const values = [...plan.refspecs, ...plan.pruning.map(([, value]) => value), plan.branch ?? ""];
  if (values.some((value) => UNSAFE_VALUE.test(value))) return undefined;
  const lines = [
    `[remote "${privateRemote}"]`,
    `\turl = ${quoted(address)}`,
    ...plan.refspecs.map((refspec) => `\tfetch = ${quoted(refspec)}`),
    ...plan.pruning.map(([key, value]) => `\t${key} = ${quoted(value)}`),
    `[url ${quoted(address)}]`,
    `\tinsteadOf = ${quoted(address)}`,
    ...(plan.branch === undefined
      ? []
      : [`[branch ${quoted(plan.branch)}]`, `\tremote = ${privateRemote}`]),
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

async function runPinned(
  runner: GitProcessRunner,
  scope: SyncDestinationPinScope,
  plan: FetchRefspecs,
  address: string,
  options: GitProcessOptions,
): Promise<GitProcessResult> {
  const privateRemote = `keiko-sync-${randomBytes(12).toString("hex")}`;
  const configuration = pinConfiguration(privateRemote, address, plan);
  if (configuration === undefined) return stopped(scope, "plan-unavailable");
  const directory = await pinScratch(scope);
  // `pinScratch` has recorded why it could not make the directory.
  if (directory === undefined) return NOT_STARTED;
  try {
    const path = await writePinConfiguration(scope, directory, configuration);
    // `writePinConfiguration` has recorded why it could not write the file.
    if (path === undefined) return NOT_STARTED;
    return await runner(pinnedArgs(options.cwd, path, privateRemote, plan), options);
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
        const plan = await readGitHubFetchRefspecs(scope.read, pin.remoteAlias, args, options);
        if (plan === undefined) return stopped(scope, "plan-unavailable");
        const address = await effectiveAddress(scope, pin.remoteAlias, options);
        if (address === undefined) return stopped(scope, "plan-unavailable");
        if (!reviewedAddress(address, pin.url)) return stop();
        return runPinned(runner, scope, plan, address, options);
      },
  };
}
