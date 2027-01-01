import {
  type ReleaseImpactRemediation,
  type UpdatePreflightReport,
  type UpdateReleaseImpactInput,
  type UpdateRemediationStatusReport,
  type UpdateSession,
  type UpdateSessionStartRequest,
  type UpdateSessionStatus,
} from "@oscharko-dev/keiko-contracts";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import type {
  UiHandlerDeps,
  UpdatePreflightService,
  UpdateRemediationManager,
  UpdateSessionManager,
} from "@oscharko-dev/keiko-server";
// GEN-PERF-CLI-001 — server/evidence graphs load at dispatch; module scope stays type-only.
import { loadEvidence, loadServer } from "./lazy-modules.js";
import { type UpdateResult, updateResult, updateSummary } from "./update-result.js";
import type { CliIo } from "./runner.js";
import {
  isPortableManagedInstallMode,
  isTerminalUpdateSession,
  renderApplyTerminal,
  renderUpdateStatus,
} from "./update-output.js";
import { resolveStateDir as resolveRuntimeStateDir } from "./state-paths.js";
import { writeInstallLayoutOverrideEvidence } from "./install-layout.js";

type ServerModule = typeof import("@oscharko-dev/keiko-server");
type EvidenceModule = typeof import("@oscharko-dev/keiko-evidence");

const USAGE = `Usage:
  keiko update status [--json]
  keiko update check [--json]
  keiko update apply [--json]

Exit 0: inspected or applied successfully. Exit 1: apply blocked or command failed.
Exit 2: invalid usage. Exit 3: could not check for updates.
Use --json for the preflight result and command exit code.

Support-oriented governed updater commands. The UI remains the primary update
surface; these commands expose the same policy, install-mode, release-impact,
and remediation concepts for headless or support workflows.
`;

const DEFAULT_POLL_INTERVAL_MS = 1_000;
// The update ends by itself, at the latest at its own limit. Giving up earlier would end npm in the
// middle of a slow download and call that a failure.
const DEFAULT_MAX_WAIT_MS = Number.POSITIVE_INFINITY;

type UpdateSubcommand = "status" | "check" | "apply";
type SleepFn = (ms: number) => Promise<void>;

export interface UpdateCliPreflight {
  readonly getStartupReport: () => Promise<UpdatePreflightReport>;
  readonly runManualCheck: () => Promise<UpdatePreflightReport>;
}

export interface UpdateCliDeps {
  readonly preflight?: UpdateCliPreflight | undefined;
  readonly session?: UpdateSessionManager | undefined;
  readonly remediation?: UpdateRemediationManager | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly cwd?: string | undefined;
  readonly sleep?: SleepFn | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly maxWaitMs?: number | undefined;
}

interface UpdateRuntime {
  readonly preflight: UpdateCliPreflight;
  readonly session: UpdateSessionManager;
  readonly remediation: UpdateRemediationManager;
  readonly server?: ServerModule | undefined;
  readonly close: () => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolveWait) => {
    setTimeout(resolveWait, ms);
  });
}

function processEnvFrom(env: EnvSource): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function stringRedactor(env: EnvSource, server: ServerModule): (input: string) => string {
  const redact = server.buildRedactor(env);
  return (input: string): string => {
    const redacted = redact(input);
    return typeof redacted === "string" ? redacted : "[redacted]";
  };
}

function bindPreflight(
  service: UpdatePreflightService,
  handlerDeps: UiHandlerDeps,
): UpdateCliPreflight {
  return {
    getStartupReport: (): Promise<UpdatePreflightReport> => service.getStartupReport(handlerDeps),
    runManualCheck: (): Promise<UpdatePreflightReport> => service.runManualCheck(handlerDeps),
  };
}

function createHandlerDeps(
  env: EnvSource,
  fetchImpl: typeof fetch | undefined,
  server: ServerModule,
  evidence: EvidenceModule,
): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: evidence.createInMemoryEvidenceStore(),
    env,
    redactor: server.buildRedactor(env),
    registry: server.createRunRegistry(),
    modelPortFactory: () => undefined,
    store: server.createInMemoryUiStore(),
    ...(fetchImpl === undefined ? {} : { gatewayReadinessFetch: fetchImpl }),
  };
}

function injectedRuntime(deps: UpdateCliDeps): UpdateRuntime | undefined {
  if (
    deps.preflight === undefined ||
    deps.session === undefined ||
    deps.remediation === undefined
  ) {
    return undefined;
  }
  return {
    preflight: deps.preflight,
    session: deps.session,
    remediation: deps.remediation,
    close: (): undefined => undefined,
  };
}

