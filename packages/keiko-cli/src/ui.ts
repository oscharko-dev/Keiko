import {
  bindProcessScope,
  currentProcessId,
  currentProcessScopeKind,
  currentProcessScopeObservation,
} from "@oscharko-dev/keiko-security/process-scope";
import {
  isStorageReadOnlyError,
  startTempRecovery,
  tempHandoffFailures,
} from "@oscharko-dev/keiko-security";
import { createNativeProcessScope } from "@oscharko-dev/keiko-security/native-process-scope";
// `keiko ui` — launches the local Wave 1 UI BFF (ADR-0011). It resolves the packaged static export
// (dist/ui/static) and the precomputed CSP hashes (dist/ui/csp-hashes.json) relative to this
// compiled module, builds the CSP, starts createUiServer bound to 127.0.0.1 only, prints the local
// URL, and keeps running until the process is signalled. Exit 2 on a usage error (bad --host/--port
// or a flag missing its value), 1 when the static export is not present (the package was built with
// `npm run build` but not `npm run build:ui`).
//
// ADR-0013 D2 site 1 — Detect-and-re-exec guard. Node 22.0–22.11 builds require
// --experimental-sqlite to import node:sqlite; the governed Node.js 24 LTS line loads it without
// the flag. The guard tries
// the import; on failure it re-spawns the current process with --experimental-sqlite prepended,
// inheriting stdio and forwarding SIGINT/SIGTERM to the child, then propagates the child's exit
// code. Injected-test invocations skip the guard entirely.

import type { Server } from "node:http";
import { existsSync, fstatSync, readFileSync, unwatchFile, watchFile } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { blockedStartFolder, blockedStartFolderSentence } from "./start-folder-check.js";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawn, type SpawnOptions, type ChildProcess } from "node:child_process";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { UpdateInstallModeKind } from "@oscharko-dev/keiko-contracts";
import type { ActivityLogReadinessSnapshot } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  activityLogEvent,
  classifyErrorKind,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { DEFAULT_UI_PORT, UI_HOST } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import type {
  BuildHandlerDepsOptions,
  ImportLegacyUpdateAuditSnapshotOptions,
  LegacyUpdateAuditImportOutcome,
  PortableHandoffShutdownRequest,
  RuntimeLoopbackListener,
  ServerLogThreshold,
  ServerLogSink,
  UiHandlerDeps,
  UiServerDeps,
  UpdateStartupRecoveryCurrent,
  UpdateStartupRecoveryPort,
} from "@oscharko-dev/keiko-server";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import {
  resolveLaunchInstallLayout,
  writeInstallLayoutOverrideEvidence,
  writeInstallLayoutOverrideEvidenceWithFactory,
} from "./install-layout.js";
import { launcherSecretFilePath } from "./launcher-handoff-file.js";
// GEN-PERF-CLI-001 — the server module graph (routes, local-knowledge/sqlite wiring,
// ws, …) loads on FIRST USE, not when this module is parsed. The CLI barrel evaluates
// ui.ts on every `keiko` invocation, and this one eager import accounted for most of
// the measured ~410ms per-command module-loading tax (`keiko --version` included).
// Only type imports may reference the package at module scope here.
import { loadSecurity, loadServer as loadServerModule } from "./lazy-modules.js";
import { currentNodeSupport } from "./node-support.js";
import { holdLaunchWitness, launchWitnessAddress } from "./ui-launch-witness.js";
import { beginUiStartupProgress, type UiStartupProgress } from "./ui-startup-progress.js";
import {
  uiStartRefusalOf,
  uiStartRefusalSentence,
  type UiStartRefusal,
} from "./ui-start-refusal.js";
import {
  processExitingActivityLogEvent,
  processFatalActivityLogEvent,
  type ProcessExitReason,
} from "./process-activity-log.js";
import type { CliIo } from "./runner.js";
import type { CliSecurityLogSinkFactory } from "./security-log.js";
import { createBrowserHandoffPoll } from "./ui-browser-handoff.js";
import { LauncherError } from "./launcher-platforms.js";
import {
  assertLogsFolderIsNoLink,
  defaultUiDataDir,
  isKeikoUiLaunchId,
  KEIKO_UI_LAUNCH_ID_ENV,
  peekShutdownRequest,
  writeOpenPrograms,
  writeShutdownRequest,
} from "./state-paths.js";

const ALLOWED_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);
const KEIKO_PROCESS_TITLE = "Keiko";
const SQLITE_FLAG = "--experimental-sqlite";
// Deliberately a closed allowlist: repo-local .env discovery must not import KEIKO_*
// runtime configuration because the UI may be launched from an untrusted project root.
// FIGMA_ACCESS_TOKEN is the documented Figma connector exception (#751); it is consumed
// server-side only and never sent to the browser.
const LOCAL_DOTENV_ENV_NAME_ALLOWLIST: ReadonlySet<string> = new Set(["FIGMA_ACCESS_TOKEN"]);
const DEFAULT_STATE_DIR = ".keiko";

export type { ProcessExitReason } from "./process-activity-log.js";

const PROCESS_HEARTBEAT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "process.heartbeat",
  category: "process",
  owner: "keiko-cli",
  emitter: "ui.writeHeartbeat",
  fields: {
    tempHandoffFailures: { type: "integer", dataClass: "count", required: false },
    rssBytes: { type: "integer", dataClass: "count", required: true },
    heapUsedBytes: { type: "integer", dataClass: "count", required: true },
    heapTotalBytes: { type: "integer", dataClass: "count", required: true },
    externalBytes: { type: "integer", dataClass: "count", required: true },
    eventLoopDelayP99Ms: { type: "number", dataClass: "duration", required: true },
    processScopeState: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["local", "ready", "unavailable", "unprobed"],
    },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["process-stall", "memory-pressure"],
  proofIds: ["process.heartbeat.resources", "process.heartbeat.event-loop"],
  releaseImpact: "patch",
});

const PROCESS_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "process.started",
  category: "process",
  owner: "keiko-cli",
  emitter: "ui.reportProcessStarted",
  fields: {
    tempRemoved: { type: "integer", dataClass: "count", required: false },
    tempRetained: { type: "integer", dataClass: "count", required: false },
    tempFailed: { type: "integer", dataClass: "count", required: false },
    nodeVersion: { type: "string", dataClass: "safe-version", required: true, maxLength: 64 },
    platform: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: [
        "aix",
        "android",
        "cygwin",
        "darwin",
        "freebsd",
        "haiku",
        "linux",
        "netbsd",
        "openbsd",
        "sunos",
        "win32",
      ],
    },
    arch: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: [
        "arm",
        "arm64",
        "ia32",
        "loong64",
        "mips",
        "mipsel",
        "ppc",
        "ppc64",
        "riscv64",
        "s390",
        "s390x",
        "x64",
      ],
    },
    // Whether this Node.js is inside the range the package's own manifest declares (`engines`).
    // npm only warns, so a plain installation could run unsupported unnoticed; never a refusal.
    nodeSupport: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["supported", "unsupported", "unknown"],
    },
    host: { type: "string", dataClass: "closed-enum", required: true, values: ["127.0.0.1"] },
    port: { type: "integer", dataClass: "count", required: true },
    stateDirSource: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["default", "env-override", "cli-flag"],
    },
    logLevel: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["debug", "info", "warn", "error", "silent"],
    },
    installMode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "package-manager",
        "portable-managed",
        "portable-bootstrap",
        "portable-setup-failed",
        "portable-it-managed",
      ],
    },
    installModeErrorKind: {
      type: "string",
      dataClass: "error-kind",
      required: false,
      maxLength: 64,
    },
    gatewayProviderCount: { type: "integer", dataClass: "count", required: false },
    // Whether this launched UI process could record its startup sign of life for the launcher that
    // waits on it (#4358, ui-startup-progress.ts). Absent when no launcher asked for one.
    startupSign: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["reported", "record-unavailable", "write-failed"],
    },
    // Windows: this launch could not hold its named pipe (ui-launch-witness.ts), so a stop needs the
    // process query to identify it. Absent when it holds it, and on every other platform.
    launchWitness: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["unavailable"],
    },
    processScope: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["local", "outer-native", "outer-unprobed"],
    },
    processScopeState: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["local", "ready", "unavailable", "unprobed"],
    },
  },
  causal: "none",
  lifecycle: "start",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["process-startup", "install-mode-probe-failed"],
  proofIds: [
    "process.started.runtime",
    "process.started.configuration",
    "process.started.temp-recovery",
  ],
  releaseImpact: "patch",
});

const LEGACY_UPDATE_IMPORT_DEFERRED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.runtime.legacy-import-deferred",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "ui.importLegacyAuditAfterRecovery",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "source-unsafe",
        "source-too-large",
        "source-invalid",
        "source-mutated",
        "destination-unsafe",
        "destination-too-large",
        "destination-invalid",
        "destination-mutated",
        "append-failed",
        "durability-uncertain",
      ],
    },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["legacy-update-audit-import"],
  proofIds: ["update.runtime.legacy-import-deferred.reason"],
  releaseImpact: "patch",
});

const USAGE = `Usage:
  keiko ui [--port PORT] [--host 127.0.0.1|localhost] [--evidence-dir PATH] [--config PATH] [--ui-db PATH] [--launch-id ID]

Launches the local Keiko UI on the loopback interface and prints its URL. The server
binds 127.0.0.1 only and serves the packaged UI assets (built with \`npm run build:ui\`).
`;

export interface UiCliArgs {
  readonly port: number;
  readonly host?: "127.0.0.1" | "localhost";
  readonly evidenceDir: string | undefined;
  readonly config: string | undefined;
  readonly uiDbPath: string | undefined;
  readonly launchId?: string;
  /** Internal native-launcher handoff; never an environment-supplied process identity. */
  readonly runtimeOwner?: true;
}

type UiParseResult = UiCliArgs | "help" | null;
type UiFlag = "--port" | "--host" | "--evidence-dir" | "--config" | "--ui-db" | "--launch-id";

interface RawUiOptions {
  portRaw?: string | undefined;
  hostRaw?: string | undefined;
  evidenceRaw?: string | undefined;
  configRaw?: string | undefined;
  uiDbRaw?: string | undefined;
  launchIdRaw?: string | undefined;
  runtimeOwner?: true;
}

