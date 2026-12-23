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
import { request } from "node:http";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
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
import { resolveVerificationRuntimeTarget } from "./verificationRuntimeTarget.js";
import { windowsScriptProbeRecorder } from "./windowsScriptProbe.js";
import {
  VerificationRunnerError,
  StepNodePinMismatchError,
  StepNodeStartUnavailableError,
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
  // How the local Docker engine answered, when the backend is one and the run asked it (#4519).
  readonly engine?: DockerEngineAnswer | undefined;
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

const LOCAL_DOCKER_PING_TIMEOUT_MS = 2_000;

/** How a local Docker engine answered the verifier's ping (#4519); closed values only. */
export const DOCKER_ENGINE_ANSWER_VALUES = [
  "answered",
  "refused",
  "unanswered",
  "rejected",
] as const;
export type DockerEngineAnswer = (typeof DOCKER_ENGINE_ANSWER_VALUES)[number];

/**
 * How a local Docker engine answers its API's `GET /_ping` (#4519). `answered` (HTTP 200) is the
 * only running engine. `refused` is a connection that failed, such as a socket file a crashed or
 * stopped engine left behind: the file still stats as a socket, so only a request tells the two
 * apart. `unanswered` is no response within the timeout, and `rejected` any other response, such
 * as a socket whose engine is still starting. A Windows named pipe is already proven served when it
 * resolves (a pipe nobody serves does not exist), so it is not asked again.
 */
export function localDockerEngineAnswer(
  host: string,
  timeoutMs: number = LOCAL_DOCKER_PING_TIMEOUT_MS,
): Promise<DockerEngineAnswer> {
  if (host.startsWith("npipe://")) return Promise.resolve("answered");
  if (!host.startsWith("unix://")) return Promise.resolve("refused");
  return new Promise((resolve) => {
    const ping = request({
      socketPath: host.slice("unix://".length),
      path: "/_ping",
      agent: false,
      timeout: timeoutMs,
    });
    ping.on("response", (response) => {
      // The answer is taken from the status alone; a body cut short afterwards changes nothing.
      response.on("error", () => {
        resolve("rejected");
      });
      response.resume();
      resolve(response.statusCode === 200 ? "answered" : "rejected");
    });
    ping.on("timeout", () => {
      resolve("unanswered");
      ping.destroy();
    });
    ping.on("error", () => {
      resolve("refused");
    });
    ping.end();
  });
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
  const decision = planIsolatedRun(
    { command: "node", args: [], cwd, network: "none", filesystem: "execution-root" },
    verificationCandidates(availability, platform, sharedHost),
    platform,
  );
  const enforced =
    decision.kind === "wrapped" &&
    decision.attestation.networkEnforced &&
    decision.attestation.filesystemEnforced;
  const backend = decision.attestation.backend;
  if (backend !== "container-docker") return { available: enforced, backend };
  if (enforced && dockerServed()) return { available: true, backend };
  return withoutUnservedDocker(cwd, availability, platform) ?? { available: false, backend };
}

// The run's backend once an installed Docker proved not served, or undefined when the host has no
// other enforcing backend: then the run stays refused for the Docker it named, exactly as before.
function withoutUnservedDocker(
  cwd: string,
  availability: BackendAvailability,
  platform: NodeJS.Platform,
): NetworkIsolationProbe | undefined {
  const fallback = planIsolationProbe(
    cwd,
    { ...availability, docker: false },
    platform,
    () => false,
  );
  return fallback.available ? fallback : undefined;
}

export function probeNetworkIsolation(
  cwd: string,
  diagnostics?: ServerDiagnosticSink,
  correlationId?: string,
): NetworkIsolationProbe {
  const platform = currentPlatform();
  return planIsolationProbe(
    cwd,
    isolationAvailability(
      platform,
      resolveWindowsStepSync(platform, processServerLogSink(), correlationId),
    ),
    platform,
    () => localDockerHost(cwd, diagnostics, correlationId) !== undefined,
  );
}

/**
 * The probe a verification run executes under: `probeNetworkIsolation`, and for a local Docker
 * engine also whether that engine answers its ping (#4519). A Docker that is installed and not running is no
 * enforcing backend, so its steps are refused as isolation unavailable instead of failing inside the
 * Docker client as if the project's own check had failed; on Windows the supervisor's step backend
 * takes such a run instead (#4496).
 */
export async function probeNetworkIsolationServed(
  cwd: string,
  diagnostics?: ServerDiagnosticSink,
  correlationId?: string,
  windowsStep?: ResolvedWindowsStep,
  installed?: BackendAvailability,
  sharedHost?: VerificationDeps["sharedHostPlatform"],
): Promise<NetworkIsolationProbe> {
  const platform = currentPlatform();
  const availability = isolationAvailability(
    platform,
    windowsStep ?? (await resolveWindowsStep(platform, processServerLogSink(), correlationId)),
    installed,
  );
  const served = (): boolean => localDockerHost(cwd, diagnostics, correlationId) !== undefined;
  const probe = planIsolationProbe(cwd, availability, platform, served, sharedHost);
  if (!probe.available || probe.backend !== "container-docker") return probe;
  const host = localDockerHost(cwd, diagnostics, correlationId);
  if (host === undefined) return { ...probe, available: false };
  const engine = await localDockerEngineAnswer(host);
  if (engine === "answered") return { ...probe, engine };
  return (
    withoutUnservedDocker(cwd, availability, platform) ?? { ...probe, available: false, engine }
  );
}

/**
 * The backends a verification run's steps select from. A run the probe gave another backend than
 * an installed Docker runs its steps with exactly the backends the probe planned with: a Docker that
 * is installed but not served must not take the steps back (#4496, #4878). A supervisor that is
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
  if (probe.backend === "container-docker") return { enforcedNetworkAvailable: probe.available };
  const scanned = installed ?? probeBackends();
  // Pin the selected host tree through execution, even if a container engine later appears.
  if (probe.available && probe.backend === "seatbelt") {
    return {
      enforcedNetworkAvailable: probe.available,
      sandboxAvailability: { ...scanned, docker: false, podman: false },
      stepsShareHostTree: true,
    };
  }
  return scanned.docker
    ? {
        enforcedNetworkAvailable: probe.available,
        sandboxAvailability: { ...scanned, docker: false },
      }
    : { enforcedNetworkAvailable: probe.available };
}

function windowsStepBackends(
  probe: NetworkIsolationProbe,
  supervisor: WindowsStepSupervisor | undefined,
  installed: BackendAvailability | undefined,
): Pick<VerificationDeps, "enforcedNetworkAvailable" | "sandboxAvailability"> {
  if (supervisor === undefined) return { enforcedNetworkAvailable: false };
  return {
    enforcedNetworkAvailable: probe.available,
    sandboxAvailability: {
      ...(installed ?? probeBackends()),
      docker: false,
      podman: false,
      windowsAppContainer: true,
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
}

export async function timedNetworkIsolationProbe(
  cwd: string,
  diagnostics?: ServerDiagnosticSink,
  correlationId?: string,
  sharedHost?: VerificationDeps["sharedHostPlatform"],
): Promise<TimedNetworkIsolationProbe> {
  const startedAtMs = Date.now();
  const windowsStep = await resolveWindowsStep(
    currentPlatform(),
    processServerLogSink(),
    correlationId,
  );
  const installed = probeBackends();
  const probe = await probeNetworkIsolationServed(
    cwd,
    diagnostics,
    correlationId,
    windowsStep,
    installed,
    sharedHost,
  );
  return { probe, durationMs: Math.max(0, Date.now() - startedAtMs), windowsStep, installed };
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
  /** The private copy of the workspace the command runs in; the first call makes it. */
  readonly workspace: () => WorkspaceInfo;
}

