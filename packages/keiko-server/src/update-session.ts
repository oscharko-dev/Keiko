import { makeTempDirectory } from "@oscharko-dev/keiko-security";
import { rmSync } from "node:fs";
import { currentProcessId } from "@oscharko-dev/keiko-security/process-scope";
import {
  type CommandResult,
  type RunCommandDeps,
  type SandboxPolicy,
} from "@oscharko-dev/keiko-tools";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import type {
  UpdateInstallMode,
  UpdateInstallPackageManager,
  UpdateCandidateSnapshot,
  UpdatePortableActivationSummary,
  UpdatePortableStagingSummary,
  UpdatePreflightReport,
  UpdateReleaseImpactInput,
  UpdateLifecyclePhase,
  UpdateRestartCommandPreview,
  UpdateSession,
  UpdateSessionFailureReason,
  UpdateSessionStartRequest,
  UpdateSessionStatus,
} from "@oscharko-dev/keiko-contracts";
import { KEIKO_UI_LAUNCH_ID_ENV } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import { UPDATE_SESSION_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/update-session";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  PACKAGE_NAME,
  UPDATE_COMMAND_RULES,
  buildUpdateCommand,
  productionUpdateFacts,
  resolveUpdateMutationPolicy,
  reviewedNpmPrefix,
  type UpdateRuntimeFacts,
} from "./update-install-mode.js";
import {
  PortableUpdateStagingError,
  type PortableUpdateStager,
} from "./update-portable-staging.js";
import {
  PortableUpdateActivationError,
  type PortableUpdateActivator,
} from "./update-portable-activation.js";
import {
  defaultDetectorFor,
  failureFromError,
  failureFromStage,
  isTerminal,
  logPreview,
  messageForFailure,
  nowIso,
  resolveManagerRuntime,
  retryableFailure,
  restartVerificationPatch,
  workspaceFor,
  type UpdateRestartVerifier,
  type UpdateRunCommandImpl,
  UpdateSessionError,
} from "./update-session-support.js";
import type {
  PackageActivationReason,
  PackageActivationResult,
} from "./update-package-activator.js";
import {
  PackageStageError,
  type PackageStage,
  type PackageUpdateStager,
} from "./update-package-stage.js";
import type { KeikoRestarter } from "./update-package-restart.js";
import type { UpdateSessionLock } from "./update-session-lock.js";
import type {
  UpdateCandidateAuthority,
  UpdateCandidateRejection,
} from "./update-candidate-authority.js";
import {
  digestUpdateCandidate,
  updateCandidateRuntimeRejection,
} from "./update-candidate-authority.js";
import { initialUpdateLifecycle, transitionUpdateSession } from "./update-lifecycle.js";
import type { UpdateLocalStateManager } from "./update-local-state.js";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";
import { correlationIdOrUnknown } from "./correlation.js";
import {
  resolveOutboundHttpEgressConfig,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway";
import { NpmUpdateAuthDeniedError, updateCommandEnvironment } from "./package-source-resolution.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";

export { UpdateSessionError } from "./update-session-support.js";

const RESTART_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);
// A slow registry is waited for while the person can still cancel. Ending npm here is harmless: it
// writes beside the running version, which stays untouched until a restart (ADR-0099, npm updates).
const PACKAGE_STAGE_TIMEOUT_MS = 4 * 60 * 60_000;
const SIMPLE_SHELL_ARG = /^[A-Za-z0-9_./:@%+=,-]+$/u;

const UPDATE_SESSION_LIFECYCLE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.session.lifecycle",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "update-session.UpdateSessionManagerImpl.emitSessionEvent",
  fields: {
    sessionId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 256 },
    candidateId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    candidateDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    targetVersion: { type: "string", dataClass: "safe-version", required: true, maxLength: 64 },
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "confirmed",
        "preparing",
        "downloading",
        "verifying",
        "staging",
        "handoff-pending",
        "activating",
        "verifying-relaunch",
        "cleanup-pending",
        "remediation-required",
        "succeeded",
        "failed",
        "cancelled",
        "recovery-required",
      ],
    },
    cancellationCutoff: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["not-reached", "mutation-started", "handoff-committed"],
    },
    eventKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["started", "transition", "restart-requested", "persistence-failed"],
    },
    completedBytes: { type: "integer", dataClass: "count", required: true },
    totalBytes: { type: "integer", dataClass: "count", required: false },
    failureReason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "none",
        "policy-disabled",
        "unsupported-install-mode",
        "command-denied",
        "spawn-error",
        "non-zero-exit",
        "timed-out",
        "cancelled",
        "portable-preflight-ineligible",
        "portable-download-failed",
        "portable-verification-failed",
        "portable-sidecar-verification-failed",
        "portable-staging-failed",
        "portable-activation-failed",
        "portable-relaunch-failed",
        "portable-version-verification-failed",
        "restart-version-mismatch",
        "package-verification-failed",
        "package-preparation-failed",
        "package-update-elsewhere",
        "package-activation-failed",
        "package-files-in-use",
        "package-replaced-meanwhile",
      ],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["update-session-lifecycle"],
  proofIds: ["update.session.lifecycle.transition"],
  releaseImpact: "patch",
});

type UpdateSessionEventKind = "started" | "transition" | "restart-requested" | "persistence-failed";

function restartReadyMessage(version: string): string {
  return `Keiko ${version} is ready. Restart Keiko to switch to it.`;
}

function updateSessionErrorKind(
  session: UpdateSession,
  eventKind: UpdateSessionEventKind,
): ActivityLogErrorKind | undefined {
  if (eventKind === "persistence-failed") return "durability-failed";
  if (session.lifecycle.phase === "cancelled") return "cancelled";
  if (session.lifecycle.phase === "failed")
    return updateFailureReasonErrorKind(session.failureReason);
  if (
    session.lifecycle.phase === "recovery-required" ||
    session.lifecycle.phase === "remediation-required"
  ) {
    return "unavailable";
  }
  return undefined;
}

const UPDATE_FAILURE_REASON_ERROR_KIND: Readonly<
  Record<UpdateSessionFailureReason, ActivityLogErrorKind | undefined>
> = {
  none: undefined,
  "policy-disabled": "authority-denied",
  "unsupported-install-mode": "publish-unsupported",
  "command-denied": "permission-denied",
  "spawn-error": "internal",
  "non-zero-exit": "internal",
  "timed-out": "timeout",
  cancelled: "cancelled",
  "portable-preflight-ineligible": "validation-failed",
  "portable-download-failed": "unavailable",
  "portable-verification-failed": "validation-failed",
  "portable-sidecar-verification-failed": "validation-failed",
  "portable-staging-failed": "write-failed",
  "portable-activation-failed": "internal",
  "portable-relaunch-failed": "unavailable",
  "portable-version-verification-failed": "validation-failed",
  "restart-version-mismatch": "conflict",
  "package-verification-failed": "validation-failed",
  "package-preparation-failed": "write-failed",
  "package-update-elsewhere": "conflict",
  "package-activation-failed": "unavailable",
  "package-files-in-use": "conflict",
  "package-replaced-meanwhile": "conflict",
};

function updateFailureReasonErrorKind(
  reason: UpdateSessionFailureReason,
): ActivityLogErrorKind | undefined {
  return UPDATE_FAILURE_REASON_ERROR_KIND[reason];
}

const ACTIVATION_FAILURES: Partial<Record<PackageActivationReason, UpdateSessionFailureReason>> = {
  "files-in-use": "package-files-in-use",
  "installation-changed": "package-replaced-meanwhile",
};

/** Why the prepared version was not switched in, where the person can do something about it. */
function activationFailure(
  reason: PackageActivationReason | undefined,
): UpdateSessionFailureReason {
  const known = reason === undefined ? undefined : ACTIVATION_FAILURES[reason];
  return known ?? "package-activation-failed";
}