// Test seam: inject a server factory and the resolved asset paths so unit tests never bind a real
// socket or require a built dist/. Defaults resolve the packaged assets relative to this module.
export interface UiCliDeps {
  readonly recoverTemp?: (() => ReturnType<typeof startTempRecovery>) | undefined;
  /** Runs once, before this server accepts its first request; a start that never does skips it. */
  readonly onServing?: (() => void) | undefined;
  // Process-local harness seam. Production callers leave this undefined and retain the default
  // buildUiHandlerDeps composition; E2E callers may replace dependency construction without
  // replacing the real listener, readiness gate, CSP/static serving, or shutdown lifecycle.
  readonly buildHandlerDeps?: ((options: BuildHandlerDepsOptions) => UiHandlerDeps) | undefined;
  readonly createServer?: (deps: {
    staticRoot: string;
    csp: string;
    // KEIKO-0439: the live CSP source the CLI builds via `createLiveCspSource`. Forwarding the
    // ACCESSOR (not `.csp()` evaluated once at startup) lets the server survive a rebuild/restart
    // race — server.ts uses `(await deps.cspProvider?.()) ?? deps.csp` to pick the freshest header,
    // so `csp` stays as the compatibility snapshot and `cspProvider` supplies the live reads.
    cspProvider?: (() => string | Promise<string>) | undefined;
    port: number;
    handlerDeps: UiHandlerDeps;
    readiness?: (() => boolean) | undefined;
  }) => Server | Promise<Server>;
  readonly staticRoot?: string;
  readonly hashesFile?: string;
  // ADR-0013 D2 — test seams for the re-exec guard. `sqliteProbe` returns true when node:sqlite
  // loads without the flag; spawnFn replaces child_process.spawn so we can drive the branch
  // synchronously in tests without ever forking a real process.
  readonly sqliteProbe?: () => boolean;
  readonly spawnFn?: SpawnFn;
  // Test seam: returns the current execArgv. Defaults to process.execArgv. Tests override this
  // so the vitest worker's own --experimental-sqlite does not short-circuit the guard.
  readonly currentExecArgv?: () => readonly string[];
  // Test seam for local .env discovery. Defaults to process.cwd().
  readonly cwd?: string | undefined;
  /** Test-harness seam scoped to governed local Git mutation subprocesses. */
  readonly localGitMutationEnv?: EnvSource | undefined;
  // Test seam for the process-lifecycle log lines (`process.started`/`process.exiting`/
  // `process.heartbeat`). The real path builds a file sink via `createFileServerLogSink`, which
  // the injected-server tests must not do (see `startUiServer`'s comment). Injecting a fake sink
  // here lets a test assert on the lifecycle events without loading the real server module graph
  // or writing outside its own fixture.
  readonly activityLog?: ServerLogSink | undefined;
  readonly activityLogSinkFactory?: CliSecurityLogSinkFactory | undefined;
  // Test seam for `process.started`'s install-mode probe (ADR-0173). On the real CLI launch path
  // this defaults to the real filesystem-based detector; injecting an override here — including
  // one that throws — drives `probeInstallModeKind`'s try/catch contract through `runUiCli` itself
  // without needing a real launch (which the injected-server path otherwise never probes at all).
  readonly installModeProbe?: () => Promise<UpdateInstallModeKind | undefined>;
  readonly updateStartupRecovery?: UpdateStartupRecoveryPort | undefined;
  // Test-only opt-in for startup-order assertions. Production loads the canonical importer from
  // keiko-server after the real listener and recovery proof are ready. An injected listener with
  // no explicit importer keeps the long-standing no-filesystem unit-test behavior.
  readonly importLegacyUpdateAuditSnapshot?:
    | ((
        options: ImportLegacyUpdateAuditSnapshotOptions,
      ) => LegacyUpdateAuditImportOutcome | Promise<LegacyUpdateAuditImportOutcome>)
    | undefined;
  // Test seam for the diagnostic-readiness self-check (#3532). The real launch runs keiko-server's
  // `checkActivityLogReadiness` before listening; the injected-server path runs this one instead,
  // or nothing when it is absent.
  readonly activityLogReadiness?: (() => ActivityLogReadinessSnapshot) | undefined;
}

interface LiveCspSource {
  readonly csp: () => string;
  readonly dispose: () => void;
}

interface CspMaterial {
  readonly hashes: readonly string[];
  readonly header: string;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  opts: SpawnOptions,
) => ChildProcess;

async function collectHtmlFiles(dir: string): Promise<readonly string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const parts = await Promise.all(
    entries.map(async (entry): Promise<readonly string[]> => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return collectHtmlFiles(full);
      return entry.name.endsWith(".html") ? [full] : [];
    }),
  );
  return parts.flat();
}

function parseHashList(raw: string): readonly string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === "string");
}

async function loadCspMaterial(staticRoot: string, hashesFile: string): Promise<CspMaterial> {
  const { buildCspHeader, extractInlineScriptHashes } = await loadServerModule();
  const htmlFiles = await collectHtmlFiles(staticRoot);
  const documents = await Promise.all(htmlFiles.map((file) => readFile(file, "utf8")));
  const runtimeHashes = extractInlineScriptHashes(documents);
  try {
    const raw = await readFile(hashesFile, "utf8");
    const storedHashes = parseHashList(raw);
    if (
      storedHashes.length === runtimeHashes.length &&
      storedHashes.every((hash, index) => hash === runtimeHashes[index])
    ) {
      return { hashes: storedHashes, header: buildCspHeader(storedHashes) };
    }
  } catch {
    // Fall back to the runtime export-derived hashes below.
  }
  return { hashes: runtimeHashes, header: buildCspHeader(runtimeHashes) };
}

function parsePort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) {
    return null;
  }
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : null;
}

function readFlagValue(args: readonly string[], index: number): string | null {
  const value = args[index + 1];
  return value === undefined || value.startsWith("--") ? null : value;
}

function isUiFlag(arg: string): arg is UiFlag {
  return (
    arg === "--port" ||
    arg === "--host" ||
    arg === "--evidence-dir" ||
    arg === "--config" ||
    arg === "--ui-db" ||
    arg === "--launch-id"
  );
}

function setRawUiOption(raw: RawUiOptions, flag: UiFlag, value: string): void {
  switch (flag) {
    case "--port":
      raw.portRaw = value;
      return;
    case "--host":
      raw.hostRaw = value;
      return;
    case "--evidence-dir":
      raw.evidenceRaw = value;
      return;
    case "--config":
      raw.configRaw = value;
      return;
    case "--ui-db":
      raw.uiDbRaw = value;
      return;
    case "--launch-id":
      raw.launchIdRaw = value;
      return;
  }
}

function collectUiOptions(args: readonly string[]): RawUiOptions | "help" | null {
  const raw: RawUiOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) return null;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--runtime-owner") {
      raw.runtimeOwner = true;
      continue;
    }
    if (!isUiFlag(arg)) return null;
    const value = readFlagValue(args, i);
    if (value === null) return null;
    setRawUiOption(raw, arg, value);
    i += 1;
  }
  return raw;
}

// Parses flags. Returns the parsed args, or null on any usage error (missing flag value, invalid
// port, or a host other than the two loopback names).
export function parseUiArgs(args: readonly string[]): UiParseResult {
  const raw = collectUiOptions(args);
  if (raw === "help" || raw === null) return raw;
  const { portRaw, hostRaw, evidenceRaw, configRaw, uiDbRaw, launchIdRaw } = raw;
  if (hostRaw !== undefined && !ALLOWED_HOSTS.has(hostRaw)) {
    return null;
  }
  if (launchIdRaw !== undefined && !isKeikoUiLaunchId(launchIdRaw)) {
    return null;
  }
  const port = portRaw === undefined ? DEFAULT_UI_PORT : parsePort(portRaw);
  if (port === null) {
    return null;
  }
  return {
    port,
    ...browserHost(hostRaw),
    evidenceDir: evidenceRaw,
    config: configRaw,
    uiDbPath: uiDbRaw,
    ...launchIdOption(launchIdRaw),
    ...(raw.runtimeOwner === undefined ? {} : { runtimeOwner: raw.runtimeOwner }),
  };
}

function browserHost(host: string | undefined): Pick<UiCliArgs, "host"> {
  if (host === undefined) return {};
  return { host: host === "localhost" ? "localhost" : "127.0.0.1" };
}

function launchIdOption(launchId: string | undefined): Pick<UiCliArgs, "launchId"> {
  return launchId === undefined ? {} : { launchId };
}

function defaultStaticRoot(cwd: string, env: EnvSource): string {
  const preferredLayout = resolveLaunchInstallLayout(cwd, env);
  if (preferredLayout !== undefined) return preferredLayout.staticRoot;
  // The root bin shim (`dist/cli/index.js`) surfaces `KEIKO_UI_STATIC_ROOT` so the
  // cli package does not have to know its own installation layout. The
  // import.meta.url fallback preserves the standalone behaviour for callers that
  // construct UiCliDeps without going through the bin shim (e.g. in tests).
  const fromEnv = env.KEIKO_UI_STATIC_ROOT;
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "ui", "static");
}

