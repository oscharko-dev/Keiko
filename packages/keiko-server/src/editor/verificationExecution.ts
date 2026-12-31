// Shared editor verification execution primitive (Issue #2211, Epic #2092, ADR-0043 D4). Extracted
// from postApplyVerification.ts's previously-inline "probe network isolation, then run under
// enforce-or-fail-closed" composition so BOTH callers use one implementation: the patch-apply
// post-apply phase (unchanged, synchronous) and the new editor verification route
// (VerificationRunnerManager). No new execution pipeline — this composes the UNCHANGED
// keiko-verification orchestrator with the keiko-sandbox network-isolation probe, exactly as the
// post-apply phase did before the extraction.
//
// Network and execution-root writes are enforced fail-closed: the host is probed for a backend and the
// orchestrator runs with "enforce-or-fail-closed". On a host with a backend the run executes with
// network:"none" and filesystem:"execution-root" (attested); without one, code is not executed and steps are
// reported `denied`.

import {
  currentPlatform,
  planIsolatedRun,
  type BackendAvailability,
  probeBackends,
  resolveLocalDockerEndpoint,
  LocalDockerEndpointUnavailableError,
} from "@oscharko-dev/keiko-sandbox";
import { CommandDeniedError, runCommand } from "@oscharko-dev/keiko-tools";
import { closedWindowsStepIssue } from "@oscharko-dev/keiko-tools/internal/exec";
import { detectContainerEngines } from "../runtime/containerEngineDetector.js";
import { createHash } from "node:crypto";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  CONTAINER_ENGINE_QUESTIONS,
  localDockerEngineAnswer,
  selectedEngine,
  type ContainerEngineAnswer,
  type ContainerEngineQuestions,
} from "@oscharko-dev/keiko-tools";
import {
  runVerification,
  type NetworkEnforcementMode,
  type ScriptBindingOutcome,
  type VerificationPlan,
  type VerificationReport,
  type VerificationStepOutput,
  type VerificationDeps,
} from "@oscharko-dev/keiko-verification";
import type {
  CommandTerminationEvidence,
  WindowsStepSupervisor,
} from "@oscharko-dev/keiko-contracts";
import type { WorkspaceFs, WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import {
  logCommandDescendantsSwept,
  logCommandTermination,
  processServerLogSink,
} from "../process-log-sink.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { createWorkspaceMutexRegistry, fileWriteKeys } from "../task-workspace/mutex.js";

import type { WindowsLaunchRefusal } from "../coding-runtime/windowsProgramProbe.js";
import { recordProcessGuardUnavailable } from "../coding-runtime/windowsUnguardedRuntime.js";
import {
  noteUnguardedCheckBegun,
  unguardedCheckAnswer,
  type UnguardedOutcome,
} from "../coding-runtime/unguardedRunChoice.js";
import { resolveVerificationRuntimeTarget } from "./verificationRuntimeTarget.js";
import { windowsScriptProbeRecorder } from "./windowsScriptProbe.js";
import {
  StepNodePinMismatchError,
  StepNodeStartUnavailableError,
  UnguardedCheckChoiceError,
} from "./verificationRunnerErrors.js";
import {
  nodeStepNodeCopyPorts,
  privateStepNode,
  type PrivateStepNode,
  type RefusedStepNode,
  type StepNodeCopyPorts,
} from "./windowsStepNode.js";
import {
  attestWindowsStepSupervisor,
  resolveWindowsStepSupervisorSync,
  type WindowsStepAttestationTimings,
  type WorkbenchStepProbe,
} from "./windowsStepSupervisor.js";
import { servedBackendsRecorded } from "./containerEngineEvidence.js";
import {
  privateStepWorkspace,
  type PrivateStepWorkspace,
  type StepCopyCleanup,
} from "./windowsStepWorkspace.js";

const verificationWorkspaces = createWorkspaceMutexRegistry();
const VERIFICATION_WORKSPACE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.workspace",
  category: "process",
  owner: "keiko-server",
  emitter: "editor.verificationExecution.workspaceAdmission",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "waiting",
        "abandoned",
        "acquired",
        "released",
        "runtime-target",
        "windows-workbench-host",
        "probe-failed",
        "probe-waiting",
        "probe-timeout",
        "probe-mismatch",
        "probe-silent-exit",
      ],
    },
    workspaceDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    runtimeTargetOutcome: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["measured", "refused"],
    },
    runtimeIdentityDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["verification-runner-failure"],
  proofIds: ["editor.verification.workspace.emitted-line"],
  releaseImpact: "patch",
});

function workspaceAdmission(
  args: ExecuteVerificationArgs,
  state:
    | "waiting"
    | "abandoned"
    | "acquired"
    | "released"
    | "runtime-target"
    | "windows-workbench-host"
    | "probe-failed"
    | "probe-waiting"
    | "probe-timeout"
    | "probe-mismatch"
    | "probe-silent-exit",
  runtimeTargetOutcome?: "measured" | "refused",
  runtimeIdentityDigest?: string,
): void {
  (args.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      VERIFICATION_WORKSPACE_OPERATION,
      { correlationId: args.correlationId ?? UNKNOWN_CORRELATION_ID },
      {
        state,
        workspaceDigest: createHash("sha256").update(args.workspace.root).digest("hex"),
        ...(runtimeTargetOutcome === undefined ? {} : { runtimeTargetOutcome }),
        ...(runtimeIdentityDigest === undefined ? {} : { runtimeIdentityDigest }),
      },
    ),
  );
}

export interface NetworkIsolationProbe {
  readonly available: boolean;
  readonly backend: string;
  // How the container engine that `backend` names answered (#4519). Beside another backend it is the
  // answer of the first engine that was passed over (#4947).
  readonly engine?: ContainerEngineAnswer | undefined;
}

// The local Docker endpoint the run would use, or undefined when none is usable.
function localDockerHost(
  cwd: string,
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string | undefined,
): string | undefined {
  try {
    const endpoint = resolveLocalDockerEndpoint(process.env, cwd);
    return endpoint.kind === "available" ? endpoint.host : undefined;
  } catch (error) {
    if (!(error instanceof LocalDockerEndpointUnavailableError)) throw error;
    emitServerDiagnostic(
      diagnostics,
      serverDiagnosticFromError({
        correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
        operation: "verification.isolation-probe",
        source: "verification.isolation-probe.local-docker",
        error,
        redact: () => "docker-local-context-unavailable",
      }),
    );
    return undefined;
  }
}

// Probes whether THIS host can enforce a deny-by-default network-egress boundary for a run rooted at
// `cwd`, with writes confined to that execution root. No untrusted command is
// spawned during the probe.
// The host's backends: the probed ones, and on Windows the verified supervisor, never a PATH entry.
function isolationAvailability(
  platform: NodeJS.Platform,
  windowsStep: ResolvedWindowsStep,
  installed: BackendAvailability = probeBackends(),
): BackendAvailability {
  return {
    ...installed,
    windowsAppContainer: platform === "win32" && windowsStep.supervisor !== undefined,
  };
}

/**
 * The Windows step supervisor of ONE verification execution, resolved once and handed to the isolation
 * probe and to the run, so the runtime behind it is discovered (and its payload verified) once and
 * never remembered beyond that execution: a refusal that was transient, or a runtime package
 * reinstalled meanwhile, is seen by the next execution (#4491).
 */
