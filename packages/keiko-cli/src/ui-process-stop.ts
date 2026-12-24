import { currentProcessId } from "@oscharko-dev/keiko-security/process-scope";
// Shared UI-process teardown for `keiko stop`/`restart`, unhealthy `keiko start`, and
// `keiko uninstall --force`. POSIX still delivers SIGTERM cross-process. Windows does not:
// libuv maps any non-zero signal onto TerminateProcess, so the in-process drain in
// `waitForShutdown` never runs (issue #3351). The graceful channel on every platform is
// therefore a pid-bound `<stateDir>/ui.shutdown` sentinel the child already polls; POSIX
// additionally sends SIGTERM. Escalation reuses `nodeWindowsTreeKill` (ADR-0006 D5) rather
// than a second taskkill wrapper, and runs that tree kill TO COMPLETION before SIGKILL.

import { join } from "node:path";
import type {
  WindowsTreeKillDisposition,
  WindowsTreeKillResult,
} from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  emitSecurityLogEvent,
  securityErrorKind,
  type SecurityLogSink,
} from "@oscharko-dev/keiko-security";
import { loadTools } from "./lazy-modules.js";
import { liveProcessHasLaunchId, type LiveLaunchIdentityReaders } from "./ui-process-identity.js";
import { clearShutdownRequest, readPidRecord, writeShutdownRequest } from "./state-paths.js";
import { launchWitnessAddress, launchWitnessHeld } from "./ui-launch-witness.js";
import { nativeUiGenerationOwned, nativeUiGenerationReaped } from "./native-ui-reap.js";
import { emitNativeUiOwnership } from "./lifecycle-native-activity.js";

export type WindowsTreeKill = (pid: number, processEnv: NodeJS.ProcessEnv) => WindowsTreeKillResult;

const GRACEFUL_POLL_MS = 500;
const FORCED_POLL_MS = 100;
const FORCED_WAIT_MS = 2_000;
// A server that acknowledged the shutdown request removes `ui.pid` and exits; on a slow host the
// process can outlive the graceful window and the identity check, which needs that record, then
// fails for a process that is already leaving. The recheck is a fixed poll count so it is
// independent of the wall clock; it never widens the graceful bound.
const EXIT_RECHECK_POLLS = 20;
const UI_PID_FILE = "ui.pid";

const STOP_REQUESTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.lifecycle.stop-requested",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "ui-process-stop.emitStopRequested",
  fields: {
    channel: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["shutdown-request", "sigterm"],
    },
  },
  causal: "none",
  lifecycle: "start",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["ui-process-stop"],
  proofIds: ["cli.lifecycle.stop-requested.channel"],
  releaseImpact: "patch",
});

const STOP_ESCALATED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.lifecycle.stop-escalated",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "ui-process-stop.escalateForcedStop",
  fields: {
    windowsTreeKill: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "succeeded",
        "failed",
        "unknown",
        "budget-exhausted",
        "blocked-untrusted-system-root",
        "refused-self-pid",
        "root-not-found",
        "not-attempted",
      ],
    },
    // What proved that the process id still names this Keiko before it was ended.
    identitySource: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["launch-witness", "process-query"],
    },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["ui-process-stop-escalation"],
  proofIds: ["cli.lifecycle.stop-escalated.disposition"],
  releaseImpact: "patch",
});

const STOP_EXITED_UNVERIFIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.lifecycle.stop-exited-unverified",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "ui-process-stop.emitStopExitedUnverified",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["exited-during-verification"],
    },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["ui-process-stop"],
  proofIds: ["cli.lifecycle.stop-exited-unverified.outcome"],
  releaseImpact: "patch",
});

const STOP_REQUEST_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.lifecycle.stop-request-failed",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "ui-process-stop.emitStopRequestFailed",
  fields: {
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["ui-process-stop-request"],
  proofIds: ["cli.lifecycle.stop-request-failed.kind"],
  releaseImpact: "patch",
});

const STOP_ESCALATION_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.lifecycle.stop-escalation-failed",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "ui-process-stop.emitStopEscalationFailed",
  fields: {
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["ui-process-stop-escalation"],
  proofIds: ["cli.lifecycle.stop-escalation-failed.kind"],
  releaseImpact: "patch",
});

