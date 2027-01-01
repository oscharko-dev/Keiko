import { mkdirSync, rmSync } from "node:fs";
import { Buffer } from "node:buffer";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { get as httpGet } from "node:http";
import { homedir as defaultHomedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { recheckShortcutLocation, shortcutUiDataDir } from "./launcher-location.js";
import { fileURLToPath } from "node:url";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import { isProcessAlive } from "@oscharko-dev/keiko-security/process-scope";
import {
  resolveWindowsUrlOpener,
  BROWSER_HANDOFF_DIRECTORY_NAME,
  BrowserOpenerError,
  startBrowserOpener,
  browserOpenerExitFailure,
  deliverBrowserHandoff,
  resolveMacUrlOpener,
  securityErrorKind,
  bindSecurityLogCorrelation,
  unwiredSecurityLogSink,
  type SecurityLogSink,
} from "@oscharko-dev/keiko-security";
import {
  isActivityLogReadinessSnapshot,
  isCredentialCustodyState,
  type CredentialCustodyState,
  type ActivityLogReadinessSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
// From the contracts leaf, NOT keiko-server or the keiko-sdk fat barrel: pulling the server
// module graph in eagerly here cost every `keiko` invocation ~410ms of ESM loading
// (GEN-PERF-CLI-001). Lifecycle needs the loopback endpoint constants plus the launcher half of
// the ADR-0141 app-session pairing hand-off (#2478); the claim-minting keiko-server import stays
// dynamic inside the `--open` path.
import {
  CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_STDIN_CHANNEL,
  acceptedCodingAppSessionLauncherSecret,
  encodeCodingAppSessionPairingFragment,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { KEIKO_PRODUCT_VERSION as SDK_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import {
  type PreferredInstallLayout,
  resolveLaunchInstallLayout,
  installLayoutOverrideEvidence,
  writeInstallLayoutOverrideEvidence,
  writeInstallLayoutOverrideEvidenceWithFactory,
} from "./install-layout.js";
import { unsupportedNodeNotice } from "./node-support.js";
import { LauncherError } from "./launcher-platforms.js";
import { resolveLoopbackEndpoint } from "./loopback-endpoint.js";
import { emitBrowserHandoff } from "./lifecycle-browser-activity.js";
import { adoptProvisionedConfig, provisionedConfigMessage } from "./provisioned-config.js";
import {
  STOP_SUPERSEDED_EXIT_CODE,
  checkStopFence,
  clearLaunchOrder,
  parseLaunchOrder,
  recordLaunchOrder,
} from "./launch-order.js";
import {
  emitLifecycleHealth,
  emitLifecycleStatus,
  type LifecycleHealthOutcome,
  type StartSigns,
} from "./lifecycle-health-activity.js";
import { emitNativeUiOwnership } from "./lifecycle-native-activity.js";
import { writeLauncherSecretFile, type LauncherSecretFile } from "./launcher-handoff-file.js";
import {
  nativeUiGenerationReaped,
  nativeUiGenerationOwned,
  nativeUiAttemptSettled,
  nativeUiLaunchIdUnused,
} from "./native-ui-reap.js";
import { withUiLifecycleGuard } from "./ui-lifecycle-guard.js";
import {
  resolveManagedNativeUiRuntime,
  startNativeUiProcess,
  type NativeUiRuntime,
  type NativeUiLaunch,
  NativeUiAdmissionError,
} from "./native-ui-runtime.js";
import { isKeikoUiLaunchId } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import type { CliIo } from "./runner.js";
import {
  createCliSecurityLogSink,
  createIndependentCliControlLogSink,
  createShortcutControlLogSink,
  emitCliWindowsSystemFailure,
  type CliSecurityLogSinkFactory,
} from "./security-log.js";
import {
  KEIKO_UI_LAUNCH_ID_ENV,
  UI_LAUNCH_ID_FLAG,
  UI_LAUNCH_ORDER_FILE,
  readPidRecord,
  readUiLifecycleTracking,
  writePendingUiLaunch,
  removePendingUiLaunch,
  removeStaleShutdownRequest,
  clearOpenPrograms,
  readOpenPrograms,
  removePidFileIfMatches,
  assertStartFolders,
  placementRefusalReason,
  resolveContainedStateDir,
  writeExclusivePidFile,
  writeBrowserOpenRequest,
  type PidRecord,
  defaultUiDataDir,
} from "./state-paths.js";
import {
  defaultReadProcessCommandLine,
  liveIdentityTextHasLaunchId,
  liveProcessHasLaunchId,
} from "./ui-process-identity.js";
import {
  finishedOrSwitched,
  LEFT_RUNNING_EXIT_CODE,
  NOTHING_LAUNCHED_EXIT_CODE,
  PACKAGE_ACTIVATION_ENV,
  preparedUpdateFor,
  type LifecycleResult,
} from "./prepared-update.js";
import { launchWitnessAddress, launchWitnessHeld } from "./ui-launch-witness.js";
import { terminateUiProcess, type WindowsTreeKill } from "./ui-process-stop.js";
import { visibleWindowsHelperSpawnOptions } from "./windows-helper-start.js";
import { LAUNCH_FAILURE_NOTE_ENV, type LaunchFailureReason } from "./launch-failure-note.js";
import {
  readUiStartupSign,
  uiStartupProgressPath,
  UI_STARTUP_PROGRESS_INTERVAL_MS,
  UI_STARTUP_MAX_HORIZON_MS,
  type UiStartupProgressFailureRecorder,
  type UiStartupSign,
} from "./ui-startup-progress.js";
import {
  blockedStartFolder,
  blockedStartFolderSentence,
  type BlockedStartFolder,
} from "./start-folder-check.js";
import { uiStartRefusalSentence, type UiStartRefusal } from "./ui-start-refusal.js";

type LifecycleCommand = "start" | "stop" | "status" | "restart";
type SpawnFn = (command: string, args: readonly string[], opts: SpawnOptions) => ChildProcess;
type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
type HealthProbeFn = (url: string, timeoutMs?: number) => Promise<HealthProbeResult>;
type SleepFn = (ms: number) => Promise<void>;
type ProcessKiller = (pid: number, signal?: NodeJS.Signals | 0) => void;
/**
 * `handoffDirectory`, given with a pairing URL, is where the real opener writes a one-shot page when
 * the platform needs one (ADR-0141, `deliverBrowserHandoff`); an injected opener may ignore it.
 */
type BrowserOpener = (url: string, handoffDirectory?: string) => void | Promise<void>;
type PortAvailabilityFn = (host: string, port: number) => Promise<boolean>;
type LifecycleFlag =
  | "--port"
  | "--host"
  | "--state-dir"
  | "--start-timeout"
  | "--stop-timeout"
  | "--provisioned-config"
  | "--launch-order"
  | "--unless-launched-after";
type LifecycleFlagSetter = (raw: RawLifecycleOptions, value: string) => void;

const KEIKO_PROCESS_TITLE = "Keiko";
const PORTABLE_RECOVERED_LAUNCH_ENV = "KEIKO_PORTABLE_RECOVERED_LAUNCH";
const LIFECYCLE_FLAG_SETTERS: Readonly<Record<LifecycleFlag, LifecycleFlagSetter>> = {
  "--port": (raw, value) => {
    raw.portRaw = value;
  },
  "--host": (raw, value) => {
    raw.hostRaw = value;
  },
  "--state-dir": (raw, value) => {
    raw.stateDirRaw = value;
  },
  "--start-timeout": (raw, value) => {
    raw.startTimeoutRaw = value;
  },
  "--stop-timeout": (raw, value) => {
    raw.stopTimeoutRaw = value;
  },
  "--provisioned-config": (raw, value) => {
    raw.provisionedConfigRaw = value;
  },
  "--launch-order": (raw, value) => {
    raw.launchOrderRaw = value;
  },
  "--unless-launched-after": (raw, value) => {
    raw.unlessLaunchedAfterRaw = value;
  },
};

function decodeRecoveredLaunch(encoded: string): unknown {
  if (encoded.length < 1 || encoded.length > 4096 || !/^[A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new TypeError("invalid recovered launch identity");
  }
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded)
    throw new TypeError("invalid recovered launch identity");
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

function recoveredLaunchId(encoded: string | undefined): string {
  if (encoded === undefined) return randomBytes(16).toString("hex");
  const decoded = decodeRecoveredLaunch(encoded);
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new TypeError("invalid recovered launch identity");
  }
  const launchId = (decoded as Record<string, unknown>).launchId;
  if (!isKeikoUiLaunchId(launchId)) {
    throw new TypeError("invalid recovered launch identity");
  }
  return launchId;
}

function launchIdForStart(env: EnvSource, io: CliIo): string | undefined {
  try {
    return recoveredLaunchId(env[PORTABLE_RECOVERED_LAUNCH_ENV]);
  } catch {
    io.err("keiko start: recovered portable launch identity is invalid.\n");
    return undefined;
  }
}

const USAGE = `Usage:
  keiko start [--port PORT] [--host 127.0.0.1|localhost] [--state-dir PATH] [--open|--no-open]
              [--provisioned-config PATH] [--launch-order MS]
  keiko stop [--state-dir PATH] [--unless-launched-after MS]
  keiko restart [--port PORT] [--host 127.0.0.1|localhost] [--state-dir PATH] [--open|--no-open]
              [--provisioned-config PATH] [--launch-order MS]
  keiko status [--port PORT] [--host 127.0.0.1|localhost] [--state-dir PATH]

Manages the local Keiko UI process. Runtime state is written to .keiko/ by default.
Start and restart open an authenticated browser session by default; --no-open opts out.
--provisioned-config adopts an administrator's keiko.config.json as the gateway configuration
whenever that file is new or changed; it replaces the current configuration as a whole.
--launch-order records when a folder launcher's start began (whole milliseconds; any other start is
ordered by the time it began); stop --unless-launched-after leaves Keiko open, with exit code 3,
when a start recorded a later order.
`;

interface LifecycleOptions {
  readonly port: number;
  readonly host: string;
  readonly stateDir: string;
  readonly startTimeoutMs: number;
  readonly stopTimeoutMs: number;
  readonly openBrowser: boolean;
  /** Absolute path of an administrator-provisioned gateway configuration to adopt at start. */
  readonly provisionedConfig?: string | undefined;
  /** When the folder launcher's start began to take its lock (launch-order.ts). */
  readonly launchOrder?: number | undefined;
  /** A stop leaves Keiko open when a start with a later order opened it (launch-order.ts). */
  readonly unlessLaunchedAfter?: number | undefined;
}

interface RawLifecycleOptions {
  portRaw?: string | undefined;
  hostRaw?: string | undefined;
  stateDirRaw?: string | undefined;
  startTimeoutRaw?: string | undefined;
  stopTimeoutRaw?: string | undefined;
  openBrowser?: boolean | undefined;
  provisionedConfigRaw?: string | undefined;
  launchOrderRaw?: string | undefined;
  unlessLaunchedAfterRaw?: string | undefined;
}

export interface LifecycleCliDeps {
  /** Tries whether the folders of a failed start take a write; a test names the answer. */
  readonly blockedStartFolder?:
    ((folders: readonly string[]) => BlockedStartFolder | undefined) | undefined;
  /** The running Node.js version; injected only by tests. */
  readonly nodeVersion?: string | undefined;
  readonly nativeUiRuntime?: NativeUiRuntime | undefined;
  readonly cwd?: string | undefined;
  readonly shortcutArgs?: readonly string[] | undefined;
  readonly homedir?: (() => string) | undefined;
  readonly spawnFn?: SpawnFn | undefined;
  readonly fetchImpl?: FetchFn | undefined;
  readonly sleep?: SleepFn | undefined;
  readonly isProcessAlive?: ((pid: number) => boolean) | undefined;
  readonly killProcess?: ProcessKiller | undefined;
  readonly isPortAvailable?: PortAvailabilityFn | undefined;
  readonly openExternal?: BrowserOpener | undefined;
  readonly platform?: (() => NodeJS.Platform) | undefined;
  readonly killWindowsTree?: WindowsTreeKill | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly securityLogSink?: SecurityLogSink | undefined;
  readonly securityLogSinkFactory?: CliSecurityLogSinkFactory | undefined;
  /** Settles the deferred status log before the lifecycle guard releases the state directory. */
  readonly settleStatusEvidence?: (() => Promise<boolean>) | undefined;
  readonly verifyLaunchIdentity?: ((pid: number, launchId: string) => boolean) | undefined;
  readonly launchWitnessHeld?: ((address: string) => Promise<boolean>) | undefined;
  /** Test seam: the process command line the tracked UI's own endpoint is read from. */
  readonly readCommandLine?: ((pid: number) => string | undefined) | undefined;
  /** Test seam: the starting UI process's sign of life (ui-startup-progress.ts). */
  readonly readStartupSign?: StartupSignReader | undefined;
  /** Receives the closed reason of a start that ends non-zero (portable launch, #4358). */
  readonly recordFailure?: ((reason: LaunchFailureReason) => void) | undefined;
  /** A start that ends although its UI lives and was left running. */
  readonly noteLeftRunning?: (() => void) | undefined;
}

interface LifecycleRuntimeDeps {
  readonly checkShortcutFolders?: (() => boolean) | undefined;
  readonly nodeVersion?: string | undefined;
  readonly nativeUiRuntime?: NativeUiRuntime | undefined;
  readonly home: string;
  readonly correlationId: string;
  readonly spawnFn: SpawnFn;
  readonly healthProbe: HealthProbeFn;
  readonly sleep: SleepFn;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly killProcess: ProcessKiller;
  readonly isPortAvailable: PortAvailabilityFn;
  readonly openExternal: BrowserOpener;
  readonly platform: NodeJS.Platform;
  readonly killWindowsTree?: WindowsTreeKill | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly securityLogSink?: SecurityLogSink | undefined;
  readonly settleStatusEvidence?: (() => Promise<boolean>) | undefined;
  readonly verifyLaunchIdentity?: ((pid: number, launchId: string) => boolean) | undefined;
  readonly launchWitnessHeld?: ((address: string) => Promise<boolean>) | undefined;
  readonly readCommandLine?: ((pid: number) => string | undefined) | undefined;
  readonly readStartupSign?: StartupSignReader | undefined;
  readonly recordFailure?: ((reason: LaunchFailureReason) => void) | undefined;
  /** A start that ends although its UI lives and was left running. */
  readonly noteLeftRunning?: (() => void) | undefined;
}

/** A start that ends non-zero: the closed reason is recorded for the caller, the exit code is 1. */
function startFailed(
  deps: Pick<LifecycleRuntimeDeps, "recordFailure">,
  reason: LaunchFailureReason,
): number {
  deps.recordFailure?.(reason);
  return 1;
}

/** A stop that failed during a start (a stale tracked UI that did not stop): its own exit code. */
function stopFailed(deps: Pick<LifecycleRuntimeDeps, "recordFailure">, code: number): number {
  deps.recordFailure?.("stop-failed");
  return code;
}

interface HealthProbeResult {
  readonly reachable: boolean;
  readonly version: string | undefined;
  readonly launchId?: string | undefined;
  // The server's diagnostic readiness (#3532), when the health body carried a valid block.
  readonly diagnostics?: ActivityLogReadinessSnapshot | undefined;
  // How the server keeps its credential vaults on Windows (#4358); a closed value or nothing.
  readonly credentialCustody?: CredentialCustodyState | undefined;
}

const HEALTH_PROBE_TIMEOUT_MS = 1_000;
const HEALTH_RESPONSE_MAX_BYTES = 64 * 1024;
// A tracked Keiko whose process is alive and whose launch identity is verified is busy, not stale,
// when its health does not answer: a second start asks again a bounded number of times and never
// stops it for being slow (#4504). Ten probes of two seconds with a second between them bound the
// wait to about half a minute.
const BUSY_HEALTH_RETRIES = 10;
const BUSY_HEALTH_PROBE_TIMEOUT_MS = 2_000;
const BUSY_HEALTH_RETRY_DELAY_MS = 1_000;

function staleProcessReason(health: HealthProbeResult): string {
  if (!health.reachable) return "health check is unreachable";
  if (health.version === undefined) return "health check did not return the current Keiko version";
  return `running version ${health.version} differs from installed version ${SDK_VERSION}`;
}

function readFlagValue(args: readonly string[], index: number): string | null {
  const value = args[index + 1];
  return value === undefined || value.startsWith("--") ? null : value;
}

function parsePositiveSeconds(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const milliseconds = Number(raw) * 1000;
  return Number.isSafeInteger(milliseconds) ? milliseconds : null;
}

function optionOrEnv(
  value: string | undefined,
  envValue: string | undefined,
  fallback: string,
): string {
  return value ?? envValue ?? fallback;
}

function isLifecycleFlag(arg: string): arg is LifecycleFlag {
  return Object.hasOwn(LIFECYCLE_FLAG_SETTERS, arg);
}

// What the command line asked for: its options, the usage text, or nothing usable.
type CollectedArgs =
  | { readonly kind: "raw"; readonly raw: RawLifecycleOptions }
  | { readonly kind: "help" }
  | { readonly kind: "usage" };

const USAGE_REQUESTED = { kind: "help" } as const;
const USAGE_ERROR = { kind: "usage" } as const;

function collectLifecycleOptions(args: readonly string[]): CollectedArgs {
  const raw: RawLifecycleOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) return USAGE_ERROR;
    if (arg === "--help" || arg === "-h") {
      return USAGE_REQUESTED;
    }
    if (arg === "--open" || arg === "--no-open") {
      raw.openBrowser = arg === "--open";
      continue;
    }
    if (!isLifecycleFlag(arg)) return USAGE_ERROR;
    const value = readFlagValue(args, i);
    if (value === null) return USAGE_ERROR;
    LIFECYCLE_FLAG_SETTERS[arg](raw, value);
    i += 1;
  }
  return { kind: "raw", raw };
}

// An order flag that is given must be whole milliseconds; an absent one stays absent.
function orderOption(raw: string | undefined): number | undefined | null {
  return raw === undefined ? undefined : parseLaunchOrder(raw);
}

function orderOptions(
  raw: RawLifecycleOptions,
): Pick<LifecycleOptions, "launchOrder" | "unlessLaunchedAfter"> | null {
  const launchOrder = orderOption(raw.launchOrderRaw);
  const unlessLaunchedAfter = orderOption(raw.unlessLaunchedAfterRaw);
  if (launchOrder === null || unlessLaunchedAfter === null) return null;
  return {
    ...(launchOrder === undefined ? {} : { launchOrder }),
    ...(unlessLaunchedAfter === undefined ? {} : { unlessLaunchedAfter }),
  };
}

function buildLifecycleOptions(
  raw: RawLifecycleOptions,
  cwd: string,
  env: EnvSource,
  home: string,
): LifecycleOptions | null {
  const endpoint = resolveLoopbackEndpoint({ host: raw.hostRaw, port: raw.portRaw }, env);
  const startTimeoutMs = parsePositiveSeconds(
    optionOrEnv(
      raw.startTimeoutRaw,
      env.KEIKO_START_TIMEOUT_SECS,
      String(DEFAULT_START_WINDOW_MS / 1_000),
    ),
  );
  const stopTimeoutMs = parsePositiveSeconds(
    optionOrEnv(raw.stopTimeoutRaw, env.KEIKO_STOP_TIMEOUT_SECS, "10"),
  );
  const orders = orderOptions(raw);
  if (endpoint === null || startTimeoutMs === null || stopTimeoutMs === null || orders === null) {
    return null;
  }
  // #KEIKO-0330: route KEIKO_STATE_DIR / --state-dir through the same home-containment
  // guard `keiko launcher` enforces. An env-planted or CLI-injected value that resolves
  // outside the user's home throws `STATE_DIR_ESCAPE`, caught in `runLifecycleCli`.
  return {
    port: endpoint.port,
    host: endpoint.host,
    stateDir: resolveContainedStateDir(cwd, env, home, raw.stateDirRaw),
    startTimeoutMs,
    stopTimeoutMs,
    openBrowser: raw.openBrowser !== false,
    ...(raw.provisionedConfigRaw === undefined
      ? {}
      : { provisionedConfig: resolve(cwd, raw.provisionedConfigRaw) }),
    ...orders,
  };
}

function parseLifecycleArgs(
  args: readonly string[],
  cwd: string,
  env: EnvSource,
  home: string,
): Exclude<ParseOutcome, { readonly kind: "refuse" }> {
  const collected = collectLifecycleOptions(args);
  if (collected.kind === "help") return USAGE_REQUESTED;
  if (collected.kind === "usage") return USAGE_ERROR;
  const options = buildLifecycleOptions(collected.raw, cwd, env, home);
  return options === null ? USAGE_ERROR : { kind: "options", value: options };
}

function pidFile(options: LifecycleOptions): string {
  return join(options.stateDir, "ui.pid");
}

// Where the UI process's evidence lives. The detached UI child no longer persists its raw
// stdout/stderr (#3532): every diagnostic it produces is a body-free Activity Log line, so the
// operator is pointed at the Activity Log and the support commands that read it.
function activityLogDirectory(options: LifecycleOptions): string {
  return join(options.stateDir, "logs");
}

function activityLogHint(options: LifecycleOptions): string {
  return `Activity Log: ${activityLogDirectory(options)} (read it with \`keiko support export\` and \`keiko support analyze\`)`;
}

function healthUrl(options: LifecycleOptions): string {
  return `${lifecycleBaseUrl(options)}/api/health`;
}

function lifecycleBaseUrl(options: LifecycleOptions): string {
  return `http://${options.host}:${String(options.port)}`;
}

function healthVersion(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const version = (payload as { readonly version?: unknown }).version;
  return typeof version === "string" ? version : undefined;
}

// The `diagnostics` block is untrusted input like the rest of the body: admitted only when it
// passes the closed contract guard, otherwise reported as unknown.
function healthDiagnostics(payload: unknown): ActivityLogReadinessSnapshot | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const diagnostics = (payload as { readonly diagnostics?: unknown }).diagnostics;
  return isActivityLogReadinessSnapshot(diagnostics) ? diagnostics : undefined;
}

// Untrusted like the rest of the body: only one of the closed states is admitted.
function healthCredentialCustody(payload: unknown): CredentialCustodyState | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const custody = (payload as { readonly credentialCustody?: unknown }).credentialCustody;
  return isCredentialCustodyState(custody) ? custody : undefined;
}