function parseEnvValue(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value.at(-1);
    if ((first === `"` && last === `"`) || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function loadLocalKeikoEnv(cwd: string, env: EnvSource): EnvSource {
  const file = join(cwd, ".env");
  if (!existsSync(file)) {
    return env;
  }
  const merged: Record<string, string | undefined> = { ...env };
  const text = readFileSync(file, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    if (!LOCAL_DOTENV_ENV_NAME_ALLOWLIST.has(key)) continue;
    if (merged[key] !== undefined) continue;
    merged[key] = parseEnvValue(line.slice(equals + 1));
  }
  return merged;
}

function resolveUiConfigPath(parsed: UiCliArgs, env: EnvSource): string | undefined {
  return parsed.config ?? env.KEIKO_CONFIG_FILE;
}

function hasEnvValue(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function resolveRuntimeStateDir(cwd: string, env: EnvSource): string {
  const raw = env.KEIKO_STATE_DIR;
  if (hasEnvValue(raw)) {
    return isAbsolute(raw) ? raw : resolve(cwd, raw);
  }
  return resolve(cwd, DEFAULT_STATE_DIR);
}

// `process.started`'s label for how the state directory was resolved. `keiko ui` has no
// `--state-dir` flag today (unlike `keiko start`'s `lifecycle.ts`), so `cli-flag` is not yet
// reachable — it stays in the union so a future flag does not need a wire-format change, and so
// this stays the single source an agent reconstructing a run reads the label from.
export type StateDirSource = "default" | "env-override" | "cli-flag";

function resolveStateDirSource(env: EnvSource): StateDirSource {
  return hasEnvValue(env.KEIKO_STATE_DIR) ? "env-override" : "default";
}

// Takes the ALREADY-RESOLVED state directory rather than resolving its own: the activity-log sink
// opens `<stateDir>/logs` and must land in the same place the runtime env points the child at, so
// `resolveRuntimeStateDir` runs once per launch and both consumers read that one value.
function withDefaultLocalRuntimeStateEnv(
  stateDir: string,
  parsed: UiCliArgs,
  env: EnvSource,
  cwd: string,
): EnvSource {
  const next: Record<string, string | undefined> = {
    ...env,
    KEIKO_STATE_DIR: stateDir,
    KEIKO_UI_HOST: UI_HOST,
    KEIKO_UI_PORT: String(parsed.port),
    ...(parsed.launchId === undefined ? {} : { [KEIKO_UI_LAUNCH_ID_ENV]: parsed.launchId }),
  };
  if (parsed.uiDbPath === undefined && !hasEnvValue(next.KEIKO_UI_DATA_DIR)) {
    next.KEIKO_UI_DATA_DIR = defaultUiDataDir(stateDir);
  }
  if (!hasEnvValue(next.KEIKO_MEMORY_DIR)) {
    next.KEIKO_MEMORY_DIR = join(stateDir, "memory");
  }
  // Guarded on `parsed.evidenceDir`, unlike `KEIKO_MEMORY_DIR` above (which has no CLI flag
  // counterpart): an explicit `--evidence-dir` must win in the child's env too, the same way
  // `KEIKO_UI_DATA_DIR`'s default above is guarded on `parsed.uiDbPath`. Unlike the omit-when-
  // explicit shape that guard used to have, the resolved absolute flag value is now PROPAGATED
  // (resolved against `cwd` the same way `resolveRuntimeStateDir` resolves a relative
  // `--state-dir`): a child process that reads `KEIKO_EVIDENCE_DIR` directly, rather than
  // re-deriving `EvidenceStore`'s own precedence, must see the same directory the CLI itself
  // resolved `--evidence-dir` against, not its own default.
  if (parsed.evidenceDir !== undefined) {
    next.KEIKO_EVIDENCE_DIR = isAbsolute(parsed.evidenceDir)
      ? parsed.evidenceDir
      : resolve(cwd, parsed.evidenceDir);
  } else if (!hasEnvValue(next.KEIKO_EVIDENCE_DIR)) {
    next.KEIKO_EVIDENCE_DIR = join(stateDir, "evidence");
  }
  return next;
}

/**
 * `onListening` runs inside the listener's own callback, so it is over before the first request is
 * handled.
 */
async function listen(server: Server, port: number, onListening?: () => void): Promise<void> {
  await new Promise<void>((res, rej) => {
    // KEIKO-0858: the one-shot rejection listener must be removed once listen succeeds,
    // otherwise it stays wired as the server's ONLY 'error' listener — a settled
    // Promise's reject is a no-op, so a post-listen 'error' event was silently swallowed.
    // Guard removeListener: some test fakes stub Server with only `listen`/`once`.
    const onError = (error: Error): void => {
      rej(error);
    };
    server.once("error", onError);
    server.listen(port, UI_HOST, () => {
      if (typeof server.removeListener === "function") {
        server.removeListener("error", onError);
      }
      onListening?.();
      res();
    });
  });
}

// #2906 round 3 (comment 3865273692): the content-free class only, never the writable/attacker-
// controlled `Error.name` own-property this handler used to read directly — the SAME
// classification (`describeError`) `process-guards.ts`'s fatal path and every other diagnostics
// producer in this repository already goes through. Loaded lazily, exactly like every other
// keiko-server access from this file, so a healthy run never pays for it.
interface DurableServerErrorClassification {
  readonly errorClass: string;
  readonly code?: string | undefined;
  readonly frames?: readonly string[] | undefined;
  readonly causeChain?: readonly string[] | undefined;
}

type StartupRecoveryResult = Awaited<ReturnType<UpdateStartupRecoveryPort["reconcile"]>>;
type StartupRecoveryReason = NonNullable<StartupRecoveryResult["reason"]> | "unspecified";

const STARTUP_RECOVERY_ERROR_KINDS: Readonly<Record<StartupRecoveryReason, string>> = {
  interrupted: "PORTABLE_UPDATE_RECOVERY_INTERRUPTED",
  corrupt: "PORTABLE_UPDATE_RECOVERY_CORRUPT",
  incompatible: "PORTABLE_UPDATE_RECOVERY_INCOMPATIBLE",
  "persistence-failed": "PORTABLE_UPDATE_RECOVERY_PERSISTENCE_FAILED",
  unspecified: "PORTABLE_UPDATE_RECOVERY_REQUIRED",
};

class PortableStartupRecoveryRequiredError extends Error {
  public readonly code: string;

  public constructor(
    message: string,
    public readonly recoveryReason: StartupRecoveryReason,
    public readonly sessionId: string | undefined,
  ) {
    super(message);
    this.name = "PortableStartupRecoveryRequiredError";
    this.code = STARTUP_RECOVERY_ERROR_KINDS[recoveryReason];
  }
}

function startupRecoveryRequiredError(
  result: StartupRecoveryResult,
  message: string,
): PortableStartupRecoveryRequiredError {
  return new PortableStartupRecoveryRequiredError(
    message,
    result.reason ?? "unspecified",
    result.sessionId,
  );
}

async function classifyServerError(error: Error): Promise<DurableServerErrorClassification> {
  try {
    const { describeError } = await loadServerModule();
    return describeError(error);
  } catch {
    // The classifier itself failing to load must not prevent the fatal path below from running.
    return { errorClass: "Error" };
  }
}

function safeCliErrorKind(error: unknown): string {
  try {
    const candidate = error instanceof Error ? error.name : typeof error;
    return classifyErrorKind(candidate) ?? "unknown";
  } catch {
    return "unknown";
  }
}

function writeDurableServerErrorLog(
  activityLog: ServerLogSink | undefined,
  described: DurableServerErrorClassification,
  recovery?: PortableStartupRecoveryRequiredError,
): void {
  if (activityLog === undefined) return;
  activityLog.write(
    processFatalActivityLogEvent({
      kind: "server-error",
      failureKind: described.code ?? described.errorClass,
      ...(recovery === undefined
        ? {}
        : {
            recoveryReason: recovery.recoveryReason,
            ...(recovery.sessionId === undefined ? {} : { sessionId: recovery.sessionId }),
          }),
      ...(described.frames === undefined ? {} : { frames: described.frames }),
      ...(described.causeChain === undefined ? {} : { causeChain: described.causeChain }),
    }),
  );
}

// Bounded close, mirroring `waitForShutdown`'s SIGINT/SIGTERM grace-then-force sequence: idle
// connections drop immediately, any still-active connection is force-terminated once the grace
// window passes, and `onDone` fires exactly once either way. Guarded per-method so the ui.test.ts
// stub Server (`.listen`/`.once` only) degrades to calling `onDone` immediately instead of
// throwing on a missing `.close`.
function closeServerBounded(server: Server, onDone: () => void, graceMs: number): void {
  if (typeof server.close !== "function") {
    onDone();
    return;
  }
  let settled = false;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    onDone();
  };
  const timer = setTimeout(() => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    finish();
  }, graceMs);
  timer.unref();
  if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
  server.close(() => {
    finish();
  });
}

interface DurableServerErrorContext {
  readonly server: Server;
  readonly io: CliIo;
  readonly activityLog: ServerLogSink | undefined;
  readonly exit: (code: number) => void;
  readonly graceMs: number;
  readonly onFatalExit: (() => void) | undefined;
}

async function handleDurableServerError(
  context: DurableServerErrorContext,
  error: Error,
): Promise<void> {
  const described = await classifyServerError(error);
  context.io.err(`keiko ui: server error (${described.errorClass}).\n`);
  writeDurableServerErrorLog(context.activityLog, described);
  // The fatal branch ends the process too: it records `process.exiting` with reason
  // `fatal-exception` before the bounded close, so the server's own `close` event can no longer
  // relabel this crash as an ordinary `server-close`.
  context.onFatalExit?.();
  closeServerBounded(
    context.server,
    () => {
      context.exit(1);
    },
    context.graceMs,
  );
}

// KEIKO-0858 / #2906 round 3 (comment 3865273692): after listen() resolves, attach a DURABLE
// server-lifetime error listener. A post-listen `Server` 'error' event (descriptor exhaustion, an
// accept()-loop fault — distinct from a per-connection socket 'error', which this never sees)
// means the process can no longer be trusted to accept new work, so this no longer logs and
// leaves a falsely healthy process running: it writes the sanitized class through the existing
// activity/process log (when one is in scope) and drives the SAME bounded close-then-exit
// sequence `waitForShutdown`'s SIGINT/SIGTERM path already uses, tagged as a fatal, non-zero
// process end rather than a graceful one. Guarded so a stub Server (from tests) without `.on`
// does not throw; `exit` defaults to the real `process.exit` and is a test seam otherwise.
export function attachDurableServerErrorListener(
  server: Server,
  io: CliIo,
  activityLog?: ServerLogSink,
  exit: (code: number) => void = (code): void => process.exit(code),
  graceMs: number = SHUTDOWN_FORCE_CLOSE_GRACE_MS,
  onFatalExit?: () => void,
): void {
  if (typeof server.on !== "function") return;
  const context = { server, io, activityLog, exit, graceMs, onFatalExit };
  server.on("error", (error: Error) => {
    void handleDurableServerError(context, error);
  });
}

// `server.close()` only stops NEW connections — it waits forever for in-flight
// responses, and the BFF holds long-lived SSE streams (chat tokens, run events)
// that never end on their own. A SIGTERM with one chat tab open therefore hung
// the process until SIGKILL. After signalling close, idle keep-alive sockets are
// dropped immediately and any still-active connection (the SSE streams) is
// force-terminated once a bounded grace window has passed, so shutdown always
// completes; their `close` handlers still run, releasing subscriptions.
const SHUTDOWN_FORCE_CLOSE_GRACE_MS = 3_000;
const SHUTDOWN_REQUEST_POLL_MS = 250;

function watchShutdownRequest(
  peek: () => boolean,
  beginDrain: () => void,
  pollBrowserRequest?: () => void,
): ReturnType<typeof setInterval> | null {
  if (peek()) {
    beginDrain();
    return null;
  }
  const pollTimer = setInterval(() => {
    if (peek()) beginDrain();
    else pollBrowserRequest?.();
  }, SHUTDOWN_REQUEST_POLL_MS);
  pollTimer.unref();
  return pollTimer;
}

class ShutdownSession {
  private begun = false;
  private forceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly handleSigint = (): void => {
    this.beginDrain("sigint");
  };
  private readonly handleSigterm = (): void => {
    this.beginDrain("sigterm");
  };
  // A closed terminal (SIGHUP) is a shutdown like any other: without this listener Node's default
  // action killed the process with no `process.exiting` line and no loss summary.
  private readonly handleSighup = (): void => {
    this.beginDrain("sighup");
  };
  private readonly onClose = (): void => {
    if (this.begun) return;
    this.begun = true;
    writeProcessExiting(this.activity, "server-close");
    this.detachSignals();
    this.settle();
  };

  public constructor(
    private readonly server: Server,
    private readonly activity: WaitForShutdownActivity,
    private readonly forceCloseGraceMs: number,
    private readonly resolvePromise: () => void,
  ) {}

  public arm(): void {
    this.server.once("close", this.onClose);
    process.once("SIGINT", this.handleSigint);
    process.once("SIGTERM", this.handleSigterm);
    process.once("SIGHUP", this.handleSighup);
  }

  public watchRequest(peek: () => boolean): void {
    this.pollTimer = watchShutdownRequest(
      peek,
      () => {
        this.beginDrain("shutdown-request");
      },
      this.activity.pollBrowserRequest,
    );
  }

  public beginDrain(reason: ProcessExitReason): void {
    if (this.begun) return;
    this.begun = true;
    writeProcessExiting(this.activity, reason);
    this.detachSignals();
    this.server.removeListener("close", this.onClose);
    this.server.closeIdleConnections();
    this.forceTimer = setTimeout(() => {
      this.server.closeAllConnections();
    }, this.forceCloseGraceMs);
    this.forceTimer.unref();
    this.server.close(() => {
      this.settle();
    });
  }

  private detachSignals(): void {
    process.removeListener("SIGINT", this.handleSigint);
    process.removeListener("SIGTERM", this.handleSigterm);
    process.removeListener("SIGHUP", this.handleSighup);
  }

  private settle(): void {
    if (this.forceTimer !== null) clearTimeout(this.forceTimer);
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.forceTimer = null;
    this.pollTimer = null;
    this.resolvePromise();
  }
}

// Keeps the real-CLI process alive until a shutdown signal, shutdown-request sentinel, or server
// close. Resolves cleanly so the caller can return 0. Registered listeners are removed on resolve
// to prevent leaks.
export function waitForShutdown(
  server: Server,
  forceCloseGraceMs = SHUTDOWN_FORCE_CLOSE_GRACE_MS,
  activity: WaitForShutdownActivity = {},
): Promise<void> {
  return new Promise<void>((resolve) => {
    const session = new ShutdownSession(server, activity, forceCloseGraceMs, resolve);
    session.arm();
    const peek = activity.peekShutdownRequest;
    if (peek !== undefined) session.watchRequest(peek);
  });
}

// The reason label `process.exiting` carries (`ProcessExitReason`, process-activity-log.ts).
// `waitForShutdown`'s own handlers produce sigint/sigterm/sighup (in-process signals),
// shutdown-request (the pid-bound `<stateDir>/ui.shutdown` sentinel `keiko stop` writes — the
// Windows-safe channel, issue #3351), and server-close. The durable server-error listener produces
// `fatal-exception`, and the process `exit` fallback produces `process-exit` for an exit no other
// branch observed. Whichever branch runs first claims the one exit line through `ProcessExitLatch`.
export class ProcessExitLatch {
  private claimed = false;

  /** True exactly once: the caller that receives it writes the process's only exit line. */
  public claim(): boolean {
    if (this.claimed) return false;
    this.claimed = true;
    return true;
  }
}

// What `waitForShutdown` needs to report the process-lifecycle exit line and release the
// heartbeat resources `startUiServer` scheduled. All optional: the injected-server test path
// (and any direct unit test of `waitForShutdown` itself) may supply none of it.
export interface WaitForShutdownActivity {
  readonly activityLog?: ServerLogSink | undefined;
  readonly startedAt?: number | undefined;
  // Stops the heartbeat interval and disables its event-loop-delay histogram. Called on every
  // shutdown branch, before the log line — a stop that itself threw must not suppress the line.
  readonly onShutdown?: (() => void) | undefined;
  // The loaded server module's `closeFileServerLogSinks` (ADR-0173 export), threaded in by
  // `startUiServer` on the real launch path, where the module is already loaded. Closes every
  // registered file sink by resolved log directory — the same descriptor `activityLog.close?.()`
  // would close (`keiko ui` only ever opens one) — without needing a second reference to the
  // module here. Left `undefined` on the injected-server test path (and any direct unit test of
  // `waitForShutdown`), which never loads the real server module; `writeProcessExiting` falls back
  // to `activityLog.close?.()` in that case, since both close the same resource.
  readonly closeActivityLog?: (() => void) | undefined;
  // Issue #3351: `keiko stop` cannot deliver POSIX SIGTERM to another process on Windows
  // (`process.kill` is TerminateProcess). The parent writes `<stateDir>/ui.shutdown` bound to
  // this pid; this peek is how the child observes that request. Optional so injected-server
  // tests of `waitForShutdown` keep the signal-only contract.
  readonly peekShutdownRequest?: (() => boolean) | undefined;
  readonly pollBrowserRequest?: (() => void) | undefined;
  // Shared with the durable server-error listener and the process `exit` fallback so the process
  // writes exactly one `process.exiting` line, whichever branch runs first.
  readonly exitLatch?: ProcessExitLatch | undefined;
  // Runs once, immediately before the exit line: the real launch flushes the BFF's trailing
  // suppressed counts and persists the exit loss summary here (#3532). A throw is recorded as
  // `onShutdownErrorKind`, exactly like a failing `onShutdown`.
  readonly beforeExitEvidence?: (() => void) | undefined;
}

// The independent-channel idiom `knowledge-log.ts`'s `warnFailedKnowledgeLogSink` uses: when the
// line that would normally carry a failure kind cannot be written at all (no activity log in
// scope here), the report goes out on the one channel that does not depend on the log — a single,
// body-free `process.emitWarning`. Only the error's CLASS travels in `detail`, never a message.
function warnShutdownHookFailed(errorKind: string): void {
  try {
    process.emitWarning("Keiko UI shutdown hook failed; teardown may be incomplete.", {
      type: "KeikoUiShutdown",
      code: "KEIKO_SHUTDOWN_HOOK_FAILED",
      detail: `errorKind=${errorKind}`,
    });
  } catch {
    // The process warning channel is the last one there is; a report beyond it does not exist.
  }
}

// Runs one shutdown hook and returns the content-free class of what it threw, if anything.
function runShutdownHook(hook: (() => void) | undefined): string | undefined {
  try {
    hook?.();
    return undefined;
  } catch (error) {
    return safeCliErrorKind(error);
  }
}

function writeProcessExiting(activity: WaitForShutdownActivity, reason: ProcessExitReason): void {
  if (activity.exitLatch?.claim() === false) return;
  // A throwing onShutdown must not suppress this line (see WaitForShutdownActivity's doc
  // comment) — caught here rather than left to propagate into the SIGINT/SIGTERM/server-close
  // listener that calls this function, which would turn a heartbeat-teardown failure into an
  // uncaught exception on the shutdown path itself. The failure is not swallowed silently: it is
  // recorded on the very line it must not suppress, so an agent reconstructing this shutdown from
  // the log still sees it — and when there is no line to carry it (no activity log in scope),
  // `warnShutdownHookFailed` reports it on the independent process-warning channel instead, so a
  // heartbeat-teardown failure never vanishes with the shutdown path that produced it.
  // Only the error's CLASS is recorded, never its message: a message is foreign free text, and
  // the producer side never reads one — the same rule every other instrumentation site follows.
  // Both hooks always run: a failing heartbeat stop must never skip the exit evidence (the BFF's
  // trailing suppressed counts and the exit loss summary). The first failure's class is recorded.
  const onShutdownError = runShutdownHook(activity.onShutdown);
  const beforeExitError = runShutdownHook(activity.beforeExitEvidence);
  const onShutdownErrorKind = onShutdownError ?? beforeExitError;
  const { activityLog, startedAt, closeActivityLog } = activity;
  if (activityLog === undefined || startedAt === undefined) {
    if (onShutdownErrorKind !== undefined) warnShutdownHookFailed(onShutdownErrorKind);
    return;
  }
  activityLog.write(
    processExitingActivityLogEvent({
      reason,
      uptimeMs: Date.now() - startedAt,
      onShutdownErrorKind,
    }),
  );
  if (closeActivityLog !== undefined) {
    closeActivityLog();
  } else {
    activityLog.close?.();
  }
}

// Default probe: try to require node:sqlite. Any failure (ERR_UNKNOWN_BUILTIN_MODULE on early
// an older runtime, or a thrown ExperimentalWarning that escaped) means we need the flag. The require is
// guarded inside a try; we never throw past here.
function defaultSqliteProbe(): boolean {
  try {
    const req = createRequire(import.meta.url);
    req("node:sqlite");
    return true;
  } catch {
    return false;
  }
}

// Returns true if `--experimental-sqlite` is already on execArgv, meaning we are inside the child
// already and must not loop. Inspects both the supplied execArgv source (Node-level flags the
// parent inherited) AND NODE_OPTIONS (where the flag may live in env).
function alreadyFlagged(env: EnvSource, execArgv: readonly string[]): boolean {
  if (execArgv.includes(SQLITE_FLAG)) return true;
  const nodeOptions = env.NODE_OPTIONS;
  return typeof nodeOptions === "string" && nodeOptions.includes(SQLITE_FLAG);
}

// Re-spawns the current process with --experimental-sqlite prepended, inheriting stdio. Returns
// the exit code the child terminated with so the parent can propagate it.
async function reExecWithSqliteFlag(
  env: EnvSource,
  spawnFn: SpawnFn,
  cwd: string,
): Promise<number> {
  const entry = resolveLaunchInstallLayout(cwd, env)?.binPath ?? process.argv[1];
  if (entry === undefined) return 1;
  const childArgs: string[] = [SQLITE_FLAG, ...process.execArgv, entry, ...process.argv.slice(2)];
  const child = spawnFn(process.execPath, childArgs, {
    argv0: KEIKO_PROCESS_TITLE,
    stdio: "inherit",
  });
  const forwardSigint = (): void => {
    child.kill("SIGINT");
  };
  const forwardSigterm = (): void => {
    child.kill("SIGTERM");
  };
  process.on("SIGINT", forwardSigint);
  process.on("SIGTERM", forwardSigterm);
  return new Promise<number>((res) => {
    const removeForwarders = (): void => {
      process.removeListener("SIGINT", forwardSigint);
      process.removeListener("SIGTERM", forwardSigterm);
    };
    // Without this, an async spawn failure (EMFILE, revoked exec permission)
    // throws the unlistened 'error' event and crashes the sqlite re-exec guard
    // with a raw stack instead of a clean non-zero exit.
    child.once("error", () => {
      removeForwarders();
      res(1);
    });
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      removeForwarders();
      if (typeof code === "number") {
        res(code);
        return;
      }
      res(signal === null ? 1 : 128);
    });
  });
}