function activationFailureMessage(
  reason: PackageActivationReason | undefined,
  targetVersion: string,
): string {
  if (reason === "start-failed")
    return `Keiko ${targetVersion} did not start, so Keiko went back to the previous version. Nothing was lost.`;
  if (reason === "files-in-use")
    return `Another program was using Keiko's files, so the previous version stays in use. Nothing was lost.`;
  if (reason === "installation-changed")
    return `Another version of Keiko was installed meanwhile and stays in use, so the prepared ${targetVersion} was dropped.`;
  return `Keiko ${targetVersion} was not switched in. The previous version stays in use and nothing was lost.`;
}

type SessionCorrection = Pick<
  UpdateSession,
  "phase" | "failureReason" | "retryable" | "message"
> & { readonly phase: "failed" | "succeeded" };

/** What the switch says about an ended update that was closed with another outcome. */
function correctionOf(
  { phase, targetVersion }: UpdateSession,
  { outcome, reason }: PackageActivationResult,
  currentVersion: string,
): SessionCorrection | undefined {
  if (outcome === "rolled-back" && phase === "succeeded")
    return {
      phase: "failed",
      failureReason: activationFailure(reason),
      retryable: true,
      message: activationFailureMessage(reason, targetVersion),
    };
  if (outcome === "activated" && phase === "failed" && currentVersion === targetVersion)
    return {
      phase: "succeeded",
      failureReason: "none",
      retryable: false,
      message: `Keiko is now running ${targetVersion}.`,
    };
  return undefined;
}

function validPort(value: string | undefined): value is string {
  if (value === undefined || !/^\d{1,5}$/u.test(value)) return false;
  const port = Number(value);
  return port >= 1 && port <= 65535;
}

function validHost(value: string | undefined): value is string {
  return value !== undefined && RESTART_HOSTS.has(value);
}

function validStateDir(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && !/[\0\r\n]/u.test(value);
}

function shellQuoteArg(value: string): string {
  if (SIMPLE_SHELL_ARG.test(value)) return value;
  const escapedSingleQuote = String.raw`'\''`;
  return `'${value.replaceAll("'", escapedSingleQuote)}'`;
}

function installFailure(error: unknown): UpdateSessionFailureReason {
  return error instanceof PackageStageError
    ? failureFromStage(error.reason)
    : failureFromError(error);
}

function restartCommandPreview(env: NodeJS.ProcessEnv): UpdateRestartCommandPreview | undefined {
  const port = env.KEIKO_UI_PORT;
  const host = env.KEIKO_UI_HOST;
  const stateDir = env.KEIKO_STATE_DIR;
  if (!validPort(port) || !validHost(host) || !validStateDir(stateDir)) return undefined;
  // Only `keiko start` launches a Keiko that `keiko restart` can end. One that runs in a terminal
  // (`keiko ui`) is ended there, and then started.
  const command = env[KEIKO_UI_LAUNCH_ID_ENV] === undefined ? "start" : "restart";
  const args = [command, "--port", port, "--host", host, "--state-dir", stateDir];
  return {
    executable: "keiko",
    args,
    label: ["keiko", ...args].map(shellQuoteArg).join(" "),
  };
}

function assertRestartTargetMatches(
  session: UpdateSession,
  targetVersion: string | undefined,
): void {
  if (targetVersion === undefined || session.targetVersion === targetVersion) return;
  throw new UpdateSessionError(
    "UPDATE_TARGET_MISMATCH",
    "The restart target does not match the session.",
    409,
  );
}

function durableSession(session: UpdateSession): UpdateSession {
  const bodyFree = { ...session };
  delete bodyFree.logs;
  delete bodyFree.installRoot;
  delete bodyFree.commandPreview;
  delete bodyFree.restartCommandPreview;
  return bodyFree;
}

export interface UpdateSessionStartOutcome {
  readonly session: UpdateSession;
  readonly reused: boolean;
}

export type UpdateCompletionGate = (session: UpdateSession) => boolean;

export interface PortableHandoffShutdownRequest {
  readonly sessionId: string;
  readonly activationId: string;
  readonly pid: number;
  readonly launchId: string;
}

export interface UpdateSessionManager {
  readonly getStatus: () => UpdateSessionStatus;
  readonly start: (
    input: UpdateSessionStartRequest,
    freshReport?: UpdatePreflightReport,
  ) => UpdateSessionStartOutcome;
  readonly retry: () => UpdateSessionStartOutcome;
  readonly cancel: () => UpdateSession;
  readonly verifyRestart: UpdateRestartVerifier;
  readonly refreshDurableProjection?: (() => void) | undefined;
  /**
   * Settles an npm update once the start that switched (or did not switch) the version answers, so
   * nobody has to confirm a restart that visibly happened (ADR-0099, npm updates). Called once this
   * Keiko listens on the port, which it also makes known to the other starts of its installation.
   */
  readonly settleAfterRestart?: ((port: number) => void) | undefined;
  /** Restarts Keiko itself; the prepared version is switched in during that restart. */
  readonly restart?: (() => Promise<UpdateSession>) | undefined;
}

export interface UpdateSessionManagerOptions {
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly detector?: (() => UpdateInstallMode) | undefined;
  readonly facts?: (() => UpdateRuntimeFacts) | undefined;
  readonly redactor?: ((input: string) => string) | undefined;
  readonly currentVersion?: (() => string) | undefined;
  readonly now?: (() => number) | undefined;
  readonly idFactory?: (() => string) | undefined;
  readonly runCommandImpl?: UpdateRunCommandImpl | undefined;
  readonly runDeps?: Partial<RunCommandDeps> | undefined;
  readonly beforeExecute?: (() => Promise<void>) | undefined;
  readonly policy?: SandboxPolicy | undefined;
  /** Keiko's egress (proxy, certificate authority) the package manager's command inherits (#4877). */
  readonly egress?: (() => OutboundHttpEgressConfig | undefined) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly lock?: UpdateSessionLock | undefined;
  /** Installs an npm update beside the running version; without it npm updates in place. */
  readonly packageStager?: PackageUpdateStager | undefined;
  readonly restarter?: KeikoRestarter | undefined;
  readonly portableStager?: PortableUpdateStager | undefined;
  readonly portableActivator?: PortableUpdateActivator | undefined;
  readonly portableCompletionGate?: UpdateCompletionGate | undefined;
  readonly onPortableHandoffAccepted?:
    ((request: PortableHandoffShutdownRequest) => Promise<void>) | undefined;
  readonly candidateAuthority?: UpdateCandidateAuthority | undefined;
  readonly candidateGate?:
    ((candidate: UpdateCandidateSnapshot, impact: UpdateReleaseImpactInput) => void) | undefined;
  readonly localState?: UpdateLocalStateManager | undefined;
  readonly activityLog?: SecurityLogSink | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

function candidateError(reason: UpdateCandidateRejection): UpdateSessionError {
  let code = "UPDATE_CANDIDATE_INVALID";
  let message = "The reviewed update candidate no longer matches this installation.";
  if (reason === "source-unavailable") {
    return new UpdateSessionError(
      "UPDATE_SOURCE_UNAVAILABLE",
      "The package source did not answer. Nothing was installed.",
      503,
    );
  }
  if (reason === "expired") {
    code = "UPDATE_CANDIDATE_EXPIRED";
    message = "The reviewed update candidate expired. Run preflight again.";
  } else if (reason === "replayed") {
    code = "UPDATE_CANDIDATE_REPLAYED";
    message = "The reviewed update candidate was already consumed.";
  }
  return new UpdateSessionError(code, message, 409);
}

class UpdateSessionManagerImpl implements UpdateSessionManager {
  private readonly env: NodeJS.ProcessEnv;
  private readonly detector: () => UpdateInstallMode;
  private readonly redactor: (input: string) => string;
  private readonly currentVersion: () => string;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly runCommandImpl: NonNullable<UpdateSessionManagerOptions["runCommandImpl"]>;
  private readonly runDeps: Partial<RunCommandDeps>;
  private readonly policy: SandboxPolicy;
  private readonly egress: () => OutboundHttpEgressConfig | undefined;
  private readonly timeoutMs: number;
  private readonly beforeExecute: (() => Promise<void>) | undefined;
  private readonly lock: UpdateSessionLock | undefined;
  private readonly facts: () => UpdateRuntimeFacts;
  private readonly packageStager: PackageUpdateStager | undefined;
  private readonly restarter: KeikoRestarter | undefined;
  private readonly portableStager: PortableUpdateStager | undefined;
  private readonly portableActivator: PortableUpdateActivator | undefined;
  private readonly portableCompletionGate: UpdateCompletionGate | undefined;
  private readonly onPortableHandoffAccepted:
    ((request: PortableHandoffShutdownRequest) => Promise<void>) | undefined;
  private readonly candidateAuthority: UpdateCandidateAuthority | undefined;
  private readonly candidateGate:
    ((candidate: UpdateCandidateSnapshot, impact: UpdateReleaseImpactInput) => void) | undefined;
  private readonly localState: UpdateLocalStateManager | undefined;
  private persistenceStatus: NonNullable<UpdateSessionStatus["persistence"]> = "missing";
  private activeCandidate: UpdateCandidateSnapshot | undefined;
  private readonly activityLog: SecurityLogSink | undefined;
  private readonly diagnostics: ServerDiagnosticSink | undefined;
  private active: UpdateSession | undefined;
  private last: UpdateSession | undefined;
  private activeAbort:
    { readonly sessionId: string; readonly controller: AbortController } | undefined;
  private statusInstallModeSnapshot:
    { readonly sessionId: string; readonly installMode: UpdateInstallMode } | undefined;