function healthResult(statusCode: number | undefined, body: string): HealthProbeResult {
  if (statusCode === undefined || statusCode < 200 || statusCode >= 300) {
    return { reachable: false, version: undefined };
  }
  try {
    const payload = JSON.parse(body) as unknown;
    const launchId: unknown =
      typeof payload === "object" && payload !== null
        ? Reflect.get(payload, "launchId")
        : undefined;
    return {
      reachable: true,
      version: healthVersion(payload),
      diagnostics: healthDiagnostics(payload),
      credentialCustody: healthCredentialCustody(payload),
      ...(isKeikoUiLaunchId(launchId) ? { launchId } : {}),
    };
  } catch {
    return { reachable: true, version: undefined };
  }
}

function defaultHealthProbe(
  url: string,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<HealthProbeResult> {
  return new Promise((resolveProbe) => {
    const request = httpGet(url, { signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > HEALTH_RESPONSE_MAX_BYTES) {
          response.destroy();
          resolveProbe({ reachable: true, version: undefined });
          return;
        }
        chunks.push(chunk);
      });
      response.once("end", () => {
        resolveProbe(healthResult(response.statusCode, Buffer.concat(chunks).toString("utf8")));
      });
      response.once("error", () => {
        resolveProbe({ reachable: false, version: undefined });
      });
    });
    request.once("error", () => {
      resolveProbe({ reachable: false, version: undefined });
    });
  });
}

async function fetchHealthProbe(
  url: string,
  fetchImpl: FetchFn,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<HealthProbeResult> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    return healthResult(response.status, await response.text());
  } catch {
    return { reachable: false, version: undefined };
  }
}

// KEIKO-0886 follow-up (#2906 round 3, comment 3865273699): the descriptor-safe pid-file
// invariant (O_NOFOLLOW+O_NONBLOCK at open, then fstat-verified regular-single-link-file before
// trusting the content — full rationale in state-paths.ts's doc comment on `readPidFile`) used
// to be duplicated here as a private `readPid`, while `state-paths.ts::readPidFile` — reached by
// `classifyPid`, and therefore by `keiko uninstall --force` and `keiko repair` too — still
// followed plain `existsSync`/`readFileSync`. A symlinked `ui.pid` could steer THOSE commands at
// an unrelated process even though `start`/`stop`/`status`/`restart` here were already hardened.
// `readPid` is gone; every reader in this file and every other consumer now goes through the
// ONE shared `readPidFile`. The write path uses `writeExclusivePidFile` from the same module
// (`ui.pid` here, `ui.shutdown` from `terminateUiProcess`) so both pid-shaped artifacts share
// the O_NOFOLLOW / regular-single-link exclusive-create guards.

function defaultIsProcessAlive(pid: number): boolean {
  return isProcessAlive(pid);
}

// ESRCH-safe kill. `process.kill` throws ESRCH when the target has already exited; for a stop/cleanup
// kill that is the intended end state, not a failure. Swallowing it prevents `keiko start` from
// crashing with an opaque `Error: kill ESRCH` when the UI child exits on its own before the SIGTERM
// lands (observed on Windows: the crash masked the real "UI did not become healthy" report).
export const safeKillProcess: ProcessKiller = (pid, signal) => {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH") {
      return;
    }
    throw error;
  }
};

function defaultIsPortAvailable(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolveAvailable) => {
    const server = createNetServer();
    let settled = false;
    const settle = (available: boolean): void => {
      if (settled) return;
      settled = true;
      server.removeAllListeners("error");
      server.removeAllListeners("listening");
      if (server.listening) {
        server.close(() => {
          resolveAvailable(available);
        });
        return;
      }
      resolveAvailable(available);
    };
    server.once("error", () => {
      settle(false);
    });
    server.once("listening", () => {
      settle(true);
    });
    server.listen(port, host);
  });
}

function runningPidRecord(
  options: LifecycleOptions,
  isAlive: (pid: number) => boolean,
  sink?: SecurityLogSink,
): ReturnType<typeof readPidRecord> {
  const path = pidFile(options);
  const record = trackedUiRecord(options, path, sink);
  if (record === undefined) return undefined;
  if (!isAlive(record.pid)) {
    if (record.nativeAppRuntime && !nativeUiGenerationReaped(options.stateDir, record))
      return record;
    rmSync(path, { force: true });
    if (record.nativeAppRuntime) emitNativeUiOwnership(sink, "cleanup", "reaped");
    return undefined;
  }
  return record;
}

class UiLifecycleTrackingError extends Error {
  constructor(options?: ErrorOptions) {
    super("UI lifecycle tracking remains uncertain", options);
    this.name = "UiLifecycleTrackingError";
  }
}

function lifecycleTracking(path: string): ReturnType<typeof readUiLifecycleTracking> {
  try {
    return readUiLifecycleTracking(path);
  } catch (error) {
    throw new UiLifecycleTrackingError({ cause: error });
  }
}

function trackedUiRecord(
  options: LifecycleOptions,
  path: string,
  sink?: SecurityLogSink,
): PidRecord | undefined {
  const tracking = lifecycleTracking(path);
  if (tracking.kind === "process") return tracking.record;
  if (tracking.kind === "absent") return undefined;
  if (tracking.kind === "empty") {
    rmSync(path, { force: true });
    return undefined;
  }
  if (tracking.kind === "starting" && nativeUiAttemptSettled(options.stateDir, tracking.launchId)) {
    removePendingUiLaunch(path, tracking.launchId);
    emitNativeUiOwnership(sink, "cleanup", "acknowledged");
    return undefined;
  }
  throw new UiLifecycleTrackingError();
}

// #2478 (ADR-0141 W1.5): `keiko start` is the trusted launcher of the UI process. It provisions a
// process-scoped pairing secret to the spawned BFF over its standard input, or an owner-only file
// the BFF reads once and removes — never its environment, never a URL (#4673) — and, unless
// `--no-open`, hands the browser one single-use, freshness-bounded pairing attestation, which never
// enters an opener's arguments (`deliverBrowserHandoff`). An operator-provisioned secret in the
// caller's environment is respected so external supervision setups keep working; it is still passed
// on the same way.
function resolveLauncherPairingSecret(env: EnvSource): string {
  // The same acceptance the BFF applies on every channel, so it never verifies a different value.
  return (
    acceptedCodingAppSessionLauncherSecret(env[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]) ??
    randomBytes(32).toString("hex")
  );
}

