import {
  windowsCreationUnavailable,
  windowsHostResourcesExhausted,
  makeTempDirectory,
  lendTempDirectories,
} from "@oscharko-dev/keiko-security";
import {
  unavailableHelperReason,
  unavailableHelperPreparation,
  type WindowsSupervisorAbsence,
} from "./windowsHelperAvailability.js";
import { HelperNotCreated, requireCreatedChild } from "./nativeChildCreation.js";
import { requireUnguardedRunChoice, UnguardedChoiceRequiredError } from "./unguardedRunChoice.js";
import {
  noteWindowsStartCheckUnanswered,
  releaseAfterWindowsProbe,
} from "./windowsProgramProbe.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  rmdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { lstat, open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import type { LongLivedRuntimeQualification } from "@oscharko-dev/keiko-contracts/runtime/runtime-qualification";
import {
  copyRuntimeGatewayConfinement,
  GATEWAY_UNSUPPORTED_ON_HOST_REASON,
  probeBackends,
  resolveDarwinGitExecutable,
  type AttestedDarwinGitExecutable,
  type BackendAvailability,
  type RuntimeGatewayConfinement,
} from "@oscharko-dev/keiko-sandbox";
import {
  activityLogEvent,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  causeChain,
  keikoStackFrames,
  reportServerLogFailure,
} from "@oscharko-dev/keiko-activity-log";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "../diagnostics-log.js";
import { processServerLogSink } from "../process-log-sink.js";
import { AbortDeadlineRaceError, raceAbortDeadline } from "../abort-race.js";
import {
  encodeLaunchPacket,
  MAX_NATIVE_RUNTIME_ARGUMENT_BYTES,
  encodeWindowsGatewayGrants,
  encodeWindowsGatewayOpen,
  validateLaunchPacketRequest,
  validWindowsGrantCapability,
  WINDOWS_FILESYSTEM_GRANTS_MAX,
  type ValidatedLaunchPacketPaths,
  type WindowsFilesystemGrant,
} from "./nativeRuntimeProcessProtocol.js";
import {
  RUNTIME_CONFINEMENT_FAILED_OPERATION,
  RUNTIME_CONFINEMENT_UNAVAILABLE_OPERATION,
  RUNTIME_MACOS_SEATBELT_FALLBACK_OPERATION,
  RUNTIME_WINDOWS_JOB_RECONCILED_OPERATION,
  recordLaunchPhase,
} from "./codingRuntimeActivityOperations.js";
import {
  invalidRequest,
  pathIsContained,
  safeRealDirectory,
  safeRealFile,
} from "./nativeRuntimeProcessPaths.js";
import {
  CODING_RUNTIME_REAP_STAGE_OPERATION,
  recordReapStage,
} from "./codingRuntimeReapEvidence.js";
import { confirmWindowsJobExit, WindowsJobObservation } from "./windowsRuntimeReconciliation.js";
import {
  NativeRuntimeTree,
  type NativeJobCheckResult,
  type NativeJobObservation,
  type NativeRuntimeHelperProcess,
  type WindowsLaunchVerdict,
  type MacosProcessGuardUnavailable,
} from "./nativeRuntimeProcessTree.js";
import {
  prepareRuntimeGatewayProcessSandbox,
  recordRuntimeGatewayConfinementSpawned,
  recordWindowsGatewayConfinementSpawned,
  recordWindowsStaleGrantsSwept,
  recordWindowsTreeReaped,
  runtimeProfileAttestsGit,
} from "./runtimeGatewayProcessSandbox.js";
import {
  WindowsRuntimeStartRefused,
  WindowsWorkspaceVolumeUnsupported,
  type PreparedRuntimeSandboxLaunch,
  type RuntimeProcessBackend,
  type RuntimeProcessTree,
  type RuntimeSpawnAdmission,
  type RuntimeSupervisorLaunchRequest,
  type RuntimeTreeSignal,
} from "./runtimeProcessSupervisor.js";

import {
  probeWindowsHelperLaunch,
  forgetWindowsProgramStart,
  rememberWindowsProgramRefusal,
  isCreationRefusal,
  recordProcessGuardUnavailable,
  windowsUnguardedProcessHost,
  WindowsRuntimeCreationFailure,
  WindowsUnguardedRuntimeTree,
  type HelperLaunchProbe,
  type HelperProbeSource,
  type UnguardedProcessHost,
} from "./windowsUnguardedRuntime.js";
import {
  prepareWindowsHelperCopyCustody,
  windowsHelperCopyCustody,
  type WindowsHelperCopyCustody,
} from "./windowsHelperCopyCustody.js";
import {
  confinedWindowsSearchEnvironment,
  inspectWindowsSearchPath,
  windowsSearchPath,
  type WindowsDirectoryAccessProbe,
} from "./windowsRuntimeSearchPath.js";

export type { NativeRuntimeHelperProcess } from "./nativeRuntimeProcessTree.js";

export interface NativeRuntimeHelperSpawnOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly shell: false;
  readonly windowsHide: true;
}

export type NativeRuntimeHelperSpawn = (
  helperPath: string,
  args: readonly string[],
  options: NativeRuntimeHelperSpawnOptions,
) => NativeRuntimeHelperProcess;

export const WINDOWS_SUPERVISOR_LAUNCH_MS = 120_000;

/** Grants only one launch at a time carries, from the claim until `ended`. */
export interface WindowsGrantClaim {
  readonly grants: readonly WindowsFilesystemGrant[];
  /**
   * `applied` when the supervisor answered the launch, which it does only after it applied every
   * grant; not when the launch ended before that. The first call counts.
   */
  readonly ended: (applied: boolean) => void;
}

const NO_GRANT_CLAIM: WindowsGrantClaim = { grants: [], ended: () => undefined };

export interface NativeRuntimeProcessBackendOptions {
  readonly useWindowsRelayConfinement?: boolean;
  readonly helperPath: string | undefined;
  readonly windowsSupervisorUnavailable?: WindowsSupervisorAbsence | undefined;
  readonly expectedHelperSha256?: string | undefined;
  readonly runtimeRoots: readonly string[];
  readonly workspaceRoot: string;
  readonly identity?: Pick<LongLivedRuntimeQualification, "platform" | "arch" | "backend">;
  readonly spawnHelper?: NativeRuntimeHelperSpawn | undefined;
  /**
   * macOS derives the exact Seatbelt wrapper from this server-owned policy for both prepared and
   * direct launches. Windows requires the pinned supervisor, which relays the mapped gateway policy (ADR-0043 D21).
   */
  readonly gatewayConfinement?: RuntimeGatewayConfinement | undefined;
  /** The directories the confined Windows tree may reach (#4068); sent only with the gateway. */
  readonly windowsFilesystemGrants?: readonly WindowsFilesystemGrant[] | undefined;
  /** Asked at each confined launch, not before: a start that never gets there claims nothing. */
  readonly claimWindowsGrants?: (() => WindowsGrantClaim) | undefined;
  /** A restriction of the confirmed AppContainer launch only. */
  readonly windowsWorkspaceOnAnotherVolume?: boolean | undefined;
  /** Source PATH for the AppContainer, before the plain Windows launch normalizes its own PATH. */
  readonly windowsSandboxPath?: string | undefined;
  readonly probeWindowsSearchPathAccess?: WindowsDirectoryAccessProbe | undefined;
  /** Activity-log port for the closed gateway-confinement refusal below; defaults to the process sink. */
  readonly activityLog?: ServerLogSink | undefined;
  readonly probeAvailability?: (() => BackendAvailability) | undefined;
  readonly resolveGitExecutable?: (() => AttestedDarwinGitExecutable) | undefined;
  /** Windows: can the verified supervisor copy start at all? Test seam (#4931). */
  readonly probeHelperLaunch?: HelperLaunchProbe | undefined;
  /** Windows: the host of a tree run without the supervisor. Test seam (#4931). */
  readonly unguardedProcessHost?: UnguardedProcessHost | undefined;
  readonly macosSandboxFallback?: RuntimeProcessBackend | undefined;
}

class MacosSupervisorProfileTooLarge extends Error {
  public constructor() {
    super("macos-supervisor-seatbelt-profile-too-large");
  }
}

interface ValidatedBackendOptions {
  readonly useWindowsRelayConfinement: boolean;
  readonly helperPath: string | undefined;
  readonly windowsSupervisorUnavailable?: WindowsSupervisorAbsence | undefined;
  readonly expectedHelperSha256?: string | undefined;
  readonly runtimeRoots: readonly string[];
  readonly workspaceRoot: string;
  readonly identity: Pick<LongLivedRuntimeQualification, "platform" | "arch" | "backend">;
  readonly spawnHelper: NativeRuntimeHelperSpawn;
  readonly gatewayConfinement?: RuntimeGatewayConfinement | undefined;
  readonly windowsFilesystemGrants: readonly WindowsFilesystemGrant[];
  readonly claimWindowsGrants?: (() => WindowsGrantClaim) | undefined;
  readonly windowsWorkspaceOnAnotherVolume: boolean;
  readonly windowsSandboxPath: string | undefined;
  readonly probeWindowsSearchPathAccess: WindowsDirectoryAccessProbe | undefined;
  readonly activityLog: ServerLogSink;
  readonly probeAvailability: () => BackendAvailability;
  readonly resolveGitExecutable: () => AttestedDarwinGitExecutable;
  readonly probeHelperLaunch: HelperLaunchProbe;
  readonly unguardedProcessHost: UnguardedProcessHost | undefined;
  readonly macosSandboxFallback?: RuntimeProcessBackend | undefined;
}