  public constructor(options: UpdateSessionManagerOptions = {}) {
    this.env = options.processEnv ?? process.env;
    this.detector = defaultDetectorFor(options, this.env);
    const runtime = resolveManagerRuntime(options);
    this.redactor = runtime.redactor;
    this.currentVersion = runtime.currentVersion;
    this.now = runtime.now;
    this.idFactory = runtime.idFactory;
    this.runCommandImpl = runtime.runCommandImpl;
    this.runDeps = runtime.runDeps;
    this.policy = runtime.policy;
    this.egress =
      options.egress ??
      ((): OutboundHttpEgressConfig | undefined =>
        resolveOutboundHttpEgressConfig(undefined, this.env));
    this.timeoutMs = runtime.timeoutMs;
    this.beforeExecute = runtime.beforeExecute;
    this.lock = options.lock;
    this.facts = options.facts ?? ((): UpdateRuntimeFacts => productionUpdateFacts(this.env));
    this.packageStager = options.packageStager;
    this.restarter = options.restarter;
    this.portableStager = options.portableStager;
    this.portableActivator = options.portableActivator;
    this.portableCompletionGate = options.portableCompletionGate;
    this.onPortableHandoffAccepted = options.onPortableHandoffAccepted;
    this.candidateAuthority = options.candidateAuthority;
    this.candidateGate = options.candidateGate;
    this.localState = options.localState;
    this.activityLog = options.activityLog;
    this.diagnostics = options.diagnostics;
    this.restoreDurableState();
  }

  public readonly getStatus = (): UpdateSessionStatus => {
    const installMode = this.installModeForStatus();
    return {
      schemaVersion: UPDATE_SESSION_SCHEMA_VERSION,
      installMode,
      policy: resolveUpdateMutationPolicy(this.env),
      persistence: this.persistenceStatus,
      ...(this.active === undefined ? {} : { activeSession: this.active }),
      ...(this.last === undefined ? {} : { lastSession: this.last }),
    };
  };

  private installModeForStatus(): UpdateInstallMode {
    const activeSessionId = this.active?.sessionId;
    if (activeSessionId === undefined) {
      this.statusInstallModeSnapshot = undefined;
      return this.detector();
    }
    if (this.statusInstallModeSnapshot?.sessionId === activeSessionId) {
      return this.statusInstallModeSnapshot.installMode;
    }
    const installMode = this.detector();
    this.statusInstallModeSnapshot = { sessionId: activeSessionId, installMode };
    return installMode;
  }

  private replaceActiveProjection(active: UpdateSession | undefined): void {
    if (this.statusInstallModeSnapshot?.sessionId !== active?.sessionId) {
      this.statusInstallModeSnapshot = undefined;
    }
    this.active = active;
  }

  public readonly refreshDurableProjection = (): void => {
    if (this.localState === undefined) return;
    const inspected = this.localState.inspectRuntimeState();
    if (!("state" in inspected)) {
      this.persistenceStatus = inspected.status;
      return;
    }
    this.persistenceStatus = "ready";
    this.replaceActiveProjection(inspected.state.activeSession);
    this.activeCandidate = inspected.state.activeCandidate;
    this.last = inspected.state.lastSession;
  };

  // Start keeps consume-before-mutate ordering visible as a single authority boundary.
  // eslint-disable-next-line max-lines-per-function
  public readonly start = (
    input: UpdateSessionStartRequest,
    freshReport?: UpdatePreflightReport,
  ): UpdateSessionStartOutcome => {
    const currentMode = this.detector();
    const consumed = this.candidateAuthority?.consume(
      input,
      this.currentVersion(),
      currentMode,
      freshReport,
    );
    if (consumed === undefined) {
      throw new UpdateSessionError(
        "UPDATE_CANDIDATE_REQUIRED",
        "Run update preflight and confirm its reviewed candidate before starting.",
        409,
      );
    }
    if (!consumed.ok) throw candidateError(consumed.reason);
    this.candidateGate?.(consumed.snapshot, consumed.impact);
    const existing = this.active;
    if (existing !== undefined && !isTerminal(existing.phase)) {
      throw new UpdateSessionError(
        "UPDATE_SESSION_ACTIVE",
        "Another update session is active.",
        409,
      );
    }
    const mode = consumed.installMode;
    this.assertStartAllowed(mode);
    const session = this.createSession(consumed.snapshot, mode, input.requestId);
    this.acquireLock(session);
    this.active = session;
    this.statusInstallModeSnapshot = { sessionId: session.sessionId, installMode: currentMode };
    this.activeCandidate = consumed.snapshot;
    try {
      this.persistDurableState();
    } catch {
      this.active = undefined;
      this.activeCandidate = undefined;
      this.statusInstallModeSnapshot = undefined;
      this.lock?.release(session.sessionId);
      throw new UpdateSessionError(
        "UPDATE_STATE_UNWRITABLE",
        "Update lifecycle state could not be persisted safely.",
        503,
      );
    }
    this.emitSessionEvent(session, "started");
    void this.execute(session.sessionId, mode, consumed.snapshot).catch((error: unknown) => {
      const pending = this.active?.sessionId === session.sessionId ? this.active : undefined;
      if (pending !== undefined && !isTerminal(pending.phase)) {
        try {
          this.settleFailure(pending, failureFromError(error));
        } catch {
          this.failWithoutPersistence(pending, failureFromError(error));
        }
      }
    });
    return { session, reused: false };
  };

  public readonly retry = (): UpdateSessionStartOutcome => {
    throw new UpdateSessionError(
      "UPDATE_RETRY_REQUIRES_PREFLIGHT",
      "Run preflight again and confirm a fresh candidate before retrying.",
      409,
    );
  };

