import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

export const CODING_RUNTIME_TOOL_RESULT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.tool-result",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.shared.codingRuntimeToolResult",
  fields: {
    actionKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "read",
        "discover",
        "search",
        "edit",
        "command",
        "verification",
        "git",
        "delivery",
        "connector",
        "egress",
        "skill",
        "skill-discover",
        "child-agent",
        "git-stage",
        "git-unstage",
        "commit",
        "push",
        "pull-request",
      ],
    },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "discarded",
        "refused",
        "proposal-ready",
        "approval-wait-settled",
        "approval-wait-failed",
      ],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "authority-denied",
        // The workspace is an ordinary folder: repository tools refuse (owner decision 2026-10-30).
        "repository-required",
        "policy-authorized",
        "approved",
        "denied",
        "cancelled",
        "expired",
        "unavailable",
        "authority-resolution-failed",
        "native-producer-failed",
      ],
    },
    proposalId: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 128,
    },
    waitCeilingMs: { type: "integer", dataClass: "duration", required: false },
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
  analyzerProjection: "process-lifecycle",
  failureClasses: ["coding-runtime-tool-result"],
  proofIds: ["coding-runtime.tool-result.emitted-line"],
  releaseImpact: "patch",
});

const RUNTIME_CONFINEMENT_DIAGNOSTIC_KINDS = [
  "cleanup-failed",
  "host-relay-failed",
  "internal-failure",
  "invalid-backend",
  "invalid-command",
  "invalid-cwd",
  "invalid-gateway-host",
  "invalid-gateway-port",
  "invalid-mode",
  "loopback-setup-failed",
  "loopback-tool-unavailable",
  "namespace-relay-failed",
  "unsupported-platform",
] as const;

// Optional, like every other diagnostic-trace field pair in this package (e.g.
// `CODING_RUNTIME_OPTIONAL_DIAGNOSTIC_FIELDS` in codingRuntimeOrchestrator.ts): the shared
// redaction pipeline (`redactAcceptedField` in observability/log-redaction.ts) drops an empty
// guarded array outright rather than persisting `[]`, and both fields are routinely empty on a
// genuine confinement failure -- `causeChain` whenever the thrown error carries no `.cause`,
// `frames` whenever none of its stack frames anchor to a known workspace package. `required: true`
// would demand a field the production sink itself omits whenever there is nothing to report, so a
// persisted line could never satisfy its own contract.
export const CODING_RUNTIME_FAILURE_TRACE_FIELDS = {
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
} as const;

const RUNTIME_CONFINEMENT_FAILED_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.confinement.failed",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.shared.runtimeConfinementFailed",
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["runtime-confinement"],
  proofIds: ["runtime.confinement.failed.emitted-line"],
  releaseImpact: "patch",
} as const;

const RUNTIME_CONFINEMENT_FAILED_FIELDS = {
  windowsRuntimeSpawn: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: ["missing", "access-denied", "resources-exhausted", "unknown", "other"],
  },
  launchPhase: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: [
      "gateway-policy",
      "platform-identity",
      "runtime-path",
      "workspace-path",
      "git-attestation",
      "sandbox-plan",
      "process-spawn",
      "supervisor-start-proof",
      "launcher-diagnostics",
      "tree-ownership",
    ],
  },
  windowsStartupReason: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: ["probe-timeout", "probe-silent-exit", "probe-mismatch"],
  },
  backend: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: ["bubblewrap", "unshare", "seatbelt", "none"],
  },
  diagnosticSource: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: ["linux-gateway-launcher"],
  },
  diagnosticKind: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: RUNTIME_CONFINEMENT_DIAGNOSTIC_KINDS,
  },
  ...CODING_RUNTIME_FAILURE_TRACE_FIELDS,
} as const;

export const RUNTIME_CONFINEMENT_FAILED_OPERATION = defineActivityLogOperation({
  ...RUNTIME_CONFINEMENT_FAILED_BASE,
  fields: {
    ...RUNTIME_CONFINEMENT_FAILED_FIELDS,
  },
});

export const RUNTIME_CONFINEMENT_UNAVAILABLE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.confinement.unavailable",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.shared.runtimeConfinementUnavailable",
  fields: {
    platform: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: ["darwin", "linux", "win32"],
    },
    arch: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: ["arm64", "x64"],
    },
    backend: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "linux-namespace-gateway",
        "macos-app-sandbox",
        "macos-endpoint-security",
        "windows-job-object",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["runtime.confinement.unavailable.emitted-line"],
  releaseImpact: "patch",
});

export const RUNTIME_MACOS_SEATBELT_FALLBACK_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.process-guard.seatbelt-fallback",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.nativeRuntimeProcessBackend.spawnMacosOwnedTree",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["helper-start-failed", "launch-profile-too-large", "monitor-unavailable"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["runtime-process-guard-unavailable"],
  proofIds: ["runtime.process-guard.seatbelt-fallback.emitted-line"],
  releaseImpact: "patch",
});