export interface ResolvedWindowsStep {
  readonly probeWorkbench?: WorkbenchStepProbe | undefined;
  readonly supervisor: WindowsStepSupervisor | undefined;
  /** How long the supervisor and the step Node.js took to attest; absent off Windows. */
  readonly attestation?: WindowsStepAttestationTimings | undefined;
}

async function resolveWindowsStep(
  platform: NodeJS.Platform,
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): Promise<ResolvedWindowsStep> {
  if (platform !== "win32") return { supervisor: undefined };
  return attestWindowsStepSupervisor({ activityLog, correlationId });
}

// The one synchronous caller (the workflow dispatch's capability probe) keeps the blocking read.
function resolveWindowsStepSync(
  platform: NodeJS.Platform,
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): ResolvedWindowsStep {
  return {
    supervisor:
      platform === "win32"
        ? resolveWindowsStepSupervisorSync({ activityLog, correlationId })
        : undefined,
  };
}

// Native Workbench verification shares the runtime's node_modules. A container's foreign target
// cannot install into that tree (ADR-0043 D17). Select a qualified host backend before trust,
// never after an install or step failed. Keep the planner's full execution-root checks.
function verificationCandidates(
  availability: BackendAvailability,
  platform: NodeJS.Platform,
  sharedHost: VerificationDeps["sharedHostPlatform"],
): BackendAvailability {
  if (
    platform !== "darwin" ||
    sharedHost?.os !== platform ||
    sharedHost.cpu !== process.arch ||
    !availability.seatbelt ||
    availability.seatbeltDescendantOwner !== true
  )
    return availability;
  return { ...availability, docker: false, podman: false };
}

/**
 * The execution-root backend a verification run gets on this host, and whether it can enforce. A
 * Docker that is installed but not served is no backend: the run then goes to the backend the host
 * has without it, as on a host without a container runtime (Seatbelt with its descendant owner on
 * macOS, the supervisor's step backend on Windows; #4496, #4878, ADR-0043 D20 and D22).
 */
export function planIsolationProbe(
  cwd: string,
  availability: BackendAvailability,
  platform: NodeJS.Platform,
  dockerServed: () => boolean,
  sharedHost?: VerificationDeps["sharedHostPlatform"],
): NetworkIsolationProbe {
  const candidates = verificationCandidates(availability, platform, sharedHost);
  const dockerUnavailable = selectedEngine(candidates, platform) === "docker" && !dockerServed();
  const decision = planIsolatedRun(
    { command: "node", args: [], cwd, network: "none", filesystem: "execution-root" },
    dockerUnavailable ? { ...candidates, docker: false } : candidates,
    platform,
  );
  const available =
    decision.kind === "wrapped" &&
    decision.attestation.networkEnforced &&
    decision.attestation.filesystemEnforced;
  // Keep the original refusal label when the fallback cannot enforce both boundaries.
  if (dockerUnavailable && !available) return { available: false, backend: "container-docker" };
  return { available, backend: decision.attestation.backend };
}

export function probeNetworkIsolation(
  cwd: string,
  diagnostics?: ServerDiagnosticSink,
  correlationId?: string,
  activityLog: ServerLogSink = processServerLogSink(),
): NetworkIsolationProbe {
  const platform = currentPlatform();
  return planIsolationProbe(
    cwd,
    isolationAvailability(platform, resolveWindowsStepSync(platform, activityLog, correlationId)),
    platform,
    () => localDockerHost(cwd, diagnostics, correlationId) !== undefined,
  );
}

// Docker is asked at the endpoint the run would use; a context that cannot be read is recorded.
function engineQuestions(
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string | undefined,
  scan?: HostScan,
): ContainerEngineQuestions {
  return {
    ...CONTAINER_ENGINE_QUESTIONS,
    docker: ({ cwd }): Promise<ContainerEngineAnswer> => {
      const host = localDockerHost(cwd, diagnostics, correlationId);
      if (host === undefined) return Promise.resolve("refused");
      if (scan?.dockerHost === host) return Promise.resolve("answered");
      return localDockerEngineAnswer(host).then((answer) => {
        if (scan !== undefined && answer === "answered") scan.dockerHost = host;
        return answer;
      });
    },
  };
}

/**
 * The probe a verification run executes under: `probeNetworkIsolation` over the backends that are
 * served. A Docker or Podman that is installed and does not answer (#4519, #4947) counts as not
 * installed, so the run goes to the backend the host has without it (Seatbelt, the supervisor's
 * step backend). Without another one the run is refused in the engine's name, instead of failing
 * inside its client as if the project's own check had failed.
 */
export async function probeNetworkIsolationServed(
  cwd: string,
  diagnostics?: ServerDiagnosticSink,
  correlationId?: string,
  windowsStep?: ResolvedWindowsStep,
  installed?: BackendAvailability,
  sharedHost?: VerificationDeps["sharedHostPlatform"],
  activityLog: ServerLogSink = processServerLogSink(),
): Promise<NetworkIsolationProbe> {
  const served = await servedNetworkIsolation({
    cwd,
    diagnostics,
    correlationId,
    windowsStep,
    installed,
    sharedHost,
    activityLog,
  });
  return served.probe;
}

interface ServedIsolationRequest {
  readonly cwd: string;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly correlationId: string | undefined;
  readonly windowsStep: ResolvedWindowsStep | undefined;
  readonly installed: BackendAvailability | undefined;
  readonly sharedHost: VerificationDeps["sharedHostPlatform"];
  readonly scan?: HostScan | undefined;
  readonly activityLog: ServerLogSink;
}

async function servedNetworkIsolation({
  cwd,
  diagnostics,
  correlationId,
  windowsStep,
  installed,
  sharedHost,
  scan,
  activityLog,
}: ServedIsolationRequest): Promise<
  Pick<TimedNetworkIsolationProbe, "probe" | "passedOverEngines">
> {
  const platform = currentPlatform();
  const availability = isolationAvailability(
    platform,
    windowsStep ?? (await resolveWindowsStep(platform, activityLog, correlationId)),
    installed,
  );
  const candidates = verificationCandidates(availability, platform, sharedHost);
  const served = await servedBackendsRecorded(
    candidates,
    { cwd, processEnv: process.env, platform },
    correlationId,
    engineQuestions(diagnostics, correlationId, scan),
  );
  const probe = planIsolationProbe(cwd, served.availability, platform, () => true);
  const passedOver = probe.available ? undefined : selectedEngine(candidates, platform);
  const backend = passedOver === undefined ? probe.backend : `container-${passedOver}`;
  // The answer of the engine the probe names, or, beside another backend, of the first passed over.
  const asked =
    served.engines.find(({ engine }) => backend === `container-${engine}`) ?? served.engines[0];
  const silent = served.engines.filter(({ answer }) => answer !== "answered");
  return {
    probe: {
      available: probe.available,
      backend,
      ...(asked === undefined ? {} : { engine: asked.answer }),
    },
    ...(silent.length === 0 ? {} : { passedOverEngines: silent.map(({ engine }) => engine) }),
  };
}

/**
 * The backends a verification run's steps select from. A run the probe gave another backend than
 * an installed container engine runs its steps with exactly the backends the probe planned with: a
 * Docker or Podman that is installed but not served must not take the steps back (#4496, #4878,
 * #4947). A supervisor that is
 * gone when the steps start leaves the run without an enforcing backend, a closed refusal. Steps
 * under Seatbelt run on this host against the person's own tree, which the bootstrap then installs
 * as the host's tree (ADR-0043 D22).
 */