  public readonly cancel = (): UpdateSession => {
    const session = this.active;
    if (session === undefined) {
      throw new UpdateSessionError("UPDATE_SESSION_NOT_FOUND", "No update session is active.", 404);
    }
    if (session.phase === "running" && session.lifecycle.cancellationCutoff === "not-reached") {
      if (this.activeAbort?.sessionId === session.sessionId) {
        this.activeAbort.controller.abort();
        // The preparatory adapter owns the atomic prepared-WAL teardown. Keep the
        // authoritative session byte-for-byte cancelable until that teardown CAS
        // succeeds; otherwise the aggregate guard cannot distinguish a safe
        // pre-ACK abort from a committed native handoff.
        return session;
      }
      return this.replace(session, {
        cancelable: false,
        retryable: false,
        message: "Cancellation requested. Waiting for the update operation to stop.",
      });
    }
    if (session.phase !== "preparing") {
      throw new UpdateSessionError(
        "UPDATE_NOT_CANCELABLE",
        "Package mutation has already started.",
        409,
      );
    }
    return this.finishTransition(session, "cancelled", {
      failureReason: "cancelled",
      cancelable: false,
      retryable: false,
      message: messageForFailure("cancelled"),
    });
  };

  public readonly verifyRestart: UpdateRestartVerifier = (targetVersion, canCompleteUpdate) => {
    const session = this.sessionForRestart(targetVersion);
    if (session.portableStage !== undefined) {
      throw new UpdateSessionError(
        "UPDATE_RESTART_NOT_PENDING",
        "Portable updates are verified only by native startup recovery.",
        409,
      );
    }
    const initialPatch = restartVerificationPatch(
      session,
      this.currentVersion(),
      canCompleteUpdate,
    );
    if (session.lifecycle.phase === "remediation-required") {
      if (initialPatch.phase === "succeeded") {
        return this.finishTransition(session, "succeeded", initialPatch);
      }
      return this.transition(
        session,
        "remediation-required",
        initialPatch,
        session.lifecycle.progress,
      );
    }
    const verifying =
      session.lifecycle.phase === "verifying-relaunch"
        ? session
        : this.transition(session, "verifying-relaunch", {
            message: "Verifying the relaunched update.",
          });
    const patch = initialPatch;
    if (patch.phase === "succeeded") {
      return this.finishTransition(verifying, "succeeded", patch);
    }
    if (patch.restartRequired === false) {
      return this.transition(verifying, "remediation-required", patch);
    }
    return this.transition(verifying, "verifying-relaunch", patch, verifying.lifecycle.progress);
  };

  public readonly settleAfterRestart = (port: number): void => {
    if (this.packageStager === undefined) return;
    try {
      void this.packageStager.announce(this.facts().packageRoot, port);
      this.settlePackageRestart(this.packageStager);
    } catch (error) {
      // The update stays open and the person can still confirm it; a start never fails over this.
      emitServerDiagnostic(
        this.diagnostics,
        serverDiagnosticFromError({
          correlationId: correlationIdOrUnknown(this.active?.correlationId),
          operation: "update.session.settle-restart",
          source: "update-session",
          error,
          redact: (): string => "The restarted update could not be settled.",
        }),
      );
    }
  };

  private settlePackageRestart(stager: PackageUpdateStager): void {
    const mode = this.detector();
    const session = this.active;
    stager.takeResult(mode, (session ?? this.last)?.sessionId, (result) => {
      if (session?.phase === "restart-required" && session.packageManager !== undefined) {
        this.settleWaitingUpdate(stager, mode, session, result);
      } else if (session === undefined && result !== undefined) {
        this.correctEnded(result);
      }
    });
    void stager.removeLeftovers(mode);
  }

  private settleWaitingUpdate(
    stager: PackageUpdateStager,
    mode: UpdateInstallMode,
    session: UpdateSession,
    result: PackageActivationResult | undefined,
  ): void {
    if (this.currentVersion() === session.targetVersion) {
      this.verifyRestart(session.targetVersion, this.portableCompletionGate);
    } else if (!stager.covers(mode)) {
      return;
    } else if (stager.isPending(mode, session.sessionId)) {
      // Not switched yet: another Keiko of this installation still ran, or this one was started
      // with `keiko ui`. That is a wait, not a recovery: the way to restart is offered again as it
      // was before the start. Neither is kept on disk.
      const preview = restartCommandPreview(this.env);
      this.active = {
        ...session,
        lifecycle: { ...session.lifecycle, phase: "handoff-pending" },
        message: restartReadyMessage(session.targetVersion),
        ...(preview === undefined ? {} : { restartCommandPreview: preview }),
      };
      this.emitSessionEvent(this.active, "transition");
    } else {
      this.finishTransition(session, "failed", {
        failureReason: activationFailure(result?.reason),
        cancelable: false,
        retryable: true,
        restartRequired: false,
        message: activationFailureMessage(result?.reason, session.targetVersion),
      });
    }
  }

  /**
   * Corrects an ended update the switch says something else about. The new version listened and
   * closed the update, but its start failed and Keiko went back; or Keiko was ended between handing
   * the prepared version over and noting that, so the update counted as interrupted.
   */
  private correctEnded(result: PackageActivationResult): void {
    const last = this.last;
    if (last === undefined) return;
    const corrected = correctionOf(last, result, this.currentVersion());
    if (corrected === undefined) return;
    this.last = {
      ...last,
      ...corrected,
      lifecycle: { ...last.lifecycle, phase: corrected.phase },
      restartRequired: false,
      updatedAt: nowIso(this.now),
    };
    this.persistDurableState();
    this.emitSessionEvent(this.last, "transition");
  }

  public readonly restart = async (): Promise<UpdateSession> => {
    const session = this.active;
    if (session?.phase !== "restart-required" || session.packageManager === undefined) {
      throw new UpdateSessionError(
        "UPDATE_RESTART_NOT_PENDING",
        "No restart is needed for an update.",
        409,
      );
    }
    const others = (await this.packageStager?.otherPorts(this.detector())) ?? [];
    if (others.length > 0) {
      throw new UpdateSessionError(
        "UPDATE_RESTART_OTHER_RUNNING",
        `Another Keiko of this installation is still running (port ${others.join(", ")}). Stop it first, then restart this one.`,
        409,
      );
    }
    const preview = restartCommandPreview(this.env);
    if (preview?.args[0] !== "restart" || !this.handOverRestart(preview.args, session)) {
      throw new UpdateSessionError(
        "UPDATE_RESTART_UNAVAILABLE",
        "Keiko cannot restart itself here. Stop it where it was started, then run `keiko start`.",
        409,
      );
    }
    this.emitSessionEvent(session, "restart-requested");
    return session;
  };

  private handOverRestart(args: readonly string[], session: UpdateSession): boolean {
    return this.restarter?.(args, session.correlationId) === true;
  }

  private assertStartAllowed(mode: UpdateInstallMode): void {
    const policy = resolveUpdateMutationPolicy(this.env);
    if (!policy.enabled) {
      throw new UpdateSessionError(
        "UPDATE_POLICY_DISABLED",
        policy.reason ?? "Updates are disabled.",
        403,
      );
    }
    if (mode.status !== "supported") {
      throw new UpdateSessionError(
        "UPDATE_INSTALL_MODE_UNSUPPORTED",
        mode.manualInstructions ?? "Automatic update is unavailable.",
        409,
      );
    }
  }