export function createNativeRuntimeProcessBackend(
  options: NativeRuntimeProcessBackendOptions,
): RuntimeProcessBackend {
  return new NativeRuntimeProcessBackend(validateBackendOptions(options));
}

class NativeRuntimeProcessBackend implements RuntimeProcessBackend {
  public readonly identity;
  private readonly sandboxOnlyTrees = new WeakSet<RuntimeProcessTree>();
  public readonly spawnOwnedTreeAsync?: NonNullable<RuntimeProcessBackend["spawnOwnedTreeAsync"]>;

  public constructor(private readonly options: ValidatedBackendOptions) {
    this.identity = Object.freeze({ ...options.identity });
    if (this.identity.platform === "win32") this.spawnOwnedTreeAsync = this.spawnWindowsOwnedTree;
    if (options.macosSandboxFallback !== undefined)
      this.spawnOwnedTreeAsync = this.spawnMacosOwnedTree;
  }

  // The macOS helper leaves its stdin inherited by the runtime. Both owners can keep the
  // runtime's stdin lease in the BFF, so an OpenCode that supports it observes a host exit.
  public get supportsStdinLifetime(): true | undefined {
    return this.options.macosSandboxFallback?.supportsStdinLifetime;
  }

  public spawnOwnedTree(
    request: RuntimeSupervisorLaunchRequest,
    sandbox?: PreparedRuntimeSandboxLaunch,
  ): RuntimeProcessTree {
    // Every refusal of the confined launch, whichever guard raises it, leaves one body-free
    // `runtime.confinement.failed` line under the run's correlation id (AGENTS section 8).
    try {
      return this.spawnConfined(request, sandbox);
    } catch (error) {
      if (!(error instanceof MacosSupervisorProfileTooLarge))
        recordNativeConfinementFailure(this.options.activityLog, request.runId, error);
      throw error;
    }
  }

  private readonly spawnWindowsOwnedTree = async (
    request: RuntimeSupervisorLaunchRequest,
    sandbox: PreparedRuntimeSandboxLaunch,
    admission: RuntimeSpawnAdmission,
  ): Promise<RuntimeProcessTree> => {
    let prepared: PreparedNativeHelper | undefined;
    try {
      const source = await prepareWindowsSupervisor(this.options, admission.signal, request.runId);
      if ("unavailable" in source) {
        return this.fallbackFor(request, sandbox, source.unavailable, admission);
      }
      const { copy } = source;
      prepared = preparedNativeHelper(copy, request.runId, admission);
      if (copy === undefined) return this.spawnConfined(request, sandbox, prepared);
      const outcome = await this.options.probeHelperLaunch(
        copy.path,
        admission.signal,
        copy.source,
        "use",
        request.runId,
      );
      admission.signal.throwIfAborted();
      if (outcome !== "started") {
        prepared.discard();
        return this.fallbackFor(request, sandbox, outcome, admission);
      }
      return await this.launchProbedTree(request, sandbox, prepared, admission);
    } catch (error) {
      prepared?.discard();
      // The person's choice was recorded where it was asked.
      if (error instanceof UnguardedChoiceRequiredError) throw error;
      return reportWindowsStartFailure(this.options.activityLog, request.runId, error);
    }
  };

  private async launchProbedTree(
    request: RuntimeSupervisorLaunchRequest,
    sandbox: PreparedRuntimeSandboxLaunch,
    prepared: PreparedNativeHelper,
    admission: RuntimeSpawnAdmission,
  ): Promise<RuntimeProcessTree> {
    const windowsSearchAccess =
      this.options.gatewayConfinement === undefined
        ? undefined
        : await inspectWindowsSearchPath(
            this.options.windowsSandboxPath ?? windowsSearchPath(request.env),
            this.options.windowsFilesystemGrants,
            admission.signal,
            this.options.probeWindowsSearchPathAccess,
          );
    const deadlineAtMs = performance.now() + WINDOWS_SUPERVISOR_LAUNCH_MS;
    let tree: RuntimeProcessTree;
    try {
      tree = this.spawnConfined(request, sandbox, { ...prepared, windowsSearchAccess });
    } catch (error) {
      if (!(error instanceof HelperNotCreated)) throw error;
      const failure = await error.creationError;
      if (!windowsCreationUnavailable(failure, "no-pid")) throw failure;
      if (prepared.copy !== undefined) forgetWindowsProgramStart(prepared.copy.source);
      return this.unguardedFallback(request, sandbox, "spawn-refused", admission);
    }
    // Existing injected protocol fixtures drive the tree directly. The real Node spawn
    // path must identify the actual helper, independently of the harmless probe.
    if (this.options.spawnHelper !== spawnNativeHelper) return tree;
    return this.confirmProbedWindowsTree(
      request,
      prepared,
      admission,
      nativeTree(tree),
      deadlineAtMs,
    );
  }

  private async confirmProbedWindowsTree(
    request: RuntimeSupervisorLaunchRequest,
    prepared: PreparedNativeHelper,
    admission: RuntimeSpawnAdmission,
    native: NativeRuntimeTree,
    deadlineAtMs: number,
  ): Promise<RuntimeProcessTree> {
    const verdict = await native.awaitWindowsLaunch(deadlineAtMs, admission.signal);
    if (verdict === "identified") return native;
    // Stopped or out of time as well: the good answer kept from an earlier check is void, so the next
    // start checks and asks instead of waiting for the same silent program again.
    if (prepared.copy !== undefined) forgetWindowsProgramStart(prepared.copy.source);
    await native.terminateUnconfirmedWindowsStart(deadlineAtMs);
    if (verdict === "cancelled" || admission.signal.aborted) return native;
    recordWindowsStartupRefusal(this.options.activityLog, request.runId, verdict);
    if (
      prepared.copy !== undefined &&
      native.windowsStartEndedWithoutProof() &&
      verdict !== "probe-timeout"
    )
      rememberWindowsProgramRefusal(prepared.copy.source, verdict);
    return native;
  }

  private fallbackFor(
    request: RuntimeSupervisorLaunchRequest,
    sandbox: PreparedRuntimeSandboxLaunch,
    outcome: Parameters<typeof recordProcessGuardUnavailable>[2],
    admission: RuntimeSpawnAdmission,
  ): WindowsUnguardedRuntimeTree {
    const tree = this.unguardedFallback(request, sandbox, outcome, admission);
    if (outcome === "probe-waiting") noteWindowsStartCheckUnanswered(request.runId);
    return tree;
  }

  // #4931 (ADR-0043 D21): application control that blocks the supervisor copy must not block the
  // run. When the verified copy cannot start, the runtime runs as a plain child process guarded by
  // Keiko's own controls, and the run's evidence and the Activity Log name the missing guard.
  private unguardedFallback(
    request: RuntimeSupervisorLaunchRequest,
    sandbox: PreparedRuntimeSandboxLaunch,
    outcome: Parameters<typeof recordProcessGuardUnavailable>[2],
    admission: RuntimeSpawnAdmission,
  ): WindowsUnguardedRuntimeTree {
    admission.signal.throwIfAborted();
    // The guard choice changes who starts the process, never which command was admitted.
    assertPlannedWindowsLaunch(sandbox, request);
    // Native Workbench runs start directly on Windows. A supervised launch that lost its
    // helper still needs the person's answer. Keep the two reasons distinct.
    if (outcome !== "chosen-standalone")
      requireUnguardedRunChoice(outcome, request.runId, this.options.activityLog);
    assertNativeGatewaySupported(this.options.gatewayConfinement, request, this.options);
    const paths = validateLaunchPacketRequest(request, {
      ...this.options,
      safeRealFile,
      safeRealDirectory,
      pathIsContained,
      invalidRequest,
    });
    admission.signal.throwIfAborted();
    const args = [...sandbox.args];
    admission.beforeSpawn();
    recordProcessGuardUnavailable(this.options.activityLog, request.runId, outcome);
    return WindowsUnguardedRuntimeTree.start(
      {
        runId: request.runId,
        args,
        env: request.env,
        ...paths,
        onRootIdentity: admission.onWindowsRoot,
      },
      this.options.unguardedProcessHost ??
        windowsUnguardedProcessHost(true, { runId: request.runId }),
      this.options.activityLog,
    );
  }