// Dynamic import: the claim construction stays single-source in keiko-server without re-introducing
// the eager server module graph into every `keiko` invocation (GEN-PERF-CLI-001).
async function pairedOpenUrl(baseUrl: string, pairingSecret: string): Promise<string> {
  const { mintLauncherPairingAttestation } = await import("@oscharko-dev/keiko-server");
  const attestation = mintLauncherPairingAttestation({
    secret: pairingSecret,
    requestId: `req_launcher-${randomUUID()}`,
    issuedAtMs: Date.now(),
  });
  return `${baseUrl}/${encodeCodingAppSessionPairingFragment(attestation)}`;
}

function childEnv(env: EnvSource): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!Object.hasOwn(env, key) && value !== undefined) {
      next[key] = value;
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      next[key] = value;
    }
  }
  return next;
}

// How long `keiko start` waits for the platform opener to report its result.
const EXTERNAL_OPENER_RESULT_TIMEOUT_MS = 5_000;

/**
 * Resolve the platform opener for an external URL without routing it through a shell parser.
 * `cmd /c start` percent-expands its argument, which corrupts a percent-encoded pairing fragment
 * (#2478), and an argument list is readable by every process of the user (ADR-0141), so on macOS and
 * Windows a fixed program reads the URL from standard input. Both openers carry their own result
 * window; the Windows one is wide (#4358): the
 * inbox PowerShell host may need far longer to start than `Start-Process` needs to run, and the two
 * are bounded separately by the shared owner in keiko-security.
 */
export function resolveExternalOpener(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: EnvSource = process.env,
): {
  readonly command: string;
  readonly args: readonly string[];
  /** Written to the opener's standard input, then closed: the macOS and Windows openers read it. */
  readonly stdin?: string;
  readonly timeoutMs?: number;
  /** The exit status that means "opened"; 0 where the opener names none. */
  readonly successStatus?: number;
} {
  if (platform === "darwin") return resolveMacUrlOpener(url);
  if (platform === "win32") return resolveWindowsUrlOpener(url, env);
  return { command: "xdg-open", args: [url] };
}

const BROWSER_OPENER_ENVIRONMENT = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
  "WINDIR",
  "TEMP",
  "TMP",
  "LOCALAPPDATA",
  "APPDATA",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_DATA_DIRS",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CONFIG_DIRS",
  "XDG_CURRENT_DESKTOP",
  "DESKTOP_SESSION",
  "KDE_FULL_SESSION",
  "BROWSER",
  "LANG",
  "LC_ALL",
] as const;

/**
 * Waits for the opener's result. With `endOnTimeout` an opener that ran out of time is ended, so
 * none is left behind in a running Keiko. `xdg-open` is not: it may be the browser it started.
 */
function waitForExternalOpener(
  child: ChildProcess,
  timeoutMs: number,
  endOnTimeout: boolean,
  successStatus: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onError = (error: NodeJS.ErrnoException): void => {
      finish(new BrowserOpenerError("not-started", error));
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (code === successStatus) finish();
      else finish(new BrowserOpenerError(browserOpenerExitFailure(code, signal)));
    };
    const timer = setTimeout(() => {
      // Decided before the child is ended, and an error of that is not the opener's answer.
      finish(new BrowserOpenerError("timeout"));
      child.on("error", () => undefined);
      if (endOnTimeout) child.kill();
    }, timeoutMs);
    child.once("error", onError);
    child.once("close", onClose);
    child.once("spawn", () => {
      child.unref();
    });
  });
}

/**
 * How the platform opener is started. On Windows it starts through the shared visible-helper start,
 * attached with a hidden window: a detached PowerShell host owns no console, exited 0 and opened no
 * browser on the Windows guest (#4358). The opener is bounded and awaited, so it never needed to
 * outlive `keiko start`; every other platform keeps the detached start. An opener that reads its URL
 * from standard input gets a pipe there and nothing else.
 */
function browserOpenerSpawnOptions(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  readsStdin: boolean,
): SpawnOptions {
  const base: SpawnOptions =
    platform === "win32"
      ? visibleWindowsHelperSpawnOptions(env)
      : { detached: true, stdio: "ignore", env };
  return readsStdin ? { ...base, stdio: ["pipe", "ignore", "ignore"] } : base;
}

/** Hands `input` to the opener's standard input and closes it. */
function writeOpenerInput(child: ChildProcess, input: string | undefined): void {
  if (input === undefined) return;
  // Without a free file descriptor Node gives the child no streams at all, against its own types, and
  // reports the failed start through the child's error event.
  const stdin = child.stdin as ChildProcess["stdin"] | undefined;
  // An opener that exits before reading reports its own failure through its exit code.
  stdin?.on("error", () => undefined);
  stdin?.end(input);
}

export async function defaultOpenExternal(
  url: string,
  platform: NodeJS.Platform,
  env: EnvSource,
  handoffDirectory?: string,
  securityLogSink?: SecurityLogSink,
): Promise<void> {
  const { buildSandboxEnv } = await import("@oscharko-dev/keiko-tools");
  const openerEnv = buildSandboxEnv(env, BROWSER_OPENER_ENVIRONMENT);
  const open = async (target: string): Promise<void> => {
    const opener = resolveExternalOpener(target, platform, env);
    const child = startBrowserOpener(() =>
      spawn(
        opener.command,
        [...opener.args],
        browserOpenerSpawnOptions(platform, openerEnv, opener.stdin !== undefined),
      ),
    );
    // Listening comes first: a failed start is reported right after `spawn` returned.
    const answered = waitForExternalOpener(
      child,
      opener.timeoutMs ?? EXTERNAL_OPENER_RESULT_TIMEOUT_MS,
      opener.timeoutMs !== undefined,
      opener.successStatus ?? 0,
    );
    writeOpenerInput(child, opener.stdin);
    await answered;
  };
  // A pairing URL never goes into an opener's argument list: what the opener gets instead is
  // decided in one place, `deliverBrowserHandoff` (ADR-0141).
  if (handoffDirectory === undefined) await open(url);
  else {
    await deliverBrowserHandoff(handoffDirectory, url, open, {
      platform,
      securityLogSink: securityLogSink ?? unwiredSecurityLogSink(),
    });
  }
}

async function maybeOpenBrowser(
  options: LifecycleOptions,
  io: CliIo,
  openExternal: BrowserOpener,
  securityLogSink: SecurityLogSink | undefined,
  pairingSecret?: string,
): Promise<void> {
  if (!options.openBrowser) {
    emitBrowserHandoff(securityLogSink, { outcome: "headless", attestationProvided: false });
    return;
  }
  await performBrowserHandoff(
    lifecycleBaseUrl(options),
    io,
    openExternal,
    securityLogSink,
    pairingSecret === undefined
      ? undefined
      : { secret: pairingSecret, handoffDirectory: browserHandoffDirectory(options.stateDir) },
  );
}

/** Where the one-shot browser handoff pages live: Keiko's own state, which no run can read. */
export function browserHandoffDirectory(stateDir: string): string {
  return join(stateDir, BROWSER_HANDOFF_DIRECTORY_NAME);
}

interface BrowserHandoffPairing {
  readonly secret: string;
  readonly handoffDirectory: string;
}

/** A timeout leaves open whether the window appears, so it is not called a failure to the person. */
function browserNotOpenedMessage(baseUrl: string, error: unknown): string {
  return error instanceof BrowserOpenerError && error.failure === "timeout"
    ? `keiko start: the browser did not confirm in time that it opened Keiko. Its window may still appear; if it does not, open ${baseUrl} yourself.\n`
    : `keiko start: failed to open ${baseUrl} in the default browser.\n`;
}

export async function performBrowserHandoff(
  baseUrl: string,
  io: CliIo,
  openExternal: BrowserOpener,
  securityLogSink: SecurityLogSink | undefined,
  pairing?: BrowserHandoffPairing,
): Promise<void> {
  try {
    if (pairing === undefined) await openExternal(baseUrl);
    else await openExternal(await pairedOpenUrl(baseUrl, pairing.secret), pairing.handoffDirectory);
    emitBrowserHandoff(securityLogSink, {
      outcome: "requested",
      attestationProvided: pairing !== undefined,
    });
  } catch (error) {
    emitBrowserHandoff(securityLogSink, {
      outcome: "failed",
      attestationProvided: pairing !== undefined,
      error,
    });
    emitCliWindowsSystemFailure(error, securityLogSink, "start-open-browser");
    io.err(browserNotOpenedMessage(baseUrl, error));
  }
}

async function reportHealthyStart(
  options: LifecycleOptions,
  io: CliIo,
  pid: number,
  openExternal: BrowserOpener,
  securityLogSink: SecurityLogSink | undefined,
  pairingSecret: string,
): Promise<number> {
  io.out(`Keiko UI running on ${lifecycleBaseUrl(options)} (pid ${String(pid)}).\n`);
  io.out(`${activityLogHint(options)}\n`);
  await maybeOpenBrowser(options, io, openExternal, securityLogSink, pairingSecret);
  return 0;
}

// #3532: the detached UI child's stdio is ignored. It used to be appended, raw and unbounded, to
// `<stateDir>/ui.log` — free text that included error messages and could never be made body-free.
// Every diagnostic the child produces now reaches the Activity Log as a registered line, and a
// startup failure surfaces as the child's `process.fatal` line plus this command's closed start
// result. The state directory is still created here, owner-only, because the pid file below is
// published into it before the child has run.
function spawnUiProcess(
  options: LifecycleOptions,
  env: EnvSource,
  deps: Pick<LifecycleRuntimeDeps, "spawnFn" | "checkShortcutFolders">,
  cwd: string,
  pairingSecret: string,
  launchId: string,
): ChildProcess {
  if (deps.checkShortcutFolders === undefined)
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const layout = resolveLaunchInstallLayout(cwd, env);
  const entry = layout?.binPath ?? join(dirname(fileURLToPath(import.meta.url)), "index.js");
  const child = deps.spawnFn(process.execPath, uiProcessArguments(options, entry, launchId), {
    argv0: KEIKO_PROCESS_TITLE,
    cwd,
    detached: true,
    env: uiProcessEnvironment(options, env, layout, launchId),
    stdio: ["pipe", "ignore", "ignore"],
  });
  handPairingSecretToChild(child, pairingSecret);
  return child;
}

// ADR-0141 D2: the pairing secret travels over the child's standard input, which is closed after
// this one write. A child that exits first breaks the pipe; its start then fails the health poll.
function handPairingSecretToChild(child: ChildProcess, pairingSecret: string): void {
  child.stdin?.once("error", () => {
    child.stdin?.destroy();
  });
  child.stdin?.end(pairingSecret);
}

function uiProcessEnvironment(
  options: LifecycleOptions,
  env: EnvSource,
  preferredLayout: PreferredInstallLayout | undefined,
  launchId: string,
): NodeJS.ProcessEnv {
  const environment = childEnv({
    ...env,
    KEIKO_STATE_DIR: options.stateDir,
    [KEIKO_UI_LAUNCH_ID_ENV]: launchId,
    // ADR-0141 D2: the pairing secret never enters the BFF's exec environment, which any process
    // of the same account can read on macOS (KERN_PROCARGS2); it arrives on standard input.
    [CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]:
      CODING_APP_SESSION_LAUNCHER_SECRET_STDIN_CHANNEL,
    ...(preferredLayout === undefined
      ? {}
      : {
          KEIKO_CLI_BIN_PATH: preferredLayout.binPath,
          KEIKO_UI_STATIC_ROOT: preferredLayout.staticRoot,
        }),
  });
  // The launcher's failure note belongs to the `portable launch` process it started (#4358): the
  // long-running UI process must neither inherit the path nor write a note of its own later.
  Reflect.deleteProperty(environment, LAUNCH_FAILURE_NOTE_ENV);
  Reflect.deleteProperty(environment, CODING_APP_SESSION_LAUNCHER_SECRET_ENV);
  // Set only for the command that starts Keiko after a switch: a restart from within that Keiko
  // must find the next prepared update.
  Reflect.deleteProperty(environment, PACKAGE_ACTIVATION_ENV);
  return environment;
}

// The native supervisor passes an environment packet but no standard input, so the secret goes
// through the owner-only file channel (ADR-0141 D2); the environment names only the file.
function nativeUiProcessEnvironment(
  options: LifecycleOptions,
  env: EnvSource,
  launchId: string,
  runtime: { readonly cliBinPath: string; readonly staticRoot: string },
  secretFile: LauncherSecretFile,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...uiProcessEnvironment(options, env, undefined, launchId),
    ...secretFile.environment,
    KEIKO_CLI_BIN_PATH: runtime.cliBinPath,
    KEIKO_UI_STATIC_ROOT: runtime.staticRoot,
  };
  Reflect.deleteProperty(environment, CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV);
  return environment;
}

function uiProcessArguments(
  options: LifecycleOptions,
  entry: string,
  launchId: string,
): readonly string[] {
  return [
    entry,
    "ui",
    "--port",
    String(options.port),
    "--host",
    options.host,
    UI_LAUNCH_ID_FLAG,
    launchId,
  ];
}

// A detached launch is stopped only after silence and independent ownership verification.
// An ambiguous health answer or an unverified process remains tracked for a manual stop.
type StartOutcome = "healthy" | "process-exited" | "health-timeout" | "still-starting";

type StartupSignReader = (
  stateDir: string,
  launchId: string,
  recordFailure?: UiStartupProgressFailureRecorder,
) => UiStartupSign | undefined;

interface StartWait {
  readonly outcome: StartOutcome;
  readonly lastToken?: string | undefined;
  /**
   * How often the UI process's progress restarted the window, and how often
   * a record was there but could not be read as one (a link, not a regular file).
   */
  readonly signs?: StartSigns;
}

// A detached launch remains bounded even if its progress record changes indefinitely.
// A longer explicit window raises this ceiling. A native supervisor ends an unconfirmed UI process
// at the same ceiling, whatever happens to this launcher.
const DEFAULT_START_WINDOW_MS = 20_000;
const START_CEILING_MS = 15 * 60_000;
// Before its first record the UI process is still being loaded by Node.js, and on a
// busy computer the virus scanner alone can take longer than the start window.
const SILENT_START_MS = 5 * 60_000;
const STILL_STARTING_NOTICE =
  "Keiko is still starting. Run `keiko status` with the same state folder to check readiness.\n";
