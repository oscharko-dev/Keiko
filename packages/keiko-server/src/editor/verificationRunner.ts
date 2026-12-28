// Issue #2211 — the editor verification run registry. A bounded, in-memory manager that plans and runs
// `test | targeted-test | typecheck | lint | build` through keiko-verification's
// buildVerificationPlan/planDirectTargetedTests composed with the shared enforce-or-fail-closed
// primitive (verificationExecution.ts), and streams CONTENT-FREE lifecycle events. It structurally
// mirrors CommandRunnerManager (discover/execute/abort/subscribe/inFlightCount, a
// Map<string, InFlightRun> registry, AbortController cancellation) — no second execution pipeline.
//
// Security parity with the command runner: script-backed kinds (test | typecheck | lint | build) run
// arbitrary package.json scripts and require the SAME server-owned workspace-trust decision, defaulting
// fail-closed to `() => false`, exactly as deps.ts's buildCommandRunner wiring does today. targeted-test
// is synthesized and needs no script grant under enforced isolation. A Windows Workbench target
// on the host needs a human grant even in Full access, including after a supervisor non-start.

import type { PairingHold } from "../coding-app-session/pairingHold.js";
import { createHash, randomUUID } from "node:crypto";
import type {
  CodingWorkbenchMode,
  EditorVerificationCatalog,
  EditorVerificationCatalogEntry,
  EditorVerificationEvent,
  EditorVerificationRun,
  EditorVerificationTrustState,
  VerificationKind,
  VerificationPlan,
  VerificationReport,
} from "@oscharko-dev/keiko-contracts";
import { EDITOR_VERIFICATION_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-verification";
import { PUBLIC_NPM_REGISTRY } from "../repository-relay/npmPackageSource.js";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { currentPlatform } from "@oscharko-dev/keiko-sandbox";
import { DEFAULT_RETENTION, type EvidenceStore } from "@oscharko-dev/keiko-evidence";
import {
  buildVerificationPlan,
  DEFAULT_VERIFICATION_LIMITS,
  detectScripts,
  isMavenProject,
  isPythonProject,
  planDirectTargetedTests,
  planMavenSteps,
  planPythonSteps,
  planPackageTargetedTests,
  previewLifecycleScripts,
  resolveStepNetwork,
  resolveVerificationPackage,
  scriptTableDigest,
  UNUSABLE_SCOPE_REGISTRY,
  type ScriptBindingOutcome,
  type VerificationPackage,
  type VerificationStepOutput,
} from "@oscharko-dev/keiko-verification";
import {
  detectWorkspaceAt,
  type WorkspaceFs,
  type WorkspaceInfo,
} from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { resolveTrustBasisFact, trustBasisFactsMatch } from "../workspace-script-trust.js";
import { windowsMavenRepository } from "./windowsStepSupervisor.js";
import {
  appendEditorVerificationRunEvidence,
  buildEditorVerificationInterruptedEvidenceEntry,
  buildEditorVerificationRunEvidenceEntry,
} from "./verification-run-evidence.js";
import {
  executeVerificationEnforced,
  VERIFICATION_NETWORK_ENFORCEMENT,
  type ExecuteVerificationArgs,
  type ExecuteVerificationResult,
  type NetworkIsolationProbe,
  type TimedNetworkIsolationProbe,
} from "./verificationExecution.js";
import {
  VERIFICATION_DEPENDENCY_CONSUMERS,
  VERIFICATION_DEPENDENCY_REFUSAL_REASONS,
} from "@oscharko-dev/keiko-contracts/runtime/verification";
import {
  VERIFICATION_COMPLETION_FIELD_CONTRACTS,
  VERIFICATION_DEPENDENCY_STATE_VALUES,
  VERIFICATION_STATUS_VALUES,
  verificationCompletionLogFields,
} from "./verificationExecutionLog.js";
import {
  PackageSelectionRequiredError,
  UnguardedCheckChoiceError,
  VerificationPlanChangedError,
  VerificationRunnerError,
  WorkspaceTrustRequiredError,
  type VerificationRunnerErrorCode,
  type ScriptTrustRefusal,
} from "./verificationRunnerErrors.js";
import type { Project, UiStore } from "../store/index.js";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import type { ServerLogSink } from "../observability/index.js";
import {
  describeError,
  emitServerDiagnostic,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { evidenceRetentionObserver } from "../evidence-retention-log.js";
import { processServerLogSink } from "../process-log-sink.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  CodingRunnerAdmission,
  type ReleaseRunnerAdmission,
} from "../coding-runtime/codingRunnerAdmission.js";
import {
  abortRunnerExecution,
  createRunnerEventSubscriptions,
  type CancellableRunnerExecution,
} from "../runtime/runner-lifecycle.js";

const DEFAULT_MAX_CONCURRENT_RUNS = 4;
const CATALOG_KINDS: readonly VerificationKind[] = [
  "typecheck",
  "lint",
  "test",
  "build",
  "targeted-test",
];

const EDITOR_VERIFICATION_EXECUTE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.execute",
  category: "process",
  owner: "keiko-server",
  emitter: "editor.verificationRunner.VerificationRunnerManagerImpl",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["selected", "completed", "refused"],
    },
    runnerId: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["vitest", "jest", "mocha", "node-test", "maven", "pytest", "unknown"],
    },
    stepCount: { type: "integer", dataClass: "count", required: false },
    metadataOnly: { type: "boolean", dataClass: "closed-enum", required: false },
    targetedProjectCount: { type: "integer", dataClass: "count", required: false },
    nestedProjectCount: { type: "integer", dataClass: "count", required: false },
    targetedProjectRootSha256: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    targetedProjectRefused: { type: "boolean", dataClass: "closed-enum", required: false },
    trustBasis: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "own-root",
        "repository",
        "worktree-human-grant",
        "run-manifest",
        "autonomous-envelope",
      ],
    },
    // The package.json digest an `autonomous-envelope` admission was bound to (absent when the
    // workspace has no root manifest). Only that basis records it: it is the fact the admission
    // answers for, and a manifest changed afterwards is a different digest on the next run's line.
    trustManifestDigest: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    verificationStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: VERIFICATION_STATUS_VALUES,
    },
    passedCount: { type: "integer", dataClass: "count", required: false },
    failedCount: { type: "integer", dataClass: "count", required: false },
    skippedCount: { type: "integer", dataClass: "count", required: false },
    deniedCount: { type: "integer", dataClass: "count", required: false },
    timedOutCount: { type: "integer", dataClass: "count", required: false },
    cancelledCount: { type: "integer", dataClass: "count", required: false },
    resourceExceededCount: { type: "integer", dataClass: "count", required: false },
    // The completion line's wall-time attribution and isolation evidence (F14, #3873), declared and
    // explained next to the code that projects it: verificationExecutionLog.ts.
    ...VERIFICATION_COMPLETION_FIELD_CONTRACTS,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "PROJECT_NOT_FOUND",
        "WORKSPACE_TRUST_REQUIRED",
        "NO_RUNNABLE_STEPS",
        "RUN_LIMIT_EXCEEDED",
        "RUN_NOT_FOUND",
        "BAD_REQUEST",
        "PAYLOAD_TOO_LARGE",
        "VERIFICATION_RUNNER_UNAVAILABLE",
        "EVIDENCE_WRITE_FAILED",
        "INTERNAL",
      ],
    },
    trustRefusal: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "root-not-trusted",
        "repository-not-trusted",
        "worktree-manifest-drift",
        "decision-failed",
      ],
    },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  diagnosticWhen: [
    { field: "verificationStatus", values: ["failed", "timed-out", "resource-exceeded"] },
  ],
  analyzerProjection: "timeline",
  failureClasses: ["verification-runner-refusal", "verification-runner-failure"],
  proofIds: ["editor.verification.execute.emitted-line"],
  releaseImpact: "patch",
});

const EDITOR_VERIFICATION_DEPENDENCIES_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.dependencies",
  category: "process",
  owner: "keiko-server",
  emitter: "editor.verificationRunner.recordDependencyBootstrap",
  fields: {
    completionReceipt: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["missing", "changed", "current"],
    },
    completionRecorded: { type: "boolean", dataClass: "closed-enum", required: false },
    // An install over an existing tree: whether npm's record of the sources was still true.
    recordKept: { type: "boolean", dataClass: "closed-enum", required: false },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: VERIFICATION_DEPENDENCY_STATE_VALUES,
    },
    lockfile: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["present", "created", "absent"],
    },
    exitCode: { type: "integer", dataClass: "count", required: false },
    durationMs: { type: "integer", dataClass: "duration", required: true },
    egressAllowed: { type: "integer", dataClass: "count", required: false },
    egressRefused: { type: "integer", dataClass: "count", required: false },
    // Which closed refusal applied, so a refused bootstrap names its cause (#3897).
    refusalReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: VERIFICATION_DEPENDENCY_REFUSAL_REASONS,
    },
    // Who the tree was installed for (#4522): `host-shell` is the host's own tree, which the native
    // runtime's shell and Seatbelt steps share (#4878). Absent is the governed verifier's own steps
    // in their execution root, as on every line before it.
    consumer: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: VERIFICATION_DEPENDENCY_CONSUMERS,
    },
    // Which registry the install was handed (#4877): npm's public default, the one the person's or
    // administrator's npm configuration names, or a configured one it could not use. Never its URL.
    registrySource: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["default", "configured", "unusable"],
    },
    // Whether the install reached a registry through Keiko's forward proxy.
    registryProxied: { type: "boolean", dataClass: "closed-enum", required: false },
    // How many package scopes the configuration names a registry for, and how many of these the
    // install cannot use (#4885). Never a scope's name.
    registryScopeCount: { type: "integer", dataClass: "count", required: false },
    registryUnusableScopeCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "state", values: ["failed", "timed-out", "cancelled"] }],
  analyzerProjection: "process-lifecycle",
  failureClasses: ["verification-dependency-bootstrap"],
  proofIds: ["editor.verification.dependencies.emitted-line"],
  releaseImpact: "patch",
});

// How one script step was bound to the approved package scripts (keiko-verification's
// ScriptBindingOutcome), declared as literals because the registry reads them from this file;
// `recordScriptBindings` passes a ScriptBindingOutcome, so an outcome this list lacks fails to compile.
export const SCRIPT_BINDING_VALUES = [
  "bound",
  "fenced-windows",
  "scripts-changed",
  "refused:script-shell-configured",
  "refused:ignore-scripts-configured",
  "refused:package-manager-configuration",
  "refused:lifecycle-order-unknown",
  "refused:package-config-unsupported",
  "refused:script-not-runnable",
  "refused:yarn-pnp-unsupported",
  "refused:approval-missing",
  "refused:windows-step-copy-missing",
] as const satisfies readonly ScriptBindingOutcome[];