  private readonly spawnMacosOwnedTree = async (
    request: RuntimeSupervisorLaunchRequest,
    sandbox: PreparedRuntimeSandboxLaunch,
    admission: RuntimeSpawnAdmission,
  ): Promise<RuntimeProcessTree> => {
    admission.beforeSpawn();
    const guarded = await this.attemptMacosGuardedLaunch(request, sandbox, admission.signal);
    if ("tree" in guarded) return guarded.tree;
    // Only the native profile admits the in-sandbox resource monitor (ADR-0043 D23).
    if (this.options.gatewayConfinement?.profile === "keiko-gateway") {
      const error = new Error(GATEWAY_UNSUPPORTED_ON_HOST_REASON);
      recordNativeConfinementFailure(this.options.activityLog, request.runId, error);
      throw error;
    }
    const fallback = this.options.macosSandboxFallback;
    if (fallback === undefined || !isMacosSeatbeltLaunch(sandbox))
      throw new Error("runtime-gateway-confinement-unavailable");
    admission.signal.throwIfAborted();
    admission.beforeSpawn();
    this.options.activityLog.write(
      activityLogEvent(
        RUNTIME_MACOS_SEATBELT_FALLBACK_OPERATION,
        { correlationId: request.runId },
        { reason: guarded.reason },
      ),
    );
    const tree = fallback.spawnOwnedTree(request, sandbox);
    this.sandboxOnlyTrees.add(tree);
    return tree;
  };

  private async attemptMacosGuardedLaunch(
    request: RuntimeSupervisorLaunchRequest,
    sandbox: PreparedRuntimeSandboxLaunch,
    signal: AbortSignal,
  ): Promise<
    | { readonly tree: RuntimeProcessTree }
    | { readonly reason: MacosProcessGuardUnavailable | "launch-profile-too-large" }
  > {
    try {
      const tree = nativeTree(this.spawnOwnedTree(request, sandbox));
      const reason = await tree.macosFallbackReason(signal);
      return reason === undefined ? { tree } : { reason };
    } catch (error) {
      if (error instanceof HelperNotCreated) {
        const failure = await error.creationError;
        if ("code" in failure && isCreationRefusal(failure.code))
          return { reason: "helper-start-failed" };
        throw failure;
      }
      if (error instanceof MacosSupervisorProfileTooLarge)
        return { reason: "launch-profile-too-large" };
      throw error;
    }
  }

  public rootExitWithoutTable(tree: RuntimeProcessTree): boolean {
    return tree instanceof WindowsUnguardedRuntimeTree && tree.rootExitWithoutTable;
  }

  public supervisorExitOnly(tree: RuntimeProcessTree): boolean {
    return tree instanceof NativeRuntimeTree && tree.hasSupervisorExitOnly();
  }

  public processGuardUnavailable(tree: RuntimeProcessTree): boolean {
    return tree instanceof WindowsUnguardedRuntimeTree || this.sandboxOnlyTrees.has(tree);
  }

  private spawnConfined(
    request: RuntimeSupervisorLaunchRequest,
    sandbox?: PreparedRuntimeSandboxLaunch,
    prepared?: PreparedNativeHelper,
  ): RuntimeProcessTree {
    assertNativeGatewaySupported(this.options.gatewayConfinement, request, this.options);
    if (sandbox === undefined && this.options.gatewayConfinement === undefined) {
      recordNativeConfinementUnavailable(this.options.activityLog, request.runId, this.identity);
    }
    const paths = validateLaunchPacketRequest(request, {
      ...this.options,
      safeRealFile,
      safeRealDirectory,
      pathIsContained,
      invalidRequest,
    });
    if (this.identity.platform === "win32" && this.options.gatewayConfinement)
      return spawnWindowsGateway(
        this.options,
        this.options.gatewayConfinement,
        request,
        paths,
        sandbox,
        prepared,
      );
    return this.spawnDirectConfinement(request, paths, sandbox, prepared);
  }

  private spawnDirectConfinement(
    request: RuntimeSupervisorLaunchRequest,
    paths: ValidatedLaunchPacketPaths,
    sandbox: PreparedRuntimeSandboxLaunch | undefined,
    prepared: PreparedNativeHelper | undefined,
  ): RuntimeProcessTree {
    const gateway = prepareNativeGatewayLaunch(this.options, request, paths);
    if (
      this.options.macosSandboxFallback !== undefined &&
      gateway !== undefined &&
      exceedsNativeSeatbeltProfileCapacity(gateway.decision)
    )
      throw new MacosSupervisorProfileTooLarge();
    const packet = effectiveLaunchPacket(request, paths, gateway?.decision ?? sandbox);
    const child = this.spawnDirectHelper(request.runId, prepared);
    const recordGatewayLaunch = (): void => {
      if (gateway !== undefined)
        recordRuntimeGatewayConfinementSpawned(
          this.options.activityLog,
          request.runId,
          "seatbelt",
          gateway.policy,
          gateway.git,
        );
    };
    const awaitsNativeConfirmation = this.options.macosSandboxFallback !== undefined;
    const tree = new NativeRuntimeTree(request.recoveryHandle, child, this.identity.platform, {
      ...(awaitsNativeConfirmation ? { launched: recordGatewayLaunch } : {}),
      controlWriteFailed: observeControlFailure(this.options.activityLog, request.runId),
    });
    child.controlInput.write(packet);
    if (!awaitsNativeConfirmation) recordGatewayLaunch();
    return tree;
  }

  private spawnDirectHelper(
    runId: string,
    prepared?: PreparedNativeHelper,
  ): NativeRuntimeHelperProcess {
    const { helperPath, expectedHelperSha256, spawnHelper } = this.options;
    if (prepared?.copy !== undefined) {
      return spawnHelperCopy(prepared.copy, spawnHelper, [], runId, prepared);
    }
    prepared?.beforeSpawn();
    return spawnVerifiedHelper(
      helperPath ?? invalidRequest(),
      expectedHelperSha256,
      spawnHelper,
      [],
      runId,
    );
  }

  public signalTree(tree: RuntimeProcessTree, signal: RuntimeTreeSignal): void {
    if (tree instanceof WindowsUnguardedRuntimeTree) {
      tree.terminate(signal);
      return;
    }
    if (this.sandboxOnlyTrees.has(tree) && this.options.macosSandboxFallback !== undefined) {
      this.options.macosSandboxFallback.signalTree(tree, signal);
      return;
    }
    // The portable GUI helper cannot assume that a shared Windows console exists, so both
    // shutdown modes terminate the contained Job Object; the distinction is retained in the
    // protocol for a future qualified cooperative-shutdown implementation.
    nativeTree(tree).sendControl(signal === "graceful" ? 2 : 3);
  }

  public waitForCompleteTreeExit(tree: RuntimeProcessTree, timeoutMs: number): Promise<boolean> {
    if (tree instanceof WindowsUnguardedRuntimeTree) return tree.waitForProof(timeoutMs);
    return this.sandboxOnlyTrees.has(tree) && this.options.macosSandboxFallback !== undefined
      ? this.options.macosSandboxFallback.waitForCompleteTreeExit(tree, timeoutMs)
      : nativeTree(tree).waitForProof(timeoutMs);
  }

  public reconcileTreeExit(tree: RuntimeProcessTree): Promise<boolean> {
    if (tree instanceof WindowsUnguardedRuntimeTree) return tree.reconcile();
    return this.sandboxOnlyTrees.has(tree) && this.options.macosSandboxFallback !== undefined
      ? this.options.macosSandboxFallback.reconcileTreeExit(tree)
      : nativeTree(tree).reconcileExit();
  }
}

interface PreparedNativeHelper {
  readonly copy: VerifiedHelperExecutionCopy | undefined;
  readonly beforeSpawn: () => void;
  readonly discard: () => void;
  readonly windowsSearchAccess?: Awaited<ReturnType<typeof inspectWindowsSearchPath>> | undefined;
}

function preparedNativeHelper(
  copy: VerifiedHelperExecutionCopy | undefined,
  runId: string,
  admission: RuntimeSpawnAdmission,
): PreparedNativeHelper {
  return {
    copy,
    beforeSpawn: (): void => {
      admission.signal.throwIfAborted();
      admission.beforeSpawn();
    },
    discard: onFirstCall((): void => {
      if (copy !== undefined) discardRuntimeHelperCopy(copy, runId);
    }),
  };
}

function recordSpawnedTree(
  options: ValidatedBackendOptions,
  runId: string,
  policy: RuntimeGatewayConfinement,
  grants: readonly WindowsFilesystemGrant[],
  paths: ValidatedLaunchPacketPaths,
  pathsOmitted: number,
): void {
  recordWindowsGatewayConfinementSpawned(
    options.activityLog,
    runId,
    policy,
    grants,
    paths.cwd,
    pathsOmitted,
  );
}

function assertPlannedWindowsLaunch(
  sandbox: PreparedRuntimeSandboxLaunch | undefined,
  request: RuntimeSupervisorLaunchRequest,
): void {
  if (
    sandbox?.attestation.backend !== "windows-wfp" ||
    sandbox.command !== request.executable ||
    sandbox.args.length !== request.args.length ||
    sandbox.args.some((arg, index) => arg !== request.args[index])
  )
    invalidRequest();
}

