// The verification orchestrator (ADR-0007 D2–D5). Runs each plan step sequentially through the
// UNCHANGED #6 runCommand, applying per-command resource limits, honest appliedLimits, memory
// monitoring via a SpawnFn wrapper + ResourceMonitor seam (never modifying src/tools), cross-step
// cancellation, and a redacted output digest. Error handling lives only at this IO boundary; the
// classification it feeds is pure.

import { redact } from "@oscharko-dev/keiko-security";
import type { CommandTerminationEvidence } from "@oscharko-dev/keiko-contracts";
import {
  verificationOverallStatus,
  VERIFICATION_RUNAWAY_OUTPUT_BYTES,
  type VerificationDependencyConsumer,
  type VerificationDependencySummary,
} from "@oscharko-dev/keiko-contracts/runtime/verification";
import {
  CommandTimeoutError,
  CommandDeniedError,
  DEFAULT_COMMAND_RULES,
  DEFAULT_SANDBOX_POLICY,
  runCommand,
  servedHostBackends,
  type CommandRule,
  type CommandResult,
  type NetworkPolicy,
  type RunCommandDeps,
  type SandboxPolicy,
  type SpawnFn,
} from "@oscharko-dev/keiko-tools";
import {
  WINDOWS_SCRIPT_REFUSAL,
  WindowsStepToolchainError,
  WindowsStepUnavailableError,
  defaultResolveExecutable,
  executionRootBackendFor,
  nodeSpawnFn,
} from "@oscharko-dev/keiko-tools/internal/exec";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { join } from "node:path";
import {
  assertContainedRealPath,
  isWithinWorkspace,
  resolveWithinWorkspace,
  type WorkspaceFs,
  type WorkspaceInfo,
} from "@oscharko-dev/keiko-workspace";
import { classifyOutcome, type AbortReason } from "./classify.js";
import {
  isScriptProbe,
  type ScriptLauncher,
  SCRIPT_PROBE_COMMAND_RULES,
  scriptProbeArgs,
  scriptProbeOutcome,
  silentScriptLauncher,
  type WindowsScriptProbeOutcome,
} from "./windowsScriptProbe.js";
import {
  otherManagerBootstrapRefusal,
  npmInstallRoot,
  planDependencyBootstrap,
  runDependencyBootstrap,
  type DependencyBootstrapDeps,
  type DependencyBootstrapOutcome,
} from "./dependencies.js";
import {
  BOUND_SCRIPT_REFUSAL_TEXT,
  BOUND_SCRIPT_WRAPPER,
  bindApprovedScript,
  SCRIPTS_UNBOUND_DENIAL_PREFIX,
  type BoundScript,
  type ScriptBindingOutcome,
} from "./boundScript.js";
import { classifyScripts, detectScripts, scriptTableDigest } from "./detect.js";
import { outputExcerpt } from "./excerpt.js";
import { extractFailureLocations } from "./failure-location.js";
import { buildAppliedLimits, type BreachedDimension } from "./limits.js";
import { detectPackageManager } from "./package-dir.js";
import { nodeResourceMonitor, type ResourceMonitor } from "./monitor.js";
import { isPlannedMavenStep, MAVEN_EXECUTABLE, MAVEN_STEP_ENVIRONMENT } from "./maven.js";
import { isPlannedPythonStep, PYTHON_EXECUTABLE, PYTHON_TEST_PROGRAM } from "./python.js";
import { fetchPythonPackages, type PythonPackageSource } from "./python-fetch.js";
import { fetchMavenPackages } from "./maven-fetch.js";
import { ISOLATION_UNAVAILABLE_DENIAL_PREFIX, NATIVE_SHELL_SKIP_PREFIX } from "./plan.js";
import type {
  VerificationKind,
  VerificationPlan,
  VerificationReport,
  VerificationResourceLimits,
  VerificationResult,
  VerificationStatus,
  VerificationStep,
} from "./types.js";

// How the orchestrator treats a step that declares `limits.network === "none"` (ADR-0043).
//   - "inherit"               — explicit compatibility escape hatch: never enforce egress; every step
//                               runs with network:"inherit".
//   - "enforce-or-degrade"    — request an enforced network:"none" run when an enforcing sandbox backend
//                               is available; otherwise fall back to network:"inherit" and report it
//                               honestly (appliedLimits network `enforced: false`). A strict improvement
//                               that never breaks a backend-less host.
//   - "enforce-or-fail-closed"— request an enforced network:"none" run when a backend is available;
//                               otherwise DENY the step before spawning (Issue #1204): untrusted,
//                               model-generated code is never executed without an enforced egress
//                               boundary.
export type NetworkEnforcementMode = "inherit" | "enforce-or-degrade" | "enforce-or-fail-closed";

export interface VerificationDeps {
  readonly workspace: WorkspaceInfo;
  readonly signal?: AbortSignal | undefined;
  // Base SpawnFn the orchestrator wraps with the memory monitor; defaults to the #6 node spawn.
  readonly spawn?: SpawnFn | undefined;
  readonly monitor?: ResourceMonitor | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly now?: (() => number) | undefined;
  readonly fs?: WorkspaceFs | undefined;
  readonly resolveExecutable?: RunCommandDeps["resolveExecutable"];
  readonly sandboxAvailability?: RunCommandDeps["sandboxAvailability"];
  readonly platform?: RunCommandDeps["platform"];
  /** Where the dependency install's Windows DACL tool reports a refusal. */
  readonly securityLogSink?: DependencyBootstrapDeps["securityLogSink"];
  // #4496: the pinned Windows runtime supervisor, which runs each step in a per-run AppContainer.
  readonly windowsStepSupervisor?: RunCommandDeps["windowsStepSupervisor"];
  // Set only by the Windows Workbench after it rules out a served container and a usable
  // supervisor. Check live authority and script trust again when the command gets its slot.
  readonly windowsWorkbenchHost?: (() => boolean) | undefined;
  // A started but inconclusive probe permits only a new isolated preparation.
  readonly windowsWorkbenchNarrow?: (() => boolean) | undefined;
  // Only for the Workbench's positively probed Windows supervisor, before any step effect.
  readonly windowsWorkbenchFallback?:
    | {
        readonly admit: (reason?: WindowsStepUnavailableError["reason"]) => boolean;
        readonly select: (reason: WindowsStepUnavailableError["reason"]) => void;
      }
    | undefined;
  // #4496: the workspace the steps run in, when it is not `workspace` itself: a private copy that
  // leaves credential-named entries out. Asked for at each step, after the dependency bootstrap
  // installed into `workspace`.
  readonly stepWorkspace?: (() => WorkspaceInfo) | undefined;
  /** Reads the private copy after preparation. Bootstrap and planning use the source port. */
  readonly stepFs?: WorkspaceFs | undefined;
  // Makes `stepWorkspace` ready (#4842): awaited before each admitted step, so the first one makes
  // the copy, after the bootstrap, and a run without an admitted step never makes one. The approved
  // scripts are proved against the copy, so it is there first. It rejects when the run's signal ends
  // it, and the step is then cancelled.
  readonly prepareStepWorkspace?: ((signal?: AbortSignal) => Promise<void>) | undefined;
  // Egress-enforcement policy for `network:"none"` steps. Default is "enforce-or-fail-closed": a
  // no-network verification step does not execute unless the caller attests an enforcing backend.
  readonly networkEnforcement?: NetworkEnforcementMode | undefined;
  // Whether an enforcing sandbox backend is available on this host for a network:"none" run. The caller
  // probes keiko-sandbox once (a synchronous PATH/binary check) and injects the result, so the
  // orchestrator stays free of a keiko-sandbox dependency and tests stay deterministic. Default false.
  readonly enforcedNetworkAvailable?: boolean | undefined;
  // Termination-evidence port for every verification step (RunCommandDeps deps-level seam,
  // keiko-tools exec.ts): wired once by the composing server so a timed-out or aborted step's
  // Windows tree-kill disposition is reconstructable (PR #3354 review, comment 3887021650).
  readonly onTerminated?: ((evidence: CommandTerminationEvidence) => void) | undefined;
  // #4878: receives each macOS step's descendant sweep, so the server records that every process
  // the step started was proven ended (RunCommandDeps deps-level seam, keiko-tools exec.ts).
  readonly onDescendantsSwept?: RunCommandDeps["onDescendantsSwept"];
  // Told of an installed Docker or Podman that does not answer and is therefore not used (#4947),
  // when the run asked itself because its caller pinned no backends.
  readonly onContainerEnginePassedOver?: ((engine: "docker" | "podman") => void) | undefined;
  readonly onDependencyBootstrapFailure?: DependencyBootstrapDeps["onFailure"];
  // Original cause of a refused final targeted-project guard, before it becomes a failed report.
  // The server owns redacted diagnostics; this port carries neither routine output nor a body.
  readonly onTargetedProjectFailure?: ((error: unknown) => void) | undefined;
  // ADR-0043 D17: "auto" installs the manifest's declared dependencies before the first script step
  // when the installed tree is not current (dependencies.ts). Default "off" keeps every SDK caller's
  // behaviour unchanged; the server's verification runner turns it on.
  readonly dependencyBootstrap?: "off" | "auto" | undefined;
  readonly dependencyInstallTarget?: DependencyBootstrapDeps["dependencyInstallTarget"];
  readonly resolveDependencyInstallTarget?: DependencyBootstrapDeps["resolveDependencyInstallTarget"];
  readonly sharedHostPlatform?: DependencyBootstrapDeps["sharedHostPlatform"];
  // ADR-0043 D22 (#4878): the governed steps run on this host itself (Seatbelt), against the
  // person's own tree that the run's shell uses too. Their install is then the host tree's install,
  // under the host-shell rules: for this host as it is, leaving a tree Keiko did not install alone.
  readonly stepsShareHostTree?: boolean | undefined;
  // #4877: the npm registry the dependency install reads from, resolved by the composing server from
  // the person's and administrator's npm configuration; npm's public registry when absent.
  readonly dependencyRegistry?: DependencyBootstrapDeps["registry"];
  /** How a Python step's fetch reaches its packages (#4931). */
  readonly pythonSource?: PythonPackageSource | undefined;
  // The bounded, redacted output of a step that did not pass (and of a failed dependency
  // bootstrap), handed over as it happens and never written into the report: the report is
  // persisted as body-free evidence, while the caller may forward the excerpt to the actor that
  // has to repair the failure (the coding model, ADR-0126 D3).
  readonly onStepOutput?: ((output: VerificationStepOutput) => void) | undefined;
  // The digest of the package script table the plan was approved on (`scriptTableDigest`). When set,
  // every script step re-proves it on the workspace the step runs in, after the exclusive queue and
  // the dependency bootstrap, immediately before it spawns and again once it ended: a script (or a
  // pre/post lifecycle script) changed since the approval is refused, never run or reported as run.
  readonly approvedScriptsDigest?: string | undefined;
  // True when the caller always approves the scripts it runs: a script step of a run that then
  // carries no digest is refused (`approval-missing`), never run against whatever package.json holds.
  readonly requireApprovedScripts?: boolean | undefined;
  // Called once per script step with the closed outcome of binding it to the approved bytes, for the
  // body-free activity log line; it carries no script, name or path.
  readonly onScriptBinding?: ((outcome: ScriptBindingOutcome) => void) | undefined;
  // Called once per probe of whether Windows runs script files where a silent step failed.
  readonly onWindowsScriptProbe?:
    ((outcome: WindowsScriptProbeOutcome, durationMs: number) => void) | undefined;
}