// Returns undefined when no re-exec is needed; returns the child's exit code when a re-exec
// happened. The guard never runs when an injected test factory bypasses the production loop, and
// it never re-loops once --experimental-sqlite is already in execArgv.
async function maybeReExecForSqlite(
  env: EnvSource,
  deps: UiCliDeps,
  cwd: string,
  runtimeOwner: boolean,
): Promise<number | undefined> {
  if (deps.createServer !== undefined) return undefined;
  const probe = deps.sqliteProbe ?? defaultSqliteProbe;
  // A replacement would have a different root identity and would lose the private native port.
  if (runtimeOwner) return probe() ? undefined : 1;
  const execArgv = (deps.currentExecArgv ?? ((): readonly string[] => process.execArgv))();
  if (alreadyFlagged(env, execArgv)) return undefined;
  if (probe()) return undefined;
  const spawnFn = deps.spawnFn ?? spawn;
  return reExecWithSqliteFlag(env, spawnFn, cwd);
}

function startWriteFailure(
  error: unknown,
  parsed: UiCliArgs,
  env: EnvSource,
  cwd: string,
): ReturnType<typeof blockedStartFolder> {
  if (isStorageReadOnlyError(error)) return "data-folder-not-writable";
  if (!shouldProbeDataFolder(error)) return undefined;
  const folder =
    parsed.uiDbPath === undefined ? env.KEIKO_UI_DATA_DIR : dirname(resolve(cwd, parsed.uiDbPath));
  return folder ? blockedStartFolder([resolve(cwd, folder)]) : undefined;
}

function shouldProbeDataFolder(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return (
    error.code === "EACCES" ||
    error.code === "EPERM" ||
    error.code === "EROFS" ||
    error.code === "ERR_SQLITE_ERROR"
  );
}

async function buildHandlerDepsOrReport(
  parsed: UiCliArgs,
  cwd: string,
  effectiveEnv: EnvSource,
  io: CliIo,
  localGitMutationEnv: EnvSource | undefined,
  updateStartupRecovery: UpdateStartupRecoveryPort | undefined,
  buildHandlerDeps: UiCliDeps["buildHandlerDeps"],
): Promise<UiHandlerDeps | number> {
  const { buildUiHandlerDeps, UiStoreError } = await loadServerModule();
  try {
    return (buildHandlerDeps ?? buildUiHandlerDeps)({
      configPath: resolveUiConfigPath(parsed, effectiveEnv),
      evidenceDir: parsed.evidenceDir,
      uiDbPath: parsed.uiDbPath,
      initialProjectPath: cwd,
      env: effectiveEnv,
      // `keiko ui` owns its Activity Log for the whole process, so its dispose seals it last.
      closeActivityLogOnDispose: true,
      ...(localGitMutationEnv === undefined ? {} : { localGitMutationEnv }),
      updateStartupRecovery,
      portableHandoffShutdown: createPortableHandoffShutdownTrigger({
        stateDir: resolveRuntimeStateDir(cwd, effectiveEnv),
        pid: currentProcessId(),
        launchId: effectiveEnv[KEIKO_UI_LAUNCH_ID_ENV],
      }),
    });
  } catch (error) {
    const reason = startWriteFailure(error, parsed, effectiveEnv, cwd);
    if (reason !== undefined) {
      io.err(`keiko ui: ${blockedStartFolderSentence(reason)}\n`);
      return 2;
    }
    if (error instanceof UiStoreError && uiStartRefusalOf(error) === undefined) {
      io.err(uiStoreRefusal(error));
      return 2;
    }
    throw error;
  }
}