export function probedStepRunDeps(
  probe: NetworkIsolationProbe,
  supervisor: WindowsStepSupervisor | undefined,
  installed?: BackendAvailability,
): Pick<
  VerificationDeps,
  "enforcedNetworkAvailable" | "sandboxAvailability" | "stepsShareHostTree"
> {
  if (probe.backend === "windows-appcontainer")
    return windowsStepBackends(probe, supervisor, installed);
  const hostTree =
    probe.available && probe.backend === "seatbelt" ? { stepsShareHostTree: true } : {};
  // Always named, so the run never asks the engines a second time and gets another answer.
  const scanned = installed ?? probeBackends();
  const served = (engine: string): boolean =>
    probe.available && probe.backend === `container-${engine}`;
  return {
    enforcedNetworkAvailable: probe.available,
    sandboxAvailability: {
      ...scanned,
      docker: scanned.docker && served("docker"),
      podman: scanned.podman && served("podman"),
    },
    ...hostTree,
  };
}

function windowsStepBackends(
  probe: NetworkIsolationProbe,
  supervisor: WindowsStepSupervisor | undefined,
  installed: BackendAvailability | undefined,
): Pick<VerificationDeps, "enforcedNetworkAvailable" | "sandboxAvailability"> {
  const windowsAppContainer = supervisor !== undefined;
  return {
    enforcedNetworkAvailable: probe.available && windowsAppContainer,
    sandboxAvailability: {
      ...(installed ?? probeBackends()),
      docker: false,
      podman: false,
      windowsAppContainer,
    },
  };
}

/** An isolation probe and its own wall time, in whole milliseconds. */
export interface TimedNetworkIsolationProbe {
  readonly probe: NetworkIsolationProbe;
  readonly durationMs: number;
  /** The supervisor the probe planned with; the run that executes under this probe reuses it. */
  readonly windowsStep?: ResolvedWindowsStep | undefined;
  /** The backends the probe scanned the host for; the run reuses them instead of scanning again. */
  readonly installed?: BackendAvailability | undefined;
  /** The installed engines that were asked and did not answer as usable. */
  readonly passedOverEngines?: PassedOverEngines | undefined;
}

type PassedOverEngines = readonly ("docker" | "podman")[];

function passedOverOf({
  passedOverEngines,
}: {
  readonly passedOverEngines?: PassedOverEngines | undefined;
}): {
  readonly passedOverEngines?: PassedOverEngines;
} {
  return passedOverEngines === undefined ? {} : { passedOverEngines };
}

// Keep just the last root for a burst of commands. Each run still plans its own isolation,
// resolves the local endpoint and records the engine answer. Never reuse a Windows attestation.
interface HostScan {
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  readonly path: string | undefined;
  readonly expires: number;
  readonly installed: BackendAvailability;
  dockerHost?: string;
}

let lastScan: HostScan | undefined;

function recentHostScan(cwd: string, platform: NodeJS.Platform): HostScan | undefined {
  if (platform === "win32") return undefined;
  const now = performance.now();
  const path = process.env.PATH;
  if (
    lastScan?.cwd !== cwd ||
    lastScan.platform !== platform ||
    lastScan.path !== path ||
    now >= lastScan.expires
  ) {
    lastScan = { cwd, platform, path, expires: now + 1_000, installed: probeBackends() };
  }
  return lastScan;
}

export async function timedNetworkIsolationProbe(
  cwd: string,
  diagnostics?: ServerDiagnosticSink,
  correlationId?: string,
  sharedHost?: VerificationDeps["sharedHostPlatform"],
  activityLog: ServerLogSink = processServerLogSink(),
): Promise<TimedNetworkIsolationProbe> {
  const startedAtMs = Date.now();
  const platform = currentPlatform();
  const windowsStep = await resolveWindowsStep(platform, activityLog, correlationId);
  const scan = recentHostScan(cwd, platform);
  const installed = scan === undefined ? probeBackends() : { ...scan.installed };
  const served = await servedNetworkIsolation({
    cwd,
    diagnostics,
    correlationId,
    windowsStep,
    installed,
    sharedHost,
    scan,
    activityLog,
  });
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  return { ...served, durationMs, windowsStep, installed };
}

export interface ExecuteVerificationArgs {
  readonly plan: VerificationPlan;
  readonly workspace: WorkspaceInfo;
  readonly signal: AbortSignal;
  // The cwd probed for network-isolation capability; defaults to the workspace root. Post-apply passes
  // its `realRoot` here to keep its probe cwd byte-identical to the pre-extraction behavior.
  readonly probeCwd?: string | undefined;
  // The caller's own run-scoped correlation id (e.g. VerificationRunnerManager's per-run
  // `entry.correlationId`), threaded onto the termination-evidence line below when the caller has
  // one. Callers without a request-scoped id (or that have not been updated to pass one) fall back
  // to UNKNOWN_CORRELATION_ID exactly as before — this field is additive.
  readonly correlationId?: string | undefined;
  // Activity-log port for the runCommand termination-evidence seam, mirroring every sibling
  // composition site (command-runner.ts, terminal.ts, containerRunner.ts, …). Defaults to
  // processServerLogSink() so production logging needs no wiring; tests inject a capture sink —
  // without this seam the evidence line was unobservable to any test in this file.
  readonly activityLog?: ServerLogSink | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly fs?: WorkspaceFs | undefined;
  // ADR-0043 D17: install the manifest's declared dependencies before the first script step when
  // the installed tree is not current. Off unless the caller asks, exactly like the orchestrator.
  readonly dependencyBootstrap?: "off" | "auto" | undefined;
  // The platform of the native coding runtime that shares this workspace (`sharedHostPlatform` of
  // the bootstrap): an install for another platform is refused instead of replacing its bindings.
  readonly sharedHostPlatform?: VerificationDeps["sharedHostPlatform"];
  // #4877: the npm registry the dependency install reads from (the central package-source
  // resolution); npm's public registry when absent.
  readonly dependencyRegistry?: VerificationDeps["dependencyRegistry"];
  /** How a Python check reaches its packages (#4931). */
  readonly pythonSource?: VerificationDeps["pythonSource"];
  // The orchestrator's redacted output tail of a step that did not pass (ADR-0126 D3), forwarded
  // as it happens; never part of the persisted report.
  readonly onStepOutput?: ((output: VerificationStepOutput) => void) | undefined;
  readonly onTargetedProjectFailure?: VerificationDeps["onTargetedProjectFailure"];
  // The digest of the package scripts the plan was approved on; every script step re-proves it
  // inside the exclusive scope, right before it spawns (see `VerificationDeps`). Every server
  // execution requires it: a package-script step of a run that carries none is denied
  // (`approval-missing`), so no caller can run a script unbound by leaving it out. The CLI's own
  // `keiko verify` is a direct user action on the person's own folder and does not pass here.
  readonly approvedScriptsDigest?: string | undefined;
  // Receives the closed outcome of binding each script step the moment it is decided, so a run that
  // is cancelled or throws later has still reported the refusals it reached.
  readonly onScriptBinding?: ((outcome: ScriptBindingOutcome) => void) | undefined;
  // An isolation probe the caller already took (#4519). The run then executes under the verdict its
  // script-trust decision was made on: a run admitted without trust because no step could be
  // isolated never runs a step that a backend started meanwhile would admit. Absent, the run
  // probes the host itself.
  readonly isolation?: TimedNetworkIsolationProbe | undefined;
  // Server-bound Workbench authority. Absence preserves strict verification for all other callers.
  readonly windowsWorkbenchHost?: (() => boolean) | undefined;
  readonly windowsWorkbenchNarrow?: (() => boolean) | undefined;
  readonly onWindowsWorkbenchHost?: (() => void) | undefined;
  // Told once, as the plan starts: after the queue and the probe, before the dependencies and the
  // steps. A run that is refused or cancelled earlier wrote nothing and never tells it; the question
  // about the missing sandbox ends a run before this, too. A run that loses its sandbox only at a
  // step has told it: by then its dependencies may be installed, and the steps before it have run.
  readonly onPlanStart?: (() => void) | undefined;
  // The coding run these checks belong to: a no to unguarded checks holds for that run alone.
  readonly codingRunId?: string | undefined;
  // Hermetic test seam: the file and pin ports of the private step Node.js copy.
  readonly stepNodeCopy?: StepNodeCopyPorts | undefined;
}