const DATA_UPGRADE_NOTICE =
  "Keiko is bringing your saved data up to date. With a long history this can take several minutes. " +
  "Your data is safe, and Keiko is ready when it is done.\n";
const DATA_UPGRADE_WAIT_NOTICE =
  "Keiko is bringing your saved data up to date. With a long history this can take several minutes. " +
  "Your command continues when it is done.\n";

/**
 * Module loading and synchronous startup checks alternate. A cold machine that needed minutes
 * to load code can also spend a long time in a single check with no module loads. Each distinct
 * observation earns one writer interval of extra silence, capped like an announced blocking step.
 * Neither a live pid nor repeated reads of the same record earn time. Only health proves readiness.
 */
class StartWindow {
  private lastToken: string | undefined;
  private signs = 0;
  private unreadable = 0;
  private announced = false;
  private upgradeAnnounced = false;
  private answered = false;
  private readonly ceiling: number;
  private readonly noticeAt: number;
  private readonly silentDeadline: number;

  public constructor(
    private readonly windowMs: number,
    private deadline: number,
    private readonly read: (recordFailure: () => void) => UiStartupSign | undefined,
    private readonly onExtended: () => void,
    private readonly onUpgrade: () => void,
    /** How long a process without any record is waited for. */
    silentMs: number,
    ceiling: number,
  ) {
    const now = performance.now();
    this.noticeAt = deadline;
    this.ceiling = ceiling;
    this.silentDeadline = now + Math.max(silentMs, windowMs);
  }

  // A responder with an unconfirmed identity is never grounds to stop a live process.
  public observe(health: HealthProbeResult): void {
    this.answered ||= health.reachable;
  }

  public expired(): StartWait {
    // At the absolute ceiling the child may still be making progress. A late or
    // conflicting responder also prevents automatic cleanup.
    const active = performance.now() < this.deadline;
    return this.result(this.answered || active ? "still-starting" : "health-timeout");
  }

  public result(outcome: StartOutcome): StartWait {
    return {
      outcome,
      lastToken: this.lastToken,
      signs: {
        lifeSigns: this.signs,
        unreadableSigns: this.unreadable,
        dataUpgrade: this.upgradeAnnounced,
      },
    };
  }

  private announce(): void {
    if (this.announced) return;
    this.announced = true;
    this.onExtended();
  }

  private announceUpgrade(): void {
    if (this.upgradeAnnounced) return;
    this.upgradeAnnounced = true;
    // This says why the start takes longer; the general notice would add nothing.
    this.announced = true;
    this.onUpgrade();
  }

  /** The current deadline, after taking a new progress record into account. */
  public current(): number {
    const sign = this.read(() => {
      this.unreadable += 1;
    });
    if (performance.now() >= this.noticeAt) this.announce();
    if (sign === undefined && this.lastToken === undefined)
      return Math.min(this.silentDeadline, this.ceiling);
    if (sign !== undefined && sign.token !== this.lastToken) {
      this.lastToken = sign.token;
      this.signs += 1;
      if (sign.upgrading === true) this.announceUpgrade();
      const credit = Math.min(
        UI_STARTUP_MAX_HORIZON_MS,
        (this.signs - 1) * UI_STARTUP_PROGRESS_INTERVAL_MS,
      );
      const wait = Math.max(this.windowMs + credit, sign.horizonMs);
      this.deadline = Math.max(this.deadline, performance.now() + wait);
    }
    return Math.min(this.deadline, this.ceiling);
  }
}

function startWindow(
  options: LifecycleOptions,
  launchId: string,
  deps: Pick<LifecycleRuntimeDeps, "readStartupSign">,
  io: CliIo,
  deadline: number,
  silentMs: number,
  ceiling: number,
): StartWindow {
  const read = deps.readStartupSign ?? readUiStartupSign;
  return new StartWindow(
    options.startTimeoutMs,
    deadline,
    (recordFailure) => read(options.stateDir, launchId, recordFailure),
    () => {
      io.out(STILL_STARTING_NOTICE);
    },
    () => {
      io.out(DATA_UPGRADE_NOTICE);
    },
    silentMs,
    ceiling,
  );
}

/** A shorter explicit window bounds the whole start; otherwise progress may use the ceiling. */
function startCeilingMs(options: LifecycleOptions): number {
  return options.startTimeoutMs < DEFAULT_START_WINDOW_MS
    ? options.startTimeoutMs
    : Math.max(START_CEILING_MS, options.startTimeoutMs);
}

async function waitForHealth(
  options: LifecycleOptions,
  pid: number,
  launchId: string,
  deps: Pick<LifecycleRuntimeDeps, "healthProbe" | "sleep" | "isProcessAlive" | "readStartupSign">,
  io: CliIo,
  /** An owned start must be confirmed inside its grant, or its process ends by itself. */
  grantDeadline?: number,
): Promise<StartWait> {
  const now = performance.now();
  const deadline = now + options.startTimeoutMs;
  // A shorter explicit window bounds even the wait for the first sign.
  const silentMs =
    options.startTimeoutMs < DEFAULT_START_WINDOW_MS ? options.startTimeoutMs : SILENT_START_MS;
  const window = startWindow(
    options,
    launchId,
    deps,
    io,
    deadline,
    silentMs,
    grantDeadline ?? now + Math.max(START_CEILING_MS, options.startTimeoutMs),
  );
  return pollStartHealth(options, pid, launchId, deps, window);
}

// One probe, then one wait, then the next probe: strictly sequential and bounded by the start window.
// A monotonic clock so a wall-clock adjustment during startup does not skip the health window (forward
// jump) or hold it open indefinitely (backward jump).
async function pollStartHealth(
  options: LifecycleOptions,
  pid: number,
  launchId: string,
  deps: Pick<LifecycleRuntimeDeps, "healthProbe" | "sleep" | "isProcessAlive">,
  window: StartWindow,
): Promise<StartWait> {
  if (!deps.isProcessAlive(pid)) return window.result("process-exited");
  const remaining = Math.ceil(window.current() - performance.now());
  if (remaining <= 0) return window.expired();
  const health = await deps.healthProbe(
    healthUrl(options),
    Math.min(HEALTH_PROBE_TIMEOUT_MS, remaining),
  );
  window.observe(health);
  if (
    health.version === SDK_VERSION &&
    health.launchId === launchId &&
    deps.isProcessAlive(pid) &&
    performance.now() < window.current()
  ) {
    return window.result("healthy");
  }
  await deps.sleep(Math.min(500, Math.max(0, window.current() - performance.now())));
  return pollStartHealth(options, pid, launchId, deps, window);
}

async function ensureStartPortAvailable(
  options: LifecycleOptions,
  io: CliIo,
  deps: Pick<LifecycleRuntimeDeps, "isPortAvailable">,
): Promise<boolean> {
  if (await deps.isPortAvailable(options.host, options.port)) return true;
  io.err(
    `keiko start: port ${options.host}:${String(options.port)} is already in use. Stop the existing process or choose another port with --port.\n`,
  );
  return false;
}

function keepAlreadyRunningUi(
  options: LifecycleOptions,
  io: CliIo,
  deps: LifecycleRuntimeDeps,
  record: PidRecord,
): boolean {
  io.out(`Keiko UI already running on ${lifecycleBaseUrl(options)} (pid ${String(record.pid)}).\n`);
  if (!options.openBrowser) {
    emitBrowserHandoff(deps.securityLogSink, { outcome: "headless", attestationProvided: false });
    return true;
  }
  if (record.launchId === undefined) {
    io.out("Run `keiko restart` to open an authenticated browser for this older launch.\n");
    emitBrowserHandoff(deps.securityLogSink, {
      outcome: "restart-required",
      attestationProvided: false,
      reason: "launch-id-missing",
    });
    return true;
  }
  if (record.browserOpenSupported !== true) {
    io.out("Run `keiko restart` to open an authenticated browser for this older launch.\n");
    emitBrowserHandoff(deps.securityLogSink, {
      outcome: "restart-required",
      attestationProvided: false,
      reason: "channel-unsupported",
    });
    return true;
  }
  try {
    writeBrowserOpenRequest(
      options.stateDir,
      record.pid,
      record.launchId,
      deps.correlationId,
      options.host === "localhost" ? "localhost" : "127.0.0.1",
    );
  } catch (error) {
    emitBrowserHandoff(deps.securityLogSink, {
      outcome: "failed",
      attestationProvided: false,
      error,
    });
    io.err("keiko start: failed to request a browser from the running UI.\n");
    return false;
  }
  emitBrowserHandoff(deps.securityLogSink, { outcome: "delegated", attestationProvided: false });
  return true;
}

// The pid file records no port, but the tracked UI was spawned as `ui --port N --host H
// --keiko-launch-id ID` (`uiProcessArguments`). Its live command line is therefore the record's own
// endpoint, read only when it also carries the record's launch id so another process cannot
// supply it. Anything else falls back to the requested endpoint.
function commandLineFlagValue(commandLine: string, flag: string): string | undefined {
  const tokens = commandLine.split(/[\s\0]+/u);
  const index = tokens.indexOf(flag);
  return index === -1 ? undefined : tokens[index + 1];
}

function commandLineEndpoint(
  commandLine: string,
): { readonly host: string; readonly port: number } | undefined {
  const port = commandLineFlagValue(commandLine, "--port");
  const host = commandLineFlagValue(commandLine, "--host");
  if (host === undefined || port === undefined) return undefined;
  return resolveLoopbackEndpoint({ host, port }, {}) ?? undefined;
}

type EndpointReader = Pick<
  LifecycleRuntimeDeps,
  "readCommandLine" | "platform" | "securityLogSink"
>;

function trackedCommandLine(deps: EndpointReader, pid: number): string | undefined {
  const read =
    deps.readCommandLine ??
    ((id: number): string | undefined =>
      defaultReadProcessCommandLine(
        id,
        deps.platform,
        deps.securityLogSink ?? unwiredSecurityLogSink(),
      ));
  return read(pid);
}

/**
 * Whether the tracked record outlived its UI and its process id now names another program: a
 * Keiko that ended without its stop (a power cut, a shut-down laptop) leaves its record behind,
 * and the system may give that id to any later process. Every modern UI carries its launch
 * identity on its command line (`uiProcessArguments`), so a READABLE command line without it is
 * proof. An unreadable one, an older record without a launch identity and a native runtime
 * record prove nothing and keep the existing refusal.
 */
function trackedRecordNamesForeignProcess(
  options: LifecycleOptions,
  deps: LifecycleRuntimeDeps,
  record: PidRecord,
): boolean {
  if (record.launchId === undefined || record.nativeAppRuntime === true) return false;
  const current = readPidRecord(pidFile(options), false);
  if (!sameTrackedUiRecord(current, record) || !deps.isProcessAlive(record.pid)) return false;
  const commandLine = trackedCommandLine(deps, record.pid);
  if (commandLine === undefined || liveIdentityTextHasLaunchId(commandLine, record.launchId)) {
    return false;
  }
  // The full identity check (environment and command line) must agree before a record is dropped.
  const verify = deps.verifyLaunchIdentity ?? liveProcessHasLaunchId;
  return !verify(record.pid, record.launchId);
}

function trackedEndpointOptions(
  options: LifecycleOptions,
  deps: EndpointReader,
  record: PidRecord,
): LifecycleOptions {
  if (record.launchId === undefined) return options;
  const commandLine = trackedCommandLine(deps, record.pid);
  if (commandLine === undefined || !liveIdentityTextHasLaunchId(commandLine, record.launchId)) {
    return options;
  }
  const endpoint = commandLineEndpoint(commandLine);
  return endpoint === undefined ? options : { ...options, ...endpoint };
}

// Windows: a Keiko that holds its own pipe is proven without a program (ui-launch-witness.ts), so a
// second start also recognizes it where PowerShell is refused or slow.
async function withLaunchWitness(
  deps: LifecycleRuntimeDeps,
  { pid, launchId }: PidRecord,
): Promise<LifecycleRuntimeDeps> {
  if (deps.platform !== "win32" || launchId === undefined) return deps;
  const held = await (deps.launchWitnessHeld ?? launchWitnessHeld)(
    launchWitnessAddress(pid, launchId),
  );
  if (!held) return deps;
  return { ...deps, verifyLaunchIdentity: (id, launch) => id === pid && launch === launchId };
}

async function handleStaleRunning(
  requested: LifecycleOptions,
  io: CliIo,
  baseDeps: LifecycleRuntimeDeps,
  running: PidRecord,
  refusesReplacement: () => boolean,
): Promise<number | "start"> {
  const deps = await withLaunchWitness(baseDeps, running);
  // Health, the "already running" report and the browser handoff address the tracked instance's
  // own endpoint, never the port this invocation asked for (L1).
  if (trackedRecordNamesForeignProcess(requested, deps, running)) {
    emitLifecycleHealth(deps.securityLogSink, "tracked", "stale-foreign", true);
    io.out(
      `Keiko UI record is stale (pid ${String(running.pid)} now belongs to another program); starting Keiko.\n`,
    );
    rmSync(pidFile(requested), { force: true });
    return "start";
  }
  const options = trackedEndpointOptions(requested, deps, running);
  const { health, retries } = await probeTrackedHealth(options, deps, running);
  if (
    !trackedUiStillOwned(options, deps, running) ||
    healthConflictsWithTracked(health, running.launchId)
  ) {
    emitLifecycleHealth(deps.securityLogSink, "tracked", "identity-mismatch", false);
    io.err(
      `keiko start: a program with process id ${String(running.pid)} still runs that Keiko started earlier, but it could not be confirmed as this Keiko, so nothing was changed. ` +
        "If you started Keiko a moment ago, wait and run `keiko start` again. Otherwise run `keiko stop`; if that does not end it, restart the computer.\n",
    );
    deps.noteLeftRunning?.();
    return startFailed(deps, "identity-mismatch");
  }
  return actOnTrackedHealth(options, io, deps, running, { health, retries, refusesReplacement });
}