async function createRuntime(env: EnvSource, deps: UpdateCliDeps): Promise<UpdateRuntime> {
  const injected = injectedRuntime(deps);
  if (injected !== undefined) return injected;
  const [server, evidence] = await Promise.all([loadServer(), loadEvidence()]);
  const handlerDeps = createHandlerDeps(env, deps.fetchImpl, server, evidence);
  const stateDir = resolveRuntimeStateDir(deps.cwd ?? process.cwd(), env);
  let activityLog: ReturnType<ServerModule["createFileServerLogSink"]> | undefined;
  const close = (): void => {
    try {
      handlerDeps.store.close();
    } finally {
      activityLog?.close?.();
    }
  };
  try {
    activityLog = server.createFileServerLogSink(stateDir);
    writeInstallLayoutOverrideEvidence(activityLog, env);
    const candidateAuthority = server.createUpdateCandidateAuthority({ activityLog });
    const localState = server.createUpdateLocalStateManager({ stateDir, activityLog });
    const processEnv = processEnvFrom(env);
    const packageUpdates = server.createPackageUpdates({ env: processEnv, activityLog });
    const service = server.createUpdatePreflightService({
      candidateAuthority,
      packageImpact: packageUpdates.impact,
    });
    return {
      preflight: deps.preflight ?? bindPreflight(service, handlerDeps),
      session:
        deps.session ??
        server.createUpdateSessionManager({
          processEnv,
          lock: server.createStateDirUpdateSessionLock(stateDir),
          redactor: stringRedactor(env, server),
          candidateAuthority,
          localState,
          activityLog,
          packageStager: packageUpdates.stager,
        }),
      remediation: deps.remediation ?? server.createUpdateRemediationManager({ localState }),
      server,
      close,
    };
  } catch (error) {
    try {
      close();
    } catch {
      // Preserve the construction error; both owned resources received a close attempt.
    }
    throw error;
  }
}

function primaryRemediation(
  remediations: readonly ReleaseImpactRemediation[],
): ReleaseImpactRemediation | undefined {
  return remediations.find((item) => item !== "no-action-required") ?? remediations[0];
}

function impactInput(report: UpdatePreflightReport): UpdateReleaseImpactInput | undefined {
  const impact = report.impact;
  if (impact === undefined) return undefined;
  const remediation = primaryRemediation(impact.remediations);
  return {
    affectedStateStores: impact.affectedStateStores,
    stateImpact: impact.stateImpact,
    userActionRequired: impact.userActionRequired,
    ...(remediation === undefined ? {} : { remediation }),
  };
}

function remediationStatus(
  runtime: UpdateRuntime,
  report: UpdatePreflightReport,
): UpdateRemediationStatusReport {
  return runtime.remediation.getStatus({
    targetVersion: report.targetVersion,
    impact: impactInput(report),
    persist: false,
  });
}

function writeLines(io: CliIo, lines: readonly string[]): void {
  io.out(`${lines.join("\n")}\n`);
}

function parseSubcommand(args: readonly string[]): UpdateSubcommand | "help" | undefined {
  const subcommand = args[0];
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") return "help";
  if (subcommand === "status" || subcommand === "check" || subcommand === "apply") {
    return args.length === 1 || (args.length === 2 && args[1] === "--json")
      ? subcommand
      : undefined;
  }
  return undefined;
}

function candidateRequestForApply(
  report: UpdatePreflightReport,
): UpdateSessionStartRequest | undefined {
  const candidate = report.candidate;
  if (candidate === undefined || candidate.targetVersion !== report.targetVersion) return undefined;
  return {
    candidateId: candidate.candidateId,
    confirmationDigest: candidate.confirmationDigest,
    executionToken: candidate.executionToken,
  };
}

function portableApplyFallback(): string {
  return [
    "Use the Keiko update window to retry, review technical details,",
    "keep using the current version, or download the latest Keiko release asset manually.",
  ].join(" ");
}

function releaseEligibilityApplyGuard(
  report: UpdatePreflightReport,
  status: UpdateSessionStatus,
): string | undefined {
  if (report.manualUpdateRequired || !report.oneClickEligible) {
    if (isPortableManagedInstallMode(status.installMode)) {
      return `This portable release asset is not eligible for automatic CLI apply. ${portableApplyFallback()}`;
    }
    return "This release is not eligible for automatic CLI apply. Review the blockers and use the manual path.";
  }
  return undefined;
}

