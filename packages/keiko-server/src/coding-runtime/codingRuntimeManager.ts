import {
  approvalRequestIsLive,
  approvalRequestSignal,
  carryApprovalRequest,
} from "./approvalRequest.js";
import { recordLaunchPhase } from "./codingRuntimeActivityOperations.js";
import type { RuntimeSandboxObservation } from "./runtimeSandboxObservation.js";
import type { CodingRunPauseKeep } from "./codingRunPauseHold.js";
import { gitHubNativeReviewDigest } from "../github/reviewApprovalDigest.js";
import { bindSecurityLogCorrelation } from "@oscharko-dev/keiko-security";
import { isGitHubReviewConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { PortableTreeAttestationError } from "@oscharko-dev/keiko-security/portable-tree-attestation";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { processServerLogSink } from "../process-log-sink.js";
import {
  recordReapStage,
  reportRuntimeCleanupFailure,
  type RuntimeReapOutcome,
  type RuntimeReapStage,
} from "./codingRuntimeReapEvidence.js";
import { draftPendingApprovalReview } from "./productionDraftDeliveryRuntime.js";
import { createHash } from "node:crypto";
import { isDenied, type WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { Readable } from "node:stream";

import {
  CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS,
  validateCodingWorkbenchRuntimeApprovalReviewChannelPayload,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import {
  isSessionReadFailureCode,
  type SessionReadFailureCode,
} from "./opencodeReadinessFailure.js";
import {
  CODING_SESSION_READ_FAILURE_CODES,
  type CodingWorkbenchStartupMemoryWaitReason,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  CODING_WORKBENCH_SCHEMA_VERSION,
  decideCodingWorkbenchActionForMode,
  isCodingWorkbenchModeWidening,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  validateCodingWorkbenchPermissionRequest,
  validateCodingWorkbenchRuntimeEvent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-validation";
import type {
  CodingWorkbenchActionClass,
  CodingWorkbenchConnectorScope,
  CodingWorkbenchMode,
  CodingWorkbenchNativeActionChange,
  CodingWorkbenchNativeActionReview,
  CodingWorkbenchModelSource,
  CodingWorkbenchPermissionRequest,
  CodingWorkbenchPolicyResourceScope,
  CodingWorkbenchRuntimeEvent,
  CodingWorkbenchRuntimePendingApprovalReview,
  CodingWorkbenchVerificationPreview,
  CodingWorkbenchRuntimeSource,
  CodingWorkbenchSupervisedActionKind,
  CodingWorkbenchSupervisedPolicyReason,
} from "@oscharko-dev/keiko-contracts";
import { buildSandboxEnv, collectSensitiveEnvValues } from "@oscharko-dev/keiko-tools";
import type { LongLivedRuntimeEgressPolicy } from "@oscharko-dev/keiko-sandbox";

import { createDeadlineCancellation, isCancellation } from "../editor/languageCancellation.js";
import {
  evaluatePortableSidecarAvailability,
  type PortableSidecarAvailabilityInput,
  type PortableSidecarRuntimeVerification,
} from "../update-portable-sidecar-verification.js";
import {
  inspectStagedSidecarPayload,
  inspectStagedSidecarPayloadAsync,
} from "../update-portable-sidecar-staging-verification.js";
import {
  decideSupervisedFileEdit,
  decideSupervisedMutation,
  decideSupervisedVerificationCommand,
  resolveEditTargetRealPath,
  type SupervisedCodingDecision,
  type SupervisedCodingFileEditRequest,
} from "./supervisedCodingPolicy.js";
import {
  createInMemorySupervisedCodingApprovalStore,
  supervisedCodingApprovalScopeDigest,
  supervisedCodingTaskScopeDigest,
  type SupervisedCodingApprovalBinding,
  type SupervisedCodingApprovalBindingOnce,
  type SupervisedCodingApprovalBindingTask,
  type SupervisedCodingApprovalClaim,
  type SupervisedCodingApprovalStore,
  type SupervisedCodingConsumedApproval,
  type SupervisedCodingIssuedApproval,
} from "./supervisedCodingApprovalStore.js";
import {
  parseCodingSidecarEventLine,
  type SidecarHealthEvent,
  type SidecarNativeAction,
  type SidecarPermissionEvent,
} from "./codingSidecarEventParser.js";
import {
  codingToolVerificationApprovalTargetId,
  type CodingToolApprovalBridge,
} from "./codingToolApprovalBridge.js";
import {
  contentFreeErrorClass,
  describeError,
  emitServerDiagnostic,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { definedActivityFields } from "../activity-line-fields.js";
import {
  CLOSED_RUNTIME_LAUNCH_PROFILE,
  createRuntimeProcessSupervisor,
  type NativeRuntimeResourceLimitReason,
  type RuntimeProcessSupervisor,
  type RuntimeProcessTree,
  type RuntimeQualificationIdentity,
  type RuntimeReapReceipt,
  type RuntimeRootExitReceipt,
  type RuntimeShutdownReceipt,
  type RuntimeSpawnAdmission,
  type RuntimeSupervisorLaunchRequest,
  type RuntimeSupervisorSpawnResult,
  type RuntimeTreeExitResult,
} from "./runtimeProcessSupervisor.js";
import {
  createCodingRuntimeLineParser,
  createCodingRuntimeProcessSummaryAccumulator,
  createCodingRuntimeStartupStderr,
  createCodingRuntimeStderrDrainer,
  type CodingRuntimeLineParser,
  type CodingRuntimeProcessSummary,
  type CodingRuntimeProcessSummaryAccumulator,
  type CodingRuntimeStartupStderr,
  startupFailureCode,
  type WindowsStartupPaths,
  type CodingRuntimeStderrDrainer,
  type CodingRuntimeStderrSummary,
} from "./codingRuntimeProcessIo.js";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import {
  supervisorRefusalFailureCode,
  type SupervisorRefusalFailureCode,
} from "./supervisorRefusal.js";

export type CodingRuntimeAdapterKind = "opencode-compatible" | "codex-cli";

export type CodingRuntimeFailureCode =
  | NativeRuntimeResourceLimitReason
  | "adapter-profile-mismatch"
  | "authority-resolution-failed"
  | "archive-digest-mismatch"
  | "env-secret-denied"
  | "egress-unqualified"
  | "executable-tree-digest-mismatch"
  // The gateway challenge failed: the route refused the challenge request, it never arrived, or a
  // challenge precondition was missing (#3603). Not a protocol schema mismatch.
  | "gateway-challenge-failed"
  | "gateway-non-loopback"
  // #3565: launch-resolution refusals that used to be bare Errors (see launchFailure.ts).
  | "host-unavailable"
  | "model-unavailable"
  | "mcp-server-unavailable"
  | "repository-unavailable"
  | "git-unavailable"
  | "workspace-unqualified"
  // #4068: a confined Windows run outside a Keiko-managed worktree, or one on another volume.
  | "workspace-location-unsupported"
  | "workspace-volume-unsupported"
  | "unprotected-choice-required"
  // #4068: the Windows runtime supervisor refused the launch and named the step (see
  // supervisorRefusal.ts); the start settles with that cause instead of the internal error.
  | SupervisorRefusalFailureCode
  // #4774: Windows refused the confined runtime's first path lookup.
  | "runtime-path-lookup-denied"
  | "payload-missing"
  | "platform-unsupported"
  | "protocol-schema-mismatch"
  | SessionReadFailureCode
  | "qualification-missing"
  | "redistribution-unapproved"
  | "runtime-version-mismatch"
  | "runtime-already-running"
  | "runtime-crashed"
  | "runtime-egress-unenforceable"
  | "runtime-run-mismatch"
  | "runtime-profile-open"
  | "runtime-reap-unproven"
  | "runtime-state-unavailable"
  | "runtime-unqualified"
  | "sidecar-missing"
  | "sidecar-unmanaged"
  | "signature-unverified"
  | "spawn-failed"
  | "start-aborted"
  | "start-timeout"
  // The admitted managed workspace root no longer re-proves at the spawn boundary (#3347 owner P1).
  | "workspace-root-denied";

export type CodingRuntimeStatus =
  "ready" | "recovery-required" | "restart-denied" | "starting" | "stopped" | "stopping";

/** An interactive approval remains current through admission, independently of the connection. */
export interface CodingRuntimeAdmissionAuthority {
  readonly ownerId?: string | undefined;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
}

export interface CodingRuntimeStartupObservation {
  readonly ownerId: string;
  readonly requestId: string;
}

export interface CodingRuntimeLaunchRequest {
  readonly onVerificationRoot?: ((pid: number) => () => void) | undefined;
  readonly onWindowsRoot?: RuntimeSpawnAdmission["onWindowsRoot"];
  readonly runId: string;
  /** Opaque backend-owned 128-bit process-tree recovery identity (32 lowercase hex chars). */
  readonly recoveryHandle?: string | undefined;
  readonly treeBindingId: string;
  /** Exact digest of the server-minted Authority Envelope retained for this run. */
  readonly authorityEnvelopeDigest: string;
  readonly taskRef: string;
  readonly adapterKind: CodingRuntimeAdapterKind;
  readonly runtimeSource: CodingWorkbenchRuntimeSource;
  readonly modelSource: CodingWorkbenchModelSource;
  readonly requestedMode: CodingWorkbenchMode;
  readonly effectiveMode: CodingWorkbenchMode;
  readonly workspaceRoot: string;
  readonly executablePath: string;
  readonly managedRoot: string;
  readonly gatewayUrl: string;
  readonly modelProfileId: string;
  readonly args: readonly string[];
  readonly inheritedEnvAllowlist: readonly string[];
  readonly shutdownTimeoutMs: number;
  readonly startTimeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly startupAuthority?: CodingRuntimeAdmissionAuthority | undefined;
  readonly startupObservation?: CodingRuntimeStartupObservation | undefined;
  /** The person chose for this project that its runs work like OpenCode alone on Windows. */
  readonly windowsSandboxDeclined?: true | undefined;
  /** Record actual protection on the owned tree before startup can be interrupted. */
  readonly onProcessGuardUnavailable?: ((windowsProcessTracking?: true) => void) | undefined;
  /**
   * Holds the run's folder while an action of Keiko outlives the run's process. Asked before the
   * run's end is reported; the returned release runs once the clean-up is finished.
   */
  readonly holdFinishingWorkspace?: (() => () => void) | undefined;
  readonly confinement?: RuntimeQualificationIdentity | undefined;
}

export type CodingRuntimeStartResult =
  | {
      readonly ok: true;
      readonly runId: string;
      readonly status: "ready";
      readonly processGuardUnavailable?: true | undefined;
      readonly windowsProcessTracking?: true | undefined;
    }
  | {
      readonly ok: false;
      readonly failureCode: CodingRuntimeFailureCode;
      readonly retryable: boolean;
      /** The host observed caller cancellation before native start and released the prepared run. */
      readonly callerCancelledBeforeNativeStart?: true;
      /** What ended the start, when only its process end is unproven (#4944). */
      readonly observedFailureCode?: CodingRuntimeFailureCode;
    };

export type CodingRuntimeHealthReport =
  | { readonly status: "stopped" }
  | {
      readonly status: "ready" | "starting" | "stopping";
      readonly activeRunId: string;
      /** The run's process has provably ended; only its clean-up is still being repeated. */
      readonly cleanupPending?: true;
    }
  | {
      readonly status: "restart-denied";
      readonly activeRunId: string;
      readonly failureCode: "runtime-crashed";
      readonly restartDenied: true;
    }
  | {
      readonly status: "recovery-required";
      readonly activeRunId: string;
      readonly failureCode: "runtime-reap-unproven";
      readonly restartDenied: true;
    };

export type CodingRuntimeStopResult =
  | { readonly ok: true; readonly status: "stopped" }
  | {
      readonly ok: false;
      readonly failureCode: "runtime-reap-unproven" | "runtime-run-mismatch";
      readonly retryable: false;
    };

/**
 * A succeeded run held for the post-completion undo window (#3904 AC3): its authority is revoked
 * but its process tree is kept until `stop` reaps it. A runtime that could not be held was stopped
 * instead, and answers like `stop`.
 */
export type CodingRuntimeHoldResult =
  { readonly ok: true; readonly status: "held" } | CodingRuntimeStopResult;

export interface CodingRuntimeRunResult {
  readonly status: "cancelled" | "failed" | "signalled" | "succeeded";
  readonly exitCode: number | null;
  readonly output: CodingRuntimeProcessSummary;
  readonly error: CodingRuntimeProcessSummary;
  /** Process supervisor evidence used to choose the durable, body-free failure code. */
  readonly resourceLimitReason?: NativeRuntimeResourceLimitReason | undefined;
}

export type CodingRuntimePauseResult =
  | {
      readonly ok: true;
      readonly paused: boolean;
      readonly effectiveMode?: CodingWorkbenchMode | undefined;
    }
  | {
      readonly ok: false;
      readonly failureCode:
        | "authority-expired"
        | "authority-resolution-failed"
        | "runtime-run-mismatch"
        | "runtime-stopped";
      readonly retryable: false;
    };

export interface CodingRuntimeApprovalIssueRequest {
  readonly runId: string;
  readonly requestId: string;
  readonly actionKind: CodingWorkbenchSupervisedActionKind;
  readonly connectorScopes?: readonly CodingWorkbenchConnectorScope[] | undefined;
  readonly approvedByUserId: string;
  readonly ttlMs?: number | undefined;
  /** A reusable grant is limited to routine contained edits and verification commands. */
  readonly grantScope?: "once" | "task" | undefined;
  /** Stable server-approved command identity for a reusable verification grant. */
  readonly commandTemplateId?: string | undefined;
  /** Server-classified argument shapes for a reusable verification grant. */
  readonly safeArgumentClasses?: readonly string[] | undefined;
  /**
   * The runtime revision the operator's decision was bound to (#2387). Informational for
   * downstream governed-action projections; deliberately NOT part of the approval scope digest,
   * so issue/consume binding semantics are unchanged.
   */
  readonly boundRevision?: number | undefined;
}

/** A human's "no" to one ask of one run (owner decision 2026-09-26, ADR-0124 D6). */
export interface CodingRuntimeApprovalDeclineRequest {
  readonly runId: string;
  readonly requestId: string;
  readonly actionKind: CodingWorkbenchSupervisedActionKind;
  /**
   * `queue-full`: the ask was refused because the run's approval queue was full. It ends the
   * proposal's wait like a decline but is never recorded as a person's "no".
   */
  readonly cause?: "queue-full" | undefined;
}

export type CodingRuntimeApprovalIssueResult =
  | {
      readonly ok: true;
      readonly approval: SupervisedCodingApprovalClaim;
      readonly approvalDigest: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly ok: false;
      readonly failureCode:
        "approval-activation-failed" | "runtime-run-mismatch" | "runtime-stopped";
      readonly retryable: false;
    };

/** Maps a verifier id and the run's correlation id to the approval card's preview. */
/** What a pending verification ask shows, and the digest of the plan that was shown. */
export interface CodingVerificationPreviewResult {
  readonly preview: CodingWorkbenchVerificationPreview;
  /** Set only when command lines were shown; the approval is then bound to it. */
  readonly planDigest?: string | undefined;
}

export type CodingVerificationPreviewPort = (
  verifierId: string,
  runId: string,
  ask: {
    /** The ask's own tool call, which a shown command is bound to. */
    readonly actionId?: string | undefined;
    /** The package folder the ask named; absent means the workspace root. */
    readonly packageDir?: string | undefined;
  },
) => CodingVerificationPreviewResult;

export interface CodingRuntimeManagerDeps {
  readonly supervisor?: RuntimeProcessSupervisor | undefined;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly now?: (() => number) | undefined;
  readonly nowIso?: (() => string) | undefined;
  readonly approvalStore?: SupervisedCodingApprovalStore | undefined;
  readonly codingToolApprovals?: CodingToolApprovalBridge | undefined;
  /**
   * What a pending governed verification ask would run, for the approval card (ADR-0124 D6). Reads
   * the project, never executes or logs; absent leaves the card on its class label.
   */
  readonly verificationPreview?: CodingVerificationPreviewPort | undefined;
  readonly onRuntimeEvent?: ((event: CodingWorkbenchRuntimeEvent) => void) | undefined;
  readonly onSandboxAttestation?:
    ((runId: string, attestation: RuntimeSandboxObservation) => void) | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  /** The Activity Log port; the process-wide sink by default. */
  readonly activityLog?: ServerLogSink | undefined;
  readonly openCodeLifecycleAdapter?: OpenCodeLifecycleAdapter | undefined;
  readonly codexLifecycleAdapter?: CodexLifecycleAdapter | undefined;
  /** Existing, server-owned local-secret root; Codex state is derived beneath it per run. */
  readonly codexLocalSecretRoot?: string | undefined;
  readonly resolveWorkspaceRootAccess?: (() => WorkspaceRootAccess | undefined) | undefined;
  /** Server-owned exact starting authority check; never supplied by a wire launch request. */
  readonly canSpawnRuntime?: ((request: CodingRuntimeLaunchRequest) => boolean) | undefined;
  /**
   * Server-side egress verifier. Its receipt attests to network enforcement; environment
   * projection is configuration only and is never treated as confinement.
   */
  readonly qualifyCodexEgress?:
    ((request: CodingRuntimeLaunchRequest) => ReviewedCodexEgressPolicy | undefined) | undefined;
  readonly portableRuntimeResolver?:
    | ((request: CodingRuntimeLaunchRequest) =>
        | {
            readonly verification: PortableSidecarRuntimeVerification;
            readonly resourceRoot: string;
            readonly target: PortableSidecarAvailabilityInput["target"];
            readonly admission?: PortableRuntimeAdmissionPolicy | undefined;
          }
        | undefined)
    | undefined;
  readonly revokeRuntime: (runId: string) => boolean | Promise<boolean>;
  readonly abortInFlightActions: (runId: string) => boolean | Promise<boolean>;
  readonly markRuntimeRecoveryRequired: (runId: string) => boolean | Promise<boolean>;
  readonly releaseRuntimeAfterReap: (
    runId: string,
    receipt: RuntimeReapReceipt,
  ) => boolean | Promise<boolean>;
  readonly releaseRuntimeAfterRootExit?:
    ((runId: string, receipt: RuntimeRootExitReceipt) => boolean | Promise<boolean>) | undefined;
}

export interface OpenCodeLifecycleHandshakeRequest {
  readonly runId: string;
  readonly startupOutput: OpenCodeStartupOutput;
  readonly onPermission: (event: SidecarPermissionEvent) => void;
  /** Cancellation at the launch's original startup deadline, or earlier on Stop. */
  readonly signal?: AbortSignal | undefined;
  /** Configured per-request limit for the retained OpenCode HTTP client. */
  readonly timeoutMs: number;
}

export interface OpenCodeStartupOutput {
  readonly nextLine: (signal?: AbortSignal) => Promise<string>;
}

export interface OpenCodeLifecyclePrepareRequest {
  readonly runId: string;
  readonly executablePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly verification: PortableSidecarRuntimeVerification;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs: number;
}

/**
 * The prepare refusal of a run whose MCP relays found no room for all of its servers (#4698 review):
 * a capacity the next start may find free, so the start fails as retryable and unavailable.
 */
export const OPENCODE_PREPARE_RELAY_CAPACITY = "mcp-relay-capacity";

export type OpenCodeLifecyclePrepareResult =
  | {
      readonly ok: true;
      readonly env?: Readonly<Record<string, string>> | undefined;
      readonly parentLifetime?: "stdin-eof" | undefined;
    }
  | { readonly ok: false; readonly reason: string };

export interface OpenCodeLifecycleMonitorRequest {
  readonly runId: string;
  readonly onFailure: () => void;
}

export interface OpenCodeLifecycleAdapter {
  prepare?: (request: OpenCodeLifecyclePrepareRequest) => Promise<OpenCodeLifecyclePrepareResult>;
  handshake(
    request: OpenCodeLifecycleHandshakeRequest,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  monitor?: ((request: OpenCodeLifecycleMonitorRequest) => (() => void) | undefined) | undefined;
  /** A stop began: called before anything is revoked, so reads the stop would break close first. */
  beginStop?: ((runId: string) => void) | undefined;
  /**
   * Ends the turn in flight of a stopping run. Called once everything the run may do is revoked and
   * before its process ends; it bounds its own wait, and the process ends whatever it answers.
   */
  quiesce?: ((runId: string) => Promise<void>) | undefined;
  /**
   * Ends every action of Keiko itself (a check, an edit, Git) that still works for a run whose
   * process end is not proven. True once none of them can write any more; safe to repeat.
   */
  endActions?: ((runId: string, signal: AbortSignal) => Promise<boolean>) | undefined;
  dispose?:
    | ((
        runId: string,
        signal?: AbortSignal,
        settlement?: OpenCodeLifecycleSettlement,
      ) => boolean | Promise<boolean>)
    | undefined;
}

/**
 * How the run ended, handed to the lifecycle at disposal (S02, #3904): `succeeded` only for an
 * orderly stop the orchestrator requested after the run's work ended normally. Any teardown the
 * manager began itself (an unexpected exit, a reconcile) reports `failed`, so a state the runtime
 * left mid-turn is never taken for a settled one.
 */
export interface OpenCodeLifecycleSettlement {
  /** A root-only Windows receipt cannot retire checks still owned by descendants. */
  readonly rootOnly?: true | undefined;
  readonly terminalStatus: CodingRuntimeTerminalStatus;
  readonly stopOrigin?: "app-shutdown" | undefined;
}

/**
 * Server-private lifecycle boundary for a reviewed Codex app-server composition.
 * It receives an already supervisor-owned process tree; it cannot spawn or kill one.
 *
 * As of 2026-08-28, no production implementation of this interface is wired into
 * `deps.ts` (`grep -c codexLifecycleAdapter` returns 0). A composition-level
 * factory already exists — `createCodexRuntimeComposition` in
 * `codexRuntimeComposition.ts` builds a full `CodexLifecycleAdapter` and is
 * unit-tested — but nothing constructs it in production: there is no Codex
 * counterpart to `productionOpenCodeBackend.ts` calling
 * `createOpenCodeRuntimeComposition`, nor to `resolveProductionOpenCodeActivation`
 * wired into `deps.ts` for OpenCode. This is intentional: Codex subscription
 * activation is deferred for this release per
 * `docs/adr/ADR-0163-self-contained-release-qualified-coding-runtime.md` D6, and
 * `startAfterPreflight` correctly fails closed with `"redistribution-unapproved"`
 * when `codexLifecycleAdapter` is undefined. This interface and
 * `codexRuntimeComposition.ts` (which has no production importer) are a
 * deliberate composition seam, not dead code — do not delete either. Before
 * Codex activation ever ships, see #3316 (KEIKO-0602, KEIKO-0671) for the
 * production wiring and `prepare()` sandbox/approval-policy prerequisites.
 */
export interface CodexLifecycleAdapter {
  qualify(request: CodexLifecycleCheckRequest): Promise<CodexLifecycleCheckResult>;
  inspectProfile(request: CodexLifecycleCheckRequest): Promise<CodexLifecycleCheckResult>;
  prepare(request: CodexLifecyclePrepareRequest): Promise<CodexLifecyclePrepareResult>;
  attach(request: CodexLifecycleAttachRequest): Promise<CodexLifecycleAttachment>;
  dispose(runId: string): boolean | Promise<boolean>;
}

export interface ReviewedCodexEgressPolicy {
  readonly verified: boolean;
  readonly receipt: string;
  /** Direct egress is denied unless the server-side verifier has explicitly approved it. */
  readonly directEgress: "disabled" | "approved";
  readonly httpsProxy?: string | undefined;
  readonly noProxy?: string | undefined;
  /** Canonical readable CA bundle beneath the server-owned config root. */
  readonly caBundlePath?: string | undefined;
  readonly serverConfigRoot?: string | undefined;
}

export interface CodexLifecycleCheckRequest {
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export type CodexLifecycleCheckResult = { readonly ok: true } | { readonly ok: false };

export interface CodexLifecyclePrepareRequest extends CodexLifecycleCheckRequest {
  readonly stateRoot: string;
}

export type CodexLifecyclePrepareResult =
  { readonly ok: true; readonly stateRoot: string } | { readonly ok: false };

export interface CodexLifecycleAttachRequest extends CodexLifecycleCheckRequest {
  readonly tree: RuntimeProcessTree;
}

export type CodexLifecycleAttachment =
  { readonly ok: true; readonly detach: () => boolean | Promise<boolean> } | { readonly ok: false };

export interface CodingRuntimeSidecarLaunchTarget {
  readonly managedRoot: string;
  readonly executablePath: string;
  readonly runtimeName: string;
  readonly payloadSha256Prefix: string;
}

export type CodingRuntimeSidecarLaunchTargetResult =
  { readonly ok: true; readonly target: CodingRuntimeSidecarLaunchTarget } | FailureResult;

interface NormalizedCodingRuntimeManagerDeps extends CodingRuntimeManagerDeps {
  readonly supervisor: RuntimeProcessSupervisor;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly now: () => number;
  readonly nowIso: () => string;
  readonly approvalStore: SupervisedCodingApprovalStore;
  readonly codingToolApprovals: CodingToolApprovalBridge | undefined;
  readonly verificationPreview: CodingVerificationPreviewPort | undefined;
  readonly onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void;
  readonly onSandboxAttestation:
    ((runId: string, attestation: RuntimeSandboxObservation) => void) | undefined;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly activityLog: ServerLogSink;
  readonly openCodeLifecycleAdapter: OpenCodeLifecycleAdapter | undefined;
  readonly codexLifecycleAdapter: CodexLifecycleAdapter | undefined;
  readonly codexLocalSecretRoot: string | undefined;
  readonly resolveWorkspaceRootAccess: (() => WorkspaceRootAccess | undefined) | undefined;
  readonly canSpawnRuntime: ((request: CodingRuntimeLaunchRequest) => boolean) | undefined;
  readonly qualifyCodexEgress:
    ((request: CodingRuntimeLaunchRequest) => ReviewedCodexEgressPolicy | undefined) | undefined;
  readonly portableRuntimeResolver: CodingRuntimeManagerDeps["portableRuntimeResolver"];
}

type CodingRuntimeTerminalStatus = Extract<
  CodingRuntimeRunResult["status"],
  "cancelled" | "failed" | "succeeded"
>;

/** Only a ready native runtime that no teardown has reached can keep its process for undo. */
function holdable(active: ActiveRuntime): boolean {
  return (
    active.openCodeLifecycleAdapter !== undefined &&
    active.status === "ready" &&
    !active.stopRequested &&
    !active.tearingDown &&
    active.stopPromise === undefined
  );
}

function mostSevereTerminalStatus(
  current: CodingRuntimeTerminalStatus,
  requested: CodingRuntimeTerminalStatus,
): CodingRuntimeTerminalStatus {
  if (current === "failed" || requested === "failed") return "failed";
  if (current === "cancelled" || requested === "cancelled") return "cancelled";
  return "succeeded";
}

// #3099 R8 P2 (+ R9 S3358 refactor): merges an exit-derived status with the client's requested
// terminal status so an explicit client "failed" folded onto a crash teardown remains
// authoritative. "signalled" (code=null) stays "signalled" unless the client requested "failed"
// — cancelled is not more severe than a real signal exit.
function mergedExitStatus(
  exitStatus: CodingRuntimeRunResult["status"],
  requested: CodingRuntimeTerminalStatus,
): CodingRuntimeRunResult["status"] {
  if (exitStatus !== "signalled") return mostSevereTerminalStatus(exitStatus, requested);
  return requested === "failed" ? "failed" : "signalled";
}

export interface CodingRuntimeManager {
  /** Reserves startup capacity for a minted replacement before it becomes durable. */
  reserveStartup?(
    runId: string,
    signal: AbortSignal,
    observation?: CodingRuntimeStartupObservation,
  ): Promise<boolean>;
  startupMemoryWait?(
    observation: CodingRuntimeStartupObservation,
  ): CodingWorkbenchStartupMemoryWaitReason | undefined;
  start(
    request: CodingRuntimeLaunchRequest,
  ): CodingRuntimeStartResult | Promise<CodingRuntimeStartResult>;
  issueApproval(request: CodingRuntimeApprovalIssueRequest): CodingRuntimeApprovalIssueResult;
  /**
   * Releases the server-side wait of a declined Git stage, commit, push or pull-request proposal:
   * the server itself raised that ask, so no child process is there to be told, and without the
   * decline the call would hold until the approval ceiling (ADR-0124 D6). Answers whether the ask
   * was one of the active run's server-raised proposals and its decline was recorded.
   */
  declineApproval?(request: CodingRuntimeApprovalDeclineRequest): boolean;
  /**
   * Drops the review kept for an ask that was answered, whichever way and by whom: the change it
   * shows takes the room of the next one. An ask nobody answers drops with its expiry.
   */
  releaseApprovalReview(runId: string, requestId: string): void;
  pause(runId: string): CodingRuntimePauseResult;
  resume(runId: string, requestedMode?: CodingWorkbenchMode): CodingRuntimePauseResult;
  /**
   * Keeps the run's paused calls held at its pause gate across a Resume until `release` runs
   * (#4698 review): a replacement task interrupts its predecessor before any held call of the
   * predecessor may go on, and `endPredecessor` (called once the predecessor's turn is terminal)
   * ends every call that entered until then. Absent, or `undefined`, for a run without a gate.
   */
  keepPauseHold?(runId: string): CodingRunPauseKeep | undefined;
  stop(
    runId: string,
    resultStatus?: CodingRuntimeTerminalStatus,
    origin?: OpenCodeLifecycleSettlement["stopOrigin"],
  ): Promise<CodingRuntimeStopResult>;
  /**
   * Ends a settled healthy run without terminating its native runtime (#3904 AC3): every run
   * authority is revoked exactly as for a stop, and the process tree stays for the undo window until
   * `stop` reaps it. A runtime that cannot be held is stopped instead.
   */
  hold?(runId: string, resultStatus?: "succeeded" | "failed"): Promise<CodingRuntimeHoldResult>;
  takeover(runId: string): Promise<CodingRuntimeStopResult>;
  reconcile(runId: string): Promise<CodingRuntimeStopResult>;
  health(runId?: string): CodingRuntimeHealthReport;
  /**
   * Runs `release` once the clean-up of an ended run is finished. False when none is open: the
   * caller then releases at once. The one way everything a run still owns outlives its process.
   */
  afterCleanup?(runId: string, release: CleanupRelease): boolean;
  /**
   * The reviewable changeset facts of the ask the operator is deciding about (#2802). Bound to both
   * the active run and the exact pending request id, so a stale panel or a foreign run can never
   * read a review, and it is served only over the authenticated app-session channel.
   */
  pendingApprovalReview(
    runId: string,
    requestId: string,
  ): CodingWorkbenchRuntimePendingApprovalReview | undefined;
  result(runId: string): CodingRuntimeRunResult | undefined;
}

export type CleanupRelease = () => void | Promise<void>;

interface PreflightOk {
  readonly ok: true;
  readonly executablePath: string;
  readonly managedRoot: string;
  readonly workspaceRoot: string;
}

interface FailureResult {
  readonly ok: false;
  readonly failureCode: CodingRuntimeFailureCode;
  readonly retryable: boolean;
}

interface RuntimeEventContext {
  readonly runId: string;
  readonly taskRef: string;
  readonly workspaceRoot: string;
  readonly runtimeSource: CodingWorkbenchRuntimeSource;
  readonly modelSource: CodingWorkbenchModelSource;
  readonly requestedMode: CodingWorkbenchMode;
  readonly effectiveMode: CodingWorkbenchMode;
}

interface ActiveRuntime {
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly context: RuntimeEventContext;
  effectiveMode: CodingWorkbenchMode;
  readonly tree: RuntimeProcessTree;
  readonly shutdownTimeoutMs: number;
  readonly approvalStore: SupervisedCodingApprovalStore;
  readonly issuedTaskApprovalMetadata: Map<string, IssuedTaskApprovalMetadata>;
  readonly codingToolApprovals: CodingToolApprovalBridge | undefined;
  readonly verificationPreview: CodingVerificationPreviewPort | undefined;
  readonly nowMs: () => number;
  readonly nowIso: () => string;
  readonly resolveWorkspaceRootAccess: (() => WorkspaceRootAccess | undefined) | undefined;
  readonly openCodeLifecycleAdapter: OpenCodeLifecycleAdapter | undefined;
  readonly codexLifecycleAdapter: CodexLifecycleAdapter | undefined;
  startupOutput: OpenCodeStartupMailbox | undefined;
  lifecycleMonitorDispose: (() => void) | undefined;
  codexDetach: (() => boolean | Promise<boolean>) | undefined;
  stdoutParser: CodingRuntimeLineParser | undefined;
  stderrDrainer: CodingRuntimeStderrDrainer | undefined;
  startupStderr?: CodingRuntimeStartupStderr | undefined;
  startupExitObserved?: boolean;
  startupFailureCode?: ReturnType<typeof startupFailureCode>;
  readonly outputSummary: CodingRuntimeProcessSummaryAccumulator;
  readonly errorSummary: CodingRuntimeProcessSummaryAccumulator;
  streamDrainComplete: Promise<boolean>;
  /**
   * The reviewable facts of every ask awaiting an operator decision (#2802), keyed by request id.
   * The runtime may queue several asks at once (OpenCode issues parallel native edits, #3897), and
   * the operator decides them one by one, so each keeps its own facts; the oldest entry is evicted
   * beyond the bound. Transient and run-local: it never enters a runtime event, a snapshot, the
   * SSE projection or evidence, because the paths are model-selected content (#2644).
   */
  pendingApprovalReviews: Map<string, KeptApprovalReview>;
  shutdownBarrierComplete: boolean;
  /** The folder of an unproven run is held until Keiko's own actions there have ended. */
  actionsHeld?: boolean;
  /**
   * The run's process has provably ended and its result stands, but a clean-up step is still owed
   * (#4944). The folder stays taken until a repeated clean-up succeeds, for at most `RUN_END_WAIT_MS`.
   */
  cleanup?: PendingCleanup | undefined;
  readonly holdFinishingWorkspace?: (() => () => void) | undefined;
  stopPromise: Promise<CodingRuntimeStopResult> | undefined;
  stopResultStatus: CodingRuntimeTerminalStatus;
  /** The first teardown was a `stop()` call, not an unexpected exit or a reconcile. */
  orderlyStop?: boolean;
  stopOrigin?: OpenCodeLifecycleSettlement["stopOrigin"];
  stopRequested: boolean;
  /**
   * Set synchronously by the FIRST teardown initiator (stop/takeover/reconcile OR handleExit) so
   * a concurrent second caller short-circuits instead of firing revokeAndTerminate / reapTree
   * a second time on the same ActiveRuntime. `stopPromise` alone dedupes only stop-vs-stop; a
   * crash-initiated teardown (handleExit → finalizeUnexpectedExit) previously did not set it,
   * so a client stop() racing an in-flight crash reap could enter the supervisor concurrently.
   * KEIKO-0402.
   */
  tearingDown: boolean;
  /**
   * Dedicated in-flight-reconcile promise. #3099 R4 P1: `tearingDown` alone cannot serialize
   * reconcile-vs-reconcile in the recovery-required state (both callers must be admitted, but
   * both must NOT enter `supervisor.reconcile` on the same tree). Both callers await this
   * shared promise instead of racing.
   */
  reconcilePromise: Promise<CodingRuntimeStopResult> | undefined;
  paused: boolean;
  status: CodingRuntimeStatus;
  sequence: number;
}

interface PendingCleanup {
  readonly since: number;
  /** The run's end was already reported, so the finished clean-up reports nothing further. */
  readonly announced: boolean;
  attempts: number;
  /** What waits for the finished clean-up: the folder, the run's record and authority, its owner. */
  readonly releases: CleanupRelease[];
}

/**
 * What waits for proof of a run's end waits at most this long: its folder, for an action of Keiko that
 * still ends there, and new pairings, for the look after an interrupted run (ADR-0141 D2).
 */
export const RUN_END_WAIT_MS = 60_000;
/** The pauses between repeated clean-ups; the last one repeats until the clean-up succeeds. */
const CLEANUP_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
/** The pauses between new proofs of an unproven end. Each one can start a slow process query. */
const PROOF_RETRY_MS = [2_000, 10_000, 30_000, 60_000, 300_000] as const;

interface IssuedTaskApprovalMetadata {
  readonly commandTemplateId: string;
  readonly safeArgumentClasses: readonly string[];
}

interface SupervisedRuntimeEvidenceContext {
  readonly recordId: string;
  readonly runId: string;
  readonly occurredAt: string;
  readonly effectiveMode: CodingWorkbenchMode;
  readonly runtimeSource: CodingWorkbenchRuntimeSource;
  readonly modelSource: CodingWorkbenchModelSource;
}

/**
 * Which admission policy vouched for the verification record (#2475, ADR-0140). The launch-time
 * availability re-check asserts exactly the checks that policy's discovery performed: the
 * release-qualified policy requires the complete packaged evidence set; the functional dev lane
 * never claims platform signature or supervisor qualification, so re-asserting them would refuse
 * an honestly weaker record. Absent markers fail closed to the release-qualified policy.
 */
type PortableRuntimeAdmissionPolicy =
  "release-qualified" | "functional-dev-lane" | "functional-evaluation-lane";

interface ResolvedPortableRuntime {
  readonly verification: PortableSidecarRuntimeVerification;
  readonly resourceRoot: string;
  readonly target: PortableSidecarAvailabilityInput["target"];
  readonly admission?: PortableRuntimeAdmissionPolicy | undefined;
  readonly managedRoot: string;
  readonly executablePath: string;
}

interface PendingRuntimeStart {
  readonly runId: string;
  readonly cancel: AbortController;
  readonly settled: Promise<void>;
}

type StartingRuntimeRequest = CodingRuntimeLaunchRequest & { readonly deadline: number };

interface OpenCodeStartupMailbox extends OpenCodeStartupOutput {
  offer(line: string): void;
  close(): void;
}

interface OpenCodeStartupWaiter {
  readonly resolve: (line: string) => void;
  readonly reject: (error: Error) => void;
  readonly signal: AbortSignal | undefined;
  readonly abort: () => void;
}

const SECRET_ENV_NAME = /(AUTH|CREDENTIAL|KEY|PASSWORD|SECRET|TOKEN)/iu;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const FIXED_OPENCODE_ARGS = Object.freeze([
  "serve",
  "--hostname",
  "127.0.0.1",
  "--port",
  "0",
] as const);
const FIXED_OPENCODE_STDIN_ARGS = Object.freeze([...FIXED_OPENCODE_ARGS, "--stdio"]);
const FIXED_CODEX_ARGS = Object.freeze([] as const);
const CODEX_STATE_DIRECTORY = "coding-runtime/codex";
const INHERITED_EGRESS_ENV_NAMES = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
] as const;
const GLOBAL_RUNTIME_ENV_NAMES = [
  "CODEX_HOME",
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "PATH",
] as const;

export function createCodingRuntimeManager(deps: CodingRuntimeManagerDeps): CodingRuntimeManager {
  return new CodingRuntimeManagerImpl(normalizeDeps(deps));
}

export function resolveCodingRuntimeSidecarLaunchTarget(
  managedInstallRoot: string,
  sidecar: PortableSidecarRuntimeVerification,
  availabilityInput: PortableSidecarAvailabilityInput,
): CodingRuntimeSidecarLaunchTargetResult {
  const availability = evaluatePortableSidecarAvailability(sidecar, availabilityInput);
  if (!availability.available) return failure(availability.reason, false);
  if (sidecar.summary.status !== "verified") return failure("payload-missing", false);
  return {
    ok: true,
    target: {
      managedRoot: join(managedInstallRoot, sidecar.payloadRootPath),
      executablePath: join(managedInstallRoot, sidecar.executablePath),
      runtimeName: sidecar.summary.name,
      payloadSha256Prefix: sidecar.summary.payloadSha256Prefix,
    },
  };
}

function normalizeDeps(deps: CodingRuntimeManagerDeps): NormalizedCodingRuntimeManagerDeps {
  return {
    supervisor:
      deps.supervisor ?? createRuntimeProcessSupervisor({ backend: unavailableRuntimeBackend }),
    processEnv: deps.processEnv,
    now: deps.now ?? Date.now,
    nowIso: deps.nowIso ?? ((): string => new Date().toISOString()),
    approvalStore: deps.approvalStore ?? createInMemorySupervisedCodingApprovalStore(),
    codingToolApprovals: deps.codingToolApprovals,
    verificationPreview: deps.verificationPreview,
    onRuntimeEvent: deps.onRuntimeEvent ?? ((): void => undefined),
    onSandboxAttestation: deps.onSandboxAttestation,
    diagnostics: deps.diagnostics,
    activityLog: deps.activityLog ?? processServerLogSink(),
    openCodeLifecycleAdapter: deps.openCodeLifecycleAdapter,
    codexLifecycleAdapter: deps.codexLifecycleAdapter,
    codexLocalSecretRoot: deps.codexLocalSecretRoot,
    resolveWorkspaceRootAccess: deps.resolveWorkspaceRootAccess,
    canSpawnRuntime: deps.canSpawnRuntime,
    qualifyCodexEgress: deps.qualifyCodexEgress,
    portableRuntimeResolver: deps.portableRuntimeResolver,
    revokeRuntime: deps.revokeRuntime,
    abortInFlightActions: deps.abortInFlightActions,
    markRuntimeRecoveryRequired: deps.markRuntimeRecoveryRequired,
    releaseRuntimeAfterReap: deps.releaseRuntimeAfterReap,
    releaseRuntimeAfterRootExit: deps.releaseRuntimeAfterRootExit,
  };
}

const unavailableRuntimeBackend = {
  identity: {
    platform: "win32" as const,
    arch: "x64" as const,
    backend: "windows-job-object" as const,
  },
  spawnOwnedTree: (): never => {
    throw new Error("runtime-unqualified");
  },
  signalTree: (): never => {
    throw new Error("runtime-tree-not-owned");
  },
  waitForCompleteTreeExit: (): Promise<false> => Promise.resolve(false),
  reconcileTreeExit: (): Promise<false> => Promise.resolve(false),
};

class CodingRuntimeManagerImpl implements CodingRuntimeManager {
  private active: ActiveRuntime | undefined;
  private pendingStart: PendingRuntimeStart | undefined;
  private lastResult:
    { readonly runId: string; readonly result: CodingRuntimeRunResult } | undefined;

  public constructor(private readonly deps: NormalizedCodingRuntimeManagerDeps) {}

  public start(
    input: CodingRuntimeLaunchRequest,
  ): CodingRuntimeStartResult | Promise<CodingRuntimeStartResult> {
    if (this.pendingStart !== undefined || this.hasActiveTree()) {
      return failure("runtime-already-running", true);
    }
    const request = {
      ...launchWithAuthoritySignal(input),
      deadline: this.deps.now() + input.startTimeoutMs,
    };
    const cancelled = cancellationFailure(request, this.deps);
    if (cancelled !== undefined) return cancelled;
    const adapter = validateAdapterSelection(request);
    if (!adapter.ok) return this.recordLaunchFailure(request, adapter);
    const portable = resolvePortableRuntime(request, this.deps);
    if (!portable.ok) return this.recordLaunchFailure(request, portable);
    const preflight = preflightExecutable(
      request,
      portable.value?.managedRoot,
      portable.value?.executablePath,
    );
    if (!preflight.ok) return this.recordLaunchFailure(request, preflight);
    if (this.deps.supervisor.spawnOwnedTreeAsync !== undefined)
      return this.startWithPendingOwnership(request, portable.value, preflight);
    return this.startAfterPreflight(request, portable.value, preflight);
  }

  private hasActiveTree(): boolean {
    return this.active !== undefined && this.active.status !== "stopped";
  }

  private async startWithPendingOwnership(
    request: StartingRuntimeRequest,
    portable: ResolvedPortableRuntime | undefined,
    preflight: PreflightOk,
  ): Promise<CodingRuntimeStartResult> {
    const cancel = new AbortController();
    let finish: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.pendingStart = { runId: request.runId, cancel, settled };
    try {
      const signal =
        request.signal === undefined
          ? cancel.signal
          : AbortSignal.any([cancel.signal, request.signal]);
      return await this.startAfterPreflight({ ...request, signal }, portable, preflight);
    } finally {
      this.pendingStart = undefined;
      finish?.();
    }
  }

  private startAfterPreflight(
    request: StartingRuntimeRequest,
    portable: ResolvedPortableRuntime | undefined,
    preflight: PreflightOk,
  ): CodingRuntimeStartResult | Promise<CodingRuntimeStartResult> {
    if (request.adapterKind === "codex-cli") {
      const codex = this.deps.codexLifecycleAdapter;
      if (codex === undefined) {
        return this.recordLaunchFailure(request, failure("redistribution-unapproved", false));
      }
      return this.prepareAndSpawnCodex(request, preflight, portable, codex);
    }
    const env = buildRuntimeEnv(request, this.deps.processEnv);
    if (!env.ok) return this.recordLaunchFailure(request, env);
    const lifecycle = this.deps.openCodeLifecycleAdapter;
    if (lifecycle !== undefined) {
      return lifecycle.prepare === undefined
        ? this.spawnRuntime(
            request,
            preflight.executablePath,
            env.value,
            portable,
            FIXED_OPENCODE_ARGS,
            lifecycle,
          )
        : this.prepareAndSpawnOpenCode(
            request,
            preflight.executablePath,
            env.value,
            portable,
            lifecycle,
          );
    }
    return this.spawnRuntime(request, preflight.executablePath, env.value, portable, request.args);
  }

  public stop(
    runId: string,
    resultStatus: CodingRuntimeTerminalStatus = "cancelled",
    origin?: OpenCodeLifecycleSettlement["stopOrigin"],
  ): Promise<CodingRuntimeStopResult> {
    const active = this.active;
    if (this.pendingStart !== undefined && !this.hasActiveTree())
      return this.stopPendingStart(this.pendingStart, runId);
    if (active === undefined) return Promise.resolve({ ok: true, status: "stopped" });
    if (active.context.runId !== runId) {
      return Promise.resolve({
        ok: false,
        failureCode: "runtime-run-mismatch",
        retryable: false,
      });
    }
    active.stopResultStatus = mostSevereTerminalStatus(active.stopResultStatus, resultStatus);
    // KEIKO-0402 (and #3099 P1 follow-up): both stop() and handleExit() write `stopPromise`
    // exactly once, so the second entry point AWAITS the real teardown result instead of
    // synthesizing a success while the crash-triggered `finalizeUnexpectedExit` is still trying
    // to reap the process tree. Without this, the orchestrator's caller received `ok:true` while
    // the tree could still fail its reap, clearing the active slot and admitting a new runtime
    // over a live one.
    if (active.stopPromise !== undefined) return active.stopPromise;
    active.orderlyStop = !active.tearingDown;
    if (active.orderlyStop) active.stopOrigin = origin;
    active.tearingDown = true;
    const stopping = this.stopActive(active);
    active.stopPromise = stopping;
    return stopping;
  }

  private async stopPendingStart(
    pending: PendingRuntimeStart,
    runId: string,
  ): Promise<CodingRuntimeStopResult> {
    if (pending.runId !== runId)
      return { ok: false, failureCode: "runtime-run-mismatch", retryable: false };
    pending.cancel.abort();
    await pending.settled;
    if (this.active?.context.runId === runId && this.active.status === "recovery-required")
      return { ok: false, failureCode: "runtime-reap-unproven", retryable: false };
    return { ok: true, status: "stopped" };
  }

  public async hold(
    runId: string,
    resultStatus: "succeeded" | "failed" = "succeeded",
  ): Promise<CodingRuntimeHoldResult> {
    const active = this.active;
    if (active?.context.runId !== runId) {
      return { ok: false, failureCode: "runtime-run-mismatch", retryable: false };
    }
    if (!holdable(active)) return this.stop(runId, resultStatus);
    // Quiesces the runtime's own exit, monitor, output and approval handling exactly like a stop
    // request does; the later `stop` still revokes again, reaps the tree and disposes the run.
    active.stopRequested = true;
    active.stopResultStatus = mostSevereTerminalStatus(active.stopResultStatus, resultStatus);
    active.shutdownBarrierComplete = await this.runShutdownBarrier(active);
    if (!active.shutdownBarrierComplete) return this.stop(runId, resultStatus);
    this.captureResult(active, active.stopResultStatus, null);
    return { ok: true, status: "held" };
  }

  private async stopActive(active: ActiveRuntime): Promise<CodingRuntimeStopResult> {
    active.stopRequested = true;
    active.status = "stopping";
    active.openCodeLifecycleAdapter?.beginStop?.(active.context.runId);
    const receipt = await this.revokeAndTerminate(active, () => this.quiesceTurn(active));
    if (receipt === undefined) {
      await this.enterRecoveryRequired(active);
      return { ok: false, failureCode: "runtime-reap-unproven", retryable: false };
    }
    await this.cleanUpAfterExit(active, receipt);
    this.captureResult(active, active.stopResultStatus, null);
    this.emit(
      runtimeEvent(active, this.nextSequence(active), "runtime-stopped", { health: "stopped" }),
    );
    return { ok: true, status: "stopped" };
  }

  public takeover(runId: string): Promise<CodingRuntimeStopResult> {
    return this.stop(runId);
  }

  // Pause is load-bearing: while paused, issueApproval is refused so no new tool mutation can be
  // admitted, without terminating the run. Resume clears the flag; stop still supersedes both.
  public pause(runId: string): CodingRuntimePauseResult {
    return this.setPaused(runId, true);
  }

  public resume(runId: string, requestedMode?: CodingWorkbenchMode): CodingRuntimePauseResult {
    const active = this.active;
    if (active?.context.runId !== runId) {
      return { ok: false, failureCode: "runtime-run-mismatch", retryable: false };
    }
    // Regression: KEIKO-0386. A resume racing an in-flight crash/handleExit teardown reported
    // ok:true with paused:false while `active.status` was already "stopping" and `stopRequested`
    // was true — issueApproval already guards against that same race at line ~808; resume/pause
    // must apply the same guard so the operator never sees a "resumed" runtime that is halfway
    // through disposal.
    if (active.stopRequested || active.status !== "ready") {
      return { ok: false, failureCode: "runtime-stopped", retryable: false };
    }
    if (
      requestedMode !== undefined &&
      isCodingWorkbenchModeWidening(active.effectiveMode, requestedMode)
    ) {
      return { ok: false, failureCode: "authority-resolution-failed", retryable: false };
    }
    if (requestedMode !== undefined) active.effectiveMode = requestedMode;
    active.paused = false;
    return {
      ok: true,
      paused: false,
      ...(requestedMode === undefined ? {} : { effectiveMode: active.effectiveMode }),
    };
  }

  public result(runId: string): CodingRuntimeRunResult | undefined {
    return this.lastResult?.runId === runId ? this.lastResult.result : undefined;
  }

  private setPaused(runId: string, paused: boolean): CodingRuntimePauseResult {
    const active = this.active;
    if (active?.context.runId !== runId) {
      return { ok: false, failureCode: "runtime-run-mismatch", retryable: false };
    }
    // KEIKO-0386: pause() must reject a mid-teardown runtime for the same reason resume() does —
    // an ok:true pause on a stopping/stopped/recovery-required active reports state the manager
    // will never honour.
    if (active.stopRequested || active.status !== "ready") {
      return { ok: false, failureCode: "runtime-stopped", retryable: false };
    }
    active.paused = paused;
    return { ok: true, paused };
  }

  public reconcile(runId: string): Promise<CodingRuntimeStopResult> {
    const active = this.active;
    if (active === undefined) return Promise.resolve({ ok: true, status: "stopped" });
    if (active.context.runId !== runId) {
      return Promise.resolve({ ok: false, failureCode: "runtime-run-mismatch", retryable: false });
    }
    // KEIKO-0402 + #3099 R4/R6 P1: reconcile is the sanctioned second-chance path (after a
    // prior teardown returned reap-unproven). Precedence rules:
    //   1. Another reconcile is already in flight → fold onto it (per-tree serialization).
    //   2. A stop/handleExit teardown is in flight AND we are not yet recovery-required → await
    //      its REAL result (not a synthesized ok:true). The teardown may still enter
    //      recovery-required, and the operator MUST see that.
    //   3. Otherwise, start a fresh reconcile against the tree.
    if (active.reconcilePromise !== undefined) return active.reconcilePromise;
    if (
      active.stopPromise !== undefined &&
      active.status !== "recovery-required" &&
      active.cleanup === undefined
    ) {
      return active.stopPromise;
    }
    active.tearingDown = true;
    const reconciling = this.runReconcile(active);
    active.reconcilePromise = reconciling;
    return reconciling;
  }

  private async runReconcile(active: ActiveRuntime): Promise<CodingRuntimeStopResult> {
    try {
      // A step that refused once is asked again; without that the slot stayed taken until Keiko
      // restarted. The slot is free only once every step and the process end are confirmed.
      active.shutdownBarrierComplete ||= await this.runShutdownBarrier(active);
      if (!active.shutdownBarrierComplete) {
        await this.enterRecoveryRequired(active);
        return { ok: false, failureCode: "runtime-reap-unproven", retryable: false };
      }
      const result = await this.deps.supervisor.reconcile(active.tree);
      if (result.status === "recovery-required") {
        await this.enterRecoveryRequired(active);
        return { ok: false, failureCode: "runtime-reap-unproven", retryable: false };
      }
      const announced = active.cleanup?.announced === true;
      if (!(await this.cleanUpAfterExit(active, result.receipt, false)))
        return { ok: false, failureCode: "runtime-reap-unproven", retryable: false };
      if (!announced)
        this.emit(
          runtimeEvent(active, this.nextSequence(active), "runtime-stopped", { health: "stopped" }),
        );
      return { ok: true, status: "stopped" };
    } finally {
      // Once this teardown attempt has published its result, allow a subsequent operator-driven
      // reconcile to try again if the runtime is back in recovery-required.
      active.reconcilePromise = undefined;
    }
  }

  public issueApproval(
    request: CodingRuntimeApprovalIssueRequest,
  ): CodingRuntimeApprovalIssueResult {
    const active = this.active;
    if (active?.context.runId !== request.runId) {
      return { ok: false, failureCode: "runtime-run-mismatch", retryable: false };
    }
    if (active.stopRequested || active.paused || active.status !== "ready") {
      return { ok: false, failureCode: "runtime-stopped", retryable: false };
    }
    if (isOwnedGitApproval(request)) return this.issueCommitApproval(request);
    const binding = approvalBindingForIssue(active, request);
    const issued = issueSupervisedApproval(
      this.deps.approvalStore,
      binding,
      request,
      this.deps.now(),
    );
    if (issued === undefined) {
      return { ok: false, failureCode: "approval-activation-failed", retryable: false };
    }
    if (!activateIssuedToolApproval(this.deps.codingToolApprovals, request, issued)) {
      rollbackIssuedApproval(this.deps.approvalStore, binding);
      return { ok: false, failureCode: "approval-activation-failed", retryable: false };
    }
    rememberIssuedTaskApproval(active, binding, issued.approval.approvalId);
    return {
      ok: true,
      approval: issued.approval,
      approvalDigest: issued.approvalDigest,
      expiresAtMs: issued.expiresAtMs,
    };
  }

  private issueCommitApproval(
    request: CodingRuntimeApprovalIssueRequest,
  ): CodingRuntimeApprovalIssueResult {
    if (request.grantScope === "task")
      return { ok: false, failureCode: "approval-activation-failed", retryable: false };
    if (!draftApprovalKindMatches(this.deps.codingToolApprovals, request))
      return { ok: false, failureCode: "approval-activation-failed", retryable: false };
    const methods = {
      "git-stage": this.deps.codingToolApprovals?.issueStage,
      // An unstage proposal is held and redeemed by id like a stage proposal (#3902 AC2).
      "git-unstage": this.deps.codingToolApprovals?.issueStage,
      commit: this.deps.codingToolApprovals?.issueCommit,
      push: this.deps.codingToolApprovals?.issueDelivery,
      "pull-request": this.deps.codingToolApprovals?.issueDelivery,
    };
    const issuer = methods[request.actionKind as keyof typeof methods];
    const issued = issuer?.(request.runId, request.requestId);
    if (issued === undefined)
      return { ok: false, failureCode: "approval-activation-failed", retryable: false };
    return {
      ok: true,
      approval: {
        approvalId: issued.approval.approvalId,
        approvalToken: issued.approval.approvalToken,
      },
      approvalDigest: issued.approvalTokenHash,
      expiresAtMs: issued.expiresAtMs,
    };
  }

  public declineApproval(request: CodingRuntimeApprovalDeclineRequest): boolean {
    const approvals = this.deps.codingToolApprovals;
    const settle =
      request.cause === "queue-full" ? approvals?.refuseProposal : approvals?.declineProposal;
    if (this.active?.context.runId !== request.runId) return false;
    if (!isOwnedGitApproval(request)) {
      // The runtime is told "no" by the permission port; the bridge only has to let the ask go.
      approvals?.forgetPermission?.(request.runId, request.requestId);
      return false;
    }
    if (settle === undefined) return false;
    settle(request.runId, request.requestId);
    return true;
  }

  public releaseApprovalReview(runId: string, requestId: string): void {
    if (this.active?.context.runId === runId) this.active.pendingApprovalReviews.delete(requestId);
  }

  public pendingApprovalReview(
    runId: string,
    requestId: string,
  ): CodingWorkbenchRuntimePendingApprovalReview | undefined {
    const active = this.active;
    if (active?.context.runId !== runId) return undefined;
    const git = this.gitApprovalReview(runId, requestId);
    if (git !== undefined) return git;
    return active.pendingApprovalReviews.get(requestId)?.review;
  }

  private gitApprovalReview(
    runId: string,
    requestId: string,
  ): CodingWorkbenchRuntimePendingApprovalReview | undefined {
    const commit = this.deps.codingToolApprovals?.commitService?.review(requestId);
    if (commit?.binding.runId === runId) return commit.review;
    const stage = this.deps.codingToolApprovals?.gitService?.review(requestId);
    if (stage?.runId === runId) return stage.review;
    return draftPendingApprovalReview(
      this.deps.codingToolApprovals?.deliveryService,
      runId,
      requestId,
    );
  }

  public health(): CodingRuntimeHealthReport {
    if (this.active === undefined || this.active.status === "stopped")
      return this.pendingStart === undefined
        ? { status: "stopped" }
        : { status: "starting", activeRunId: this.pendingStart.runId };
    if (this.active.status === "restart-denied") {
      return {
        status: "restart-denied",
        activeRunId: this.active.context.runId,
        failureCode: "runtime-crashed",
        restartDenied: true,
      };
    }
    if (this.active.status === "recovery-required") {
      return {
        status: "recovery-required",
        activeRunId: this.active.context.runId,
        failureCode: "runtime-reap-unproven",
        restartDenied: true,
      };
    }
    return {
      status: this.active.status,
      activeRunId: this.active.context.runId,
      ...(this.active.cleanup === undefined ? {} : { cleanupPending: true }),
    };
  }

  private spawnRuntime(
    request: StartingRuntimeRequest,
    executablePath: string,
    env: Record<string, string>,
    portable: ResolvedPortableRuntime | undefined,
    args: readonly string[],
    lifecycleAdapter?: OpenCodeLifecycleAdapter,
    parentLifetime?: "stdin-eof",
  ): CodingRuntimeStartResult | Promise<CodingRuntimeStartResult> {
    if (portable === undefined) {
      return this.spawnAttestedRuntime(
        request,
        executablePath,
        env,
        args,
        lifecycleAdapter,
        parentLifetime,
      );
    }
    return this.attestAndSpawnRuntime(
      request,
      executablePath,
      env,
      portable,
      args,
      lifecycleAdapter,
      parentLifetime,
    );
  }

  private async attestAndSpawnRuntime(
    request: StartingRuntimeRequest,
    executablePath: string,
    env: Record<string, string>,
    portable: ResolvedPortableRuntime,
    args: readonly string[],
    lifecycleAdapter?: OpenCodeLifecycleAdapter,
    parentLifetime?: "stdin-eof",
  ): Promise<CodingRuntimeStartResult> {
    const { deadline } = request;
    const attestationStartedAt = Date.now();
    const availability = await portableAvailabilityFailureAsync(
      portable,
      request,
      this.deps,
      deadline,
    );
    recordLaunchPhase(
      this.deps.activityLog,
      request.runId,
      "payload-attestation",
      attestationStartedAt,
    );
    if (availability !== undefined)
      return await this.recordUnspawnedFailure(request, availability, lifecycleAdapter);
    if (this.deps.now() >= deadline)
      return await this.recordUnspawnedFailure(
        request,
        failure("start-timeout", true),
        lifecycleAdapter,
      );
    return await this.spawnAttestedRuntime(
      request,
      executablePath,
      env,
      args,
      lifecycleAdapter,
      parentLifetime,
    );
  }

  private spawnAttestedRuntime(
    request: StartingRuntimeRequest,
    executablePath: string,
    env: Record<string, string>,
    args: readonly string[],
    lifecycleAdapter: OpenCodeLifecycleAdapter | undefined,
    parentLifetime: "stdin-eof" | undefined,
  ): CodingRuntimeStartResult | Promise<CodingRuntimeStartResult> {
    const { deadline } = request;
    if (this.hasActiveTree())
      return this.recordLaunchFailure(request, failure("runtime-already-running", true));
    const proof = proveSpawnWorkspaceRoot(
      this.deps.resolveWorkspaceRootAccess,
      request.workspaceRoot,
    );
    if (!proof.ok)
      return this.recordUnspawnedFailure(
        request,
        failure("workspace-root-denied", false),
        lifecycleAdapter,
      );
    const eligible = runtimeSpawnEligibilityFailure(request, this.deps, deadline);
    if (eligible !== undefined)
      return this.recordUnspawnedFailure(request, eligible, lifecycleAdapter);
    const launch = {
      ...supervisorLaunchRequest(request, executablePath, env, args, proof.cwd),
      ...(parentLifetime === undefined ? {} : { parentLifetime }),
    };
    if (this.deps.supervisor.spawnOwnedTreeAsync !== undefined) {
      const spawnStartedAt = Date.now();
      return this.launchPreparedTree(request, launch, deadline).then((launched) => {
        recordLaunchPhase(this.deps.activityLog, request.runId, "tree-spawn", spawnStartedAt);
        return this.finishAttestedSpawn(request, launch, launched, deadline, lifecycleAdapter);
      });
    }
    return this.finishAttestedSpawn(
      request,
      launch,
      this.deps.supervisor.spawnOwnedTree(launch),
      deadline,
      lifecycleAdapter,
    );
  }

  private finishAttestedSpawn(
    request: CodingRuntimeLaunchRequest,
    launch: RuntimeSupervisorLaunchRequest,
    launched: RuntimeSupervisorSpawnResult | FailureResult,
    deadline: number,
    lifecycleAdapter?: OpenCodeLifecycleAdapter,
  ): CodingRuntimeStartResult | Promise<CodingRuntimeStartResult> {
    if (!launched.ok) {
      return this.recordUnspawnedFailure(
        request,
        "retryable" in launched
          ? launched
          : failure(launched.failureCode, launched.failureCode === "spawn-failed"),
        lifecycleAdapter,
      );
    }
    const active = createActiveRuntime(request, launched.tree, this.deps, lifecycleAdapter);
    this.active = active;
    if (launched.tree.windowsStartupUnconfirmed?.() === true)
      return this.failUnconfirmedStartup(request, active, deadline);
    const startupPaths =
      launched.sandboxAttestation.platform === "win32" ? windowsStartupPaths(launch) : undefined;
    this.attachRuntime(active, startupPaths, request.onVerificationRoot);
    if (!observeSandboxAttestation(this.deps, request, launched)) {
      return this.failCodexStart(request, active, "runtime-egress-unenforceable");
    }
    if (this.deps.supervisor.spawnOwnedTreeAsync !== undefined) {
      const cancelled = startupCancellationFailure(request, this.deps, deadline);
      if (cancelled !== undefined)
        return this.failCodexStart(request, active, cancelled.failureCode);
    }
    return this.completeAttestedRuntime(
      request,
      active,
      deadline,
      lifecycleAdapter,
      launched.processGuardUnavailable,
    );
  }

  private failUnconfirmedStartup(
    request: CodingRuntimeLaunchRequest,
    active: ActiveRuntime,
    deadline: number,
  ): Promise<CodingRuntimeStartResult> {
    const cancelled = startupCancellationFailure(request, this.deps, deadline);
    return this.failCodexStart(request, active, cancelled?.failureCode ?? "start-timeout");
  }

  private async launchPreparedTree(
    request: CodingRuntimeLaunchRequest,
    launch: RuntimeSupervisorLaunchRequest,
    deadline: number,
  ): Promise<RuntimeSupervisorSpawnResult | FailureResult> {
    const supervisor = this.deps.supervisor;
    if (supervisor.spawnOwnedTreeAsync === undefined) return supervisor.spawnOwnedTree(launch);
    const cancelled = startupCancellationFailure(request, this.deps, deadline);
    if (cancelled !== undefined) return cancelled;
    const timeout = new AbortController();
    const timer = setTimeout(
      () => {
        timeout.abort();
      },
      Math.max(0, deadline - this.deps.now()),
    );
    timer.unref();
    const signal =
      request.signal === undefined
        ? timeout.signal
        : AbortSignal.any([timeout.signal, request.signal]);
    let refused: FailureResult | undefined;
    try {
      const launched = await supervisor.spawnOwnedTreeAsync(launch, {
        onWindowsRoot: request.onWindowsRoot,
        signal,
        beforeSpawn: () => {
          refused = this.preparedTreeRefusal(request, launch.cwd, deadline);
          if (refused !== undefined || signal.aborted)
            throw new Error("runtime-spawn-admission-refused");
        },
      });
      if (launched.ok) return launched;
      const spawnOutcome = timeout.signal.aborted ? failure("start-timeout", true) : launched;
      return refused ?? startupCancellationFailure(request, this.deps, deadline) ?? spawnOutcome;
    } finally {
      clearTimeout(timer);
    }
  }

  private preparedTreeRefusal(
    request: CodingRuntimeLaunchRequest,
    admittedCwd: string,
    deadline: number,
  ): FailureResult | undefined {
    if (this.pendingStart?.runId !== request.runId || this.hasActiveTree())
      return failure("runtime-already-running", true);
    const proof = proveSpawnWorkspaceRoot(
      this.deps.resolveWorkspaceRootAccess,
      request.workspaceRoot,
    );
    if (!proof.ok || proof.cwd !== admittedCwd) return failure("workspace-root-denied", false);
    return runtimeSpawnEligibilityFailure(request, this.deps, deadline);
  }

  private completeAttestedRuntime(
    request: CodingRuntimeLaunchRequest,
    active: ActiveRuntime,
    deadline: number,
    lifecycleAdapter: OpenCodeLifecycleAdapter | undefined,
    processGuardUnavailable: true | undefined,
  ): CodingRuntimeStartResult | Promise<CodingRuntimeStartResult> {
    if (request.adapterKind === "opencode-compatible" && lifecycleAdapter !== undefined) {
      return this.completeOpenCodeStart(
        request,
        active,
        lifecycleAdapter,
        deadline,
        processGuardUnavailable,
      );
    }
    active.status = "ready";
    this.emit(runtimeEvent(active, this.nextSequence(active), "runtime-started", {}));
    return { ok: true, runId: request.runId, status: "ready" };
  }

  private async prepareAndSpawnOpenCode(
    request: StartingRuntimeRequest,
    executablePath: string,
    env: Record<string, string>,
    portable: ResolvedPortableRuntime | undefined,
    adapter: OpenCodeLifecycleAdapter,
  ): Promise<CodingRuntimeStartResult> {
    if (portable === undefined)
      return this.recordLaunchFailure(request, failure("qualification-missing", false));
    const prepared = await prepareOpenCodeLaunch(
      adapter,
      request,
      executablePath,
      env,
      portable.verification,
      this.deps.now,
    );
    if (!prepared.ok) return this.recordLaunchFailure(request, prepared);
    const cancelled = startupCancellationFailure(request, this.deps, request.deadline);
    if (cancelled !== undefined)
      return await this.recordUnspawnedFailure(request, cancelled, adapter);
    const parentLifetime =
      this.deps.supervisor.supportsStdinLifetime === true ? prepared.parentLifetime : undefined;
    return await this.spawnRuntime(
      request,
      executablePath,
      prepared.env,
      portable,
      parentLifetime === undefined ? FIXED_OPENCODE_ARGS : FIXED_OPENCODE_STDIN_ARGS,
      adapter,
      parentLifetime,
    );
  }

  private async prepareAndSpawnCodex(
    request: CodingRuntimeLaunchRequest,
    preflight: PreflightOk,
    portable: ResolvedPortableRuntime | undefined,
    adapter: CodexLifecycleAdapter,
  ): Promise<CodingRuntimeStartResult> {
    const deadline = createCodexStartupDeadline(request, this.deps.now());
    try {
      const initiallyCancelled = deadline.failureCode();
      if (initiallyCancelled !== undefined) {
        return this.recordLaunchFailure(request, failure(initiallyCancelled, true));
      }
      const egress = qualifyCodexEgress(request, this.deps);
      if (!egress.ok) return this.recordLaunchFailure(request, egress);
      const checks = await qualifyCodexLaunch(adapter, request, deadline);
      if (!checks.ok) return this.recordLaunchFailure(request, checks);
      const stateRoot = codexStateRoot(this.deps.codexLocalSecretRoot, request);
      if (stateRoot === undefined) {
        return this.recordLaunchFailure(request, failure("runtime-state-unavailable", false));
      }
      const prepared = await prepareCodexLaunch(adapter, request, stateRoot, deadline);
      if (!prepared.ok) return this.recordLaunchFailure(request, prepared);
      const validatedStateRoot = validatePreparedCodexStateRoot(
        prepared.stateRoot,
        stateRoot,
        preflight,
      );
      if (validatedStateRoot === undefined) {
        return this.recordLaunchFailure(request, failure("runtime-state-unavailable", false));
      }
      const env = buildRuntimeEnv(request, this.deps.processEnv, validatedStateRoot, egress.value);
      if (!env.ok) return this.recordLaunchFailure(request, env);
      const cancelled = deadline.failureCode();
      if (cancelled !== undefined) {
        return this.recordLaunchFailure(request, failure(cancelled, true));
      }
      return await this.spawnCodexRuntime(
        request,
        preflight.executablePath,
        env.value,
        portable,
        adapter,
        deadline,
        egress.value,
      );
    } finally {
      deadline.dispose();
    }
  }

  private async spawnCodexRuntime(
    request: CodingRuntimeLaunchRequest,
    executablePath: string,
    env: Record<string, string>,
    portable: ResolvedPortableRuntime | undefined,
    adapter: CodexLifecycleAdapter,
    deadline: CodexStartupDeadline,
    egress: ReviewedCodexEgressPolicy,
  ): Promise<CodingRuntimeStartResult> {
    const portableAvailability = portableAvailabilityFailure(portable);
    if (portableAvailability !== undefined)
      return this.recordLaunchFailure(request, portableAvailability);
    const egressPolicy = codexRuntimeEgressPolicy(egress, this.deps, request.runId);
    if (egressPolicy === undefined) {
      return this.recordLaunchFailure(request, failure("egress-unqualified", false));
    }
    const proof = proveSpawnWorkspaceRoot(
      this.deps.resolveWorkspaceRootAccess,
      request.workspaceRoot,
    );
    if (!proof.ok)
      return this.recordLaunchFailure(request, failure("workspace-root-denied", false));
    const launch = supervisorLaunchRequest(
      request,
      executablePath,
      env,
      FIXED_CODEX_ARGS,
      proof.cwd,
      egressPolicy,
    );
    const launched =
      this.deps.supervisor.spawnOwnedTreeAsync === undefined
        ? this.deps.supervisor.spawnOwnedTree(launch)
        : await this.launchPreparedTree(request, launch, deadline.expiresAt);
    if (!launched.ok) {
      return this.recordLaunchFailure(
        request,
        "retryable" in launched
          ? launched
          : failure(launched.failureCode, launched.failureCode === "spawn-failed"),
      );
    }
    const active = createActiveRuntime(request, launched.tree, this.deps, undefined, adapter);
    this.active = active;
    this.attachRuntime(active, undefined, request.onVerificationRoot);
    if (!observeSandboxAttestation(this.deps, request, launched)) {
      return await this.failCodexStart(request, active, "runtime-egress-unenforceable");
    }
    return await this.attachCodexRuntime(request, active, adapter, deadline);
  }

  private async attachCodexRuntime(
    request: CodingRuntimeLaunchRequest,
    active: ActiveRuntime,
    adapter: CodexLifecycleAdapter,
    deadline: CodexStartupDeadline,
  ): Promise<CodingRuntimeStartResult> {
    const cancelled = deadline.failureCode();
    if (cancelled !== undefined) return await this.failCodexStart(request, active, cancelled);
    const attachment = await deadline.race(
      Promise.resolve().then(() =>
        adapter.attach({
          runId: request.runId,
          tree: active.tree,
          signal: deadline.signal,
          timeoutMs: request.startTimeoutMs,
        }),
      ),
    );
    if (attachment.status === "cancelled") {
      return await this.failCodexStart(request, active, attachment.failureCode);
    }
    if (attachment.status === "failed" || !attachment.value.ok) {
      return await this.failCodexStart(request, active, "protocol-schema-mismatch");
    }
    active.codexDetach = attachment.value.detach;
    if (active.stopRequested || this.active !== active) return failure("runtime-crashed", false);
    active.status = "ready";
    this.emit(runtimeEvent(active, this.nextSequence(active), "runtime-started", {}));
    return { ok: true, runId: request.runId, status: "ready" };
  }

  private async failCodexStart(
    request: CodingRuntimeLaunchRequest,
    active: ActiveRuntime,
    failureCode: CodingRuntimeFailureCode,
  ): Promise<CodingRuntimeStartResult> {
    const observed = failure(failureCode, codexRetryable(failureCode));
    const teardown = await this.teardownFailedStart(active);
    if (!teardown.ok) return unprovenStartFailure(active, observed);
    return this.recordLaunchFailure(
      request,
      teardown.joined ? refusedLaunchFailure(active, observed) : observed,
    );
  }

  private async completeOpenCodeStart(
    request: CodingRuntimeLaunchRequest,
    active: ActiveRuntime,
    adapter: OpenCodeLifecycleAdapter,
    deadline: number,
    processGuardUnavailable: true | undefined,
  ): Promise<CodingRuntimeStartResult> {
    const handshakeFailure = await openCodeHandshakeFailure(
      adapter,
      request,
      active,
      (event) => {
        this.handleOpenCodePermission(active, event);
      },
      this.deps.diagnostics,
      this.deps.now,
      deadline,
    );
    active.startupOutput?.close();
    active.startupOutput = undefined;
    active.stdoutParser = undefined;
    if (handshakeFailure === undefined && this.startStillOwned(active)) {
      active.startupStderr = undefined;
      active.status = "ready";
      this.startLifecycleMonitor(active);
      this.emit(runtimeEvent(active, this.nextSequence(active), "runtime-started", {}));
      return {
        ok: true,
        runId: request.runId,
        status: "ready",
        ...(processGuardUnavailable === true ? { processGuardUnavailable } : {}),
        ...(active.tree.isolation?.() === "process-guard-unavailable"
          ? { windowsProcessTracking: true }
          : {}),
      };
    }
    if (handshakeFailure === undefined || this.active !== active) {
      return refusedLaunchFailure(active, failure("runtime-crashed", false));
    }
    const teardown = await this.teardownFailedStart(active);
    if (!teardown.ok) return unprovenStartFailure(active, handshakeFailure);
    return refusedLaunchFailure(active, handshakeFailure);
  }

  // The runtime's exit already started its own teardown (handleExit publishes it on `stopPromise`).
  // A start failure that arrives while it runs (the closed stdout rejects the handshake before the
  // exit is known on a real host) folds onto it: a second reap would find the tree no longer
  // supervisor-owned and read as unproven, and the supervisor's refusal would lose to it.
  private startStillOwned(active: ActiveRuntime): boolean {
    return this.active === active && !active.stopRequested && active.status === "starting";
  }

  // The one teardown of a failed start. It is claimed and published on `stopPromise` before the
  // first await, exactly as stop() and the exit handler do, so a Stop arriving while the start's
  // cleanup runs awaits this teardown instead of reaping the same tree a second time (which would
  // read as unproven). A start that finds a teardown already claimed folds onto it.
  private async teardownFailedStart(
    active: ActiveRuntime,
  ): Promise<{ readonly ok: boolean; readonly joined: boolean }> {
    const inFlight = active.tearingDown ? active.stopPromise : undefined;
    if (inFlight !== undefined) return { ok: (await inFlight).ok, joined: true };
    active.tearingDown = true;
    const teardown = this.runFailedStartTeardown(active);
    active.stopPromise = teardown;
    return { ok: (await teardown).ok, joined: false };
  }

  private async runFailedStartTeardown(active: ActiveRuntime): Promise<CodingRuntimeStopResult> {
    active.stopRequested = true;
    active.status = "stopping";
    const receipt = await this.revokeAndTerminate(active);
    if (receipt === undefined) {
      await this.enterRecoveryRequired(active);
      return { ok: false, failureCode: "runtime-reap-unproven", retryable: false };
    }
    await this.cleanUpAfterExit(active, receipt);
    return { ok: true, status: "stopped" };
  }

  private async revokeAndTerminate(
    active: ActiveRuntime,
    quiesce?: () => Promise<void>,
  ): Promise<RuntimeShutdownReceipt | undefined> {
    active.shutdownBarrierComplete = await this.runShutdownBarrier(active);
    // Only a runtime that can do nothing any more is given time; otherwise it ends at once.
    if (active.shutdownBarrierComplete) await quiesce?.();
    const receipt = await this.reapTree(active);
    // A step that refused while the runtime lived is asked once more after its proven end.
    if (receipt !== undefined)
      active.shutdownBarrierComplete ||= await this.runShutdownBarrier(active);
    return active.shutdownBarrierComplete ? receipt : undefined;
  }

  /**
   * A runtime killed mid-turn leaves the turn suspended, and its task loses the native history to
   * continue from. A run that succeeded has no turn in flight. Never throws.
   */
  private async quiesceTurn(active: ActiveRuntime): Promise<void> {
    if (active.stopResultStatus === "succeeded") return;
    try {
      await active.openCodeLifecycleAdapter?.quiesce?.(active.context.runId);
    } catch (error) {
      recordLaunchStepFailure(this.deps, active.context.runId, "quiesce-turn", error);
    }
  }

  /** Every independent revocation barrier must fail closed without skipping termination. */
  private async runShutdownBarrier(active: ActiveRuntime): Promise<boolean> {
    let barrierComplete = true;
    try {
      if (!(await this.deps.revokeRuntime(active.context.runId))) barrierComplete = false;
    } catch (error) {
      recordLaunchStepFailure(this.deps, active.context.runId, "revoke-runtime", error);
      barrierComplete = false;
    }
    const supervisedApprovalsInvalidated = invalidateApprovalBarrier(
      this.deps.diagnostics,
      active.context.runId,
      "supervised-approval-store",
      (runId): void => {
        this.deps.approvalStore.invalidateRun(runId);
      },
      this.deps.now,
    );
    const codingToolApprovalsInvalidated = invalidateApprovalBarrier(
      this.deps.diagnostics,
      active.context.runId,
      "coding-tool-approval-bridge",
      this.deps.codingToolApprovals === undefined
        ? undefined
        : (runId): void => {
            this.deps.codingToolApprovals?.invalidateRun(runId);
          },
      this.deps.now,
    );
    if (!supervisedApprovalsInvalidated || !codingToolApprovalsInvalidated) {
      barrierComplete = false;
    }
    try {
      if (!(await this.deps.abortInFlightActions(active.context.runId))) barrierComplete = false;
    } catch (error) {
      recordLaunchStepFailure(this.deps, active.context.runId, "abort-in-flight-actions", error);
      barrierComplete = false;
    }
    if (!this.disposeLifecycleMonitor(active)) barrierComplete = false;
    if (!(await this.detachCodexProtocol(active))) barrierComplete = false;
    return barrierComplete;
  }

  private async reapTree(active: ActiveRuntime): Promise<RuntimeShutdownReceipt | undefined> {
    return (await this.gracefulReap(active)) ?? (await this.forceReap(active));
  }

  private async gracefulReap(active: ActiveRuntime): Promise<RuntimeShutdownReceipt | undefined> {
    const startedAt = this.deps.now();
    try {
      this.deps.supervisor.terminate(active.tree, "graceful");
      const exit = await this.deps.supervisor.waitForCompleteTreeExit(
        active.tree,
        active.shutdownTimeoutMs,
      );
      if (exit.status === "reaped" || exit.status === "root-exited") return exit.receipt;
      recordReapOf(this.deps, active, "graceful-timed-out", "escalated", startedAt);
    } catch (error) {
      recordReapOf(this.deps, active, "graceful-failed", "escalated", startedAt, error);
    }
    return undefined;
  }

  private async forceReap(active: ActiveRuntime): Promise<RuntimeShutdownReceipt | undefined> {
    const startedAt = this.deps.now();
    try {
      this.deps.supervisor.terminate(active.tree, "force");
      const exit = await this.deps.supervisor.waitForCompleteTreeExit(
        active.tree,
        active.shutdownTimeoutMs,
      );
      recordReapOf(this.deps, active, "forced", FORCED_EXIT_OUTCOMES[exit.status], startedAt);
      return exit.status === "recovery-required" ? undefined : exit.receipt;
    } catch (error) {
      // The caller moves the run to recovery-required when reap cannot be proven.
      recordReapOf(this.deps, active, "force-failed", "unproven", startedAt, error);
      return undefined;
    }
  }

  private attachRuntime(
    active: ActiveRuntime,
    startupPaths?: WindowsStartupPaths,
    track?: CodingRuntimeLaunchRequest["onVerificationRoot"],
  ): void {
    const pid = active.tree.verificationPid;
    const forget = pid === undefined ? undefined : track?.(pid);
    if (active.openCodeLifecycleAdapter !== undefined) {
      active.startupStderr = createCodingRuntimeStartupStderr(startupPaths);
    }
    active.tree.onTreeExit((code) => {
      forget?.();
      this.handleExit(active, code);
    });
    if (active.codexLifecycleAdapter === undefined) {
      active.stdoutParser = createCodingRuntimeLineParser({
        onLine: (line) => {
          this.handleStdoutLine(active, line);
        },
      });
    }
    active.tree.stdout.on("data", (chunk) => {
      const value = Buffer.isBuffer(chunk) ? chunk : String(chunk);
      active.outputSummary.push(value);
      if (active.codexLifecycleAdapter === undefined) this.handleStdout(active, value);
    });
    active.stderrDrainer = createCodingRuntimeStderrDrainer({
      onSummary: (summary) => {
        emitRuntimeStderrSummary(
          this.deps.diagnostics,
          active.context.runId,
          summary,
          this.deps.now,
        );
      },
    });
    active.tree.stderr.on("data", (chunk) => {
      const value = Buffer.isBuffer(chunk) ? chunk : String(chunk);
      active.errorSummary.push(value);
      active.stderrDrainer?.push(value);
      active.startupStderr?.push(value);
    });
    active.streamDrainComplete = runtimeStreamDrainCompletion(
      active.tree,
      this.deps.diagnostics,
      active.context.runId,
      this.deps.now,
    );
  }

  private handleExit(active: ActiveRuntime, code: number | null): void {
    if (this.active !== active || active.stopRequested || active.status === "stopped") return;
    // KEIKO-0402: mark the teardown BEFORE any await (finalizeUnexpectedExit) so a client stop()
    // arriving in the same tick sees the flag and folds onto the same teardown result instead of
    // re-entering revokeAndTerminate on this same ActiveRuntime.
    if (active.tearingDown) return;
    active.startupExitObserved = active.status === "starting";
    active.tearingDown = true;
    active.stopRequested = true;
    active.status = "stopping";
    active.startupOutput?.close();
    // #3099 P1: publish the result-bearing crash teardown on `stopPromise` so a racing stop() /
    // takeover() / reconcile() awaits the REAL reap outcome — not a synthesized `{ok:true}` that
    // would let the orchestrator clear the active slot while the tree is still recovery-required
    // or reap-unproven.
    active.stopPromise = this.finalizeUnexpectedExit(active, code);
  }

  private captureResult(
    active: ActiveRuntime,
    status: CodingRuntimeRunResult["status"],
    exitCode: number | null,
  ): void {
    const resourceLimitReason = active.tree.resourceLimitReason?.();
    this.lastResult = {
      runId: active.context.runId,
      result: {
        status: resourceLimitReason === undefined ? status : "failed",
        exitCode,
        output: active.outputSummary.snapshot(),
        error: active.errorSummary.snapshot(),
        ...(resourceLimitReason === undefined ? {} : { resourceLimitReason }),
      },
    };
  }

  private async finalizeUnexpectedExit(
    active: ActiveRuntime,
    observed: number | null,
  ): Promise<CodingRuntimeStopResult> {
    const observedAt = this.deps.now();
    const receipt = await this.revokeAndTerminate(active);
    // The helper can exit before its last control packet drains. Use the root result for
    // both the diagnostic and the terminal event, retaining the time we observed the exit.
    const code = active.tree.runtimeExitCode ? active.tree.runtimeExitCode(observed) : observed;
    emitRuntimeExitDiagnostic(
      this.deps.diagnostics,
      active.context.runId,
      code,
      () => observedAt,
      active.tree.resourceLimitReason?.() ?? active.tree.failureReason?.(),
    );
    if (this.active !== active) return { ok: true, status: "stopped" };
    if (receipt === undefined) {
      await this.enterRecoveryRequired(active);
      this.emit(runtimeExitEvent(active, this.nextSequence(active), null));
      return { ok: false, failureCode: "runtime-reap-unproven", retryable: false };
    }
    await this.cleanUpAfterExit(active, receipt);
    // #3099 R8 P2: when a client stop(runId, "failed") races a crash-triggered teardown, it
    // folds onto this promise via active.stopPromise (KEIKO-0402), after having merged the
    // requested "failed" into active.stopResultStatus. An explicit client "failed" must remain
    // authoritative over the exit-derived status — otherwise a lifecycle failure racing a clean
    // exit would record the terminal result as "succeeded". A "signalled" exit (code=null)
    // stays "signalled" unless the client requested something more severe.
    const status = mergedExitStatus(exitResultStatus(code), active.stopResultStatus);
    this.captureResult(active, status, boundedExitCode(code));
    this.emit(runtimeExitEvent(active, this.nextSequence(active), code));
    return { ok: true, status: "stopped" };
  }

  /**
   * The clean-up after a proven process end. A step that fails (an action of Keiko still
   * ending) says nothing about the run: its result stands, its folder stays taken for at most
   * `RUN_END_WAIT_MS` and the clean-up is repeated in the background and before the next start (#4944).
   */
  private async cleanUpAfterExit(
    active: ActiveRuntime,
    receipt: RuntimeShutdownReceipt,
    announced = true,
  ): Promise<boolean> {
    if (await this.disposeAndReleaseAfterExit(active, receipt)) {
      const { cleanup } = active;
      active.cleanup = undefined;
      active.status = "stopped";
      if (this.active === active) this.active = undefined;
      if (cleanup !== undefined) await this.finishCleanup(active, cleanup);
      return true;
    }
    active.status = "stopping";
    if (active.cleanup === undefined) {
      const release = this.holdFolder(active);
      const releases = release === undefined ? [] : [release];
      active.cleanup = { since: this.deps.now(), announced, attempts: 0, releases };
      recordReapOf(this.deps, active, "cleanup-pending", "failed", active.cleanup.since);
    }
    this.scheduleCleanup(active, active.cleanup);
    return false;
  }

  private async finishCleanup(active: ActiveRuntime, cleanup: PendingCleanup): Promise<void> {
    recordReapOf(this.deps, active, "cleanup-finished", "reaped", cleanup.since);
    // Each stands alone: one failed or slow release must not keep the folder taken.
    await Promise.all(
      cleanup.releases.map(async (release) => {
        try {
          await release();
        } catch (error) {
          reportRuntimeCleanupFailure(
            { runId: active.context.runId, diagnostics: this.deps.diagnostics },
            "cleanup-release",
            error,
          );
        }
      }),
    );
  }

  public afterCleanup(runId: string, release: CleanupRelease): boolean {
    const { active } = this;
    if (active?.context.runId !== runId || active.cleanup === undefined) return false;
    active.cleanup.releases.push(release);
    return true;
  }

  private scheduleCleanup(active: ActiveRuntime, cleanup: PendingCleanup): void {
    const pauses = active.status === "recovery-required" ? PROOF_RETRY_MS : CLEANUP_RETRY_MS;
    const delay = pauses[Math.min(cleanup.attempts, pauses.length - 1)];
    cleanup.attempts += 1;
    const attempt = cleanup.attempts;
    setTimeout(() => {
      // A start that repeated the clean-up meanwhile has scheduled its own next one.
      if (this.active !== active || active.cleanup?.attempts !== attempt) return;
      this.reconcile(active.context.runId).catch((error: unknown) => {
        recordReapOf(this.deps, active, "cleanup-pending", "failed", cleanup.since, error);
        if (this.active === active && active.cleanup === cleanup)
          this.scheduleCleanup(active, cleanup);
      });
    }, delay).unref();
  }

  /** Never for ever: after a minute the next run may work in the folder, and the log says so. */
  private holdFolder(active: ActiveRuntime): (() => void) | undefined {
    const release = active.holdFinishingWorkspace?.();
    if (release === undefined) return undefined;
    const since = this.deps.now();
    const expiry = setTimeout(() => {
      recordReapOf(this.deps, active, "folder-hold-expired", "unproven", since);
      release();
    }, RUN_END_WAIT_MS).unref();
    return (): void => {
      clearTimeout(expiry);
      release();
    };
  }

  /**
   * An interrupted run gives its folder to the next one, also when its process end stays unproven.
   * Keiko's own actions are known, so the folder waits for exactly those (#4966).
   */
  private holdUntilActionsEnd(active: ActiveRuntime): void {
    if (active.actionsHeld === true || active.openCodeLifecycleAdapter?.endActions === undefined)
      return;
    active.actionsHeld = true;
    const release = this.holdFolder(active);
    if (release !== undefined) void this.endActionsThenRelease(active, release, 0);
  }

  private async endActionsThenRelease(
    active: ActiveRuntime,
    release: () => void,
    attempt: number,
  ): Promise<void> {
    const { runId } = active.context;
    const ended = await boundedLifecycleDisposal(
      (signal) => active.openCodeLifecycleAdapter?.endActions?.(runId, signal) ?? true,
      active.shutdownTimeoutMs,
      (error): void => {
        // The first miss names the run; the repeats every half minute would only fill the log.
        if (attempt > 0) return;
        reportRuntimeCleanupFailure(
          { runId, diagnostics: this.deps.diagnostics },
          "end-actions",
          error,
        );
      },
    );
    if (ended) {
      active.actionsHeld = false;
      release();
      return;
    }
    const delay = CLEANUP_RETRY_MS[Math.min(attempt, CLEANUP_RETRY_MS.length - 1)];
    setTimeout(() => {
      void this.endActionsThenRelease(active, release, attempt + 1);
    }, delay).unref();
  }

  private async enterRecoveryRequired(active: ActiveRuntime): Promise<void> {
    active.status = "recovery-required";
    this.holdUntilActionsEnd(active);
    if (active.cleanup !== undefined) {
      this.scheduleCleanup(active, active.cleanup);
      return;
    }
    // The run is over for everyone else. Asking again in the background lets a late proof end it.
    const startedAt = this.deps.now();
    active.cleanup = { since: startedAt, announced: true, attempts: 0, releases: [] };
    this.scheduleCleanup(active, active.cleanup);
    try {
      await this.deps.markRuntimeRecoveryRequired(active.context.runId);
      recordReapOf(this.deps, active, "recovery-required", "unproven", startedAt);
    } catch (error) {
      // The manager remains fail-closed even if authority-state projection fails.
      recordReapOf(this.deps, active, "recovery-mark-failed", "failed", startedAt, error);
    }
  }

  private async releaseAfterExit(
    active: ActiveRuntime,
    receipt: RuntimeShutdownReceipt,
  ): Promise<boolean> {
    try {
      if ("rootOnly" in receipt)
        return (
          (await this.deps.releaseRuntimeAfterRootExit?.(active.context.runId, receipt)) === true
        );
      return await this.deps.releaseRuntimeAfterReap(active.context.runId, receipt);
    } catch (error) {
      reportRuntimeCleanupFailure(
        { runId: active.context.runId, diagnostics: this.deps.diagnostics },
        "authority-release",
        error,
      );
      return false;
    }
  }

  private recordDrainedStartupExit(active: ActiveRuntime): void {
    const startup = active.startupStderr;
    active.startupStderr = undefined;
    if (startup === undefined) return;
    const observed = startup.finish();
    // Kept whichever came first, the exit or the failed handshake: both end in this one drain.
    active.startupFailureCode = startupFailureCode(observed);
    if (
      // A named cause is evidence even when the failed handshake ended the start first.
      (active.startupExitObserved !== true && active.startupFailureCode === undefined) ||
      active.tree.failureReason?.() !== undefined ||
      active.tree.resourceLimitReason?.() !== undefined
    )
      return;
    emitServerDiagnostic(this.deps.diagnostics, {
      correlationId: active.context.runId,
      timestamp: new Date(this.deps.now()).toISOString(),
      operation: "coding-runtime.exit",
      source: "coding-runtime-manager.exit",
      errorClass: "RuntimeUnexpectedExit",
      message: "runtime-start-failed",
      runtimeStartupPhase: "awaiting-sidecar-readiness",
      ...observed,
    });
  }

  private async disposeAndReleaseAfterExit(
    active: ActiveRuntime,
    receipt: RuntimeShutdownReceipt,
  ): Promise<boolean> {
    const context = { runId: active.context.runId, diagnostics: this.deps.diagnostics };
    // The process has ended, so output that never drained is lost output, not a running program.
    await boundedLifecycleDisposal(
      (): Promise<boolean> => active.streamDrainComplete,
      active.shutdownTimeoutMs,
      (error): void => {
        reportRuntimeCleanupFailure(context, "stream-drain", error);
      },
    );
    this.recordDrainedStartupExit(active);
    try {
      if (
        active.openCodeLifecycleAdapter?.dispose !== undefined &&
        !(await boundedLifecycleDisposal(
          (signal): boolean | Promise<boolean> =>
            active.openCodeLifecycleAdapter?.dispose?.(active.context.runId, signal, {
              ...("rootOnly" in receipt ? { rootOnly: true as const } : {}),
              terminalStatus: active.orderlyStop === true ? active.stopResultStatus : "failed",
              ...(active.stopOrigin === undefined ? {} : { stopOrigin: active.stopOrigin }),
            }) ?? false,
          active.shutdownTimeoutMs,
          (error): void => {
            emitRuntimeDisposalFailure(this.deps, active.context.runId, error);
          },
        ))
      ) {
        return false;
      }
      if (
        active.codexLifecycleAdapter !== undefined &&
        !(await boundedLifecycleDisposal(
          (): boolean | Promise<boolean> =>
            active.codexLifecycleAdapter?.dispose(active.context.runId) ?? false,
          active.shutdownTimeoutMs,
          (error): void => {
            reportRuntimeCleanupFailure(context, "codex-dispose", error);
          },
        ))
      ) {
        return false;
      }
    } catch (error) {
      reportRuntimeCleanupFailure(context, "lifecycle-dispose", error);
      return false;
    }
    return this.releaseAfterExit(active, receipt);
  }

  private startLifecycleMonitor(active: ActiveRuntime): void {
    const monitor = active.openCodeLifecycleAdapter?.monitor;
    if (monitor === undefined) return;
    try {
      active.lifecycleMonitorDispose = monitor({
        runId: active.context.runId,
        onFailure: (): void => {
          if (this.active !== active || active.stopRequested || active.status !== "ready") return;
          this.emit(
            runtimeEvent(active, this.nextSequence(active), "failure-redacted", {
              failureCode: "failure-redacted",
              failureSummary: "runtime-event-failed",
              retryable: false,
            }),
          );
          void this.stop(active.context.runId, "failed").catch(() => {
            if (this.active === active) void this.enterRecoveryRequired(active);
          });
        },
      });
    } catch {
      if (this.active === active && !active.stopRequested && active.status === "ready") {
        void this.stop(active.context.runId, "failed").catch(() => {
          if (this.active === active) void this.enterRecoveryRequired(active);
        });
      }
    }
  }

  private disposeLifecycleMonitor(active: ActiveRuntime): boolean {
    const dispose = active.lifecycleMonitorDispose;
    active.lifecycleMonitorDispose = undefined;
    if (dispose === undefined) return true;
    try {
      dispose();
      return true;
    } catch {
      return false;
    }
  }

  private async detachCodexProtocol(active: ActiveRuntime): Promise<boolean> {
    const detach = active.codexDetach;
    active.codexDetach = undefined;
    if (detach === undefined) return true;
    try {
      return await detach();
    } catch {
      return false;
    }
  }

  private handleStdout(active: ActiveRuntime, chunk: Buffer | string): void {
    if (active.stopRequested) {
      active.stdoutParser = undefined;
      return;
    }
    if (active.openCodeLifecycleAdapter !== undefined && active.startupOutput === undefined) return;
    const result = active.stdoutParser?.push(chunk);
    if (result?.ok === false) {
      active.stdoutParser = undefined;
      if (active.openCodeLifecycleAdapter === undefined) this.emitFailure(active);
      else active.startupOutput?.close();
    }
  }

  private handleStdoutLine(active: ActiveRuntime, line: string): void {
    active.startupOutput?.offer(`${line}\n`);
    if (active.openCodeLifecycleAdapter !== undefined) return;
    const event = normalizeSidecarLine(active, this.nextSequence(active), line.trim());
    if (event !== undefined) this.emit(event);
  }

  private handleOpenCodePermission(active: ActiveRuntime, event: SidecarPermissionEvent): void {
    if (this.active !== active || active.stopRequested || active.status !== "ready") return;
    if (approvalRequestIsLive(event))
      this.emit(sidecarRuntimeEvent(active, this.nextSequence(active), event));
  }

  private emitFailure(active: ActiveRuntime): void {
    this.emit(
      runtimeEvent(active, this.nextSequence(active), "failure-redacted", {
        failureCode: "failure-redacted",
        failureSummary: "sidecar-event-denied",
        retryable: false,
      }),
    );
  }

  private recordUnspawnedFailure(
    request: CodingRuntimeLaunchRequest,
    result: FailureResult,
    adapter: OpenCodeLifecycleAdapter | undefined,
  ): FailureResult | Promise<FailureResult> {
    if (adapter?.prepare === undefined || adapter.dispose === undefined)
      return this.recordLaunchFailure(request, result);
    return boundedLifecycleDisposal(
      (signal) => adapter.dispose?.(request.runId, signal) ?? false,
      request.shutdownTimeoutMs,
      (error): void => {
        emitRuntimeDisposalFailure(this.deps, request.runId, error);
      },
    ).then((disposed): FailureResult => {
      if (!disposed)
        emitRuntimeDisposalFailure(
          this.deps,
          request.runId,
          new Error("unspawned-runtime-disposal-unproven"),
        );
      return this.recordLaunchFailure(request, result);
    });
  }

  private recordLaunchFailure(
    request: CodingRuntimeLaunchRequest,
    result: FailureResult,
  ): FailureResult {
    const active = createInactiveRuntime(
      request,
      this.deps.approvalStore,
      this.deps.now,
      this.deps.nowIso,
      this.deps.resolveWorkspaceRootAccess,
    );
    this.emit(
      runtimeEvent(active, this.nextSequence(active), "failure-redacted", {
        failureCode: "failure-redacted",
        failureSummary: "runtime-denied",
        retryable: result.retryable,
      }),
    );
    return result;
  }

  private nextSequence(active: ActiveRuntime): number {
    active.sequence += 1;
    return active.sequence;
  }

  private emit(event: CodingWorkbenchRuntimeEvent): void {
    const validation = validateCodingWorkbenchRuntimeEvent(event);
    if (validation.ok) {
      this.deps.onRuntimeEvent(event);
      return;
    }
    emitInvalidRuntimeEventDiagnostic(this.deps.diagnostics, event, this.deps.now);
  }
}

function emitInvalidRuntimeEventDiagnostic(
  diagnostics: ServerDiagnosticSink | undefined,
  event: Pick<CodingWorkbenchRuntimeEvent, "kind" | "runId">,
  now: () => number,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: event.runId,
    timestamp: new Date(now()).toISOString(),
    operation: "coding-runtime.emit",
    source: "coding-runtime-manager.emit",
    errorClass: "InvalidRuntimeEvent",
    // Issue #3245: `event.kind` is a bounded closed union, but its members number too many to
    // enumerate as individual `message` vocabulary entries. `message` stays a fixed condition
    // label; the specific kind moves to `code` (already documented as "a stable machine-readable
    // code"), which is exactly the shape this value has.
    message: "runtime-event-invalid",
    code: event.kind,
  });
}

// A runtime exit is observed, not thrown. Its line still carries the Keiko-code frames of the site
// that observed it (ADR-0173 D3), the frames every thrown failure line carries, so a customer's log
// names the exit handler of the installed build (#3593). Exported so the Activity Log scenario
// proves this exact line through the real writer and the support analyzer (#4495).
export function emitRuntimeExitDiagnostic(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  code: number | null,
  now: () => number,
  // A closed supervisor refusal (#4068): without it a refused Windows launch read as "signal".
  refusal?: string,
): void {
  const { frames } = describeError(new Error("runtime-exit-observed"));
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date(now()).toISOString(),
    operation: "coding-runtime.exit",
    source: "coding-runtime-manager.exit",
    errorClass: "RuntimeUnexpectedExit",
    // Issue #3245: the process exit code is unbounded per-invocation data, not a fixed condition
    // label — moved to `code` (the field this data actually belongs on), `message` stays fixed.
    message: "runtime-exit-code",
    code: refusal ?? (code === null ? "signal" : String(code)),
    frames,
  });
}

function emitRuntimeStderrSummary(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  summary: CodingRuntimeStderrSummary,
  now: () => number,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date(now()).toISOString(),
    operation: "coding-runtime.stderr",
    source: "coding-runtime-manager.stderr",
    errorClass: "RuntimeStderrSummary",
    // Issue #3245: bytes/lines/truncated are unbounded per-invocation counts, not a fixed
    // condition label — moved to `code` as a compact machine-readable string, `message` fixed.
    message: "runtime-stderr-counts",
    code: `bytes=${String(summary.bytes)}:lines=${String(summary.lines)}:truncated=${String(summary.truncated)}`,
  });
}