/** What a second start does with its tracked UI's settled health (#4504): keep, wait out or restart. */
async function actOnTrackedHealth(
  options: LifecycleOptions,
  io: CliIo,
  deps: LifecycleRuntimeDeps,
  running: PidRecord,
  {
    health,
    retries,
    refusesReplacement,
  }: {
    readonly health: HealthProbeResult;
    readonly retries: number;
    /** Whether the replacement may not start; asked before the stale UI is stopped. */
    readonly refusesReplacement: () => boolean;
  },
): Promise<number | "start"> {
  const launchBound = running.launchId !== undefined;
  const record = (outcome: LifecycleHealthOutcome): void => {
    emitLifecycleHealth(deps.securityLogSink, "tracked", outcome, launchBound, undefined, retries);
  };
  if (health.version === SDK_VERSION) {
    record("healthy");
    if (keepAlreadyRunningUi(options, io, deps, running)) return 0;
    deps.noteLeftRunning?.();
    return startFailed(deps, "browser-handoff");
  }
  // The caller confirmed ownership after the last probe, so a modern launch is verified here. A
  // second identity read would let one transient read failure turn a busy UI into a restart.
  if (!health.reachable && launchBound) {
    record("busy");
    io.err(
      `keiko start: Keiko UI (pid ${String(running.pid)}) is running but did not answer its health check in time; it was left running. ${BUSY_SENTENCE}\n`,
    );
    deps.noteLeftRunning?.();
    return startFailed(deps, "health-timeout");
  }
  // A replacement the placement refuses would leave Keiko stopped, so it is refused first.
  if (refusesReplacement()) return 1;
  record(health.reachable ? "stale-version" : "stale-unreachable");
  io.out(
    `Keiko UI process is stale (${staleProcessReason(health)}); restarting pid ${String(running.pid)}.\n`,
  );
  const stopped = await cmdStop(options, io, deps);
  if (stopped !== 0) return stopFailed(deps, stopped);
  return "start";
}

const BUSY_SENTENCE =
  "It is still starting or busy. Wait a moment and open Keiko again; if it happens again, create the support report with `keiko support export` and send it to support.";

/**
 * Whether a tracked UI that does not answer is busy rather than stale: its record still names it,
 * its process is alive and its launch identity was verified. A record without a launch identity
 * (an older launch) cannot be verified and keeps the restart.
 */
function trackedUiIsVerified(
  options: LifecycleOptions,
  deps: LifecycleRuntimeDeps,
  running: PidRecord,
): boolean {
  return running.launchId !== undefined && trackedUiStillOwned(options, deps, running);
}

/**
 * The tracked UI's health, asked again while a verified, live UI does not answer (#4504). Every
 * answer ends the wait, whatever it says; the caller decides on it. `retries` counts the probes
 * after the first.
 */
async function probeTrackedHealth(
  options: LifecycleOptions,
  deps: LifecycleRuntimeDeps,
  running: PidRecord,
): Promise<{ readonly health: HealthProbeResult; readonly retries: number }> {
  const first = await deps.healthProbe(healthUrl(options));
  return retryWhileTrackedBusy(options, deps, running, { health: first, retries: 0 });
}

// One wait, then one probe, then the next decision: strictly sequential and bounded by the count.
async function retryWhileTrackedBusy(
  options: LifecycleOptions,
  deps: LifecycleRuntimeDeps,
  running: PidRecord,
  seen: { readonly health: HealthProbeResult; readonly retries: number },
): Promise<{ readonly health: HealthProbeResult; readonly retries: number }> {
  if (
    seen.health.reachable ||
    seen.retries >= BUSY_HEALTH_RETRIES ||
    !trackedUiIsVerified(options, deps, running)
  ) {
    return seen;
  }
  await deps.sleep(BUSY_HEALTH_RETRY_DELAY_MS);
  const health = await deps.healthProbe(healthUrl(options), BUSY_HEALTH_PROBE_TIMEOUT_MS);
  return retryWhileTrackedBusy(options, deps, running, { health, retries: seen.retries + 1 });
}

function trackedUiStillOwned(
  options: LifecycleOptions,
  deps: LifecycleRuntimeDeps,
  record: PidRecord,
): boolean {
  const current = readPidRecord(pidFile(options), record.nativeAppRuntime === true);
  if (!sameTrackedUiRecord(current, record) || !deps.isProcessAlive(record.pid)) {
    return false;
  }
  const verify = deps.verifyLaunchIdentity ?? liveProcessHasLaunchId;
  if (record.launchId !== undefined && !verify(record.pid, record.launchId)) return false;
  return record.nativeAppRuntime !== true || nativeUiGenerationOwned(options.stateDir, record);
}

function sameTrackedUiRecord(current: PidRecord | undefined, expected: PidRecord): boolean {
  return (
    current?.pid === expected.pid &&
    current.launchId === expected.launchId &&
    current.browserOpenSupported === expected.browserOpenSupported &&
    current.nativeAppRuntime === expected.nativeAppRuntime
  );
}

function healthConflictsWithTracked(
  health: HealthProbeResult,
  launchId: string | undefined,
): boolean {
  if (launchId === undefined || !health.reachable) return false;
  if (health.launchId !== undefined) return health.launchId !== launchId;
  // Older servers did not emit launchId. Their confirmed owned process may still be restarted;
  // only the current version's health can authorize retaining a modern launch as healthy.
  return health.version === SDK_VERSION;
}

// Distinguish an early exit from a readiness deadline and give a next step for either.
type EndedStartOutcome = Exclude<StartOutcome, "healthy" | "still-starting">;

function unhealthyStartSentence(outcome: EndedStartOutcome): string {
  const again =
    "Wait a moment and open Keiko again; if it happens again, create the support report with `keiko support export` and send it to support.";
  return outcome === "health-timeout"
    ? `Keiko did not pass its health check before the startup deadline. ${again}`
    : `Keiko stopped while it was starting. ${again}`;
}

// The process stays, and so does its record: `keiko start` finds it and opens the browser once it
// answers, and `keiko stop` can end it.
function reportStillStarting(
  options: LifecycleOptions,
  io: CliIo,
  deps: LifecycleRuntimeDeps,
  pid: number,
): number {
  io.err(
    `keiko start: Keiko could not confirm readiness (process id ${String(pid)}) and was left running. ` +
      `Run \`keiko start\` again in a few minutes: it opens Keiko at ${lifecycleBaseUrl(options)}. ` +
      `If that does not help, run \`keiko stop\` first. ${activityLogHint(options)}\n`,
  );
  deps.noteLeftRunning?.();
  return startFailed(deps, "health-timeout");
}

// A UI process that refused its start has ended, and its last record names the reason.
function startRefusal(
  options: LifecycleOptions,
  deps: Pick<LifecycleRuntimeDeps, "readStartupSign">,
  launchId: string,
  startOutcome: EndedStartOutcome,
): UiStartRefusal | undefined {
  if (startOutcome !== "process-exited") return undefined;
  return (deps.readStartupSign ?? readUiStartupSign)(options.stateDir, launchId)?.refused;
}

async function reportUnhealthyStart(
  options: LifecycleOptions,
  io: CliIo,
  deps: LifecycleRuntimeDeps,
  pid: number,
  launchId: string,
  startOutcome: EndedStartOutcome,
): Promise<number> {
  // #KEIKO-0437: escalate graceful stop -> forced stop and only remove the pid file once the
  // process is confirmed gone. If it survives forced termination, KEEP the pid file so `keiko
  // stop` can still find and finish the orphan (never orphan the port silently).
  const outcome = await terminateAndConfirm(pid, options, deps, undefined, launchId);
  const refusal = startRefusal(options, deps, launchId, startOutcome);
  if (refusal !== undefined && outcome.confirmed) {
    removePidFileIfMatches(pidFile(options), pid, launchId);
    rmSync(uiStartupProgressPath(options.stateDir), { force: true });
    io.err(`keiko start: ${uiStartRefusalSentence(refusal)}\n`);
    return startFailed(deps, refusal);
  }
  const plain = unhealthyStartSentence(startOutcome);
  if (outcome.confirmed) {
    removePidFileIfMatches(pidFile(options), pid, launchId);
    io.err(
      `keiko start: ${plain} (UI did not become healthy (${startOutcome}). ${activityLogHint(options)})\n`,
    );
  } else {
    deps.noteLeftRunning?.();
    io.err(
      `keiko start: ${plain} (UI did not become healthy (${startOutcome}) and did not exit under ${forcedStopLabel(deps.platform)} (pid ${String(pid)} kept in ${pidFile(options)}). ${activityLogHint(options)})\n`,
    );
  }
  return startFailed(deps, startOutcome);
}

// #2906 review (comment 3865159294): terminates the just-spawned child if pid publication fails,
// so a hostile state-dir actor who wins the exclusive-create race in `writeExclusivePidFile` (or any
// other publish failure) can never leave an unmanaged, unkillable-by-`keiko stop` child running.
// SIGKILL immediately rather than the graceful SIGTERM-then-escalate `terminateAndConfirm` uses
// elsewhere: the child was spawned moments ago and has not yet published a health endpoint, so
// there is nothing graceful to wait for and no pid file yet for a concurrent `keiko stop` to
// contend with.
function publishPidOrKillChild(
  options: LifecycleOptions,
  io: CliIo,
  deps: Pick<LifecycleRuntimeDeps, "killProcess">,
  pid: number,
  launchId: string,
): boolean {
  try {
    writeExclusivePidFile(pidFile(options), pid, launchId, true);
    return true;
  } catch (error) {
    deps.killProcess(pid, "SIGKILL");
    // The content-free class only: a filesystem error's text carries the path it failed on.
    io.err(`keiko start: failed to publish the UI process pid (${securityErrorKind(error)}).\n`);
    return false;
  }
}

function clearStaleShutdownRequest(stateDir: string, io: CliIo): boolean {
  try {
    removeStaleShutdownRequest(stateDir);
    // The next server checks what its predecessor left behind by itself.
    clearOpenPrograms(stateDir);
    return true;
  } catch {
    io.err("keiko start: failed to clear a stale shutdown request.\n");
    return false;
  }
}

// Adoption never stops a start: a configuration that cannot be adopted leaves the current one in
// force, the activity line records why, and the person reads one sentence about it.
async function applyProvisionedConfig(
  options: LifecycleOptions,
  io: CliIo,
  env: EnvSource,
  deps: Pick<LifecycleRuntimeDeps, "securityLogSink">,
  running: boolean,
): Promise<void> {
  if (options.provisionedConfig === undefined) return;
  const { outcome } = await adoptProvisionedConfig({
    sourcePath: options.provisionedConfig,
    stateDir: options.stateDir,
    env,
    running,
    securityLogSink: deps.securityLogSink,
  });
  const message = provisionedConfigMessage(outcome);
  if (message !== undefined) io.out(`${message}\n`);
}

// A start records its order once Keiko answers, still under the lifecycle guard, so a fenced stop
// that runs after this start sees it: the folder launcher's order, else the time this command
// began under the guard (the standalone folder package and a person's own `keiko start` use the
// same data). A record that cannot be written changes nothing about the start; the person is told
// what it means.
async function cmdStart(
  options: LifecycleOptions,
  io: CliIo,
  env: EnvSource,
  deps: LifecycleRuntimeDeps,
  cwd: string,
): Promise<LifecycleResult> {
  const order = options.launchOrder ?? Date.now();
  // npm only warns about `engines`; say it once here and record it on `process.started`. Never a
  // refusal: an installation that runs on another Node.js keeps starting.
  const unsupportedNode = unsupportedNodeNotice(env, deps.nodeVersion);
  if (unsupportedNode !== undefined) io.err(unsupportedNode);
  const code = await startOrReuseUi(options, io, env, deps, cwd);
  if (code !== 0) return code;
  if (recordLaunchOrder(options.stateDir, order, deps.securityLogSink) === "record-failed") {
    io.err(
      "keiko start: the order of this start could not be recorded, so a Stop pressed before it may still stop Keiko, or may not stop it.\n",
    );
  }
  return code;
}

// #4491 (PR #4568 review): the UI process refuses a state directory inside the folder it starts
// from, so a start that launches one refuses it first and names the reason. A healthy Keiko that is
// reused keeps the folder it was started from, so the caller's folder does not bind it.
function stateDirPlacementRefused(
  options: LifecycleOptions,
  io: CliIo,
  env: EnvSource,
  cwd: string,
  deps: Pick<LifecycleRuntimeDeps, "recordFailure">,
): boolean {
  try {
    assertStartFolders(cwd, options.stateDir, env);
    return false;
  } catch (e) {
    if (!(e instanceof LauncherError)) throw e;
    const reason = placementRefusalReason(e.code);
    if (reason === undefined) throw e;
    io.err(`${e.message}\n`);
    startFailed(deps, reason);
    return true;
  }
}

/** The last checks before this start launches Keiko; a result ends the start here. */
async function refusedOrSwitched(
  options: LifecycleOptions,
  io: CliIo,
  env: EnvSource,
  deps: LifecycleRuntimeDeps,
): Promise<LifecycleResult | undefined> {
  if (!(await ensureStartPortAvailable(options, io, deps))) return startFailed(deps, "port-in-use");
  if (deps.checkShortcutFolders?.() === false) return startFailed(deps, "state-dir");
  if (!clearStaleShutdownRequest(options.stateDir, io)) {
    return startFailed(deps, "stale-shutdown-request");
  }
  // Nothing of this installation is launched yet: the moment a prepared update is switched in. The
  // switch runs after this command gave its guard back, because it starts Keiko itself.
  return preparedUpdateFor(env);
}

async function startOrReuseUi(
  options: LifecycleOptions,
  io: CliIo,
  env: EnvSource,
  deps: LifecycleRuntimeDeps,
  cwd: string,
): Promise<LifecycleResult> {
  const refusesPlacement = (): boolean => stateDirPlacementRefused(options, io, env, cwd, deps);
  const running = runningPidRecord(options, deps.isProcessAlive, deps.securityLogSink);
  if (running !== undefined) {
    const nextAction = await handleStaleRunning(options, io, deps, running, refusesPlacement);
    if (nextAction !== "start") {
      await applyProvisionedConfig(options, io, env, deps, true);
      return nextAction;
    }
  }

  if (refusesPlacement()) return 1;
  const endsHere = await refusedOrSwitched(options, io, env, deps);
  if (endsHere !== undefined) return endsHere;
  // After the "already running" and port checks: no Keiko of this state directory holds the
  // configuration in memory now, so the adopted file is the one the UI process reads at boot.
  await applyProvisionedConfig(options, io, env, deps, false);

  const pairingSecret = resolveLauncherPairingSecret(env);
  const launchId = launchIdForStart(env, io);
  if (launchId === undefined) return startFailed(deps, "invalid-launch-id");
  let native: NativeUiRuntime | undefined;
  try {
    native =
      deps.nativeUiRuntime ??
      (await resolveManagedNativeUiRuntime(
        options.stateDir,
        env,
        deps.home,
        deps.platform,
        deps.securityLogSink,
      ));
  } catch {
    emitNativeUiOwnership(deps.securityLogSink, "admission", "refused");
    io.err("keiko start: installed native runtime could not be verified.\n");
    return startFailed(deps, "native-runtime-unverified");
  }
  const context = { options, io, env, deps, cwd, pairingSecret, launchId };
  return native === undefined ? startDirectUi(context) : startOwnedUi(context, native);
}