/**
 * #4878: the one Windows step scope every governed execution-root spawn outside the verifier passes
 * through, built from the verifier's own parts: the same probe, supervisor, private step Node.js,
 * private step copy and per-workspace exclusivity. Off Windows, and on a Windows host whose probe
 * did not select the step backend (a served container runtime, or none at all), `run` receives
 * `undefined` and the spawn plans exactly as before, so a host without any backend still refuses.
 */
export async function withGovernedWindowsStep<T>(
  args: GovernedWindowsStepArgs,
  run: (step: GovernedWindowsStep | undefined, host?: HostStepBackends) => Promise<T>,
): Promise<T> {
  if ((args.platform ?? currentPlatform()) !== "win32")
    return run(undefined, await hostStepBackends(args));
  return verificationWorkspaces.runExclusive(fileWriteKeys(args.workspace.root), async () => {
    const timed =
      args.isolation ??
      (await timedNetworkIsolationProbe(args.workspace.root, args.diagnostics, args.correlationId));
    const activityLog = args.activityLog ?? processServerLogSink();
    const resolved = await stepForRun(args, timed, activityLog);
    if (resolved?.supervisor === undefined) return run(undefined);
    const stepNode = await privateStepNodeFor(args, resolved.supervisor);
    try {
      return await runInGovernedStepCopy(args, timed, stepNode, activityLog, run);
    } finally {
      await disposeStepNode(args, stepNode.node);
    }
  });
}

/**
 * The backends a governed spawn outside the verifier plans with off Windows (#4878): exactly the
 * verifier's (`probedStepRunDeps` over the served probe). An installed Docker that is not running
 * then hands the spawn to Seatbelt on macOS (or Bubblewrap on Linux) instead of failing inside the
 * Docker client; the planner would otherwise scan again, find the installed Docker and select it.
 */
export type HostStepBackends = Pick<VerificationDeps, "sandboxAvailability" | "stepsShareHostTree">;