function emitRuntimeStreamDrainFailureDiagnostic(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  error: unknown,
  now: () => number,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date(now()).toISOString(),
    operation: "coding-runtime.stream-drain",
    source: "coding-runtime-manager.stream-drain",
    errorClass: contentFreeErrorClass(error),
    message: "runtime-stream-drain-failed",
  });
}

function invalidateApprovalBarrier(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  source: "coding-tool-approval-bridge" | "supervised-approval-store",
  invalidateRun: ((runId: string) => void) | undefined,
  now: () => number,
): boolean {
  if (invalidateRun === undefined) return true;
  try {
    invalidateRun(runId);
    return true;
  } catch (error) {
    emitServerDiagnostic(diagnostics, {
      correlationId: runId,
      timestamp: new Date(now()).toISOString(),
      operation: "coding-runtime.approval-revocation",
      source: `coding-runtime-manager.${source}`,
      errorClass: contentFreeErrorClass(error),
      message: "runtime-approval-revocation-failed",
    });
    return false;
  }
}

function resolvePortableRuntime(
  request: CodingRuntimeLaunchRequest,
  deps: Pick<NormalizedCodingRuntimeManagerDeps, "portableRuntimeResolver">,
): { readonly ok: true; readonly value: ResolvedPortableRuntime | undefined } | FailureResult {
  if (request.runtimeSource === "codex-cli-adapter") return { ok: true, value: undefined };
  if (request.runtimeSource !== "keiko-sidecar") return { ok: true, value: undefined };
  const resolved = deps.portableRuntimeResolver?.(request);
  if (resolved === undefined) return failure("qualification-missing", false);
  return {
    ok: true,
    value: {
      ...resolved,
      managedRoot: join(resolved.resourceRoot, resolved.verification.payloadRootPath),
      executablePath: join(resolved.resourceRoot, resolved.verification.executablePath),
    },
  };
}