function portableCliApplyGuard(status: UpdateSessionStatus): string | undefined {
  if (!isPortableManagedInstallMode(status.installMode)) return undefined;
  // The desktop update's native handoff needs the running Keiko's launch identity and shutdown
  // trigger, which only the in-app attempt holds (ADR-0121 D5); the CLI therefore points there.
  return [
    "Portable-managed one-click updates run through the Keiko update window.",
    "Open Keiko and use Review updates to apply, retry, inspect remediation,",
    "or download the latest release asset manually.",
    "Keiko then relaunches the new version and updates its Windows runtime gateway by itself.",
  ].join(" ");
}

function policyApplyGuard(status: UpdateSessionStatus): string | undefined {
  if (status.policy.enabled) return undefined;
  if (isPortableManagedInstallMode(status.installMode)) {
    return `${status.policy.reason ?? "Portable self-update is disabled by policy."} ${portableApplyFallback()}`;
  }
  return `${status.policy.reason ?? "Package mutation is disabled."} Use your package manager outside Keiko, then restart Keiko.`;
}

function installModeApplyGuard(status: UpdateSessionStatus): string | undefined {
  if (status.installMode.status === "supported") return undefined;
  if (
    isPortableManagedInstallMode(status.installMode) ||
    status.installMode.installKind?.startsWith("portable-") === true
  ) {
    return (
      status.installMode.manualInstructions ??
      [
        "Portable self-update is unavailable for this install.",
        "Keep using the current version, choose a managed user-writable install location",
        "when setup asks, or download the latest release asset manually.",
      ].join(" ")
    );
  }
  return (
    status.installMode.manualInstructions ??
    "Automatic update is unavailable. Use your package manager outside Keiko, then restart Keiko."
  );
}

function remediationApplyGuard(remediation: UpdateRemediationStatusReport): string | undefined {
  if (
    remediation.overallStatus === "manual-review-required" ||
    remediation.overallStatus === "failed"
  ) {
    return "Required remediation needs manual review before the update can be completed.";
  }
  return undefined;
}

// Startup deliberately leaves package review to the manual check.
function pendingStartupReview(command: UpdateSubcommand, report: UpdatePreflightReport): boolean {
  return (
    command === "status" &&
    report.blockers.length === 1 &&
    report.blockers[0]?.code === "release-impact-not-loaded"
  );
}

function applyGuard(
  report: UpdatePreflightReport,
  status: UpdateSessionStatus,
  remediation: UpdateRemediationStatusReport,
  command: UpdateSubcommand,
  candidate: UpdateSessionStartRequest | undefined,
): string | undefined {
  const localGuard = policyApplyGuard(status) ?? installModeApplyGuard(status);
  if (localGuard !== undefined) return localGuard;
  if (pendingStartupReview(command, report)) return undefined;
  const guard =
    releaseEligibilityApplyGuard(report, status) ??
    portableCliApplyGuard(status) ??
    remediationApplyGuard(remediation);
  if (guard !== undefined) return guard;
  if (command === "apply" && candidate === undefined) {
    return "The fresh update check did not issue a usable server-approved candidate. Run `keiko update check` and retry.";
  }
  return undefined;
}

function terminalSessionFor(
  status: UpdateSessionStatus,
  sessionId: string,
): UpdateSession | undefined {
  for (const session of [status.activeSession, status.lastSession]) {
    if (session?.sessionId === sessionId) return session;
  }
  return undefined;
}

// KEIKO-0809: the loop used `pollIntervalMs` as both the sleep interval AND the loop
// counter increment, so a 0 (or negative) poll interval — trivially reachable from a
// test's injected deps — meant `elapsed += 0` and an unbounded spin. Clamp the sleep
// interval to a minimum of 1 ms so the wall-clock bound (`maxWaitMs`) actually ticks.
const MIN_POLL_INTERVAL_MS = 1;

async function waitForTerminalSession(
  manager: UpdateSessionManager,
  sessionId: string,
  sleep: SleepFn,
  pollIntervalMs: number,
  maxWaitMs: number,
): Promise<UpdateSession | undefined> {
  const effectiveInterval = Math.max(pollIntervalMs, MIN_POLL_INTERVAL_MS);
  for (let elapsed = 0; elapsed <= maxWaitMs; elapsed += effectiveInterval) {
    const session = terminalSessionFor(manager.getStatus(), sessionId);
    if (session !== undefined && isTerminalUpdateSession(session)) return session;
    await sleep(effectiveInterval);
  }
  return terminalSessionFor(manager.getStatus(), sessionId);
}