function spawnWindowsGateway(
  options: ValidatedBackendOptions,
  policy: RuntimeGatewayConfinement,
  request: RuntimeSupervisorLaunchRequest,
  paths: ValidatedLaunchPacketPaths,
  sandbox?: PreparedRuntimeSandboxLaunch,
  prepared?: PreparedNativeHelper,
): NativeRuntimeTree {
  assertPlannedWindowsLaunch(sandbox, request);
  // The Workbench reaches the relay only after the verified supervisor answered its probe.
  // Never downgrade to a plain launch just because a workspace is on another volume.
  if (options.windowsWorkspaceOnAnotherVolume) throw new WindowsWorkspaceVolumeUnsupported();
  const claim = options.claimWindowsGrants?.() ?? NO_GRANT_CLAIM;
  try {
    const tree = spawnClaimedWindowsGateway(options, policy, request, paths, claim, prepared);
    tree.onTreeExit(() => {
      claim.ended(false);
    });
    return tree;
  } catch (error) {
    claim.ended(false);
    throw error;
  }
}

function spawnClaimedWindowsGateway(
  options: ValidatedBackendOptions,
  policy: RuntimeGatewayConfinement,
  request: RuntimeSupervisorLaunchRequest,
  paths: ValidatedLaunchPacketPaths,
  claim: WindowsGrantClaim,
  prepared?: PreparedNativeHelper,
): NativeRuntimeTree {
  // #4068 (ADR-0043 D21): the verified supervisor confines the tree itself, as the signed-in user,
  // in an AppContainer without any network capability; its only way out is the supervisor's
  // per-run pipe to the gateway port the open names. No installed broker and no elevation.
  const { child, packet, grants, pathsOmitted } = launchWindowsRelaySupervisor(
    options,
    policy,
    request,
    paths,
    claim.grants,
    prepared,
  );
  const { recoveryHandle, runId } = request;
  const host = options.unguardedProcessHost ?? windowsUnguardedProcessHost(false, { runId });
  const observation = new WindowsJobObservation(child, host, { runId });
  const tree = new NativeRuntimeTree(recoveryHandle, child, "win32", {
    ...(options.spawnHelper === spawnNativeHelper ? { expectedWindowsLaunchBytes: 16 } : {}),
    launched: (): void => {
      observation.launched();
      claim.ended(true);
      if (options.spawnHelper === spawnNativeHelper)
        recordSpawnedTree(options, runId, policy, grants, paths, pathsOmitted);
    },
    observeJob: (deadlineAtMs): Promise<NativeJobObservation> =>
      checkObservedJob(options, runId, observation, deadlineAtMs),
    controlWriteFailed: observeControlFailure(options.activityLog, runId),
    reconcileJob: (remainingMs): Promise<NativeJobCheckResult> =>
      reconcileWindowsJob(options, runId, recoveryHandle, remainingMs),
    launchSweep: (sweep): void => {
      recordWindowsStaleGrantsSwept(options.activityLog, request.runId, sweep);
    },
    reaped: (rootExitCode): void => {
      recordWindowsTreeReaped(options.activityLog, request.runId, rootExitCode);
    },
  });
  child.controlInput.write(packet);
  if (options.spawnHelper !== spawnNativeHelper)
    recordSpawnedTree(options, request.runId, policy, grants, paths, pathsOmitted);
  return tree;
}

function recordWindowsStartupRefusal(
  sink: ServerLogSink,
  runId: string,
  reason: Exclude<WindowsLaunchVerdict, "identified" | "cancelled">,
): void {
  try {
    sink.write(
      activityLogEvent(
        RUNTIME_CONFINEMENT_FAILED_OPERATION,
        { level: "warn", errorKind: "unavailable", correlationId: runId },
        { launchPhase: "supervisor-start-proof", windowsStartupReason: reason },
      ),
    );
  } catch (error) {
    reportServerLogFailure(error, {
      op: RUNTIME_CONFINEMENT_FAILED_OPERATION.op,
      correlationId: runId,
      loss: "event-dropped",
    });
  }
}

function observeControlFailure(
  sink: ServerLogSink,
  runId: string,
): (error: unknown, durationMs: number) => void {
  return (error, durationMs): void => {
    try {
      recordReapStage(sink, {
        runId,
        stage: "control-write-failed",
        outcome: "failed",
        durationMs,
        error,
      });
    } catch (sinkError) {
      reportServerLogFailure(sinkError, {
        op: CODING_RUNTIME_REAP_STAGE_OPERATION.op,
        correlationId: runId,
        loss: "event-dropped",
      });
    }
  };
}

function verifierCreationRefused(error: unknown, check: { readonly dispatched: boolean }): boolean {
  if (check.dispatched) return windowsCreationUnavailable(error, "no-pid");
  return unavailableHelperPreparation(error) !== undefined;
}

function verifierTimedOut(
  log: ServerLogSink,
  runId: string,
  check: { readonly dispatched: boolean; readonly evidence: boolean },
): NativeJobCheckResult {
  const phase = check.dispatched ? "after-dispatch" : "before-dispatch";
  recordJobCheck(log, runId, "helper", false, phase);
  if (check.evidence) return false;
  return check.dispatched ? "expired-after-dispatch" : "expired-before-dispatch";
}

async function reconcileWindowsJob(
  options: ValidatedBackendOptions,
  runId: string,
  recoveryHandle: string,
  remainingMs: number,
): Promise<NativeJobCheckResult> {
  const deadlineAtMs = performance.now() + remainingMs;
  const check = { dispatched: false, evidence: false };
  let proven: boolean | "no-receipt" = false;
  try {
    const { helperPath, expectedHelperSha256, spawnHelper } = options;
    if (expectedHelperSha256 === undefined || !/^[0-9a-f]{32}$/u.test(recoveryHandle)) return false;
    // Custody, creation and the control receipt share one deadline on each permitted check.
    proven = await raceAbortDeadline(
      async ({ signal }) => {
        const copy = await prepareVerifiedHelperExecutionCopy(
          helperPath ?? invalidRequest(),
          expectedHelperSha256,
          {
            signal,
            correlationId: runId,
          },
        );
        return checkWindowsJobCopy(copy, spawnHelper, recoveryHandle, runId, {
          signal,
          onEvidence: () => {
            if (check.dispatched) check.evidence = true;
          },
          beforeSpawn: () => {
            if (performance.now() >= deadlineAtMs) throw new AbortDeadlineRaceError("timeout");
            check.dispatched = true;
          },
        });
      },
      { deadlineAtMs, nowMs: () => performance.now() },
    );
  } catch (error) {
    recordNativeConfinementFailure(options.activityLog, runId, error);
    if (error instanceof AbortDeadlineRaceError && error.reason === "timeout")
      return verifierTimedOut(options.activityLog, runId, check);
    if (verifierCreationRefused(error, check)) return "no-receipt";
  }
  if (proven === "no-receipt") return proven;
  recordJobCheck(options.activityLog, runId, "helper", proven);
  return proven;
}

async function checkWindowsJobCopy(
  copy: VerifiedHelperExecutionCopy,
  spawnHelper: NativeRuntimeHelperSpawn,
  recoveryHandle: string,
  runId: string,
  admission: RuntimeSpawnAdmission & { readonly onEvidence: () => void },
): Promise<boolean | "no-receipt"> {
  const prepared = preparedNativeHelper(copy, runId, admission);
  try {
    const args = ["--reconcile", recoveryHandle];
    const child = spawnHelperCopy(copy, spawnHelper, args, runId, prepared);
    return await confirmWindowsJobExit(child, admission.signal, admission.onEvidence);
  } catch (error) {
    if (error instanceof HelperNotCreated) throw await error.creationError;
    // A delayed outer deadline can supersede an error setting up an already-dispatched child.
    // Preserve the control failure so that it cannot turn into an empty reply.
    admission.onEvidence();
    throw error;
  }
}

async function checkObservedJob(
  options: ValidatedBackendOptions,
  runId: string,
  observation: WindowsJobObservation,
  deadlineAtMs: number,
): Promise<NativeJobObservation> {
  let proven: NativeJobObservation = false;
  let timeoutPhase: "process-table" | undefined;
  try {
    proven = await raceAbortDeadline(({ signal }) => observation.absent(signal), {
      deadlineAtMs,
      nowMs: () => performance.now(),
    });
  } catch (error) {
    recordNativeConfinementFailure(options.activityLog, runId, error);
    if (error instanceof AbortDeadlineRaceError && error.reason === "timeout")
      timeoutPhase = "process-table";
  }
  recordJobCheck(options.activityLog, runId, "process-table", proven, timeoutPhase);
  return proven;
}

function jobCheckOutcome(proven: NativeJobObservation): "root-only" | "proven" | "unproven" {
  if (proven === "root-only") return "root-only";
  return proven ? "proven" : "unproven";
}