function portableAvailabilityFailure(
  resolved: ResolvedPortableRuntime | undefined,
): FailureResult | undefined {
  if (resolved === undefined) return undefined;
  const disk = inspectStagedSidecarPayload(resolved.resourceRoot, resolved.verification);
  const availability = evaluatePortableSidecarAvailability(resolved.verification, {
    target: resolved.target,
    // Every disk fact is recomputed on every lane, so the discovery-to-launch tamper window stays
    // fail-closed everywhere. Only the two checks the admitting policy never performed are omitted:
    // the functional dev lane and the packaged evaluation lane claim no platform signature and no
    // supervisor qualification, so re-asserting them would refuse an honestly weaker record. An
    // absent admission marker still takes the full release-qualified re-check.
    platformAttested:
      resolved.admission === undefined || resolved.admission === "release-qualified",
    ...disk,
  });
  return availability.available ? undefined : failure(availability.reason, false);
}

function runtimeSpawnEligibilityFailure(
  request: CodingRuntimeLaunchRequest,
  deps: NormalizedCodingRuntimeManagerDeps,
  deadline: number,
): FailureResult | undefined {
  try {
    if (
      deps.canSpawnRuntime?.(request) === false ||
      request.startupAuthority?.isCurrent() === false
    )
      return failure("authority-resolution-failed", false);
  } catch (error) {
    emitServerDiagnostic(deps.diagnostics, {
      correlationId: request.runId,
      timestamp: new Date(deps.now()).toISOString(),
      operation: "coding-runtime.spawn-authority",
      source: "coding-runtime-manager.runtimeSpawnEligibilityFailure",
      ...describeError(error),
      message: "runtime-start-failed",
    });
    return failure("authority-resolution-failed", false);
  }
  return startupCancellationFailure(request, deps, deadline);
}