// A store refusal names its closed code. Its message is part of the store's own code-authored
// vocabulary (fixed sentences over code-owned labels such as "UI database path"), never foreign
// error text or a path, so it stays as the operator's actionable explanation (#3532).
function uiStoreRefusal(error: InstanceType<LoadedServerModule["UiStoreError"]>): string {
  return `keiko ui: ${error.message} (${error.code})\n`;
}

export function createPortableHandoffShutdownTrigger(input: {
  readonly stateDir: string;
  readonly pid: number;
  readonly launchId: string | undefined;
}): (request: PortableHandoffShutdownRequest) => Promise<void> {
  return (request): Promise<void> => {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(request.sessionId) ||
      !/^[a-f0-9]{32}$/u.test(request.activationId) ||
      !isKeikoUiLaunchId(input.launchId ?? "") ||
      request.pid !== input.pid ||
      request.launchId !== input.launchId
    ) {
      return Promise.reject(new Error("Portable handoff shutdown identity is invalid."));
    }
    writeShutdownRequest(input.stateDir, input.pid, input.launchId);
    return Promise.resolve();
  };
}

function ensureStaticRoot(staticRoot: string, io: CliIo): boolean {
  if (existsSync(staticRoot)) {
    return true;
  }
  io.err(`keiko ui: UI assets not found at ${staticRoot}. Run \`npm run build:ui\` first.\n`);
  return false;
}

function parseUiArgsOrExit(args: readonly string[], io: CliIo): UiCliArgs | number {
  const parsed = parseUiArgs(args);
  if (parsed === "help") {
    io.out(USAGE);
    return 0;
  }
  if (parsed === null) {
    io.err(USAGE);
    return 2;
  }
  return parsed;
}

async function maybeWaitForShutdown(
  server: Server,
  deps: UiCliDeps,
  activity: WaitForShutdownActivity,
): Promise<void> {
  if (deps.createServer !== undefined) {
    return;
  }
  await waitForShutdown(server, SHUTDOWN_FORCE_CLOSE_GRACE_MS, activity);
}

// `process.heartbeat` fires roughly once a minute — frequent enough that an agent reconstructing a
// stuck run always finds one within a minute of the wedge, cheap enough to run for the life of the
// process without its own volume control.
const HEARTBEAT_INTERVAL_MS = 60_000;

// Narrowed to the four members this module actually calls, rather than the full Node
// `RecordableHistogram` shape `monitorEventLoopDelay()` returns (which structurally satisfies
// this interface with room to spare). The narrow shape is the injection seam
// `startProcessHeartbeat`'s `createHistogram` parameter uses: a test double only needs to
// implement these four methods to stand in for a real histogram.
interface EventLoopHistogram {
  enable(): void;
  disable(): void;
  reset(): void;
  percentile(percentile: number): number;
}
// `percentile()` reports nanoseconds; the log field is documented in milliseconds.
const NANOSECONDS_PER_MILLISECOND = 1_000_000;

// `monitorEventLoopDelay()` accumulates samples cumulatively until `reset()` is called (Node docs);
// left unreset, every later heartbeat's p99 would include every earlier interval's delay instead
// of describing only the interval since the previous tick. Reading the percentile BEFORE
// resetting, and resetting BEFORE the write, keeps each heartbeat interval-scoped: the value on
// the line reflects only the window since the last heartbeat, and a slow interval's delay never
// leaks into the next one (#2902 PR review).
function writeHeartbeat(activityLog: ServerLogSink, histogram: EventLoopHistogram): void {
  const memory = process.memoryUsage();
  const measuredDelayMs = histogram.percentile(99) / NANOSECONDS_PER_MILLISECOND;
  const eventLoopDelayP99Ms =
    Number.isFinite(measuredDelayMs) && measuredDelayMs >= 0 ? measuredDelayMs : 0;
  histogram.reset();
  activityLog.write(
    activityLogEvent(
      PROCESS_HEARTBEAT_OPERATION,
      { level: "info" },
      {
        tempHandoffFailures: tempHandoffFailures(),
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
        eventLoopDelayP99Ms,
        processScopeState: currentProcessScopeObservation(),
      },
    ),
  );
}

// Started once, right after `process.started` is written; stopped from the SAME callback that
// `waitForShutdown` invokes on every shutdown branch. `unref()`'d so it can never by itself keep a
// one-shot command alive, and only ever scheduled here — never at CLI module scope — preserving
// GEN-PERF-CLI-001's per-command budget. Exported so the interval/histogram lifecycle (started,
// produces a line, fully released on stop) can be unit-tested directly without booting a server.
// `createHistogram` defaults to the real `monitorEventLoopDelay`; tests inject a deterministic
// double through it to pin interval-scoping without depending on real event-loop timing.
export function startProcessHeartbeat(
  activityLog: ServerLogSink,
  intervalMs: number = HEARTBEAT_INTERVAL_MS,
  createHistogram: () => EventLoopHistogram = monitorEventLoopDelay,
  onTick?: () => void,
): () => void {
  const histogram = createHistogram();
  histogram.enable();
  const interval = setInterval(() => {
    writeHeartbeat(activityLog, histogram);
    // The heartbeat cadence also re-evaluates readiness and persists a changed loss summary
    // (#3532). A throwing hook must not stop the heartbeat itself; its class is reported on the
    // independent process-warning channel.
    const tickErrorKind = runShutdownHook(onTick);
    if (tickErrorKind !== undefined) warnShutdownHookFailed(tickErrorKind);
  }, intervalMs);
  interval.unref();
  return (): void => {
    clearInterval(interval);
    histogram.disable();
  };
}

// `detectUpdateInstallMode`/`productionUpdateFacts` (ADR-0173 exports) are called directly rather
// than going through `createUpdateSessionManager({}).getStatus()`: both are the exact pair
// `UpdateSessionManagerImpl.getStatus()` already calls under the hood (`defaultDetectorFor` in
// `update-session-support.ts`), so this is the same synchronous, lock-free filesystem probe with
// no behavioural difference — just without constructing a full update-session manager (redactor,
// run-history slots, command-execution wiring, an optional lock) that `process.started` has no use
// for. `detectPortableUpdateInstallMode` alone (also exported) is deliberately NOT used here: it
// answers only the portable branch and returns `undefined` for every non-portable install — the
// common case — so on its own it cannot answer "which install mode is this process running in".
// Only ever called on the real CLI path (never the injected-server test path): the detector walks
// the filesystem from `process.argv[1]` looking for this package's own `package.json`, which is
// environment-dependent and would make every injected-server test's `process.started` line
// non-deterministic.
//
// `reportProcessStarted` runs this AFTER `listen()` has already succeeded and the CLI has already
// printed the listening URL, so a probe failure here (a permission error, an unreadable parent
// directory) must never end a launch whose server is already up. Contained in its own try/catch
// rather than left to propagate: the failure is reported via `installModeErrorKind` (content-free
// class only), not swallowed, and `installMode` is then correctly absent rather than fabricated.
interface InstallModeProbeResult {
  readonly installMode: UpdateInstallModeKind | undefined;
  readonly installModeErrorKind: string | undefined;
}

async function defaultInstallModeProbe(): Promise<UpdateInstallModeKind | undefined> {
  const { detectUpdateInstallMode, productionUpdateFacts } = await loadServerModule();
  return detectUpdateInstallMode(productionUpdateFacts(process.env), process.env).installKind;
}

async function probeInstallModeKind(
  probe: () => Promise<UpdateInstallModeKind | undefined> = defaultInstallModeProbe,
): Promise<InstallModeProbeResult> {
  try {
    return { installMode: await probe(), installModeErrorKind: undefined };
  } catch (error) {
    const installModeErrorKind = safeCliErrorKind(error);
    return { installMode: undefined, installModeErrorKind };
  }
}

interface ProcessStartedContext {
  readonly recovery?: ReturnType<typeof startTempRecovery> | undefined;
  readonly activityLog: ServerLogSink | undefined;
  readonly isRealLaunch: boolean;
  readonly parsed: UiCliArgs;
  readonly handlerDeps: UiHandlerDeps;
  readonly stateDirSource: StateDirSource;
  readonly logLevel: ServerLogThreshold;
  // Runs on every heartbeat tick of a real launch (readiness refresh and loss summary).
  readonly onHeartbeat: (() => void) | undefined;
  // Threaded from `UiCliDeps.installModeProbe`. Undefined on every real launch that does not
  // override it (the real detector runs) and on the injected-server path with no override (no
  // probe runs at all, matching today's behavior) — defined only when a test explicitly injects
  // one, in which case it runs regardless of `isRealLaunch` so the try/catch contract is
  // reachable through `runUiCli` without a real server bind.
  readonly installModeProbe: (() => Promise<UpdateInstallModeKind | undefined>) | undefined;
}

/** The signs a second command reads from this launch, named only when one could not be given. */
function launchSignFields(): {
  readonly startupSign?: NonNullable<typeof startupSignState>;
  readonly launchWitness?: NonNullable<typeof launchWitnessState>;
} {
  return {
    ...(startupSignState === undefined ? {} : { startupSign: startupSignState }),
    ...(launchWitnessState === undefined ? {} : { launchWitness: launchWitnessState }),
  };
}

// Writes `process.started` (when an activity log is in scope) and, on the real CLI path only,
// schedules the heartbeat. Returns the heartbeat's stop callback so the caller can thread it into
// `waitForShutdown`; returns `undefined` when there is nothing to stop (no activity log, or the
// injected-server test path, which never schedules a heartbeat in the first place).
async function reportProcessStarted(
  context: ProcessStartedContext,
): Promise<(() => void) | undefined> {
  const { activityLog, isRealLaunch, parsed, handlerDeps, stateDirSource, logLevel } = context;
  const { installModeProbe } = context;
  const shouldProbeInstallMode = isRealLaunch || installModeProbe !== undefined;
  if (activityLog === undefined) return undefined;
  const { installMode, installModeErrorKind } = shouldProbeInstallMode
    ? await probeInstallModeKind(installModeProbe)
    : { installMode: undefined, installModeErrorKind: undefined };
  const gatewayProviderCount = handlerDeps.config?.providers.length;
  // No `instanceId` in `extra` here: `instanceId` is a RESERVED field name
  // (`log-redaction.ts`'s `RESERVED_FIELD_NAMES`), so `redactLogFields` silently drops it from
  // `extra` the same way it drops any other reserved name a caller supplies — see
  // `redactLogObject`'s `if (reserved?.has(name) === true) continue`. Every line the file sink
  // writes already carries `instanceId` in its envelope (`identity.instanceId`, stamped at the
  // physical write boundary in `server-log.ts`), so the invariant this field exists for — the
  // manifest and the log agreeing on which process wrote a line — already holds without it.
  activityLog.write(
    activityLogEvent(
      PROCESS_STARTED_OPERATION,
      { level: "info" },
      {
        ...(context.recovery && {
          tempRemoved: context.recovery.removed,
          tempRetained: context.recovery.retained,
          tempFailed: context.recovery.failed,
        }),
        nodeVersion: process.version,
        nodeSupport: currentNodeSupport(process.env),
        platform: process.platform,
        arch: process.arch,
        host: UI_HOST,
        port: parsed.port,
        stateDirSource,
        logLevel,
        processScope: currentProcessScopeKind(),
        processScopeState: currentProcessScopeObservation(),
        ...(installMode === undefined ? {} : { installMode }),
        ...(installModeErrorKind === undefined ? {} : { installModeErrorKind }),
        ...(gatewayProviderCount === undefined ? {} : { gatewayProviderCount }),
        ...launchSignFields(),
      },
    ),
  );
  return isRealLaunch
    ? startProcessHeartbeat(
        activityLog,
        HEARTBEAT_INTERVAL_MS,
        monitorEventLoopDelay,
        context.onHeartbeat,
      )
    : undefined;
}