export interface VerificationStepOutput {
  readonly step: VerificationKind | "dependencies";
  readonly scriptName: string | undefined;
  readonly excerpt: string;
}

// Verification runs deterministic repository gates selected by Keiko, not arbitrary model-issued
// run_command calls. Keep the model-facing defaults read-only while allowing the verification
// orchestrator to invoke npm scripts and framework-targeted npx runs through the same #6 boundary.
export const VERIFICATION_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "npm",
    allowedSubcommands: Object.freeze(["test", "run"]),
    denyFlags: Object.freeze(["-c", "--call"]),
  },
  // A nested package may be run with the manager its own manifest or lockfile names. Only the same
  // two subcommands as npm: `run <script>` and the dedicated test command, never `exec`/`dlx`/
  // `install`/`add`, which would fetch or execute code the repository did not declare.
  {
    executable: "yarn",
    allowedSubcommands: Object.freeze(["run"]),
    denyFlags: Object.freeze(["-c", "--call"]),
  },
  {
    executable: "pnpm",
    allowedSubcommands: Object.freeze(["run"]),
    denyFlags: Object.freeze(["-c", "--call"]),
  },
  {
    executable: "npx",
    allowedSubcommands: Object.freeze(["vitest", "jest"]),
    denyFlags: Object.freeze(["-c", "--call"]),
  },
  {
    executable: "node",
    requiredLeadingFlags: Object.freeze(["--test"]),
    denyFlags: Object.freeze(["-e", "--eval", "-p", "--print", "-r", "--require", "--import"]),
  },
  // A Maven project's own tests on the Windows step backend (#4492): batch mode and offline first,
  // the test phase only, and never settings, toolchains or a build file other than the project's.
  // Defense in depth: the orchestrator admits only the exact planned arguments (isPlannedMavenStep).
  {
    executable: MAVEN_EXECUTABLE,
    allowedSubcommands: Object.freeze(["test"]),
    requiredLeadingFlags: Object.freeze(["-B", "-o"]),
    denyFlags: Object.freeze([
      "-s",
      "--settings",
      "-gs",
      "--global-settings",
      "-t",
      "--toolchains",
      "-f",
      "--file",
      "--define",
    ]),
  },
  // A Python project's tests (#4931): the constant program that puts the fetched packages first and
  // runs pytest, nothing else (isPlannedPythonStep).
  {
    executable: PYTHON_EXECUTABLE,
    allowedSubcommands: Object.freeze([PYTHON_TEST_PROGRAM]),
    requiredLeadingFlags: Object.freeze(["-B", "-c"]),
  },
  ...DEFAULT_COMMAND_RULES,
]);

// The one `sh` step: Keiko runs the approved package-script bytes itself, as `npm run` does, so the
// bytes cannot change between the approval and the effect (boundScript.ts). Its argv is built only
// by the orchestrator from the approved plan, never from model or request input, and the rule admits
// no program but the constant wrapper. It is not a widening: `npm run` already hands exactly these
// bytes to `sh -c`, under the same egress sandbox and workspace boundary as the npm step.
const BOUND_SCRIPT_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "sh",
    allowedSubcommands: Object.freeze([BOUND_SCRIPT_WRAPPER]),
    requiredLeadingFlags: Object.freeze(["-c"]),
  },
  ...VERIFICATION_COMMAND_RULES,
]);

const ALL_STATUSES: readonly VerificationStatus[] = [
  "passed",
  "failed",
  "skipped",
  "denied",
  "timed-out",
  "cancelled",
  "resource-exceeded",
];

// Maps a step's resource limits and the run's resolved network policy onto a #6 SandboxPolicy:
// wall-time and output-size are enforced by runCommand. Memory is NOT a SandboxPolicy field — it is
// handled by the SpawnFn-wrapper monitor, so it does not appear here. The network policy is resolved by
// `resolveStepNetwork` from the run's enforcement mode and probed backend availability (ADR-0043); for
// an enforced "none" run, runCommand wraps the spawn through keiko-sandbox and records the attestation,
// which `buildAppliedLimits` reports honestly. An inherited network on its own still requires the
// execution-root boundary. Only an explicitly admitted Windows Workbench step uses the host.
function policyForStep(step: VerificationStep, network: NetworkPolicy): SandboxPolicy {
  const { limits } = step;
  return {
    ...DEFAULT_SANDBOX_POLICY,
    // Maven's launcher finds Java and itself through these; the step grants read their folders.
    ...(step.command === MAVEN_EXECUTABLE
      ? { envAllowlist: [...DEFAULT_SANDBOX_POLICY.envAllowlist, ...MAVEN_STEP_ENVIRONMENT] }
      : {}),
    maxOutputBytes: limits.maxOutputBytes,
    outputOverflow: "retain-head-tail",
    runawayOutputBytes: limits.runawayOutputBytes ?? VERIFICATION_RUNAWAY_OUTPUT_BYTES,
    defaultTimeoutMs: limits.wallTimeMs,
    network,
    filesystem: "execution-root",
  };
}

// The per-step network decision: either run with a concrete policy, or fail closed before spawning.
type NetworkResolution =
  { readonly kind: "run"; readonly network: NetworkPolicy } | { readonly kind: "fail-closed" };

// Pure resolution of a step's effective network policy from the run's enforcement mode and whether an
// enforcing backend is available. An explicit compatibility mode ("inherit") and any step that does
// not declare `network:"none"` run with inherited network. Enforce modes on a `network:"none"` step
// request enforcement; when no backend is available they degrade honestly or fail closed per the mode.
export function resolveStepNetwork(
  limits: VerificationResourceLimits,
  mode: NetworkEnforcementMode,
  available: boolean,
): NetworkResolution {
  if (mode === "inherit") {
    return { kind: "run", network: "inherit" };
  }
  if (limits.network !== "none") {
    return { kind: "run", network: limits.network };
  }
  if (available) {
    return { kind: "run", network: "none" };
  }
  return mode === "enforce-or-degrade"
    ? { kind: "run", network: "inherit" }
    : { kind: "fail-closed" };
}