function startupCancellationFailure(
  request: CodingRuntimeLaunchRequest,
  deps: NormalizedCodingRuntimeManagerDeps,
  deadline: number,
): FailureResult | undefined {
  return (
    cancellationFailure(request, deps) ??
    (deps.now() >= deadline ? failure("start-timeout", true) : undefined)
  );
}

function launchWithAuthoritySignal(
  request: CodingRuntimeLaunchRequest,
): CodingRuntimeLaunchRequest {
  const { startupAuthority, signal } = request;
  if (startupAuthority === undefined) return request;
  return {
    ...request,
    signal:
      signal === undefined
        ? startupAuthority.signal
        : AbortSignal.any([signal, startupAuthority.signal]),
  };
}

async function portableAvailabilityFailureAsync(
  resolved: ResolvedPortableRuntime,
  request: CodingRuntimeLaunchRequest,
  deps: NormalizedCodingRuntimeManagerDeps,
  deadline: number,
): Promise<FailureResult | undefined> {
  try {
    const disk = await inspectStagedSidecarPayloadAsync(
      resolved.resourceRoot,
      resolved.verification,
      {
        signal: request.signal,
        deadline,
        now: deps.now,
        securityLogSink: bindSecurityLogCorrelation(processServerLogSink(), request.runId),
      },
    );
    const availability = evaluatePortableSidecarAvailability(resolved.verification, {
      target: resolved.target,
      platformAttested:
        resolved.admission === undefined || resolved.admission === "release-qualified",
      ...disk,
    });
    return availability.available ? undefined : failure(availability.reason, false);
  } catch (error) {
    if (error instanceof PortableTreeAttestationError && error.kind === "cancelled")
      return failure("start-aborted", true);
    if (error instanceof PortableTreeAttestationError && error.kind === "timeout")
      return failure("start-timeout", true);
    emitServerDiagnostic(deps.diagnostics, {
      correlationId: request.runId,
      timestamp: new Date(deps.now()).toISOString(),
      operation: "coding-runtime.payload-attestation",
      source: "coding-runtime-manager.portableAvailabilityFailureAsync",
      ...describeError(error),
      message: "runtime-start-failed",
    });
    return failure("payload-missing", false);
  }
}