// One line per script step of a finished run: whether Keiko ran the approved bytes itself (`bound`),
// the package manager ran against the private Windows step copy under the digest fence
// (`fenced-windows`), the scripts differed from the approval (`scripts-changed`), or the approved
// bytes could not be run unbound (`refused:<closed reason>`). Never a script, a name or a path.
const EDITOR_VERIFICATION_SCRIPT_BINDING_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.script-binding",
  category: "process",
  owner: "keiko-server",
  emitter: "editor.verificationRunner.recordScriptBindings",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: SCRIPT_BINDING_VALUES,
    },
    // The 0-based ordinal of the script step among the run's script steps (not the plan step index).
    scriptStepOrdinal: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  diagnosticWhen: [
    {
      field: "outcome",
      values: [
        "scripts-changed",
        "refused:script-shell-configured",
        "refused:ignore-scripts-configured",
        "refused:package-manager-configuration",
        "refused:lifecycle-order-unknown",
        "refused:package-config-unsupported",
        "refused:script-not-runnable",
        "refused:yarn-pnp-unsupported",
        "refused:approval-missing",
        "refused:windows-step-copy-missing",
      ],
    },
  ],
  analyzerProjection: "timeline",
  failureClasses: ["verification-runner-refusal"],
  proofIds: ["editor.verification.script-binding.emitted-line"],
  releaseImpact: "patch",
});

function verificationActivityErrorKind(code: VerificationRunnerErrorCode): ActivityLogErrorKind {
  if (code === "WORKSPACE_TRUST_REQUIRED") return "authority-denied";
  if (code === "RUN_LIMIT_EXCEEDED") return "rate-limited";
  if (code === "VERIFICATION_RUNNER_UNAVAILABLE") return "unavailable";
  if (code === "EVIDENCE_WRITE_FAILED") return "durability-failed";
  if (code === "PROJECT_NOT_FOUND" || code === "RUN_NOT_FOUND") return "unavailable";
  if (code === "NO_RUNNABLE_STEPS" || code === "BAD_REQUEST" || code === "PAYLOAD_TOO_LARGE") {
    return "invalid-request";
  }
  return "internal";
}

function isScriptBackedKind(kind: VerificationKind): boolean {
  return kind !== "targeted-test";
}

// A step that would execute repository-authored package scripts: a script-backed kind the planner did
// not pre-mark as skipped (no such script, or a package this verifier cannot install for).
function runsPackageScript(step: VerificationPlan["steps"][number]): boolean {
  return isScriptBackedKind(step.kind) && step.skipReason === undefined;
}

// Whether the step can execute on a host whose isolation verdict is `isolationAvailable` (#4519).
// Unknown (no probe taken before trust) counts as able, so trust is asked exactly as before.
function stepRunsHere(
  step: VerificationPlan["steps"][number],
  isolationAvailable: boolean | undefined,
): boolean {
  if (isolationAvailable === undefined) return true;
  return (
    resolveStepNetwork(step.limits, VERIFICATION_NETWORK_ENFORCEMENT, isolationAvailable).kind ===
    "run"
  );
}

// Only the Workbench tool facade mints this option. An eligible run can execute scripts even
// when the isolation probe found no backend, so it always needs the ordinary trust decision.
function workbenchAdmission(input: VerificationRunInput): (() => boolean) | undefined {
  if (
    input.windowsWorkbenchHost !== true ||
    !input.codingRunId?.trim() ||
    currentPlatform() !== "win32"
  )
    return undefined;
  return input.beforeEffect;
}

function trustIsolation(
  input: VerificationRunInput,
  isolation?: TimedNetworkIsolationProbe,
): boolean | undefined {
  return workbenchAdmission(input) === undefined ? isolation?.probe.available : undefined;
}

// ─── Public types ─────────────────────────────────────────────────────────────────

export interface VerificationRunInput {
  readonly projectId: string;
  readonly kinds: readonly VerificationKind[];
  readonly targetPath?: string | undefined;
  readonly requestId?: string | undefined;
  // Server-minted request correlation. Never accepted from the parsed client payload.
  readonly correlationId?: string | undefined;
  // Server-owned Coding run identity and authority checked after any admission wait.
  readonly codingRunId?: string | undefined;
  readonly beforeEffect?: (() => boolean) | undefined;
  readonly windowsWorkbenchHost?: boolean | undefined;
  readonly onWindowsWorkbenchHost?: (() => void) | undefined;
  readonly onPlanStart?: ExecuteVerificationArgs["onPlanStart"];
  // Server-owned: handed the outcome of a run that ended in a report and still throws, because a
  // step waits for the person or the evidence could not be written. What ran red is real either way.
  readonly onWithheldReport?: ((outcome: VerificationRunOutcome) => void) | undefined;
  // Server-owned: the native coding runtime's platform when it shares the workspace's dependencies.
  readonly sharedHostPlatform?: ExecuteVerificationArgs["sharedHostPlatform"];
  // Workspace-relative folder of the nested package to verify (a monorepo member whose package.json
  // is not the workspace root's). Absent: the nearest package above `targetPath`, else a bounded
  // search of the workspace. Only the governed coding tool supplies it, after its own path checks.
  readonly packageDir?: string | undefined;
  // Server-owned: the coding run's effective autonomy mode. `autonomous-delivery` admits the run's
  // own package scripts under its validated Authority Envelope (`autonomous-envelope`); the two
  // narrower modes, and every caller that supplies none, keep the operator's explicit decision.
  // Never accepted from a parsed client payload.
  readonly autonomyMode?: CodingWorkbenchMode | undefined;
  // Server-owned: the digest of the plan the person approved. The plan built for the effect itself
  // (after any trust wait, so on every retry) must digest to it, or the run refuses before any step
  // starts. Never accepted from a parsed client payload.
  readonly expectedPlanDigest?: string | undefined;
}

export interface VerificationRunStart {
  readonly runId: string;
  readonly run: EditorVerificationRun;
}

/**
 * What the agent path hands back: the persisted, body-free report plus the orchestrator's redacted
 * output tails of the steps that did not pass (ADR-0126 D3). The tails travel only in memory to the
 * governed verification tool, which forwards them to the coding model; they are never persisted
 * and never logged (Coding Workbench run 15, 2026-09-10: without them the model saw "build failed;
 * 0 structured failure locations" seven times and could not repair anything).
 */
export interface VerificationRunOutcome {
  readonly report: VerificationReport;
  readonly failureOutput: readonly VerificationStepOutput[];
  /** The package the run resolved to and ran in, "." for the project root. */
  readonly packageDir?: string;
}

// At most this many step outputs are retained per run — one per planned step plus the bootstrap.
const MAX_FAILURE_OUTPUTS = 8;

export type EditorVerificationCatalogDiscovery = Omit<EditorVerificationCatalog, "workspaceTrust">;

export type VerificationRunnerEventEmitter = (event: EditorVerificationEvent) => void;
export type VerificationRunnerWorkspaceTrustDecider = (
  projectId: string,
  workspace: WorkspaceInfo,
) => boolean;
export type VerificationExecutePort = (
  args: ExecuteVerificationArgs,
) => Promise<ExecuteVerificationResult>;

export interface VerificationRunnerManager {
  readonly discover: (projectId: string) => EditorVerificationCatalogDiscovery;
  readonly execute: (input: VerificationRunInput) => VerificationRunStart;
  // Issue #2214 — synchronous, single-shot run for the agent verification route. Reuses the SAME
  // workspace resolution, plan building (incl. the workspace-trust gate), and enforce-or-fail-closed
  // execution as `execute`, but resolves to the final report instead of streaming events. `signal`
  // (the agent's tool-call signal) aborts the underlying run for early cancellation.
  readonly runToReport: (
    input: VerificationRunInput,
    signal: AbortSignal,
  ) => Promise<VerificationRunOutcome>;
  readonly abort: (runId: string) => boolean;
  /**
   * The runner's OWN package-script trust decision for a project, as a pure query: it resolves the
   * workspace and applies `decideScriptTrust`, and it neither executes a step nor writes an
   * activity line. A caller that has just been refused `WORKSPACE_TRUST_REQUIRED` polls this to
   * learn when the operator's decision has landed; re-deriving the ADR-0147 D3 rule at that call
   * site would be a second implementation of the one rule this method exists to keep single.
   *
   * A workspace that cannot be resolved at all is `undefined` — not `false`: "no decision" and
   * "decided against" are different answers, and a caller waiting for a human must not read an
   * unreadable workspace as a pending decision that could still arrive.
   */
  readonly scriptTrustFor: (
    projectId: string,
    autonomyMode?: CodingWorkbenchMode,
    purpose?: "host",
  ) => ScriptTrustDecision | undefined;
  /**
   * The command lines a governed verification would run, planned from the project exactly as
   * `execute` plans them, as a strictly side-effect-free read: no trust decision, no isolation
   * probe, no spawn, no evidence and no log line. It exists so the approval card can show the
   * person what Approve runs. A workspace that cannot be resolved throws the runner's own `PROJECT_NOT_FOUND`
   * (the caller owns the one log line); a refused package folder answers `unresolved`.
   */
  readonly previewCommands: (input: VerificationPreviewInput) => VerificationCommandPreview;
  readonly subscribe: (listener: VerificationRunnerEventEmitter) => () => void;
  readonly inFlightCount: () => number;
}

export interface VerificationPreviewInput {
  readonly projectId: string;
  readonly kinds: readonly VerificationKind[];
  readonly packageDir?: string | undefined;
  readonly targetPath?: string | undefined;
}

export interface VerificationPreviewStep {
  readonly command: string;
  readonly args: readonly string[];
  /** Workspace-relative folder of a nested package; absent for the workspace root. */
  readonly cwd?: string | undefined;
  /** The package script behind the step and its body, so the person sees what `npm run x` runs. */
  readonly scriptName?: string | undefined;
  readonly scriptBody?: string | undefined;
  /**
   * The digest of EVERY script of the step's package: npm runs the script's pre and post
   * lifecycle scripts and any script the body calls, none of which the body above shows.
   */
  readonly scriptsDigest?: string | undefined;
  /**
   * The pre and post scripts the package manager would run around `scriptBody`, decided by the same
   * rule that binds the run. `known: false` means they could not be determined (the step would be
   * refused), so a card must say it shows the main script only. Display only: not part of the plan
   * digest, which already binds the whole script table through `scriptsDigest`.
   */
  readonly lifecycle?:
    | {
        readonly known: true;
        readonly pre?: string | undefined;
        readonly post?: string | undefined;
      }
    | { readonly known: false }
    | undefined;
}

/**
 * The digest of what a plan runs: command, arguments, folder, script body and the digest of the
 * package's whole script table of every step, in order. The approval card's preview and the run's
 * own plan both digest through here.
 */