export interface TerminateUiProcessInput {
  readonly pid: number;
  readonly stateDir: string;
  readonly stopTimeoutMs: number;
  readonly platform: NodeJS.Platform;
  readonly sleep: (ms: number) => Promise<void>;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly killProcess: (pid: number, signal?: NodeJS.Signals | 0) => void;
  readonly killWindowsTree?: WindowsTreeKill | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly securityLogSink?: SecurityLogSink | undefined;
  readonly escalate: boolean;
  readonly onEscalate?: (() => void) | undefined;
  readonly currentPid?: number | undefined;
  readonly parentPid?: number | undefined;
  readonly launchId?: string | undefined;
  readonly verifyLaunchIdentity?: ((pid: number, launchId: string) => boolean) | undefined;
  /** Windows: whether this launch still holds its own named pipe (ui-launch-witness.ts). */
  readonly launchWitnessHeld?: ((address: string) => Promise<boolean>) | undefined;
  readonly readProcessEnviron?: LiveLaunchIdentityReaders["readEnviron"];
  readonly readProcessCommandLine?: LiveLaunchIdentityReaders["readCommandLine"];
}

export interface TerminateUiProcessResult {
  readonly confirmed: boolean;
  readonly escalated: boolean;
}

export async function pollUntilDead(
  pid: number,
  isProcessAlive: (pid: number) => boolean,
  sleep: (ms: number) => Promise<void>,
  budgetMs: number,
  intervalMs: number,
  confirmAfterTimeout = false,
): Promise<boolean> {
  const start = performance.now();
  // One poll per call instead of an await inside a loop: the same order of checks, the same budget.
  const poll = async (): Promise<boolean> => {
    if (performance.now() - start > budgetMs)
      return confirmAfterTimeout ? !isProcessAlive(pid) : false;
    if (!isProcessAlive(pid)) return true;
    await sleep(intervalMs);
    return poll();
  };
  return poll();
}

export async function terminateUiProcess(
  input: TerminateUiProcessInput,
): Promise<TerminateUiProcessResult> {
  const record = readPidRecord(join(input.stateDir, UI_PID_FILE));
  if (record?.nativeAppRuntime && record.pid === input.pid) {
    if (!nativeUiGenerationOwned(input.stateDir, record)) {
      emitNativeUiOwnership(input.securityLogSink, "cleanup", "held");
      return { confirmed: false, escalated: false };
    }
    const result = await terminateTrackedUiProcess({
      ...input,
      isProcessAlive: (pid: number): boolean =>
        input.isProcessAlive(pid) || !nativeUiGenerationReaped(input.stateDir, record),
    });
    emitNativeUiOwnership(input.securityLogSink, "cleanup", result.confirmed ? "reaped" : "held");
    return result;
  }
  return terminateTrackedUiProcess(input);
}

async function terminateTrackedUiProcess(
  input: TerminateUiProcessInput,
): Promise<TerminateUiProcessResult> {
  if (isForbiddenTarget(input)) {
    emitStopRequestFailed(input, "refused-self-pid");
    return { confirmed: false, escalated: false };
  }
  const windowsChannelReady = requestGracefulStop(input);
  const skipWait = input.platform === "win32" && !windowsChannelReady && input.escalate;
  if (!skipWait && (await diedDuringGrace(input))) {
    return confirmedWithoutEscalation(input.stateDir);
  }
  if (!input.isProcessAlive(input.pid)) {
    return confirmedWithoutEscalation(input.stateDir);
  }
  if (!input.escalate) {
    return finishWithoutEscalation(input);
  }
  const identitySource = await proveTargetIdentity(input);
  if (identitySource === undefined) {
    // Never kill an unverified pid; but one that is exiting is a finished stop, not a failure.
    if (await exitedWhileUnverified(input)) {
      emitStopExitedUnverified(input);
      return confirmedWithoutEscalation(input.stateDir);
    }
    emitStopRequestFailed(input, "unverified-pid");
    return { confirmed: false, escalated: false };
  }
  return forceStopAfterGrace(input, identitySource);
}