export const RUNTIME_CONFINEMENT_SPAWNED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.confinement.spawned",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.shared.runtimeConfinementSpawned",
  fields: {
    backend: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["bubblewrap", "unshare", "seatbelt", "windows-wfp", "windows-appcontainer"],
    },
    policyDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    authorityDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    runtimeArtifactDigest: {
      type: "string",
      dataClass: "digest",
      required: true,
      maxLength: 64,
    },
    modelProfileDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    treeBindingId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    profile: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["keiko-gateway", "keiko-native"],
    },
    childExecutablePolicy: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "namespace-inherited",
        "runtime-and-attested-git-only",
        "toolchain-inherited",
        "appcontainer-inherited",
      ],
    },
    egressDisposition: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["inherited", "loopback-only"],
    },
    parentLifetime: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["stdin-eof"],
    },
    childExecutableDigest: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    childExecutableSource: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["selected", "command-line-tools"],
    },
    filesystemPolicy: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["native-root-union-v1", "native-workspace-rw-v1"],
    },
    workspaceAccess: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["read-only-outside-private-state", "read-write"],
    },
    privateStateAccess: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["read-write"],
    },
    // #4068: the directories granted to a confined Windows tree's own SID (private state, the
    // supervisor copy, a native run's workspace and, for the one launch that rewrites their entries,
    // the runtime and ripgrep), and how the tree reaches its workspace. Counts only.
    windowsTreeGrantCount: { type: "integer", dataClass: "count", required: false },
    windowsPathOmittedCount: { type: "integer", dataClass: "count", required: false },
    windowsWorktreeAccess: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["tree-modify", "capability-read", "none"],
    },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["runtime-confinement"],
  proofIds: ["runtime.confinement.spawned.emitted-line"],
  releaseImpact: "patch",
});

// The time between a run's policy and its confined process was not accounted for.
export const RUNTIME_LAUNCH_PHASE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.launch.phase-settled",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeActivityOperations.recordLaunchPhase",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "payload-attestation",
        "supervisor-preparation",
        "windows-search-path",
        "tree-spawn",
      ],
    },
    durationMs: { type: "integer", dataClass: "duration", required: true },
    windowsPathOmittedCount: { type: "integer", dataClass: "count", required: false },
    windowsPathMissingCount: { type: "integer", dataClass: "count", required: false },
    windowsPathFilesystemFailureCount: { type: "integer", dataClass: "count", required: false },
    windowsPathAclFailureCount: { type: "integer", dataClass: "count", required: false },
    windowsPathDeadlineExceeded: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["runtime-confinement"],
  proofIds: ["coding-runtime.launch.phase-settled.emitted-line"],
  releaseImpact: "patch",
});

export interface WindowsSearchPathLaunchPhase {
  readonly phase: "windows-search-path";
  readonly windowsPathOmittedCount: number;
  readonly windowsPathMissingCount: number;
  readonly windowsPathFilesystemFailureCount: number;
  readonly windowsPathAclFailureCount: number;
  readonly windowsPathDeadlineExceeded: boolean;
}

export function recordLaunchPhase(
  sink: ServerLogSink,
  runId: string,
  phase:
    "payload-attestation" | "supervisor-preparation" | "tree-spawn" | WindowsSearchPathLaunchPhase,
  startedAtMs: number,
): void {
  sink.write(
    activityLogEvent(
      RUNTIME_LAUNCH_PHASE_OPERATION,
      { correlationId: runId, level: "info" },
      {
        ...(typeof phase === "string" ? { phase } : phase),
        durationMs: Math.max(0, Date.now() - startedAtMs),
      },
    ),
  );
}

// #4068 B1 crash rule: a confined Windows launch that found no other live run removed the tree
// entries crashed supervisors left on its granted directories; since #4495 it also removes the
// per-run profiles of runs whose supervisor is gone. Counts only; recorded when a sweep removed or
// failed to remove something (ADR-0043 D18).
export const RUNTIME_CONFINEMENT_STALE_GRANTS_SWEPT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.confinement.stale-grants-swept",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.shared.runtimeConfinementStaleGrantsSwept",
  fields: {
    backend: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["windows-wfp", "windows-appcontainer"],
    },
    removedEntryCount: { type: "integer", dataClass: "count", required: true },
    failedCount: { type: "integer", dataClass: "count", required: true },
    removedProfileCount: { type: "integer", dataClass: "count", required: true },
    failedProfileCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  diagnosticWhen: [
    { field: "failedCount", positive: true },
    { field: "failedProfileCount", positive: true },
  ],
  failureClasses: ["runtime-confinement"],
  proofIds: ["runtime.confinement.stale-grants-swept.emitted-line"],
  releaseImpact: "patch",
});

// #4495: the root exit code of a confined Windows tree, from the supervisor's reap proof, for a
// normal and an abnormal end alike. A number only: never a message, a path or a command line.
export const RUNTIME_CONFINEMENT_TREE_REAPED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.confinement.tree-reaped",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.shared.runtimeConfinementTreeReaped",
  fields: {
    backend: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["windows-wfp", "windows-appcontainer"],
    },
    rootExitCode: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["runtime-confinement"],
  proofIds: ["runtime.confinement.tree-reaped.emitted-line"],
  releaseImpact: "patch",
});