// The egress policy every verification run executes under: a step that needs an enforced
// `network: "none"` boundary runs only where the probe found a backend, and is denied before
// spawning where it did not. It never degrades to an inherited network. One constant, so the policy
// the orchestrator receives and the policy the run reports cannot differ (F14, #3873).
export const VERIFICATION_NETWORK_ENFORCEMENT =
  "enforce-or-fail-closed" as const satisfies NetworkEnforcementMode;

export interface ExecuteVerificationResult {
  readonly report: VerificationReport;
  // A step lost its Windows sandbox after the check began and the person has not allowed going on
  // without it (ADR-0043 D21). The report is real; the caller settles it, then asks.
  readonly heldUnguarded?: UnguardedOutcome | undefined;
  readonly probe: NetworkIsolationProbe;
  // Wall time of the isolation probe, in whole milliseconds. It runs before the report's own clock
  // starts, so no duration on the report accounts for it. Optional so a caller-supplied execution
  // port that does not measure it stays valid; the real execution always reports it.
  readonly probeDurationMs?: number | undefined;
  // How much of the probe was byte attestation on Windows: the supervisor's size and digest, and the
  // step Node.js's digest. Absent off Windows and when the caller supplied no timed probe.
  readonly supervisorAttestationMs?: number | undefined;
  readonly stepNodeAttestationMs?: number | undefined;
  // What removing the run's private step copy took, and how often the removal was retried; absent
  // when the run made no copy.
  readonly stepCopyCleanupMs?: number | undefined;
  readonly stepCopyCleanupRetryCount?: number | undefined;
  // The egress policy the orchestrator ran under (see VERIFICATION_NETWORK_ENFORCEMENT).
  readonly networkEnforcement?: NetworkEnforcementMode | undefined;
}

// Builds the runCommand termination-evidence callback for one verification run, tagged with the
// caller's own correlationId when it has one (audit finding: VerificationRunnerManager already
// tracks a per-run correlationId at both its call sites but never forwarded it this far). Exported
// for direct unit coverage: forcing this seam through a REAL timeout/abort in a test would make the
// assertion host-dependent — on a host with no enforcing sandbox backend the run denies BEFORE
// spawning (see this file's own host-adaptive test) and onTerminated never fires at all.
/** The descendant-sweep evidence of one verification run's macOS steps (#4878). */
export function verificationSweepHandler(
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): NonNullable<VerificationDeps["onDescendantsSwept"]> {
  return (sweep, durationMs): void => {
    logCommandDescendantsSwept(
      activityLog,
      correlationId ?? UNKNOWN_CORRELATION_ID,
      sweep,
      durationMs,
    );
  };
}

export function verificationTerminationHandler(
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): (evidence: CommandTerminationEvidence) => void {
  return (evidence): void => {
    logCommandTermination(activityLog, correlationId ?? UNKNOWN_CORRELATION_ID, evidence);
  };
}

export function verificationDependencyFailureHandler(
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string | undefined,
): NonNullable<VerificationDeps["onDependencyBootstrapFailure"]> {
  return ({ stage, error }): void => {
    emitServerDiagnostic(
      diagnostics,
      serverDiagnosticFromError({
        correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
        operation: "verification.dependency-bootstrap",
        source: `verification.dependency-bootstrap.${stage}`,
        error,
        redact: () => "server-operation-failed",
      }),
    );
  };
}

function targetedProjectFailureHandler(
  args: ExecuteVerificationArgs,
): NonNullable<VerificationDeps["onTargetedProjectFailure"]> {
  return (error): void => {
    emitServerDiagnostic(
      args.diagnostics,
      serverDiagnosticFromError({
        correlationId: args.correlationId ?? UNKNOWN_CORRELATION_ID,
        operation: "verification.targeted-project",
        source: "verification.targeted-project.guard",
        error,
        redact: () => "server-operation-failed",
      }),
    );
    args.onTargetedProjectFailure?.(error);
  };
}

function verificationRuntimeTargetResolver(
  run: StepNodeRun,
  windowsStepSupervisor: VerificationDeps["windowsStepSupervisor"],
  sandboxAvailability: VerificationDeps["sandboxAvailability"],
): NonNullable<VerificationDeps["resolveDependencyInstallTarget"]> {
  const { args } = run;
  return async () => {
    try {
      const target = await resolveVerificationRuntimeTarget({
        workspace: args.workspace,
        signal: args.signal,
        ...(args.fs === undefined ? {} : { fs: args.fs }),
        ...(windowsStepSupervisor === undefined ? {} : { windowsStepSupervisor }),
        ...(sandboxAvailability === undefined ? {} : { sandboxAvailability }),
        onTerminated: verificationTerminationHandler(
          args.activityLog ?? processServerLogSink(),
          args.correlationId,
        ),
        onDescendantsSwept: verificationSweepHandler(
          args.activityLog ?? processServerLogSink(),
          args.correlationId,
        ),
      });
      workspaceAdmission(args, "runtime-target", "measured", target.runtimeIdentitySha256);
      return target;
    } catch (error) {
      if (
        windowsStepSupervisor &&
        error instanceof CommandDeniedError &&
        closedWindowsStepIssue(error.message) !== undefined
      ) {
        run.targetRefusal = error.message;
      }
      workspaceAdmission(args, "runtime-target", "refused");
      throw error;
    }
  };
}

// What the private Windows step scope of one execution reads from its caller.
type StepScopeArgs = Pick<
  ExecuteVerificationArgs,
  "correlationId" | "diagnostics" | "stepNodeCopy"
> &
  Partial<Pick<ExecuteVerificationArgs, "signal">>;

/** The caller-facing input of {@link withGovernedWindowsStep}. */
export interface GovernedWindowsStepArgs extends StepScopeArgs {
  readonly workspace: WorkspaceInfo;
  readonly activityLog?: ServerLogSink | undefined;
  /** The command's file changes must reach the workspace, so it never runs in a private copy. */
  readonly keepsFileChanges?: boolean | undefined;
  /** Hermetic test seams: the platform and an isolation probe the caller already took. */
  readonly platform?: NodeJS.Platform | undefined;
  readonly isolation?: TimedNetworkIsolationProbe | undefined;
}

