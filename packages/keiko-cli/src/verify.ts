// `keiko verify` — the real verification gate (NOT a dry-run). It detects the workspace, builds a
// plan from the detected npm scripts, runs the allowlisted commands through the #6 safe tool layer
// under per-command resource limits, and prints a redacted human table (or --json of the report).
// Exit 0 when overall status is `passed` or `skipped`; 1 when a step did not pass or a
// workspace/runtime error occurred; 2 on a usage error; 3 when a check did not run (refused, or on
// Windows interrupted), so it is never taken for a pass or a failed check. Elsewhere Ctrl+C ends the
// process itself.
// Mirrors runContextCli's structure (flag parsing, --json, typed error catch at the boundary).

import { randomUUID } from "node:crypto";
import {
  activityLogEvent,
  defineActivityLogOperation,
  recordActivityLogLoss,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  causeChain,
  getServerLogger,
  keikoStackFrames,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import type {
  VerificationDeps,
  VerificationKind,
  VerificationPlan,
  VerificationReport,
} from "@oscharko-dev/keiko-verification";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
// GEN-PERF-CLI-001 — workspace/verification graphs load on dispatch, not CLI parse.
import { loadServer, loadVerification, loadWorkspaceModule } from "./lazy-modules.js";
import type { CliIo } from "./runner.js";

const VALID_KINDS: ReadonlySet<string> = new Set<VerificationKind>([
  "test",
  "targeted-test",
  "typecheck",
  "lint",
  "build",
]);

const USAGE = `Usage:
  keiko verify [--dir PATH] [--only KIND[,KIND]] [--changed FILE[,FILE]] [--json]

Runs the project's own gates (typecheck, lint, test, build) through the safe tool
layer under per-command resource limits and prints a redacted evidence summary.
KIND is one of: test, targeted-test, typecheck, lint, build.

Exit codes: 0 nothing failed (a skipped step was not checked; the summary lists it),
1 a check failed or the project or plan could not be used, 2 usage error,
3 a check could not run and nothing about it was verified.
`;

const EXIT_NOT_VERIFIED = 3;

const CLI_VERIFY_NOT_VERIFIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.verify.not-verified",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "verify.reportRefusal",
  fields: {
    // `step-refused`: a planned step was denied. `scope-failed`: the Windows step scope could not
    // be set up, so no step ran. `interrupted`: the run was left on Ctrl+C.
    notVerifiedStage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["step-refused", "scope-failed", "interrupted"],
    },
    deniedCount: { type: "integer", dataClass: "count", required: true },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxItems: 8,
      maxLength: 512,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxItems: 5,
      maxLength: 64,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["cli-verify-not-verified"],
  proofIds: ["cli.verify.not-verified.emitted-line"],
  releaseImpact: "patch",
});

// The server's one Windows step scope (ADR-0043 D20/D21), the same a workflow's verify stage uses.
type StepScope = ReturnType<
  typeof import("@oscharko-dev/keiko-server").workflowVerificationStepScope
>;

/** What the command asks of the host; injectable so a test needs no Windows machine. */
export interface VerifyHost {
  readonly platform: NodeJS.Platform;
  readonly stepScope: (correlationId: string, signal: AbortSignal) => Promise<StepScope>;
  /** Ends a start check still waiting for its program, so the command can exit. */
  readonly releaseStartChecks: () => Promise<void>;
  readonly activityLog: () => Promise<Pick<ServerLogSink, "write">>;
}

export const NODE_VERIFY_HOST: VerifyHost = {
  platform: process.platform,
  stepScope: async (correlationId, signal) =>
    (await loadWindowsVerificationServer()).workflowVerificationStepScope(correlationId, signal),
  releaseStartChecks: async () => {
    (await loadServer()).releaseWindowsProgramProbes();
  },
  activityLog: () =>
    Promise.resolve({
      write(event): void {
        getServerLogger().log(event.level ?? "warn", event);
      },
    }),
};

interface VerifyArgs {
  readonly dir: string;
  readonly only: readonly VerificationKind[] | undefined;
  readonly changed: readonly string[] | undefined;
  readonly json: boolean;
}

function parseKinds(raw: string): readonly VerificationKind[] | null {
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.some((p) => !VALID_KINDS.has(p))) {
    return null;
  }
  return parts as readonly VerificationKind[];
}