function recordJobCheck(
  log: ServerLogSink,
  runId: string,
  proofSource: "helper" | "process-table",
  proven: NativeJobObservation,
  timeoutPhase?: "before-dispatch" | "after-dispatch" | "process-table",
): void {
  try {
    log.write(
      activityLogEvent(
        RUNTIME_WINDOWS_JOB_RECONCILED_OPERATION,
        { correlationId: runId },
        {
          proofSource,
          ...(timeoutPhase === undefined ? {} : { timeoutPhase }),
          outcome: jobCheckOutcome(proven),
        },
      ),
    );
  } catch (error) {
    reportServerLogFailure(error, {
      op: RUNTIME_WINDOWS_JOB_RECONCILED_OPERATION.op,
      correlationId: runId,
      loss: "event-dropped",
    });
  }
}

function launchWindowsRelaySupervisor(
  options: ValidatedBackendOptions,
  policy: RuntimeGatewayConfinement,
  request: RuntimeSupervisorLaunchRequest,
  paths: ValidatedLaunchPacketPaths,
  claimed: readonly WindowsFilesystemGrant[],
  prepared?: PreparedNativeHelper,
): {
  readonly child: NativeRuntimeHelperProcess;
  readonly packet: Buffer;
  readonly grants: readonly WindowsFilesystemGrant[];
  readonly pathsOmitted: number;
} {
  const pin = options.expectedHelperSha256 ?? invalidRequest();
  const copy =
    prepared === undefined
      ? verifiedHelperExecutionCopy(options.helperPath ?? invalidRequest(), pin, {
          correlationId: request.runId,
        })
      : (prepared.copy ?? invalidRequest());
  let launch: ReturnType<typeof encodeWindowsRelayLaunch>;
  try {
    // The AppContainer executes this copy as its first image. Only the tree SID gets read and
    // execute access, confined to the fresh directory that contains the verified executable.
    const grants = resolvedWindowsFilesystemGrants([
      ...options.windowsFilesystemGrants,
      ...validWindowsFilesystemGrants(claimed),
      { path: dirname(copy.path), access: "read", principal: "tree" },
    ]);
    const search = confinedWindowsSearchEnvironment(
      request.env,
      options.windowsSandboxPath ?? windowsSearchPath(request.env),
      grants,
      { sink: options.activityLog, runId: request.runId },
      prepared?.windowsSearchAccess,
    );
    launch = encodeWindowsRelayLaunch(request, paths, policy, grants, search);
  } catch (error) {
    if (prepared === undefined) discardRuntimeHelperCopy(copy, request.runId);
    throw error;
  }
  return {
    ...launch,
    child: spawnHelperCopy(
      copy,
      options.spawnHelper,
      ["--relay-supervised"],
      request.runId,
      prepared,
    ),
  };
}

function encodeWindowsRelayLaunch(
  request: RuntimeSupervisorLaunchRequest,
  paths: ValidatedLaunchPacketPaths,
  policy: RuntimeGatewayConfinement,
  grants: readonly WindowsFilesystemGrant[],
  search: ReturnType<typeof confinedWindowsSearchEnvironment>,
): {
  readonly packet: Buffer;
  readonly grants: readonly WindowsFilesystemGrant[];
  readonly pathsOmitted: number;
} {
  return {
    grants,
    pathsOmitted: search.omittedCount,
    packet: Buffer.concat([
      encodeLaunchPacket({ ...request, env: search.env }, paths),
      encodeWindowsGatewayGrants(grants),
      encodeWindowsGatewayOpen(policy, request.recoveryHandle),
    ]),
  };
}

function effectiveLaunchPacket(
  request: RuntimeSupervisorLaunchRequest,
  paths: ValidatedLaunchPacketPaths,
  sandbox: Pick<PreparedRuntimeSandboxLaunch, "command" | "args"> | undefined,
): Buffer {
  return sandbox === undefined
    ? encodeLaunchPacket(request, paths)
    : encodeLaunchPacket(
        { ...request, executable: sandbox.command, args: sandbox.args },
        { executable: sandbox.command, cwd: paths.cwd },
      );
}

const startedHelperProbe: HelperLaunchProbe = () => Promise.resolve("started");

// A test that injects its own helper spawn has no real helper to probe: its fake answers.
function helperLaunchProbe(options: NativeRuntimeProcessBackendOptions): HelperLaunchProbe {
  if (options.probeHelperLaunch !== undefined) return options.probeHelperLaunch;
  return options.spawnHelper === undefined ? probeWindowsHelperLaunch : startedHelperProbe;
}

// Only the server-generated Seatbelt profile can take this path. The original request and
// all policy bindings have already been validated; the native wire's limits still apply.
function exceedsNativeSeatbeltProfileCapacity(
  decision: ReturnType<typeof prepareRuntimeGatewayProcessSandbox>,
): boolean {
  const profile = decision.args[1];
  return (
    decision.command === "/usr/bin/sandbox-exec" &&
    decision.args[0] === "-p" &&
    profile !== undefined &&
    Buffer.byteLength(profile) > MAX_NATIVE_RUNTIME_ARGUMENT_BYTES
  );
}

function isMacosSeatbeltLaunch(sandbox: PreparedRuntimeSandboxLaunch): boolean {
  return (
    sandbox.command === "/usr/bin/sandbox-exec" &&
    sandbox.attestation.platform === "darwin" &&
    sandbox.attestation.backend === "seatbelt" &&
    sandbox.attestation.networkEnforced
  );
}

function validatedMacosFallback(
  options: NativeRuntimeProcessBackendOptions,
): RuntimeProcessBackend | undefined {
  const { identity, macosSandboxFallback: fallback } = options;
  return identity?.platform === "darwin" &&
    identity.backend === "macos-endpoint-security" &&
    fallback?.identity.platform === "darwin" &&
    fallback.identity.arch === identity.arch &&
    fallback.identity.backend === "macos-app-sandbox"
    ? fallback
    : undefined;
}

function checkedSupervisorSource(
  options: NativeRuntimeProcessBackendOptions,
): Pick<ValidatedBackendOptions, "helperPath" | "windowsSupervisorUnavailable"> {
  const windowsRelay = windowsRelayConfigured(options);
  const { helperPath, windowsSupervisorUnavailable } = options;
  if (windowsSupervisorUnavailable !== undefined) {
    if (!windowsRelay || helperPath !== undefined || options.expectedHelperSha256 !== undefined)
      return invalidRequest();
    return { helperPath: undefined, windowsSupervisorUnavailable };
  }
  if (helperPath === undefined) return invalidRequest();
  if (windowsRelay && options.expectedHelperSha256 !== undefined)
    return pinnedWindowsSource(helperPath);
  return { helperPath: safeRealFile(helperPath) };
}

function windowsRelayConfigured(options: NativeRuntimeProcessBackendOptions): boolean {
  return (
    options.useWindowsRelayConfinement === true &&
    (options.identity?.platform ?? "win32") === "win32" &&
    options.gatewayConfinement !== undefined
  );
}

function pinnedWindowsSource(
  helperPath: string,
): Pick<ValidatedBackendOptions, "helperPath" | "windowsSupervisorUnavailable"> {
  try {
    lstatSync(helperPath);
  } catch (error) {
    const unavailable = unavailableHelperReason(error);
    if (unavailable) return { helperPath: undefined, windowsSupervisorUnavailable: unavailable };
    throw error;
  }
  return { helperPath: safeRealFile(helperPath) };
}

async function prepareWindowsSupervisor(
  options: ValidatedBackendOptions,
  signal: AbortSignal,
  correlationId: string,
): Promise<
  | { copy: VerifiedHelperExecutionCopy | undefined }
  | { unavailable: WindowsSupervisorAbsence | "probe-waiting" }
> {
  signal.throwIfAborted();
  const { helperPath, expectedHelperSha256, windowsSupervisorUnavailable } = options;
  if (windowsSupervisorUnavailable) return { unavailable: windowsSupervisorUnavailable };
  if (!expectedHelperSha256) return { copy: undefined };
  const startedAt = Date.now();
  try {
    const copy = await prepareVerifiedHelperExecutionCopy(
      helperPath ?? invalidRequest(),
      expectedHelperSha256,
      { signal, correlationId },
    );
    recordLaunchPhase(options.activityLog, correlationId, "supervisor-preparation", startedAt);
    return { copy };
  } catch (error) {
    signal.throwIfAborted();
    const unavailable = unavailableHelperPreparation(error);
    if (!unavailable || !supportsWindowsRelayConfinement(options) || !options.gatewayConfinement)
      throw error;
    return { unavailable };
  }
}