/** The Windows step backend one governed command runs under (ADR-0043 D20/D21, #4878). */
export interface GovernedWindowsStep {
  /** The supervisor (with this scope's private step Node.js) and the backends it plans with. */
  readonly runDeps: {
    readonly windowsStepSupervisor: WindowsStepSupervisor;
    readonly sandboxAvailability?: BackendAvailability | undefined;
  };
  /** Makes the private copy of the workspace; awaited before the command runs (#4842). */
  readonly prepare: PrivateStepWorkspace["prepare"];
  /** The private copy the command runs in. */
  readonly workspace: () => WorkspaceInfo;
  /** The step stands in for an installed container engine that is not served (#4947). */
  readonly containerEngineStopped?: true;
  /** The installed engines that did not answer, by name. */
  readonly passedOverEngines?: PassedOverEngines;
}

/**
 * #4878: the one Windows step scope every governed execution-root spawn outside the verifier passes
 * through, built from the verifier's own parts: the same probe, supervisor, private step Node.js,
 * private step copy and per-workspace exclusivity. Off Windows, on a Windows host whose probe did
 * not select the step backend (a served container runtime, or none at all), and for a command whose
 * file changes must last, `run` receives no step but the backends the probe found served, so a host
 * without any backend still refuses. A command whose file changes must last
 * never waits for the workspace's checks; any other one on Windows is asked for its backend once it
 * holds the workspace, and gives it back before it runs on another backend than the step.
 */
export async function withGovernedWindowsStep<T>(
  args: GovernedWindowsStepArgs,
  run: (step: GovernedWindowsStep | undefined, host?: HostStepBackends) => Promise<T>,
): Promise<T> {
  const probe = async (): Promise<TimedNetworkIsolationProbe> =>
    args.isolation ??
    timedNetworkIsolationProbe(
      args.workspace.root,
      args.diagnostics,
      args.correlationId,
      undefined,
      args.activityLog,
    );
  if ((args.platform ?? currentPlatform()) !== "win32" || args.keepsFileChanges === true)
    return run(undefined, hostStepBackends(await probe()));
  // Asked once the command holds the workspace, so the answer is not older than the wait for it.
  const inStep = await verificationWorkspaces.runExclusive(
    fileWriteKeys(args.workspace.root),
    async (): Promise<{ readonly value: T } | { readonly host: HostStepBackends }> => {
      const timed = await probe();
      const stepBackend = timed.probe.available && timed.probe.backend === "windows-appcontainer";
      return stepBackend
        ? { value: await runInWindowsStep(args, timed, run) }
        : { host: hostStepBackends(timed) };
    },
    args.signal,
  );
  // Another backend needs no exclusive workspace: the command runs after the checks' queue is free.
  return "host" in inStep ? run(undefined, inStep.host) : inStep.value;
}

async function runInWindowsStep<T>(
  args: GovernedWindowsStepArgs,
  timed: TimedNetworkIsolationProbe,
  run: (step: GovernedWindowsStep | undefined, host?: HostStepBackends) => Promise<T>,
): Promise<T> {
  const activityLog = args.activityLog ?? processServerLogSink();
  const resolved = await stepForRun(args, timed, activityLog);
  if (resolved?.supervisor === undefined) return run(undefined, hostStepBackends(timed));
  const stepNode = await privateStepNodeFor(args, resolved.supervisor);
  try {
    return await runInGovernedStepCopy(args, timed, stepNode, activityLog, run);
  } finally {
    await disposeStepNode(args, stepNode.node);
  }
}

/**
 * The backends a governed spawn outside the verifier plans with when it gets no Windows step
 * (#4878): exactly the verifier's (`probedStepRunDeps` over the served probe). An installed Docker
 * that is not running then hands the spawn to Seatbelt on macOS (or Bubblewrap on Linux), or refuses
 * it where nothing else encloses it (#4947), instead of failing inside the Docker client; the
 * planner would otherwise scan again, find the installed Docker and select it.
 */
export type HostStepBackends = Pick<
  VerificationDeps,
  "sandboxAvailability" | "stepsShareHostTree" | "enforcedNetworkAvailable"
> & {
  /** An installed engine is passed over and no other engine serves the run (#4947). */
  readonly containerEngineStopped?: true;
  /** The installed engines that did not answer, by name, even where another one serves. */
  readonly passedOverEngines?: PassedOverEngines;
};

// An installed engine that the probe passed over: the run is refused in its name, or the Windows
// step backend stands in for it.
function installedEngineNotServed({ installed, probe }: TimedNetworkIsolationProbe): boolean {
  if (!probe.available) return probe.backend.startsWith("container-");
  const engineInstalled = installed?.docker === true || installed?.podman === true;
  return engineInstalled && probe.backend === "windows-appcontainer";
}

function hostStepBackends(timed: TimedNetworkIsolationProbe): HostStepBackends {
  const stopped = {
    ...(installedEngineNotServed(timed) ? { containerEngineStopped: true as const } : {}),
    ...passedOverOf(timed),
  };
  // From the probe that chose the backends, so a plan never asks a second one that may disagree.
  const network = { enforcedNetworkAvailable: timed.probe.available };
  if (!timed.probe.available)
    return {
      ...stopped,
      ...network,
      sandboxAvailability: {
        ...(timed.installed ?? probeBackends()),
        docker: false,
        podman: false,
        windowsAppContainer: false,
      },
    };
  const { sandboxAvailability, stepsShareHostTree } = probedStepRunDeps(
    timed.probe,
    undefined,
    timed.installed,
  );
  return {
    ...stopped,
    ...network,
    ...(sandboxAvailability === undefined ? {} : { sandboxAvailability }),
    ...(stepsShareHostTree === undefined ? {} : { stepsShareHostTree }),
  };
}

/** What a workflow verify stage's run receives from {@link workflowVerificationStepScope}. */
export interface WorkflowVerificationStepScopeDeps {
  readonly onDescendantsSwept: NonNullable<VerificationDeps["onDescendantsSwept"]>;
  readonly windowsStepSupervisor?: WindowsStepSupervisor | undefined;
  readonly sandboxAvailability?: BackendAvailability | undefined;
  readonly stepWorkspace?: (() => WorkspaceInfo) | undefined;
  readonly prepareStepWorkspace?: PrivateStepWorkspace["prepare"] | undefined;
  readonly stepsShareHostTree?: boolean | undefined;
  readonly enforcedNetworkAvailable?: boolean | undefined;
  /** An installed engine is passed over and no other engine serves the run (#4947). */
  readonly containerEngineStopped?: true | undefined;
  /** The installed engines that did not answer, by name. */
  readonly passedOverEngines?: PassedOverEngines | undefined;
}

/**
 * The step scope a governed workflow's verify stage runs its plan in (#4878): the same Windows step
 * scope as every other governed spawn, handed to keiko-workflows as a port.
 */
export function workflowVerificationStepScope(
  correlationId: string | undefined,
  signal?: AbortSignal,
  activityLog: ServerLogSink = processServerLogSink(),
): <T>(
  workspace: WorkspaceInfo,
  run: (scope: WorkflowVerificationStepScopeDeps | undefined) => Promise<T>,
) => Promise<T> {
  return (workspace, run) =>
    withGovernedWindowsStep(
      { workspace, correlationId, activityLog, ...(signal === undefined ? {} : { signal }) },
      (step, host) =>
        run({
          onDescendantsSwept: verificationSweepHandler(activityLog, correlationId),
          ...(step === undefined
            ? host
            : {
                ...step.runDeps,
                enforcedNetworkAvailable: true,
                stepWorkspace: step.workspace,
                prepareStepWorkspace: step.prepare,
                ...(step.containerEngineStopped ? { containerEngineStopped: true as const } : {}),
                ...passedOverOf(step),
              }),
        }),
    );
}