// Data-minimal output metadata. #6 already redacts/caps each stream, but regulated CLI/SDK
// summaries should not echo arbitrary repository logs or customer data by default.
function outputDigest(result: CommandResult | undefined): string {
  if (result === undefined) {
    return "";
  }
  const combined = `${result.stdout}${result.stderr}`;
  if (combined.length === 0) {
    return "";
  }
  if (result.truncated) {
    return "command output exceeded the configured output-size limit and was omitted";
  }
  const bytes = Buffer.byteLength(combined, "utf8");
  return `command output captured (${String(bytes)} bytes) and omitted from summary`;
}

// Derives which single dimension tripped, so exactly one appliedLimits row is breached:true.
function breachedDimension(
  status: VerificationStatus,
  abortReason: AbortReason,
  result: CommandResult | undefined,
): BreachedDimension {
  if (abortReason === "memory") {
    return "memory";
  }
  if (status === "timed-out") {
    return "wall-time";
  }
  if (status === "resource-exceeded" && result?.truncated === true) {
    return "output-size";
  }
  return undefined;
}

interface StepRun {
  readonly result: CommandResult | undefined;
  readonly error: unknown;
  readonly abortReason: AbortReason;
  readonly durationMs: number;
}

function deniedResult(
  step: VerificationStep,
  reason: string,
  processTreeMemoryEnforced?: boolean,
): VerificationResult {
  return {
    kind: step.kind,
    scriptName: step.scriptName,
    command: step.command,
    args: step.args,
    status: "denied",
    exitCode: null,
    signal: null,
    durationMs: 0,
    truncated: false,
    redacted: true,
    outputSummary: "",
    appliedLimits: buildAppliedLimits(
      step.limits,
      undefined,
      false,
      processTreeMemoryEnforced ?? false,
    ),
    detail: redact(reason),
  };
}

// The closed prefix of a denial because the package scripts differ from the approved bytes.
export const SCRIPTS_CHANGED_DENIAL_PREFIX = "scripts changed after approval: ";

// Whether the package scripts the step would run are the approved bytes, read on the workspace the
// step executes in. An unreadable manifest reads as no scripts and so never matches.
function scriptsMatchApproval(step: VerificationStep, deps: VerificationDeps): boolean {
  if (deps.approvedScriptsDigest === undefined || step.scriptName === undefined) return true;
  const workspace = deps.stepWorkspace?.() ?? deps.workspace;
  const scripts = detectScripts(workspace, deps.fs, step.cwd).scripts;
  if (
    deps.windowsWorkbenchHost !== undefined &&
    isScriptStep(step) &&
    !Object.hasOwn(scripts, step.scriptName)
  )
    return false;
  return scriptTableDigest(scripts) === deps.approvedScriptsDigest;
}

function isScriptStep(step: VerificationStep): boolean {
  return step.scriptName !== undefined && PACKAGE_MANAGER_COMMANDS.has(step.command);
}

// A script step of a package manager on macOS or Linux whose scripts were approved by digest runs
// the approved bytes itself. Windows keeps running the package manager against the private step
// copy, which only earlier steps can write, with the digest check before and after each step.
function bindStep(step: VerificationStep, deps: VerificationDeps): BoundScript | undefined {
  if (!isScriptStep(step)) return undefined;
  const digest = deps.approvedScriptsDigest;
  if (digest === undefined) {
    // A run that must carry an approval and lost it never runs unbound.
    return deps.requireApprovedScripts === true
      ? { kind: "refused", reason: "approval-missing" }
      : undefined;
  }
  // A Linux container runs `sh` on any host, a Windows one included: the approved bytes bind there.
  // Both Windows runners invoke the package manager on the private step copy.
  const inContainer = executionRootBackend(deps).startsWith("container-");
  if (!inContainer && (deps.platform ?? process.platform) === "win32") return windowsFence(deps);
  return bindOnHostOrContainer(step, deps, digest, inContainer);
}

function bindOnHostOrContainer(
  step: VerificationStep,
  deps: VerificationDeps,
  approvedDigest: string,
  inContainer: boolean,
): BoundScript {
  const workspace = deps.stepWorkspace?.() ?? deps.workspace;
  const fs = deps.fs ?? nodeWorkspaceFs;
  // Host paths (the Node.js and the package manager) name nothing inside a container.
  return bindApprovedScript({
    step,
    workspace,
    fs,
    approvedDigest,
    ...(inContainer
      ? {}
      : {
          nodeExecPath: process.execPath,
          packageManagerPath: packageManagerPath(step, deps, workspace, fs),
        }),
  });
}

// A Windows step needs the run's private copy. Without one the digest check would read the live folder.
function windowsFence(deps: VerificationDeps): BoundScript | undefined {
  return deps.stepWorkspace === undefined
    ? { kind: "refused", reason: "windows-step-copy-missing" }
    : undefined;
}

function executionRootBackend(deps: VerificationDeps): string {
  return executionRootBackendFor({
    platform: deps.platform,
    sandboxAvailability: deps.sandboxAvailability,
    processEnv: deps.processEnv ?? process.env,
    windowsStepSupervisor: deps.windowsStepSupervisor,
  });
}

function packageManagerPath(
  step: VerificationStep,
  deps: VerificationDeps,
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
): string | undefined {
  try {
    const resolve = deps.resolveExecutable ?? defaultResolveExecutable;
    return resolve(step.command, { workspace, processEnv: deps.processEnv ?? process.env, fs });
  } catch {
    // Not resolvable here: the script runs without `npm_execpath`, as npm's own env omits it too.
    return undefined;
  }
}

const PACKAGE_MANAGER_COMMANDS: ReadonlySet<string> = new Set(["npm", "yarn", "pnpm"]);

function isGeneratedSkipShape(step: VerificationStep): boolean {
  return (
    step.kind !== "targeted-test" &&
    step.skipReason !== undefined &&
    step.scriptName === undefined &&
    PACKAGE_MANAGER_COMMANDS.has(step.command) &&
    step.args.length === 2 &&
    step.args[0] === "run" &&
    step.args[1] === step.kind
  );
}

function hasWindowsDrivePrefix(value: string): boolean {
  return value.length >= 2 && value[1] === ":";
}