type TargetIdentitySource = "launch-witness" | "process-query";

// The witness first: it needs no program, so it also answers where PowerShell is refused or slow.
async function proveTargetIdentity(
  input: TerminateUiProcessInput,
): Promise<TargetIdentitySource | undefined> {
  const launchId = trackedLaunchId(input);
  if (launchId === undefined) return undefined;
  const held = input.launchWitnessHeld ?? launchWitnessHeld;
  if (input.platform === "win32" && (await held(launchWitnessAddress(input.pid, launchId))))
    return "launch-witness";
  return verifyLiveLaunchId(input, launchId) ? "process-query" : undefined;
}

async function exitedWhileUnverified(input: TerminateUiProcessInput): Promise<boolean> {
  const recheck = async (remaining: number): Promise<boolean> => {
    if (!input.isProcessAlive(input.pid)) return true;
    if (remaining === 0) return false;
    await input.sleep(FORCED_POLL_MS);
    return recheck(remaining - 1);
  };
  return recheck(EXIT_RECHECK_POLLS);
}

function emitStopExitedUnverified(input: TerminateUiProcessInput): void {
  emitSecurityLogEvent(
    input.securityLogSink,
    activityLogEvent(
      STOP_EXITED_UNVERIFIED_OPERATION,
      { level: "info" },
      { outcome: "exited-during-verification" },
    ),
  );
}

function diedDuringGrace(input: TerminateUiProcessInput): Promise<boolean> {
  return pollUntilDead(
    input.pid,
    input.isProcessAlive,
    input.sleep,
    input.stopTimeoutMs,
    GRACEFUL_POLL_MS,
    true,
  );
}

function confirmedWithoutEscalation(stateDir: string): TerminateUiProcessResult {
  clearShutdownRequest(stateDir);
  return { confirmed: true, escalated: false };
}

function finishWithoutEscalation(input: TerminateUiProcessInput): TerminateUiProcessResult {
  const confirmed = !input.isProcessAlive(input.pid);
  if (confirmed) clearShutdownRequest(input.stateDir);
  return { confirmed, escalated: false };
}

function requestGracefulStop(input: TerminateUiProcessInput): boolean {
  const written = tryWriteShutdownRequest(input);
  if (!written && input.platform === "win32") return false;
  if (input.platform === "win32") {
    emitStopRequested(input, "shutdown-request");
    return true;
  }
  return requestPosixGracefulStop(input, written);
}

function requestPosixGracefulStop(input: TerminateUiProcessInput, written: boolean): boolean {
  if (!targetIdentityVerified(input)) {
    if (written) emitStopRequested(input, "shutdown-request");
    return written;
  }
  if (!signalPosixTerm(input)) return written;
  emitStopRequested(input, "sigterm");
  return true;
}

function emitStopRequested(
  input: TerminateUiProcessInput,
  channel: "shutdown-request" | "sigterm",
): void {
  emitSecurityLogEvent(
    input.securityLogSink,
    activityLogEvent(STOP_REQUESTED_OPERATION, { level: "info" }, { channel }),
  );
}

function signalPosixTerm(input: TerminateUiProcessInput): boolean {
  try {
    input.killProcess(input.pid, "SIGTERM");
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") return true;
    emitStopRequestFailed(input, securityErrorKind(error));
    return false;
  }
}

function tryWriteShutdownRequest(input: TerminateUiProcessInput): boolean {
  try {
    writeShutdownRequest(input.stateDir, input.pid, resolveLaunchId(input));
    return true;
  } catch (error) {
    emitStopRequestFailed(input, securityErrorKind(error));
    return false;
  }
}

async function forceStopAfterGrace(
  input: TerminateUiProcessInput,
  identitySource: TargetIdentitySource,
): Promise<TerminateUiProcessResult> {
  input.onEscalate?.();
  await escalateForcedStop(input, identitySource);
  const confirmed = await pollUntilDead(
    input.pid,
    input.isProcessAlive,
    input.sleep,
    FORCED_WAIT_MS,
    FORCED_POLL_MS,
    true,
  );
  if (confirmed) clearShutdownRequest(input.stateDir);
  return { confirmed, escalated: true };
}