async function runInGovernedStepCopy<T>(
  args: GovernedWindowsStepArgs,
  timed: TimedNetworkIsolationProbe,
  stepNode: PrivateSupervisor,
  activityLog: ServerLogSink,
  run: (step: GovernedWindowsStep | undefined, host?: HostStepBackends) => Promise<T>,
): Promise<T> {
  const supervisor = stepNode.supervisor;
  if (supervisor === undefined) return run(undefined, hostStepBackends(timed));
  const { sandboxAvailability } = probedStepRunDeps(timed.probe, supervisor, timed.installed);
  const copy = privateStepWorkspace(args.workspace, activityLog, args.correlationId);
  try {
    return await run({
      runDeps: {
        windowsStepSupervisor: supervisor,
        ...(sandboxAvailability === undefined ? {} : { sandboxAvailability }),
      },
      prepare: copy.prepare,
      workspace: copy.workspace,
      ...(installedEngineNotServed(timed) ? { containerEngineStopped: true as const } : {}),
      ...passedOverOf(timed),
    });
  } finally {
    await copy.dispose();
  }
}

// Probe, then run the plan under enforced, fail-closed egress isolation. Behavior is identical to the
// composition postApplyVerification.ts performed inline before this extraction.
export async function executeVerificationEnforced(
  args: ExecuteVerificationArgs,
): Promise<ExecuteVerificationResult> {
  workspaceAdmission(args, "waiting");
  const admission = { acquired: false };
  try {
    return await verificationWorkspaces.runExclusive(
      fileWriteKeys(args.workspace.root),
      async () => {
        admission.acquired = true;
        workspaceAdmission(args, "acquired");
        try {
          return await executeExclusiveVerification(args);
        } finally {
          workspaceAdmission(args, "released");
        }
      },
      args.signal,
    );
  } catch (error) {
    if (admission.acquired || !args.signal.aborted) throw error;
    workspaceAdmission(args, "abandoned");
    return cancelledWhileWaiting(args);
  }
}

// A check cancelled in the queue starts nothing and asks no host: every caller gets the cancelled
// report it would have got once the workspace was free.
async function cancelledWhileWaiting(
  args: ExecuteVerificationArgs,
): Promise<ExecuteVerificationResult> {
  const report = await runVerification(args.plan, {
    workspace: args.workspace,
    signal: args.signal,
    processEnv: {},
    now: Date.now,
    sandboxAvailability: {
      bubblewrap: false,
      unshare: false,
      seatbelt: false,
      docker: false,
      podman: false,
    },
  });
  return { report, probe: { available: false, backend: "none" } };
}

// #4496: only a run the probe gave the Windows backend frames its steps to the supervisor, in a
// private copy of the workspace that the run removes when it ends. The supervisor is the one the
// probe planned with (#4491); a probe handed in without one has the run resolve it once.
async function stepForRun(
  args: StepScopeArgs,
  timed: TimedNetworkIsolationProbe,
  activityLog: ServerLogSink,
): Promise<ResolvedWindowsStep | undefined> {
  if (!timed.probe.available || timed.probe.backend !== "windows-appcontainer") return undefined;
  return (
    timed.windowsStep ??
    (await resolveWindowsStep(currentPlatform(), activityLog, args.correlationId))
  );
}

function canProbeWorkbench(args: ExecuteVerificationArgs, probe: NetworkIsolationProbe): boolean {
  return (
    args.windowsWorkbenchHost !== undefined &&
    currentPlatform() === "win32" &&
    (!probe.available || probe.backend === "windows-appcontainer")
  );
}

// The editor and workflows never receive Workbench admission. Preserve a served
// backend and distinguish verified absence from a missing or invalid attestation.
type WorkbenchBackend = "none" | "isolated" | "probed" | "host";

function unguardedCheckAllowed(args: ExecuteVerificationArgs): boolean {
  return unguardedCheckAnswer(args.codingRunId) === "allow";
}

// A plan whose every step is already skipped starts nothing, so there is nothing to ask about.
function startsNothing({ steps }: VerificationPlan): boolean {
  return steps.length > 0 && steps.every((step) => step.skipReason !== undefined);
}

/** The one way to the Windows host: every path to it needs the person's yes first (ADR-0043 D21). */
function recordWorkbenchHost(
  args: ExecuteVerificationArgs,
  log: ServerLogSink,
  reason: UnguardedOutcome,
): void {
  if (startsNothing(args.plan)) return;
  if (!unguardedCheckAllowed(args)) throw new UnguardedCheckChoiceError(reason);
  recordProcessGuardUnavailable(log, args.correlationId ?? UNKNOWN_CORRELATION_ID, reason);
  workspaceAdmission(args, "windows-workbench-host");
  noteUnguardedCheckBegun(args.codingRunId);
  args.onWindowsWorkbenchHost?.();
}

async function workbenchBackend(
  args: ExecuteVerificationArgs,
  timed: TimedNetworkIsolationProbe,
  log: ServerLogSink,
): Promise<WorkbenchBackend> {
  const probe = timed.windowsStep?.probeWorkbench;
  if (!probe || !canProbeWorkbench(args, timed.probe)) return "none";
  args.signal.throwIfAborted();
  const outcome = await probe(args.signal);
  args.signal.throwIfAborted();
  if (outcome === undefined) return "none";
  if (outcome === "started") return "probed";
  // An indeterminate failure cannot authorize the host path.
  if (outcome === "probe-failed") {
    workspaceAdmission(args, outcome);
    return "isolated";
  }
  // A supervisor that stayed silent for its whole minute counts here as it does for a run: a program
  // that application control puts in its place may stay open for good, so waiting would never end.
  recordWorkbenchHost(args, log, outcome);
  return "host";
}

// A Podman CLI can be present while its Windows machine is stopped. The probe then passed it over
// (#4947) or, asked by an older caller, still names it. An ambiguous answer or a policy denial can
// leave the step to another isolating backend, but never authorizes the Workbench host.
function podmanToDiagnose(timed: TimedNetworkIsolationProbe): boolean {
  const { probe, installed } = timed;
  if (probe.available && probe.backend === "container-podman") return true;
  const dockerServes = probe.available && probe.backend === "container-docker";
  return installed?.podman === true && !dockerServes;
}

async function servedWorkbenchStep(
  args: ExecuteVerificationArgs,
  timed: TimedNetworkIsolationProbe,
): Promise<TimedNetworkIsolationProbe> {
  if (
    !args.windowsWorkbenchHost ||
    currentPlatform() !== "win32" ||
    !podmanToDiagnose(timed) ||
    timed.windowsStep?.probeWorkbench === undefined
  )
    return timed;
  args.signal.throwIfAborted();
  const started = Date.now();
  const result = await detectContainerEngines({
    engines: ["podman"],
    runCommand,
    workspace: args.workspace,
    processEnv: process.env,
    now: Date.now,
    activityLog: args.activityLog,
  });
  args.signal.throwIfAborted();
  const durationMs = timed.durationMs + Math.max(0, Date.now() - started);
  if (result.engines[0]?.unavailableReason !== "daemon-not-running")
    return {
      ...timed,
      durationMs,
      windowsStep: { ...timed.windowsStep, probeWorkbench: undefined },
    };
  // Docker was already passed over. Keep the decision pinned through launch.
  const installed = {
    ...isolationAvailability("win32", timed.windowsStep, timed.installed),
    docker: false,
    podman: false,
  };
  const probe = planIsolationProbe(
    args.probeCwd ?? args.workspace.root,
    installed,
    "win32",
    () => false,
  );
  return { ...timed, installed, probe, durationMs };
}