function validateBackendOptions(
  options: NativeRuntimeProcessBackendOptions,
): ValidatedBackendOptions {
  const helper = checkedSupervisorSource(options);
  const expectedHelperSha256 = validExpectedHelperSha256(options.expectedHelperSha256);
  const workspaceRoot = safeRealDirectory(options.workspaceRoot);
  if (options.runtimeRoots.length === 0 || options.runtimeRoots.length > 8) {
    throw new Error("native-runtime-config-invalid");
  }
  const runtimeRoots = options.runtimeRoots.map(safeRealDirectory);
  const gatewayConfinement = validGatewayConfinement(options.gatewayConfinement);
  return {
    ...helper,
    useWindowsRelayConfinement: options.useWindowsRelayConfinement === true,
    ...(expectedHelperSha256 === undefined ? {} : { expectedHelperSha256 }),
    workspaceRoot,
    runtimeRoots,
    windowsFilesystemGrants: validWindowsFilesystemGrants(options.windowsFilesystemGrants),
    claimWindowsGrants: options.claimWindowsGrants,
    windowsSandboxPath: options.windowsSandboxPath,
    probeWindowsSearchPathAccess: options.probeWindowsSearchPathAccess,
    windowsWorkspaceOnAnotherVolume: options.windowsWorkspaceOnAnotherVolume === true,
    identity:
      options.identity ??
      Object.freeze({
        platform: "win32" as const,
        arch: "x64" as const,
        backend: "windows-job-object" as const,
      }),
    spawnHelper: options.spawnHelper ?? spawnNativeHelper,
    activityLog: options.activityLog ?? processServerLogSink(),
    probeAvailability: options.probeAvailability ?? probeBackends,
    resolveGitExecutable: options.resolveGitExecutable ?? resolveDarwinGitExecutable,
    probeHelperLaunch: helperLaunchProbe(options),
    unguardedProcessHost: options.unguardedProcessHost,
    macosSandboxFallback: validatedMacosFallback(options),
    ...(gatewayConfinement === undefined ? {} : { gatewayConfinement }),
  };
}

/**
 * Write access only ever goes to the tree's own SID, and a capability names one directory's
 * identity and grants read only (#4068). The directories may not exist yet: a run's private state is
 * created after its backend, so each path resolves to its real directory at spawn.
 */
function validWindowsFilesystemGrants(
  grants: readonly WindowsFilesystemGrant[] = [],
): readonly WindowsFilesystemGrant[] {
  if (grants.length > WINDOWS_FILESYSTEM_GRANTS_MAX || !grants.every(validWindowsFilesystemGrant))
    throw new Error("native-runtime-config-invalid");
  return Object.freeze([...grants]);
}

// The options arrive from the caller as data, so each grant's shape is checked as a closed pair.
const WINDOWS_GRANT_SHAPES: ReadonlySet<string> = new Set([
  "tree:read",
  "tree:modify",
  "capability:read",
]);

function validWindowsFilesystemGrant(grant: WindowsFilesystemGrant): boolean {
  if (!isAbsolute(grant.path) || !WINDOWS_GRANT_SHAPES.has(`${grant.principal}:${grant.access}`))
    return false;
  return grant.principal === "tree" || validWindowsGrantCapability(grant.capability);
}

function resolvedWindowsFilesystemGrants(
  grants: readonly WindowsFilesystemGrant[],
): readonly WindowsFilesystemGrant[] {
  return grants.map((grant) => ({ ...grant, path: safeRealDirectory(grant.path) }));
}

async function reportWindowsStartFailure(
  sink: ServerLogSink,
  runId: string,
  error: unknown,
): Promise<never> {
  const runtimeFailure = error instanceof WindowsRuntimeCreationFailure;
  const original = runtimeFailure ? error.cause : error;
  const cause = original instanceof HelperNotCreated ? await original.creationError : original;
  if (nativeConfinementErrorKind(cause) === "cancelled") throw cause;
  recordNativeConfinementFailure(sink, runId, cause, runtimeFailure);
  // Windows can refuse OpenCode itself even when no helper is required. The OS result
  // identifies the failed creation, never which application control rule was active.
  const evidence = original instanceof HelperNotCreated ? "no-pid" : "spawn-call";
  if (runtimeFailure && windowsCreationUnavailable(cause, evidence))
    throw new WindowsRuntimeStartRefused();
  throw cause;
}

function windowsRuntimeSpawnReason(
  error: unknown,
): "missing" | "access-denied" | "resources-exhausted" | "unknown" | "other" {
  if (windowsHostResourcesExhausted(error)) return "resources-exhausted";
  switch (error instanceof Error && "code" in error ? error.code : undefined) {
    case "ENOENT":
      return "missing";
    case "EPERM":
    case "EACCES":
      return "access-denied";
    case "UNKNOWN":
      return "unknown";
    default:
      return "other";
  }
}

/**
 * Body-free evidence for the closed native-lane gateway-confinement refusal (ADR-0043 D14, #2951):
 * the macOS dev-lane path already records `runtime.confinement.failed` for the same class of
 * refusal (`devLaneRuntimeProcessBackend.ts`'s `recordConfinementFailure`); this backend must not
 * fail silently just because its refusal is synchronous and pre-spawn. Same op, same shape, same
 * correlation id — a support bundle reconstructs either lane's refusal identically.
 */
// The launch's own error is what the caller sees: a sink that throws here reports its loss on the
// body-free stderr channel and never replaces that error.
function recordNativeConfinementFailure(
  sink: ServerLogSink,
  runId: string,
  error: unknown,
  runtimeFailure = false,
): void {
  try {
    sink.write(
      activityLogEvent(
        RUNTIME_CONFINEMENT_FAILED_OPERATION,
        {
          level: "error",
          correlationId: runId,
          errorKind: runtimeFailure ? "unavailable" : nativeConfinementErrorKind(error),
        },
        {
          ...(runtimeFailure
            ? {
                launchPhase: "process-spawn" as const,
                windowsRuntimeSpawn: windowsRuntimeSpawnReason(error),
              }
            : {}),
          ...(error instanceof WindowsWorkspaceVolumeUnsupported
            ? { launchPhase: "workspace-path" as const }
            : {}),
          frames: keikoStackFrames(error),
          causeChain: causeChain(error),
        },
      ),
    );
  } catch (sinkError) {
    reportServerLogFailure(sinkError, {
      op: RUNTIME_CONFINEMENT_FAILED_OPERATION.op,
      correlationId: runId,
      loss: "event-dropped",
    });
  }
}

function nativeConfinementErrorKind(error: unknown): ActivityLogErrorKind {
  if (!(error instanceof Error)) return "internal";
  if (error instanceof AbortDeadlineRaceError)
    return error.reason === "timeout" ? "timeout" : "cancelled";
  if (
    error instanceof WindowsWorkspaceVolumeUnsupported ||
    error.message === "runtime-gateway-confinement-drift"
  )
    return "conflict";
  if (error.message === GATEWAY_UNSUPPORTED_ON_HOST_REASON) return "unavailable";
  return error instanceof TypeError ? "validation-failed" : "internal";
}

/**
 * Legacy process-supervision callers without a gateway policy remain observable. Production
 * OpenCode always supplies its policy; an unsupported native network boundary refuses before
 * reaching this line and emits runtime.confinement.failed instead (ADR-0043 D14, #2951).
 */
function recordNativeConfinementUnavailable(
  sink: ServerLogSink,
  runId: string,
  identity: NativeRuntimeProcessBackend["identity"],
): void {
  sink.write(
    activityLogEvent(
      RUNTIME_CONFINEMENT_UNAVAILABLE_OPERATION,
      { level: "info", correlationId: runId },
      { platform: identity.platform, arch: identity.arch, backend: identity.backend },
    ),
  );
}

function validGatewayConfinement(
  value: RuntimeGatewayConfinement | undefined,
): RuntimeGatewayConfinement | undefined {
  if (value === undefined) return undefined;
  const closed = copyRuntimeGatewayConfinement(value);
  if (closed === undefined) throw new Error("native-runtime-config-invalid");
  return closed;
}

/**
 * Fails a gateway-confined launch closed rather than spawning it unconfined (ADR-0043 D14, ADR-0140
 * D6, #2951). The reason text is imported from keiko-sandbox, not restated, so this backend reports
 * the identical "unsupported-on-this-host" refusal `planIsolatedRun` would produce for the same
 * unsupported host instead of a second, independently-worded string.
 */
function assertNativeGatewaySupported(
  policy: RuntimeGatewayConfinement | undefined,
  request: RuntimeSupervisorLaunchRequest,
  options: ValidatedBackendOptions,
): void {
  if (policy === undefined) return;
  if (policy.runId !== request.runId || policy.treeBindingId !== request.treeBindingId) {
    throw new Error("runtime-gateway-confinement-drift");
  }
  if (options.identity.platform === "darwin") return;
  if (
    !supportsWindowsRelayConfinement(options) ||
    !windowsRelayEnforces(policy) ||
    request.egressPolicy.kind !== "loopback-only" ||
    policy.envelopeDigest !== request.authorityEnvelopeDigest
  )
    throw new Error(GATEWAY_UNSUPPORTED_ON_HOST_REASON);
}

/** The relay reaches the gateway only, and the grants, not the policy, name what a tree may touch. */
function windowsRelayEnforces(policy: RuntimeGatewayConfinement): boolean {
  if (policy.filesystem !== undefined) return false;
  return policy.profile === "keiko-gateway" || policy.egress === "loopback-only";
}