export function verificationPlanDigest(steps: readonly VerificationPreviewStep[]): string {
  const canonical = steps.map((step) => [
    step.command,
    [...step.args],
    step.cwd ?? null,
    step.scriptBody ?? null,
    step.scriptsDigest ?? null,
  ]);
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

// The script table digest each built plan was approved on, read from the bytes of that very plan.
// The effect carries it to the orchestrator, which re-proves it on the workspace the step runs in,
// after the exclusive queue and the dependency bootstrap, immediately before each script step.
/**
 * A plan together with the digest of the package scripts it was built on (undefined for a plan with
 * no package script, such as Maven's). The digest travels ON the plan, so a plan rebuilt without it
 * does not compile, and the effect refuses a script step that arrives without one.
 */
export interface ApprovedVerificationPlan extends VerificationPlan {
  readonly approvedScriptsDigest: string | undefined;
}

function scriptsBinding(plan: ApprovedVerificationPlan): {
  readonly approvedScriptsDigest?: string;
} {
  return plan.approvedScriptsDigest === undefined
    ? {}
    : { approvedScriptsDigest: plan.approvedScriptsDigest };
}

/** The runnable steps of a plan as the approval preview and the effect's own check both see them. */
function previewStepsOf(
  all: VerificationPlan["steps"],
  scripts: Readonly<Record<string, string>>,
  lifecycleOf?: (step: VerificationPlan["steps"][number]) => VerificationPreviewStep["lifecycle"],
): readonly VerificationPreviewStep[] {
  const scriptsDigest = scriptTableDigest(scripts);
  return all
    .filter((step) => step.skipReason === undefined)
    .map((step) => ({
      command: step.command,
      args: step.args,
      ...(step.cwd === undefined ? {} : { cwd: step.cwd }),
      ...(step.scriptName === undefined || scripts[step.scriptName] === undefined
        ? {}
        : {
            scriptName: step.scriptName,
            scriptBody: scripts[step.scriptName],
            scriptsDigest,
            ...(lifecycleOf === undefined ? {} : { lifecycle: lifecycleOf(step) }),
          }),
    }));
}

/** The lifecycle scripts the run would execute around a step, by the rule that binds the run. */
function lifecycleOfStep(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  step: VerificationPlan["steps"][number],
): VerificationPreviewStep["lifecycle"] {
  const found = previewLifecycleScripts({ step, workspace, fs });
  return found.kind === "known"
    ? { known: true, pre: found.pre, post: found.post }
    : { known: false };
}

/**
 * `probeFailures` counts package folders the planning could not read; the preview itself writes no
 * log line, so its caller reports the count. `host-dependent` is a Maven project: whether Maven
 * runs depends on the isolation backend of this computer, which only a spawning probe can tell.
 */
export type VerificationCommandPreview =
  | {
      readonly kind: "steps";
      readonly steps: readonly VerificationPreviewStep[];
      readonly probeFailures: number;
    }
  | { readonly kind: "package-selection-required"; readonly probeFailures: number }
  | { readonly kind: "host-dependent"; readonly probeFailures: number }
  | { readonly kind: "unresolved"; readonly probeFailures: number };

export interface VerificationRunnerManagerOptions {
  readonly store: UiStore;
  /**
   * The npm registry the dependency install reads from, decided for each run (#4877); npm's
   * public registry when absent.
   */
  readonly dependencyRegistry?: (() => ExecuteVerificationArgs["dependencyRegistry"]) | undefined;
  /** How a Python check reaches its packages, decided for each run (#4931). */
  readonly pythonSource?: (() => ExecuteVerificationArgs["pythonSource"]) | undefined;
  readonly fs?: WorkspaceFs | undefined;
  /** Held while a check runs on the host, unconfined, so that no new browser is paired then. */
  readonly pairingHold?: Pick<PairingHold, "hold" | "release"> | undefined;
  readonly isWorkspaceTrustedForPackageScripts?:
    VerificationRunnerWorkspaceTrustDecider | undefined;
  // ADR-0147 D3 — the managed worktree root's OWN explicit human grant, asked only once the
  // repository's standing grant stops covering the worktree (its `package.json` rewritten by the
  // governed run, or no repository grant at all). Defaults fail closed, so a composition that wires
  // no decider can never admit a drifted worktree.
  readonly isWorktreeTrustedByHumanGrant?: ((canonicalRoot: string) => boolean) | undefined;
  /**
   * ADR-0147 D3, autonomous-delivery amendment: whether the managed worktree's current manifest is
   * exactly the one a governed effect of its live autonomous run left behind
   * (`WorkspaceScriptTrustService.holdsRunAdmissionForRoot`). Asked only after the repository's
   * grant stopped covering the worktree and no explicit worktree grant exists.
   */
  readonly isWorktreeManifestRunAdmitted?: ((canonicalRoot: string) => boolean) | undefined;
  readonly now?: (() => number) | undefined;
  // Injectable execution port; tests supply a deterministic report/probe without spawning.
  readonly execute?: VerificationExecutePort | undefined;
  // #4519: the isolation probe an agent run takes BEFORE it asks for package-script trust. A host
  // that can isolate no script step has nothing to allow, so the run asks for no decision and runs
  // under that very verdict, its steps refused as isolation unavailable. Absent, trust is asked
  // first and the execution probes for itself, as before.
  readonly probeIsolation?:
    | ((
        cwd: string,
        correlationId: string | undefined,
        sharedHost: VerificationRunInput["sharedHostPlatform"],
      ) => Promise<TimedNetworkIsolationProbe>)
    | undefined;
  // #4492: the person's Maven repository a Maven step on the Windows step backend reads offline;
  // defaults to `%USERPROFILE%\.m2\repository` when it is a real folder.
  readonly windowsMavenRepository?: (() => string | undefined) | undefined;
  readonly maxConcurrentRuns?: number | undefined;
  // Issue #2211 fix-up (Epic #2092): the audit-evidence trail, mirroring buildCommandRunner's
  // store/evidence/live-redactor construction pattern. Optional (like CommandRunnerManagerOptions)
  // so unit tests may omit it; production wiring (deps.ts) always supplies both.
  readonly evidenceStore?: EvidenceStore | undefined;
  readonly redactor?: ((input: string) => string) | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly resolveWorkspaceRootAccess?: VerificationWorkspaceRootAccessResolver | undefined;
}

// The resolver carries the run's own correlation id so ITS refusal line (`workspace.root.denied`,
// emitted inside the production resolver) joins the run that asked for it. Without the second
// argument every denial that refused a verification landed under UNKNOWN_CORRELATION_ID and
// `keiko support analyze --correlation-id <run>` showed the refusal nowhere (PR #3381 review). The
// parameter is optional, so a one-argument resolver (every existing test fake) is still a valid
// substitute.
export type VerificationWorkspaceRootAccessResolver = (
  requestedRoot: string,
  correlationId?: string,
) => WorkspaceRootAccess | undefined;

// ─── Project resolution (private per-module copy, established convention — command-runner.ts:94) ──

function projectFor(store: UiStore, projectId: string): Project | undefined {
  for (const project of store.listProjects()) {
    if (project.path === projectId) return project;
  }
  return undefined;
}

function targetedProjectSelectionFields(plan: VerificationPlan): {
  readonly targetedProjectCount: number;
  readonly nestedProjectCount: number;
  readonly targetedProjectRootSha256?: string;
} {
  const roots = new Set(
    plan.steps
      .filter((step) => step.kind === "targeted-test")
      .map((step) =>
        step.command === "npx" && step.args[2] === "--root" ? (step.args[3] ?? "") : "",
      ),
  );
  return {
    targetedProjectCount: roots.size,
    nestedProjectCount: [...roots].filter((root) => root !== "").length,
    ...(roots.size === 0
      ? {}
      : {
          targetedProjectRootSha256: createHash("sha256")
            .update(JSON.stringify([...roots].sort(compareStrings)))
            .digest("hex"),
        }),
  };
}

// ─── Manager ─────────────────────────────────────────────────────────────────────

function anyStepRan(report: VerificationReport): boolean {
  return report.results.some((step) => step.status !== "denied" && step.status !== "skipped");
}

/** What only the person can decide before this check is worth another attempt. */
function heldForPerson(
  { pendingTrust }: InFlightRun,
  { heldUnguarded, report }: ExecuteVerificationResult,
): VerificationRunnerError | undefined {
  if (pendingTrust !== undefined) return pendingTrust;
  return heldUnguarded === undefined
    ? undefined
    : new UnguardedCheckChoiceError(heldUnguarded, anyStepRan(report));
}

interface InFlightRun extends CancellableRunnerExecution {
  readonly correlationId: string;
  terminalEmitted: boolean;
  // Wait only on a first host admission. A revoked grant must never replay a started step.
  pendingTrust?: WorkspaceTrustRequiredError;
  // Which registry the run's dependency install was handed (#4877), for its dependencies line.
  registry?: DependencyRegistryEvidence;
}

interface DependencyRegistryEvidence {
  readonly registrySource: "default" | "configured" | "unusable";
  readonly registryProxied: boolean;
  readonly registryScopeCount?: number;
  readonly registryUnusableScopeCount?: number;
}

// The registry's kind, never its address: npm's public default, the person's or administrator's
// configured registry, or a configured one the install cannot use; and whether its tunnels open
// through Keiko's forward proxy.
function dependencyRegistryEvidence(
  registry: ExecuteVerificationArgs["dependencyRegistry"],
): DependencyRegistryEvidence {
  if (registry === undefined) return { registrySource: "default", registryProxied: false };
  if (registry === "unusable") return { registrySource: "unusable", registryProxied: false };
  const { scopes = [] } = registry;
  const unusable = scopes.filter(({ url }) => url === UNUSABLE_SCOPE_REGISTRY).length;
  return {
    registrySource: registry.url === PUBLIC_NPM_REGISTRY ? "default" : "configured",
    registryProxied: [registry, ...scopes].some(({ upstreamProxy }) => upstreamProxy !== undefined),
    ...(scopes.length === 0
      ? {}
      : { registryScopeCount: scopes.length, registryUnusableScopeCount: unusable }),
  };
}

interface ResolvedVerificationWorkspace {
  readonly access: WorkspaceRootAccess;
  readonly workspace: WorkspaceInfo;
  // The project whose standing script trust governs this workspace, and that project's own
  // workspace facts: the project itself, or for a managed task worktree the repository it was bound
  // from (the trust decider checks the workspace root against the project root, so a worktree's
  // facts would never match its repository's grant).
  readonly trustProjectId: string;
  readonly trustWorkspace: WorkspaceInfo;
  // The repository a managed worktree must STILL match is read from `access` on every ask
  // (`decideScriptTrust`), never as a boolean taken once at resolution time: the grant is bound to
  // exact manifest bytes (ADR-0147 D3), so a comparison reused at the effect boundary would accept a
  // `package.json` replaced between the two checks and spawn a script no human approved (P1,
  // PR #3381 review).
}

// What the run's lines name as its runner: the workspace's test framework, Maven (#4492) or pytest.
interface VerificationRunner {
  readonly testFramework: WorkspaceInfo["testFramework"] | "maven" | "pytest";
}

const MAVEN_RUNNER: VerificationRunner = Object.freeze({ testFramework: "maven" });
const PYTHON_RUNNER: VerificationRunner = Object.freeze({ testFramework: "pytest" });
// A project outside npm whose tests the verifier plans itself.
type ForeignProject = "maven" | "python";

function runnerOf(foreign: ForeignProject | undefined): VerificationRunner | undefined {
  if (foreign === undefined) return undefined;
  return foreign === "maven" ? MAVEN_RUNNER : PYTHON_RUNNER;
}

interface PreparedVerificationRun {
  readonly resolved: ResolvedVerificationWorkspace;
  readonly plan: ApprovedVerificationPlan;
  // The runner the run reports: the nested package's test framework when it has one.
  readonly runnerWorkspace: VerificationRunner;
  // The probe the script-trust decision was made on, when one was taken before it (#4519).
  readonly isolation?: TimedNetworkIsolationProbe | undefined;
}

interface AgentExecution {
  readonly execution: ExecuteVerificationResult;
  readonly failureOutput: readonly VerificationStepOutput[];
}

function verificationAdmissionCancelled(): DOMException {
  return new DOMException("Verification cancelled before execution.", "AbortError");
}

function verificationRunLimitExceeded(): VerificationRunnerError {
  return new VerificationRunnerError("RUN_LIMIT_EXCEEDED", "Too many in-flight verification runs.");
}

function assertCodingRunCanVerify(input: VerificationRunInput, signal: AbortSignal): void {
  if (signal.aborted || (input.beforeEffect !== undefined && !input.beforeEffect())) {
    throw verificationAdmissionCancelled();
  }
}

function agentRunEntry(
  input: VerificationRunInput,
  runId: string,
  controller: AbortController,
): InFlightRun {
  return {
    controller,
    correlationId: input.correlationId ?? input.codingRunId ?? runId,
    cancelledByUser: false,
    terminalEmitted: false,
  };
}

class VerificationRunnerManagerImpl implements VerificationRunnerManager {
  private readonly store: UiStore;
  private readonly fs: WorkspaceFs;
  private readonly isTrusted: VerificationRunnerWorkspaceTrustDecider;
  private readonly pairingHold: VerificationRunnerManagerOptions["pairingHold"];
  private readonly worktreeHumanGrant: (canonicalRoot: string) => boolean;
  private readonly runAdmittedManifest: (canonicalRoot: string) => boolean;
  private readonly now: () => number;
  private readonly executePort: VerificationExecutePort;
  private readonly probeIsolation: VerificationRunnerManagerOptions["probeIsolation"];
  private readonly mavenRepository: VerificationRunnerManagerOptions["windowsMavenRepository"];
  private readonly admission: CodingRunnerAdmission;
  private readonly evidenceStore: EvidenceStore | undefined;
  private readonly redactor: (input: string) => string;
  private readonly diagnostics: ServerDiagnosticSink | undefined;
  private readonly activityLog: ServerLogSink;
  private readonly rootAccessResolver: VerificationWorkspaceRootAccessResolver | undefined;
  private readonly dependencyRegistry: VerificationRunnerManagerOptions["dependencyRegistry"];
  private readonly pythonSource: VerificationRunnerManagerOptions["pythonSource"];
  private readonly runs = new Map<string, InFlightRun>();
  private readonly subscriptions = createRunnerEventSubscriptions<EditorVerificationEvent>();

  public constructor(opts: VerificationRunnerManagerOptions) {
    this.store = opts.store;
    this.dependencyRegistry = opts.dependencyRegistry;
    this.pythonSource = opts.pythonSource;
    this.fs = opts.fs ?? nodeWorkspaceFs;
    this.pairingHold = opts.pairingHold;
    this.isTrusted = opts.isWorkspaceTrustedForPackageScripts ?? ((): boolean => false);
    this.worktreeHumanGrant = opts.isWorktreeTrustedByHumanGrant ?? ((): boolean => false);
    this.runAdmittedManifest = opts.isWorktreeManifestRunAdmitted ?? ((): boolean => false);
    this.now = opts.now ?? Date.now;
    this.executePort = opts.execute ?? executeVerificationEnforced;
    this.probeIsolation = opts.probeIsolation;
    this.mavenRepository = opts.windowsMavenRepository;
    this.evidenceStore = opts.evidenceStore;
    this.redactor = opts.redactor ?? ((input: string): string => input);
    this.diagnostics = opts.diagnostics;
    this.activityLog = opts.activityLog ?? processServerLogSink();
    this.admission = new CodingRunnerAdmission({
      runner: "verification",
      maxConcurrent: opts.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS,
      maxConcurrentPerRun: 1,
      activityLog: this.activityLog,
    });
    this.rootAccessResolver = opts.resolveWorkspaceRootAccess;
  }

  public readonly inFlightCount = (): number => this.runs.size;

  public readonly subscribe = this.subscriptions.subscribe;

  public readonly abort = (runId: string): boolean => abortRunnerExecution(this.runs.get(runId));

  public readonly discover = (projectId: string): EditorVerificationCatalogDiscovery => {
    const resolved = this.resolveWorkspace(projectId);
    const { workspace } = resolved;
    const catalog = detectScripts(workspace, resolved.access.fs);
    const trusted = this.trustedForScripts(resolved);
    const runnable = isRunnableTestFramework(workspace);
    return {
      schemaVersion: EDITOR_VERIFICATION_SCHEMA_VERSION,
      projectId,
      kinds: CATALOG_KINDS.map((kind) => catalogEntry(kind, catalog.mapping, trusted, runnable)),
    };
  };

  public readonly execute = (input: VerificationRunInput): VerificationRunStart => {
    const { resolved, plan, runnerWorkspace } = this.prepare(input);
    const release = this.requireImmediateAdmission(runnerWorkspace, input.correlationId);
    const runId = randomUUID();
    const controller = new AbortController();
    this.runs.set(runId, {
      controller,
      correlationId: input.correlationId ?? runId,
      cancelledByUser: false,
      terminalEmitted: false,
    });
    const run: EditorVerificationRun = {
      runId,
      projectId: input.projectId,
      kinds: [...input.kinds],
      ...(input.targetPath === undefined ? {} : { targetPath: input.targetPath }),
      state: "running",
      startedAtMs: this.now(),
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    };
    void this.runPlan(run, resolved, plan, release);
    return { runId, run };
  };

  // Issue #2214/#2215 fix-up — an agent-triggered run is registered in and accounted against the SAME
  // `this.runs` registry as a human-triggered one (shared concurrency fairness, already true before
  // this fix), and now ALSO emits the identical lifecycle events `execute`/`runPlan` emit for every
  // subscriber (the status bar, the problems panel, and any other human-facing SSE client). This makes
  // an in-flight agent run observable and its `runId` cancellable via the existing
  // `DELETE /runs/:runId` endpoint (which already operates on this same registry) — closing the
  // "invisible, uncancellable" gap without introducing a second execution or registry pipeline.
  public readonly runToReport = async (
    input: VerificationRunInput,
    signal: AbortSignal,
  ): Promise<VerificationRunOutcome> => {
    const runId = input.codingRunId;
    if (runId === undefined) return this.runAdmittedReport(input, signal);
    const admission = await this.admission.acquire(
      { runId, correlationId: input.correlationId },
      signal,
    );
    if (admission.kind === "cancelled") throw verificationAdmissionCancelled();
    if (admission.kind !== "admitted") this.refuseCapacity(undefined, input.correlationId);
    return this.runAdmittedReport(input, signal, admission.release);
  };

  private async runAdmittedReport(
    input: VerificationRunInput,
    signal: AbortSignal,
    reserved?: ReleaseRunnerAdmission,
  ): Promise<VerificationRunOutcome> {
    let release = reserved;
    try {
      if (reserved !== undefined) assertCodingRunCanVerify(input, signal);
      // Without a probe, non-Coding calls are prepared and registered synchronously as before.
      const admissionReserved = reserved !== undefined;
      const prepared =
        this.probeIsolation === undefined
          ? this.prepare(input, undefined, admissionReserved)
          : await this.prepareAgentRun(input, admissionReserved);
      if (reserved !== undefined) assertCodingRunCanVerify(input, signal);
      release ??= this.requireImmediateAdmission(prepared.runnerWorkspace, input.correlationId);
      return await this.executePreparedReport(input, signal, prepared);
    } finally {
      release?.();
    }
  }

  private async executePreparedReport(
    input: VerificationRunInput,
    signal: AbortSignal,
    prepared: PreparedVerificationRun,
  ): Promise<VerificationRunOutcome> {
    const { resolved, plan, runnerWorkspace: workspace, isolation } = prepared;
    const runId = randomUUID();
    const controller = new AbortController();
    const forwardAbort = (): void => {
      controller.abort();
    };
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
    const entry = agentRunEntry(input, runId, controller);
    this.runs.set(runId, entry);
    const startedAtMs = this.now();
    this.emitRunStarted(runId, input, startedAtMs);
    this.emitStepsStarted(runId, plan);
    let outcome: VerificationRunOutcome | undefined;
    try {
      const { execution, failureOutput } = await this.executeAgentPlan(plan, resolved, entry, {
        input,
        windowsWorkbenchHost: this.hostGuard(input, resolved, plan, entry),
        isolation,
      });
      const { report } = execution;
      outcome = { report, failureOutput, packageDir: plan.packageDir ?? "." };
      this.recordDependencyBootstrap(entry.correlationId, report, entry.registry);
      this.emitStepCompletions(runId, report);
      // Awaited path (the agent's HTTP request awaits this promise): an evidence-write failure is
      // surfaced both as the terminal SSE event AND a thrown error, so the caller receives a real
      // failure instead of a redacted report the ledger has no record of.
      // Evidence stays filed under the workspace root, also for a run in a nested package.
      const { root } = resolved.workspace;
      this.persistAndEmitTerminalOrThrow(runId, root, report, startedAtMs, entry);
      // A host denial is a real unexecuted step, including during target discovery.
      // Settle its report before the Workbench offers to wait for the operator.
      this.completeOrHold(workspace, entry, execution);
      return outcome;
    } catch (error) {
      if (outcome !== undefined) input.onWithheldReport?.(outcome);
      this.recordRunnerFailure(workspace, entry.correlationId, error);
      if (!entry.terminalEmitted) {
        this.settleThrownExecution(runId, startedAtMs, entry, error);
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", forwardAbort);
      this.runs.delete(runId);
    }
  }

  /** Records what ran, and throws what waits for the person instead of answering. */
  private completeOrHold(
    workspace: VerificationRunner,
    entry: InFlightRun,
    execution: ExecuteVerificationResult,
  ): void {
    const held = entry.controller.signal.aborted ? undefined : heldForPerson(entry, execution);
    // Steps may have run before the sandbox was lost: the log keeps what they did.
    if (held === undefined || execution.heldUnguarded !== undefined)
      this.recordRunnerCompletion(workspace, entry.correlationId, execution);
    if (held !== undefined) throw held;
  }

  private requireImmediateAdmission(
    runnerWorkspace: VerificationRunner,
    correlationId: string | undefined,
  ): ReleaseRunnerAdmission {
    const release = this.admission.tryAcquire();
    if (release === undefined) this.refuseCapacity(runnerWorkspace, correlationId);
    return release;
  }

  private refuseCapacity(
    runnerWorkspace: VerificationRunner | undefined,
    correlationId: string | undefined,
  ): never {
    const error = verificationRunLimitExceeded();
    this.recordRunnerFailure(runnerWorkspace, correlationId, error);
    throw error;
  }

  // #3452 review: the agent path (executeAgentPlan) and the human path (executeAndReport) each
  // built this same ExecuteVerificationArgs object by hand -- the `dependencyBootstrap: "auto"`
  // literal and the rest of the shared fields lived in two places that could silently drift from
  // each other. One helper now owns the shared shape; the agent path layers its own
  // `onStepOutput` sink on top of it.
  private buildExecuteArgs(
    plan: ApprovedVerificationPlan,
    resolved: ResolvedVerificationWorkspace,
    entry: InFlightRun,
  ): ExecuteVerificationArgs {
    let scriptStepOrdinal = 0;
    return {
      plan,
      workspace: resolved.workspace,
      signal: entry.controller.signal,
      correlationId: entry.correlationId,
      onScriptBinding: (outcome): void => {
        this.recordScriptBinding(entry.correlationId, outcome, scriptStepOrdinal);
        scriptStepOrdinal += 1;
      },
      activityLog: this.activityLog,
      diagnostics: this.diagnostics,
      fs: resolved.access.fs,
      dependencyBootstrap: "auto",
      ...this.dependencyRegistryFor(entry),
      ...this.pythonSourceFor(),
      ...scriptsBinding(plan),
      onTargetedProjectFailure: (error): void => {
        this.recordRunnerFailure(resolved.workspace, entry.correlationId, error, true);
      },
    };
  }

  private hostGuard(
    input: VerificationRunInput,
    resolved: ResolvedVerificationWorkspace,
    plan: ApprovedVerificationPlan,
    entry: InFlightRun,
  ): (() => boolean) | undefined {
    const authorized = workbenchAdmission(input);
    if (authorized === undefined) return undefined;
    if (!plan.steps.some((step) => step.skipReason === undefined)) return authorized;
    return this.hostScriptGuard(resolved, authorized, entry);
  }

  // The first host check precedes the step, either at plan admission or after a proven
  // supervisor non-start. Only then can the tool wait for trust and retry. A later revocation
  // at the command slot must stop the admitted plan without replaying it.
  private hostScriptGuard(
    resolved: ResolvedVerificationWorkspace,
    authorized: () => boolean,
    entry: InFlightRun,
  ): () => boolean {
    let admitted = false;
    return (): boolean => {
      if (entry.pendingTrust || !authorized()) return false;
      const decision = this.scriptTrust(resolved, undefined, "host");
      if (decision.trusted) {
        admitted = true;
        return true;
      }
      const refusal = new WorkspaceTrustRequiredError(decision.refusal, "host");
      if (!admitted) entry.pendingTrust = refusal;
      else this.recordRunnerFailure(resolved.workspace, entry.correlationId, refusal);
      return false;
    };
  }

  // The agent path's execution: dependencies bootstrapped, and the orchestrator's redacted output
  // tails of non-passing steps collected (bounded) for the governed tool — never persisted. The
  // port's whole result is kept, not only its report: the completion line also names the isolation
  // the run executed under and how long the probe took (F14, #3873).
  private async executeAgentPlan(
    plan: ApprovedVerificationPlan,
    resolved: ResolvedVerificationWorkspace,
    entry: InFlightRun,
    host: {
      readonly input: VerificationRunInput;
      readonly windowsWorkbenchHost: ExecuteVerificationArgs["windowsWorkbenchHost"];
      readonly isolation: TimedNetworkIsolationProbe | undefined;
    },
  ): Promise<AgentExecution> {
    const failureOutput: VerificationStepOutput[] = [];
    const { input, isolation } = host;
    const { sharedHostPlatform } = input;
    const execution = await this.holdingPairingOnHost((chosen) =>
      this.executePort({
        ...this.buildExecuteArgs(plan, resolved, entry),
        windowsWorkbenchHost: host.windowsWorkbenchHost,
        windowsWorkbenchNarrow: workbenchAdmission(input),
        onWindowsWorkbenchHost: (): void => {
          chosen();
          input.onWindowsWorkbenchHost?.();
        },
        codingRunId: input.codingRunId,
        onPlanStart: input.onPlanStart,
        ...(sharedHostPlatform === undefined ? {} : { sharedHostPlatform }),
        ...(isolation === undefined ? {} : { isolation }),
        onStepOutput: (output): void => {
          if (failureOutput.length < MAX_FAILURE_OUTPUTS) failureOutput.push(output);
        },
      }),
    );
    return { execution, failureOutput };
  }

  // ADR-0141 D2: a check on the Windows host runs the project's scripts unconfined, under the
  // person's account. No new browser is paired from the moment that host is chosen until it ended.
  private async holdingPairingOnHost<Result>(
    run: (chosen: () => void) => Promise<Result>,
  ): Promise<Result> {
    const key = `host-check:${randomUUID()}`;
    try {
      return await run((): void => {
        this.pairingHold?.hold(key);
      });
    } finally {
      this.pairingHold?.release(key);
    }
  }

  // The agent path probes the host's isolation before it asks for package-script trust, when the
  // manager has a probe (#4519): the probe needs the resolved root, and the trust rule its verdict.
  private async prepareAgentRun(
    input: VerificationRunInput,
    admissionReserved: boolean,
  ): Promise<PreparedVerificationRun> {
    const probe = this.probeIsolation;
    if (probe === undefined) return this.prepare(input, undefined, admissionReserved);
    let probed: Parameters<typeof this.prepare>[1];
    try {
      const resolved = this.resolveWorkspace(input.projectId, input.correlationId);
      probed = {
        resolved,
        isolation: await probe(
          resolved.workspace.root,
          input.correlationId,
          input.sharedHostPlatform,
        ),
      };
    } catch (error) {
      // A probe that cannot answer is a runner failure on the same line as any other.
      this.recordRunnerFailure(undefined, input.correlationId, error);
      throw error;
    }
    return this.prepare(input, probed, admissionReserved);
  }

  private prepare(
    input: VerificationRunInput,
    probed?: {
      readonly resolved: ResolvedVerificationWorkspace;
      readonly isolation: TimedNetworkIsolationProbe;
    },
    admissionReserved = false,
  ): PreparedVerificationRun {
    let runner: VerificationRunner | undefined;
    const isolationAvailable = trustIsolation(input, probed?.isolation);
    try {
      const resolved =
        probed?.resolved ?? this.resolveWorkspace(input.projectId, input.correlationId);
      runner = resolved.workspace;
      const { plan, trust, runnerWorkspace } = this.buildPlan(resolved, input, probed?.isolation);
      runner = runnerWorkspace;
      this.recordRunnerSelection(runnerWorkspace, input.correlationId, plan, {
        trust,
        isolation: probed?.isolation.probe,
      });
      this.assertRunnable(plan, admissionReserved);
      this.assertWorkspaceTrustForSteps(
        resolved,
        plan.steps,
        input.autonomyMode,
        isolationAvailable,
      );
      return { resolved, plan, runnerWorkspace, isolation: probed?.isolation };
    } catch (error) {
      this.recordRunnerFailure(runner, input.correlationId, error);
      throw error;
    }
  }

  private assertRunnable(plan: VerificationPlan, admissionReserved: boolean): void {
    if (plan.steps.length === 0) {
      throw new VerificationRunnerError(
        "NO_RUNNABLE_STEPS",
        "No runnable verification step was resolved for the requested kinds.",
      );
    }
    if (!admissionReserved && this.admission.atCapacity()) throw verificationRunLimitExceeded();
  }

  private persistAndEmitTerminalOrThrow(
    runId: string,
    projectId: string,
    report: VerificationReport,
    startedAtMs: number,
    entry: InFlightRun,
  ): void {
    try {
      this.persistEvidence(runId, projectId, report, startedAtMs);
    } catch (evidenceError) {
      this.emitEvidenceWriteFailure(runId, entry);
      throw evidenceError;
    }
    this.emitTerminalOnce(runId, entry, report);
  }

  // Returns the trust decision the script steps run under next to the plan, so the selection line
  // can say which basis admitted the scripts (repository, worktree grant, the run's own manifest or
  // its autonomous envelope). Trust is asked only once the plan holds a script step that would
  // actually run: a repository that defines no script for the kind, or whose package cannot be run
  // by this verifier, has nothing to allow and must not pause a run for a decision.
  private buildPlan(
    resolved: ResolvedVerificationWorkspace,
    input: VerificationRunInput,
    isolation: TimedNetworkIsolationProbe | undefined,
  ): {
    readonly plan: ApprovedVerificationPlan;
    readonly trust: ScriptTrustAdmission | undefined;
    readonly runnerWorkspace: VerificationRunner;
  } {
    const { workspace } = resolved;
    const fs = resolved.access.fs;
    const pkg = this.resolvePackage(workspace, input, fs);
    const foreign = pkg === undefined ? this.foreignProject(workspace, fs, isolation) : undefined;
    const { script: scriptSteps, all: steps } = this.plannedSteps(
      workspace,
      fs,
      input,
      pkg,
      foreign,
    );
    const scripts = detectScripts(workspace, fs, pkg?.dir).scripts;
    this.assertApprovedPlan(input, steps, scripts);
    const trust = this.assertWorkspaceTrustForSteps(
      resolved,
      scriptSteps,
      input.autonomyMode,
      trustIsolation(input, isolation),
    );
    const plan: ApprovedVerificationPlan = {
      workspaceRoot: workspace.root,
      steps,
      ...(pkg === undefined ? {} : { packageDir: pkg.dir, packageManager: pkg.manager }),
      approvedScriptsDigest: foreign === undefined ? scriptTableDigest(scripts) : undefined,
    };
    return {
      plan,
      trust,
      runnerWorkspace: runnerOf(foreign) ?? pkg?.workspace ?? workspace,
    };
  }

  // The plan the effect is about to run must be the one the person approved. Built from the same
  // projection as the preview, on the bytes read for this very plan, so a retry after a trust wait
  // re-proves it and a script changed between approval and execution refuses before any step starts.
  private assertApprovedPlan(
    input: VerificationRunInput,
    steps: VerificationPlan["steps"],
    scripts: Readonly<Record<string, string>>,
  ): void {
    if (input.expectedPlanDigest === undefined) return;
    if (verificationPlanDigest(previewStepsOf(steps, scripts)) !== input.expectedPlanDigest) {
      throw new VerificationPlanChangedError();
    }
  }

  // The ONE place the steps of a verification are planned. `execute` and the approval preview both
  // call it, so a command shown for approval is the command a run plans, by construction. `script`
  // holds the package-script (or Maven) steps the trust decision is asked about; `all` adds the
  // targeted-test steps.
  private plannedSteps(
    workspace: WorkspaceInfo,
    fs: WorkspaceFs,
    input: Pick<VerificationRunInput, "kinds" | "targetPath">,
    pkg: VerificationPackage | undefined,
    foreign: ForeignProject | undefined,
  ): { readonly script: VerificationPlan["steps"]; readonly all: VerificationPlan["steps"] } {
    const scriptKinds = input.kinds.filter(isScriptBackedKind);
    const script =
      foreign === undefined
        ? this.scriptSteps(workspace, scriptKinds, fs, pkg)
        : this.foreignSteps(foreign, scriptKinds);
    return { script, all: [...script, ...this.targetedSteps(workspace, input, fs, pkg)] };
  }

  private foreignSteps(
    foreign: ForeignProject,
    kinds: Parameters<typeof planPythonSteps>[0],
  ): VerificationPlan["steps"] {
    return foreign === "python"
      ? planPythonSteps(kinds, DEFAULT_VERIFICATION_LIMITS)
      : planMavenSteps(kinds, DEFAULT_VERIFICATION_LIMITS, {
          cacheRepository: this.mavenCacheRepository(),
        });
  }

  private mavenCacheRepository(): string | undefined {
    const resolve = this.mavenRepository;
    return resolve === undefined ? windowsMavenRepository(process.env) : resolve();
  }

  // Maven (#4492) and Python (#4931) project tests run on the Windows step backend only (ADR-0043
  // D20): it reads the person's own toolchain. Every other enforcing backend's image carries
  // neither, so there the project keeps its closed "no script" skip, exactly as before.
  // With no enforcing backend at all (#4491) the step is planned too, so the run denies it as
  // isolation unavailable instead of reporting a script that was never missing.
  private foreignProject(
    workspace: WorkspaceInfo,
    fs: WorkspaceFs,
    isolation: TimedNetworkIsolationProbe | undefined,
  ): ForeignProject | undefined {
    if (isolation === undefined) return undefined;
    const { available, backend } = isolation.probe;
    if (backend !== "windows-appcontainer" && available) return undefined;
    if (isMavenProject(workspace, fs)) return "maven";
    return isPythonProject(workspace, fs) ? "python" : undefined;
  }

  // The nested package the run verifies, or undefined for the workspace root (the unchanged path).
  // An ambiguous workspace and an unusable explicit folder are closed refusals the model can act on.
  private resolvePackage(
    workspace: WorkspaceInfo,
    input: VerificationRunInput,
    fs: WorkspaceFs,
  ): VerificationPackage | undefined {
    const resolution = this.packageResolution(workspace, input, fs, (error) => {
      this.recordPackageProbeFailure(input.correlationId, error);
    });
    switch (resolution.kind) {
      case "root":
        return undefined;
      case "package":
        return resolution.package;
      case "ambiguous":
        throw new PackageSelectionRequiredError(resolution.candidates);
      case "refused":
        throw new VerificationRunnerError(
          "NO_RUNNABLE_STEPS",
          "The requested package folder is not a package of this workspace.",
        );
    }
  }

  // The package a verification resolves to, as an outcome rather than a throw; `execute` turns the
  // two closed refusals into errors, the approval preview into a plain sentence.
  private packageResolution(
    workspace: WorkspaceInfo,
    input: Pick<VerificationRunInput, "packageDir" | "targetPath">,
    fs: WorkspaceFs,
    onProbeFailure: (error: unknown) => void,
  ): ReturnType<typeof resolveVerificationPackage> {
    return resolveVerificationPackage(workspace, fs, {
      packageDir: input.packageDir,
      targetPath: input.targetPath,
      onProbeFailure,
    });
  }

  // Asked at plan time and again at effect. A host whose isolation verdict refuses every script
  // step has nothing to allow (#4519): the steps are refused before they spawn, whatever is decided.
  private assertWorkspaceTrustForSteps(
    resolved: ResolvedVerificationWorkspace,
    steps: VerificationPlan["steps"],
    autonomyMode: CodingWorkbenchMode | undefined,
    isolationAvailable?: boolean,
  ): ScriptTrustAdmission | undefined {
    const runnable = (step: VerificationPlan["steps"][number]): boolean =>
      runsPackageScript(step) && stepRunsHere(step, isolationAvailable);
    if (!steps.some(runnable)) return undefined;
    const decision = this.scriptTrust(resolved, autonomyMode);
    if (decision.trusted) {
      return {
        basis: decision.basis,
        ...(decision.manifestDigest === undefined
          ? {}
          : { manifestDigest: decision.manifestDigest }),
      };
    }
    throw new WorkspaceTrustRequiredError(decision.refusal);
  }

  private scriptSteps(
    workspace: WorkspaceInfo,
    scriptKinds: readonly VerificationKind[],
    fs: WorkspaceFs,
    pkg: VerificationPackage | undefined,
  ): VerificationPlan["steps"] {
    if (scriptKinds.length === 0) return [];
    const catalog = detectScripts(workspace, fs, pkg?.dir);
    return buildVerificationPlan(
      workspace,
      catalog,
      { only: scriptKinds, ...(pkg === undefined ? {} : { package: pkg }) },
      fs,
    ).steps;
  }

  private targetedSteps(
    workspace: WorkspaceInfo,
    input: Pick<VerificationRunInput, "kinds" | "targetPath">,
    fs: WorkspaceFs,
    pkg: VerificationPackage | undefined,
  ): VerificationPlan["steps"] {
    if (!input.kinds.includes("targeted-test") || input.targetPath === undefined) return [];
    const packageSteps =
      pkg === undefined ? [] : planPackageTargetedTests(pkg, [input.targetPath], fs);
    // A monorepo often declares its test framework only at the root: the package then plans
    // nothing and the root planner, which finds the nested Vitest project, answers instead.
    return packageSteps.length > 0
      ? packageSteps
      : planDirectTargetedTests(workspace, [input.targetPath], fs);
  }

  private async runPlan(
    run: EditorVerificationRun,
    resolved: ResolvedVerificationWorkspace,
    plan: ApprovedVerificationPlan,
    release: ReleaseRunnerAdmission,
  ): Promise<void> {
    try {
      const entry = this.runs.get(run.runId);
      if (entry === undefined) return;
      this.emitRunStarted(run.runId, run, run.startedAtMs);
      this.emitStepsStarted(run.runId, plan);
      await this.executeAndReport(run.runId, resolved, plan, entry, run.startedAtMs);
    } finally {
      release();
    }
  }

  // Shared by `execute`/`runPlan` (human path) and `runToReport` (agent path, Issue #2214/#2215
  // fix-up) so both surface the identical run-started event to every SSE subscriber.
  private emitRunStarted(
    runId: string,
    input: Pick<VerificationRunInput, "projectId" | "kinds" | "targetPath" | "requestId">,
    startedAtMs: number,
  ): void {
    this.emit({
      schemaVersion: EDITOR_VERIFICATION_SCHEMA_VERSION,
      kind: "run-started",
      runId,
      projectId: input.projectId,
      kinds: [...input.kinds],
      ...(input.targetPath === undefined ? {} : { targetPath: input.targetPath }),
      startedAtMs,
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    });
  }

  private emitStepsStarted(runId: string, plan: VerificationPlan): void {
    for (const step of plan.steps) {
      this.emit({
        schemaVersion: EDITOR_VERIFICATION_SCHEMA_VERSION,
        kind: "step-started",
        runId,
        stepKind: step.kind,
      });
    }
  }

  private async executeAndReport(
    runId: string,
    resolved: ResolvedVerificationWorkspace,
    plan: ApprovedVerificationPlan,
    entry: InFlightRun,
    startedAtMs: number,
  ): Promise<void> {
    try {
      const execution = await this.executePort(this.buildExecuteArgs(plan, resolved, entry));
      const { report } = execution;
      this.recordDependencyBootstrap(entry.correlationId, report, entry.registry);
      this.emitStepCompletions(runId, report);
      // Fire-and-forget path (nothing awaits runPlan): an evidence-write failure must not become an
      // unhandled rejection, so it is caught and surfaced as the terminal event itself rather than
      // rethrown (mirrors TerminalExecutionManager.persistEntryOrEmitFailure's non-crashing variant).
      try {
        this.persistEvidence(runId, resolved.workspace.root, report, startedAtMs);
        this.emitTerminalOnce(runId, entry, report);
        this.recordRunnerCompletion(resolved.workspace, entry.correlationId, execution);
      } catch (error) {
        this.recordRunnerFailure(resolved.workspace, entry.correlationId, error);
        this.emitEvidenceWriteFailure(runId, entry);
      }
    } catch (error) {
      this.recordRunnerFailure(resolved.workspace, entry.correlationId, error);
      this.settleThrownExecution(runId, startedAtMs, entry, error);
    } finally {
      this.runs.delete(runId);
    }
  }

  private recordRunnerSelection(
    workspace: VerificationRunner,
    correlationId: string | undefined,
    plan: VerificationPlan,
    admission: {
      readonly trust: ScriptTrustAdmission | undefined;
      // The probe taken before trust was asked (#4519); absent when none was.
      readonly isolation: NetworkIsolationProbe | undefined;
    },
  ): void {
    const { trust, isolation } = admission;
    this.activityLog.write(
      activityLogEvent(
        EDITOR_VERIFICATION_EXECUTE_OPERATION,
        { correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
        {
          state: "selected",
          runnerId: workspace.testFramework,
          stepCount: plan.steps.length,
          metadataOnly: true,
          ...targetedProjectSelectionFields(plan),
          ...(trust === undefined ? {} : { trustBasis: trust.basis }),
          ...(trust?.manifestDigest === undefined
            ? {}
            : { trustManifestDigest: trust.manifestDigest }),
          ...(isolation === undefined ? {} : { isolationAvailable: isolation.available }),
          ...(isolation?.engine === undefined ? {} : { isolationEngine: isolation.engine }),
        },
      ),
    );
  }

  private dependencyRegistryFor(
    entry: InFlightRun,
  ): Pick<ExecuteVerificationArgs, "dependencyRegistry"> {
    const registry = this.dependencyRegistry?.();
    entry.registry = dependencyRegistryEvidence(registry);
    return dependencyRegistryArg(registry);
  }

  private pythonSourceFor(): Pick<ExecuteVerificationArgs, "pythonSource"> {
    const pythonSource = this.pythonSource?.();
    return pythonSource === undefined ? {} : { pythonSource };
  }

  // ADR-0043 D17: the dependency bootstrap's own body-free line — its state, whether a lockfile
  // was present or created, npm's exit code, the duration and the install's registry egress counts
  // — so a report whose steps were all skipped can be read back to the install that left them
  // without their dependencies.
  private recordDependencyBootstrap(
    correlationId: string,
    report: VerificationReport,
    registry?: DependencyRegistryEvidence,
  ): void {
    const dependencies = report.dependencies;
    if (dependencies === undefined) return;
    this.activityLog.write(
      activityLogEvent(
        EDITOR_VERIFICATION_DEPENDENCIES_OPERATION,
        { correlationId },
        {
          ...(dependencies.completionReceipt === undefined
            ? {}
            : {
                completionReceipt: dependencies.completionReceipt,
              }),
          ...(dependencies.completionRecorded === undefined
            ? {}
            : { completionRecorded: dependencies.completionRecorded }),
          ...(dependencies.recordKept === undefined ? {} : { recordKept: dependencies.recordKept }),
          state: dependencies.state,
          lockfile: dependencies.lockfile,
          ...(dependencies.exitCode === null ? {} : { exitCode: dependencies.exitCode }),
          durationMs: dependencies.durationMs,
          // Tunnels the install opened to the approved registry, and destinations it was refused.
          ...(dependencies.egress === undefined
            ? {}
            : {
                egressAllowed: dependencies.egress.allowed,
                egressRefused: dependencies.egress.refused,
              }),
          ...(dependencies.refusalReason === undefined
            ? {}
            : { refusalReason: dependencies.refusalReason }),
          ...(dependencies.consumer === undefined ? {} : { consumer: dependencies.consumer }),
          ...registry,
        },
      ),
    );
  }

  // The completion line is written for every run that produced a report whose audit evidence was
  // written -- passed, failed, denied for want of an isolation backend, timed out,
  // resource-exceeded or cancelled. A run whose execution threw, or whose evidence could not be
  // written, leaves its `refused` line (with frames and cause chain) instead. Besides the counts the
  // completion line carries where the run's wall time went and which isolation applied (F14,
  // #3873), so a 28 s verification of a 236 ms test can be attributed to the probe, the dependency
  // bootstrap or the step from this one persisted line.
  private recordRunnerCompletion(
    workspace: VerificationRunner,
    correlationId: string,
    execution: ExecuteVerificationResult,
  ): void {
    const { report } = execution;
    this.activityLog.write(
      activityLogEvent(
        EDITOR_VERIFICATION_EXECUTE_OPERATION,
        { correlationId },
        {
          state: "completed",
          runnerId: workspace.testFramework,
          verificationStatus: report.overallStatus,
          stepCount: report.results.length,
          passedCount: report.counts.passed,
          failedCount: report.counts.failed,
          skippedCount: report.counts.skipped,
          deniedCount: report.counts.denied,
          timedOutCount: report.counts["timed-out"],
          cancelledCount: report.counts.cancelled,
          resourceExceededCount: report.counts["resource-exceeded"],
          ...verificationCompletionLogFields(execution),
        },
      ),
    );
  }

  // One line per script step, written as the effect decides it, so a run that is cancelled or fails
  // later has still logged the refusals it reached.
  private recordScriptBinding(
    correlationId: string,
    outcome: ScriptBindingOutcome,
    scriptStepOrdinal: number,
  ): void {
    this.activityLog.write(
      activityLogEvent(
        EDITOR_VERIFICATION_SCRIPT_BINDING_OPERATION,
        { correlationId },
        { outcome, scriptStepOrdinal },
      ),
    );
  }

  private recordRunnerFailure(
    workspace: VerificationRunner | undefined,
    correlationId: string | undefined,
    error: unknown,
    targetedProjectRefused = false,
  ): void {
    const detail = describeError(error);
    const reason = error instanceof VerificationRunnerError ? error.code : "INTERNAL";
    this.activityLog.write(
      activityLogEvent(
        EDITOR_VERIFICATION_EXECUTE_OPERATION,
        {
          level: "warn",
          correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
          errorKind: verificationActivityErrorKind(reason),
        },
        {
          state: "refused",
          runnerId: workspace?.testFramework ?? "unknown",
          reason,
          ...(targetedProjectRefused ? { targetedProjectRefused: true } : {}),
          // WHY script trust refused (ADR-0147 D3 vocabulary). Without it a worktree whose manifest
          // the run itself rewrote read exactly like a repository nobody had trusted (run 8,
          // 2026-09-10), and the operator was pointed at the wrong grant.
          ...(error instanceof WorkspaceTrustRequiredError
            ? { trustRefusal: error.trustRefusal }
            : {}),
          ...(detail.frames === undefined ? {} : { frames: detail.frames }),
          ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
        },
      ),
    );
  }

  private emitStepCompletions(runId: string, report: VerificationReport): void {
    for (const result of report.results) {
      this.emit({
        schemaVersion: EDITOR_VERIFICATION_SCHEMA_VERSION,
        kind: "step-completed",
        runId,
        stepKind: result.kind,
        status: result.status,
        durationMs: result.durationMs,
      });
    }
  }

  // A cancelled run wins over a failure; a missing report (thrown) becomes a content-free run-failed
  // (a static reason code, never the raw error message which may carry a path).
  private emitTerminalOnce(
    runId: string,
    entry: InFlightRun,
    report: VerificationReport | undefined,
  ): void {
    if (entry.terminalEmitted) return;
    entry.terminalEmitted = true;
    this.emitTerminal(runId, entry.cancelledByUser || entry.controller.signal.aborted, report);
  }

  private emitTerminal(
    runId: string,
    cancelled: boolean,
    report: VerificationReport | undefined,
  ): void {
    if (cancelled) {
      this.emit({
        schemaVersion: EDITOR_VERIFICATION_SCHEMA_VERSION,
        kind: "run-cancelled",
        runId,
      });
      return;
    }
    if (report === undefined) {
      this.emit({
        schemaVersion: EDITOR_VERIFICATION_SCHEMA_VERSION,
        kind: "run-failed",
        runId,
        reason: "verification-run-execution-failed",
      });
      return;
    }
    this.emit({
      schemaVersion: EDITOR_VERIFICATION_SCHEMA_VERSION,
      kind: "run-completed",
      runId,
      report,
    });
  }

  private settleThrownExecution(
    runId: string,
    startedAt: number,
    entry: InFlightRun,
    error: unknown,
  ): void {
    const finishedAt = this.now();
    const cancelled = entry.cancelledByUser || entry.controller.signal.aborted;
    if (!cancelled) this.recordUnexpectedExecution(entry.correlationId, error, finishedAt);
    try {
      this.persistInterruptedEvidence(runId, startedAt, finishedAt, cancelled);
    } catch {
      this.emitEvidenceWriteFailure(runId, entry);
      return;
    }
    this.emitTerminalOnce(runId, entry, undefined);
  }

  private recordUnexpectedExecution(
    correlationId: string,
    error: unknown,
    timestampMs: number,
  ): void {
    emitServerDiagnostic(this.diagnostics, {
      correlationId,
      timestamp: new Date(timestampMs).toISOString(),
      operation: "editor.verification.execute",
      source: "editor.verification-runner",
      errorClass: error instanceof Error ? "Error" : "NonErrorThrow",
      message: "Verification execution failed unexpectedly.",
    });
  }

  // Issue #2211 fix-up (Epic #2092): writes the content-free audit-evidence entry for a finished
  // run, mirroring CommandRunnerManagerImpl.persist(). Fails closed — a governed execution surface
  // must not run silently unaudited (AGENTS.md "no silent failures").
  private persistEvidence(
    runId: string,
    projectId: string,
    report: VerificationReport,
    startedAt: number,
  ): void {
    if (this.evidenceStore === undefined) {
      throw new VerificationRunnerError(
        "EVIDENCE_WRITE_FAILED",
        "Verification run evidence store is unavailable.",
      );
    }
    try {
      const entry = buildEditorVerificationRunEvidenceEntry({
        runId,
        projectId,
        report,
        startedAt,
      });
      appendEditorVerificationRunEvidence(
        this.evidenceStore,
        entry,
        this.redactor,
        DEFAULT_RETENTION,
        evidenceRetentionObserver("editor-verification-run"),
      );
    } catch {
      throw new VerificationRunnerError(
        "EVIDENCE_WRITE_FAILED",
        "Verification run evidence could not be persisted.",
      );
    }
  }

  private persistInterruptedEvidence(
    runId: string,
    startedAt: number,
    finishedAt: number,
    cancelled: boolean,
  ): void {
    if (this.evidenceStore === undefined) {
      throw new VerificationRunnerError(
        "EVIDENCE_WRITE_FAILED",
        "Verification run evidence store is unavailable.",
      );
    }
    const evidence = buildEditorVerificationInterruptedEvidenceEntry({
      runId,
      startedAt,
      finishedAt,
      cancelled,
    });
    try {
      appendEditorVerificationRunEvidence(
        this.evidenceStore,
        evidence,
        this.redactor,
        DEFAULT_RETENTION,
        evidenceRetentionObserver("editor-verification-run"),
      );
    } catch {
      throw new VerificationRunnerError(
        "EVIDENCE_WRITE_FAILED",
        "Verification run evidence could not be persisted.",
      );
    }
  }

  private emitEvidenceWriteFailure(runId: string, entry: InFlightRun): void {
    if (entry.terminalEmitted) return;
    entry.terminalEmitted = true;
    this.emit({
      schemaVersion: EDITOR_VERIFICATION_SCHEMA_VERSION,
      kind: "run-failed",
      runId,
      reason: "verification-evidence-write-failed",
    });
  }

  private trustedForScripts(resolved: ResolvedVerificationWorkspace): boolean {
    return this.scriptTrust(resolved).trusted;
  }

  // Re-derived from the filesystem on EVERY ask — plan time, at-effect, and catalog projection —
  // never cached on the resolved workspace (see `ResolvedVerificationWorkspace`).
  scriptTrustFor = (
    projectId: string,
    autonomyMode?: CodingWorkbenchMode,
    purpose?: "host",
  ): ScriptTrustDecision | undefined => {
    try {
      return this.scriptTrust(this.resolveWorkspace(projectId), autonomyMode, purpose);
    } catch {
      // Resolution failing closed is not a trust verdict. Swallowing it here is deliberate and
      // narrow: `prepare` still surfaces the same failure through the runner's structured error
      // path the moment verification is actually attempted, so nothing is lost from the log.
      return undefined;
    }
  };

  public readonly previewCommands = (
    input: VerificationPreviewInput,
  ): VerificationCommandPreview => {
    const resolved = this.resolveWorkspace(input.projectId);
    const { workspace } = resolved;
    const fs = resolved.access.fs;
    let probeFailures = 0;
    const resolution = this.packageResolution(workspace, input, fs, () => {
      probeFailures += 1;
    });
    if (resolution.kind === "ambiguous") {
      return { kind: "package-selection-required", probeFailures };
    }
    if (resolution.kind === "refused") return { kind: "unresolved", probeFailures };
    const pkg = resolution.kind === "package" ? resolution.package : undefined;
    // Whether a Maven project runs Maven turns on the isolation backend (`runsMaven`), which only a
    // probe can answer and a probe spawns a process. The preview never guesses: it says the answer
    // depends on this computer's setup.
    if (pkg === undefined && (isMavenProject(workspace, fs) || isPythonProject(workspace, fs))) {
      return { kind: "host-dependent", probeFailures };
    }
    const { all } = this.plannedSteps(workspace, fs, input, pkg, undefined);
    const scripts = detectScripts(workspace, fs, pkg?.dir).scripts;
    return {
      kind: "steps",
      probeFailures,
      steps: previewStepsOf(all, scripts, (step) => lifecycleOfStep(workspace, fs, step)),
    };
  };

  private scriptTrust(
    resolved: ResolvedVerificationWorkspace,
    autonomyMode?: CodingWorkbenchMode,
    purpose?: "host",
  ): ScriptTrustDecision {
    // The operator's grant can cover this root or an unchanged worktree. The run's
    // envelope and its own manifest admission depend on enforced isolation.
    const hostTarget = purpose === "host";
    return decideScriptTrust({
      access: resolved.access,
      autonomyMode: hostTarget ? undefined : autonomyMode,
      repositoryFs: this.fs,
      standingTrust: (): boolean =>
        this.isTrusted(resolved.trustProjectId, resolved.trustWorkspace),
      worktreeHumanGrant: (): boolean => this.worktreeHumanGrant(resolved.access.canonicalRoot),
      runAdmittedManifest: (): boolean =>
        !hostTarget && this.runAdmittedManifest(resolved.access.canonicalRoot),
    });
  }

  private resolveWorkspace(
    projectId: string,
    correlationId?: string,
  ): ResolvedVerificationWorkspace {
    const project = projectFor(this.store, projectId);
    // A managed task worktree's package-script decision is never taken from its OWN row. Production
    // does register the worktree as a project (deps.ts `ensureManagedTaskWorkspaceIdentity` calls
    // `createProject(managedWorktreePath)` on provision/activate), so `project` is usually defined
    // here and `accessFor` returns the managed grant; the branch below covers the case where no row
    // resolves for the requested root. Either way the root access resolver is what proves the root
    // (lifecycle row, identity, containment) and names the repository whose script trust governs
    // it, valid only while the worktree manifest is that same trust-basis fact (ADR-0147 D3).
    // Before this, script trust was looked up for the worktree's own unregistered root and every
    // governed verification inside a task workspace was refused (workbench end-to-end run,
    // 2026-09-03). An unregistered ORDINARY root still fails closed here.
    const access =
      project === undefined
        ? this.managedAccessFor(projectId, correlationId)
        : this.accessFor(project.path, correlationId);
    if (access === undefined) {
      throw new VerificationRunnerError(
        "PROJECT_NOT_FOUND",
        project === undefined ? "Project not found." : "Project root path could not be resolved.",
      );
    }
    const workspace = detectWorkspaceAt(access.canonicalRoot, access.fs, {
      scanSourceFilesForLanguages: false,
    });
    const repositoryRoot = access.kind === "managed-task" ? access.repositoryRoot : undefined;
    if (repositoryRoot === undefined) {
      return {
        access,
        workspace,
        trustProjectId: projectId,
        trustWorkspace: workspace,
      };
    }
    return {
      access,
      workspace,
      trustProjectId: repositoryRoot,
      trustWorkspace: detectWorkspaceAt(repositoryRoot, this.fs, {
        scanSourceFilesForLanguages: false,
      }),
    };
  }

  private accessFor(
    projectPath: string,
    correlationId: string | undefined,
  ): WorkspaceRootAccess | undefined {
    try {
      return (
        this.rootAccessResolver?.(projectPath, correlationId) ??
        (this.rootAccessResolver === undefined
          ? { kind: "ordinary", canonicalRoot: this.fs.realPath(projectPath), fs: this.fs }
          : undefined)
      );
    } catch {
      return undefined;
    }
  }

  private managedAccessFor(
    root: string,
    correlationId: string | undefined,
  ): WorkspaceRootAccess | undefined {
    try {
      const access = this.rootAccessResolver?.(root, correlationId);
      return access?.kind === "managed-task" ? access : undefined;
    } catch {
      return undefined;
    }
  }

  private emit(event: EditorVerificationEvent): void {
    const correlationId = this.runs.get(event.runId)?.correlationId ?? event.runId;
    this.subscriptions.emit(event, {
      activityLog: this.activityLog,
      runner: "verification",
      correlationId,
      onSubscriberFailure: (): void => {
        this.recordSubscriberFailure(correlationId);
      },
    });
  }

  // A folder or manifest the package resolver could not read counts as no package; the run goes on
  // with what it found, and this line explains a package missing from its choice.
  private recordPackageProbeFailure(correlationId: string | undefined, error: unknown): void {
    emitServerDiagnostic(this.diagnostics, {
      correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
      timestamp: new Date(this.now()).toISOString(),
      operation: "editor.verification.package-probe",
      source: "editor.verification-runner",
      errorClass: error instanceof Error ? error.name : "NonErrorThrow",
      message: "A verification package folder could not be read.",
    });
  }

  private recordSubscriberFailure(correlationId: string): void {
    emitServerDiagnostic(this.diagnostics, {
      correlationId,
      timestamp: new Date(this.now()).toISOString(),
      operation: "editor.verification.subscriber",
      source: "editor.verification-runner",
      errorClass: "VerificationSubscriber",
      message: "A verification event subscriber failed.",
    });
  }
}

/**
 * The package-script grant is bound to the granted root's exact `package.json` bytes (ADR-0147 D3),
 * so a managed task worktree may only run scripts under its repository's grant while its own
 * manifest is that same fact. A governed run can edit `package.json` inside its worktree; without
 * this the runner would answer "trusted" from the repository's record and spawn the rewritten
 * script with no human decision (P1, PR #3381 review). Fails closed on any unreadable manifest.
 *
 * Exported so the agent verification route (`agentVerificationRoute.ts`), which composes its own
 * policy decision from the same standing grant before this runner is reached, asks THIS rule
 * instead of restating it — one definition of "may this worktree run its repository's scripts".
 */
export function worktreeSharesRepositoryTrustBasis(
  access: WorkspaceRootAccess,
  repositoryRoot: string,
  repositoryFs: WorkspaceFs,
): boolean {
  try {
    return trustBasisFactsMatch(
      resolveTrustBasisFact(access.fs, access.canonicalRoot),
      resolveTrustBasisFact(repositoryFs, repositoryRoot),
    );
  } catch {
    return false;
  }
}

export type ScriptTrustBasis =
  "own-root" | "repository" | "worktree-human-grant" | "run-manifest" | "autonomous-envelope";

export type ScriptTrustDecision =
  | {
      readonly trusted: true;
      readonly basis: ScriptTrustBasis;
      // The package.json digest an `autonomous-envelope` admission answered for (absent when the
      // root has no manifest). No other basis carries one: they are bound by their own records.
      readonly manifestDigest?: string | undefined;
    }
  | { readonly trusted: false; readonly refusal: ScriptTrustRefusal };

/** What a plan that runs package scripts was admitted under, for the selection line. */
interface ScriptTrustAdmission {
  readonly basis: ScriptTrustBasis;
  readonly manifestDigest?: string | undefined;
}

export interface ScriptTrustDecisionInput {
  readonly access: WorkspaceRootAccess;
  // The coding run's effective autonomy mode, when a governed run asks. `autonomous-delivery` admits
  // the run's own workspace root under its validated Authority Envelope when no operator decision
  // covers it. Absent (the command runner, the editor routes) or either narrower mode: no admission.
  readonly autonomyMode?: CodingWorkbenchMode | undefined;
  // The port the REPOSITORY's manifest is read through (the worktree's is read through `access.fs`).
  readonly repositoryFs: WorkspaceFs;
  // The standing grant of the root that owns the decision: the root itself, or for a managed
  // worktree the repository it was bound from.
  readonly standingTrust: () => boolean;
  // The managed worktree root's own explicit human grant for its current manifest bytes
  // (`WorkspaceScriptTrustService.holdsHumanGrantForRoot`). Asked only after the repository's
  // grant stopped covering the worktree, so a byte-identical worktree never touches its own record.
  readonly worktreeHumanGrant: () => boolean;
  // ADR-0147 D3, autonomous-delivery amendment (owner decision, 2026-09-10): whether the worktree's
  // current manifest is exactly the one a governed effect of its live autonomous run left behind
  // (`WorkspaceScriptTrustService.holdsRunAdmissionForRoot`). Asked last, and only under the
  // repository's standing grant: the operator's repository trust is the human decision this basis
  // extends, and a run is never admitted to a repository nobody trusted.
  readonly runAdmittedManifest: () => boolean;
}

/**
 * The ONE package-script trust rule (ADR-0147 D3), asked by the verification runner, the command
 * runner and the agent verification route so no two consumers can disagree about one grant:
 *
 *  - an ordinary root runs scripts under its own standing grant;
 *  - a managed task worktree runs them under its REPOSITORY's grant while its own `package.json` is
 *    byte-identical to the repository's (`worktreeSharesRepositoryTrustBasis`);
 *  - once a governed run has rewritten that manifest — or the repository was never granted — the
 *    remaining bases are an explicit human grant recorded for the worktree root itself, bound to
 *    the rewritten bytes, or — under the repository's standing grant only — the run's OWN manifest:
 *    in `autonomous-delivery` the operator authorized the run to edit the workspace and verify it
 *    without per-action approval, so a manifest the run's last governed effect left behind is
 *    admitted for that run (`run-manifest`), its scripts still running only under the verification
 *    runner's enforced egress isolation (ADR-0043). A record merely DERIVED from the repository
 *    never serves here, so revoking the repository still stops every worktree that only inherited
 *    its grant — and every run admission with it.
 *
 * Every refusal names why, in the closed `ScriptTrustRefusal` vocabulary; any failure of the
 * decision itself fails closed as `decision-failed`.
 */
export function decideScriptTrust(input: ScriptTrustDecisionInput): ScriptTrustDecision {
  try {
    const decision = decideEstablishedScriptTrust(input);
    return decision.trusted ? decision : (admitAutonomousEnvelope(input) ?? decision);
  } catch {
    return { trusted: false, refusal: "decision-failed" };
  }
}

function decideEstablishedScriptTrust(input: ScriptTrustDecisionInput): ScriptTrustDecision {
  const standing = input.standingTrust();
  if (input.access.kind !== "managed-task") {
    return standing
      ? { trusted: true, basis: "own-root" }
      : { trusted: false, refusal: "root-not-trusted" };
  }
  if (
    standing &&
    worktreeSharesRepositoryTrustBasis(
      input.access,
      input.access.repositoryRoot,
      input.repositoryFs,
    )
  ) {
    return { trusted: true, basis: "repository" };
  }
  if (input.worktreeHumanGrant()) return { trusted: true, basis: "worktree-human-grant" };
  if (standing && input.runAdmittedManifest()) return { trusted: true, basis: "run-manifest" };
  return {
    trusted: false,
    refusal: standing ? "worktree-manifest-drift" : "repository-not-trusted",
  };
}

// Owner decision (2026-11-02): in `autonomous-delivery` the operator selected a validated Authority
// Envelope that allows file and command work inside the run's own workspace without per-action
// approval, and package-script trust is not one of the hard, mode-independent denials (invalid or
// expired authority, workspace escape, denied paths, secret exfiltration, unsupported actions,
// exhausted budgets, platform restrictions). The run's own root (an ordinary checkout or its managed
// worktree) is therefore admitted without an operator decision, bound to the same manifest fact every
// other basis answers for: an unreadable or oversized package.json is an unknown basis and stays
// refused. The scripts still run only under the verification runner's enforced egress isolation
// (ADR-0043) and its sandbox, and the dependency install keeps `--ignore-scripts`. Ask for approval
// and Supervised workspace keep the operator's explicit decision, exactly as before.
function admitAutonomousEnvelope(input: ScriptTrustDecisionInput): ScriptTrustDecision | undefined {
  if (input.autonomyMode !== "autonomous-delivery") return undefined;
  const fact = resolveTrustBasisFact(input.access.fs, input.access.canonicalRoot);
  if (fact.outcome === "unavailable") return undefined;
  return {
    trusted: true,
    basis: "autonomous-envelope",
    ...(fact.outcome === "known" ? { manifestDigest: fact.value } : {}),
  };
}

function isRunnableTestFramework(workspace: WorkspaceInfo): boolean {
  return (
    workspace.testFramework === "vitest" ||
    workspace.testFramework === "jest" ||
    workspace.testFramework === "node-test"
  );
}

function catalogEntry(
  kind: VerificationKind,
  mapping: ReturnType<typeof detectScripts>["mapping"],
  trusted: boolean,
  runnableTestFramework: boolean,
): EditorVerificationCatalogEntry {
  if (kind === "targeted-test") {
    // Keiko-synthesized invocation; exempt from workspace trust (parity with post-apply verification).
    return { kind, available: runnableTestFramework, trustState: "trusted" };
  }
  const trustState: EditorVerificationTrustState = trusted ? "trusted" : "approval-required";
  return { kind, available: mapping[kind] !== undefined, trustState };
}

export function createVerificationRunnerManager(
  opts: VerificationRunnerManagerOptions,
): VerificationRunnerManager {
  return new VerificationRunnerManagerImpl(opts);
}

function dependencyRegistryArg(
  registry: ExecuteVerificationArgs["dependencyRegistry"],
): Pick<ExecuteVerificationArgs, "dependencyRegistry"> {
  return registry === undefined ? {} : { dependencyRegistry: registry };
}