async function hostStepBackends(args: GovernedWindowsStepArgs): Promise<HostStepBackends> {
  const timed =
    args.isolation ??
    (await timedNetworkIsolationProbe(args.workspace.root, args.diagnostics, args.correlationId));
  const { sandboxAvailability, stepsShareHostTree } = probedStepRunDeps(
    timed.probe,
    undefined,
    timed.installed,
  );
  return {
    ...(sandboxAvailability === undefined ? {} : { sandboxAvailability }),
    ...(stepsShareHostTree === undefined ? {} : { stepsShareHostTree }),
  };
}

/** What a workflow verify stage's run receives from {@link workflowVerificationStepScope}. */
export interface WorkflowVerificationStepScopeDeps {
  readonly windowsStepSupervisor?: WindowsStepSupervisor | undefined;
  readonly sandboxAvailability?: BackendAvailability | undefined;
  readonly stepWorkspace?: (() => WorkspaceInfo) | undefined;
  readonly stepsShareHostTree?: boolean | undefined;
}

/**
 * The step scope a governed workflow's verify stage runs its plan in (#4878): the same Windows step
 * scope as every other governed spawn, handed to keiko-workflows as a port.
 */
export function workflowVerificationStepScope(
  correlationId: string | undefined,
): <T>(
  workspace: WorkspaceInfo,
  run: (scope: WorkflowVerificationStepScopeDeps | undefined) => Promise<T>,
) => Promise<T> {
  return (workspace, run) =>
    withGovernedWindowsStep({ workspace, correlationId }, (step, host) =>
      run(step === undefined ? host : { ...step.runDeps, stepWorkspace: step.workspace }),
    );
}

async function runInGovernedStepCopy<T>(
  args: GovernedWindowsStepArgs,
  timed: TimedNetworkIsolationProbe,
  stepNode: PrivateSupervisor,
  activityLog: ServerLogSink,
  run: (step: GovernedWindowsStep | undefined) => Promise<T>,
): Promise<T> {
  const supervisor = stepNode.supervisor;
  if (supervisor === undefined) return run(undefined);
  const { sandboxAvailability } = probedStepRunDeps(timed.probe, supervisor, timed.installed);
  const copy = privateStepWorkspace(args.workspace, activityLog, args.correlationId);
  try {
    return await run({
      runDeps: {
        windowsStepSupervisor: supervisor,
        ...(sandboxAvailability === undefined ? {} : { sandboxAvailability }),
      },
      workspace: copy.workspace,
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
  return verificationWorkspaces.runExclusive(fileWriteKeys(args.workspace.root), async () => {
    workspaceAdmission(args, "acquired");
    try {
      return await executeExclusiveVerification(args);
    } finally {
      workspaceAdmission(args, "released");
    }
  });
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

function recordWorkbenchHost(
  args: ExecuteVerificationArgs,
  log: ServerLogSink,
  reason: Parameters<typeof recordProcessGuardUnavailable>[2],
): void {
  recordProcessGuardUnavailable(log, args.correlationId ?? UNKNOWN_CORRELATION_ID, reason);
  workspaceAdmission(args, "windows-workbench-host");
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
  if (outcome === "probe-waiting") {
    workspaceAdmission(args, outcome);
    throw new VerificationRunnerError(
      "VERIFICATION_RUNNER_UNAVAILABLE",
      "Keiko is still checking the Windows program that protects project checks. Nothing ran. Try again when the check is ready.",
    );
  }
  // An indeterminate failure cannot authorize the host path.
  if (outcome === "probe-failed") {
    workspaceAdmission(args, outcome);
    return "isolated";
  }
  recordWorkbenchHost(args, log, outcome);
  return "host";
}

// A Podman CLI can be present while its Windows machine is stopped. An ambiguous
// answer or a policy denial cannot authorize another backend.
async function servedWorkbenchStep(
  args: ExecuteVerificationArgs,
  timed: TimedNetworkIsolationProbe,
): Promise<TimedNetworkIsolationProbe> {
  if (
    !args.windowsWorkbenchHost ||
    currentPlatform() !== "win32" ||
    !timed.probe.available ||
    timed.probe.backend !== "container-podman" ||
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
    return { ...timed, durationMs };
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
  const { report, cleanup } = await runInStepCopy(args.plan, deps, stepCopy);
  return {
    report: withTargetRefusal(run, report),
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
      admit,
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

function verificationDeps(
  run: StepNodeRun,
  probe: NetworkIsolationProbe,
  stepCopy: PrivateStepWorkspace | undefined,
): VerificationDeps {
  const { args, activityLog } = run;
  return {
    workspace: args.workspace,
    ...executionPolicy(run, probe),
    ...(stepCopy === undefined ? {} : { stepWorkspace: stepCopy.workspace }),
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
    ...(args.dependencyBootstrap === undefined
      ? {}
      : { dependencyBootstrap: args.dependencyBootstrap }),
    ...(args.sharedHostPlatform === undefined
      ? {}
      : { sharedHostPlatform: args.sharedHostPlatform }),
    ...(args.dependencyRegistry === undefined
      ? {}
      : { dependencyRegistry: args.dependencyRegistry }),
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