// One options object rather than a positional list: the parameters are all context for the same
// launch, and the list had grown past the point where a call site reads correctly.
interface StartUiServerOptions {
  readonly staticRoot: string;
  readonly csp: string;
  readonly cspProvider: (() => string | Promise<string>) | undefined;
  readonly parsed: UiCliArgs;
  readonly handlerDeps: UiHandlerDeps;
  readonly io: CliIo;
  readonly deps: UiCliDeps;
  readonly stateDir: string;
  readonly stateDirSource: StateDirSource;
  readonly logLevel: ServerLogThreshold;
  readonly runtimeEnv: EnvSource;
  readonly runtimeLoopback?: RuntimeLoopbackListener | undefined;
}

function startupRecoveryCurrent(parsed: UiCliArgs, env: EnvSource): UpdateStartupRecoveryCurrent {
  const launchId = env[KEIKO_UI_LAUNCH_ID_ENV];
  if (!isKeikoUiLaunchId(launchId ?? "")) {
    throw new Error("Portable update startup recovery requires a valid launch identity.");
  }
  return {
    pid: currentProcessId(),
    launchId: launchId ?? "",
    host: UI_HOST,
    port: parsed.port,
    version: KEIKO_PRODUCT_VERSION,
  };
}

function serverMatchesExpectedBinding(server: Server, port: number): boolean {
  if (typeof server.address !== "function") return false;
  const address = server.address();
  return (
    typeof address === "object" &&
    address !== null &&
    address.address === UI_HOST &&
    address.port === port
  );
}

async function closeAfterRecoveryFailure(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    closeServerBounded(server, resolve, SHUTDOWN_FORCE_CLOSE_GRACE_MS);
  });
}

function closeStartupActivityLog(
  activityLog: ServerLogSink | undefined,
  closeActivityLog: (() => void) | undefined,
): void {
  if (closeActivityLog !== undefined) closeActivityLog();
  else activityLog?.close?.();
}

async function recordStartupRecoveryFailure(
  activityLog: ServerLogSink | undefined,
  error: unknown,
): Promise<boolean> {
  const normalized = error instanceof Error ? error : new Error("Startup recovery failed.");
  try {
    writeDurableServerErrorLog(
      activityLog,
      await classifyServerError(normalized),
      normalized instanceof PortableStartupRecoveryRequiredError ? normalized : undefined,
    );
    return true;
  } catch {
    return false;
  }
}

interface StartupRecoveryContext {
  readonly startupRecovery: UpdateStartupRecoveryPort | undefined;
  readonly parsed: UiCliArgs;
  readonly runtimeEnv: EnvSource;
  readonly handlerDeps: UiHandlerDeps;
  readonly activityLog: ServerLogSink | undefined;
  readonly closeActivityLog: (() => void) | undefined;
  readonly io: CliIo;
}

async function reconcileBeforeListen(
  context: StartupRecoveryContext,
): Promise<UpdateStartupRecoveryCurrent | undefined> {
  if (context.startupRecovery === undefined) return undefined;
  try {
    const current = startupRecoveryCurrent(context.parsed, context.runtimeEnv);
    const result = await context.startupRecovery.reconcile({ phase: "pre-listen", current });
    context.handlerDeps.updateSession?.refreshDurableProjection?.();
    if (result.status !== "ready") {
      throw startupRecoveryRequiredError(
        result,
        "Portable update startup recovery is required before listening.",
      );
    }
    return current;
  } catch (error) {
    try {
      if (!(await recordStartupRecoveryFailure(context.activityLog, error))) {
        context.io.err("keiko ui: startup recovery diagnostic could not be persisted.\n");
      }
    } finally {
      closeStartupActivityLog(context.activityLog, context.closeActivityLog);
    }
    throw error;
  }
}

async function reconcileAfterListen(
  context: StartupRecoveryContext & {
    readonly current: UpdateStartupRecoveryCurrent | undefined;
    readonly server: Server;
  },
): Promise<void> {
  if (context.startupRecovery === undefined || context.current === undefined) return;
  try {
    if (!serverMatchesExpectedBinding(context.server, context.parsed.port)) {
      throw new Error("Portable update startup recovery observed an unexpected listener binding.");
    }
    const result = await awaitStartupRecoveryCompletion(context.startupRecovery, context.current);
    context.handlerDeps.updateSession?.refreshDurableProjection?.();
    if (result.status !== "ready") {
      throw startupRecoveryRequiredError(
        result,
        "Portable update startup recovery failed after listening.",
      );
    }
  } catch (error) {
    await closeAfterRecoveryFailure(context.server);
    try {
      if (!(await recordStartupRecoveryFailure(context.activityLog, error))) {
        context.io.err("keiko ui: startup recovery diagnostic could not be persisted.\n");
      }
    } finally {
      closeStartupActivityLog(context.activityLog, context.closeActivityLog);
    }
    throw error;
  }
}

async function awaitStartupRecoveryCompletion(
  recovery: UpdateStartupRecoveryPort,
  current: UpdateStartupRecoveryCurrent,
): Promise<StartupRecoveryResult> {
  let result = await recovery.reconcile({ phase: "post-listen", current });
  // Each cleanup observation depends on its predecessor and must remain sequential.
  for await (const poll of startupRecoveryPolls(() =>
    result.status === "ready" ? result.completionDeadline : undefined,
  )) {
    if (poll === "expired") return { status: "recovery-required", reason: "interrupted" };
    result = await recovery.reconcile({ phase: "post-listen", current });
  }
  return result;
}

async function* startupRecoveryPolls(
  completionDeadline: () => number | undefined,
): AsyncGenerator<"retry" | "expired", void, unknown> {
  for (let pollDelayMs = 250; ; pollDelayMs = Math.min(pollDelayMs * 2, 5_000)) {
    const deadline = completionDeadline();
    if (deadline === undefined) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      yield "expired";
      return;
    }
    yield delay<"retry">(Math.min(pollDelayMs, remaining), "retry");
  }
}

// The #3532 evidence hooks a real launch threads into the lifecycle: the heartbeat re-evaluates
// readiness and persists a changed loss summary; the exit path flushes the BFF's trailing
// suppressed counts and persists the final loss summary. Absent on the injected-server path.
interface LaunchEvidenceHooks {
  readonly onHeartbeat: (() => void) | undefined;
  readonly beforeExitEvidence: (() => void) | undefined;
}

interface ReportStartedInput {
  readonly recovery?: ReturnType<typeof startTempRecovery> | undefined;
  readonly server: Server;
  readonly options: StartUiServerOptions;
  readonly activityLog: ServerLogSink | undefined;
  readonly closeActivityLog: (() => void) | undefined;
  readonly isRealLaunch: boolean;
  readonly startedAt: number;
  readonly exitLatch: ProcessExitLatch;
  readonly hooks: LaunchEvidenceHooks;
}

// Last-resort exit evidence: an exit that none of the shutdown branches observed (a
// `process.exit` from elsewhere) still records `process.exiting` synchronously from Node's `exit`
// event. The shared latch makes this a no-op after any ordinary shutdown.
export function armProcessExitFallback(activity: WaitForShutdownActivity): () => void {
  const onExit = (): void => {
    writeProcessExiting(activity, "process-exit");
  };
  process.once("exit", onExit);
  return (): void => {
    process.removeListener("exit", onExit);
  };
}

async function reportStartedAndWaitForShutdown(input: ReportStartedInput): Promise<void> {
  const { server, options, activityLog, closeActivityLog, isRealLaunch, startedAt } = input;
  const { parsed, handlerDeps, io, deps, stateDir, stateDirSource, logLevel } = options;
  io.out(`Keiko UI listening on http://${UI_HOST}:${String(parsed.port)}\n`);
  const stopHeartbeat = await reportProcessStarted({
    activityLog,
    isRealLaunch,
    parsed,
    handlerDeps,
    stateDirSource,
    logLevel,
    installModeProbe: deps.installModeProbe,
    recovery: input.recovery,
    onHeartbeat: input.hooks.onHeartbeat,
  });
  // The server listens and has answered its own start-up probes: the launcher's health check takes
  // over from the sign of life.
  endStartupProgress();
  const activity: WaitForShutdownActivity = {
    activityLog,
    startedAt,
    onShutdown: stopHeartbeat,
    closeActivityLog,
    peekShutdownRequest: () =>
      peekShutdownRequest(stateDir, currentProcessId(), options.runtimeEnv[KEIKO_UI_LAUNCH_ID_ENV]),
    pollBrowserRequest: createBrowserHandoffPoll({
      stateDir,
      pid: currentProcessId(),
      env: options.runtimeEnv,
      baseUrl: `http://${parsed.host ?? UI_HOST}:${String(parsed.port)}`,
      io,
      sink:
        activityLog === undefined
          ? undefined
          : {
              write: (event): void => {
                activityLog.write(event);
              },
            },
    }),
    exitLatch: input.exitLatch,
    beforeExitEvidence: input.hooks.beforeExitEvidence,
  };
  const disarmExitFallback = isRealLaunch ? armProcessExitFallback(activity) : undefined;
  try {
    await maybeWaitForShutdown(server, deps, activity);
  } finally {
    disarmExitFallback?.();
  }
}

async function importLegacyAuditAfterRecovery(
  options: StartUiServerOptions,
  isRealLaunch: boolean,
  activityLog: ServerLogSink | undefined,
): Promise<LegacyUpdateAuditImportOutcome | undefined> {
  const importer =
    options.deps.importLegacyUpdateAuditSnapshot ??
    (isRealLaunch ? (await loadServerModule()).importLegacyUpdateAuditSnapshot : undefined);
  if (importer === undefined) return undefined;
  const outcome = await importer({ stateDir: options.stateDir, level: options.logLevel });
  if (outcome.status === "deferred" && outcome.reason !== "log-level-filtered") {
    activityLog?.write(
      activityLogEvent(
        LEGACY_UPDATE_IMPORT_DEFERRED_OPERATION,
        { level: "warn", errorKind: "unavailable" },
        { reason: outcome.reason },
      ),
    );
    options.io.err(
      "keiko ui: legacy update audit persistence was deferred; retained source will be retried.\n",
    );
  }
  return outcome;
}