function isGeneratedTargetPath(value: string): boolean {
  if (
    value.length === 0 ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.includes("\u0000") ||
    hasWindowsDrivePrefix(value)
  ) {
    return false;
  }
  return value
    .replaceAll("\\", "/")
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function scriptNameMatchesKind(step: VerificationStep): boolean {
  if (step.kind === "targeted-test" || step.scriptName === undefined) {
    return false;
  }
  return classifyScripts({ [step.scriptName]: "" })[step.kind] === step.scriptName;
}

function isValidTargetedStep(step: VerificationStep): boolean {
  if (step.scriptName !== undefined || step.args.length < 2) {
    return false;
  }
  if (step.command === "node") {
    return step.args[0] === "--test" && step.args.slice(1).every(isGeneratedTargetPath);
  }
  if (step.command !== "npx") return false;
  return isValidNpxTargetedArgs(step.args);
}

function isValidNpxTargetedArgs(args: readonly string[]): boolean {
  if (args[0] === "vitest") {
    const targets = args[2] === "--root" ? args.slice(4) : args.slice(2);
    const rootValid = args[2] !== "--root" || isGeneratedTargetPath(args[3] ?? "");
    return (
      args[1] === "run" && rootValid && targets.length > 0 && targets.every(isGeneratedTargetPath)
    );
  }
  if (args[0] === "jest") {
    return args.length >= 2 && args.slice(1).every(isGeneratedTargetPath);
  }
  return false;
}

function isValidTestStep(step: VerificationStep): boolean {
  if (step.kind === "test") {
    if (step.scriptName === "test" && step.command === "npm") {
      return step.args.length === 1 && step.args[0] === "test";
    }
    return (
      scriptNameMatchesKind(step) &&
      step.args.length === 2 &&
      step.args[0] === "run" &&
      step.args[1] === step.scriptName
    );
  }
  return false;
}

function isValidScriptStep(step: VerificationStep): boolean {
  if (!PACKAGE_MANAGER_COMMANDS.has(step.command)) {
    return false;
  }
  if (step.kind === "test") {
    return isValidTestStep(step);
  }
  if (!scriptNameMatchesKind(step)) {
    return false;
  }
  return step.args.length === 2 && step.args[0] === "run" && step.args[1] === step.scriptName;
}

// A step's package folder is a workspace-relative path the planner derived; anything else (absolute,
// parent segments, option-like) is not a generated shape.
function isValidStepCwd(step: VerificationStep): boolean {
  return step.cwd === undefined || isGeneratedTargetPath(step.cwd);
}

function isValidVerificationStep(step: VerificationStep): boolean {
  if (!isValidStepCwd(step)) {
    return false;
  }
  if (isGeneratedSkipShape(step)) {
    return true;
  }
  if (step.command === MAVEN_EXECUTABLE) return isPlannedMavenStep(step);
  if (step.command === PYTHON_EXECUTABLE) return isPlannedPythonStep(step);
  return step.kind === "targeted-test" ? isValidTargetedStep(step) : isValidScriptStep(step);
}

// Include the first slot wait, custody and non-start in the step's original wall-time budget.
function commandBudget(step: VerificationStep, deadline: number | undefined): number {
  if (deadline === undefined) return step.limits.wallTimeMs;
  const remaining = Math.floor(deadline - globalThis.performance.now());
  if (remaining < 1) throw new CommandTimeoutError("command timed out", step.limits.wallTimeMs);
  return remaining;
}

// Runs one command step through #6, wrapping the base SpawnFn with the memory monitor and owning
// the AbortController. The monitor's unwatch runs in `finally` on EVERY settle path (resolve,
// reject, denied-before-spawn where stop is never set, or a throwing await), so the sampling
// interval can never leak (ADR-0007 D3).
async function runStep(
  step: VerificationStep,
  deps: VerificationDeps,
  baseSpawn: SpawnFn,
  monitor: ResourceMonitor,
  network: NetworkPolicy,
  bound?: Extract<BoundScript, { readonly kind: "bound" }>,
  deadline?: number,
): Promise<StepRun> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  let abortReason: AbortReason;
  const ac = new AbortController();
  const onHarnessAbort = (): void => {
    abortReason ??= "harness";
    ac.abort();
  };
  deps.signal?.addEventListener("abort", onHarnessAbort, { once: true });
  let stop: (() => void) | undefined;
  const spawn: SpawnFn = (cmd, args, opts) => {
    const child = baseSpawn(cmd, args, opts);
    // A Windows step refused before it ran may be started once more inside the same command.
    stop?.();
    stop = monitor.watch(child.pid, step.limits.maxMemoryBytes, () => {
      abortReason ??= "memory";
      ac.abort();
    });
    return child;
  };
  try {
    assertTargetedProjectRoot(step, deps);
    // Validates the package folder; a bound step runs from the execution root and enters it itself.
    const invocation = stepInvocation(step, deps);
    const result = await runCommand(
      {
        command: bound === undefined ? step.command : "sh",
        args: bound === undefined ? invocation.args : bound.args,
        cwd: bound === undefined ? invocation.cwd : undefined,
        timeoutMs: commandBudget(step, deadline),
        signal: ac.signal,
      },
      buildRunDeps(deps, step, spawn, network, bound),
    );
    return { result, error: undefined, abortReason, durationMs: result.durationMs };
  } catch (error) {
    return { result: undefined, error, abortReason, durationMs: now() - startedAt };
  } finally {
    stop?.();
    deps.signal?.removeEventListener("abort", onHarnessAbort);
  }
}

// The folder flag each package manager runs a script in. The process itself starts at the
// workspace root, so the execution-root sandbox keeps the whole workspace readable: a nested
// package of a monorepo still resolves the dependencies hoisted to the root.
const PACKAGE_DIR_FLAGS: Readonly<Record<string, string>> = Object.freeze({
  npm: "--prefix",
  yarn: "--cwd",
  pnpm: "--dir",
});

function stepInvocation(
  step: VerificationStep,
  deps: VerificationDeps,
): { readonly args: readonly string[]; readonly cwd: string | undefined } {
  const flag = PACKAGE_DIR_FLAGS[step.command];
  if (step.cwd === undefined || flag === undefined) return { args: step.args, cwd: step.cwd };
  const fs = deps.fs ?? nodeWorkspaceFs;
  const path = assertContainedRealPath(
    fs,
    deps.workspace.root,
    resolveWithinWorkspace(deps.workspace.root, step.cwd),
    "verification package",
  );
  if (!fs.stat(path).isDirectory) throw new TypeError("Verification package is unavailable.");
  return { args: [`${flag}=${step.cwd}`, ...step.args], cwd: undefined };
}

function selectsNestedVitestRoot(step: VerificationStep): boolean {
  return step.kind === "targeted-test" && step.command === "npx" && step.args[2] === "--root";
}

function assertTargetedProjectRoot(step: VerificationStep, deps: VerificationDeps): void {
  if (!selectsNestedVitestRoot(step)) return;
  try {
    const directory = step.args[3];
    if (directory === undefined) throw new TypeError("Targeted test project is unavailable.");
    const path = assertContainedRealPath(
      deps.fs ?? nodeWorkspaceFs,
      deps.workspace.root,
      resolveWithinWorkspace(deps.workspace.root, join(step.cwd ?? "", directory)),
      "targeted test project",
    );
    if (!(deps.fs ?? nodeWorkspaceFs).stat(path).isDirectory) {
      throw new TypeError("Targeted test project is unavailable.");
    }
  } catch (error) {
    deps.onTargetedProjectFailure?.(error);
    throw error;
  }
}

// An inherited-network project step uses only the packages prepared by the existing bootstrap.
// These package manager settings keep a missing local tool from triggering its own download.
// They make no OS-level network guarantee about the project's code.
const WORKBENCH_PACKAGE_ENVIRONMENT = Object.freeze({
  npm_config_offline: "true",
  npm_config_yes: "false",
  npm_config_update_notifier: "false",
  YARN_ENABLE_NETWORK: "0",
  COREPACK_ENABLE_NETWORK: "0",
});

function stepPolicy(
  step: VerificationStep,
  network: NetworkPolicy,
  deps: VerificationDeps,
  bound: Extract<BoundScript, { readonly kind: "bound" }> | undefined,
): SandboxPolicy {
  const policy = policyForStep(step, network);
  if (deps.windowsWorkbenchHost !== undefined) {
    return { ...policy, filesystem: "inherit", pinnedEnv: WORKBENCH_PACKAGE_ENVIRONMENT };
  }
  return bound === undefined ? policy : { ...policy, pinnedEnv: bound.env };
}

function stepCommandRules(
  step: VerificationStep,
  bound: Extract<BoundScript, { readonly kind: "bound" }> | undefined,
): readonly CommandRule[] {
  if (isScriptProbe(step)) return SCRIPT_PROBE_COMMAND_RULES;
  return bound === undefined ? VERIFICATION_COMMAND_RULES : BOUND_SCRIPT_COMMAND_RULES;
}

function buildRunDeps(
  deps: VerificationDeps,
  step: VerificationStep,
  spawn: SpawnFn,
  network: NetworkPolicy,
  bound?: Extract<BoundScript, { readonly kind: "bound" }>,
): RunCommandDeps {
  const admit = deps.windowsWorkbenchHost;
  return {
    workspace: deps.stepWorkspace?.() ?? deps.workspace,
    policy: stepPolicy(step, network, deps, bound),
    // runCommand calls this after its Windows slot wait, immediately before spawn.
    ...(admit === undefined
      ? {}
      : { windowsWorkbenchHost: () => admit() && scriptsMatchApproval(step, deps) }),
    commandRules: stepCommandRules(step, bound),
    spawn,
    processEnv: deps.processEnv ?? process.env,
    now: deps.now ?? Date.now,
    fs: deps.fs ?? nodeWorkspaceFs,
    ...(deps.resolveExecutable === undefined ? {} : { resolveExecutable: deps.resolveExecutable }),
    ...(deps.onTerminated === undefined ? {} : { onTerminated: deps.onTerminated }),
    ...hostRunDeps(deps),
  };
}

// The host the step runs on: its sandbox availability, platform and Windows supervisor, when given,
// and where its macOS descendant sweep is recorded (#4878).
function hostRunDeps(
  deps: VerificationDeps,
): Pick<
  RunCommandDeps,
  | "sandboxAvailability"
  | "platform"
  | "windowsStepSupervisor"
  | "windowsStepRetry"
  | "onDescendantsSwept"
> {
  return {
    windowsStepRetry: deps.windowsWorkbenchNarrow,
    ...(deps.onDescendantsSwept === undefined
      ? {}
      : { onDescendantsSwept: deps.onDescendantsSwept }),
    ...(deps.sandboxAvailability === undefined
      ? {}
      : { sandboxAvailability: deps.sandboxAvailability }),
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    ...(deps.windowsStepSupervisor === undefined
      ? {}
      : { windowsStepSupervisor: deps.windowsStepSupervisor }),
  };
}