  // eslint-disable-next-line max-lines-per-function
  private createSession(
    candidate: UpdateCandidateSnapshot,
    mode: UpdateInstallMode,
    requestId: string | undefined,
  ): UpdateSession {
    const timestamp = nowIso(this.now);
    const identity = {
      candidateId: candidate.candidateId,
      candidateDigest: digestUpdateCandidate(candidate),
      correlationId: requestId ?? candidate.candidateId,
    };
    if (mode.installKind === "portable-managed") {
      return {
        schemaVersion: UPDATE_SESSION_SCHEMA_VERSION,
        sessionId: this.idFactory(),
        ...identity,
        packageName: PACKAGE_NAME,
        targetVersion: candidate.targetVersion,
        phase: "preparing",
        lifecycle: initialUpdateLifecycle(),
        failureReason: "none",
        ...(mode.installRoot === undefined ? {} : { installRoot: mode.installRoot }),
        startedAt: timestamp,
        updatedAt: timestamp,
        cancelable: true,
        retryable: false,
        restartRequired: false,
        message: "Preparing portable update staging.",
      };
    }
    const packageManager = this.packageManagerFor(mode);
    const restartPreview = restartCommandPreview(this.env);
    return {
      schemaVersion: UPDATE_SESSION_SCHEMA_VERSION,
      sessionId: this.idFactory(),
      ...identity,
      packageName: PACKAGE_NAME,
      targetVersion: candidate.targetVersion,
      phase: "preparing",
      lifecycle: initialUpdateLifecycle(),
      failureReason: "none",
      packageManager,
      installRoot: mode.installRoot,
      commandPreview: buildUpdateCommand(packageManager, candidate.targetVersion),
      ...(restartPreview === undefined ? {} : { restartCommandPreview: restartPreview }),
      startedAt: timestamp,
      updatedAt: timestamp,
      cancelable: true,
      retryable: false,
      restartRequired: false,
      message: "Preparing the governed update command.",
    };
  }

  private sessionForRestart(targetVersion: string | undefined): UpdateSession {
    const active = this.active;
    if (active !== undefined) {
      if (active.phase !== "restart-required") {
        throw new UpdateSessionError(
          "UPDATE_RESTART_NOT_PENDING",
          "Package mutation is still active.",
          409,
        );
      }
      assertRestartTargetMatches(active, targetVersion);
      return active;
    }
    if (this.last?.phase === "restart-required") {
      assertRestartTargetMatches(this.last, targetVersion);
      return this.last;
    }
    throw new UpdateSessionError(
      "UPDATE_RESTART_NOT_PENDING",
      "No restart verification is pending.",
      409,
    );
  }

  private acquireLock(session: UpdateSession): void {
    if (this.lock === undefined) return;
    const acquired = this.lock.acquire({
      sessionId: session.sessionId,
      targetVersion: session.targetVersion,
      startedAt: session.startedAt,
      pid: currentProcessId(),
    });
    if (!acquired) {
      throw new UpdateSessionError(
        "UPDATE_SESSION_ACTIVE",
        "Another update session lock is active.",
        409,
      );
    }
  }

  private packageManagerFor(mode: UpdateInstallMode): UpdateInstallPackageManager {
    if (mode.packageManager !== undefined) return mode.packageManager;
    throw new UpdateSessionError(
      "UPDATE_INSTALL_MODE_UNSUPPORTED",
      "Automatic update is unavailable.",
      409,
    );
  }

  private replace(session: UpdateSession, patch: Partial<UpdateSession>): UpdateSession {
    const next: UpdateSession = { ...session, ...patch, updatedAt: nowIso(this.now) };
    if (this.active?.sessionId === session.sessionId) this.active = next;
    if (this.last?.sessionId === session.sessionId) this.last = next;
    this.persistDurableState();
    this.emitSessionEvent(next, "transition");
    return next;
  }

  private transition(
    session: UpdateSession,
    phase: UpdateLifecyclePhase,
    patch: Partial<UpdateSession> = {},
    progress?: UpdateSession["lifecycle"]["progress"],
  ): UpdateSession {
    return this.replace(session, {
      ...patch,
      ...transitionUpdateSession(session, {
        phase,
        ...(progress === undefined ? {} : { progress }),
      }),
    });
  }

  private finishTransition(
    session: UpdateSession,
    phase: UpdateLifecyclePhase,
    patch: Partial<UpdateSession> = {},
    progress?: UpdateSession["lifecycle"]["progress"],
  ): UpdateSession {
    const next: UpdateSession = {
      ...session,
      ...patch,
      ...transitionUpdateSession(session, {
        phase,
        ...(progress === undefined ? {} : { progress }),
      }),
      updatedAt: nowIso(this.now),
    };
    const previousActive = this.active;
    const previousCandidate = this.activeCandidate;
    const previousLast = this.last;
    const previousStatusInstallMode = this.statusInstallModeSnapshot;
    this.last = next;
    if (this.active?.sessionId === session.sessionId && isTerminal(next.phase)) {
      this.active = undefined;
      this.activeCandidate = undefined;
      this.statusInstallModeSnapshot = undefined;
    }
    try {
      this.persistDurableState();
    } catch (error) {
      this.active = previousActive;
      this.activeCandidate = previousCandidate;
      this.last = previousLast;
      this.statusInstallModeSnapshot = previousStatusInstallMode;
      this.persistenceStatus = "unwritable";
      this.emitSessionEvent(this.active ?? this.last ?? session, "persistence-failed");
      throw error;
    }
    this.lock?.release(next.sessionId);
    this.emitSessionEvent(next, "transition");
    return next;
  }

  private restoreDurableState(): void {
    if (this.localState === undefined) return;
    const result = this.localState.inspectRuntimeState();
    this.persistenceStatus = result.status === "ok" ? "ready" : result.status;
    if (!("state" in result)) return;
    this.replaceActiveProjection(result.state.activeSession);
    this.activeCandidate = result.state.activeCandidate;
    this.last = result.state.lastSession;
    if (this.settleRestoredTerminalIfNeeded()) return;
    if (this.active === undefined) {
      try {
        this.persistDurableState();
      } catch {
        this.persistenceStatus = "unwritable";
      }
      return;
    }
    const lifecycle = this.active.lifecycle;
    if (lifecycle.cancellationCutoff === "not-reached") {
      this.last = {
        ...this.active,
        phase: "failed",
        lifecycle: { ...lifecycle, phase: "failed" },
        failureReason: "spawn-error",
        cancelable: false,
        retryable: true,
        restartRequired: false,
        message: "The prior update was interrupted before mutation and must be checked again.",
      };
      this.active = undefined;
      this.activeCandidate = undefined;
      this.statusInstallModeSnapshot = undefined;
    } else {
      this.active = {
        ...this.active,
        phase: "restart-required",
        lifecycle: { ...lifecycle, phase: "recovery-required" },
        cancelable: false,
        retryable: false,
        restartRequired: true,
        message: "The prior update requires startup recovery before another update can start.",
      };
    }
    try {
      this.persistDurableState("required", "interrupted");
    } catch {
      this.persistenceStatus = "unwritable";
    }
  }

  private settleRestoredTerminalIfNeeded(): boolean {
    if (this.active === undefined || !isTerminal(this.active.phase)) return false;
    this.settleRestoredTerminal(this.active);
    return true;
  }

  private settleRestoredTerminal(session: UpdateSession): void {
    const previousCandidate = this.activeCandidate;
    const previousLast = this.last;
    this.last = session;
    this.active = undefined;
    this.activeCandidate = undefined;
    this.statusInstallModeSnapshot = undefined;
    try {
      this.persistDurableState();
    } catch {
      this.active = session;
      this.activeCandidate = previousCandidate;
      this.last = previousLast;
      this.persistenceStatus = "unwritable";
      return;
    }
    this.lock?.release(session.sessionId);
  }

  private persistDurableState(
    recoveryStatus?: "none" | "reconciling" | "required" | "settled",
    recoveryReason?: "interrupted",
  ): void {
    if (this.localState === undefined) return;
    const current = this.localState.readRuntimeState();
    const recovery = this.durableRecovery(recoveryStatus, recoveryReason);
    this.localState.writeRuntimeState(this.durableRuntimeState(current, recovery));
    this.persistenceStatus = "ready";
  }