interface RawVerifyOptions {
  dir?: string | undefined;
  only?: string | undefined;
  changed?: string | undefined;
  json: boolean;
}

// KEIKO-0492: left-to-right scan, mirroring parseUiArgs/parseUninstallArgs. Any token that is not
// `--json`, `--dir <v>`, `--only <v>`, or `--changed <v>` is a usage error — this is what stops a
// mistyped `--onlyy` from being silently ignored and escalating a targeted run into the full plan.
// Empty and `--`-prefixed values are also rejected (an empty `--dir` used to fall through to
// `detectWorkspace("")` because `??` does not replace `""`).
function readValueFlag(
  args: readonly string[],
  index: number,
  raw: RawVerifyOptions,
  flag: "--dir" | "--only" | "--changed",
): number | null {
  const value = args[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith("--")) {
    return null;
  }
  if (flag === "--dir") raw.dir = value;
  else if (flag === "--only") raw.only = value;
  else raw.changed = value;
  return index + 2;
}

function collectVerifyOptions(args: readonly string[]): RawVerifyOptions | null {
  const raw: RawVerifyOptions = { json: false };
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--json") {
      raw.json = true;
      i += 1;
      continue;
    }
    if (arg === "--dir" || arg === "--only" || arg === "--changed") {
      const next = readValueFlag(args, i, raw, arg);
      if (next === null) return null;
      i = next;
      continue;
    }
    return null;
  }
  return raw;
}

function parseArgs(args: readonly string[]): VerifyArgs | null {
  const raw = collectVerifyOptions(args);
  if (raw === null) return null;
  const only = raw.only === undefined ? undefined : parseKinds(raw.only);
  if (only === null) return null;
  const changed =
    raw.changed === undefined ? undefined : raw.changed.split(",").map((p) => p.trim());
  return { dir: raw.dir ?? ".", only, changed, json: raw.json };
}

// The Windows step scope itself failed, for example because application control blocks the step's
// Node.js: no step ran, which is neither a pass nor a failed check.
class StepScopeError extends Error {}

async function loadWindowsVerificationServer(): ReturnType<typeof loadServer> {
  try {
    return await loadServer();
  } catch (cause) {
    throw new StepScopeError(
      "Keiko's Windows verification support could not load. Repair or reinstall Keiko and try again.",
      { cause },
    );
  }
}

// The run was left on Ctrl+C: nothing about the scope failed.
class InterruptedError extends Error {}

const CONTAINER_STOPPED_NOTE =
  "Note: a container engine is installed but does not answer on this computer or does not run " +
  "Linux containers, so the checks do not use it.\n";

const PRIVATE_COPY_NOTE =
  "Note: the checks ran in a private copy of the project; files a build writes are not kept.\n";

// A refused or skipped step never started, and a cancelled one may not have: only a verdict proves
// that a check ran in the private copy.
function ranInCopy(result: VerificationReport["results"][number]): boolean {
  return !["denied", "skipped", "cancelled"].includes(result.status);
}

// Ctrl+C ends the running step, so the scope still removes its private copies.
async function withInterrupt<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const interrupt = (): void => {
    controller.abort();
  };
  process.once("SIGINT", interrupt);
  try {
    return await run(controller.signal);
  } finally {
    process.removeListener("SIGINT", interrupt);
  }
}

// The step scope names its own backends, so the run never asks the engines and the scope's answers
// are what the person is told.
function reportPassedOverEngines(
  stepScope: Parameters<Parameters<StepScope>[1]>[0],
  deps: VerificationDeps,
  io: CliIo,
): void {
  const engines = stepScope?.passedOverEngines ?? [];
  for (const engine of engines) deps.onContainerEnginePassedOver?.(engine);
  if (engines.length === 0 && stepScope?.containerEngineStopped === true) {
    io.err(CONTAINER_STOPPED_NOTE);
  }
}