function cancellationFailure(
  request: CodingRuntimeLaunchRequest,
  deps: NormalizedCodingRuntimeManagerDeps,
): FailureResult | undefined {
  const cancellation = createDeadlineCancellation({
    signal: request.signal,
    deadlineMs: request.startTimeoutMs,
    now: deps.now,
  });
  try {
    cancellation.throwIfCancellationRequested();
    return undefined;
  } catch (error) {
    if (!isCancellation(error)) throw error;
    return failure(cancellation.reason() === "aborted" ? "start-aborted" : "start-timeout", true);
  }
}

type OpenCodeHandshakeSettlement =
  | { readonly kind: "aborted" }
  | { readonly kind: "ok" }
  | { readonly kind: "timeout" }
  | { readonly kind: "failed"; readonly reason: string };

type CodexStartupCancellationCode = "start-aborted" | "start-timeout";
type CodexStartupStep<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "failed" }
  | { readonly status: "cancelled"; readonly failureCode: CodexStartupCancellationCode };

interface CodexStartupDeadline {
  readonly signal: AbortSignal;
  readonly expiresAt: number;
  failureCode(): CodexStartupCancellationCode | undefined;
  race<T>(promise: Promise<T>): Promise<CodexStartupStep<T>>;
  dispose(): void;
}

function createCodexStartupDeadline(
  request: CodingRuntimeLaunchRequest,
  now: number,
): CodexStartupDeadline {
  const controller = new AbortController();
  let cancellationCode: CodexStartupCancellationCode | undefined;
  let cancel: ((code: CodexStartupCancellationCode) => void) | undefined;
  const cancellation = new Promise<CodexStartupCancellationCode>((resolve) => {
    cancel = resolve;
  });
  const abort = (): void => {
    if (cancellationCode !== undefined) return;
    cancellationCode = "start-aborted";
    controller.abort();
    cancel?.(cancellationCode);
  };
  if (request.signal?.aborted === true) abort();
  else request.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => {
      if (cancellationCode !== undefined) return;
      cancellationCode = "start-timeout";
      controller.abort();
      cancel?.(cancellationCode);
    },
    Math.max(0, request.startTimeoutMs),
  );
  timer.unref();
  return {
    signal: controller.signal,
    expiresAt: now + request.startTimeoutMs,
    failureCode: (): CodexStartupCancellationCode | undefined => cancellationCode,
    async race<T>(promise: Promise<T>): Promise<CodexStartupStep<T>> {
      const operation = promise.then(
        (value): CodexStartupStep<T> => ({ status: "ok", value }),
        (): CodexStartupStep<T> => ({ status: "failed" }),
      );
      const cancelled = cancellation.then((failureCode): CodexStartupStep<T> => ({
        status: "cancelled",
        failureCode,
      }));
      return await Promise.race([operation, cancelled]);
    },
    dispose(): void {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
      cancel = undefined;
    },
  };
}

async function qualifyCodexLaunch(
  adapter: CodexLifecycleAdapter,
  request: CodingRuntimeLaunchRequest,
  deadline: CodexStartupDeadline,
): Promise<{ readonly ok: true } | FailureResult> {
  const input = {
    runId: request.runId,
    signal: deadline.signal,
    timeoutMs: request.startTimeoutMs,
  };
  const qualification = await codexCheck(() => adapter.qualify(input), deadline);
  if (!qualification.ok) return qualification;
  return await codexCheck(() => adapter.inspectProfile(input), deadline);
}

async function codexCheck(
  check: () => Promise<CodexLifecycleCheckResult>,
  deadline: CodexStartupDeadline,
): Promise<{ readonly ok: true } | FailureResult> {
  const cancelled = deadline.failureCode();
  if (cancelled !== undefined) return failure(cancelled, true);
  const outcome = await deadline.race(Promise.resolve().then(check));
  if (outcome.status === "cancelled") return failure(outcome.failureCode, true);
  return outcome.status === "ok" && outcome.value.ok
    ? { ok: true }
    : failure("redistribution-unapproved", false);
}

async function boundedLifecycleDisposal(
  dispose: (signal: AbortSignal) => boolean | Promise<boolean>,
  timeoutMs: number,
  onFailure?: (error: unknown) => void,
): Promise<boolean> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(
      () => {
        const error = new Error("runtime-disposal-timeout");
        controller.abort(error);
        onFailure?.(error);
        resolve(false);
      },
      Math.max(0, timeoutMs),
    );
    timer.unref();
  });
  try {
    const disposed = await Promise.race([
      Promise.resolve().then(() => dispose(controller.signal)),
      timeout,
    ]);
    if (!disposed) controller.abort(new Error("runtime-disposal-unproven"));
    return disposed;
  } catch (error) {
    controller.abort(error);
    onFailure?.(error);
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const FORCED_EXIT_OUTCOMES = {
  reaped: "reaped",
  "root-exited": "root-only",
  "recovery-required": "unproven",
} as const satisfies Record<RuntimeTreeExitResult["status"], RuntimeReapOutcome>;

function recordReapOf(
  deps: NormalizedCodingRuntimeManagerDeps,
  active: ActiveRuntime,
  stage: RuntimeReapStage,
  outcome: RuntimeReapOutcome,
  startedAt: number,
  error?: unknown,
): void {
  recordReapStage(deps.activityLog, {
    runId: active.context.runId,
    stage,
    outcome,
    durationMs: deps.now() - startedAt,
    ...(error === undefined ? {} : { error }),
  });
}

function emitRuntimeDisposalFailure(
  deps: NormalizedCodingRuntimeManagerDeps,
  runId: string,
  error: unknown,
): void {
  emitServerDiagnostic(deps.diagnostics, {
    correlationId: runId,
    timestamp: new Date(deps.now()).toISOString(),
    operation: "coding-runtime.opencode-composition",
    source: "coding-runtime-manager.opencode-dispose",
    ...describeError(error),
    message: "server-operation-failed",
    code: "runtime-disposal-failed",
  });
}

function runtimeStreamDrainCompletion(
  tree: RuntimeProcessTree,
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  now: () => number,
): Promise<boolean> {
  let failureReported = false;
  const reportFailure = (error: unknown): void => {
    if (failureReported) return;
    failureReported = true;
    emitRuntimeStreamDrainFailureDiagnostic(diagnostics, runId, error, now);
  };
  return Promise.all([
    readableDrainCompletion(tree.stdout, reportFailure),
    readableDrainCompletion(tree.stderr, reportFailure),
  ])
    .then(([stdout, stderr]) => stdout && stderr)
    .catch((error: unknown) => {
      reportFailure(error);
      return false;
    });
}

function readableDrainCompletion(
  stream: Readable,
  reportFailure: (error: unknown) => void,
): Promise<boolean> {
  if (stream.readableEnded) return Promise.resolve(true);
  if (stream.closed || stream.destroyed) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const finish = (complete: boolean): void => {
      stream.off("end", onEnd);
      stream.off("close", onClose);
      stream.off("error", onError);
      resolve(complete);
    };
    const onEnd = (): void => {
      finish(true);
    };
    const onClose = (): void => {
      finish(stream.readableEnded);
    };
    const onError = (error: unknown): void => {
      reportFailure(error);
      finish(false);
    };
    stream.once("end", onEnd);
    stream.once("close", onClose);
    stream.once("error", onError);
  });
}

async function prepareCodexLaunch(
  adapter: CodexLifecycleAdapter,
  request: CodingRuntimeLaunchRequest,
  stateRoot: string,
  deadline: CodexStartupDeadline,
): Promise<{ readonly ok: true; readonly stateRoot: string } | FailureResult> {
  const outcome = await deadline.race(
    Promise.resolve().then(() =>
      adapter.prepare({
        runId: request.runId,
        signal: deadline.signal,
        timeoutMs: request.startTimeoutMs,
        stateRoot,
      }),
    ),
  );
  if (outcome.status === "cancelled") return failure(outcome.failureCode, true);
  if (outcome.status === "failed" || !outcome.value.ok) {
    return failure("protocol-schema-mismatch", false);
  }
  return outcome.value;
}

interface PreparedOpenCodeLaunch {
  readonly ok: true;
  readonly env: Record<string, string>;
  readonly parentLifetime?: "stdin-eof";
}

async function prepareOpenCodeLaunch(
  adapter: OpenCodeLifecycleAdapter,
  request: StartingRuntimeRequest,
  executablePath: string,
  env: Record<string, string>,
  verification: PortableSidecarRuntimeVerification,
  now: () => number,
): Promise<PreparedOpenCodeLaunch | FailureResult> {
  if (adapter.prepare === undefined) return { ok: true, env };
  const remaining = request.deadline - now();
  if (remaining <= 0) return failure("start-timeout", true);
  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timeout.abort();
  }, remaining);
  timer.unref();
  const signal =
    request.signal === undefined
      ? timeout.signal
      : AbortSignal.any([timeout.signal, request.signal]);
  try {
    const result = await adapter.prepare({
      runId: request.runId,
      executablePath,
      env,
      verification,
      signal,
      timeoutMs: remaining,
    });
    if (!result.ok) {
      if (signal.aborted || now() >= request.deadline)
        return refusedOpenCodePreparation(request.signal);
      return openCodePrepareFailure(result.reason);
    }
    return {
      ok: true,
      env: mergePreparedOpenCodeEnv(env, result.env),
      ...(result.parentLifetime === "stdin-eof" ? { parentLifetime: result.parentLifetime } : {}),
    };
  } catch {
    return refusedOpenCodePreparation(request.signal);
  } finally {
    clearTimeout(timer);
  }
}