  private durableRecovery(
    recoveryStatus: "none" | "reconciling" | "required" | "settled" | undefined,
    recoveryReason: "interrupted" | undefined,
  ): ReturnType<UpdateLocalStateManager["readRuntimeState"]>["recovery"] {
    const status = recoveryStatus ?? this.derivedRecoveryStatus();
    return {
      status,
      ...(this.active?.sessionId === undefined ? {} : { sessionId: this.active.sessionId }),
      ...(status !== "required" ? {} : { reason: recoveryReason ?? ("interrupted" as const) }),
      updatedAt: nowIso(this.now),
    };
  }

  private derivedRecoveryStatus(): "none" | "reconciling" | "required" {
    if (this.active?.lifecycle.phase === "recovery-required") return "required";
    return this.active?.lifecycle.cancellationCutoff === "handoff-committed"
      ? "reconciling"
      : "none";
  }

  private durableRuntimeState(
    current: ReturnType<UpdateLocalStateManager["readRuntimeState"]>,
    recovery: ReturnType<UpdateLocalStateManager["readRuntimeState"]>["recovery"],
  ): ReturnType<UpdateLocalStateManager["readRuntimeState"]> {
    return {
      ...current,
      activeSession: this.active === undefined ? undefined : durableSession(this.active),
      activeCandidate: this.activeCandidate,
      ...(this.last === undefined ? {} : { lastSession: durableSession(this.last) }),
      recovery,
    };
  }

  private failWithoutPersistence(session: UpdateSession, reason: UpdateSessionFailureReason): void {
    const persistenceFailureReported = this.persistenceStatus === "unwritable";
    if (session.lifecycle.cancellationCutoff !== "not-reached") {
      const recovery: UpdateSession = {
        ...session,
        phase: "restart-required",
        lifecycle: {
          ...session.lifecycle,
          phase: "recovery-required",
          cancellationCutoff: "handoff-committed",
        },
        failureReason: reason,
        cancelable: false,
        retryable: false,
        restartRequired: true,
        message: "The update outcome is uncertain and requires startup recovery.",
        updatedAt: nowIso(this.now),
      };
      this.active = recovery;
      this.persistenceStatus = "unwritable";
      if (!persistenceFailureReported) this.emitSessionEvent(recovery, "persistence-failed");
      return;
    }
    const lifecycle = { ...session.lifecycle, phase: "failed" as const };
    this.last = {
      ...session,
      phase: "failed",
      lifecycle,
      failureReason: reason,
      cancelable: false,
      retryable: false,
      restartRequired: false,
      message: "The update failed and its lifecycle state could not be persisted.",
      updatedAt: nowIso(this.now),
    };
    this.active = undefined;
    this.activeCandidate = undefined;
    this.statusInstallModeSnapshot = undefined;
    this.persistenceStatus = "unwritable";
    if (!persistenceFailureReported) this.emitSessionEvent(this.last, "persistence-failed");
  }

  private emitSessionEvent(session: UpdateSession, eventKind: UpdateSessionEventKind): void {
    try {
      const errorKind = updateSessionErrorKind(session, eventKind);
      this.activityLog?.write(
        activityLogEvent(
          UPDATE_SESSION_LIFECYCLE_OPERATION,
          {
            correlationId: correlationIdOrUnknown(session.correlationId),
            ...(errorKind === undefined ? {} : { errorKind }),
          },
          {
            sessionId: session.sessionId,
            candidateId: session.candidateId,
            candidateDigest: session.candidateDigest,
            targetVersion: session.targetVersion,
            phase: session.lifecycle.phase,
            cancellationCutoff: session.lifecycle.cancellationCutoff,
            eventKind,
            completedBytes: session.lifecycle.progress.completedBytes,
            ...(session.lifecycle.progress.totalBytes === undefined
              ? {}
              : { totalBytes: session.lifecycle.progress.totalBytes }),
            failureReason: session.failureReason,
            completeness: "complete",
            loss: "none",
          },
        ),
      );
    } catch (error) {
      emitServerDiagnostic(
        this.diagnostics,
        serverDiagnosticFromError({
          correlationId: session.correlationId,
          operation: "update.session.activity-log",
          source: "update-session",
          error,
          redact: (): string => "A bounded update diagnostic failed.",
        }),
      );
    }
  }

  private async execute(
    sessionId: string,
    mode: UpdateInstallMode,
    candidate: UpdateCandidateSnapshot,
  ): Promise<void> {
    await this.beforeExecute?.();
    const prepared = this.active?.sessionId === sessionId ? this.active : undefined;
    if (prepared === undefined || prepared.phase === "cancelled") return;
    const runtimeRejection = this.runtimeCandidateRejection(candidate);
    if (runtimeRejection !== undefined) {
      this.rejectRuntimeCandidate(prepared, mode, runtimeRejection);
      return;
    }
    const running = this.startExecution(prepared, mode);
    if (mode.installKind === "portable-managed") {
      await this.invokePortableStager(running, mode, candidate);
      return;
    }
    await this.invokeCommand(running, mode, candidate);
  }

  private runtimeCandidateRejection(
    candidate: UpdateCandidateSnapshot,
  ): UpdateCandidateRejection | undefined {
    try {
      return updateCandidateRuntimeRejection(candidate, this.currentVersion(), this.detector());
    } catch {
      return "install-facts-changed";
    }
  }

  private rejectRuntimeCandidate(
    session: UpdateSession,
    mode: UpdateInstallMode,
    rejection: UpdateCandidateRejection,
  ): void {
    this.finishTransition(session, "failed", {
      failureReason:
        mode.installKind === "portable-managed"
          ? "portable-preflight-ineligible"
          : "unsupported-install-mode",
      cancelable: false,
      retryable: false,
      restartRequired: false,
      message:
        rejection === "current-version-changed"
          ? "The running version changed after review. Run update preflight again."
          : "The installation changed after review. Run update preflight again.",
    });
  }

  private startExecution(session: UpdateSession, mode: UpdateInstallMode): UpdateSession {
    if (mode.installKind === "portable-managed") {
      return this.transition(session, "downloading", {
        message: "Portable update asset is downloading and staging.",
      });
    }
    // Beside the running version nothing is changed yet, so this can still be cancelled.
    if (this.packageStager?.covers(mode) === true) {
      return this.transition(session, "downloading", {
        message: "The new version is installed beside the current one. Keiko stays usable.",
      });
    }
    return this.transition(session, "activating", {
      message: "Package-manager update is running.",
    });
  }

  private async invokePortableStager(
    session: UpdateSession,
    mode: UpdateInstallMode,
    candidate: UpdateCandidateSnapshot,
  ): Promise<void> {
    if (this.portableStager === undefined || this.portableActivator === undefined) {
      this.settleFailure(session, "portable-preflight-ineligible");
      return;
    }
    const controller = new AbortController();
    this.activeAbort = { sessionId: session.sessionId, controller };
    try {
      const { portableStage, runtimeFacts } = await this.stagePortableUpdate(
        session,
        mode,
        candidate,
        controller,
        this.portableStager,
      );
      const staged = this.persistPortableStage(session.sessionId, portableStage);
      if (staged === undefined) return;
      const portableActivation = await this.portableActivator.activate({
        sessionId: session.sessionId,
        targetVersion: session.targetVersion,
        stage: portableStage,
        runtimeFacts,
        signal: controller.signal,
      });
      await this.settlePortableActivationResult(
        staged.sessionId,
        candidate,
        portableStage,
        portableActivation,
      );
    } catch (error) {
      const reason = this.portableFailureReason(error);
      this.settlePortableFailure(
        session.sessionId,
        reason,
        error instanceof PortableUpdateStagingError ? error.releaseFailure : undefined,
      );
    } finally {
      if (this.activeAbort.sessionId === session.sessionId) {
        this.activeAbort = undefined;
      }
    }
  }