async function escalateForcedStop(
  input: TerminateUiProcessInput,
  identitySource: TargetIdentitySource,
): Promise<void> {
  const windowsTreeKill =
    input.platform === "win32" ? await runWindowsTreeKill(input) : "not-attempted";
  if (shouldSignalAfterTreeKill(windowsTreeKill)) {
    signalForcedKill(input);
  }
  emitSecurityLogEvent(
    input.securityLogSink,
    activityLogEvent(
      STOP_ESCALATED_OPERATION,
      { level: "info" },
      { windowsTreeKill, identitySource },
    ),
  );
}

function shouldSignalAfterTreeKill(result: WindowsTreeKillDisposition): boolean {
  return result !== "succeeded" && result !== "refused-self-pid" && result !== "root-not-found";
}

function signalForcedKill(input: TerminateUiProcessInput): void {
  try {
    input.killProcess(input.pid, "SIGKILL");
  } catch (error) {
    if (errorCode(error) === "ESRCH") return;
    emitStopEscalationFailed(input, securityErrorKind(error));
  }
}

async function runWindowsTreeKill(
  input: TerminateUiProcessInput,
): Promise<WindowsTreeKillDisposition> {
  try {
    const kill = await resolveWindowsTreeKill(input.killWindowsTree);
    return kill(input.pid, input.processEnv ?? process.env);
  } catch (error) {
    emitStopEscalationFailed(input, securityErrorKind(error));
    return "failed";
  }
}

async function resolveWindowsTreeKill(
  injected: WindowsTreeKill | undefined,
): Promise<WindowsTreeKill> {
  if (injected !== undefined) return injected;
  const tools = await loadTools();
  return tools.nodeWindowsTreeKill;
}

function isForbiddenTarget(input: TerminateUiProcessInput): boolean {
  const currentPid = input.currentPid ?? currentProcessId();
  const parentPid = input.parentPid ?? process.ppid;
  return input.pid === currentPid || input.pid === parentPid;
}

function trackedLaunchId(input: TerminateUiProcessInput): string | undefined {
  const record = readPidRecord(join(input.stateDir, UI_PID_FILE));
  return record?.pid === input.pid ? (input.launchId ?? record.launchId) : undefined;
}

function targetIdentityVerified(input: TerminateUiProcessInput): boolean {
  const launchId = trackedLaunchId(input);
  return launchId !== undefined && verifyLiveLaunchId(input, launchId);
}

function verifyLiveLaunchId(input: TerminateUiProcessInput, launchId: string): boolean {
  if (input.verifyLaunchIdentity !== undefined) {
    return input.verifyLaunchIdentity(input.pid, launchId);
  }
  return liveProcessHasLaunchId(input.pid, launchId, {
    platform: input.platform,
    securityLogSink: input.securityLogSink,
    ...(input.readProcessEnviron === undefined ? {} : { readEnviron: input.readProcessEnviron }),
    ...(input.readProcessCommandLine === undefined
      ? {}
      : { readCommandLine: input.readProcessCommandLine }),
  });
}

function resolveLaunchId(input: TerminateUiProcessInput): string | undefined {
  if (input.launchId !== undefined) return input.launchId;
  return readPidRecord(join(input.stateDir, UI_PID_FILE))?.launchId;
}

function emitStopRequestFailed(input: TerminateUiProcessInput, errorKind: string): void {
  const activityErrorKind =
    errorKind === "refused-self-pid" || errorKind === "unverified-pid"
      ? "unsafe-target"
      : "unavailable";
  emitSecurityLogEvent(
    input.securityLogSink,
    activityLogEvent(
      STOP_REQUEST_FAILED_OPERATION,
      { level: "warn", errorKind: activityErrorKind },
      { failureKind: errorKind },
    ),
  );
}

function emitStopEscalationFailed(input: TerminateUiProcessInput, errorKind: string): void {
  emitSecurityLogEvent(
    input.securityLogSink,
    activityLogEvent(
      STOP_ESCALATION_FAILED_OPERATION,
      { level: "warn", errorKind: "unavailable" },
      { failureKind: errorKind },
    ),
  );
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
}