function skippedResult(step: VerificationStep): VerificationResult {
  return {
    kind: step.kind,
    scriptName: step.scriptName,
    command: step.command,
    args: step.args,
    status: "skipped",
    exitCode: null,
    signal: null,
    durationMs: 0,
    truncated: false,
    redacted: true,
    outputSummary: "",
    appliedLimits: buildAppliedLimits(step.limits, undefined, false, false),
    detail: redact(step.skipReason ?? "skipped"),
  };
}

function cancelledResult(step: VerificationStep): VerificationResult {
  return {
    kind: step.kind,
    scriptName: step.scriptName,
    command: step.command,
    args: step.args,
    status: "cancelled",
    exitCode: null,
    signal: null,
    durationMs: 0,
    truncated: false,
    redacted: true,
    outputSummary: "",
    appliedLimits: buildAppliedLimits(step.limits, undefined, false, false),
    detail: "cancelled before execution",
  };
}

// Honest network-enforcement reporting (ADR-0043 D4): the attestation is present only when this run
// requested network:"none" and keiko-sandbox wrapped the spawn; an inherited-network run carries no
// attestation, so this is false and the appliedLimits network row stays documented-not-enforced.
function networkEnforcedOf(result: CommandResult | undefined): boolean {
  return result?.attestation?.networkEnforced ?? false;
}

function toResult(
  step: VerificationStep,
  run: StepRun,
  workspaceRoot: string,
  processTreeMemoryEnforced: boolean,
  windowsHost: boolean,
): VerificationResult {
  const status = classifyOutcome({
    skipped: false,
    result: run.result,
    error: run.error,
    abortReason: run.abortReason,
  });
  const breached = breachedDimension(status, run.abortReason, run.result);
  const networkEnforced = networkEnforcedOf(run.result);
  // Issue #2211 (ADR-0126 D3): populate structured failure locations from the already-redacted output
  // before outputDigest discards it. Only attached when non-empty, so a result with no parseable
  // failure keeps its exact prior shape (additive, backward-compatible).
  const locations = stepFailureLocations(step, run.result, workspaceRoot);
  return {
    kind: step.kind,
    scriptName: step.scriptName,
    command: step.command,
    args: step.args,
    status,
    exitCode: run.result?.exitCode ?? null,
    signal: run.result?.signal ?? null,
    durationMs: run.result?.durationMs ?? run.durationMs,
    truncated: run.result?.truncated ?? false,
    redacted: true,
    outputSummary: outputDigest(run.result),
    ...outputRetention(run.result),
    appliedLimits: buildAppliedLimits(
      step.limits,
      breached,
      networkEnforced,
      processTreeMemoryEnforced,
      windowsHost,
    ),
    detail: detailFor(status, run),
    ...(locations.length > 0 ? { locations } : {}),
  };
}

// What the step kept and dropped of its output while it ran to its own end; nothing when it dropped
// none (and for a runaway, whose output is withheld whole).
function outputRetention(result: CommandResult | undefined): {
  readonly outputRetainedBytes?: number;
  readonly outputDiscardedBytes?: number;
} {
  if (result?.discardedByteCount === undefined) return {};
  return {
    outputRetainedBytes: result.retainedByteCount ?? 0,
    outputDiscardedBytes: result.discardedByteCount,
  };
}

function stepFailureLocations(
  step: VerificationStep,
  result: CommandResult | undefined,
  workspaceRoot: string,
): ReturnType<typeof extractFailureLocations> {
  const project =
    step.kind === "targeted-test" && step.command === "npx" && step.args[2] === "--root"
      ? step.args[3]
      : undefined;
  return extractFailureLocations(
    step.kind,
    result,
    workspaceRoot,
    project === undefined ? undefined : join(workspaceRoot, project),
  );
}

function detailFor(status: VerificationStatus, run: StepRun): string | undefined {
  if (run.abortReason === "memory") {
    return "memory ceiling exceeded";
  }
  // For denied/failed paths the rejection message (already a redacted Error from #6 for denied)
  // is re-redacted here as defence in depth before it reaches the report.
  if ((status === "denied" || status === "failed") && run.error instanceof Error) {
    return redact(run.error.message);
  }
  return undefined;
}

function countByStatus(results: readonly VerificationResult[]): Record<VerificationStatus, number> {
  const counts = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<
    VerificationStatus,
    number
  >;
  for (const r of results) {
    counts[r.status] += 1;
  }
  return counts;
}

function finishReport(
  workspaceRoot: string,
  results: readonly VerificationResult[],
  cancelled: boolean,
  startedAtMs: number,
  now: () => number,
  dependencies?: VerificationDependencySummary,
): VerificationReport {
  return {
    workspaceRoot,
    results,
    overallStatus: verificationOverallStatus(results, dependencies, cancelled),
    startedAtMs,
    durationMs: now() - startedAtMs,
    counts: countByStatus(results),
    ...(dependencies === undefined ? {} : { dependencies }),
  };
}

// Whether the bootstrap left the workspace fit for its script steps.
function dependenciesReady(outcome: DependencyBootstrapOutcome | undefined): boolean {
  return (
    outcome === undefined ||
    outcome.summary.state === "none" ||
    outcome.summary.state === "current" ||
    outcome.summary.state === "installed"
  );
}

// Whether any planned step would execute on this host: not skipped, and not refused for an isolation
// the host cannot enforce. The bootstrap prepares dependencies only for such a step (#4519): with no
// enforcing backend every isolated step is refused, and installing for it would spend a registry
// read and could name missing dependencies as the cause instead of the missing isolation.
function stepCanRun(step: VerificationStep, deps: VerificationDeps): boolean {
  if (
    deps.windowsWorkbenchHost !== undefined &&
    (deps.stepWorkspace === undefined ||
      (isScriptStep(step) && deps.approvedScriptsDigest === undefined))
  )
    return false;
  const mode = deps.networkEnforcement ?? "enforce-or-fail-closed";
  const available = deps.enforcedNetworkAvailable ?? false;
  return (
    step.skipReason === undefined && resolveStepNetwork(step.limits, mode, available).kind === "run"
  );
}

function someStepCanRun(plan: VerificationPlan, deps: VerificationDeps): boolean {
  return plan.steps.some((step) => stepCanRun(step, deps));
}

// Whether the native runtime's shell on this host is the one consumer of an install (ADR-0043 D17,
// #4522): on macOS, for a check the host would run but cannot isolate, or one that needs the native
// shell's tree. Linux isolates its steps with the bubblewrap the native runtime needs, and Windows
// enables its own consumer with its own proof (#4496). A plan whose every step is skipped for
// another reason names no check the install would serve.
function hostShellConsumes(plan: VerificationPlan, deps: VerificationDeps): boolean {
  if (deps.sharedHostPlatform?.os !== "darwin") return false;
  return plan.steps.some((step) =>
    step.skipReason === undefined
      ? !stepCanRun(step, deps)
      : step.skipReason.startsWith(NATIVE_SHELL_SKIP_PREFIX),
  );
}

// Who the bootstrap installs for, or undefined when it installs for nobody (#4519, #4522): the
// governed steps when one of them can run on this host, else the native runtime's shell where
// `hostShellConsumes` says so; otherwise nothing is installed for a step that cannot run. Steps
// that run on this host itself share the host's tree with that shell, so they install as the shell
// does (ADR-0043 D22, #4878).
function bootstrapConsumer(
  plan: VerificationPlan,
  deps: VerificationDeps,
): VerificationDependencyConsumer | undefined {
  if (someStepCanRun(plan, deps)) {
    return deps.stepsShareHostTree === true ? "host-shell" : "verification-steps";
  }
  return hostShellConsumes(plan, deps) ? "host-shell" : undefined;
}

// Whether the folder the bootstrap installs into belongs to Yarn or pnpm without an installed tree.
// A nested package carries its manager, and its steps are skipped while that tree is missing
// (`plan.ts`). The workspace root is read for the host shell only (#4522): the governed steps keep
// installing a root package with npm, as before.
function otherManagerTreeMissing(
  plan: VerificationPlan,
  deps: VerificationDeps,
  fs: WorkspaceFs,
  consumer: VerificationDependencyConsumer,
): boolean | undefined {
  if (plan.packageManager !== undefined) {
    if (plan.packageManager === "npm") return undefined;
    return plan.steps.some(
      (step) => step.skipReason?.startsWith(NATIVE_SHELL_SKIP_PREFIX) === true,
    );
  }
  if (consumer !== "host-shell") return undefined;
  const onFailure = deps.onDependencyBootstrapFailure;
  const manager = detectPackageManager(deps.workspace, fs, "", (error) => {
    onFailure?.({ stage: "inspection", error });
  });
  if (manager === "npm") return undefined;
  const root = deps.workspace.root;
  return !fs.exists(join(root, "node_modules")) && !fs.exists(join(root, ".pnp.cjs"));
}