// Create the state directory before the child can publish progress. A launch from a directory the
// person cannot write to (a scheduled task or a shortcut without "Start in" runs in
// `C:\Windows\System32`) used to end as "failed to spawn the UI process", which names the wrong
// thing and offers no way out (#4358). The message names the cause and both remedies; the cause is
// its content-free class, never the path-bearing error text.
function ensureStartStateDir(
  options: LifecycleOptions,
  io: CliIo,
  sink: SecurityLogSink | undefined,
): boolean {
  try {
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    return true;
  } catch (error) {
    emitLifecycleHealth(sink, "start", "state-dir-unavailable", false);
    io.err(
      `keiko start: cannot create the Keiko state directory in the current working directory (${securityErrorKind(error)}). ` +
        "Start Keiko from a folder you can write to, such as your home folder, or pass --state-dir with a folder inside your home folder.\n",
    );
    return false;
  }
}

function prepareUiStateForSpawn(context: OwnedUiStartContext): boolean {
  const { options, io, deps } = context;
  return deps.checkShortcutFolders?.() ?? ensureStartStateDir(options, io, deps.securityLogSink);
}

// A progress file is a hint, never permission to signal. Verify the same published child
// before requesting cleanup. The stop owner checks identity again before sending a signal.
function silentStartOutcome(
  context: OwnedUiStartContext,
  pid: number,
  owner: Parameters<typeof trackedUiIsVerified>[1],
  record: PidRecord,
  started: StartWait,
): StartOutcome {
  const { options, deps, launchId } = context;
  const sign = (deps.readStartupSign ?? readUiStartupSign)(options.stateDir, launchId);
  if (sign?.token !== started.lastToken) return "still-starting";
  if (!trackedUiIsVerified(options, owner, record))
    return deps.isProcessAlive(pid) ? "still-starting" : "process-exited";
  return "health-timeout";
}

async function expiredStartOutcome(
  context: OwnedUiStartContext,
  pid: number,
  record: PidRecord,
  started: StartWait,
): Promise<StartOutcome> {
  const { options, deps, launchId } = context;
  const owner = await withLaunchWitness(deps, record);
  // Readiness can arrive in the last sleep or during the Windows identity query.
  // Matching health admits the child even if we lack permission to signal it.
  const health = await deps.healthProbe(healthUrl(options));
  if (!deps.isProcessAlive(pid)) return "process-exited";
  if (!sameTrackedUiRecord(readPidRecord(pidFile(options), true), record)) return "still-starting";
  if (health.reachable && health.launchId === launchId && health.version === SDK_VERSION)
    return "healthy";
  return health.reachable
    ? "still-starting"
    : silentStartOutcome(context, pid, owner, record, started);
}

async function directStartOutcome(
  context: OwnedUiStartContext,
  pid: number,
  started: StartWait,
): Promise<StartOutcome> {
  if (started.outcome !== "health-timeout") return started.outcome;
  const { options, deps, launchId } = context;
  const record = readPidRecord(pidFile(options), true);
  if (!deps.isProcessAlive(pid)) return "process-exited";
  if (record?.pid !== pid || record.launchId !== launchId || record.nativeAppRuntime === true)
    return "still-starting";
  return expiredStartOutcome(context, pid, record, started);
}

async function startDirectUi(context: OwnedUiStartContext): Promise<number> {
  const { options, io, env, deps, cwd, pairingSecret, launchId } = context;
  if (!prepareUiStateForSpawn(context)) {
    return startFailed(deps, "state-dir");
  }
  let child: ChildProcess;
  try {
    child = spawnUiProcess(options, env, deps, cwd, pairingSecret, launchId);
  } catch {
    emitLifecycleHealth(deps.securityLogSink, "start", "spawn-refused", false);
    io.err("keiko start: failed to spawn the UI process.\n");
    return startFailed(deps, "spawn-refused");
  }

  // A detached spawn can fail ASYNCHRONOUSLY after returning (EMFILE, exec
  // permission revoked, …). With no listener Node throws the 'error' event and
  // crashes `keiko start` with a raw stack; with this listener the failure is
  // surfaced cleanly — by its content-free class, never its path-bearing message — and the
  // health poll below reports the failed start.
  child.once("error", (error: Error) => {
    io.err(`keiko start: UI process failed to launch (${securityErrorKind(error)}).\n`);
  });

  if (child.pid === undefined) {
    io.err("keiko start: failed to spawn the UI process.\n");
    return startFailed(deps, "missing-child-pid");
  }
  child.unref();
  // KEIKO-0886 / #2906 review (comment 3863185744, then comment 3865159294): refuse to write to a
  // symlinked/hard-linked/FIFO <stateDir>/ui.pid so a hostile state-dir actor cannot re-point the
  // pid file (which process.kill reads) at any user-writable path outside home, or corrupt one.
  // writeExclusivePidFile's exclusive-create slot can still fail closed (e.g. an actor winning every
  // create-retry race) -- a spawned-but-unpublished child must never be left running headless
  // with no pid file `keiko stop` can find it by, so a publish failure kills the child immediately
  // and fails the command closed instead of leaking an unmanaged process.
  if (!publishPidOrKillChild(options, io, deps, child.pid, launchId)) {
    return startFailed(deps, "pid-publication");
  }
  io.out(`Starting Keiko UI on ${lifecycleBaseUrl(options)} ...\n`);

  const started = await waitForHealth(options, child.pid, launchId, deps, io);
  const startOutcome = await directStartOutcome(context, child.pid, started);
  emitLifecycleHealth(
    deps.securityLogSink,
    "start",
    startOutcome,
    startOutcome === "healthy",
    started.signs,
  );
  if (startOutcome === "healthy") {
    return reportHealthyStart(
      options,
      io,
      child.pid,
      deps.openExternal,
      deps.securityLogSink,
      pairingSecret,
    );
  }

  if (startOutcome === "still-starting") return reportStillStarting(options, io, deps, child.pid);
  return reportUnhealthyStart(options, io, deps, child.pid, launchId, startOutcome);
}

interface OwnedUiStartContext {
  readonly options: LifecycleOptions;
  readonly io: CliIo;
  readonly env: EnvSource;
  readonly deps: LifecycleRuntimeDeps;
  readonly cwd: string;
  readonly pairingSecret: string;
  readonly launchId: string;
}

async function publishOwnedUiPid(
  context: OwnedUiStartContext,
  launch: NativeUiLaunch,
): Promise<boolean> {
  try {
    writeExclusivePidFile(pidFile(context.options), launch.pid, context.launchId, true, true);
    const record = readPidRecord(pidFile(context.options), true);
    if (
      record?.pid !== launch.pid ||
      record.launchId !== context.launchId ||
      !record.nativeAppRuntime
    )
      throw new Error("native-ui-pid-publication-unverified");
    return true;
  } catch {
    await launch.abort();
    emitNativeUiOwnership(
      context.deps.securityLogSink,
      "cleanup",
      nativeUiGenerationReaped(context.options.stateDir, {
        pid: launch.pid,
        launchId: context.launchId,
      })
        ? "reaped"
        : "held",
    );
    context.io.err("keiko start: failed to publish native UI ownership.\n");
    return false;
  }
}

async function commitOwnedUi(
  context: OwnedUiStartContext,
  launch: NativeUiLaunch,
  deadline: number,
): Promise<number> {
  try {
    await launch.commit();
    if (performance.now() >= deadline) throw new Error("native-ui-commit-expired");
  } catch {
    launch.release();
    emitNativeUiOwnership(context.deps.securityLogSink, "commit", "uncertain");
    context.io.err(
      "keiko start: native ownership confirmation is unavailable; tracking retained.\n",
    );
    return startFailed(context.deps, "native-ownership");
  }
  launch.release();
  emitNativeUiOwnership(context.deps.securityLogSink, "commit", "acknowledged");
  return reportHealthyStart(
    context.options,
    context.io,
    launch.pid,
    context.deps.openExternal,
    context.deps.securityLogSink,
    context.pairingSecret,
  );
}

function reportOwnedAdmissionFailure(context: OwnedUiStartContext, error: unknown): number {
  const { options, deps, launchId, io } = context;
  const settled =
    (error instanceof NativeUiAdmissionError && !error.nativeAuthorityMayBeLive) ||
    nativeUiAttemptSettled(options.stateDir, launchId);
  if (settled) removePendingUiLaunch(pidFile(options), launchId);
  emitNativeUiOwnership(deps.securityLogSink, "admission", settled ? "refused" : "uncertain");
  io.err(
    "keiko start: native UI ownership could not be established. Uncertain starts remain tracked.\n",
  );
  return startFailed(deps, "native-ownership");
}

async function startOwnedUi(
  context: OwnedUiStartContext,
  runtime: NativeUiRuntime,
): Promise<number> {
  const { options, deps, pairingSecret, launchId } = context;
  const grantMs = startCeilingMs(options);
  const now = performance.now();
  const bounds = { deadline: now + options.startTimeoutMs, grantMs, grantDeadline: now + grantMs };
  if (!prepareUiStateForSpawn(context)) return startFailed(deps, "state-dir");
  let secretFile: LauncherSecretFile;
  try {
    secretFile = writeLauncherSecretFile(
      options.stateDir,
      launchId,
      pairingSecret,
      deps.securityLogSink,
    );
  } catch (error) {
    return reportOwnedAdmissionFailure(context, error);
  }
  try {
    return await launchOwnedUi(context, runtime, secretFile, bounds);
  } finally {
    // Every outcome after the file exists ends here: a healthy UI already deleted it when it read
    // it, and any other end (refused admission, PID publication, health, an exception) leaves none.
    secretFile.discard();
  }
}

interface OwnedStartBounds {
  readonly deadline: number;
  readonly grantMs: number;
  readonly grantDeadline: number;
}

async function launchOwnedUi(
  context: OwnedUiStartContext,
  runtime: NativeUiRuntime,
  secretFile: LauncherSecretFile,
  bounds: OwnedStartBounds,
): Promise<number> {
  const { options, io, env, deps, cwd, launchId } = context;
  let launch: NativeUiLaunch;
  try {
    launch = await startNativeUiProcess({
      runtime,
      args: uiProcessArguments(options, runtime.cliBinPath, launchId),
      cwd,
      env: nativeUiProcessEnvironment(options, env, launchId, runtime, secretFile),
      launchId,
      ...bounds,
      reserve: (): void => {
        if (!nativeUiLaunchIdUnused(options.stateDir, launchId))
          throw new Error("Native launch identity was already used");
        writePendingUiLaunch(pidFile(options), launchId);
      },
      spawnFn: deps.spawnFn,
    });
  } catch (error) {
    return reportOwnedAdmissionFailure(context, error);
  }
  emitNativeUiOwnership(deps.securityLogSink, "admission", "acknowledged");
  if (!(await publishOwnedUiPid(context, launch))) return startFailed(deps, "pid-publication");
  io.out(`Starting Keiko UI on ${lifecycleBaseUrl(options)} ...\n`);
  const started = await waitForHealth(
    options,
    launch.pid,
    launchId,
    deps,
    io,
    bounds.grantDeadline,
  );
  const outcome = started.outcome === "still-starting" ? "health-timeout" : started.outcome;
  emitLifecycleHealth(deps.securityLogSink, "start", outcome, outcome === "healthy", started.signs);
  if (outcome === "healthy") return commitOwnedUi(context, launch, bounds.grantDeadline);
  await launch.abort();
  return reportUnhealthyStart(options, io, deps, launch.pid, launchId, outcome);
}

interface TerminateAndConfirmResult {
  readonly confirmed: boolean;
  readonly escalated: boolean;
}

function forcedStopLabel(platform: NodeJS.Platform): string {
  return platform === "win32" ? "process-tree termination" : "SIGKILL";
}

// Shared teardown used by both cmdStop and the cmdStart unhealthy branch (#KEIKO-0437, #3351).
// Requests graceful drain via `<stateDir>/ui.shutdown` (and SIGTERM on POSIX), polls
// isProcessAlive up to options.stopTimeoutMs, escalates to Windows tree-kill then SIGKILL
// if still alive, then re-polls a short bounded window. The pid-file lifecycle is
// intentionally NOT touched here — the caller decides based on `confirmed`: remove the
// pid file only when the process is confirmed gone, keep it otherwise so `keiko stop`
// can still find and finish the orphan. `escalated` tells the caller whether the
// graceful window expired so cmdStop can emit its forced-stop line at the same
// moment the escalation is actually sent.
async function terminateAndConfirm(
  pid: number,
  options: LifecycleOptions,
  deps: LifecycleRuntimeDeps,
  onEscalate?: () => void,
  launchId?: string,
): Promise<TerminateAndConfirmResult> {
  return terminateUiProcess({
    pid,
    stateDir: options.stateDir,
    stopTimeoutMs: options.stopTimeoutMs,
    platform: deps.platform,
    sleep: deps.sleep,
    isProcessAlive: deps.isProcessAlive,
    killProcess: deps.killProcess,
    killWindowsTree: deps.killWindowsTree,
    processEnv: deps.processEnv,
    securityLogSink: deps.securityLogSink,
    escalate: true,
    onEscalate,
    launchId,
    verifyLaunchIdentity: deps.verifyLaunchIdentity,
    launchWitnessHeld: deps.launchWitnessHeld,
  });
}