export const GIT_VERIFIED_COMMIT_AUTHORITY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.verified-commit.authority",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.shared.gitVerifiedCommitAuthority",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["retained", "read"],
    },
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    proposalId: {
      type: "string",
      dataClass: "opaque-id",
      required: false,
      maxLength: 128,
    },
    headSha: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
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
  analyzerProjection: "timeline",
  failureClasses: ["verified-commit-authority"],
  proofIds: ["git.verified-commit.authority.emitted-line"],
  releaseImpact: "patch",
});

export const GIT_CI_REPAIR_BUDGET_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.ci-repair.budget",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.shared.gitCiRepairBudget",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "read",
        "accept",
        "begin",
        "charge",
        "settle",
        "admission",
        "availability",
        "prompt-admission",
      ],
    },
    status: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["available", "recorded", "replayed", "blocked"],
    },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["blocked"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "authority-denied",
        "invalid-binding",
        "invalid-input",
        "stale-revision",
        "clock-drift",
        "deadline-exhausted",
        "tool-budget-exhausted",
        "attempt-budget-exhausted",
        "storage-capacity",
        "attempt-active",
        "attempt-replayed",
        "attempt-missing",
        "recovery-required",
        "storage-unavailable",
        "ci-observation-required",
      ],
    },
    runId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    attemptId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    attemptRunId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    attemptStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["active", "succeeded", "failed", "interrupted"],
    },
    attemptKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["workspace-edit", "verification", "commit"],
    },
    failureSignatureDigest: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    headSha: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    baseSha: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    taskDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    remoteDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    prNumber: { type: "integer", dataClass: "count", required: false },
    revision: { type: "integer", dataClass: "count", required: false },
    attemptCount: { type: "integer", dataClass: "count", required: false },
    failedAttemptCount: { type: "integer", dataClass: "count", required: false },
    toolCallCount: { type: "integer", dataClass: "count", required: false },
    deadlineMs: { type: "integer", dataClass: "count", required: false },
    maxRuntimeMs: { type: "integer", dataClass: "duration", required: false },
    maxToolCalls: { type: "integer", dataClass: "count", required: false },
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
  analyzerProjection: "timeline",
  failureClasses: ["git-ci-repair-budget"],
  proofIds: ["git.ci-repair.budget.emitted-line"],
  releaseImpact: "patch",
});

// How long a Windows start check took until its verdict. The limit after which a silent program is
// given up on is only as good as the measured times of healthy computers.
export const RUNTIME_WINDOWS_START_CHECK_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.windows-start-check.completed",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.windowsProgramProbe.verdict",
  fields: {
    program: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["runtime-supervisor", "text-reader", "step-node"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["started", "probe-mismatch", "probe-silent-exit", "probe-waiting"],
    },
    durationMs: { type: "integer", dataClass: "duration", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["runtime.windows-start-check.completed.emitted-line"],
  releaseImpact: "patch",
});

// Windows Coding runs whose pinned process supervisor cannot start (application control such as
// AppLocker or WDAC blocks it, or it is missing), or whose project the person set to the conditions
// of OpenCode alone (`chosen-standalone`), run as plain child processes guarded only by
// Keiko's own controls (ADR-0043 D21, #4931). One line says the guard is unavailable and why.
export const RUNTIME_PROCESS_GUARD_UNAVAILABLE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.process-guard.unavailable",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.windowsUnguardedRuntime.fallback",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "missing",
        "policy-refused",
        "chosen-standalone",
        "spawn-refused",
        "stopped-before-start",
        "probe-failed",
        "probe-waiting",
        "probe-timeout",
        "probe-mismatch",
        "probe-silent-exit",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["runtime.process-guard.unavailable.emitted-line"],
  releaseImpact: "patch",
});

// The end of such an unguarded tree: whether the root exit and the descendant sweep proved it gone.
export const RUNTIME_UNGUARDED_TREE_REAPED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.process-guard.unguarded-reap",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.windowsUnguardedRuntime.reap",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["proven", "root-only", "unproven"],
    },
    rootOnlyReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["early-exit", "table-denied", "unlinked-process"],
    },
    // The first stage of the stop that gave no proof, only on an unproven end.
    unprovenStage: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "root-alive",
        "root-unverified",
        "table-unreadable",
        "descendants-alive",
        "root-unidentified",
      ],
    },
    trackedDescendantCount: { type: "integer", dataClass: "count", required: true },
    killedDescendantCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["runtime.process-guard.unguarded-reap.emitted-line"],
  releaseImpact: "patch",
});

// A cleanup check on the original Windows job cannot supply a root exit code.
export const RUNTIME_WINDOWS_JOB_RECONCILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.confinement.job-reconciled",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.nativeRuntimeProcessBackend.reconcileWindowsJob",
  fields: {
    proofSource: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["helper", "process-table"],
    },
    timeoutPhase: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["before-dispatch", "after-dispatch", "process-table"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["proven", "root-only", "unproven"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["runtime-confinement"],
  proofIds: ["runtime.confinement.job-reconciled.emitted-line"],
  releaseImpact: "patch",
});