function refusedOpenCodePreparation(signal: AbortSignal | undefined): FailureResult {
  return failure(signal?.aborted === true ? "start-aborted" : "start-timeout", true);
}

function openCodePrepareFailure(reason: string): FailureResult {
  if (reason === OPENCODE_PREPARE_RELAY_CAPACITY) return failure("host-unavailable", true);
  if (reason === "mcp-server-unavailable") return failure(reason, false);
  return failure("protocol-schema-mismatch", false);
}

function mergePreparedOpenCodeEnv(
  managerEnv: Readonly<Record<string, string>>,
  preparedEnv: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const merged = { ...managerEnv, ...preparedEnv };
  for (const [name, value] of Object.entries(managerEnv)) {
    if (
      name.startsWith("KEIKO_CODING_") ||
      name === "KEIKO_MODEL_GATEWAY_URL" ||
      name === "KEIKO_MODEL_PROFILE_ID"
    ) {
      merged[name] = value;
    }
  }
  return merged;
}

async function openCodeHandshakeFailure(
  adapter: OpenCodeLifecycleAdapter,
  request: CodingRuntimeLaunchRequest,
  active: ActiveRuntime,
  onPermission: (event: SidecarPermissionEvent) => void,
  diagnostics: ServerDiagnosticSink | undefined,
  now: () => number,
  deadline: number,
): Promise<FailureResult | undefined> {
  const remaining = deadline - now();
  if (request.signal?.aborted === true) return failure("start-aborted", true);
  if (remaining <= 0) {
    emitOpenCodeHandshakeDiagnostic(diagnostics, request.runId, "timeout", now);
    return failure("start-timeout", true);
  }
  const controller = new AbortController();
  let resolveCancellation: ((outcome: OpenCodeHandshakeSettlement) => void) | undefined;
  const cancellation = new Promise<OpenCodeHandshakeSettlement>((resolve) => {
    resolveCancellation = resolve;
  });
  const abort = (): void => {
    controller.abort();
    resolveCancellation?.({ kind: "aborted" });
  };
  request.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => {
    controller.abort();
    resolveCancellation?.({ kind: "timeout" });
  }, remaining);
  timer.unref();
  const handshake = settleOpenCodeHandshake(adapter, request, active, onPermission, controller);
  try {
    const outcome = await Promise.race([handshake, cancellation]);
    return openCodeHandshakeOutcome(outcome, request, diagnostics, now, deadline);
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", abort);
    resolveCancellation = undefined;
  }
}

function openCodeHandshakeOutcome(
  outcome: OpenCodeHandshakeSettlement,
  request: CodingRuntimeLaunchRequest,
  diagnostics: ServerDiagnosticSink | undefined,
  now: () => number,
  deadline: number,
): FailureResult | undefined {
  if (outcome.kind === "aborted" || request.signal?.aborted === true)
    return failure("start-aborted", true);
  if (outcome.kind === "timeout" || now() >= deadline) {
    emitOpenCodeHandshakeDiagnostic(diagnostics, request.runId, "timeout", now);
    return failure("start-timeout", true);
  }
  if (outcome.kind === "ok") return undefined;
  emitOpenCodeHandshakeDiagnostic(diagnostics, request.runId, outcome.reason, now);
  return failure(openCodeHandshakeFailureCode(outcome.reason), false);
}

function settleOpenCodeHandshake(
  adapter: OpenCodeLifecycleAdapter,
  request: CodingRuntimeLaunchRequest,
  active: ActiveRuntime,
  onPermission: (event: SidecarPermissionEvent) => void,
  controller: AbortController,
): Promise<OpenCodeHandshakeSettlement> {
  return Promise.resolve()
    .then(async () => {
      if (controller.signal.aborted) return { kind: "aborted" as const };
      const result = await adapter.handshake({
        runId: request.runId,
        startupOutput: active.startupOutput ?? closedStartupOutput,
        onPermission,
        signal: controller.signal,
        timeoutMs: request.startTimeoutMs,
      });
      return result.ok
        ? { kind: "ok" as const }
        : { kind: "failed" as const, reason: result.reason };
    })
    .then(
      (result): OpenCodeHandshakeSettlement => result,
      (): OpenCodeHandshakeSettlement => ({ kind: "failed", reason: "handshake-rejected" }),
    );
}

const OPEN_CODE_HANDSHAKE_PHASES: ReadonlySet<string> = new Set([
  ...CODING_SESSION_READ_FAILURE_CODES,
  "target-attestation",
  "config-materialization",
  "endpoint",
  "authenticated-health",
  "authenticated-health-version",
  "unauthenticated-health",
  "openapi-digest",
  "policy-plugin",
  "mcp-readiness",
  "gateway-challenge",
  "tool-facade-challenge",
  "sse-history-reconciliation",
  "session-echo",
  "endpoint-invalid",
  "preparation-missing",
  "readiness-failed",
  "handshake-rejected",
  "timeout",
]);

function openCodeHandshakeFailureCode(reason: string): CodingRuntimeFailureCode {
  if (isSessionReadFailureCode(reason)) return reason;
  if (reason === "authenticated-health-version") return "runtime-version-mismatch";
  // The governing plugin is not active: the runtime would run ungoverned, so it never readies.
  if (reason === "policy-plugin") return "runtime-profile-open";
  if (reason === "mcp-readiness") return "mcp-server-unavailable";
  return reason === "gateway-challenge" ? "gateway-challenge-failed" : "protocol-schema-mismatch";
}

function emitOpenCodeHandshakeDiagnostic(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  reason: string,
  now: () => number,
): void {
  const phase = OPEN_CODE_HANDSHAKE_PHASES.has(reason) ? reason : "unclassified";
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date(now()).toISOString(),
    operation: "coding-runtime.handshake",
    source: "coding-runtime-manager.handshake",
    errorClass: "OpenCodeHandshakeFailure",
    // Issue #3245: `phase` is bounded (OPEN_CODE_HANDSHAKE_PHASES) but not narrowed by `.has()`
    // on a `ReadonlySet<string>`, and enumerating all 16 phases as `message` members would bloat
    // the vocabulary for one condition — moved to `code`, `message` stays the fixed condition.
    message: "runtime-handshake-failed",
    code: phase,
  });
}

function validateAdapterSelection(
  request: CodingRuntimeLaunchRequest,
): { readonly ok: true } | FailureResult {
  if (request.adapterKind === "opencode-compatible") {
    const runtimeOk = request.runtimeSource === "keiko-sidecar";
    const modelOk = request.modelSource !== "chatgpt-codex-subscription-profile";
    return runtimeOk && modelOk ? { ok: true } : failure("adapter-profile-mismatch", false);
  }
  const codexRuntime = request.runtimeSource === "codex-cli-adapter";
  const codexModel = request.modelSource === "chatgpt-codex-subscription-profile";
  return codexRuntime && codexModel ? { ok: true } : failure("adapter-profile-mismatch", false);
}

type ActiveRuntimeDeps = Pick<
  NormalizedCodingRuntimeManagerDeps,
  | "approvalStore"
  | "codingToolApprovals"
  | "verificationPreview"
  | "now"
  | "nowIso"
  | "resolveWorkspaceRootAccess"
  | "diagnostics"
>;

function activeRuntimeDeps(
  deps: ActiveRuntimeDeps,
): Pick<
  ActiveRuntime,
  | "approvalStore"
  | "codingToolApprovals"
  | "verificationPreview"
  | "nowMs"
  | "nowIso"
  | "resolveWorkspaceRootAccess"
  | "diagnostics"
> {
  return {
    diagnostics: deps.diagnostics,
    approvalStore: deps.approvalStore,
    codingToolApprovals: deps.codingToolApprovals,
    verificationPreview: deps.verificationPreview,
    nowMs: deps.now,
    nowIso: deps.nowIso,
    resolveWorkspaceRootAccess: deps.resolveWorkspaceRootAccess,
  };
}

function createActiveRuntime(
  request: CodingRuntimeLaunchRequest,
  tree: RuntimeProcessTree,
  deps: ActiveRuntimeDeps,
  openCodeLifecycleAdapter: OpenCodeLifecycleAdapter | undefined,
  codexLifecycleAdapter?: CodexLifecycleAdapter,
): ActiveRuntime {
  return {
    context: eventContext(request),
    effectiveMode: request.effectiveMode,
    tree,
    holdFinishingWorkspace: request.holdFinishingWorkspace,
    shutdownTimeoutMs: request.shutdownTimeoutMs,
    issuedTaskApprovalMetadata: new Map(),
    ...activeRuntimeDeps(deps),
    openCodeLifecycleAdapter,
    codexLifecycleAdapter,
    startupOutput:
      openCodeLifecycleAdapter === undefined ? undefined : createOpenCodeStartupMailbox(),
    lifecycleMonitorDispose: undefined,
    codexDetach: undefined,
    stdoutParser: undefined,
    stderrDrainer: undefined,
    outputSummary: createCodingRuntimeProcessSummaryAccumulator(),
    errorSummary: createCodingRuntimeProcessSummaryAccumulator(),
    streamDrainComplete: Promise.resolve(false),
    pendingApprovalReviews: new Map(),
    shutdownBarrierComplete: false,
    stopPromise: undefined,
    stopResultStatus: "succeeded",
    stopRequested: false,
    tearingDown: false,
    reconcilePromise: undefined,
    paused: false,
    status: "starting",
    sequence: 0,
  };
}

function createInactiveRuntime(
  request: CodingRuntimeLaunchRequest,
  approvalStore: SupervisedCodingApprovalStore,
  nowMs: () => number,
  nowIso: () => string,
  resolveWorkspaceRootAccess: (() => WorkspaceRootAccess | undefined) | undefined,
): ActiveRuntime {
  return {
    context: eventContext(request),
    effectiveMode: request.effectiveMode,
    tree: inertTree(),
    shutdownTimeoutMs: request.shutdownTimeoutMs,
    approvalStore,
    issuedTaskApprovalMetadata: new Map(),
    codingToolApprovals: undefined,
    verificationPreview: undefined,
    nowMs,
    nowIso,
    resolveWorkspaceRootAccess,
    diagnostics: undefined,
    openCodeLifecycleAdapter: undefined,
    codexLifecycleAdapter: undefined,
    startupOutput: undefined,
    lifecycleMonitorDispose: undefined,
    codexDetach: undefined,
    stdoutParser: undefined,
    stderrDrainer: undefined,
    outputSummary: createCodingRuntimeProcessSummaryAccumulator(),
    errorSummary: createCodingRuntimeProcessSummaryAccumulator(),
    streamDrainComplete: Promise.resolve(true),
    pendingApprovalReviews: new Map(),
    shutdownBarrierComplete: false,
    stopPromise: undefined,
    stopResultStatus: "succeeded",
    stopRequested: false,
    tearingDown: false,
    reconcilePromise: undefined,
    paused: false,
    status: "stopped",
    sequence: 0,
  };
}

function eventContext(request: CodingRuntimeLaunchRequest): RuntimeEventContext {
  return {
    runId: request.runId,
    taskRef: request.taskRef,
    workspaceRoot: request.workspaceRoot,
    runtimeSource: request.runtimeSource,
    modelSource: request.modelSource,
    requestedMode: request.requestedMode,
    effectiveMode: request.effectiveMode,
  };
}

function inertTree(): RuntimeProcessTree {
  const empty = new Readable({ read: (): void => undefined });
  return {
    treeId: "inactive",
    stdout: empty,
    stderr: empty,
    onTreeExit: (): void => undefined,
  };
}

const closedStartupOutput: OpenCodeStartupOutput = {
  nextLine: () => Promise.reject(new Error("runtime-startup-output-closed")),
};

const OPEN_CODE_STARTUP_MAILBOX_MAX_LINES = 64;

function createOpenCodeStartupMailbox(): OpenCodeStartupMailbox {
  const queued: string[] = [];
  let waiter: OpenCodeStartupWaiter | undefined;
  let terminalError: Error | undefined;
  return {
    nextLine(signal): Promise<string> {
      if (terminalError !== undefined) return Promise.reject(terminalError);
      const line = queued.shift();
      if (line !== undefined) return Promise.resolve(line);
      if (signal?.aborted === true)
        return Promise.reject(new Error("runtime-startup-output-aborted"));
      if (waiter !== undefined)
        return Promise.reject(new Error("runtime-startup-output-concurrent-read"));
      return new Promise<string>((resolve, reject) => {
        const abort = (): void => {
          if (waiter?.reject === reject) {
            waiter = undefined;
            reject(new Error("runtime-startup-output-aborted"));
          }
        };
        waiter = { resolve, reject, signal, abort };
        signal?.addEventListener("abort", abort, { once: true });
      });
    },
    offer(line): void {
      if (terminalError !== undefined) return;
      if (waiter !== undefined) {
        const pending = waiter;
        waiter = undefined;
        pending.signal?.removeEventListener("abort", pending.abort);
        pending.resolve(line);
        return;
      }
      if (queued.length >= OPEN_CODE_STARTUP_MAILBOX_MAX_LINES) {
        terminalError = new Error("runtime-startup-output-overflow");
        queued.length = 0;
        return;
      }
      queued.push(line);
    },
    close(): void {
      terminalError ??= new Error("runtime-startup-output-closed");
      queued.length = 0;
      const pending = waiter;
      waiter = undefined;
      pending?.signal?.removeEventListener("abort", pending.abort);
      pending?.reject(terminalError);
    },
  };
}

function preflightExecutable(
  request: CodingRuntimeLaunchRequest,
  resolvedManagedRoot?: string,
  resolvedExecutablePath?: string,
): PreflightOk | FailureResult {
  const managedRoot = realPath(resolvedManagedRoot ?? request.managedRoot);
  const workspaceRoot = realPath(request.workspaceRoot);
  const executablePath = executableRealPath(resolvedExecutablePath ?? request.executablePath);
  if (managedRoot === undefined || workspaceRoot === undefined || executablePath === undefined) {
    return failure("sidecar-missing", false);
  }
  // A workspace that contains Keiko's own managed runtime (a home folder holding a portable
  // install, or a Keiko checkout in the dev lane) is refused: the agent could change the runtime it
  // runs on. The person can fix this by choosing another folder, so it is named as an unqualified
  // workspace rather than an internal failure (#4335).
  if (pathInside(workspaceRoot, managedRoot)) return failure("workspace-unqualified", false);
  if (!pathInside(managedRoot, executablePath)) return failure("sidecar-unmanaged", false);
  return { ok: true, executablePath, managedRoot, workspaceRoot };
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function executableRealPath(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    accessSync(real, constants.X_OK);
    return real;
  } catch {
    return undefined;
  }
}

function pathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function buildRuntimeEnv(
  request: CodingRuntimeLaunchRequest,
  processEnv: NodeJS.ProcessEnv,
  codexStateRoot?: string,
  codexEgress?: ReviewedCodexEgressPolicy,
): { readonly ok: true; readonly value: Record<string, string> } | FailureResult {
  if (request.inheritedEnvAllowlist.some((name) => SECRET_ENV_NAME.test(name))) {
    return failure("env-secret-denied", false);
  }
  if (!isLoopbackUrl(request.gatewayUrl)) return failure("gateway-non-loopback", false);
  const env: Record<string, string> = {
    ...buildSandboxEnv(processEnv, request.inheritedEnvAllowlist),
    ...runtimeProjectionEnv(request),
  };
  if (request.adapterKind === "codex-cli") {
    if (codexStateRoot === undefined || codexEgress === undefined) {
      return failure("runtime-state-unavailable", false);
    }
    for (const name of GLOBAL_RUNTIME_ENV_NAMES) Reflect.deleteProperty(env, name);
    for (const name of INHERITED_EGRESS_ENV_NAMES) Reflect.deleteProperty(env, name);
    Object.assign(env, isolatedCodexRuntimeEnv(codexStateRoot), codexEgressEnv(codexEgress));
  }
  return envContainsDeniedSecret(env, processEnv, request.inheritedEnvAllowlist)
    ? failure("env-secret-denied", false)
    : { ok: true, value: env };
}

function isolatedCodexRuntimeEnv(stateRoot: string): Record<string, string> {
  const home = join(stateRoot, "home");
  const temporary = join(stateRoot, "tmp");
  return {
    CODEX_HOME: join(stateRoot, "codex-home"),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(stateRoot, "xdg-config"),
    XDG_DATA_HOME: join(stateRoot, "xdg-data"),
    XDG_CACHE_HOME: join(stateRoot, "xdg-cache"),
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
  };
}

function codexStateRoot(
  localSecretRoot: string | undefined,
  request: CodingRuntimeLaunchRequest,
): string | undefined {
  const root = localSecretRoot === undefined ? undefined : realPath(localSecretRoot);
  if (root === undefined) return undefined;
  const identity = createHash("sha256")
    .update(request.runId)
    .update("\0")
    .update(request.treeBindingId)
    .digest("hex");
  return join(root, CODEX_STATE_DIRECTORY, identity);
}

function validatePreparedCodexStateRoot(
  preparedStateRoot: string,
  expectedStateRoot: string,
  preflight: PreflightOk,
): string | undefined {
  const prepared = realPath(preparedStateRoot);
  const expectedParent = realPath(dirname(expectedStateRoot));
  if (
    prepared === undefined ||
    expectedParent === undefined ||
    dirname(prepared) !== expectedParent ||
    basename(prepared) !== basename(expectedStateRoot)
  ) {
    return undefined;
  }
  if (
    pathInside(preflight.managedRoot, prepared) ||
    pathInside(preflight.workspaceRoot, prepared)
  ) {
    return undefined;
  }
  return prepared;
}

function qualifyCodexEgress(
  request: CodingRuntimeLaunchRequest,
  deps: Pick<NormalizedCodingRuntimeManagerDeps, "qualifyCodexEgress" | "diagnostics" | "now">,
): { readonly ok: true; readonly value: ReviewedCodexEgressPolicy } | FailureResult {
  try {
    const policy = deps.qualifyCodexEgress?.(request);
    return policy !== undefined && validCodexEgressPolicy(policy)
      ? { ok: true, value: policy }
      : failure("egress-unqualified", false);
  } catch (error) {
    recordLaunchStepFailure(deps, request.runId, "qualify-codex-egress", error);
    return failure("egress-unqualified", false);
  }
}

/** The step of a launch or shutdown that threw, body-free, so the refusal it caused is explained. */
function recordLaunchStepFailure(
  deps: Pick<NormalizedCodingRuntimeManagerDeps, "diagnostics" | "now">,
  runId: string,
  step: "revoke-runtime" | "abort-in-flight-actions" | "quiesce-turn" | "qualify-codex-egress",
  error: unknown,
): void {
  const detail = describeError(error);
  emitServerDiagnostic(deps.diagnostics, {
    correlationId: runId,
    timestamp: new Date(deps.now()).toISOString(),
    operation: "coding-runtime.lifecycle-step",
    source: "coding-runtime-manager.lifecycle-step",
    errorClass: contentFreeErrorClass(error),
    message: "server-operation-failed",
    code: `step=${step}`,
    ...(detail.frames === undefined ? {} : { frames: detail.frames }),
    ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
  });
}

function validCodexEgressPolicy(policy: ReviewedCodexEgressPolicy): boolean {
  return (
    policy.verified &&
    policy.receipt.length > 0 &&
    validDirectEgress((policy as { readonly directEgress: unknown }).directEgress) &&
    validCodexProxyPolicy(policy) &&
    validCodexNoProxyPolicy(policy) &&
    validCodexCaPolicy(policy) &&
    (policy.httpsProxy !== undefined || policy.directEgress === "approved")
  );
}

function validDirectEgress(value: unknown): value is ReviewedCodexEgressPolicy["directEgress"] {
  return value === "disabled" || value === "approved";
}

function validCodexProxyPolicy(policy: ReviewedCodexEgressPolicy): boolean {
  return policy.httpsProxy === undefined || validHttpsProxy(policy.httpsProxy) !== undefined;
}

function validCodexNoProxyPolicy(policy: ReviewedCodexEgressPolicy): boolean {
  if (policy.noProxy === undefined) return true;
  return (
    policy.httpsProxy !== undefined &&
    policy.directEgress === "approved" &&
    validNoProxy(policy.noProxy)
  );
}

function validCodexCaPolicy(policy: ReviewedCodexEgressPolicy): boolean {
  return policy.caBundlePath === undefined
    ? policy.serverConfigRoot === undefined
    : validCaBundlePath(policy.caBundlePath, policy.serverConfigRoot);
}