// A fenced stop (`--unless-launched-after`) decides under the lifecycle guard, after it found Keiko
// running: a start with a later order leaves Keiko open, and an unreadable order stops nothing.
function fenceRefusal(
  options: LifecycleOptions,
  io: CliIo,
  deps: Pick<LifecycleRuntimeDeps, "securityLogSink">,
): number | undefined {
  if (options.unlessLaunchedAfter === undefined) return undefined;
  const fence = checkStopFence(options.stateDir, options.unlessLaunchedAfter, deps.securityLogSink);
  if (fence === "superseded") {
    io.out("Keiko UI was started again after this stop was requested; it stays open.\n");
    return STOP_SUPERSEDED_EXIT_CODE;
  }
  if (fence === "unreadable") {
    io.err(
      `keiko stop: the order of the last start cannot be read, so Keiko UI was not stopped. Check that ${UI_LAUNCH_ORDER_FILE} in the state directory is a file this account can read, or remove it, then stop again.\n`,
    );
    return 1;
  }
  return undefined;
}

async function cmdStop(
  options: LifecycleOptions,
  io: CliIo,
  deps: LifecycleRuntimeDeps,
): Promise<number> {
  const record = runningPidRecord(options, deps.isProcessAlive, deps.securityLogSink);
  if (record === undefined) {
    clearLaunchOrder(options.stateDir, deps.securityLogSink);
    io.out(`Keiko UI is not running.${openProgramsSentence(options, deps)}\n`);
    return 0;
  }
  const refused = fenceRefusal(options, io, deps);
  if (refused !== undefined) return refused;
  io.out(`Stopping Keiko UI (pid ${String(record.pid)}) ...\n`);
  const outcome = await terminateAndConfirm(
    record.pid,
    options,
    deps,
    () => {
      io.err(
        deps.platform === "win32"
          ? "keiko stop: UI did not exit gracefully; terminating the process tree.\n"
          : "keiko stop: UI did not exit gracefully; sending SIGKILL.\n",
      );
    },
    record.launchId,
  );
  if (!outcome.confirmed) {
    io.err(`keiko stop: Keiko UI is still running. ${endByHandSentence(deps, record.pid)}\n`);
    return 1;
  }
  removePidFileIfMatches(pidFile(options), record.pid, record.launchId);
  clearLaunchOrder(options.stateDir, deps.securityLogSink);
  const stopped = outcome.escalated ? "Keiko UI stopped (forced)." : "Keiko UI stopped.";
  io.out(`${stopped}${openProgramsSentence(options, deps)}\n`);
  return 0;
}

function endByHandSentence(deps: Pick<LifecycleRuntimeDeps, "platform">, pid: number): string {
  const tool = deps.platform === "win32" ? "Task Manager" : "system's process list";
  return `End the process with the id ${String(pid)} in the ${tool}, then run \`keiko start\`.`;
}

/**
 * What the last server could not end for certain. Named as long as one of its programs may still
 * run, also by a later `keiko stop`; Keiko never ends a process it cannot identify.
 */
function openProgramsSentence(
  options: LifecycleOptions,
  deps: Pick<LifecycleRuntimeDeps, "platform" | "isProcessAlive">,
): string {
  const noted = readOpenPrograms(options.stateDir);
  if (noted === undefined) return "";
  const alive = noted.filter((pid) => deps.isProcessAlive(pid));
  if (alive.length === 0) clearOpenPrograms(options.stateDir);
  if (noted.length > 0 && alive.length === 0) return "";
  const open = " A program of a coding run may still be running";
  const rest = "It does not keep Keiko from starting again.";
  if (alive.length === 0) return `${open}. ${rest}`;
  const tool = deps.platform === "win32" ? "Task Manager" : "system's process list";
  return `${open} (process id ${alive.join(", ")}). ${rest} The ${tool} shows whether it is still there.`;
}

// `keiko status` also reports the running server's diagnostic readiness (#3532), read from the
// closed `diagnostics` block of its health endpoint. A server that does not answer, or answers
// without a valid block, is reported as `unknown` rather than guessed.
function readinessStatusLine(health: HealthProbeResult): string {
  const diagnostics = health.diagnostics;
  if (diagnostics === undefined)
    return "Diagnostic evidence: unknown (health check unavailable).\n";
  const reasons = diagnostics.reasons.length === 0 ? "" : ` (${diagnostics.reasons.join(", ")})`;
  return `Diagnostic evidence: ${diagnostics.readiness}${reasons}; lost events: ${String(diagnostics.lostEvents)}.\n`;
}

// `keiko status` states how the credential vaults are kept on Windows (#4358). Each state has its
// own sentence: "unattested" and "exposed" never read like "attested". Nothing is printed on other
// platforms or before the server read a vault key.
const CREDENTIAL_CUSTODY_STATUS: Readonly<Record<CredentialCustodyState, string>> = {
  attested: "attested (the credential key file and its folder are private to this Windows account)",
  protected:
    "protected (the credential folder was open to other Windows accounts; Keiko made it private, the key itself was not readable)",
  exposed:
    "exposed (the credential key file was readable by another Windows account before Keiko protected it; replace stored tokens such as the Jira token)",
  unattested:
    "unattested (Keiko could not confirm that the credential key file is private to this account; most often Windows PowerShell is blocked, or another account may change a folder above it; nothing is claimed)",
};

function credentialCustodyStatusLine(health: HealthProbeResult): string {
  const custody = health.credentialCustody;
  return custody === undefined
    ? ""
    : `Credential custody: ${CREDENTIAL_CUSTODY_STATUS[custody]}.\n`;
}

function statusHealthMatches(record: PidRecord, health: HealthProbeResult): boolean {
  if (record.launchId !== undefined) return health.launchId === record.launchId;
  return health.version !== undefined && health.launchId === undefined;
}

function stoppedStatus(io: CliIo): number {
  io.out("Keiko UI is not running.\n");
  return 0;
}

async function guardedStatus(
  options: LifecycleOptions,
  io: CliIo,
  deps: LifecycleRuntimeDeps,
): Promise<number> {
  try {
    return await cmdStatus(options, io, deps);
  } finally {
    await deps.settleStatusEvidence?.();
  }
}

async function cmdStatus(
  requested: LifecycleOptions,
  io: CliIo,
  deps: LifecycleRuntimeDeps,
): Promise<number> {
  const record = runningPidRecord(requested, deps.isProcessAlive, deps.securityLogSink);
  if (record === undefined) return stoppedStatus(io);
  const endpoint = trackedEndpointOptions(requested, deps, record);
  const health = await deps.healthProbe(healthUrl(endpoint));
  const current = runningPidRecord(requested, deps.isProcessAlive, deps.securityLogSink);
  if (current === undefined) return stoppedStatus(io);
  const sameLaunch = statusStillTracksLaunch(current, record, deps.isProcessAlive);
  return presentStatus(io, deps, record, endpoint, health, {
    sameLaunch,
    fromTrackedProcess: endpoint !== requested,
  });
}

function hasStartupSign(endpoint: LifecycleOptions, record: PidRecord): boolean {
  return (
    record.launchId !== undefined &&
    readUiStartupSign(endpoint.stateDir, record.launchId) !== undefined
  );
}

function statusHeadline(
  record: PidRecord,
  endpoint: LifecycleOptions,
  loading: boolean,
  addressKnown: boolean,
): string {
  const pid = String(record.pid);
  if (loading)
    return `Keiko may still be starting (tracked pid ${pid}). Readiness is unconfirmed.\n`;
  if (addressKnown) return `Keiko UI is running on ${lifecycleBaseUrl(endpoint)} (pid ${pid}).\n`;
  return `Keiko UI address could not be confirmed for tracked pid ${pid}.\n`;
}

function presentStatus(
  io: CliIo,
  deps: Pick<LifecycleRuntimeDeps, "securityLogSink">,
  record: PidRecord,
  endpoint: LifecycleOptions,
  health: HealthProbeResult,
  status: {
    readonly sameLaunch: boolean;
    readonly fromTrackedProcess: boolean;
    readonly duringLaunch?: boolean;
  },
): number {
  const { sameLaunch, fromTrackedProcess, duringLaunch = false } = status;
  const observed = describeTrackedStatus(record, health, sameLaunch, fromTrackedProcess);
  const loading =
    sameLaunch && !health.reachable && (duringLaunch || hasStartupSign(endpoint, record));
  io.out(statusHeadline(record, endpoint, loading, observed.addressKnown));
  io.out(
    observed.outcome === "identity-unverified" && health.reachable
      ? "Diagnostic evidence: unknown (the health answer did not come from the tracked Keiko).\n"
      : readinessStatusLine(observed.health),
  );
  io.out(credentialCustodyStatusLine(observed.health));
  emitLifecycleStatus(deps.securityLogSink, {
    outcome: observed.outcome,
    endpointSource: fromTrackedProcess ? "tracked-process" : "requested",
  });
  return 0;
}

function statusStillTracksLaunch(
  current: PidRecord,
  record: PidRecord,
  isAlive: LifecycleRuntimeDeps["isProcessAlive"],
): boolean {
  return (
    sameTrackedUiRecord(current, record) &&
    (current.nativeAppRuntime !== true || isAlive(current.pid))
  );
}

function describeTrackedStatus(
  record: PidRecord,
  health: HealthProbeResult,
  sameLaunch: boolean,
  fromTrackedProcess: boolean,
): {
  readonly addressKnown: boolean;
  readonly health: HealthProbeResult;
  readonly outcome: "reported" | "health-unavailable" | "identity-unverified";
} {
  const matched = sameLaunch && statusHealthMatches(record, health);
  const identityUnverified = !sameLaunch || (health.reachable && !matched);
  const ownedHealth = matched ? health : { reachable: false, version: undefined };
  return {
    addressKnown: matched || (sameLaunch && fromTrackedProcess && !health.reachable),
    health: ownedHealth,
    outcome: statusOutcome(identityUnverified, ownedHealth),
  };
}

function statusOutcome(
  identityUnverified: boolean,
  health: HealthProbeResult,
): "reported" | "health-unavailable" | "identity-unverified" {
  if (identityUnverified) return "identity-unverified";
  return health.diagnostics === undefined ? "health-unavailable" : "reported";
}

async function cmdRestart(
  options: LifecycleOptions,
  io: CliIo,
  env: EnvSource,
  deps: LifecycleRuntimeDeps,
  cwd: string,
): Promise<LifecycleResult> {
  const stopped = await cmdStop(options, io, deps);
  if (stopped !== 0) return stopped;
  return cmdStart(options, io, env, deps, cwd);
}

function lifecycleHome(deps: LifecycleCliDeps): string {
  return (deps.homedir ?? defaultHomedir)();
}

function runtimeDeps(
  deps: LifecycleCliDeps,
  env: EnvSource,
  securityLogSink: SecurityLogSink | undefined,
  correlationId: string,
): LifecycleRuntimeDeps {
  const fetchImpl = deps.fetchImpl;
  const platform = deps.platform?.() ?? process.platform;
  return {
    nativeUiRuntime: deps.nativeUiRuntime,
    nodeVersion: deps.nodeVersion,
    home: lifecycleHome(deps),
    correlationId,
    spawnFn: deps.spawnFn ?? spawn,
    healthProbe:
      fetchImpl === undefined
        ? defaultHealthProbe
        : (url: string, timeoutMs?: number): Promise<HealthProbeResult> =>
            fetchHealthProbe(url, fetchImpl, timeoutMs),
    sleep:
      deps.sleep ??
      ((ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))),
    isProcessAlive: deps.isProcessAlive ?? defaultIsProcessAlive,
    killProcess: deps.killProcess ?? safeKillProcess,
    isPortAvailable: deps.isPortAvailable ?? defaultIsPortAvailable,
    openExternal:
      deps.openExternal ??
      ((url: string, handoffDirectory?: string): Promise<void> =>
        defaultOpenExternal(url, platform, env, handoffDirectory, securityLogSink)),
    platform,
    killWindowsTree: deps.killWindowsTree,
    processEnv: deps.processEnv,
    securityLogSink,
    settleStatusEvidence: deps.settleStatusEvidence,
    verifyLaunchIdentity: deps.verifyLaunchIdentity,
    launchWitnessHeld: deps.launchWitnessHeld,
    readCommandLine: deps.readCommandLine,
    readStartupSign: deps.readStartupSign,
    recordFailure: deps.recordFailure,
    noteLeftRunning: deps.noteLeftRunning,
  };
}

// Wraps parseLifecycleArgs with the LauncherError conversion required by #KEIKO-0330:
// a STATE_DIR_ESCAPE surfaced inside `resolveContainedStateDir` becomes a clean stderr
// line plus non-zero exit ("refuse" sentinel), never an uncaught throw from the CLI.
type ParseOutcome =
  | { readonly kind: "options"; readonly value: LifecycleOptions }
  | { readonly kind: "help" }
  | { readonly kind: "usage" }
  | { readonly kind: "refuse"; readonly message: string; readonly code: string };

function parseWithStateDirGuard(
  command: LifecycleCommand,
  args: readonly string[],
  cwd: string,
  env: EnvSource,
  home: string,
): ParseOutcome {
  try {
    const parsed = parseLifecycleArgs(args, cwd, env, home);
    // #4491: only a start would hand the UI process a state directory it refuses. A restart checks
    // before it stops Keiko; a start checks once it knows it launches a new UI process.
    if (parsed.kind === "options" && command === "restart") {
      assertStartFolders(cwd, parsed.value.stateDir, env);
    }
    return parsed;
  } catch (e) {
    if (e instanceof LauncherError)
      return { kind: "refuse", message: `${e.message}\n`, code: e.code };
    throw e;
  }
}

function lifecycleInvocationCorrelationId(env: EnvSource): string {
  return installLayoutOverrideEvidence(env)?.correlationId ?? randomUUID();
}

function refusedAtParse(
  outcome: Extract<ParseOutcome, { readonly kind: "refuse" }>,
  io: CliIo,
  recordFailure: LifecycleRuntimeDeps["recordFailure"],
): number {
  io.err(outcome.message);
  const reason = placementRefusalReason(outcome.code);
  if (reason !== undefined) startFailed({ recordFailure }, reason);
  return 1;
}

/** Why a start launched nothing although the installed version may be perfectly fine. */
const LAUNCHED_NOTHING: ReadonlySet<LaunchFailureReason> = new Set([
  "port-in-use",
  "stale-shutdown-request",
  "invalid-launch-id",
  "state-dir",
  "state-dir-in-start-folder",
  "stop-failed",
  "lifecycle-busy",
  "disk-full",
  "data-folder-not-writable",
]);