function readinessSummary(snapshot: ActivityLogReadinessSnapshot): string {
  const reasons = snapshot.reasons.length === 0 ? "" : ` (${snapshot.reasons.join(", ")})`;
  return `${snapshot.readiness}${reasons}`;
}

// The diagnostic-readiness self-check runs before the server accepts any work (#3532): the real
// launch validates the catalog, probes the production sink with a real synced write, checks storage
// and the logger wiring, and persists the result as `activity-log.readiness`. Anything but `ready`
// is printed before the listening line, so an operator sees degraded evidence before relying on it.
type LoadedServerModule = Awaited<ReturnType<typeof loadServerModule>>;

function runStartupReadinessCheck(
  options: StartUiServerOptions,
  loadedServer: LoadedServerModule | undefined,
): void {
  const check =
    options.deps.activityLogReadiness ??
    (loadedServer === undefined
      ? undefined
      : (): ActivityLogReadinessSnapshot =>
          loadedServer.checkActivityLogReadiness({
            stateDir: options.stateDir,
            env: options.runtimeEnv,
          }));
  if (check === undefined) return;
  const snapshot = check();
  if (snapshot.readiness !== "ready") {
    options.io.err(`keiko ui: diagnostic evidence is ${readinessSummary(snapshot)}.\n`);
  }
}

function launchEvidenceHooks(
  server: LoadedServerModule | undefined,
  stateDir: string,
): LaunchEvidenceHooks {
  if (server === undefined) return { onHeartbeat: undefined, beforeExitEvidence: undefined };
  return {
    onHeartbeat: (): void => {
      server.refreshActivityLogReadiness({ stateDir });
      server.persistActivityLogLossSummary("heartbeat");
    },
    beforeExitEvidence: (): void => {
      server.flushClientDiagnosticsIngestCounts();
      server.persistActivityLogLossSummary("exit");
    },
  };
}

interface LaunchActivityLog {
  readonly recovery?: ReturnType<typeof startTempRecovery> | undefined;
  readonly loadedServer: LoadedServerModule | undefined;
  readonly activityLog: ServerLogSink | undefined;
  readonly closeActivityLog: LoadedServerModule["closeFileServerLogSinks"] | undefined;
}

// Injected-server tests must not force-load the real server module graph. The same rule governs
// the activity log: the production sink mkdirs `<stateDir>/logs` on construction, so building it
// on the injected path would write a directory outside the test's fixture. A test may still inject
// its own sink via `deps.activityLog` to exercise the lifecycle log lines without either of those.
// The real launch uses the level-gated production sink, which never filters the mandatory lifecycle
// and loss evidence (#3532). `closeActivityLog` is the loaded module's `closeFileServerLogSinks`
// (ADR-0173 export) for the shutdown path, rather than relying solely on `activityLog.close?.()` —
// see `WaitForShutdownActivity.closeActivityLog`'s doc comment.
async function launchActivityLog(
  options: StartUiServerOptions,
  isRealLaunch: boolean,
): Promise<LaunchActivityLog> {
  const loadedServer = isRealLaunch ? await loadServerModule() : undefined;
  const activityLog =
    options.deps.activityLog ?? loadedServer?.createActivityLogSink(options.stateDir);
  const recover = options.deps.recoverTemp ?? (isRealLaunch ? startTempRecovery : undefined);
  return {
    recovery: recover?.(),
    loadedServer,
    activityLog,
    closeActivityLog: loadedServer?.closeFileServerLogSinks,
  };
}

// KEIKO-0858 / #2906 round 3 (comment 3865273692): durable server-lifetime error listener replaces
// the settled-rejection one-shot listen() removes. A post-listen error now reaches io.err
// (body-free) AND the activity log, then drives a bounded fatal shutdown, instead of being logged
// and left running, or crashing the process with a raw stack. It shares the exit latch, so the crash
// is recorded as `fatal-exception`, never relabelled by the close it causes.
// Everything the exit paths share is created right after listen: the uptime origin, the one exit
// latch, and the evidence hooks.
interface ExitEvidence {
  readonly startedAt: number;
  readonly exitLatch: ProcessExitLatch;
  readonly hooks: LaunchEvidenceHooks;
}

function armExitEvidence(
  server: Parameters<typeof attachDurableServerErrorListener>[0],
  io: CliIo,
  launch: LaunchActivityLog,
  stateDir: string,
): ExitEvidence {
  const exit: ExitEvidence = {
    startedAt: Date.now(),
    exitLatch: new ProcessExitLatch(),
    hooks: launchEvidenceHooks(launch.loadedServer, stateDir),
  };
  const activity: WaitForShutdownActivity = {
    activityLog: launch.activityLog,
    startedAt: exit.startedAt,
    closeActivityLog: launch.closeActivityLog,
    exitLatch: exit.exitLatch,
    beforeExitEvidence: exit.hooks.beforeExitEvidence,
  };
  attachDurableServerErrorListener(server, io, launch.activityLog, undefined, undefined, () => {
    writeProcessExiting(activity, "fatal-exception");
  });
  return exit;
}

function uiServerDeps(
  options: StartUiServerOptions,
  activityLog: ServerLogSink | undefined,
  readiness: () => boolean,
): UiServerDeps & { readonly handlerDeps: UiHandlerDeps } {
  const { staticRoot, csp, cspProvider, parsed, handlerDeps, runtimeLoopback } = options;
  return {
    staticRoot,
    csp,
    ...(cspProvider === undefined ? {} : { cspProvider }),
    port: parsed.port,
    handlerDeps,
    runtimeLoopback,
    readiness,
    ...(activityLog === undefined ? {} : { activityLog }),
  };
}

async function startUiServer(options: StartUiServerOptions): Promise<void> {
  const { parsed, handlerDeps, io, deps, stateDir } = options;
  const { runtimeEnv } = options;
  const isRealLaunch = deps.createServer === undefined;
  const launch = await launchActivityLog(options, isRealLaunch);
  const { loadedServer, activityLog, closeActivityLog } = launch;
  const factory = deps.createServer ?? (await loadServerModule()).createUiServer;
  advanceStartupProgress();
  runStartupReadinessCheck(options, loadedServer);
  advanceStartupProgress();
  const startupRecovery = handlerDeps.updateStartupRecovery;
  const readiness = { open: startupRecovery === undefined };
  const recoveryContext = {
    startupRecovery,
    parsed,
    runtimeEnv,
    handlerDeps,
    activityLog,
    closeActivityLog,
    io,
  };
  const recoveryCurrent = await reconcileBeforeListen(recoveryContext);
  advanceStartupProgress();
  const server = await factory(uiServerDeps(options, activityLog, () => readiness.open));
  // The ingress budgets (10 s headers, 30 s receive deadline) are the server's own, applied by
  // `createUiServer` in one place (`applyRequestReceiveDeadline`, #4698 review).
  advanceStartupProgress();
  // With a recovery to finish, every request is refused until it is ready.
  await listen(server, parsed.port, readiness.open ? deps.onServing : undefined);
  advanceStartupProgress();
  launch.loadedServer?.prewarmJavaParserWorker();
  const exit = armExitEvidence(server, io, launch, stateDir);
  await reconcileAfterListen({ ...recoveryContext, current: recoveryCurrent, server });
  if (recoveryCurrent !== undefined) {
    deps.onServing?.();
    readiness.open = true;
  }
  recoveryContext.handlerDeps.updateSession?.settleAfterRestart?.(parsed.port);
  await importLegacyAuditAfterRecovery(options, isRealLaunch, activityLog);
  // Printed before the (possibly filesystem-probing, on the real launch path) `process.started`
  // write below, so the operator's terminal reports "listening" the instant it is true rather
  // than waiting on install-mode detection.
  // Block only in the real CLI path (no injected factory). Injected-server tests skip blocking so
  // they don't hang; the real process must stay alive until signalled.
  await reportStartedAndWaitForShutdown({
    recovery: launch.recovery,
    server,
    options,
    activityLog,
    isRealLaunch,
    closeActivityLog,
    ...exit,
  });
}

export async function createLiveCspSource(
  staticRoot: string,
  hashesFile: string,
  io: CliIo,
): Promise<LiveCspSource> {
  let current = (await loadCspMaterial(staticRoot, hashesFile)).header;
  let reloading = false;
  let disposed = false;
  let warned = false;

  const reload = async (): Promise<void> => {
    if (reloading || disposed) return;
    reloading = true;
    try {
      current = (await loadCspMaterial(staticRoot, hashesFile)).header;
      warned = false;
    } catch (error) {
      if (!warned) {
        // The content-free class only: a filesystem error's text carries the path it failed on.
        io.err(`Warning: failed to reload CSP hashes (${safeCliErrorKind(error)}).\n`);
        warned = true;
      }
    } finally {
      reloading = false;
    }
  };

  // Issue #1214 follow-up: when the UI process starts while build:ui is still writing the static
  // export and `csp-hashes.json`, a one-shot CSP read can freeze a stale policy into the process.
  // Watching the hash file keeps fresh page loads aligned with the latest exported inline scripts.
  watchFile(hashesFile, { interval: 500 }, () => {
    void reload();
  });

  return {
    csp: () => current,
    dispose: (): void => {
      disposed = true;
      unwatchFile(hashesFile);
    },
  };
}

// Builds the handler deps, registers the launch project, runs the server, and —
// on EVERY exit path, early error returns included — releases the shared sqlite
// handle on the real CLI path (mirrors maybeWaitForShutdown's injected-server
// gate: tests keep the deps alive so they can assert against the store after
// runUiCli returns). Closing explicitly checkpoints the WAL instead of relying
// on process exit to drop the WAL/-shm files in an arbitrary state.
interface CspSnapshot {
  readonly csp: string;
  readonly cspProvider: (() => string | Promise<string>) | undefined;
}

async function launchUiFromDeps(
  parsed: UiCliArgs,
  staticRoot: string,
  csp: CspSnapshot,
  cwd: string,
  effectiveEnv: EnvSource,
  io: CliIo,
  deps: UiCliDeps,
): Promise<number> {
  const stateDir = resolveRuntimeStateDir(cwd, effectiveEnv);
  // Captured from the ORIGINAL env, before `withDefaultLocalRuntimeStateEnv` unconditionally sets
  // `KEIKO_STATE_DIR` on the derived copy below — otherwise every launch would read back as
  // `env-override` regardless of what the operator actually configured.
  const stateDirSource = resolveStateDirSource(effectiveEnv);
  // `resolveServerLogThreshold` (ADR-0173 export) replaces a local mirror of
  // `observability/log-level.ts`'s env name, default, and alias table that had to duplicate that
  // module's normalisation rules under a different name because neither was reachable through
  // `loadServerModule()` before. Loading the server module here is not the GEN-PERF-CLI-001 cost
  // this file otherwise guards against: `runUiCli` already unconditionally loads it for CSP header
  // material (`loadCspMaterial`, above) before this point is ever reached, on the real launch path
  // and the injected-server test path alike — this is a second, memoized, already-cached call, not
  // a new load.
  const logLevel = (await loadServerModule()).resolveServerLogThreshold(effectiveEnv);
  advanceStartupProgress();
  // ADR-0141: the runtime routes get their own loopback port, reserved before the handler
  // dependencies are composed because the runtime activation names it in every run's configuration.
  const runtimeLoopback =
    deps.createServer === undefined
      ? await (await loadServerModule()).listenRuntimeLoopback()
      : undefined;
  try {
    return await launchWithRuntimeLoopback(
      { parsed, staticRoot, csp, cwd, io, deps, stateDir, stateDirSource, logLevel },
      withRuntimeLoopbackEnv(
        withDefaultLocalRuntimeStateEnv(stateDir, parsed, effectiveEnv, cwd),
        runtimeLoopback,
      ),
      runtimeLoopback,
    );
  } finally {
    await runtimeLoopback?.close();
  }
}