// A Python or Maven plan fetches its packages; every other plan installs with npm where it needs to.
// Whichever ran, one that did not succeed hands its redacted output tail to the caller's seam
// exactly like a failed step does.
async function dependenciesFor(
  plan: VerificationPlan,
  host: StepHost,
): Promise<DependencyBootstrapOutcome | undefined> {
  const outcome = await preparedDependencies(plan, host);
  if (outcome?.excerpt !== undefined) {
    const { excerpt } = outcome;
    host.deps.onStepOutput?.({ step: "dependencies", scriptName: undefined, excerpt });
  }
  return outcome;
}

function preparedDependencies(
  plan: VerificationPlan,
  host: StepHost,
): Promise<DependencyBootstrapOutcome | undefined> {
  const planned = (command: string): boolean =>
    plan.steps.some((step) => step.command === command && step.skipReason === undefined);
  const python = planned(PYTHON_EXECUTABLE);
  if ((!python && !planned(MAVEN_EXECUTABLE)) || !someStepCanRun(plan, host.deps)) {
    return bootstrapDependencies(plan, host);
  }
  const { deps } = host;
  const fetch = {
    workspace: deps.workspace,
    fs: deps.fs ?? nodeWorkspaceFs,
    spawn: host.baseSpawn,
    processEnv: deps.processEnv ?? process.env,
    now: deps.now ?? Date.now,
    signal: deps.signal,
    resolveExecutable: deps.resolveExecutable,
    platform: deps.platform,
    onTerminated: deps.onTerminated,
    onFailure: deps.onDependencyBootstrapFailure,
  };
  return python
    ? fetchPythonPackages({ ...fetch, source: deps.pythonSource })
    : fetchMavenPackages(fetch);
}

// ADR-0043 D17: decide about, and if needed install, the workspace's dependencies before the first
// script step. Nothing is done for a plan without a consumer, or when the caller left the bootstrap
// off.
async function bootstrapDependencies(
  plan: VerificationPlan,
  host: StepHost,
): Promise<DependencyBootstrapOutcome | undefined> {
  const { deps, baseSpawn } = host;
  const consumer = bootstrapConsumer(plan, deps);
  if (consumer === undefined) return undefined;
  const fs = deps.fs ?? nodeWorkspaceFs;
  const bootstrap = bootstrapDeps(bootstrapScope(plan, deps, fs), fs, baseSpawn, consumer);
  // The bootstrap installs with npm only. A package that names Yarn or pnpm is never installed by
  // it: its steps are already skipped as `native shell required` while its tree is missing. For the
  // host shell, which has no other way to that tree below Full access, that is a refusal (#4522).
  const otherManager = otherManagerTreeMissing(plan, deps, fs, consumer);
  if (otherManager !== undefined) {
    return consumer === "host-shell" && otherManager
      ? otherManagerBootstrapRefusal(bootstrap)
      : undefined;
  }
  const bootstrapPlan = planDependencyBootstrap(
    bootstrap.workspace,
    fs,
    bootstrap.onFailure,
    undefined,
    bootstrap.consumer,
    bootstrap.registry,
  );
  if (bootstrapPlan.kind === "none") return undefined;
  return runDependencyBootstrap(bootstrapPlan, {
    ...bootstrap,
    windowsHostAfterProbe: (error) => {
      if (!selectWorkbenchHost(host, error) || !someStepCanRun(plan, host.deps)) return undefined;
      return {
        windowsWorkbenchHost: host.deps.windowsWorkbenchHost,
        sandboxAvailability: host.deps.sandboxAvailability,
      };
    },
  });
}

// A nested npm package installs into its own folder, a member of an npm workspace at that
// workspace's root, still behind the same workspace boundary.
function bootstrapScope(
  plan: VerificationPlan,
  deps: VerificationDeps,
  fs: WorkspaceFs,
): VerificationDeps {
  if (plan.packageDir === undefined || !isGeneratedTargetPath(plan.packageDir)) return deps;
  // Refuses a folder outside the workspace before anything above it is read.
  resolveWithinWorkspace(deps.workspace.root, plan.packageDir);
  return {
    ...deps,
    workspace: {
      ...deps.workspace,
      root: npmInstallRoot(
        deps.workspace.root,
        plan.packageDir,
        fs,
        deps.onDependencyBootstrapFailure,
      ),
    },
  };
}

// The host shell's tree is installed on this host for this host's own target (#4522): the governed
// steps' execution root and its measured target are not that consumer's, so neither is passed on.
function bootstrapTarget(
  deps: VerificationDeps,
  consumer: VerificationDependencyConsumer,
): Pick<
  DependencyBootstrapDeps,
  "dependencyInstallTarget" | "resolveDependencyInstallTarget" | "sharedHostPlatform" | "consumer"
> {
  if (consumer === "host-shell") return { consumer };
  return {
    dependencyInstallTarget: deps.dependencyInstallTarget,
    resolveDependencyInstallTarget: deps.resolveDependencyInstallTarget,
    sharedHostPlatform: deps.sharedHostPlatform,
  };
}

function bootstrapDeps(
  deps: VerificationDeps,
  fs: WorkspaceFs,
  baseSpawn: SpawnFn,
  consumer: VerificationDependencyConsumer,
): DependencyBootstrapDeps {
  return {
    workspace: deps.workspace,
    fs,
    spawn: baseSpawn,
    processEnv: deps.processEnv ?? process.env,
    now: deps.now ?? Date.now,
    ...bootstrapTarget(deps, consumer),
    windowsWorkbenchHost: deps.windowsWorkbenchHost,
    // Every optional hook accepts `undefined`, and the bootstrap reads each one by that test.
    signal: deps.signal,
    resolveExecutable: deps.resolveExecutable,
    onTerminated: deps.onTerminated,
    onFailure: deps.onDependencyBootstrapFailure,
    sandboxAvailability: deps.sandboxAvailability,
    platform: deps.platform,
    securityLogSink: deps.securityLogSink,
    registry: deps.dependencyRegistry,
  };
}

function forHostShell(outcome: DependencyBootstrapOutcome): boolean {
  return outcome.summary.consumer === "host-shell";
}

// A bootstrap for the steps that did not succeed leaves them without their dependencies. One for the
// run's own shell leaves the steps as they are (#4522): none of them can run here, and the report
// keeps why, while the summary names the install the shell lacks. Steps that share the host's tree
// (#4878) lack what that tree lacks.
function stepsLackDependencies(
  outcome: DependencyBootstrapOutcome,
  deps: Pick<VerificationDeps, "stepsShareHostTree">,
): boolean {
  if (dependenciesReady(outcome)) return false;
  return deps.stepsShareHostTree === true || !forHostShell(outcome);
}

// Every planned step, unexecuted, when the bootstrap left the workspace without its dependencies.
function dependenciesUnavailableResults(
  plan: VerificationPlan,
  outcome: DependencyBootstrapOutcome,
): readonly VerificationResult[] {
  const { state, detail, refusalReason } = outcome.summary;
  if (
    state === "refused" &&
    refusalReason === "install-target-invalid" &&
    detail?.startsWith(ISOLATION_UNAVAILABLE_DENIAL_PREFIX) === true
  ) {
    return plan.steps.map((step) =>
      step.skipReason === undefined ? deniedResult(step, detail) : skippedResult(step),
    );
  }
  return plan.steps.map((step) =>
    skippedResult({
      ...step,
      skipReason: step.skipReason ?? `dependencies unavailable: bootstrap ${outcome.summary.state}`,
    }),
  );
}

// Forwards a non-passing step's redacted output tail to the caller's seam (ADR-0126 D3).
function reportStepOutput(
  deps: VerificationDeps,
  step: VerificationStep,
  run: StepRun,
  result: VerificationResult,
): void {
  if (result.status === "passed" || result.status === "skipped" || run.result === undefined) return;
  deps.onStepOutput?.({
    step: step.kind,
    scriptName: step.scriptName,
    excerpt: outputExcerpt(run.result),
  });
}

function planRefusal(plan: VerificationPlan, deps: VerificationDeps): string | undefined {
  if (plan.workspaceRoot !== deps.workspace.root)
    return "verification plan rejected: workspace root mismatch";
  if (
    deps.windowsWorkbenchHost !== undefined &&
    (!validWorkbenchHost(deps) || !deps.windowsWorkbenchHost())
  ) {
    return "Windows Workbench execution is unavailable or no longer authorized.";
  }
  return undefined;
}

function preExecutionResult(
  step: VerificationStep,
  cancelled: boolean,
  signal: AbortSignal | undefined,
): { readonly result: VerificationResult; readonly cancelled: boolean } | undefined {
  if (!isValidVerificationStep(step)) {
    return {
      result: deniedResult(step, "verification plan rejected: unsupported step shape"),
      cancelled,
    };
  }
  if (cancelled) {
    return { result: cancelledResult(step), cancelled };
  }
  if (step.skipReason !== undefined) {
    return { result: skippedResult(step), cancelled };
  }
  if (signal?.aborted === true) {
    return { result: cancelledResult(step), cancelled: true };
  }
  return undefined;
}