// On Windows the plan runs inside the shared step scope, so its steps get the step supervisor and a
// private copy of the workspace where no container runtime serves. Elsewhere nothing is added.
async function runInHostScope(
  plan: VerificationPlan,
  deps: VerificationDeps,
  host: VerifyHost,
  io: CliIo,
  correlationId: string,
): Promise<VerificationReport> {
  const { runVerification, VerificationError } = await loadVerification();
  if (host.platform !== "win32") return runVerification(plan, deps);
  let interrupt: AbortSignal | undefined;
  try {
    // The handler also covers the wait for the workspace and the removal of the private copies.
    return await withInterrupt(async (signal) => {
      interrupt = signal;
      const scope = await host.stepScope(correlationId, signal);
      try {
        return await scope(deps.workspace, async (stepScope) => {
          reportPassedOverEngines(stepScope, deps, io);
          const report = await runVerification(plan, {
            ...deps,
            ...stepScope,
            platform: host.platform,
            signal,
          });
          if (stepScope?.stepWorkspace !== undefined && report.results.some(ranInCopy)) {
            io.err(PRIVATE_COPY_NOTE);
          }
          return report;
        });
      } finally {
        // Ctrl+C leaves a silent program's check waiting; it must not hold the process for its
        // minute. Without a step scope nothing waits.
        await host.releaseStartChecks();
      }
    });
  } catch (error) {
    throw await windowsScopeFailure(error, interrupt, VerificationError);
  }
}

async function windowsScopeFailure(
  error: unknown,
  interrupt: AbortSignal | undefined,
  VerificationError: Awaited<ReturnType<typeof loadVerification>>["VerificationError"],
): Promise<Error> {
  // The CLI's own typed errors and a programming error keep their ordinary reporting.
  const { WorkspaceError } = await loadWorkspaceModule();
  if (error instanceof VerificationError || error instanceof WorkspaceError) return error;
  if (error instanceof TypeError || error instanceof ReferenceError) return error;
  if (interrupt?.aborted === true) return new InterruptedError("interrupted", { cause: error });
  if (error instanceof StepScopeError) return error;
  return new StepScopeError(error instanceof Error ? error.message : "unknown error", {
    cause: error,
  });
}

async function runPlan(
  parsed: VerifyArgs,
  io: CliIo,
  host: VerifyHost,
  correlationId: string,
): Promise<VerificationReport> {
  const [{ detectWorkspace }, verification] = await Promise.all([
    loadWorkspaceModule(),
    loadVerification(),
  ]);
  const workspace: WorkspaceInfo = detectWorkspace(parsed.dir);
  const catalog = verification.detectScripts(workspace);
  const plan = verification.buildVerificationPlan(workspace, catalog, {
    only: parsed.only,
    changedFiles: parsed.changed,
  });
  if (plan.steps.length === 0) {
    throw new verification.EmptyPlanError(
      "verification plan contains no runnable or skipped steps",
    );
  }
  const deps: VerificationDeps = {
    workspace,
    networkEnforcement: "enforce-or-degrade",
    onContainerEnginePassedOver: (engine) => {
      const name = engine === "docker" ? "Docker" : "Podman";
      io.err(
        `Note: ${name} is installed but does not answer on this computer or does not run Linux ` +
          "containers, so the checks do not use it.\n",
      );
    },
  };
  return runInHostScope(plan, deps, host, io, correlationId);
}

async function renderText(report: VerificationReport, io: CliIo): Promise<void> {
  const { buildVerificationSummary, verificationVerdictText } = await loadVerification();
  const summary = buildVerificationSummary(report);
  io.out(`Verification: ${verificationVerdictText(report)} (${String(summary.durationMs)}ms)\n`);
  io.out("KIND\tSTATUS\tEXIT\tMS\tCOMMAND\tDETAIL\n");
  for (const r of summary.results) {
    const exit = r.exitCode === null ? "-" : String(r.exitCode);
    io.out(
      `${r.kind}\t${r.status}\t${exit}\t${String(r.durationMs)}\t${r.command}\t${r.detail ?? ""}\n`,
    );
  }
}

async function logNotVerified(
  host: VerifyHost,
  correlationId: string,
  stage: "step-refused" | "scope-failed" | "interrupted",
  deniedCount: number,
  failure?: StepScopeError | InterruptedError,
): Promise<void> {
  const frames = failure === undefined ? [] : keikoStackFrames(failure.cause);
  // The wrapper's chain starts with the failure itself, so its own class is named as well.
  const causes = failure === undefined ? [] : causeChain(failure);
  const event = activityLogEvent(
    CLI_VERIFY_NOT_VERIFIED_OPERATION,
    {
      level: "warn",
      errorKind: stage === "interrupted" ? "cancelled" : "unavailable",
      correlationId,
    },
    {
      notVerifiedStage: stage,
      deniedCount,
      ...(frames.length === 0 ? {} : { frames }),
      ...(causes.length === 0 ? {} : { causeChain: causes }),
    },
  );
  try {
    (await host.activityLog()).write(event);
  } catch {
    recordActivityLogLoss("logger-unavailable");
  }
}