function validHttpsProxy(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === ""
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function validNoProxy(value: string): boolean {
  return value.length > 0 && !/[\r\n\0]/u.test(value);
}

function validCaBundlePath(path: string, configRoot: string | undefined): boolean {
  const root = configRoot === undefined ? undefined : realPath(configRoot);
  const bundle = realPath(path);
  if (root === undefined || bundle === undefined || !pathInside(root, bundle)) return false;
  try {
    accessSync(bundle, constants.R_OK);
    return statSync(bundle).isFile();
  } catch {
    return false;
  }
}

function codexEgressEnv(policy: ReviewedCodexEgressPolicy): Record<string, string> {
  const proxy = policy.httpsProxy === undefined ? {} : { HTTPS_PROXY: policy.httpsProxy };
  const noProxy = policy.noProxy === undefined ? {} : { NO_PROXY: policy.noProxy };
  const ca = policy.caBundlePath === undefined ? {} : { SSL_CERT_FILE: policy.caBundlePath };
  return { ...proxy, ...noProxy, ...ca };
}

function runtimeProjectionEnv(request: CodingRuntimeLaunchRequest): Record<string, string> {
  return {
    KEIKO_CODING_RUN_ID: request.runId,
    KEIKO_CODING_TASK_REF: request.taskRef,
    KEIKO_CODING_ADAPTER_KIND: request.adapterKind,
    KEIKO_CODING_RUNTIME_SOURCE: request.runtimeSource,
    KEIKO_CODING_MODEL_SOURCE: request.modelSource,
    KEIKO_CODING_MODE: request.effectiveMode,
    KEIKO_CODING_WORKSPACE_ROOT: request.workspaceRoot,
    KEIKO_MODEL_GATEWAY_URL: request.gatewayUrl,
    KEIKO_MODEL_PROFILE_ID: request.modelProfileId,
  };
}

// The child env is the allowlisted names (none of them secret-named, checked above) plus Keiko's
// own run projection. A denial therefore compares those values against the host values whose NAME
// says they carry a credential: the broad every-host-value set is right for scrubbing captured
// output, but as a launch gate it refused every Full-access run on a host that also exports
// `KEIKO_CODING_DEPLOYMENT_CEILING=autonomous-delivery` — the projected mode equalled it (#3897).
function envContainsDeniedSecret(
  env: Record<string, string>,
  processEnv: NodeJS.ProcessEnv,
  allowlist: readonly string[],
): boolean {
  const deniedValues = new Set(
    collectSensitiveEnvValues(secretNamedEntries(processEnv), allowlist),
  );
  return Object.values(env).some((value) => deniedValues.has(value));
}

function secretNamedEntries(processEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(processEnv).filter(([name]) => SECRET_ENV_NAME.test(name)),
  );
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

function codexRetryable(code: CodingRuntimeFailureCode): boolean {
  return code === "start-aborted" || code === "start-timeout";
}

function failure(code: CodingRuntimeFailureCode, retryable: boolean): FailureResult {
  return { ok: false, failureCode: code, retryable };
}

// A launch the Windows supervisor refused names the refusing step (#4068). The refusal is the cause:
// the handshake that then failed against a runtime that never started, or the crash it was read as,
// is its symptom. The same holds for a path lookup Windows denied the started runtime (#4774). A
// person's own abort stays an abort.
function refusedLaunchFailure(active: ActiveRuntime, observed: FailureResult): FailureResult {
  if (observed.failureCode === "start-aborted") return observed;
  const refusal =
    active.tree.resourceLimitReason?.() ??
    supervisorRefusalFailureCode(active.tree.failureReason?.()) ??
    active.startupFailureCode;
  return refusal === undefined ? observed : failure(refusal, false);
}

/** The process end is what stays open; what ended the start is named beside it (#4944). */
function unprovenStartFailure(
  active: ActiveRuntime,
  observed: FailureResult,
): Extract<CodingRuntimeStartResult, { ok: false }> {
  const { failureCode } = refusedLaunchFailure(active, observed);
  return {
    ...failure("runtime-reap-unproven", false),
    ...(failureCode === "runtime-reap-unproven" ? {} : { observedFailureCode: failureCode }),
  };
}

function observeSandboxAttestation(
  deps: Pick<NormalizedCodingRuntimeManagerDeps, "diagnostics" | "now" | "onSandboxAttestation">,
  request: CodingRuntimeLaunchRequest,
  launched: Extract<RuntimeSupervisorSpawnResult, { ok: true }>,
): boolean {
  const { runId } = request;
  const { sandboxAttestation } = launched;
  try {
    if (sandboxAttestation.backend === "windows-process-tree")
      request.onProcessGuardUnavailable?.(true);
    else if (launched.processGuardUnavailable === true) request.onProcessGuardUnavailable?.();
    deps.onSandboxAttestation?.(runId, sandboxAttestation);
    return true;
  } catch (error) {
    emitSandboxAttestationFailureDiagnostic(deps.diagnostics, runId, error, deps.now);
    return false;
  }
}

type SpawnWorkspaceRootProof = { readonly ok: true; readonly cwd: string } | { readonly ok: false };

/**
 * The exact managed-root proof taken immediately before a runtime spawn (#3347 owner P1).
 *
 * The run surface proves workspace access once, before backend construction, and OpenCode/Codex
 * preparation then awaits (qualification, prepare, egress). A worktree archived or identity-replaced
 * during those awaits would previously still receive a long-lived runtime tree, because the resolver
 * was only copied onto `ActiveRuntime` for later supervised file-event classification and was never
 * consulted at the spawn itself. This re-runs it and requires the same managed-task grant for the
 * identical admitted canonical root; the spawn then uses that proven path as its cwd.
 *
 * A run composed WITHOUT a resolver is not bound to a managed root (the same convention
 * `resolveSupervisedWorkspaceFs` follows for its node-fs fallback), so it keeps the request's own
 * root and its previous outcome.
 */
function proveSpawnWorkspaceRoot(
  resolveAccess: (() => WorkspaceRootAccess | undefined) | undefined,
  workspaceRoot: string,
): SpawnWorkspaceRootProof {
  if (resolveAccess === undefined) return { ok: true, cwd: workspaceRoot };
  try {
    const canonicalRoot = resolveAccess()?.canonicalRoot;
    return canonicalRoot === workspaceRoot ? { ok: true, cwd: canonicalRoot } : { ok: false };
  } catch {
    return { ok: false };
  }
}

// Only paths from the admitted launch packet can supply a role for the child's startup error.
function windowsStartupPaths(launch: RuntimeSupervisorLaunchRequest): WindowsStartupPaths {
  return {
    "run-config": launch.env.XDG_CONFIG_HOME,
    "run-state": launch.env.XDG_STATE_HOME,
    "run-home": launch.env.USERPROFILE,
    "run-temp": launch.env.TEMP,
    workspace: launch.cwd,
    "runtime-image": launch.executable,
  };
}

function supervisorLaunchRequest(
  request: CodingRuntimeLaunchRequest,
  executable: string,
  env: Record<string, string>,
  args: readonly string[],
  // The canonical root of the capability proved immediately before this spawn (see
  // proveSpawnWorkspaceRoot): the long-lived tree starts in the path that just re-proved, not in
  // the request string admitted before the preparation awaits.
  cwd: string,
  egressPolicy?: LongLivedRuntimeEgressPolicy,
): Parameters<RuntimeProcessSupervisor["spawnOwnedTree"]>[0] {
  return {
    runId: request.runId,
    recoveryHandle: request.recoveryHandle ?? request.treeBindingId.slice(0, 32),
    treeBindingId: request.treeBindingId,
    executable,
    args,
    cwd,
    env,
    qualification: request.confinement ?? {
      platform: "win32",
      arch: "x64",
      backend: "windows-job-object",
      releaseReceipt: "unqualified",
    },
    launchProfile: CLOSED_RUNTIME_LAUNCH_PROFILE,
    runtimeSource: request.runtimeSource,
    modelSource: request.modelSource,
    authorityEnvelopeDigest: request.authorityEnvelopeDigest,
    egressPolicy: egressPolicy ?? {
      kind: "loopback-only",
      reviewedEgressReceipt: request.confinement?.releaseReceipt ?? "unqualified",
    },
  };
}

function codexRuntimeEgressPolicy(
  policy: ReviewedCodexEgressPolicy,
  deps: Pick<NormalizedCodingRuntimeManagerDeps, "diagnostics" | "now">,
  runId: string,
): LongLivedRuntimeEgressPolicy | undefined {
  const reviewedEgressReceipt = `sha256:${digestValue(policy.receipt)}`;
  if (policy.httpsProxy === undefined) {
    return { kind: "approved-direct", reviewedEgressReceipt };
  }
  const proxy = validHttpsProxy(policy.httpsProxy);
  if (proxy === undefined) throw new Error("egress-unqualified");
  try {
    return {
      kind: "enterprise-proxy",
      reviewedEgressReceipt,
      directEgress: policy.directEgress,
      proxyIdentityDigest: digestValue(new URL(proxy).origin),
      ...(policy.caBundlePath === undefined
        ? {}
        : {
            caIdentityDigest: createHash("sha256")
              .update(readFileSync(policy.caBundlePath))
              .digest("hex"),
          }),
      ...(policy.noProxy === undefined
        ? {}
        : { noProxyIdentityDigest: digestValue(policy.noProxy) }),
    };
  } catch (error) {
    emitCodexEgressPolicyFailureDiagnostic(deps.diagnostics, runId, error, deps.now);
    return undefined;
  }
}

function emitSandboxAttestationFailureDiagnostic(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  error: unknown,
  now: () => number,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date(now()).toISOString(),
    operation: "coding-runtime.readiness.failed",
    source: "coding-runtime-manager.sandbox-attestation",
    errorClass: contentFreeErrorClass(error),
    message: "runtime-start-failed",
    code: "sandbox-attestation-observer",
  });
}

function emitCodexEgressPolicyFailureDiagnostic(
  diagnostics: ServerDiagnosticSink | undefined,
  runId: string,
  error: unknown,
  now: () => number,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: runId,
    timestamp: new Date(now()).toISOString(),
    operation: "coding-runtime.readiness.failed",
    source: "coding-runtime-manager.egress-policy",
    errorClass: contentFreeErrorClass(error),
    message: "runtime-start-failed",
    code: "egress-policy-attestation",
  });
}

function digestValue(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function runtimeExitEvent(
  active: ActiveRuntime,
  sequence: number,
  code: number | null,
): CodingWorkbenchRuntimeEvent {
  if (code === 0 && active.tree.resourceLimitReason?.() === undefined) {
    return runtimeEvent(active, sequence, "runtime-stopped", { health: "stopped" });
  }
  return runtimeEvent(active, sequence, "failure-redacted", {
    failureCode: "failure-redacted",
    failureSummary: "runtime-failed",
    retryable: true,
  });
}

function boundedExitCode(code: number | null): number | null {
  return code !== null && Number.isSafeInteger(code) && code >= 0 && code <= 255 ? code : null;
}

function exitResultStatus(code: number | null): CodingRuntimeRunResult["status"] {
  if (code === null) return "signalled";
  return code === 0 ? "succeeded" : "failed";
}

function runtimeEvent(
  active: ActiveRuntime,
  sequence: number,
  kind: CodingWorkbenchRuntimeEvent["kind"],
  details: Partial<CodingWorkbenchRuntimeEvent>,
): CodingWorkbenchRuntimeEvent {
  return {
    schemaVersion: CODING_WORKBENCH_SCHEMA_VERSION,
    eventId: `coding-runtime-${active.context.runId}-${String(sequence)}`,
    runId: active.context.runId,
    occurredAt: active.nowIso(),
    kind,
    ...runtimeContextFields(active, kind),
    ...details,
  };
}

function runtimeContextFields(
  active: ActiveRuntime,
  kind: CodingWorkbenchRuntimeEvent["kind"],
): Partial<CodingWorkbenchRuntimeEvent> {
  if (kind === "runtime-started") {
    return {
      runtimeSource: active.context.runtimeSource,
      modelSource: active.context.modelSource,
      requestedMode: active.context.requestedMode,
      effectiveMode: active.effectiveMode,
    };
  }
  if (kind === "runtime-stopped") {
    return {
      runtimeSource: active.context.runtimeSource,
      modelSource: active.context.modelSource,
      effectiveMode: active.effectiveMode,
    };
  }
  if (kind === "runtime-health") {
    return { runtimeSource: active.context.runtimeSource, modelSource: active.context.modelSource };
  }
  return {};
}

function normalizeSidecarLine(
  active: ActiveRuntime,
  sequence: number,
  line: string,
): CodingWorkbenchRuntimeEvent | undefined {
  const parsed = parseCodingSidecarEventLine(line);
  if (parsed.status === "empty") return undefined;
  return parsed.status === "invalid"
    ? runtimeEvent(active, sequence, "failure-redacted", invalidSidecarEventDetails())
    : sidecarRuntimeEvent(active, sequence, parsed.event);
}

function sidecarRuntimeEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarHealthEvent | SidecarPermissionEvent,
): CodingWorkbenchRuntimeEvent {
  if (event.type === "health") {
    return runtimeEvent(active, sequence, "runtime-health", { health: event.health });
  }
  const request = permissionRequest(event);
  const validation = validateCodingWorkbenchPermissionRequest(request);
  if (!validation.ok) {
    return runtimeEvent(active, sequence, "failure-redacted", invalidSidecarEventDetails());
  }
  if (
    event.nativeAction?.githubReview !== undefined ||
    event.nativeAction?.githubThreadDigest !== undefined
  )
    return githubReviewPermissionEvent(active, sequence, event, request);
  const unavailable = unavailableRuntimeActionEvent(active, sequence, event, request);
  if (unavailable !== undefined) return unavailable;
  const autonomous = autonomousDeliveryRuntimeEvent(active, sequence, event, request);
  if (autonomous !== undefined) return autonomous;
  const supervised = supervisedCodingRuntimeEvent(active, sequence, event, request);
  if (supervised !== undefined) return supervised;
  return governedPermissionEvent(active, sequence, event, request);
}

function governedPermissionEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
  request: CodingWorkbenchPermissionRequest,
): CodingWorkbenchRuntimeEvent {
  const decision = decideCodingWorkbenchActionForMode(
    active.effectiveMode,
    request.actionClass,
    request.connectorScopes ?? [],
  );
  if (!decision.allowed) {
    return runtimeEvent(active, sequence, "failure-redacted", {
      failureCode: decision.reasonCode,
      failureSummary: decision.reasonCode,
      retryable: false,
    });
  }
  const shown = shownVerification(event, active);
  if (!observeAskWithReview(active, event, request.actionKind, shown)) {
    return supervisedPolicyFailureEvent(active, sequence, "approval-proof-stale");
  }
  return runtimeEvent(active, sequence, "permission-requested", {
    permissionRequest: request,
  });
}

function validNativeGitHubPreview(event: SidecarPermissionEvent): boolean {
  const thread = event.nativeAction?.githubThreadDigest;
  if (thread !== undefined)
    return /^[a-f0-9]{64}$/u.test(thread) && thread === event.approvalDigest;
  const preview = event.nativeAction?.githubReview;
  return (
    isGitHubReviewConfirmation(preview) &&
    gitHubNativeReviewDigest(preview) === event.approvalDigest
  );
}

/** The native GitHub owner already applied the live policy and requires an exact decision in every mode. */
function githubReviewPermissionEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
  request: CodingWorkbenchPermissionRequest,
): CodingWorkbenchRuntimeEvent {
  const unavailable = unavailableRuntimeActionEvent(active, sequence, event, request);
  if (unavailable !== undefined) return unavailable;
  if (
    request.nativePermission !== "mcp" ||
    request.actionClass !== "network-egress" ||
    !validNativeGitHubPreview(event) ||
    !observeAskWithReview(active, event, undefined)
  )
    return supervisedPolicyFailureEvent(active, sequence, "approval-proof-stale");
  return runtimeEvent(active, sequence, "permission-requested", { permissionRequest: request });
}

/**
 * The ADR-0138 D2 resource scope each action class belongs to. Total over the closed action-class
 * union so a new class cannot silently inherit a scope it was never assigned.
 */
const ACTION_CLASS_RESOURCE_SCOPE: Readonly<
  Record<CodingWorkbenchActionClass, CodingWorkbenchPolicyResourceScope>
> = Object.freeze({
  "workspace-read": "workspace-contained",
  "workspace-write": "workspace-contained",
  "command-execution": "workspace-contained",
  verification: "workspace-contained",
  "connector-access": "internet",
  "network-egress": "internet",
  "delivery-substrate": "delivery",
} as const satisfies Readonly<
  Record<CodingWorkbenchActionClass, CodingWorkbenchPolicyResourceScope>
>);

function unavailableRuntimeActionEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
  request: CodingWorkbenchPermissionRequest,
): CodingWorkbenchRuntimeEvent | undefined {
  if (active.stopRequested || event.operatorStopped === true) {
    return runtimeEvent(active, sequence, "failure-redacted", {
      failureCode: "operator-stopped",
      failureSummary: "operator-stopped",
      retryable: false,
    });
  }
  if (request.actionClass === "connector-access") {
    return runtimeEvent(active, sequence, "failure-redacted", {
      failureCode: "connector-access-denied",
      failureSummary: "connector-access-denied",
      retryable: false,
    });
  }
  if (request.actionClass === "delivery-substrate") {
    return runtimeEvent(active, sequence, "failure-redacted", {
      failureCode: "delivery-denied",
      failureSummary: "delivery-denied",
      retryable: false,
    });
  }
  return undefined;
}

/** The most asks that queue behind the shown one; the ask past it is refused as a denial. */
export const MAX_QUEUED_APPROVALS_PER_RUN = 64;
/** The most asks whose review facts a run keeps: every queued one, the shown one and a new one. */
const MAX_PENDING_APPROVAL_REVIEWS = MAX_QUEUED_APPROVALS_PER_RUN + 2;
/** The most change text those reviews keep together: asks wait in parallel, but not at full size. */
const MAX_PENDING_APPROVAL_REVIEW_CHARS = 4 * GOVERNED_PATCH_MAX_BYTES;

/** A review waits until its ask is answered, has expired, or its call has ended. */
interface KeptApprovalReview {
  readonly review: CodingWorkbenchRuntimePendingApprovalReview;
  readonly expiresAt: string;
  readonly requestingSignal: AbortSignal | undefined;
}

function stillWaits({ expiresAt, requestingSignal }: KeptApprovalReview, nowIso: string): boolean {
  return expiresAt > nowIso && requestingSignal?.aborted !== true;
}

function reviewedChars(review: CodingWorkbenchRuntimePendingApprovalReview): number {
  return (review.nativeAction?.changes ?? []).reduce((sum, { patch }) => sum + patch.length, 0);
}

/**
 * The change of a waiting ask is never taken back: the oldest one is the card on the screen. When
 * the waiting changes fill their room, the new ask keeps its facts without its change instead, and
 * a card without the change can only be denied.
 */
function rememberApprovalReview(
  reviews: Map<string, KeptApprovalReview>,
  review: CodingWorkbenchRuntimePendingApprovalReview,
  { nowIso, ...wait }: Omit<KeptApprovalReview, "review"> & { readonly nowIso: string },
): boolean {
  reviews.delete(review.requestId);
  for (const [requestId, kept] of reviews) if (!stillWaits(kept, nowIso)) reviews.delete(requestId);
  const [oldest] = reviews.keys();
  if (oldest !== undefined && reviews.size >= MAX_PENDING_APPROVAL_REVIEWS) reviews.delete(oldest);
  const waiting = [...reviews.values()].reduce((sum, kept) => sum + reviewedChars(kept.review), 0);
  const fits = waiting + reviewedChars(review) <= MAX_PENDING_APPROVAL_REVIEW_CHARS;
  reviews.set(review.requestId, { review: fits ? review : withoutChanges(review), ...wait });
  return fits;
}

// The card of such an ask can only be denied, so the log says why its change is not there.
function reportDroppedChange(
  active: ActiveRuntime,
  review: CodingWorkbenchRuntimePendingApprovalReview,
): void {
  emitServerDiagnostic(active.diagnostics, {
    correlationId: active.context.runId,
    timestamp: active.nowIso(),
    operation: "coding-runtime.tool-bridge",
    source: "coding-runtime-manager.approval-review",
    errorClass: "ApprovalChangeDropped",
    message: "approval-change-over-budget",
    code: `requestId=${review.requestId}:chars=${String(reviewedChars(review))}`,
  });
}

function withoutChanges(
  review: CodingWorkbenchRuntimePendingApprovalReview,
): CodingWorkbenchRuntimePendingApprovalReview {
  if (review.nativeAction === undefined) return review;
  const { permission, resources } = review.nativeAction;
  return { ...review, nativeAction: { permission, resources } };
}

/**
 * Projects the reviewable changeset facts of a governed `file-edit` ask (#2802). The admission
 * projection has already fail-closed on every escaping, duplicated or oversized path shape, and the
 * shared public contract re-validates here: a review is retained only when the whole payload is
 * admissible, so an operator surface can never render a path the runtime itself would refuse.
 *
 * Deliberately NOT attached to the runtime event: the paths are model-selected content and ride
 * only the authenticated app-session channel, never a snapshot, the SSE projection, or evidence
 * (#2644). Only the path, the file count and the line counts of a governed edit travel; its patch is
 * reviewed in the changeset card.
 */
function approvalReviewFacts(
  event: SidecarPermissionEvent,
  shown: CodingVerificationPreviewResult | undefined,
): CodingWorkbenchRuntimePendingApprovalReview | undefined {
  if (event.nativeAction !== undefined) return nativeActionReviewFacts(event);
  if (event.actionKind === "verification-command") return verificationReviewFacts(event, shown);
  if (event.actionKind === "git-branch") return gitBranchReviewFacts(event);
  if (event.actionKind !== "file-edit") return undefined;
  const declared = event.allowedRelativePaths ?? [];
  const paths = declared.slice(0, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS);
  const pending: CodingWorkbenchRuntimePendingApprovalReview = {
    requestId: event.requestId,
    paths,
    pathsTruncated: paths.length < declared.length,
    fileCount: event.fileCount ?? declared.length,
    addedLines: event.addedLines ?? 0,
    deletedLines: event.deletedLines ?? 0,
  };
  return validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({
    session: "active",
    pending,
  }).ok
    ? pending
    : undefined;
}

/**
 * The command lines a governed verification ask would run (ADR-0124 D6): the person decides about
 * what Approve runs, not a bare class label. Transient review-channel state only, like the native
 * action facts; the preview port is body-free in every log and the ask itself stays content-free.
 */
function shownVerification(
  event: SidecarPermissionEvent,
  active: Pick<ActiveRuntime, "context" | "verificationPreview">,
): CodingVerificationPreviewResult | undefined {
  const port = active.verificationPreview;
  if (event.actionKind !== "verification-command" || port === undefined) return undefined;
  if (event.commandLabel === undefined) return undefined;
  return port(event.commandLabel, active.context.runId, {
    actionId: event.actionId,
    packageDir: event.packageDir,
  });
}

/**
 * The task branch a governed `git-branch` ask would create (#4491 U-27): the person approves a named
 * branch, not a bare class label. The name was bound to the approved digest at the protocol
 * boundary; it rides the authenticated review channel only and never reaches the Activity Log.
 */
function gitBranchReviewFacts(
  event: SidecarPermissionEvent,
): CodingWorkbenchRuntimePendingApprovalReview | undefined {
  if (event.branchName === undefined) return undefined;
  return {
    requestId: event.requestId,
    gitBranch: { branchName: event.branchName },
    paths: [],
    pathsTruncated: false,
    fileCount: 0,
    addedLines: 0,
    deletedLines: 0,
  };
}

function verificationReviewFacts(
  event: SidecarPermissionEvent,
  shown: CodingVerificationPreviewResult | undefined,
): CodingWorkbenchRuntimePendingApprovalReview | undefined {
  if (shown === undefined) return undefined;
  return {
    requestId: event.requestId,
    verificationPreview: shown.preview,
    paths: [],
    pathsTruncated: false,
    fileCount: 0,
    addedLines: 0,
    deletedLines: 0,
  };
}

/**
 * The native OpenCode action a policy ask waits on (#3897): the permission and the resources it
 * named, so the human decides about the real command, URL or path. An edit carries the change it
 * would write and its contained paths in `paths` as well; other actions carry no path list. Like the governed file-edit
 * facts, this is model-selected text on the authenticated review channel only.
 */
function nativeActionReviewFacts(
  event: SidecarPermissionEvent,
): CodingWorkbenchRuntimePendingApprovalReview | undefined {
  const action = event.nativeAction;
  if (action === undefined) return undefined;
  const files = event.kind === "workspace-write" ? [...new Set(action.resources)] : [];
  const paths = files.slice(0, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS);
  const pending: CodingWorkbenchRuntimePendingApprovalReview = {
    requestId: event.requestId,
    nativeAction: nativeActionReview(action),
    paths,
    pathsTruncated: files.length > paths.length,
    fileCount: files.length,
    ...changedLineCounts(action.edit?.changes ?? []),
  };
  return validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({
    session: "active",
    pending,
  }).ok
    ? pending
    : { ...pending, paths: [], pathsTruncated: false, fileCount: 0 };
}

function nativeActionReview(action: SidecarNativeAction): CodingWorkbenchNativeActionReview {
  return {
    permission: action.permission,
    resources: action.resources,
    ...(action.jira === undefined ? {} : { jira: action.jira }),
    ...(action.githubReview === undefined ? {} : { githubReview: action.githubReview }),
    ...(action.githubThreadDigest === undefined || action.githubThread === undefined
      ? {}
      : { githubThread: action.githubThread }),
    ...(action.edit === undefined ? {} : { changes: action.edit.changes }),
  };
}

/** Counted from the lines the person is shown; the texts carry hunks only, no file header. */
function changedLineCounts(changes: readonly CodingWorkbenchNativeActionChange[]): {
  readonly addedLines: number;
  readonly deletedLines: number;
} {
  let addedLines = 0;
  let deletedLines = 0;
  for (const { patch } of changes) {
    addedLines += patch.match(/^\+/gmu)?.length ?? 0;
    deletedLines += patch.match(/^-/gmu)?.length ?? 0;
  }
  return { addedLines, deletedLines };
}