  private async stagePortableUpdate(
    session: UpdateSession,
    mode: UpdateInstallMode,
    candidate: UpdateCandidateSnapshot,
    controller: AbortController,
    stager: PortableUpdateStager,
  ): Promise<{
    readonly portableStage: UpdatePortableStagingSummary;
    readonly runtimeFacts: UpdateRuntimeFacts;
  }> {
    const runtimeFacts = this.facts();
    const portableStage = await stager.stage({
      sessionId: session.sessionId,
      correlationId: session.correlationId,
      targetVersion: session.targetVersion,
      installMode: mode,
      runtimeFacts,
      candidate,
      onProgress: (progress): void => {
        this.updatePortableStageProgress(session.sessionId, controller, progress);
      },
      signal: controller.signal,
    });
    return { portableStage, runtimeFacts };
  }

  private updatePortableStageProgress(
    sessionId: string,
    controller: AbortController,
    progress: UpdateSession["lifecycle"]["progress"] & { readonly phase: UpdateLifecyclePhase },
  ): void {
    const current = this.active?.sessionId === sessionId ? this.active : undefined;
    if (current === undefined || controller.signal.aborted) return;
    const bytes = {
      completedBytes: progress.completedBytes,
      ...(progress.totalBytes === undefined ? {} : { totalBytes: progress.totalBytes }),
    };
    this.replace(current, {
      ...transitionUpdateSession(current, { phase: progress.phase, progress: bytes }),
    });
  }

  private persistPortableStage(
    sessionId: string,
    portableStage: UpdatePortableStagingSummary,
  ): UpdateSession | undefined {
    const current = this.active?.sessionId === sessionId ? this.active : undefined;
    if (current === undefined) return undefined;
    const patch = {
      portableStage,
      message: "Portable update is staged and preparing governed handoff authority.",
    };
    return current.lifecycle.phase === "staging"
      ? this.replace(current, patch)
      : this.transition(current, "staging", patch);
  }

  private async settlePortableActivationResult(
    sessionId: string,
    candidate: UpdateCandidateSnapshot,
    portableStage: UpdatePortableStagingSummary,
    result: Awaited<ReturnType<PortableUpdateActivator["activate"]>>,
  ): Promise<void> {
    const current = this.active?.sessionId === sessionId ? this.active : undefined;
    if (current === undefined || isTerminal(current.phase)) return;
    if (result.status === "handoff-pending") {
      await this.settlePortableHandoffPending(sessionId, current, result.activationId);
      return;
    }
    const activating = this.transition(current, "activating", {
      message: "Portable update activation has started.",
    });
    this.settlePortableActivation(activating, candidate, portableStage, result);
  }

  private async settlePortableHandoffPending(
    sessionId: string,
    current: UpdateSession,
    activationId: string,
  ): Promise<void> {
    if (
      current.lifecycle.phase === "handoff-pending" ||
      current.lifecycle.phase === "recovery-required"
    ) {
      return;
    }
    const pending = this.transition(current, "handoff-pending", {
      message: `Portable update ${current.targetVersion} handoff ${activationId} was accepted and is awaiting restart verification.`,
    });
    const launchId = this.env.KEIKO_UI_LAUNCH_ID;
    if (this.onPortableHandoffAccepted === undefined) return;
    if (!/^[a-f0-9]{32}$/u.test(launchId ?? "")) {
      this.requirePortableRecovery(sessionId, {
        message: "The update handoff was accepted, but the current launch identity is invalid.",
      });
      return;
    }
    try {
      await this.onPortableHandoffAccepted({
        sessionId,
        activationId,
        pid: currentProcessId(),
        launchId: launchId ?? "",
      });
    } catch (error) {
      this.recordPortableHandoffShutdownFailure(pending, error);
      this.requirePortableRecovery(sessionId, {
        message: "The update handoff was accepted, but orderly shutdown could not be requested.",
      });
    }
  }

  private recordPortableHandoffShutdownFailure(session: UpdateSession, error: unknown): void {
    emitServerDiagnostic(
      this.diagnostics,
      serverDiagnosticFromError({
        correlationId: session.correlationId,
        operation: "update.session.portable-handoff-shutdown",
        source: "update-session",
        error,
        redact: (): string => "The accepted portable update handoff could not request shutdown.",
      }),
    );
  }

  private requirePortableRecovery(sessionId: string, patch: Partial<UpdateSession> = {}): void {
    const current = this.active?.sessionId === sessionId ? this.active : undefined;
    if (current === undefined || isTerminal(current.phase)) return;
    if (current.lifecycle.phase === "recovery-required") {
      this.replace(current, { ...patch, cancelable: false, retryable: false });
      return;
    }
    this.transition(current, "recovery-required", {
      ...patch,
      cancelable: false,
      retryable: false,
      restartRequired: true,
    });
  }

  private settlePortableFailure(
    sessionId: string,
    reason: UpdateSessionFailureReason,
    releaseFailure: UpdateSession["releaseFailure"],
  ): void {
    const current = this.active?.sessionId === sessionId ? this.active : undefined;
    if (current === undefined || isTerminal(current.phase)) return;
    const durableHandoffCommitted = ((): boolean => {
      if (this.localState === undefined) return false;
      try {
        const durable = this.localState.readRuntimeState();
        return (
          durable.activeSession?.sessionId === sessionId &&
          durable.activationWal?.coordinatorId !== undefined
        );
      } catch {
        return true;
      }
    })();
    if (current.lifecycle.cancellationCutoff !== "not-reached" || durableHandoffCommitted) {
      this.requirePortableRecovery(sessionId, {
        failureReason: reason,
        message: "Portable update recovery must reconcile the committed handoff.",
      });
      return;
    }
    this.settleFailure(
      releaseFailure === undefined ? current : { ...current, releaseFailure },
      reason,
    );
  }

  private portableFailureReason(error: unknown): UpdateSessionFailureReason {
    if (error instanceof PortableUpdateStagingError) return error.reason;
    if (error instanceof PortableUpdateActivationError) return error.reason;
    return "portable-staging-failed";
  }

  // Explicit comparisons bind success to the exact immutable candidate proof.
  // eslint-disable-next-line complexity
  private settlePortableActivation(
    session: UpdateSession,
    candidate: UpdateCandidateSnapshot,
    portableStage: UpdatePortableStagingSummary,
    portableActivation: UpdatePortableActivationSummary,
  ): void {
    const expected = candidate.portable;
    const stageMatchesCandidate =
      expected !== undefined &&
      portableStage.status === "staged" &&
      portableStage.target === expected.target &&
      portableStage.packageVersion === candidate.targetVersion &&
      portableStage.releaseId === expected.releaseId &&
      portableStage.assetId === expected.assetId &&
      portableStage.assetName === expected.assetName &&
      portableStage.sizeBytes === expected.sizeBytes &&
      portableStage.sha256 === expected.sha256 &&
      portableStage.manifestSha256 === expected.manifestSha256;
    const activationProvesTarget =
      portableActivation.status === "activated" &&
      portableActivation.stageId === portableStage.stageId &&
      portableActivation.target === expected?.target &&
      portableActivation.packageVersion === candidate.targetVersion &&
      portableActivation.versionVerified;
    if (!stageMatchesCandidate || !activationProvesTarget) {
      this.settleFailure(session, "portable-version-verification-failed");
      return;
    }
    const activated = this.replace(session, {
      failureReason: "none",
      cancelable: false,
      retryable: false,
      restartRequired: false,
      portableStage,
      portableActivation,
    });
    const updateCanComplete = this.portableCompletionGate?.(activated) ?? true;
    const verified = this.transition(activated, "verifying-relaunch", {
      message: `Portable update ${session.targetVersion} activation proof is verified.`,
    });
    this.finishTransition(verified, "succeeded", {
      message: updateCanComplete
        ? `Portable update ${session.targetVersion} is active and verified.`
        : `Keiko is now running ${session.targetVersion}. Complete remaining follow-up action before affected workflows are fully ready.`,
    });
  }