const SCRIPTS_CHANGED_TEXT =
  "the package scripts differ from the ones that were approved; review them and start the check again.";
const SCRIPTS_CHANGED_DURING_TEXT =
  "the package scripts changed while the step ran, so its result is not reported as the approved scripts' outcome; review them and start the check again.";

function unboundReason(bound: Extract<BoundScript, { readonly kind: "refused" }>): string {
  return `${SCRIPTS_UNBOUND_DENIAL_PREFIX}${bound.reason}. ${BOUND_SCRIPT_REFUSAL_TEXT[bound.reason]}`;
}

// Why a script step must not run: its scripts differ from the approved bytes, or the approved bytes
// cannot be run unbound. Undefined when it may run.
function scriptsRefusal(
  step: VerificationStep,
  deps: VerificationDeps,
  bound: BoundScript | undefined,
): string | undefined {
  if (bound?.kind === "refused") {
    return unboundReason(bound);
  }
  // A bound step read the manifest once already; only an unbound one is proved here.
  if (bound?.kind === "changed" || (bound === undefined && !scriptsMatchApproval(step, deps))) {
    return `${SCRIPTS_CHANGED_DENIAL_PREFIX}${SCRIPTS_CHANGED_TEXT}`;
  }
  return undefined;
}

// The closed outcome the activity log records for a script step that was refused before it ran.
function refusalOutcome(bound: BoundScript | undefined): ScriptBindingOutcome {
  return bound?.kind === "refused" ? `refused:${bound.reason}` : "scripts-changed";
}

interface StepHost {
  readonly baseSpawn: SpawnFn;
  readonly monitor: ResourceMonitor;
  deps: VerificationDeps;
}

// The only transition is from the selected supervisor to a private Windows Workbench step.
// Consume the selection once for this plan. No other error, even one with the same errno,
// proves that a command did not start.
function selectWorkbenchHost(host: StepHost, error: unknown, abortReason?: AbortReason): boolean {
  const { deps } = host;
  const fallback = deps.windowsWorkbenchFallback;
  if (
    fallback === undefined ||
    deps.sandboxAvailability === undefined ||
    !(error instanceof WindowsStepUnavailableError) ||
    abortReason !== undefined ||
    deps.signal?.aborted ||
    executionRootBackend(deps) !== "windows-appcontainer"
  )
    return false;
  const next: VerificationDeps = {
    ...deps,
    windowsStepSupervisor: undefined,
    windowsWorkbenchFallback: undefined,
    windowsWorkbenchHost: (): boolean => fallback.admit(error.reason),
    networkEnforcement: "inherit",
    enforcedNetworkAvailable: false,
    sandboxAvailability: { ...deps.sandboxAvailability, windowsAppContainer: false },
  };
  if (!validWorkbenchHost(next) || !fallback.admit(error.reason)) return false;
  host.deps = next;
  fallback.select(error.reason);
  return true;
}

// Resolve the copy once after the dependency install. The folder checks, digest reads and
// actual command must all use that same copy, including for targeted tests and Maven.
function preparedStepDeps(deps: VerificationDeps): VerificationDeps | undefined {
  const copy = deps.stepWorkspace?.();
  const host = deps.windowsWorkbenchHost !== undefined;
  if (copy === undefined) return host ? undefined : deps;
  const fs = deps.stepFs ?? deps.fs ?? nodeWorkspaceFs;
  if (host) {
    // Compare both real paths in the same namespace as the private command.
    const source = fs.realPath(deps.workspace.root);
    const target = fs.realPath(copy.root);
    if (isWithinWorkspace(source, target) || isWithinWorkspace(target, source)) return undefined;
  }
  return {
    ...deps,
    fs,
    workspace: copy,
    stepWorkspace: () => copy,
    ...(host ? { requireApprovedScripts: true } : {}),
  };
}

function stepNetwork(step: VerificationStep, input: VerificationDeps): NetworkResolution {
  return resolveStepNetwork(
    step.limits,
    input.networkEnforcement ?? "enforce-or-fail-closed",
    input.enforcedNetworkAvailable ?? false,
  );
}

function missingStepCopy(step: VerificationStep, input: VerificationDeps): VerificationResult {
  const missing = { kind: "refused", reason: "windows-step-copy-missing" } as const;
  if (isScriptStep(step)) input.onScriptBinding?.(refusalOutcome(missing));
  return deniedResult(step, unboundReason(missing));
}

function refusedStep(
  step: VerificationStep,
  deps: VerificationDeps,
  bound: BoundScript | undefined,
  reason: string,
): VerificationResult {
  if (isScriptStep(step)) deps.onScriptBinding?.(refusalOutcome(bound));
  return deniedResult(step, reason);
}

function mavenAdmission(
  step: VerificationStep,
  deps: VerificationDeps,
): (() => boolean) | undefined {
  if (step.command !== MAVEN_EXECUTABLE || deps.signal?.aborted) return undefined;
  return deps.windowsWorkbenchNarrow;
}

// A Workbench grant refusal cannot select the host. A fresh supervisor gets the
// same private workspace and required grants, without optional toolchain homes.
// No fallback on this attempt, even if its own supervisor cannot be created.
function narrowerWorkbenchStep(
  step: VerificationStep,
  host: StepHost,
  run: StepRun,
  started: number,
): Promise<VerificationResult> | undefined {
  const refusal = run.error;
  if (!(refusal instanceof WindowsStepToolchainError) || run.abortReason !== undefined)
    return undefined;
  const { deps } = host;
  const supervisor = deps.windowsStepSupervisor;
  const admit = mavenAdmission(step, deps);
  if (!supervisor || !admit || executionRootBackend(deps) !== "windows-appcontainer" || !admit())
    return undefined;
  const narrow: VerificationDeps = {
    ...deps,
    windowsStepSupervisor: refusal.narrow(supervisor, admit),
    windowsWorkbenchNarrow: undefined,
    windowsWorkbenchFallback: undefined,
  };
  return executeStep(step, { ...host, deps: narrow }, started + step.limits.wallTimeMs).then(
    (result) => ({ ...result, detail: [refusal.notice, result.detail].filter(Boolean).join("\n") }),
  );
}

// Whether the workspace of the steps is ready; false when the run was cancelled meanwhile.
async function stepWorkspacePrepared(deps: VerificationDeps): Promise<boolean> {
  try {
    await deps.prepareStepWorkspace?.(deps.signal);
  } catch (error) {
    if (deps.signal?.aborted !== true) throw error;
  }
  return deps.signal?.aborted !== true;
}

// One admitted step: bind the approved script bytes where the host runs them itself, refuse a step
// whose scripts are not the approved ones, run it, prove the scripts again once it ended (a nested
// package-manager call may have read a changed file) and report its output.
async function executeStep(
  step: VerificationStep,
  host: StepHost,
  deadline?: number,
): Promise<VerificationResult> {
  const input = host.deps;
  const resolution = stepNetwork(step, input);
  if (resolution.kind === "fail-closed") {
    return deniedResult(
      step,
      `${ISOLATION_UNAVAILABLE_DENIAL_PREFIX}network egress isolation required but no enforcing sandbox backend is available on this host; refusing to execute untrusted code`,
    );
  }
  // Awaited only when a copy has to be made, so every other step keeps its scheduling.
  if (input.prepareStepWorkspace !== undefined && !(await stepWorkspacePrepared(input)))
    return cancelledResult(step);
  return executePreparedStep(step, host, resolution.network, deadline);
}

async function executePreparedStep(
  step: VerificationStep,
  host: StepHost,
  network: NetworkPolicy,
  deadline: number | undefined,
): Promise<VerificationResult> {
  const input = host.deps;
  const deps = preparedStepDeps(input);
  if (deps === undefined) return missingStepCopy(step, input);
  const bound = bindStep(step, deps);
  const refusal = scriptsRefusal(step, deps, bound);
  if (refusal !== undefined) return refusedStep(step, deps, bound, refusal);
  const boundRun = bound?.kind === "bound" ? bound : undefined;
  const { baseSpawn, monitor } = host;
  const started = globalThis.performance.now();
  const run = await runStep(step, deps, baseSpawn, monitor, network, boundRun, deadline);
  const narrowed = narrowerWorkbenchStep(step, host, run, started);
  if (narrowed !== undefined) return narrowed;
  if (selectWorkbenchHost(host, run.error, run.abortReason)) {
    if (input.signal?.aborted) return cancelledResult(step);
    return executeStep(step, host, started + step.limits.wallTimeMs);
  }
  const settled = settleStep(step, deps, run, monitor, boundRun);
  return explainScriptRefusal(settled, step, { ...host, deps }, run, started, network);
}