/**
 * ADR-0138 D2 fixes a NORMATIVE monotonicity invariant: for a fixed (resource scope, risk) the
 * effect never becomes stricter as the mode rises. This branch previously hard-denied every action
 * whose class was not `workspace-read` with `delivery-denied` — which the orchestrator turns into a
 * terminal failed run — so a scoped file edit and an allowlisted verification command that
 * Supervised workspace admits outright killed the run under the WIDER Full access. Workspace-
 * contained actions therefore run the exact same dispatcher Supervised workspace runs, keeping the
 * independent containment and verifier-allowlist gates in force. Delivery and connector requests
 * are rejected before mode dispatch because no executor is mounted; remaining internet mutations
 * stay denied here, with mode-invariant gates composed stricter-wins (ADR-0125 D1).
 */ function autonomousDeliveryRuntimeEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
  request: CodingWorkbenchPermissionRequest,
): CodingWorkbenchRuntimeEvent | undefined {
  if (active.effectiveMode !== "autonomous-delivery") return undefined;
  if (active.stopRequested || event.operatorStopped === true) {
    return runtimeEvent(active, sequence, "failure-redacted", {
      failureCode: "operator-stopped",
      failureSummary: "operator-stopped",
      retryable: false,
    });
  }
  if (ACTION_CLASS_RESOURCE_SCOPE[request.actionClass] !== "workspace-contained") {
    return runtimeEvent(active, sequence, "failure-redacted", {
      failureCode: "delivery-denied",
      failureSummary: "delivery-denied",
      retryable: false,
    });
  }
  if (request.actionClass === "workspace-read") return undefined;
  return governedActionRuntimeEvent(active, sequence, event, request);
}

/**
 * Reachability, stated plainly so this is not mistaken for the live containment gate: the bundled
 * OpenCode child asks for a governed permission ONLY when `KEIKO_CODING_MODE === "governed-assist"`
 * (the generated tool source in opencodeRuntimeAdapter returns early otherwise). For that runtime
 * this whole `supervised-coding` branch — including `decideSupervisedFileEdit`'s realpath
 * containment — is therefore not on the edit path; it stays live for sidecar-stream runtimes that
 * do announce supervised asks. Workspace containment for the OpenCode edit path is enforced by the
 * tool-IPC parse boundary (`codingToolIpc`, pinned in codingToolIpc.test.ts) and by the
 * `keiko-tools` contained writer at the effect edge — not here.
 */
function supervisedCodingRuntimeEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
  request: CodingWorkbenchPermissionRequest,
): CodingWorkbenchRuntimeEvent | undefined {
  if (active.effectiveMode !== "supervised-coding") return undefined;
  return governedActionRuntimeEvent(active, sequence, event, request);
}

/**
 * The one action dispatcher both governed modes share, so Full access is structurally incapable of
 * being stricter than Supervised workspace for the same action.
 */
function governedActionRuntimeEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
  request: CodingWorkbenchPermissionRequest,
): CodingWorkbenchRuntimeEvent | undefined {
  if (request.actionKind === undefined) return undefined;
  if (request.actionKind === "file-edit") return supervisedFileEditEvent(active, sequence, event);
  if (request.actionKind === "verification-command") {
    return supervisedVerificationEvent(active, sequence, event);
  }
  return supervisedMutationEvent(active, sequence, event, request.actionKind);
}

// KEIKO-0557/#2906: classify BOTH the lexical sidecar-declared path AND the real,
// symlink-resolved target within the workspace. A benign-looking in-workspace symlink (e.g.
// `src/config-alias` -> `../.env`) stays root-contained -- so the containment gate alone would
// admit it -- while pointing at a deny-listed file the lexical name never reveals.
function classifySupervisedTargetSensitive(
  workspaceRoot: string,
  targetPath: string,
  fs: WorkspaceFs,
): boolean {
  if (isDenied(targetPath)) return true;
  const real = resolveEditTargetRealPath(workspaceRoot, targetPath, fs);
  return real.realRelative !== undefined && isDenied(real.realRelative);
}

function supervisedFileEditEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
): CodingWorkbenchRuntimeEvent {
  const targetPath = event.targetPath ?? "";
  const decision = decideSupervisedFileEdit({
    ...supervisedEvidenceContext(active, "file-edit"),
    workspaceRoot: active.context.workspaceRoot,
    ...supervisedFileTargetPolicy(active, targetPath),
    targetPath,
    allowedRelativePaths: event.allowedRelativePaths ?? [".."],
    fileCount: event.fileCount ?? 0,
    addedLines: event.addedLines ?? 0,
    deletedLines: event.deletedLines ?? 0,
  });
  if (decision.status !== "allowed") return supervisedFailureEvent(active, sequence, decision);
  return runtimeEvent(active, sequence, "diff-summarized", {
    fileCount: decision.evidence.fileCount ?? 0,
    addedLines: decision.evidence.addedLines ?? 0,
    deletedLines: decision.evidence.deletedLines ?? 0,
  });
}

function supervisedFileTargetPolicy(
  active: ActiveRuntime,
  targetPath: string,
): Pick<SupervisedCodingFileEditRequest, "targetSensitive" | "workspaceFs"> {
  const workspaceFs = resolveSupervisedWorkspaceFs(active);
  if (workspaceFs === undefined) return { targetSensitive: true };
  return {
    workspaceFs,
    targetSensitive: classifySupervisedTargetSensitive(
      active.context.workspaceRoot,
      targetPath,
      workspaceFs,
    ),
  };
}

function resolveSupervisedWorkspaceFs(active: ActiveRuntime): WorkspaceFs | undefined {
  const resolveAccess = active.resolveWorkspaceRootAccess;
  if (resolveAccess === undefined) return nodeWorkspaceFs;
  try {
    const access = resolveAccess();
    return access?.canonicalRoot === active.context.workspaceRoot ? access.fs : undefined;
  } catch {
    return undefined;
  }
}

function supervisedVerificationEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
): CodingWorkbenchRuntimeEvent {
  const approvalFailure = invalidVerificationApprovalEvent(active, sequence, event);
  if (approvalFailure !== undefined) return approvalFailure;
  return supervisedVerificationOutcomeEvent(active, sequence, event);
}

function supervisedVerificationOutcomeEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
): CodingWorkbenchRuntimeEvent {
  const decision = decideSupervisedVerificationCommand({
    ...supervisedEvidenceContext(active, "verification-command"),
    executable: event.executable ?? "",
    args: event.args ?? [],
    passedCount: event.passedCount ?? 0,
    failedCount: event.failedCount ?? 0,
    skippedCount: event.skippedCount ?? 0,
  });
  if (decision.status !== "allowed") return supervisedFailureEvent(active, sequence, decision);
  return runtimeEvent(active, sequence, "verification-summarized", {
    verificationKind: "verification-command",
    verificationStatus: verificationStatus(decision),
    passedCount: decision.evidence.passedCount ?? 0,
    failedCount: decision.evidence.failedCount ?? 0,
    skippedCount: decision.evidence.skippedCount ?? 0,
  });
}

function invalidVerificationApprovalEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
): CodingWorkbenchRuntimeEvent | undefined {
  if (event.approvalTokenMalformed === true) {
    return supervisedPolicyFailureEvent(active, sequence, "approval-proof-stale");
  }
  if (event.approvalToken === undefined) return undefined;
  const bindings = approvalBindingsForEvent(active, event, "verification-command");
  return consumePresentedApproval(active, event, bindings) === undefined
    ? supervisedPolicyFailureEvent(active, sequence, "approval-proof-stale")
    : undefined;
}

// The policy rebuilds the card from its own closed facts; the call the ask holds back is the one
// fact it does not know, so it is carried over exactly or not at all.
function withAskedCallId(
  request: CodingWorkbenchPermissionRequest,
  event: SidecarPermissionEvent,
): CodingWorkbenchPermissionRequest {
  return carryApprovalRequest(
    event,
    event.callId === undefined ? request : { ...request, callId: event.callId },
  );
}

/**
 * The one place a pending ask is observed and its review remembered, shared by the generic and the
 * Supervised workspace path (U-27): without the review a task-branch card has no name and no
 * enabled Approve. A branch ask whose name cannot be verified returns false BEFORE anything is
 * registered: it fails closed instead of showing a card nobody can approve.
 */
function observeAskWithReview(
  active: ActiveRuntime,
  event: SidecarPermissionEvent,
  actionKind: CodingWorkbenchSupervisedActionKind | undefined,
  shown?: CodingVerificationPreviewResult,
): boolean {
  const review = approvalReviewFacts(event, shown);
  if (event.actionKind === "git-branch" && review === undefined) return false;
  if (!observeCodingToolApproval(active, event, actionKind, shown)) return false;
  if (review === undefined) return true;
  const kept = rememberApprovalReview(active.pendingApprovalReviews, review, {
    expiresAt: event.expiresAt,
    requestingSignal: approvalRequestSignal(event),
    nowIso: active.nowIso(),
  });
  if (!kept) reportDroppedChange(active, review);
  return true;
}

function supervisedMutationEvent(
  active: ActiveRuntime,
  sequence: number,
  event: SidecarPermissionEvent,
  actionKind: CodingWorkbenchSupervisedActionKind,
): CodingWorkbenchRuntimeEvent {
  if (active.stopRequested || event.operatorStopped === true) {
    return supervisedPolicyFailureEvent(active, sequence, "operator-stopped");
  }
  if (event.approvalTokenMalformed === true) {
    return supervisedPolicyFailureEvent(active, sequence, "approval-proof-stale");
  }
  const bindings = approvalBindingsForEvent(active, event, actionKind);
  const [binding] = bindings;
  const approval = consumePresentedApproval(active, event, bindings);
  if (event.approvalToken !== undefined && approval === undefined) {
    return supervisedPolicyFailureEvent(active, sequence, "approval-proof-stale");
  }
  const decision = decideSupervisedMutation({
    ...supervisedEvidenceContext(active, actionKind),
    actionKind,
    requestId: event.requestId,
    scopeDigest: binding.scopeDigest,
    expiresAt: event.expiresAt,
    approval,
    connectorScopes: binding.connectorScopes,
    nowIso: active.nowIso(),
    operatorStopped: false,
  });
  if (decision.status === "approval-required" && decision.permissionRequest !== undefined) {
    if (!observeAskWithReview(active, event, actionKind)) {
      return supervisedPolicyFailureEvent(active, sequence, "approval-proof-stale");
    }
    return runtimeEvent(active, sequence, "permission-requested", {
      permissionRequest: withAskedCallId(decision.permissionRequest, event),
    });
  }
  if (decision.status === "allowed")
    return supervisedApprovalAcceptedEvent(active, sequence, decision);
  return supervisedFailureEvent(active, sequence, decision);
}

/**
 * 3941816393: the tool-approval bridge redeems a "git ci" observation and a generic "connector"
 * read through the exact same observe/activate pair as a verification command -- the same
 * bounded-action risk, never a second mechanism (see codingToolApprovalBridge.ts's
 * ApprovableCiObservationRequest / ApprovableConnectorRequest). A Set, not repeated `===`
 * branches, so a future addition to CodingWorkbenchSupervisedActionKind cannot silently fall
 * through this gate the way "ci-observe"/"connector-read" previously did.
 */
const TOOL_APPROVAL_BRIDGE_ACTION_KINDS: ReadonlySet<CodingWorkbenchSupervisedActionKind> = new Set(
  ["verification-command", "ci-observe", "connector-read", "git-fetch", "git-pull", "git-branch"],
);

// Duplicates codingToolApprovalBridge.ts's private CI_OBSERVATION_TARGET_ID: that file is owned by
// another concurrent change and does not export it. Needs: export the constant there so this
// literal stops being a second copy of the same value.
const CODING_TOOL_CI_OBSERVATION_TARGET_ID = "ci";

function toolApprovalBridgeAction(
  actionKind: CodingWorkbenchSupervisedActionKind,
): "verification" | "git" | "connector" {
  if (
    actionKind === "ci-observe" ||
    actionKind === "git-fetch" ||
    actionKind === "git-pull" ||
    actionKind === "git-branch"
  )
    return "git";
  if (actionKind === "connector-read") return "connector";
  return "verification";
}

function toolApprovalTargetId(
  actionKind: CodingWorkbenchSupervisedActionKind,
  commandLabel: string | undefined,
  targetPathHash: string | undefined,
): string | undefined {
  if (actionKind === "ci-observe") return CODING_TOOL_CI_OBSERVATION_TARGET_ID;
  // #3902 AC2: a governed fetch or pull is approved as its operation (codingToolApprovalBridge.ts).
  if (actionKind === "git-fetch") return "fetch";
  if (actionKind === "git-pull") return "pull";
  // #3907: a governed task branch is approved as the digest of its name (the plugin's targetPathHash).
  if (actionKind === "git-branch")
    return targetPathHash === undefined ? undefined : `branch:${targetPathHash}`;
  if (actionKind === "verification-command" && commandLabel !== undefined) {
    return codingToolVerificationApprovalTargetId(commandLabel, targetPathHash);
  }
  return targetPathHash === undefined ? commandLabel : undefined;
}

function observeCodingToolApproval(
  active: ActiveRuntime,
  event: SidecarPermissionEvent,
  actionKind: CodingWorkbenchSupervisedActionKind | undefined,
  shown?: CodingVerificationPreviewResult,
): boolean {
  const bridge = active.codingToolApprovals;
  if (
    bridge === undefined ||
    actionKind === undefined ||
    !TOOL_APPROVAL_BRIDGE_ACTION_KINDS.has(actionKind)
  ) {
    return true;
  }
  const targetId = toolApprovalTargetId(actionKind, event.commandLabel, event.targetPathHash);
  if (
    event.approvalId === undefined ||
    event.approvalDigest === undefined ||
    event.actionId === undefined ||
    event.idempotencyKey === undefined ||
    targetId === undefined
  ) {
    return false;
  }
  return bridge.observePermission({
    runId: active.context.runId,
    requestId: event.requestId,
    action: toolApprovalBridgeAction(actionKind),
    actionId: event.actionId,
    idempotencyKey: event.idempotencyKey,
    targetId,
    packageDir: event.packageDir,
    requestingSignal: approvalRequestSignal(event),
    proof: { approvalId: event.approvalId, approvalDigest: event.approvalDigest },
    expiresAt: event.expiresAt,
    nowMs: active.nowMs(),
    // An ask that showed command lines binds its approval to them (ADR-0124 D6).
    ...(shown === undefined
      ? {}
      : { planShown: shown.preview.status === "commands", planDigest: shown.planDigest }),
  });
}

function approvalBindingForIssue(
  active: ActiveRuntime,
  request: CodingRuntimeApprovalIssueRequest,
): SupervisedCodingApprovalBinding {
  const binding = approvalBinding({
    runId: active.context.runId,
    requestId: request.requestId,
    actionKind: request.actionKind,
    connectorScopes: request.connectorScopes,
  });
  return request.grantScope === "task" ? taskApprovalBinding(active, binding, request) : binding;
}

function issueSupervisedApproval(
  store: SupervisedCodingApprovalStore,
  binding: SupervisedCodingApprovalBinding,
  request: CodingRuntimeApprovalIssueRequest,
  nowMs: number,
): SupervisedCodingIssuedApproval | undefined {
  const input = {
    approvedByUserId: request.approvedByUserId,
    nowMs,
    ttlMs: request.ttlMs,
  };
  return binding.grantScope === "task"
    ? store.issueTaskGrant({ ...input, binding })
    : store.issue({ ...input, binding });
}

function activateIssuedToolApproval(
  bridge: CodingToolApprovalBridge | undefined,
  request: CodingRuntimeApprovalIssueRequest,
  issued: SupervisedCodingIssuedApproval,
): boolean {
  if (bridge === undefined || !TOOL_APPROVAL_BRIDGE_ACTION_KINDS.has(request.actionKind)) {
    return true;
  }
  return bridge.activatePermission({
    runId: request.runId,
    requestId: request.requestId,
    approvalAuthorityDigest: issued.approvalDigest,
    expiresAtMs: issued.expiresAtMs,
    nowMs: issued.approvedAtMs,
  });
}

function rollbackIssuedApproval(
  store: SupervisedCodingApprovalStore,
  binding: SupervisedCodingApprovalBinding,
): void {
  // Task grants deliberately survive consumption, so consume cannot roll them back. A failed bridge
  // activation invalidates the run's approvals fail-closed; no just-issued reusable grant remains live.
  store.invalidateRun(binding.runId);
}

function rememberIssuedTaskApproval(
  active: ActiveRuntime,
  binding: SupervisedCodingApprovalBinding,
  approvalId: string,
): void {
  if (binding.grantScope !== "task") return;
  active.issuedTaskApprovalMetadata.set(approvalId, {
    commandTemplateId: binding.commandTemplateId,
    safeArgumentClasses: [...binding.safeArgumentClasses],
  });
}

function approvalBindingsForEvent(
  active: ActiveRuntime,
  event: SidecarPermissionEvent,
  actionKind: CodingWorkbenchSupervisedActionKind,
): readonly [SupervisedCodingApprovalBindingOnce, SupervisedCodingApprovalBindingTask] {
  const binding = approvalBinding({
    runId: active.context.runId,
    requestId: event.requestId,
    actionKind,
    connectorScopes: event.connectorScopes,
  });
  const issuedMetadata =
    event.approvalToken === undefined
      ? undefined
      : active.issuedTaskApprovalMetadata.get(event.approvalToken.approvalId);
  return [binding, taskApprovalBinding(active, binding, issuedMetadata ?? event)];
}

function approvalBinding(input: {
  readonly runId: string;
  readonly requestId: string;
  readonly actionKind: CodingWorkbenchSupervisedActionKind;
  readonly connectorScopes?: readonly CodingWorkbenchConnectorScope[] | undefined;
}): SupervisedCodingApprovalBindingOnce {
  const connectorScopes = normalizedConnectorScopes(input.connectorScopes);
  const scopeDigest = supervisedCodingApprovalScopeDigest({ ...input, connectorScopes });
  return {
    grantScope: "once",
    runId: input.runId,
    requestId: input.requestId,
    actionKind: input.actionKind,
    scopeDigest,
    connectorScopes,
  };
}

function taskApprovalBinding(
  active: ActiveRuntime,
  binding: SupervisedCodingApprovalBindingOnce,
  input: {
    readonly commandTemplateId?: string | undefined;
    readonly safeArgumentClasses?: readonly string[] | undefined;
    readonly commandLabel?: string | undefined;
  },
): SupervisedCodingApprovalBindingTask {
  const context = active.context;
  return {
    grantScope: "task",
    runId: binding.runId,
    requestId: binding.requestId,
    actionKind: binding.actionKind,
    scopeDigest: supervisedCodingTaskScopeDigest({
      runId: binding.runId,
      actionKind: binding.actionKind,
      connectorScopes: binding.connectorScopes,
    }),
    connectorScopes: binding.connectorScopes,
    commandTemplateId: input.commandTemplateId ?? input.commandLabel ?? binding.actionKind,
    safeArgumentClasses: input.safeArgumentClasses ?? [],
    workspaceDigest: supervisedCodingApprovalScopeDigest({
      runId: binding.runId,
      requestId: context.workspaceRoot,
      actionKind: binding.actionKind,
      connectorScopes: binding.connectorScopes,
    }),
    sourceDigest: supervisedCodingApprovalScopeDigest({
      runId: binding.runId,
      requestId: JSON.stringify({
        runtimeSource: context.runtimeSource,
        modelSource: context.modelSource,
      }),
      actionKind: binding.actionKind,
      connectorScopes: binding.connectorScopes,
    }),
    policyVersion: taskPolicyVersion(context, binding),
  };
}

function taskPolicyVersion(
  context: ActiveRuntime["context"],
  binding: SupervisedCodingApprovalBindingOnce,
): string {
  return supervisedCodingApprovalScopeDigest({
    runId: binding.runId,
    requestId: JSON.stringify({
      effectiveMode: context.effectiveMode,
      workspaceRoot: context.workspaceRoot,
    }),
    actionKind: binding.actionKind,
    connectorScopes: binding.connectorScopes,
  });
}

function consumePresentedApproval(
  active: ActiveRuntime,
  event: SidecarPermissionEvent,
  bindings: readonly SupervisedCodingApprovalBinding[],
): SupervisedCodingConsumedApproval | undefined {
  if (event.approvalToken === undefined) return undefined;
  for (const binding of bindings) {
    const consumed = active.approvalStore.consume({
      approval: event.approvalToken,
      binding,
      nowMs: active.nowMs(),
    });
    if (consumed !== undefined) return consumed;
  }
  return undefined;
}

function normalizedConnectorScopes(
  scopes: readonly CodingWorkbenchConnectorScope[] | undefined,
): readonly CodingWorkbenchConnectorScope[] {
  return [...new Set(scopes ?? [])].sort((left, right) => left.localeCompare(right));
}

function supervisedEvidenceContext(
  active: ActiveRuntime,
  label: CodingWorkbenchSupervisedActionKind,
): SupervisedRuntimeEvidenceContext {
  return {
    recordId: `coding-runtime-${active.context.runId}-${label}`,
    runId: active.context.runId,
    occurredAt: active.nowIso(),
    effectiveMode: active.effectiveMode,
    runtimeSource: active.context.runtimeSource,
    modelSource: active.context.modelSource,
  } as const;
}

function supervisedApprovalAcceptedEvent(
  active: ActiveRuntime,
  sequence: number,
  decision: SupervisedCodingDecision,
): CodingWorkbenchRuntimeEvent {
  return runtimeEvent(active, sequence, "artifact-produced", {
    artifactKind: "approval",
    artifactLabel: decision.reason,
    artifactDigest: decision.evidence.digest,
    artifactBytes: 0,
  });
}

function supervisedFailureEvent(
  active: ActiveRuntime,
  sequence: number,
  decision: SupervisedCodingDecision,
): CodingWorkbenchRuntimeEvent {
  return supervisedPolicyFailureEvent(active, sequence, decision.reason);
}

function supervisedPolicyFailureEvent(
  active: ActiveRuntime,
  sequence: number,
  reason: CodingWorkbenchSupervisedPolicyReason,
): CodingWorkbenchRuntimeEvent {
  return runtimeEvent(active, sequence, "failure-redacted", {
    failureCode: reason,
    failureSummary: reason,
    retryable: false,
  });
}

function verificationStatus(decision: SupervisedCodingDecision): "passed" | "failed" | "partial" {
  if ((decision.evidence.failedCount ?? 0) > 0) return "failed";
  if ((decision.evidence.skippedCount ?? 0) > 0) return "partial";
  return "passed";
}

function invalidSidecarEventDetails(): Partial<CodingWorkbenchRuntimeEvent> {
  return {
    failureCode: "failure-redacted",
    failureSummary: "sidecar-event-denied",
    retryable: false,
  };
}

function permissionRequest(event: SidecarPermissionEvent): CodingWorkbenchPermissionRequest {
  return carryApprovalRequest(event, {
    requestId: event.requestId,
    kind: event.kind,
    actionClass: event.actionClass,
    reasonCode: event.reasonCode,
    expiresAt: event.expiresAt,
    ...definedActivityFields(event, ["actionKind", "scopeLabel", "risk", "policyReason"]),
    ...(event.connectorScopes === undefined ? {} : { connectorScopes: event.connectorScopes }),
    ...definedActivityFields(event, ["commandLabel", "callId"]),
    ...(event.nativeAction === undefined
      ? {}
      : {
          nativePermission:
            event.commandLabel === "native-mcp" ? "mcp" : event.nativeAction.permission,
        }),
  });
}

function isOwnedGitApproval(
  request: Pick<CodingRuntimeApprovalIssueRequest, "actionKind" | "requestId">,
): boolean {
  return (
    request.actionKind === "commit" ||
    request.actionKind === "git-stage" ||
    request.actionKind === "git-unstage" ||
    (request.requestId.startsWith("delivery-") &&
      (request.actionKind === "push" || request.actionKind === "pull-request"))
  );
}
function draftApprovalKindMatches(
  bridge: CodingToolApprovalBridge | undefined,
  request: CodingRuntimeApprovalIssueRequest,
): boolean {
  if (request.actionKind !== "push" && request.actionKind !== "pull-request") return true;
  const phase = bridge?.deliveryService?.review(request.requestId)?.record.phase;
  return phase === (request.actionKind === "push" ? "push-proposed" : "pr-proposed");
}