  private async invokeCommand(
    session: UpdateSession,
    mode: UpdateInstallMode,
    candidate: UpdateCandidateSnapshot,
  ): Promise<void> {
    const manager = this.packageManagerFor(mode);
    // The global default in the command's private home can name another installation. Pin the
    // prefix from the revalidated candidate, never a request parameter or an npm command flag.
    const npmPrefix = manager === "npm" ? reviewedNpmPrefix(mode.installRoot) : undefined;
    if (manager === "npm" && npmPrefix === undefined) {
      this.settleFailure(session, "unsupported-install-mode");
      return;
    }
    const controller = new AbortController();
    const cancelled = (): boolean => controller.signal.aborted;
    this.activeAbort = { sessionId: session.sessionId, controller };
    // The global install needs no working directory of its own. It runs in a fresh, empty private
    // folder: the installation's own package folder lies below `node_modules`, which the command
    // runner refuses as a working directory, so every in-app npm update failed before npm started,
    // and an empty folder also keeps any project `.npmrc` out of the update.
    let workingDirectory: string | undefined;
    let stage: PackageStage | undefined;
    try {
      workingDirectory = makeTempDirectory("keiko-update-");
      stage = await this.prepareStage(session, mode, candidate, cancelled);
      const command = buildUpdateCommand(manager, session.targetVersion);
      const result = await this.runInstallCommand(session, command, controller.signal, {
        timeoutMs: stage === undefined ? this.timeoutMs : PACKAGE_STAGE_TIMEOUT_MS,
        deps: this.installDeps(workingDirectory, stage, npmPrefix),
      });
      if (stage === undefined) this.settleResult(session, result);
      else await this.settleStage(session, stage, result, cancelled);
    } catch (error) {
      await stage?.discard(cancelled() ? "cancelled" : "npm-failed");
      const action = error instanceof NpmUpdateAuthDeniedError ? error.message : undefined;
      this.settleFailure(session, installFailure(error), undefined, action);
    } finally {
      this.releaseInstall(session, workingDirectory);
    }
  }

  private async prepareStage(
    session: UpdateSession,
    mode: UpdateInstallMode,
    candidate: UpdateCandidateSnapshot,
    cancelled: () => boolean,
  ): Promise<PackageStage | undefined> {
    return this.packageStager?.prepare(mode, {
      sessionId: session.sessionId,
      correlationId: session.correlationId,
      currentVersion: candidate.currentVersion,
      targetVersion: candidate.targetVersion,
      releaseImpactDigest: candidate.releaseImpactDigest,
      cancelled,
    });
  }

  private installDeps(
    workingDirectory: string,
    stage: PackageStage | undefined,
    npmPrefix: string | undefined,
  ): RunCommandDeps {
    return this.buildRunDeps(
      workingDirectory,
      stage?.environment ?? this.inPlaceEnvironment(npmPrefix),
    );
  }

  private runInstallCommand(
    session: UpdateSession,
    command: ReturnType<typeof buildUpdateCommand>,
    signal: AbortSignal,
    { timeoutMs, deps }: { readonly timeoutMs: number; readonly deps: RunCommandDeps },
  ): Promise<CommandResult> {
    return this.runCommandImpl(
      {
        command: command.executable,
        args: command.args,
        cwd: undefined,
        timeoutMs,
        signal,
        onSpawn: (childPid): void => {
          if (this.lock !== undefined && !this.lock.updateChildPid(session.sessionId, childPid)) {
            throw new Error("Update child ownership could not be published.");
          }
        },
      },
      deps,
    );
  }

  private releaseInstall(session: UpdateSession, workingDirectory: string | undefined): void {
    if (workingDirectory !== undefined) this.removeWorkingDirectory(session, workingDirectory);
    if (this.activeAbort?.sessionId === session.sessionId) this.activeAbort = undefined;
  }

  private async settleStage(
    session: UpdateSession,
    stage: PackageStage,
    result: CommandResult,
    cancelled: () => boolean,
  ): Promise<void> {
    if (result.exitCode !== 0) {
      await stage.discard("npm-failed");
      this.settleFailure(session, "non-zero-exit", result);
      return;
    }
    const staging = this.transition(session, "staging", {
      message: "The new version is being checked.",
    });
    try {
      await stage.publish(cancelled);
    } catch (error) {
      if (!(error instanceof PackageStageError)) throw error;
      this.settleFailure(staging, failureFromStage(error.reason), result);
      return;
    }
    this.settleResult(staging, result, restartReadyMessage(session.targetVersion));
  }

  // The update's result stands whatever happens to its empty working folder; a folder that cannot be
  // removed (a Windows handle still open) is reported and left to the system's temp cleanup.
  private removeWorkingDirectory(session: UpdateSession, path: string): void {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      emitServerDiagnostic(
        this.diagnostics,
        serverDiagnosticFromError({
          correlationId: session.correlationId,
          operation: "update.session.working-directory",
          source: "update-session",
          error,
          redact: (): string => "The update's temporary working folder could not be removed.",
        }),
      );
    }
  }

  /** What an install into the running installation itself needs (yarn, no stager). */
  private inPlaceEnvironment(npmPrefix: string | undefined): Readonly<Record<string, string>> {
    return {
      ...updateCommandEnvironment(this.env, this.egress()),
      ...(npmPrefix === undefined ? {} : { npm_config_prefix: npmPrefix }),
    };
  }

  private buildRunDeps(
    root: string,
    environment: Readonly<Record<string, string>>,
  ): RunCommandDeps {
    return {
      workspace: workspaceFor(root),
      policy: {
        ...this.policy,
        pinnedEnv: {
          ...this.policy.pinnedEnv,
          ...environment,
        },
      },
      commandRules: UPDATE_COMMAND_RULES,
      spawn: this.runDeps.spawn ?? nodeSpawnFn,
      processEnv: this.env,
      now: this.runDeps.now ?? this.now,
      fs: this.runDeps.fs ?? nodeWorkspaceFs,
      ...(this.runDeps.resolveExecutable === undefined
        ? {}
        : { resolveExecutable: this.runDeps.resolveExecutable }),
      ...(this.runDeps.home === undefined ? {} : { home: this.runDeps.home }),
      ...(this.runDeps.sandboxAvailability === undefined
        ? {}
        : { sandboxAvailability: this.runDeps.sandboxAvailability }),
      ...(this.runDeps.platform === undefined ? {} : { platform: this.runDeps.platform }),
    };
  }

  private settleResult(
    session: UpdateSession,
    result: CommandResult,
    message = `Update installed. Restart Keiko to load ${session.targetVersion}.`,
  ): void {
    if (result.exitCode === 0) {
      this.transition(session, "handoff-pending", {
        restartRequired: true,
        message,
        logs: logPreview(result, this.redactor),
      });
      this.lock?.release(session.sessionId);
      return;
    }
    this.settleFailure(session, "non-zero-exit", result);
  }

  private settleFailure(
    session: UpdateSession,
    reason: UpdateSessionFailureReason,
    result?: CommandResult,
    message = messageForFailure(reason),
  ): void {
    this.finishTransition(session, reason === "cancelled" ? "cancelled" : "failed", {
      failureReason: reason,
      retryable: retryableFailure(reason),
      message,
      ...(result === undefined ? {} : { logs: logPreview(result, this.redactor) }),
    });
  }
}

export function createUpdateSessionManager(
  options: UpdateSessionManagerOptions = {},
): UpdateSessionManager {
  return new UpdateSessionManagerImpl(options);
}