function withRuntimeLoopbackEnv(
  env: EnvSource,
  runtimeLoopback: RuntimeLoopbackListener | undefined,
): EnvSource {
  return runtimeLoopback === undefined
    ? env
    : { ...env, KEIKO_RUNTIME_PORT: String(runtimeLoopback.port) };
}

interface LaunchContext {
  readonly parsed: UiCliArgs;
  readonly staticRoot: string;
  readonly csp: CspSnapshot;
  readonly cwd: string;
  readonly io: CliIo;
  readonly deps: UiCliDeps;
  readonly stateDir: string;
  readonly stateDirSource: StateDirSource;
  readonly logLevel: ServerLogThreshold;
}

async function launchWithRuntimeLoopback(
  context: LaunchContext,
  runtimeEnv: EnvSource,
  runtimeLoopback: RuntimeLoopbackListener | undefined,
): Promise<number> {
  const { parsed, staticRoot, csp, cwd, io, deps, stateDir, stateDirSource, logLevel } = context;
  const handlerDeps = await buildHandlerDepsOrReport(
    parsed,
    cwd,
    runtimeEnv,
    io,
    deps.localGitMutationEnv,
    deps.updateStartupRecovery,
    deps.buildHandlerDeps,
  );
  if (typeof handlerDeps === "number") return handlerDeps;
  advanceStartupProgress();
  try {
    // The launch folder is seeded as the default project by the server's own seed (initialProjectPath),
    // which refuses a program folder; the CLI registers nothing itself (ADR-0121 D9).
    advanceStartupProgress();
    await startUiServer({
      staticRoot,
      csp: csp.csp,
      cspProvider: csp.cspProvider,
      parsed,
      handlerDeps,
      io,
      deps,
      stateDir,
      stateDirSource,
      logLevel,
      runtimeEnv,
      runtimeLoopback,
    });
    return 0;
  } finally {
    if (deps.createServer === undefined)
      reportOpenPrograms(stateDir, await handlerDeps.dispose?.());
  }
}

// The log is sealed by now, and the run's own coding-runtime.reap.stage line already says that its
// end stayed unproven. This note is for the person who ran `keiko stop`; without it only its
// sentence is missing.
function reportOpenPrograms(
  stateDir: string,
  report: Awaited<ReturnType<NonNullable<UiHandlerDeps["dispose"]>>>,
): void {
  if (report === undefined) return;
  const errorKind = runShutdownHook(() => {
    writeOpenPrograms(stateDir, report.processIds);
  });
  if (errorKind !== undefined) warnShutdownHookFailed(errorKind);
}

// Every Keiko service has ended and the Activity Log is sealed when the command returns. What can
// still hold this process open is not Keiko's: a program that a coding run left behind keeps the
// pipes it inherited, and a Windows program we asked may not have answered yet. The old server then
// stayed after `keiko stop`, and the next start refused to run beside it (#4966).
const LINGER_MS = 1_000;

/** Ends this process if something else keeps it alive; an ordinary end is never delayed. */
export function endLingeringUiProcess(end: () => void = (): never => process.exit()): void {
  setTimeout(end, LINGER_MS).unref();
}

async function resolveUiLauncherSecretEnv(
  cwd: string,
  localEnv: EnvSource,
  launchId: string | undefined,
): Promise<EnvSource> {
  const expectedSecretFile =
    launchId === undefined
      ? undefined
      : launcherSecretFilePath(resolveRuntimeStateDir(cwd, localEnv), launchId);
  return (await loadServerModule()).resolveLauncherSecretEnv(localEnv, {
    expectedSecretFile,
    selfProvisionWhenAbsent: true,
  });
}

async function reExecutedForSqlite(
  env: EnvSource,
  deps: UiCliDeps,
  cwd: string,
  nativeOwner: boolean,
  io: CliIo,
): Promise<number | undefined> {
  const reExec = await maybeReExecForSqlite(env, deps, cwd, nativeOwner);
  if (reExec !== undefined && nativeOwner)
    io.err("Native runtime requires built-in SQLite support.\n");
  return reExec;
}

function cspHashesFile(deps: UiCliDeps, staticRoot: string): string {
  return deps.hashesFile ?? join(staticRoot, "..", "csp-hashes.json");
}

/** Ends a start the person can do something about; any other error goes on. */
function refusedStart(error: unknown, io: CliIo): number | undefined {
  const refusal = uiStartRefusalOf(error);
  if (refusal === undefined) return undefined;
  endStartupProgress(refusal);
  io.err(`keiko ui: ${uiStartRefusalSentence(refusal)}\n`);
  return 2;
}

export async function runUiCli(
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps: UiCliDeps = {},
): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const parsed = parseUiArgsOrExit(args, io);
  if (typeof parsed === "number") return parsed;
  const localEnv = admittedLocalEnv(parsed, cwd, env, io);
  if (localEnv === undefined) return 1;
  const reExec = await reExecutedForSqlite(localEnv, deps, cwd, parsed.runtimeOwner === true, io);
  if (reExec !== undefined) return reExec;
  // Only after a re-exec decision: the re-executed child inherits standard input and reads the
  // launcher's pairing secret itself (ADR-0141 D2). The secret then lives in this in-memory view,
  // never in `process.env`, so no process this one starts inherits it.
  // The file channel reads only this launch's own artifact; a foreground `keiko ui` with no
  // launcher at all is its own launcher and draws its secret in memory (#4673).
  // Before the server module is loaded, so that loading it already counts as progress.
  await beginStartupProgress(cwd, localEnv, parsed, deps);
  const effectiveEnv = await resolveUiLauncherSecretEnv(cwd, localEnv, parsed.launchId);
  prepareUiInstallLayoutEvidence(cwd, effectiveEnv, deps);
  advanceStartupProgress();
  const staticRoot = deps.staticRoot ?? defaultStaticRoot(cwd, effectiveEnv);
  if (!ensureStaticRoot(staticRoot, io)) {
    endStartupProgress();
    return 1;
  }
  const cspRuntime = await createLiveCspSource(staticRoot, cspHashesFile(deps, staticRoot), io);
  // The finally now covers the deps-build error paths too: previously an early
  // return there leaked the csp-hashes file watcher for the process lifetime.
  try {
    // Pass BOTH the startup snapshot (compat + fallback) and the live accessor. The server picks
    // the fresher of the two via `(await cspProvider?.()) ?? csp` — KEIKO-0439 traced Issue-#1214's
    // "UI blank until restart after a rebuild" back to the CLI passing only the snapshot.
    return await launchUiFromDeps(
      parsed,
      staticRoot,
      { csp: cspRuntime.csp(), cspProvider: cspRuntime.csp },
      cwd,
      effectiveEnv,
      io,
      deps,
    );
  } catch (error) {
    const refused = refusedStart(error, io);
    if (refused === undefined) throw error;
    return refused;
  } finally {
    cspRuntime.dispose();
    endStartupProgress();
  }
}

// #4358: while this process loads its code and initialises, it records its startup
// progress for the launcher that waits on it (ui-startup-progress.ts): every module it loads, every
// phase below, and the bound of a Windows program that blocks it. Only a launched UI reports: the
// launcher supplied the launch id it waits on.
let startupProgress: UiStartupProgress | undefined;
let launchWitnessState: "unavailable" | undefined;
let startupSignState: "reported" | "record-unavailable" | "write-failed" | undefined;

async function beginStartupProgress(
  cwd: string,
  env: EnvSource,
  parsed: UiCliArgs,
  deps: UiCliDeps,
): Promise<void> {
  const launchId = parsed.launchId ?? env[KEIKO_UI_LAUNCH_ID_ENV];
  if (deps.createServer !== undefined || launchId === undefined) return;
  startupSignState = "reported";
  const progress = beginUiStartupProgress(resolveRuntimeStateDir(cwd, env), launchId, {
    recordFailure: (failure) => {
      if (failure !== "unreadable") startupSignState = failure;
    },
  });
  startupProgress = progress;
  const { setStoredDataObserver, setWindowsProgramObserver } = await loadSecurity();
  setStoredDataObserver(progress.watch);
  if (process.platform !== "win32") return;
  holdLaunchWitness(launchWitnessAddress(currentProcessId(), launchId), () => {
    launchWitnessState = "unavailable";
  });
  setWindowsProgramObserver((boundMs) => {
    progress.announce(boundMs);
  });
}

/** A startup phase of the UI command completed: real progress on the main thread. */
function advanceStartupProgress(): void {
  startupProgress?.advance();
}

function endStartupProgress(refusal?: UiStartRefusal): void {
  const progress = startupProgress;
  if (progress === undefined) return;
  startupProgress = undefined;
  if (refusal === undefined) progress.stop();
  else progress.refuse(refusal);
  void loadSecurity().then(({ setStoredDataObserver, setWindowsProgramObserver }) => {
    setStoredDataObserver(undefined);
    setWindowsProgramObserver(undefined);
  });
}

function prepareUiProcessScope(parsed: UiCliArgs, io: CliIo): boolean {
  if (parsed.runtimeOwner === undefined) return true;
  try {
    if (process.platform === "darwin") {
      if (!fstatSync(8).isSocket()) throw new Error("native app control unavailable");
      process.env.KEIKO_APP_RUNTIME_OWNER = "1";
    } else bindProcessScope(createNativeProcessScope());
    return true;
  } catch {
    io.err("Native runtime process identity could not be verified.\n");
    return false;
  }
}

/** The environment this process starts with; undefined when it may not start, after saying why. */
function admittedLocalEnv(
  parsed: UiCliArgs,
  cwd: string,
  env: EnvSource,
  io: CliIo,
): EnvSource | undefined {
  if (!prepareUiProcessScope(parsed, io)) return undefined;
  const localEnv = loadLocalKeikoEnv(cwd, env);
  return logsFolderRefused(resolveRuntimeStateDir(cwd, localEnv), io) ? undefined : localEnv;
}

// `keiko start` refuses this before it launches anything; a direct `keiko ui` meets it here, before
// the first thing that opens the Activity Log.
function logsFolderRefused(stateDir: string, io: CliIo): boolean {
  try {
    assertLogsFolderIsNoLink(stateDir);
    return false;
  } catch (error) {
    if (!(error instanceof LauncherError)) throw error;
    io.err(`${error.message}\n`);
    return true;
  }
}

function prepareUiInstallLayoutEvidence(cwd: string, env: EnvSource, deps: UiCliDeps): void {
  const stateDir = resolveRuntimeStateDir(cwd, env);
  // Persist normalization before static-export and CSP reads can fail. The process-level fatal
  // guard consumes the same resolved path on a real launch.
  if (deps.createServer === undefined) process.env.KEIKO_STATE_DIR = stateDir;
  if (deps.activityLog !== undefined) {
    writeInstallLayoutOverrideEvidence(deps.activityLog, env);
    return;
  }
  writeInstallLayoutOverrideEvidenceWithFactory(deps.activityLogSinkFactory, stateDir, env);
}