// The planner's "no backend" refusals and the unusable step supervisor.
const NO_ISOLATION =
  /no compatible sandbox backend|no enforcing sandbox backend|could not (?:prepare|start) the step supervisor|step supervisor is (?:missing|unavailable)/u;

// Only a missing or unusable isolation backend is something the helper or the Workbench can solve;
// any other refusal (a missing `npm`, a command policy) is named in the check's own detail.
function isolationRefused(report: VerificationReport): boolean {
  return report.results.some(
    (result) => result.status === "denied" && NO_ISOLATION.test(result.detail ?? ""),
  );
}

// A refused run is logged, and on Windows says in one line why and which ways work.
async function reportRefusal(
  report: VerificationReport,
  io: CliIo,
  host: VerifyHost,
  correlationId: string,
): Promise<void> {
  if (report.overallStatus === "cancelled") {
    await logNotVerified(host, correlationId, "interrupted", 0);
  }
  if (report.overallStatus !== "denied") return;
  await logNotVerified(host, correlationId, "step-refused", report.counts.denied);
  if (host.platform !== "win32") return;
  io.err(
    isolationRefused(report)
      ? "Not checked: Windows could not run the check in isolation here. Ask your IT to allow " +
          "Keiko's helper keiko-runtime-supervisor.exe, or run the check in the Coding Workbench, " +
          "which asks for your approval.\n"
      : "Not checked: a check was refused before it could run; the check's detail says why.\n",
  );
}

// "skipped" (at least one planned step did not run) is printed as "not fully checked", never as
// "passed" (#3390); for the operator's CLI it is still not a failure -- exit 0, with the summary
// naming what did not run.
function exitCodeFor(status: VerificationReport["overallStatus"]): number {
  // An interrupted run proved nothing either.
  if (status === "denied" || status === "cancelled") return EXIT_NOT_VERIFIED;
  return status === "passed" || status === "skipped" ? 0 : 1;
}

// A run that did not check anything says so with its own exit code; a typed workspace or
// verification error keeps exit 1; anything else is a defect and is thrown on.
async function reportFailure(
  error: unknown,
  io: CliIo,
  host: VerifyHost,
  correlationId: string,
): Promise<number> {
  const [{ WorkspaceError }, { VerificationError }] = await Promise.all([
    loadWorkspaceModule(),
    loadVerification(),
  ]);
  if (error instanceof InterruptedError) {
    await logNotVerified(host, correlationId, "interrupted", 0, error);
    io.err("Not checked: interrupted.\n");
    return EXIT_NOT_VERIFIED;
  }
  if (error instanceof StepScopeError) {
    await logNotVerified(host, correlationId, "scope-failed", 0, error);
    io.err(`Not checked: ${error.message}\n`);
    return EXIT_NOT_VERIFIED;
  }
  if (error instanceof WorkspaceError) {
    io.err(`Error [${error.code}]: ${error.message}\n`);
    return 1;
  }
  if (error instanceof VerificationError) {
    io.err(`Error [${error.code}]: ${error.message}\n`);
    return 1;
  }
  throw error;
}

export async function runVerifyCli(
  args: readonly string[],
  io: CliIo,
  host: VerifyHost = NODE_VERIFY_HOST,
): Promise<number> {
  // Issue #640: handle --help / -h before workflow-arg validation so help discovery exits 0
  // with usage on stdout, not 2 with a validation error on stderr.
  if (args.includes("--help") || args.includes("-h")) {
    io.out(USAGE);
    return 0;
  }
  const parsed = parseArgs(args);
  if (parsed === null) {
    io.err(USAGE);
    return 2;
  }
  const { buildVerificationSummary } = await loadVerification();
  const correlationId = randomUUID();
  try {
    const report = await runPlan(parsed, io, host, correlationId);
    if (parsed.json) {
      io.out(`${JSON.stringify(buildVerificationSummary(report), null, 2)}\n`);
    } else {
      await renderText(report, io);
    }
    await reportRefusal(report, io, host, correlationId);
    return exitCodeFor(report.overallStatus);
  } catch (error) {
    return reportFailure(error, io, host, correlationId);
  }
}