async function executeExclusiveVerification(
  args: ExecuteVerificationArgs,
): Promise<ExecuteVerificationResult> {
  const selected =
    args.isolation ??
    (await timedNetworkIsolationProbe(
      args.probeCwd ?? args.workspace.root,
      args.diagnostics,
      args.correlationId,
      args.sharedHostPlatform,
      args.activityLog,
    ));
  const timed = await servedWorkbenchStep(args, selected);
  const activityLog = args.activityLog ?? processServerLogSink();
  let workbench = await workbenchBackend(args, timed, activityLog);
  const resolvedStep =
    workbench === "host" ? undefined : await stepForRun(args, timed, activityLog);
  // After the queue: the step Node.js the steps launch is this run's own copy, proven against the pin.
  const stepNode = await privateStepNodeFor(args, resolvedStep?.supervisor, workbench === "probed");
  if (stepNode.startRefusal !== undefined) {
    workbench = "host";
    recordWorkbenchHost(args, activityLog, stepNode.startRefusal);
  }
  try {
    return await executeWithStepNode({
      args,
      timed,
      resolvedStep,
      stepNode,
      activityLog,
      workbench,
    });
  } finally {
    await disposeStepNode(args, stepNode.node);
  }
}

// A copy that cannot be removed is reported and never replaces the run's own result or error.
async function disposeStepNode(
  args: StepScopeArgs,
  node: PrivateStepNode | undefined,
): Promise<void> {
  try {
    await node?.dispose();
  } catch (error) {
    emitServerDiagnostic(
      args.diagnostics,
      serverDiagnosticFromError({
        correlationId: args.correlationId ?? UNKNOWN_CORRELATION_ID,
        operation: "verification.step-node-copy",
        source: "verification.step-node-copy.dispose",
        error,
        redact: () => "The private Windows step Node.js copy could not be removed.",
      }),
    );
  }
}

interface StepNodeRun {
  targetRefusal?: string | undefined;
  /** A step could only have gone on without its sandbox, which the person has not allowed. */
  heldUnguarded?: UnguardedOutcome;
  workbench: WorkbenchBackend;
  readonly args: ExecuteVerificationArgs;
  readonly timed: TimedNetworkIsolationProbe;
  readonly resolvedStep: ResolvedWindowsStep | undefined;
  readonly stepNode: PrivateSupervisor;
  readonly activityLog: ServerLogSink;
}

// The generic installer groups probe failures. Retain the checked Windows reason only
// for this attempt and only if the probe actually stopped this bootstrap.
function withTargetRefusal(run: StepNodeRun, report: VerificationReport): VerificationReport {
  const { dependencies } = report;
  if (
    (run.workbench !== "probed" && run.workbench !== "isolated") ||
    run.targetRefusal === undefined ||
    !dependencies
  )
    return report;
  if (dependencies.state !== "failed" && dependencies.refusalReason !== "install-target-invalid")
    return report;
  const detail = run.targetRefusal;
  // The verifier mirrors an isolation refusal on each unstarted step. Preserve
  // its denial prefix so the Workbench still blocks the run on the same rule.
  const results = report.results.map((step) =>
    step.status === "denied" && step.detail === dependencies.detail ? { ...step, detail } : step,
  );
  return { ...report, results, dependencies: { ...dependencies, detail } };
}

async function executeWithStepNode(run: StepNodeRun): Promise<ExecuteVerificationResult> {
  const { args, timed, resolvedStep, activityLog } = run;
  const { durationMs: probeDurationMs, windowsStep } = timed;
  const hostProbe = { available: false, backend: "none" } as const;
  const probe = run.workbench === "host" ? hostProbe : timed.probe;
  const windowsStepSupervisor = run.stepNode.supervisor;
  const stepCopy =
    windowsStepSupervisor === undefined && run.workbench !== "host"
      ? undefined
      : privateStepWorkspace(args.workspace, activityLog, args.correlationId);
  const deps = verificationDeps(run, probe, stepCopy);
  args.onPlanStart?.();
  const { report, cleanup } = await runInStepCopy(args.plan, deps, stepCopy);
  return {
    report: withTargetRefusal(run, report),
    ...(run.heldUnguarded === undefined ? {} : { heldUnguarded: run.heldUnguarded }),
    probe: run.workbench === "host" ? hostProbe : probe,
    probeDurationMs,
    ...windowsExecutionFields((windowsStep ?? resolvedStep)?.attestation, cleanup),
    networkEnforcement: run.workbench === "host" ? "inherit" : deps.networkEnforcement,
  };
}

interface PrivateSupervisor {
  readonly supervisor: WindowsStepSupervisor | undefined;
  readonly node: PrivateStepNode | undefined;
  readonly startRefusal?: "spawn-refused" | "probe-waiting" | WindowsLaunchRefusal;
}

// The supervisor the run's steps use: the resolved one with its step Node.js replaced by a private
// copy proven against the pin after the queue. When a step Node.js was offered and attested but
// the copy is not the pinned build, the run is refused with a closed reason and a body-free
// diagnostic: it never continues on an unpinned Node.js. Without an offered step Node.js nothing
// changes.
async function privateStepNodeFor(
  args: StepScopeArgs,
  supervisor: WindowsStepSupervisor | undefined,
  canUseWorkbenchHost = false,
): Promise<PrivateSupervisor> {
  const installed = supervisor?.stepNode;
  if (supervisor === undefined || installed === undefined) return { supervisor, node: undefined };
  const node = await privateStepNode(
    installed,
    args.stepNodeCopy ?? nodeStepNodeCopyPorts,
    args.signal,
    args.correlationId,
  );
  if (args.signal?.aborted === true) {
    await disposeStepNode(args, node);
    args.signal.throwIfAborted();
  }
  if (node.outcome === "start-unavailable")
    return settleStepNodeStart(args, node, canUseWorkbenchHost);
  if (node.stepNode === undefined) {
    reportStepNodeCopy(args, node);
    throw new StepNodePinMismatchError(node.outcome);
  }
  return { supervisor: { ...supervisor, stepNode: node.stepNode }, node };
}

async function settleStepNodeStart(
  args: StepScopeArgs,
  node: Extract<PrivateStepNode, { outcome: "start-unavailable" }>,
  canUseWorkbenchHost: boolean,
): Promise<PrivateSupervisor> {
  await disposeStepNode(args, node);
  const reason = node.startReason;
  // Application control may put a program in place of the step Node.js that stays open and never
  // identifies itself. Like a refused start, that leaves this check without its boundary, and the
  // person is asked. The probe keeps watching: a slow but genuine start serves the next check.
  const fallback = canUseWorkbenchHost && reason !== "probe-failed";
  const failure = reportStepNodeStart(args, reason, fallback);
  if (fallback) return { supervisor: undefined, node: undefined, startRefusal: reason };
  throw failure;
}