function supportsWindowsRelayConfinement(options: ValidatedBackendOptions): boolean {
  return (
    options.useWindowsRelayConfinement &&
    options.identity.platform === "win32" &&
    options.identity.backend === "windows-job-object" &&
    options.identity.arch === "x64" &&
    (options.expectedHelperSha256 !== undefined ||
      options.windowsSupervisorUnavailable !== undefined)
  );
}

function prepareNativeGatewayLaunch(
  options: ValidatedBackendOptions,
  request: RuntimeSupervisorLaunchRequest,
  paths: { readonly executable: string; readonly cwd: string },
):
  | {
      readonly decision: ReturnType<typeof prepareRuntimeGatewayProcessSandbox>;
      readonly policy: RuntimeGatewayConfinement;
      readonly git: AttestedDarwinGitExecutable | undefined;
    }
  | undefined {
  if (options.gatewayConfinement === undefined || options.identity.platform !== "darwin")
    return undefined;
  try {
    const git = runtimeProfileAttestsGit(options.gatewayConfinement.profile)
      ? options.resolveGitExecutable()
      : undefined;
    const decision = prepareRuntimeGatewayProcessSandbox({
      request,
      executable: paths.executable,
      cwd: paths.cwd,
      runtimeRoots: options.runtimeRoots,
      policy: options.gatewayConfinement,
      gitExecutable: git,
      availability: options.probeAvailability(),
      platform: "darwin",
    });
    return { decision, policy: options.gatewayConfinement, git };
  } catch (error) {
    recordNativeConfinementFailure(options.activityLog, request.runId, error);
    throw error;
  }
}

function validExpectedHelperSha256(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error("native-runtime-config-invalid");
  return value;
}

export interface VerifiedHelperExecutionCopy {
  readonly path: string;
  readonly source: HelperProbeSource;
  /**
   * Removes the private copy. Windows keeps an exited program's file open for a short while (the
   * image mapping, a virus scanner), so a transient refusal is retried within a bound; the promise
   * rejects only when the copy is still there after that, a persistent failure.
   */
  cleanup(): Promise<void>;
}

// Refusals that mean "still held for now" on Windows (and a busy filesystem), never "forbidden".
const TRANSIENT_REMOVAL_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "EBUSY",
  "EACCES",
  "ENOTEMPTY",
]);
// One bounded, increasing wait per retry: about 1.5 s in all before a refusal counts as persistent.
const HELPER_COPY_REMOVAL_DELAYS_MS: readonly number[] = [50, 100, 200, 400, 800];

export interface HelperCopyRemovalDeps {
  readonly remove?: (directory: string) => Promise<void>;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

function transientRemovalFailure(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" && TRANSIENT_REMOVAL_CODES.has(code);
}

function removeDirectory(directory: string): Promise<void> {
  return rm(directory, { recursive: true, force: true });
}

function sleepMilliseconds(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/** Removes a private helper copy, retrying a transient Windows refusal within a fixed bound. */
export async function removeHelperCopyDirectory(
  directory: string,
  deps: HelperCopyRemovalDeps = {},
): Promise<void> {
  const remove = deps.remove ?? removeDirectory;
  const sleep = deps.sleep ?? sleepMilliseconds;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await remove(directory);
      return;
    } catch (error) {
      const delay = HELPER_COPY_REMOVAL_DELAYS_MS[attempt];
      if (delay === undefined || !transientRemovalFailure(error)) throw error;
      await sleep(delay); // NOSONAR typescript:S9382 -- each retry waits for the previous removal attempt to fail.
    }
  }
}

/**
 * Removes a helper copy and never rejects: a copy that is still there after the bounded retries is
 * a real failure and leaves the one body-free diagnostic it always left. A recovered refusal leaves
 * nothing, so a routine Windows file hold no longer prints a diagnostic in front of the CLI's answer.
 */
export function discardVerifiedHelperCopy(
  copy: VerifiedHelperExecutionCopy,
  failure: {
    readonly operation: string;
    readonly source: string;
    /** The run that owns the helper; a status read outside a run has none and gets its own id. */
    readonly correlationId?: string | undefined;
  },
): Promise<void> {
  return releaseAfterWindowsProbe(copy.path, () => cleanupWithDiagnostic(copy, failure));
}

function cleanupWithDiagnostic(
  copy: VerifiedHelperExecutionCopy,
  failure: {
    readonly operation: string;
    readonly source: string;
    readonly correlationId?: string | undefined;
  },
): Promise<void> {
  return copy.cleanup().catch((error: unknown) => {
    emitServerDiagnostic(
      undefined,
      serverDiagnosticFromError({
        correlationId: failure.correlationId ?? randomUUID(),
        operation: failure.operation,
        source: failure.source,
        error,
        redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      }),
    );
  });
}

const NATIVE_HELPER_COPY_CLEANUP_FAILURE = {
  operation: "coding.runtime.native-helper.cleanup",
  source: "coding.runtime.native-helper",
} as const;

/**
 * Runs an action on its first call only. A helper reports its end through its exit, its error or
 * both; whatever follows that end must happen once.
 */
export function onFirstCall<Args extends readonly unknown[]>(
  action: (...args: Args) => void,
): (...args: Args) => void {
  let called = false;
  return (...args): void => {
    if (called) return;
    called = true;
    action(...args);
  };
}

function spawnVerifiedHelper(
  helperPath: string,
  expectedHelperSha256: string | undefined,
  spawnHelper: NativeRuntimeHelperSpawn,
  args: readonly string[],
  runId: string,
): NativeRuntimeHelperProcess {
  if (expectedHelperSha256 === undefined)
    return spawnHelper(helperPath, args, nativeSpawnOptions(helperPath));
  const executionCopy = verifiedHelperExecutionCopy(helperPath, expectedHelperSha256, {
    correlationId: runId,
  });
  return spawnHelperCopy(executionCopy, spawnHelper, args, runId);
}

function discardRuntimeHelperCopy(executionCopy: VerifiedHelperExecutionCopy, runId: string): void {
  void discardVerifiedHelperCopy(executionCopy, {
    ...NATIVE_HELPER_COPY_CLEANUP_FAILURE,
    correlationId: runId,
  });
}

function spawnHelperCopy(
  executionCopy: VerifiedHelperExecutionCopy,
  spawnHelper: NativeRuntimeHelperSpawn,
  args: readonly string[],
  runId: string,
  prepared?: PreparedNativeHelper,
): NativeRuntimeHelperProcess {
  // One removal, also when exit and error both fire: two would race on the same folder, and a
  // copy that stays would be recorded twice. A copy that stays is recorded under the run's id.
  const discard =
    prepared?.discard ??
    onFirstCall((): void => {
      discardRuntimeHelperCopy(executionCopy, runId);
    });
  try {
    const options = nativeSpawnOptions(executionCopy.path);
    prepared?.beforeSpawn();
    const recordChild = lendTempDirectories([dirname(executionCopy.path)]);
    const child = spawnHelper(executionCopy.path, args, options);
    recordChild(child.pid);
    child.onExit(discard);
    child.onError(discard);
    return child;
  } catch (error) {
    discard();
    throw error;
  }
}

function nativeSpawnOptions(helperPath: string): NativeRuntimeHelperSpawnOptions {
  return { cwd: dirname(helperPath), env: {}, shell: false, windowsHide: true };
}

// The helper bytes whose digest was already verified, keyed by file identity. Every launch still
// executes a fresh private copy written from verified bytes; the cache only spares re-reading and
// re-hashing a binary that did not change. `ctimeMs` moves on every write and cannot be set by an
// unprivileged process, so a replaced file is always read and verified again.
interface VerifiedHelperBytes {
  readonly path: string;
  readonly sha256: string;
  readonly signature: string;
  readonly bytes: Buffer;
}
const MAX_CACHED_HELPER_BYTES = 64 * 1024 * 1024;
let verifiedHelperBytes: VerifiedHelperBytes | undefined;

function helperSignature(path: string): string {
  return helperStatSignature(statSync(path, { bigint: true }));
}

function helperStatSignature(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(":");
}

function verifiedHelperContent(
  helperPath: string,
  expectedHelperSha256: string,
): VerifiedHelperBytes {
  const signature = helperSignature(helperPath);
  const cached = verifiedHelperBytes;
  if (
    cached?.path === helperPath &&
    cached.sha256 === expectedHelperSha256 &&
    cached.signature === signature
  ) {
    return cached;
  }
  const bytes = readFileSync(helperPath);
  if (signature !== helperSignature(helperPath)) return invalidRequest();
  return cacheVerifiedHelperContent(helperPath, expectedHelperSha256, signature, bytes);
}

function cacheVerifiedHelperContent(
  helperPath: string,
  expectedHelperSha256: string,
  signature: string,
  bytes: Buffer,
): VerifiedHelperBytes {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expectedHelperSha256) throw new Error("native-runtime-helper-digest-mismatch");
  const content = { path: helperPath, sha256: expectedHelperSha256, signature, bytes };
  verifiedHelperBytes = bytes.length <= MAX_CACHED_HELPER_BYTES ? content : undefined;
  return content;
}