export async function runLifecycleCli(
  command: LifecycleCommand,
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps: LifecycleCliDeps = {},
): Promise<number> {
  if (env[PACKAGE_ACTIVATION_ENV] === undefined) return runLifecycle(command, args, io, env, deps);
  // An update judges the new version by this start, so it has to know a start that never began and
  // one whose UI still lives.
  const noted = { launchedNothing: false, leftRunning: false };
  const code = await runLifecycle(command, args, io, env, {
    ...deps,
    recordFailure: (reason) => {
      noted.launchedNothing = LAUNCHED_NOTHING.has(reason);
      deps.recordFailure?.(reason);
    },
    noteLeftRunning: () => {
      noted.leftRunning = true;
    },
  });
  if (code !== 0 && noted.leftRunning) return LEFT_RUNNING_EXIT_CODE;
  return code !== 0 && noted.launchedNothing ? NOTHING_LAUNCHED_EXIT_CODE : code;
}

function lifecycleLogContext(
  command: LifecycleCommand,
  stateDir: string,
  home: string,
  env: EnvSource,
  deps: LifecycleCliDeps,
): {
  readonly correlationId: string;
  readonly securityLogSink: SecurityLogSink | undefined;
  readonly reservationLogSink: SecurityLogSink | undefined;
  readonly shortcutStartUiDataDir?: string | null | undefined;
} {
  const correlationId = lifecycleInvocationCorrelationId(env);
  const factory = deps.securityLogSinkFactory;
  const injected = bindSecurityLogCorrelation(deps.securityLogSink, correlationId);
  if (deps.shortcutArgs !== undefined) {
    const folders = { stateDir, uiDataDir: shortcutUiDataDir(env) };
    const sink = createShortcutControlLogSink(folders, home, factory, correlationId) ?? injected;
    return {
      correlationId,
      securityLogSink: sink,
      reservationLogSink: sink,
      shortcutStartUiDataDir: command === "start" ? folders.uiDataDir : undefined,
    };
  }
  const securityLogSink = injected ?? createCliSecurityLogSink(stateDir, factory, correlationId);
  if (command === "status") {
    const controlSink = createIndependentCliControlLogSink(stateDir, home, factory, correlationId);
    writeInstallLayoutOverrideEvidence(controlSink, env);
    return { correlationId, securityLogSink, reservationLogSink: controlSink ?? injected };
  }
  writeInstallLayoutOverrideEvidenceWithFactory(factory, stateDir, env);
  return { correlationId, securityLogSink, reservationLogSink: securityLogSink };
}

function shortcutFoldersAvailable(context: ShortcutStartContext): boolean {
  const { options, io, env, deps, cwd, reservationLogSink } = context;
  try {
    recheckShortcutLocation(cwd, options.stateDir, env, deps.home);
  } catch (error) {
    const message =
      error instanceof LauncherError
        ? error.message
        : "keiko start: the shortcut's folders could not be checked. Check access and try again.";
    io.err(`${message}\n`);
    emitLifecycleHealth(reservationLogSink, "start", "state-dir-unavailable", false);
    return false;
  }
  return true;
}

function startWithShortcutLocation(context: ShortcutStartContext): Promise<LifecycleResult> {
  const { options, io, env, deps, cwd } = context;
  const checkShortcutFolders = (): boolean => shortcutFoldersAvailable(context);
  if (!checkShortcutFolders()) return Promise.resolve(startFailed(deps, "state-dir"));
  writeInstallLayoutOverrideEvidence(deps.securityLogSink, env);
  return cmdStart(options, io, env, { ...deps, checkShortcutFolders }, cwd);
}

interface ShortcutStartContext {
  readonly options: LifecycleOptions;
  readonly io: CliIo;
  readonly env: EnvSource;
  readonly deps: LifecycleRuntimeDeps;
  readonly cwd: string;
  readonly reservationLogSink: SecurityLogSink | undefined;
}

/** The options of a command to run, or the exit code of one that ends at its arguments. */
function admittedOptions(
  outcome: ParseOutcome,
  command: LifecycleCommand,
  io: CliIo,
  recordFailure: LifecycleCliDeps["recordFailure"],
): LifecycleOptions | number {
  if (outcome.kind === "help") {
    io.out(USAGE);
    return 0;
  }
  if (outcome.kind === "refuse") return refusedAtParse(outcome, io, recordFailure);
  if (outcome.kind === "usage" || misplacedOrderFlag(command, outcome.value)) {
    io.err(USAGE);
    return 2;
  }
  return outcome.value;
}

async function runLifecycle(
  command: LifecycleCommand,
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps: LifecycleCliDeps,
): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const home = (deps.homedir ?? defaultHomedir)();
  const outcome = parseWithStateDirGuard(command, args, cwd, env, home);
  const options = admittedOptions(outcome, command, io, deps.recordFailure);
  if (typeof options === "number") return options;
  const log = lifecycleLogContext(command, options.stateDir, home, env, deps);
  const { reservationLogSink, shortcutStartUiDataDir } = log;
  const failed: { reason?: LaunchFailureReason } = {};
  const recordFailure = (reason: LaunchFailureReason): void => {
    failed.reason = reason;
    deps.recordFailure?.(reason);
  };
  const fullDeps = runtimeDeps(
    { ...deps, recordFailure },
    env,
    log.securityLogSink,
    log.correlationId,
  );
  const operation =
    shortcutStartUiDataDir !== undefined
      ? (): Promise<LifecycleResult> =>
          startWithShortcutLocation({ options, io, env, deps: fullDeps, cwd, reservationLogSink })
      : lifecycleHandlers(options, io, env, fullDeps, cwd)[command];
  const result = await guardedLifecycleInvocation(command, options, io, operation, {
    ...fullDeps,
    activation: env[PACKAGE_ACTIVATION_ENV] !== undefined,
    securityLogSink: reservationLogSink,
    shortcutUiDataDir: shortcutStartUiDataDir,
  });
  if (result === 1) explainBlockedStart(command, failed.reason, options, io, env, deps);
  return finishedOrSwitched(result, {
    args: deps.shortcutArgs ?? args,
    env: childEnv(env),
    stateDir: options.stateDir,
    cwd,
    err: io.err,
    spawnFn: deps.spawnFn,
  });
}

/** Steps that fail when a folder takes no write. Every other reason explains itself. */
const FOLDER_BOUND_FAILURES: ReadonlySet<LaunchFailureReason | undefined> = new Set([
  "state-dir",
  "stale-shutdown-request",
  "spawn-refused",
  "missing-child-pid",
  "pid-publication",
  "process-exited",
  "native-ownership",
]);

function mayBeFolderBound(
  command: LifecycleCommand,
  failure: LaunchFailureReason | undefined,
  shortcut: boolean,
): boolean {
  if (command !== "start" && command !== "restart") return false;
  // A shortcut's folders were refused for where they lie: nothing is written there.
  if (failure === "state-dir" && shortcut) return false;
  return FOLDER_BOUND_FAILURES.has(failure);
}

// The last word of a failed start: a full or locked folder explains the step that stopped it.
function explainBlockedStart(
  command: LifecycleCommand,
  failure: LaunchFailureReason | undefined,
  options: LifecycleOptions,
  io: CliIo,
  env: EnvSource,
  deps: Pick<LifecycleCliDeps, "recordFailure" | "blockedStartFolder" | "shortcutArgs">,
): void {
  if (!mayBeFolderBound(command, failure, deps.shortcutArgs !== undefined)) return;
  const named = env.KEIKO_UI_DATA_DIR;
  const dataDir = named === undefined || named === "" ? defaultUiDataDir(options.stateDir) : named;
  const check = deps.blockedStartFolder ?? blockedStartFolder;
  const reason = check([options.stateDir, dataDir]);
  if (reason === undefined) return;
  io.err(`keiko ${command}: ${blockedStartFolderSentence(reason)}\n`);
  deps.recordFailure?.(reason);
}

function lifecycleHandlers(
  options: LifecycleOptions,
  io: CliIo,
  env: EnvSource,
  deps: LifecycleRuntimeDeps,
  cwd: string,
): Readonly<Record<LifecycleCommand, () => Promise<LifecycleResult>>> {
  return {
    start: () => cmdStart(options, io, env, deps, cwd),
    stop: () => cmdStop(options, io, deps),
    status: () => guardedStatus(options, io, deps),
    restart: () => cmdRestart(options, io, env, deps, cwd),
  };
}

// `--launch-order` belongs to a start (and restart), `--unless-launched-after` to a stop.
function misplacedOrderFlag(command: LifecycleCommand, options: LifecycleOptions): boolean {
  const starts = command === "start" || command === "restart";
  return (
    (options.launchOrder !== undefined && !starts) ||
    (options.unlessLaunchedAfter !== undefined && command !== "stop")
  );
}

interface GuardedCommand {
  readonly command: LifecycleCommand;
  readonly options: LifecycleOptions;
  readonly io: CliIo;
  readonly operation: () => Promise<LifecycleResult>;
  readonly deps: ReservationDeps;
}

type ReservationDeps = Pick<
  LifecycleRuntimeDeps,
  "home" | "recordFailure" | "sleep" | "isProcessAlive" | "healthProbe"
> &
  EndpointReader & {
    readonly activation: boolean;
    readonly shortcutUiDataDir: string | null | undefined;
  };

function reportPendingLaunch(io: CliIo, options: LifecycleOptions, record: PidRecord): void {
  const sign =
    record.launchId === undefined
      ? undefined
      : readUiStartupSign(options.stateDir, record.launchId);
  if (sign?.upgrading === true) {
    io.out(DATA_UPGRADE_WAIT_NOTICE);
    return;
  }
  io.out(
    `Waiting for the current Keiko command to finish (tracked process id ${String(record.pid)}). ` +
      "Run `keiko status` with the same state folder to check readiness.\n",
  );
}

// A busy status is a read-only snapshot. Never clean up tracking, open a target log, or
// attribute health from the requested address to a different launch.
async function statusDuringLaunch(context: GuardedCommand, record: PidRecord): Promise<number> {
  const { options, deps, io } = context;
  const endpoint = trackedEndpointOptions(options, deps, record);
  const health = await deps.healthProbe(healthUrl(endpoint));
  const current = readPidRecord(pidFile(options), true);
  const sameLaunch = sameTrackedUiRecord(current, record) && deps.isProcessAlive(record.pid);
  return presentStatus(io, deps, record, endpoint, health, {
    sameLaunch,
    fromTrackedProcess: endpoint !== options,
    duringLaunch: true,
  });
}

async function underLifecycleGuard(
  context: GuardedCommand,
  expected?: PidRecord,
): Promise<LifecycleResult | undefined> {
  const { command, options, operation, deps, io } = context;
  const path = pidFile(options);
  const result = await withUiLifecycleGuard(
    options.stateDir,
    command !== "status",
    async () => {
      if (expected !== undefined && !sameTrackedUiRecord(readPidRecord(path, true), expected)) {
        if (command === "stop" && lifecycleTracking(path).kind === "absent")
          return stoppedStatus(io);
        io.err("Keiko changed while waiting. Run `keiko status` to check the current launch.\n");
        return startFailed(deps, "lifecycle-busy");
      }
      return operation();
    },
    deps.home,
    { requireResolvedState: true, shortcutUiDataDir: deps.shortcutUiDataDir },
  );
  if (result.kind === "complete") return result.value;
  if (result.kind === "absent") return stoppedStatus(io);
  return undefined;
}

// A second command can observe a published launch, but only the lifecycle owner may mutate
// it. Queue ordinary starts and stops for this generation, rechecking it under the guard. A
// fenced stop still has to pass its order check. Never queue a restart or a package switch.
async function pollLifecycleOwner(
  context: GuardedCommand,
  record: PidRecord,
  path: string,
): Promise<LifecycleResult | undefined> {
  const { options, deps } = context;
  const deadline = performance.now() + Math.max(START_CEILING_MS, options.startTimeoutMs);
  while (performance.now() < deadline) {
    await deps.sleep(500);
    const result = await underLifecycleGuard(context, record);
    if (result !== undefined) return result;
    if (!sameTrackedUiRecord(readPidRecord(path, true), record)) break;
  }
  return undefined;
}

async function waitForLifecycleOwner(
  context: GuardedCommand,
): Promise<LifecycleResult | undefined> {
  const { command, options, io, deps } = context;
  if (command === "restart" || deps.activation || deps.shortcutUiDataDir !== undefined)
    return undefined;
  const path = pidFile(options);
  const record = readPidRecord(path, true);
  if (record?.launchId === undefined || !deps.isProcessAlive(record.pid)) return undefined;
  if (command === "status") return statusDuringLaunch(context, record);
  emitNativeUiOwnership(deps.securityLogSink, "reservation", "held");
  reportPendingLaunch(io, options, record);
  return pollLifecycleOwner(context, record, path);
}

async function guardedLifecycleInvocation(
  command: LifecycleCommand,
  options: LifecycleOptions,
  io: CliIo,
  operation: () => Promise<LifecycleResult>,
  deps: ReservationDeps,
): Promise<LifecycleResult> {
  try {
    const context = { command, options, io, operation, deps };
    const result = (await underLifecycleGuard(context)) ?? (await waitForLifecycleOwner(context));
    if (result !== undefined) return result;
  } catch (error) {
    if (error instanceof LauncherError && error.code === "SHORTCUT_GUARD_OVERLAP") {
      io.err(`${error.message}\n`);
      emitLifecycleHealth(deps.securityLogSink, "start", "state-dir-unavailable", false);
      return startFailed(deps, "state-dir");
    }
    const reason =
      error instanceof UiLifecycleTrackingError
        ? "UI lifecycle ownership remains uncertain"
        : `UI lifecycle operation failed (${securityErrorKind(error)})`;
    io.err(`keiko: ${reason}; tracking retained.\n`);
    emitNativeUiOwnership(deps.securityLogSink, "reservation", "held", error);
    deps.recordFailure?.("native-ownership");
    return 1;
  }
  io.err(
    "keiko: another UI lifecycle operation is still in progress. Run `keiko status` with the same state folder and try again.\n",
  );
  emitNativeUiOwnership(deps.securityLogSink, "reservation", "held");
  deps.recordFailure?.("lifecycle-busy");
  return 1;
}