function reportStepNodeStart(
  args: StepScopeArgs,
  reason: Extract<PrivateStepNode, { outcome: "start-unavailable" }>["startReason"],
  fallback: boolean,
): StepNodeStartUnavailableError {
  const failure = new StepNodeStartUnavailableError();
  const diagnostic = serverDiagnosticFromError({
    correlationId: args.correlationId ?? UNKNOWN_CORRELATION_ID,
    operation: "verification.step-node-copy",
    source: `verification.step-node-copy.${reason}`,
    error: failure,
    redact: () => failure.message,
  });
  emitServerDiagnostic(
    args.diagnostics,
    fallback ? { ...diagnostic, diagnosticOutcome: "routine" } : diagnostic,
  );
  return failure;
}

function reportStepNodeCopy(args: StepScopeArgs, node: RefusedStepNode): void {
  emitServerDiagnostic(
    args.diagnostics,
    serverDiagnosticFromError({
      correlationId: args.correlationId ?? UNKNOWN_CORRELATION_ID,
      operation: "verification.step-node-copy",
      source: `verification.step-node-copy.${node.outcome}`,
      error: node.failure ?? new Error(`step node copy ${node.outcome}`),
      redact: () => "The private Windows step Node.js copy was not the pinned build.",
    }),
  );
}

// The run, then the removal of its private step copy, awaited inside the exclusive scope: the next
// execution never makes its own copy beside this one. A failed run is rethrown only after its copy
// is gone.
async function runInStepCopy(
  plan: VerificationPlan,
  deps: VerificationDeps,
  stepCopy: PrivateStepWorkspace | undefined,
): Promise<{ readonly report: VerificationReport; readonly cleanup: StepCopyCleanup | undefined }> {
  try {
    const report = await runVerification(plan, deps);
    return { report, cleanup: await stepCopy?.dispose() };
  } catch (error) {
    await stepCopy?.dispose();
    throw error;
  }
}

function windowsExecutionFields(
  attestation: WindowsStepAttestationTimings | undefined,
  cleanup: StepCopyCleanup | undefined,
): Pick<
  ExecuteVerificationResult,
  | "supervisorAttestationMs"
  | "stepNodeAttestationMs"
  | "stepCopyCleanupMs"
  | "stepCopyCleanupRetryCount"
> {
  return {
    ...(attestation === undefined
      ? {}
      : {
          supervisorAttestationMs: attestation.supervisorMs,
          stepNodeAttestationMs: attestation.stepNodeMs,
        }),
    ...(cleanup === undefined
      ? {}
      : { stepCopyCleanupMs: cleanup.durationMs, stepCopyCleanupRetryCount: cleanup.retryCount }),
  };
}

// Only a successful probe of this run's chosen Windows supervisor enables a late decision.
// A container, a failed attestation and a non-Workbench caller never receive this capability.
function lateWorkbenchPolicy(run: StepNodeRun): Partial<VerificationDeps> {
  const admit = run.args.windowsWorkbenchHost;
  if (!run.stepNode.supervisor || !admit) return {};
  const narrow = run.args.windowsWorkbenchNarrow;
  if (run.workbench === "isolated") return { windowsWorkbenchNarrow: narrow };
  if (run.workbench !== "probed") return {};
  return {
    platform: currentPlatform(),
    windowsWorkbenchNarrow: narrow,
    windowsWorkbenchFallback: {
      admit: (reason): boolean => {
        if (!admit()) return false;
        if (unguardedCheckAllowed(run.args)) return true;
        run.heldUnguarded ??= reason ?? "stopped-before-start";
        return false;
      },
      select: (reason): void => {
        run.workbench = "host";
        recordWorkbenchHost(run.args, run.activityLog, reason);
      },
    },
  };
}

function executionPolicy(
  run: StepNodeRun,
  probe: NetworkIsolationProbe,
): Partial<VerificationDeps> {
  if (run.workbench === "host") {
    return {
      platform: currentPlatform(),
      windowsWorkbenchHost: run.args.windowsWorkbenchHost,
      networkEnforcement: "inherit",
      enforcedNetworkAvailable: false,
      sandboxAvailability: {
        bubblewrap: false,
        unshare: false,
        seatbelt: false,
        docker: false,
        podman: false,
        windowsAppContainer: false,
      },
    };
  }
  const supervisor = run.stepNode.supervisor;
  const runDeps = probedStepRunDeps(probe, supervisor, run.timed.installed);
  return {
    ...runDeps,
    ...lateWorkbenchPolicy(run),
    networkEnforcement: VERIFICATION_NETWORK_ENFORCEMENT,
    resolveDependencyInstallTarget: verificationRuntimeTargetResolver(
      run,
      supervisor,
      runDeps.sandboxAvailability,
    ),
    ...(supervisor === undefined ? {} : { windowsStepSupervisor: supervisor }),
  };
}

function dependencyInstallDeps(
  args: StepNodeRun["args"],
): Pick<
  VerificationDeps,
  "dependencyBootstrap" | "sharedHostPlatform" | "dependencyRegistry" | "pythonSource"
> {
  return {
    ...(args.dependencyBootstrap === undefined
      ? {}
      : { dependencyBootstrap: args.dependencyBootstrap }),
    ...(args.sharedHostPlatform === undefined
      ? {}
      : { sharedHostPlatform: args.sharedHostPlatform }),
    ...(args.dependencyRegistry === undefined
      ? {}
      : { dependencyRegistry: args.dependencyRegistry }),
    ...(args.pythonSource === undefined ? {} : { pythonSource: args.pythonSource }),
  };
}

function verificationDeps(
  run: StepNodeRun,
  probe: NetworkIsolationProbe,
  stepCopy: PrivateStepWorkspace | undefined,
): VerificationDeps {
  const { args, activityLog } = run;
  return {
    workspace: args.workspace,
    ...executionPolicy(run, probe),
    ...(stepCopy === undefined
      ? {}
      : { stepWorkspace: stepCopy.workspace, prepareStepWorkspace: stepCopy.prepare }),
    ...(args.fs === undefined ? {} : { fs: args.fs }),
    signal: args.signal,
    // Deps-level termination-evidence port (PR #3354 review, 3887021650): a verification step's
    // timeout/abort leaves its verified Windows tree-kill disposition in the log.
    onTerminated: verificationTerminationHandler(activityLog, args.correlationId),
    // #4878: every macOS step's proof that it left no process behind.
    onDescendantsSwept: verificationSweepHandler(activityLog, args.correlationId),
    securityLogSink: activityLog,
    onTargetedProjectFailure: targetedProjectFailureHandler(args),
    onDependencyBootstrapFailure: verificationDependencyFailureHandler(
      args.diagnostics,
      args.correlationId,
    ),
    ...dependencyInstallDeps(args),
    ...(args.onStepOutput === undefined ? {} : { onStepOutput: args.onStepOutput }),
    ...(args.approvedScriptsDigest === undefined
      ? {}
      : { approvedScriptsDigest: args.approvedScriptsDigest }),
    requireApprovedScripts: true,
    ...(args.onScriptBinding === undefined ? {} : { onScriptBinding: args.onScriptBinding }),
    onWindowsScriptProbe: windowsScriptProbeRecorder(
      args.activityLog ?? processServerLogSink(),
      args.correlationId,
    ),
  };
}
