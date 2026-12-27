import { runModelsCli } from "./models.js";
import { runAgentCli } from "./run.js";
import { runContextCli } from "./context.js";
import { runVerifyCli } from "./verify.js";
import { runGenTestsCli } from "./gen-tests.js";
import { runInvestigateCli } from "./investigate.js";
import { runEvidenceCli } from "./evidence.js";
import { runEvaluateCli } from "./evaluate.js";
import { runPromptEnhancerCli } from "./prompt-enhancer.js";
import { runMemoryCli } from "./memory.js";
import { runInitCli } from "./init.js";
import { runLifecycleCli } from "./lifecycle.js";
import { runTaskWorkspaceCli } from "./task-workspace.js";
import { runUiCli } from "./ui.js";
import { runLauncherCli } from "./launcher.js";
import type { ShortcutInvocation } from "./launcher-location.js";
import { runPortableCli } from "./portable.js";
import { runUninstallCli } from "./uninstall.js";
import { runRepairCli } from "./repair.js";
import { runUpdateCli } from "./update.js";
import { emitDoctorWarning, runDoctorCli } from "./doctor.js";
import { runGatewayServiceCli } from "./gateway-service.js";
import { runAuditCli } from "./audit.js";
import { runSupportCli } from "./support.js";
import { installLayoutOverrideEvidence } from "./install-layout.js";
import { loadActivityLog } from "./lazy-modules.js";
import type { CliSecurityLogSinkFactory } from "./security-log.js";
import {
  SafeArtifactFileError,
  securityErrorKind,
  type SecurityLogEvent,
  type SecurityLogSink,
} from "@oscharko-dev/keiko-security";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import {
  recordActivityLogLoss,
  withActivityLogCorrelation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
// The version constant comes from the contracts LEAF, not the keiko-sdk barrel:
// the sdk package eagerly re-exports harness/workflows/evidence/gateway/
// evaluations, so importing SDK_VERSION from it loaded the entire product graph
// on every `keiko` invocation — the single largest slice of the measured ~410ms
// startup tax (GEN-PERF-CLI-001). SDK_VERSION is defined as exactly this alias.
import { KEIKO_PRODUCT_VERSION as SDK_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";

// Pure CLI core: returns an exit code and writes through the injected IO so it is
// testable without touching process.* (the thin process shim lives in index.ts).
export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const HELP_TEXT = `keiko ${SDK_VERSION}
Enterprise model-agnostic developer-assist coding agent.

Usage:
  keiko [--help | -h]      Print this help and exit.
  keiko [--version | -v]   Print the version and exit.
  keiko init [OPTIONS]     Add local package.json start/stop scripts.
  keiko doctor             Show which Keiko runs and which other installs are stale.
  keiko audit local-state [--state-dir PATH]
                           Audit a local .keiko tree against the at-rest contract (read-only).
  keiko support <export|analyze> [OPTIONS]
                           Export a private support report, or validate and analyze one.
  keiko repair [OPTIONS]   Repair a broken local install (offline remediation pass).
  keiko uninstall [OPTIONS] Remove Keiko's runtime artifacts (state, shortcuts, scripts).
  keiko gateway-service <status|install|repair|uninstall>
                           Manage the Windows runtime gateway service.
  keiko update <status|check|apply> Inspect or run governed updates (UI remains primary).
  keiko portable <setup|launch|status|resolve-root>
                           Manage archive-first portable setup and launch.
  keiko start|stop|status|restart Manage the local Keiko UI process.
  keiko models list        List registered model capabilities.
  keiko models validate    Validate gateway configuration.
  keiko run <task>         Run a bounded dry-run task through the agent harness.
  keiko context [OPTIONS]  Print a redacted workspace context summary (dry-run).
  keiko verify [OPTIONS]   Run the project's gates and print a redacted evidence summary.
  keiko gen-tests [OPTIONS] Generate a reviewable unit-test patch (dry-run by default).
  keiko investigate [OPTIONS] Investigate a bug and propose a fix + regression test (dry-run by default).
  keiko evidence <list|show> Inspect redacted evidence manifests written by \`keiko run\`.
  keiko evaluate [OPTIONS]     Run the evaluation harness (offline by default; --live for live model).
  keiko prompt-enhancer [OPTIONS] Enhance a raw prompt into a governed, reviewable Enhanced Prompt.
  keiko memory <maintain|stats> Run a memory maintenance pass or print vault stats (#204).
  keiko task-workspace <reconciliation|health|repair|cleanup|cleanup-orphans>
                           Inspect or repair governed task workspaces.
  keiko ui [OPTIONS]       Launch the local UI on 127.0.0.1 and print its URL.
  keiko launcher <install|remove|status> [OPTIONS]
                           Manage a user-local OS shortcut for \`keiko start --open\`.

Keiko keeps its data in <start folder>/.keiko. A .keiko folder that Keiko does not recognise yet
is used only after you confirm it, or with --trust-folder.

Exit codes:
  0  Success
  1  Runtime error
  2  Usage error
`;

type CommandHandler = (
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
) => number | Promise<number>;

interface DeferredSecurityLogCollector {
  readonly factory: CliSecurityLogSinkFactory;
  readonly flush: () => Promise<boolean>;
}

interface PendingSecurityLogEvent {
  readonly stateDir: string;
  readonly event: SecurityLogEvent;
}

interface DeferredLogFailure {
  readonly io: CliIo;
  readonly message: string;
}

function withInvocationCorrelation(
  event: SecurityLogEvent,
  invocationCorrelationId: string | undefined,
): SecurityLogEvent {
  if (invocationCorrelationId === undefined || event.correlationId === invocationCorrelationId) {
    return event;
  }
  return withActivityLogCorrelation(event, invocationCorrelationId);
}

function pendingSecurityLogEvent(
  stateDir: string,
  event: SecurityLogEvent,
  invocationCorrelationId?: string,
): PendingSecurityLogEvent {
  return {
    stateDir,
    event: withInvocationCorrelation(event, invocationCorrelationId),
  };
}

// One sink per state directory, built on first use.
function cachedSecuritySink(
  sinks: Map<string, SecurityLogSink>,
  stateDir: string,
  factory: CliSecurityLogSinkFactory,
): SecurityLogSink {
  let sink = sinks.get(stateDir);
  if (sink === undefined) {
    sink = factory(stateDir);
    sinks.set(stateDir, sink);
  }
  return sink;
}

// #3532: the events an unavailable sink drops, including the one in flight, are counted in the
// process loss ledger and named on the warning, so evidence is never lost without saying how much.
function recordDroppedSecurityEvents(
  pending: PendingSecurityLogEvent[],
  inFlight: number,
  cause: unknown,
): void {
  const dropped = pending.splice(0).length + inFlight;
  recordActivityLogLoss("collector-dropped", dropped);
  warnSecurityLogSinkUnavailable(cause, dropped);
}

function deferredSecurityLogCollector(
  invocationCorrelationId?: string,
): DeferredSecurityLogCollector {
  const pending: PendingSecurityLogEvent[] = [];
  const sinks = new Map<string, SecurityLogSink>();
  let drainPromise: Promise<void> | undefined;
  let fileSinkFactory: CliSecurityLogSinkFactory | undefined;
  let unavailable = false;

  const drain = async (): Promise<void> => {
    // The event being written when a failure strikes is lost too; it is counted with the rest.
    let inFlight = 0;
    try {
      fileSinkFactory ??= (await loadActivityLog()).createActivityLogSink;
      while (pending.length > 0) {
        const next = pending.shift();
        if (next === undefined) continue;
        inFlight = 1;
        cachedSecuritySink(sinks, next.stateDir, fileSinkFactory).write(next.event);
        inFlight = 0;
      }
    } catch (cause) {
      unavailable = true;
      recordDroppedSecurityEvents(pending, inFlight, cause);
    }
  };

  const startDrain = (): Promise<void> => {
    if (drainPromise !== undefined) return drainPromise;
    drainPromise = drain().finally(() => {
      drainPromise = undefined;
      if (pending.length > 0) void startDrain();
    });
    return drainPromise;
  };

  return {
    factory: (stateDir): SecurityLogSink => ({
      write: (event): void => {
        pending.push(pendingSecurityLogEvent(stateDir, event, invocationCorrelationId));
        void startDrain();
      },
    }),
    flush: async (): Promise<boolean> => {
      while (pending.length > 0 || drainPromise !== undefined) {
        await (drainPromise ?? startDrain()); // NOSONAR typescript:S9382 -- one drain at a time keeps the lines in order
      }
      return !unavailable;
    },
  };
}

export async function runWithDeferredSecurityLog(
  run: (
    factory: CliSecurityLogSinkFactory,
    flush: DeferredSecurityLogCollector["flush"],
  ) => number | Promise<number>,
  invocationCorrelationId?: string,
  failure?: DeferredLogFailure,
): Promise<number> {
  const collector = deferredSecurityLogCollector(invocationCorrelationId);
  let result: number;
  try {
    result = await run(collector.factory, collector.flush);
  } catch (cause) {
    // Eventless commands never load the server graph. Detached helpers retain their sink after
    // settlement; any later child error starts another serialized drain instead of being stranded.
    await collector.flush();
    throw cause;
  }
  const persisted = await collector.flush();
  if (!persisted && failure !== undefined) {
    failure.io.err(failure.message);
    return 1;
  }
  return result;
}

function warnSecurityLogSinkUnavailable(cause: unknown, droppedEvents: number): void {
  const errorKind = securityErrorKind(cause);
  try {
    process.emitWarning(
      "Keiko CLI security activity-log evidence may be incomplete because the sink is unavailable.",
      {
        type: "KeikoActivityLog",
        code: "KEIKO_CLI_SECURITY_LOG_SINK_UNAVAILABLE",
        detail: `errorKind=${errorKind} droppedEvents=${String(droppedEvents)}`,
      },
    );
  } catch {
    // The warning channel is the last body-free fallback. Its own failure must never block a
    // recovery command; read-only audit separately fails closed when its evidence cannot persist.
  }
}

function isHelpRequest(argument: string | undefined): boolean {
  return argument === "--help" || argument === "-h";
}

// Repair and the launcher read paths from state files, and a refused path leaves its line on every
// platform. The file sink is loaded only once there is a line to write.
function runRepairCommand(
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
): number | Promise<number> {
  const layoutEvidence = installLayoutOverrideEvidence(env);
  if (layoutEvidence === undefined && isHelpRequest(rest[0])) return runRepairCli(rest, io, env);
  return runWithDeferredSecurityLog(
    (securityLogSinkFactory) => runRepairCli(rest, io, env, { securityLogSinkFactory }),
    layoutEvidence?.correlationId,
  );
}

function runLauncherCommand(
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
): number | Promise<number> {
  const layoutEvidence = installLayoutOverrideEvidence(env);
  const onlyHelp = rest[0] === undefined || isHelpRequest(rest[0]);
  if (layoutEvidence === undefined && onlyHelp) return runLauncherCli(rest, io, env);
  return runWithDeferredSecurityLog(
    (securityLogSinkFactory) => runLauncherCli(rest, io, env, { securityLogSinkFactory }),
    layoutEvidence?.correlationId,
  );
}

function runSupportCommand(rest: readonly string[], io: CliIo, env: EnvSource): Promise<number> {
  if (rest[0] !== "export" || installLayoutOverrideEvidence(env) === undefined) {
    return runSupportCli(rest, io, env);
  }
  return loadActivityLog().then(({ createActivityLogSink }) =>
    runSupportCli(rest, io, env, { activityLogSinkFactory: createActivityLogSink }),
  );
}

function runUiCommand(
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
  onServing?: () => void,
): Promise<number> {
  const layoutEvidence = installLayoutOverrideEvidence(env);
  if (layoutEvidence === undefined) return runUiCli(rest, io, env, { onServing });
  return runWithDeferredSecurityLog(
    (activityLogSinkFactory) => runUiCli(rest, io, env, { activityLogSinkFactory, onServing }),
    layoutEvidence.correlationId,
  );
}

function runLifecycleCommand(
  command: "start" | "stop" | "status" | "restart",
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
  shortcut?: ShortcutInvocation,
): number | Promise<number> {
  // The file sink is loaded only when a lifecycle command writes evidence.
  return runWithDeferredSecurityLog(
    (securityLogSinkFactory, flush) =>
      runLifecycleCli(command, rest, io, env, {
        securityLogSinkFactory,
        ...(shortcut === undefined ? {} : { cwd: shortcut.cwd, shortcutArgs: shortcut.startArgs }),
        ...(command === "status" ? { settleStatusEvidence: flush } : {}),
      }),
    installLayoutOverrideEvidence(env)?.correlationId,
  );
}

function runUninstallCommand(
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
): number | Promise<number> {
  const help = rest[0] === "--help" || rest[0] === "-h";
  if (help) return runUninstallCli(rest, io, env);
  return runWithDeferredSecurityLog(
    (securityLogSinkFactory) => runUninstallCli(rest, io, env, { securityLogSinkFactory }),
    installLayoutOverrideEvidence(env)?.correlationId,
  );
}

function runGatewayServiceCommand(
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
): number | Promise<number> {
  const help = rest[0] === "--help" || rest[0] === "-h";
  if (help) return runGatewayServiceCli(rest, io, env);
  return runWithDeferredSecurityLog(
    (securityLogSinkFactory) => runGatewayServiceCli(rest, io, env, { securityLogSinkFactory }),
    installLayoutOverrideEvidence(env)?.correlationId,
  );
}

function runAuditCommand(
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
): number | Promise<number> {
  const help = rest.includes("--help") || rest.includes("-h");
  if (help) return runAuditCli(rest, io, env);
  return runWithDeferredSecurityLog(
    (activityLogSinkFactory) => runAuditCli(rest, io, env, { activityLogSinkFactory }),
    installLayoutOverrideEvidence(env)?.correlationId,
    {
      io,
      message: "keiko audit: durable activity logging is unavailable; audit refused.\n",
    },
  );
}

const LOGGED_PORTABLE_COMMANDS: ReadonlySet<string | undefined> = new Set([
  "launch",
  "setup",
  "resolve-root",
]);

function runPortableCommand(
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
): number | Promise<number> {
  const command = rest[0];
  const noShortcutOperation =
    command === undefined || command === "--help" || command === "-h" || command === "status";
  const layoutEvidence = installLayoutOverrideEvidence(env);
  // `launch` reaches `keiko start`, whose lifecycle evidence is recorded on every platform (#3532):
  // without the sink a macOS or Linux launch left no health, browser-handoff, failure or
  // provisioned-config line. `setup` and `resolve-root` read the registration, and a refused path
  // there leaves its line too. `status` stays free of log lines on every platform.
  const needsDeferredLog =
    layoutEvidence !== undefined ||
    process.platform === "win32" ||
    LOGGED_PORTABLE_COMMANDS.has(command);
  if (!needsDeferredLog || noShortcutOperation) {
    return runPortableCli(rest, io, env);
  }
  return runWithDeferredSecurityLog(
    (securityLogSinkFactory) => runPortableCli(rest, io, env, { securityLogSinkFactory }),
    layoutEvidence?.correlationId,
  );
}

// A Map has no prototype-chain lookup surface — `.get("toString")` etc. return undefined instead
// of resolving to inherited Object.prototype functions. An object literal indexed by raw argv let
// `keiko toString` dispatch into `Object.prototype.toString`, whose "[object Object]" return
// value became the exit code and crashed `process.exit` with ERR_INVALID_ARG_TYPE (KEIKO-0434).
const COMMAND_HANDLERS: ReadonlyMap<string, CommandHandler> = new Map<string, CommandHandler>([
  ["models", runModelsCli],
  ["run", runAgentCli],
  ["context", (rest, io): number | Promise<number> => runContextCli(rest, io)],
  ["verify", (rest, io): number | Promise<number> => runVerifyCli(rest, io)],
  ["gen-tests", runGenTestsCli],
  ["investigate", runInvestigateCli],
  ["evidence", (rest, io, env): number | Promise<number> => runEvidenceCli(rest, io, { env })],
  ["evaluate", (rest, io, env): number | Promise<number> => runEvaluateCli(rest, io, env, {})],
  [
    "prompt-enhancer",
    (rest, io, env): number | Promise<number> => runPromptEnhancerCli(rest, io, env, {}),
  ],
  ["memory", (rest, io, env): number | Promise<number> => runMemoryCli(rest, io, env)],
  ["task-workspace", runTaskWorkspaceCli],
  ["init", runInitCli],
  ["doctor", runDoctorCli],
  ["audit", runAuditCommand],
  ["support", runSupportCommand],
  ["repair", runRepairCommand],
  ["uninstall", runUninstallCommand],
  ["gateway-service", runGatewayServiceCommand],
  ["update", runUpdateCli],
  [
    "start",
    (rest, io, env): number | Promise<number> => runLifecycleCommand("start", rest, io, env),
  ],
  ["stop", (rest, io, env): number | Promise<number> => runLifecycleCommand("stop", rest, io, env)],
  [
    "status",
    (rest, io, env): number | Promise<number> => runLifecycleCommand("status", rest, io, env),
  ],
  [
    "restart",
    (rest, io, env): number | Promise<number> => runLifecycleCommand("restart", rest, io, env),
  ],
  ["ui", (rest, io, env): number | Promise<number> => runUiCommand(rest, io, env)],
  ["launcher", runLauncherCommand],
  ["portable", runPortableCommand],
]);

/** The commands `runCli` dispatches, for the check that runs before them. */
export function cliCommandNames(): readonly string[] {
  return [...COMMAND_HANDLERS.keys()];
}

// Dispatches named subcommands; returns undefined when the name is not recognised.
function dispatchCommand(
  name: string,
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
  onServing: (() => void) | undefined,
  shortcut: ShortcutInvocation | undefined,
): number | Promise<number> | undefined {
  try {
    const handler =
      name === "ui"
        ? (): Promise<number> => runUiCommand(rest, io, env, onServing)
        : COMMAND_HANDLERS.get(name);
    const result =
      name === "start" && shortcut !== undefined
        ? runLifecycleCommand("start", rest, io, env, shortcut)
        : handler?.(rest, io, env);
    return result instanceof Promise
      ? result.catch((error: unknown) => reportSafeArtifactFailure(error, io))
      : result;
  } catch (error) {
    return reportSafeArtifactFailure(error, io);
  }
}

// A safe-artifact failure (for example an Activity Log directory that cannot be created) is an
// expected, closed operational outcome: operators recover from its closed kind, so it is reported
// instead of surfacing as a generic fatal crash. Anything else keeps propagating.
function reportSafeArtifactFailure(error: unknown, io: CliIo): number {
  if (!(error instanceof SafeArtifactFileError)) throw error;
  io.err(
    `keiko: ${error.artifactClass} safe-artifact failure: ${error.kind}. ` +
      "See docs/troubleshooting/README.md.\n",
  );
  return 1;
}

function handleMetaCommand(first: string | undefined, io: CliIo): number | undefined {
  if (first === undefined || first === "--help" || first === "-h") {
    io.out(HELP_TEXT);
    return 0;
  }
  if (first === "--version" || first === "-v") {
    io.out(`keiko ${SDK_VERSION}\n`);
    return 0;
  }
  return undefined;
}

// Returns a number for synchronous commands; the async `run` command returns a Promise.
// The process shim in index.ts awaits the union before assigning process.exitCode.
// `onServing` runs when `ui` is about to accept its first request.
export function runCli(
  args: readonly string[],
  io: CliIo,
  env: EnvSource = {},
  onServing?: () => void,
  shortcut?: ShortcutInvocation,
): number | Promise<number> {
  const first = args[0];
  const meta = handleMetaCommand(first, io);
  if (meta !== undefined) return meta;
  if (first === undefined) {
    io.err("keiko: internal error while dispatching command.\n");
    return 2;
  }
  if (first === "start" || first === "ui") {
    emitDoctorWarning(io);
  }
  const result = dispatchCommand(first, args.slice(1), io, env, onServing, shortcut);
  if (result !== undefined) {
    return result;
  }
  io.err(`keiko: unknown ${first.startsWith("-") ? "option" : "command"}: ${first}\n`);
  io.err("Run `keiko --help` for usage.\n");
  return 2;
}