function successfulApply(session: UpdateSession | undefined): boolean {
  return session?.phase === "restart-required" || session?.phase === "succeeded";
}

function applyRefused(
  command: UpdateSubcommand,
  report: UpdatePreflightReport,
  outcome: UpdateResult,
): boolean {
  return command === "apply" && outcome.result === "blocked" && report.updateAvailable;
}

async function runCommand(
  runtime: UpdateRuntime,
  io: CliIo,
  deps: UpdateCliDeps,
  command: UpdateSubcommand,
  json: boolean,
): Promise<number> {
  const report =
    command === "status"
      ? await runtime.preflight.getStartupReport()
      : await runtime.preflight.runManualCheck();
  const status = runtime.session.getStatus();
  const remediation = remediationStatus(runtime, report);
  const candidate = candidateRequestForApply(report);
  const guard = applyGuard(report, status, remediation, command, candidate);
  const outcome = updateResult(report, guard);
  const title = `Keiko update ${command}`;
  const refused = applyRefused(command, report, outcome);
  if (!json) {
    writeLines(io, renderUpdateStatus({ title, report, status, remediation, outcome, refused }));
  }
  let exitCode = 0;
  if (outcome.result === "could-not-check") exitCode = 3;
  else if (
    command === "apply" &&
    outcome.result === "update-available" &&
    candidate !== undefined
  ) {
    exitCode = await runApply(runtime, io, deps, report, status, candidate, json);
  } else if (refused) {
    if (!json) io.err(`keiko update apply: ${outcome.message}\n`);
    exitCode = 1;
  }
  if (json) io.out(updateSummary(outcome, exitCode));
  return exitCode;
}

async function runApply(
  runtime: UpdateRuntime,
  io: CliIo,
  deps: UpdateCliDeps,
  report: UpdatePreflightReport,
  status: UpdateSessionStatus,
  candidate: UpdateSessionStartRequest,
  json: boolean,
): Promise<number> {
  const started = runtime.session.start(candidate, report);
  if (!json)
    io.out(
      `Update session: ${started.reused ? "reused" : "started"} for ${report.targetVersion ?? "the approved target"}\n`,
    );
  const terminal = await waitForTerminalSession(
    runtime.session,
    started.session.sessionId,
    deps.sleep ?? defaultSleep,
    deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    deps.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
  );
  if (!json) writeLines(io, renderApplyTerminal(terminal, status));
  return successfulApply(terminal) ? 0 : 1;
}

function errorDiscriminator(error: unknown): string {
  const name = error instanceof Error ? error.name : "UnknownError";
  const code =
    error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  return code === undefined ? name : `${name} (${code})`;
}

// Body-free error discriminator. The UpdateSessionError branch keeps its already-vetted
// error.message (that type is authored to be operator-safe). For every other error we emit
// only the error's constructor name plus, when present, the errno `code` — no message, no
// stack, no path — and route the fragment through the same secret redactor createRuntime uses
// so a redactor rule authored for that runtime also masks anything that ever leaked into a
// constructor/code string. When createRuntime itself threw, `server` is undefined and we fall
// back to the unredacted discriminator (never to silence — see #KEIKO-0486 root cause).
function safeErrorMessage(
  error: unknown,
  env: EnvSource,
  server: ServerModule | undefined,
): string {
  if (server !== undefined && error instanceof server.UpdateSessionError) return error.message;
  const discriminator = errorDiscriminator(error);
  const redacted =
    server === undefined ? discriminator : stringRedactor(env, server)(discriminator);
  return `Unexpected update command failure. ${redacted}`;
}

export async function runUpdateCli(
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps: UpdateCliDeps = {},
): Promise<number> {
  const subcommand = parseSubcommand(args);
  if (subcommand === "help") {
    io.out(USAGE);
    return 0;
  }
  if (subcommand === undefined) {
    io.err(USAGE);
    return 2;
  }
  let runtime: UpdateRuntime | undefined;
  try {
    runtime = await createRuntime(env, deps);
    return await runCommand(runtime, io, deps, subcommand, args[1] === "--json");
  } catch (error) {
    io.err(`keiko update ${subcommand}: ${safeErrorMessage(error, env, runtime?.server)}\n`);
    return 1;
  } finally {
    runtime?.close();
  }
}