interface HelperExecutionCopyOptions extends HelperCopyRemovalDeps {
  readonly correlationId?: string | undefined;
}

interface AsyncHelperExecutionCopyOptions extends HelperExecutionCopyOptions {
  readonly signal: AbortSignal;
  readonly maxSourceBytes?: number;
}

async function readVerifiedHelperSource(
  path: string,
  expectedSha256: string,
  { signal, maxSourceBytes = MAX_CACHED_HELPER_BYTES }: AsyncHelperExecutionCopyOptions,
): Promise<VerifiedHelperBytes> {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n) return invalidRequest();
  signal.throwIfAborted();
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino
    )
      return invalidRequest();
    if (opened.size > BigInt(maxSourceBytes)) return invalidRequest();
    const signature = helperStatSignature(opened);
    const bytes = await readBoundedHelperBytes(handle, Number(opened.size), signal);
    if (signature !== helperStatSignature(await handle.stat({ bigint: true })))
      return invalidRequest();
    return cacheVerifiedHelperContent(path, expectedSha256, signature, bytes);
  } finally {
    await handle.close();
  }
}

async function readBoundedHelperBytes(
  handle: FileHandle,
  size: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const bytes = Buffer.alloc(size + 1);
  let offset = 0;
  while (offset < bytes.length) {
    signal.throwIfAborted();
    const read = await handle.read(bytes, offset, bytes.length - offset, offset);
    if (read.bytesRead === 0) break;
    offset += read.bytesRead;
  }
  if (offset !== size) return invalidRequest();
  return bytes.subarray(0, size);
}

interface HelperCopyDirectory {
  readonly path: string;
  readonly identity: BigIntStats;
}

function ownedHelperCopyDirectoryExists(directory: HelperCopyDirectory): boolean {
  const stat = lstatSync(directory.path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (
    !stat.isDirectory() ||
    stat.dev !== directory.identity.dev ||
    stat.ino !== directory.identity.ino
  ) {
    throw Object.assign(new Error("native-runtime-helper-copy-directory-replaced"), {
      code: "native-helper-copy-directory-replaced",
    });
  }
  return true;
}

function removeOwnedHelperCopyDirectory(
  directory: HelperCopyDirectory,
  options: HelperCopyRemovalDeps,
): Promise<void> {
  const remove = options.remove ?? removeDirectory;
  return removeHelperCopyDirectory(directory.path, {
    ...options,
    remove: async (path): Promise<void> => {
      if (ownedHelperCopyDirectoryExists(directory)) await remove(path);
    },
  });
}

function discardUnpublishedHelperCopy(
  directory: HelperCopyDirectory,
  copy: VerifiedHelperExecutionCopy,
  correlationId: string | undefined,
): void {
  try {
    if (ownedHelperCopyDirectoryExists(directory))
      rmSync(directory.path, { recursive: true, force: true });
  } catch (error) {
    // Keep the preparation refusal primary. The normal bounded cleanup also checks the identity.
    if (transientRemovalFailure(error)) {
      void discardVerifiedHelperCopy(copy, {
        ...NATIVE_HELPER_COPY_CLEANUP_FAILURE,
        correlationId,
      });
      return;
    }
    emitServerDiagnostic(
      undefined,
      serverDiagnosticFromError({
        ...NATIVE_HELPER_COPY_CLEANUP_FAILURE,
        correlationId: correlationId ?? randomUUID(),
        error,
        redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      }),
    );
  }
}

function writeWindowsHelperCopy(
  custody: WindowsHelperCopyCustody,
  directory: HelperCopyDirectory,
  path: string,
  bytes: Buffer,
): void {
  custody.protect(directory);
  const fd = openSync(path, "wx", 0o700);
  try {
    writeFileSync(fd, bytes);
    custody.attest(directory, path, fstatSync(fd, { bigint: true }));
  } finally {
    closeSync(fd);
  }
}

async function writeWindowsHelperCopyAsync(
  custody: WindowsHelperCopyCustody<Promise<void>>,
  directory: HelperCopyDirectory,
  path: string,
  bytes: Buffer,
  signal: AbortSignal,
): Promise<void> {
  await custody.protect(directory);
  signal.throwIfAborted();
  const handle = await open(path, "wx", 0o700);
  try {
    await handle.writeFile(bytes, { signal });
    signal.throwIfAborted();
    await custody.attest(directory, path, await handle.stat({ bigint: true }));
  } finally {
    await handle.close();
  }
}

function identifyNewHelperDirectory(path: string): HelperCopyDirectory {
  try {
    return { path, identity: lstatSync(path, { bigint: true }) };
  } catch (error) {
    rmdirSync(path);
    throw error;
  }
}

function allocateHelperCopy(
  root: string,
  content: VerifiedHelperBytes,
  options: HelperExecutionCopyOptions,
): {
  readonly directory: HelperCopyDirectory;
  readonly copy: VerifiedHelperExecutionCopy;
} {
  const path = makeTempDirectory("keiko-native-runtime-", root);
  const directory = identifyNewHelperDirectory(path);
  let removal: Promise<void> | undefined;
  return {
    directory,
    copy: {
      path: join(path, basename(content.path)),
      source: { path: content.path, identity: content.sha256 + ":" + content.signature },
      cleanup: (): Promise<void> =>
        (removal ??= removeOwnedHelperCopyDirectory(directory, options)),
    },
  };
}

/** A private copy of the helper written from bytes whose SHA-256 matches `expectedHelperSha256`. */
export function verifiedHelperExecutionCopy(
  helperPath: string,
  expectedHelperSha256: string,
  options: HelperExecutionCopyOptions = {},
): VerifiedHelperExecutionCopy {
  const content = verifiedHelperContent(helperPath, expectedHelperSha256);
  const custody =
    process.platform === "win32" ? windowsHelperCopyCustody(options.correlationId) : undefined;
  const { directory, copy } = allocateHelperCopy(custody?.root ?? tmpdir(), content, options);
  try {
    if (custody === undefined) writeFileSync(copy.path, content.bytes, { flag: "wx", mode: 0o700 });
    else writeWindowsHelperCopy(custody, directory, copy.path, content.bytes);
    return copy;
  } catch (error) {
    discardUnpublishedHelperCopy(directory, copy, options.correlationId);
    throw error;
  }
}

/** Waits for Windows custody inside the launcher's existing startup budget. */
export async function prepareVerifiedHelperExecutionCopy(
  helperPath: string,
  expectedHelperSha256: string,
  options: AsyncHelperExecutionCopyOptions,
): Promise<VerifiedHelperExecutionCopy> {
  const { correlationId, signal } = options;
  signal.throwIfAborted();
  if (process.platform !== "win32") {
    return verifiedHelperExecutionCopy(helperPath, expectedHelperSha256, options);
  }
  const content = await readVerifiedHelperSource(helperPath, expectedHelperSha256, options);
  const custody = await prepareWindowsHelperCopyCustody(signal, correlationId);
  signal.throwIfAborted();
  const { directory, copy } = allocateHelperCopy(custody.root, content, options);
  try {
    await writeWindowsHelperCopyAsync(custody, directory, copy.path, content.bytes, signal);
    signal.throwIfAborted();
    return copy;
  } catch (error) {
    await discardVerifiedHelperCopy(copy, { ...NATIVE_HELPER_COPY_CLEANUP_FAILURE, correlationId });
    throw error;
  }
}

function createHelperChild(
  helperPath: string,
  args: readonly string[],
  options: NativeRuntimeHelperSpawnOptions,
): ReturnType<typeof spawn> {
  try {
    const child = spawn(helperPath, args, {
      ...options,
      detached: false,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
    });
    requireCreatedChild(child);
    return child;
  } catch (error) {
    if (windowsCreationUnavailable(error, "no-pid"))
      throw new HelperNotCreated(Promise.resolve(error));
    throw error;
  }
}

function spawnNativeHelper(
  helperPath: string,
  args: readonly string[],
  options: NativeRuntimeHelperSpawnOptions,
): NativeRuntimeHelperProcess {
  const child = createHelperChild(helperPath, args, options);
  const [stdin, stdout, stderr, controlInput, controlOutput] = child.stdio;
  if (
    !(stdin instanceof Writable) ||
    !(stdout instanceof Readable) ||
    !(stderr instanceof Readable) ||
    !(controlInput instanceof Writable) ||
    !(controlOutput instanceof Readable)
  ) {
    throw new TypeError("native-runtime-helper-pipes-unavailable");
  }
  return {
    stdin,
    stdout,
    stderr,
    controlInput,
    controlOutput,
    stopHelper: (): void => {
      child.kill("SIGKILL");
    },
    pid: child.pid,
    failedToStart: child.pid === undefined,
    onExit: (listener): void => {
      child.once("exit", listener);
    },
    onError: (listener): void => {
      child.once("error", listener);
    },
  };
}

function nativeTree(tree: RuntimeProcessTree): NativeRuntimeTree {
  if (!(tree instanceof NativeRuntimeTree)) throw new Error("native-runtime-tree-not-owned");
  return tree;
}