const SCRIPT_PROBE_TIMEOUT_MS = 30_000;

function runsOnWindowsItself(deps: VerificationDeps): boolean {
  if ((deps.platform ?? process.platform) !== "win32") return false;
  return deps.windowsWorkbenchHost !== undefined || deps.windowsStepSupervisor !== undefined;
}

function startedLauncher(
  step: VerificationStep,
  run: StepRun,
  deps: VerificationDeps,
  recordUnreadable: () => void,
): ScriptLauncher | undefined {
  if (run.result === undefined) return undefined;
  const { root } = deps.workspace;
  const fs = deps.fs ?? nodeWorkspaceFs;
  return silentScriptLauncher(step, run.result, { root, fs, recordUnreadable });
}

// A check that ended silently because Windows refused a script file is still a failed step for every
// authority decision. Only its detail names the cause, so nobody repairs code that is not broken.
async function explainScriptRefusal(
  settled: VerificationResult,
  step: VerificationStep,
  host: StepHost,
  run: StepRun,
  started: number,
  network: NetworkPolicy,
): Promise<VerificationResult> {
  const { deps } = host;
  const record = deps.onWindowsScriptProbe;
  // A caller that does not record the answer is not asked for one, and a container runs no `.cmd`.
  if (record === undefined || !runsOnWindowsItself(deps)) return settled;
  const unreadable = (): void => {
    record("inconclusive", 0);
  };
  const launcher =
    settled.status === "failed" ? startedLauncher(step, run, deps, unreadable) : undefined;
  if (run.result === undefined || launcher === undefined) return settled;
  const probe: VerificationStep = { ...step, command: "npm", args: scriptProbeArgs(launcher) };
  const asked = globalThis.performance.now();
  const deadline = Math.min(started + step.limits.wallTimeMs, asked + SCRIPT_PROBE_TIMEOUT_MS);
  const answer = await runStep(
    probe,
    deps,
    host.baseSpawn,
    host.monitor,
    network,
    undefined,
    deadline,
  );
  const outcome = scriptProbeOutcome(run.result, answer.result);
  record(outcome, Math.round(globalThis.performance.now() - asked));
  return outcome === "refused" ? { ...settled, detail: WINDOWS_SCRIPT_REFUSAL } : settled;
}

function settleStep(
  step: VerificationStep,
  deps: VerificationDeps,
  run: StepRun,
  monitor: ResourceMonitor,
  bound: Extract<BoundScript, { readonly kind: "bound" }> | undefined,
): VerificationResult {
  const unchanged = scriptsMatchApproval(step, deps);
  const hostStep = deps.windowsWorkbenchHost !== undefined;
  const changedText =
    hostStep && run.result === undefined ? SCRIPTS_CHANGED_TEXT : SCRIPTS_CHANGED_DURING_TEXT;
  const result = unchanged
    ? toResult(step, run, deps.workspace.root, monitor.canEnforceProcessTreeMemory(), hostStep)
    : deniedResult(step, `${SCRIPTS_CHANGED_DENIAL_PREFIX}${changedText}`);
  const unstarted =
    hostStep ||
    run.error instanceof WindowsStepUnavailableError ||
    (deps.windowsStepSupervisor !== undefined && run.error instanceof CommandDeniedError);
  if (!unstarted || run.result !== undefined || !unchanged)
    reportRanBinding(step, deps, ranBindingOutcome(unchanged, bound !== undefined));
  reportStepOutput(deps, step, run, result);
  return withCompletedScriptNames(result, bound);
}

function withCompletedScriptNames(
  result: VerificationResult,
  bound: Extract<BoundScript, { readonly kind: "bound" }> | undefined,
): VerificationResult {
  return result.status === "passed" && bound !== undefined
    ? { ...result, completedScriptNames: bound.scriptNames }
    : result;
}

// How a script step that ran was bound: a changed script table overrides how it ran.
function ranBindingOutcome(unchanged: boolean, bound: boolean): ScriptBindingOutcome {
  if (!unchanged) return "scripts-changed";
  return bound ? "bound" : "fenced-windows";
}

// The outcome of a script step that ran; a run without an approval digest has no binding to report.
function reportRanBinding(
  step: VerificationStep,
  deps: VerificationDeps,
  outcome: ScriptBindingOutcome,
): void {
  if (isScriptStep(step) && deps.approvedScriptsDigest !== undefined) {
    deps.onScriptBinding?.(outcome);
  }
}

async function runPlanSteps(
  plan: VerificationPlan,
  host: StepHost,
): Promise<{ readonly results: readonly VerificationResult[]; readonly cancelled: boolean }> {
  const results: VerificationResult[] = [];
  let cancelled = false;
  for (const step of plan.steps) {
    const early = preExecutionResult(step, cancelled, host.deps.signal);
    if (early !== undefined) {
      results.push(early.result);
      cancelled = early.cancelled;
      continue;
    }
    const processTreeMemoryEnforced = host.monitor.canEnforceProcessTreeMemory();
    if (step.limits.maxMemoryBytes !== undefined && !processTreeMemoryEnforced) {
      results.push(
        deniedResult(
          step,
          "memory ceiling requires complete process-tree monitoring on this host; refusing to execute without enforcement",
          false,
        ),
      );
      continue;
    }
    const result = await executeStep(step, host); // NOSONAR typescript:S9382 -- verification steps run one after another by contract.
    results.push(result);
    cancelled ||= result.status === "cancelled";
  }
  return { results, cancelled };
}

// Never infer a host selection from a failed launch, a missing probe or an inherited network.
// The ordinary SDK and editor paths keep the execution-root requirement.
function validWorkbenchHost(deps: VerificationDeps): boolean {
  const availability = deps.sandboxAvailability;
  return (
    (deps.platform ?? process.platform) === "win32" &&
    deps.networkEnforcement === "inherit" &&
    deps.enforcedNetworkAvailable === false &&
    availability?.docker !== undefined &&
    !availability.docker &&
    !availability.podman &&
    availability.windowsAppContainer !== true &&
    deps.windowsStepSupervisor === undefined
  );
}

// A caller that pinned no backends (`keiko verify`, a workflow) gets the host's, without a Docker or
// Podman that is installed and does not answer (#4947).
function servedBackendsFor(deps: VerificationDeps): ReturnType<typeof servedHostBackends> {
  if (deps.sandboxAvailability !== undefined) return undefined;
  return servedHostBackends({
    cwd: deps.workspace.root,
    processEnv: deps.processEnv ?? process.env,
    platform: deps.platform ?? process.platform,
    windowsAppContainer: deps.windowsStepSupervisor !== undefined,
    onTerminated: deps.onTerminated,
  });
}

export function runVerification(
  plan: VerificationPlan,
  deps: VerificationDeps,
): Promise<VerificationReport> {
  // Awaited only when a container engine has to be asked, for the reason the bootstrap gives below.
  const served = servedBackendsFor(deps);
  if (served === undefined) return runVerificationOn(plan, deps);
  return served.then(({ availability: sandboxAvailability, engines }) => {
    for (const { engine, answer } of engines)
      if (answer !== "answered") deps.onContainerEnginePassedOver?.(engine);
    return runVerificationOn(plan, { ...deps, sandboxAvailability });
  });
}

async function runVerificationOn(
  plan: VerificationPlan,
  deps: VerificationDeps,
): Promise<VerificationReport> {
  const now = deps.now ?? Date.now;
  const startedAtMs = now();
  const workspaceRoot = deps.workspace.root;
  const refusal = planRefusal(plan, deps);
  if (refusal !== undefined) {
    const results = plan.steps.map((step) => deniedResult(step, refusal));
    return finishReport(workspaceRoot, results, false, startedAtMs, now);
  }
  const host: StepHost = {
    deps,
    baseSpawn: deps.spawn ?? nodeSpawnFn,
    monitor: deps.monitor ?? nodeResourceMonitor,
  };
  // Awaited only when enabled: the default path keeps the exact scheduling it always had, so a
  // caller that aborts or advances timers right after starting a run sees no extra tick.
  const bootstrap =
    (deps.dependencyBootstrap ?? "off") === "auto" ? await dependenciesFor(plan, host) : undefined;
  if (bootstrap !== undefined && stepsLackDependencies(bootstrap, host.deps)) {
    const results = dependenciesUnavailableResults(plan, bootstrap);
    return finishReport(workspaceRoot, results, false, startedAtMs, now, bootstrap.summary);
  }
  const { results, cancelled } = await runPlanSteps(plan, host);
  return finishReport(workspaceRoot, results, cancelled, startedAtMs, now, bootstrap?.summary);
}
