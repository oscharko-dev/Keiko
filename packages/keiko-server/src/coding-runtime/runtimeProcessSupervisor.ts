import type { InterruptedWindowsRoot } from "./windowsRuntimeReconciliation.js";
import {
  windowsProcessObservation,
  type RuntimeSandboxObservation,
} from "./runtimeSandboxObservation.js";
import type { Readable, Writable } from "node:stream";
import type {
  LongLivedRuntimeArchitecture,
  LongLivedRuntimeBackend,
  LongLivedRuntimePlatform,
  LongLivedRuntimeQualification,
} from "@oscharko-dev/keiko-contracts/runtime/runtime-qualification";
import {
  CLOSED_RUNTIME_LAUNCH_PROFILE,
  planLongLivedRuntimeSandbox,
  probeBackends,
  qualifyLongLivedRuntime,
  verifyLongLivedRuntimeSandboxAttestation,
  type ClosedRuntimeLaunchProfile,
  type LongLivedRuntimeEgressPolicy,
  type LongLivedRuntimeSandboxAttestation,
  type LongLivedRuntimeSandboxDecision,
  type LongLivedRuntimeSandboxRequest,
} from "@oscharko-dev/keiko-sandbox";
import type {
  CodingWorkbenchModelSource,
  CodingWorkbenchRuntimeSource,
} from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { causeChain, keikoStackFrames, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import { UnguardedChoiceRequiredError } from "./unguardedRunChoice.js";
import { RUNTIME_CONFINEMENT_FAILED_OPERATION } from "./codingRuntimeActivityOperations.js";

export type RuntimeConfinementPlatform = LongLivedRuntimePlatform;
export type RuntimeConfinementArchitecture = LongLivedRuntimeArchitecture;
export type RuntimeConfinementBackend = LongLivedRuntimeBackend;
export type RuntimeQualificationIdentity = LongLivedRuntimeQualification;
export type RuntimeLaunchProfile = ClosedRuntimeLaunchProfile;
export { CLOSED_RUNTIME_LAUNCH_PROFILE };

/** Server-private process ownership; it grants no tool or workspace authority. */
export type RuntimeParentLifetime = "stdin-eof";

export interface RuntimeSupervisorLaunchRequest {
  readonly runId: string;
  readonly recoveryHandle: string;
  readonly treeBindingId: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly qualification: RuntimeQualificationIdentity;
  readonly launchProfile: RuntimeLaunchProfile;
  readonly runtimeSource: CodingWorkbenchRuntimeSource;
  readonly modelSource: CodingWorkbenchModelSource;
  readonly authorityEnvelopeDigest: string;
  readonly egressPolicy: LongLivedRuntimeEgressPolicy;
  readonly parentLifetime?: RuntimeParentLifetime | undefined;
}

export interface PreparedRuntimeSandboxLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly attestation: LongLivedRuntimeSandboxAttestation;
}

export type NativeRuntimeResourceLimitReason =
  "native-memory-bound" | "native-process-bound" | "native-resource-monitor-unavailable";

export function isNativeRuntimeResourceLimitReason(
  value: string,
): value is NativeRuntimeResourceLimitReason {
  return (
    value === "native-memory-bound" ||
    value === "native-process-bound" ||
    value === "native-resource-monitor-unavailable"
  );
}

export interface RuntimeProcessTree {
  /** Direct child owned by the backend. Never sourced from tool output or runtime history. */
  readonly verificationPid?: number | undefined;
  readonly treeId: string;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Present only for duplex runtimes such as the Codex app-server transport. */
  readonly stdin?: Writable | undefined;
  onTreeExit(callback: (code: number | null) => void): void;
  /** Retain the tree for recovery until its first Windows supervisor has been accounted for. */
  windowsStartupUnconfirmed?(): boolean;
  /** After control drain, distinguish the runtime outcome from its supervisor's exit. */
  runtimeExitCode?(observed: number | null): number | null;
  /** A closed reason the backend gave for ending the tree before it ran, when it gave one. */
  failureReason?(): string | undefined;
  /** #4931: present when the tree runs without the platform's process guard (ADR-0043 D21). */
  isolation?(): "process-guard-unavailable";
  /** A resource failure reported through the supervisor's private control path. */
  resourceLimitReason?(): NativeRuntimeResourceLimitReason | undefined;
}

export type RuntimeTreeSignal = "force" | "graceful";

/** Server-owned permission to finish preparation and spawn, checked in the last synchronous step. */
export interface RuntimeSpawnAdmission {
  readonly onWindowsRoot?: ((root: InterruptedWindowsRoot) => void) | undefined;
  readonly signal: AbortSignal;
  readonly beforeSpawn: () => void;
}

export interface RuntimeProcessBackend {
  readonly identity: Pick<RuntimeQualificationIdentity, "platform" | "arch" | "backend">;
  readonly supportsStdinLifetime?: true | undefined;
  spawnOwnedTree(
    request: RuntimeSupervisorLaunchRequest,
    sandbox?: PreparedRuntimeSandboxLaunch,
  ): RuntimeProcessTree;
  spawnOwnedTreeAsync?(
    request: RuntimeSupervisorLaunchRequest,
    sandbox: PreparedRuntimeSandboxLaunch,
    admission: RuntimeSpawnAdmission,
  ): Promise<RuntimeProcessTree>;
  processGuardUnavailable?(tree: RuntimeProcessTree): boolean;
  rootExitWithoutTable?(tree: RuntimeProcessTree): boolean;
  supervisorExitOnly?(tree: RuntimeProcessTree): boolean;
  signalTree(tree: RuntimeProcessTree, signal: RuntimeTreeSignal): void;
  waitForCompleteTreeExit(tree: RuntimeProcessTree, timeoutMs: number): Promise<boolean>;
  reconcileTreeExit(tree: RuntimeProcessTree): Promise<boolean>;
}

export type RuntimeSupervisorPreflightResult =
  | {
      readonly ok: true;
      readonly launchProfile: RuntimeLaunchProfile;
      readonly sandbox: PreparedRuntimeSandboxLaunch;
    }
  | {
      readonly ok: false;
      readonly failureCode:
        "runtime-profile-open" | "runtime-unqualified" | "runtime-egress-unenforceable";
    };

export type RuntimeSupervisorSpawnResult =
  | {
      readonly ok: true;
      readonly tree: RuntimeProcessTree;
      readonly sandboxAttestation: RuntimeSandboxObservation;
      readonly processGuardUnavailable?: true | undefined;
    }
  | {
      readonly ok: false;
      readonly failureCode:
        | "runtime-profile-open"
        | "runtime-unqualified"
        | "runtime-egress-unenforceable"
        | "workspace-volume-unsupported"
        | "unprotected-choice-required"
        | "runtime-supervisor-refused"
        | "spawn-failed";
    };

/** The Windows backend recorded a direct runtime creation refusal before it had a child. */
export class WindowsRuntimeStartRefused extends Error {}

/** A verified Windows supervisor started, but its AppContainer cannot resolve this workspace. */
export class WindowsWorkspaceVolumeUnsupported extends Error {
  public constructor() {
    super("workspace-volume-unsupported:non-system-volume");
  }
}

export interface RuntimeReapReceipt {
  readonly runId: string;
  readonly treeId: string;
  readonly treeBindingId: string;
}

/** A plain child or supervisor exited. This receipt never certifies complete tree cleanup. */
export interface RuntimeRootExitReceipt {
  readonly rootOnly: true;
  readonly runId: string;
  readonly treeId: string;
  readonly treeBindingId: string;
}
export type RuntimeShutdownReceipt = RuntimeReapReceipt | RuntimeRootExitReceipt;

export type RuntimeTreeExitResult =
  | { readonly status: "reaped"; readonly receipt: RuntimeReapReceipt }
  | { readonly status: "root-exited"; readonly receipt: RuntimeRootExitReceipt }
  | { readonly status: "recovery-required" };

const VALID_REAP_RECEIPTS = new WeakSet<RuntimeReapReceipt>();
const VALID_ROOT_EXITS = new WeakSet<RuntimeRootExitReceipt>();

export function verifyRuntimeRootExitReceipt(
  receipt: RuntimeRootExitReceipt,
  runId: string,
  treeBindingId: string,
): boolean {
  return (
    VALID_ROOT_EXITS.has(receipt) &&
    receipt.runId === runId &&
    receipt.treeBindingId === treeBindingId
  );
}

export function verifyRuntimeReapReceipt(
  receipt: RuntimeReapReceipt,
  runId: string,
  treeBindingId: string,
): boolean {
  return (
    VALID_REAP_RECEIPTS.has(receipt) &&
    receipt.runId === runId &&
    receipt.treeBindingId === treeBindingId
  );
}

export interface RuntimeProcessSupervisor {
  readonly supportsStdinLifetime?: true | undefined;
  preflight(request: RuntimeSupervisorLaunchRequest): RuntimeSupervisorPreflightResult;
  spawnOwnedTree(request: RuntimeSupervisorLaunchRequest): RuntimeSupervisorSpawnResult;
  spawnOwnedTreeAsync?(
    request: RuntimeSupervisorLaunchRequest,
    admission: RuntimeSpawnAdmission,
  ): Promise<RuntimeSupervisorSpawnResult>;
  terminate(tree: RuntimeProcessTree, signal: RuntimeTreeSignal): void;
  waitForCompleteTreeExit(
    tree: RuntimeProcessTree,
    timeoutMs: number,
  ): Promise<RuntimeTreeExitResult>;
  reconcile(tree: RuntimeProcessTree): Promise<RuntimeTreeExitResult>;
}

export interface RuntimeProcessSupervisorDeps {
  readonly backend: RuntimeProcessBackend;
  /** Production supplies the authority's run id before authorizing a native tree. */
  readonly runId?: string | undefined;
  readonly qualifications?: readonly RuntimeQualificationIdentity[] | undefined;
  readonly planSandbox?:
    ((request: LongLivedRuntimeSandboxRequest) => LongLivedRuntimeSandboxDecision) | undefined;
  /** Where a failed spawn leaves its cause; the process-wide sink when absent. */
  readonly activityLog?: ServerLogSink | undefined;
}

export function createRuntimeProcessSupervisor(
  deps: RuntimeProcessSupervisorDeps,
): RuntimeProcessSupervisor {
  return new RuntimeProcessSupervisorImpl(
    deps.backend,
    deps.qualifications ?? [],
    deps.planSandbox ?? defaultSandboxPlanner,
    deps.activityLog,
    deps.runId,
  );
}

class RuntimeProcessSupervisorImpl implements RuntimeProcessSupervisor {
  public readonly spawnOwnedTreeAsync?: NonNullable<
    RuntimeProcessSupervisor["spawnOwnedTreeAsync"]
  >;
  private readonly ownedTrees = new Set<RuntimeProcessTree>();
  private readonly ownedRunIds = new WeakMap<RuntimeProcessTree, string>();
  private readonly ownedTreeBindingIds = new WeakMap<RuntimeProcessTree, string>();
  private readonly reapedReceipts = new WeakMap<RuntimeProcessTree, RuntimeReapReceipt>();
  private readonly rootExits = new WeakMap<RuntimeProcessTree, RuntimeRootExitReceipt>();
  private spawning = false;

  public constructor(
    private readonly backend: RuntimeProcessBackend,
    private readonly qualifications: readonly RuntimeQualificationIdentity[],
    private readonly planSandbox: (
      request: LongLivedRuntimeSandboxRequest,
    ) => LongLivedRuntimeSandboxDecision,
    private readonly activityLog: ServerLogSink | undefined,
    private readonly boundRunId: string | undefined,
  ) {
    const spawnAsync = backend.spawnOwnedTreeAsync?.bind(backend);
    if (spawnAsync !== undefined) {
      this.spawnOwnedTreeAsync = (request, admission): Promise<RuntimeSupervisorSpawnResult> =>
        this.spawnPreparedTree(request, admission, spawnAsync);
    }
  }

  public get supportsStdinLifetime(): true | undefined {
    return this.backend.supportsStdinLifetime;
  }

  public preflight(request: RuntimeSupervisorLaunchRequest): RuntimeSupervisorPreflightResult {
    if (!this.matchesRun(request.runId)) {
      this.recordTreeRefusal("validation-failed");
      return { ok: false, failureCode: "runtime-unqualified" };
    }
    if (!profileIsClosed(request.launchProfile)) {
      return { ok: false, failureCode: "runtime-profile-open" };
    }
    if (
      (request.parentLifetime !== undefined && this.supportsStdinLifetime !== true) ||
      !backendMatches(this.backend, request.qualification) ||
      !qualifyLongLivedRuntime(request.qualification, this.qualifications).ok
    ) {
      return { ok: false, failureCode: "runtime-unqualified" };
    }
    const sandbox = this.planSandbox(runtimeSandboxRequest(request));
    return sandbox.kind === "wrapped" &&
      preparedSandboxIsValid(sandbox) &&
      verifyLongLivedRuntimeSandboxAttestation(sandbox.attestation, runtimeSandboxRequest(request))
      ? {
          ok: true,
          launchProfile: CLOSED_RUNTIME_LAUNCH_PROFILE,
          sandbox: {
            command: sandbox.command,
            args: sandbox.args,
            attestation: sandbox.attestation,
          },
        }
      : { ok: false, failureCode: "runtime-egress-unenforceable" };
  }

  private matchesRun(runId: string): boolean {
    return this.boundRunId === undefined || runId === this.boundRunId;
  }

  public spawnOwnedTree(request: RuntimeSupervisorLaunchRequest): RuntimeSupervisorSpawnResult {
    const preflight = this.spawnPreflight(request);
    if (!preflight.ok) return preflight;
    this.spawning = true;
    try {
      const tree = this.backend.spawnOwnedTree(request, preflight.sandbox);
      return this.recordOwnedTree(request, tree, preflight.sandbox);
    } catch (error) {
      return recordSpawnFailure(this.activityLog ?? processServerLogSink(), request.runId, error);
    } finally {
      this.spawning = false;
    }
  }

  private async spawnPreparedTree(
    request: RuntimeSupervisorLaunchRequest,
    admission: RuntimeSpawnAdmission,
    spawnAsync: NonNullable<RuntimeProcessBackend["spawnOwnedTreeAsync"]>,
  ): Promise<RuntimeSupervisorSpawnResult> {
    const preflight = this.spawnPreflight(request);
    if (!preflight.ok) return preflight;
    this.spawning = true;
    try {
      const tree = await spawnAsync(request, preflight.sandbox, admission);
      return this.recordOwnedTree(request, tree, preflight.sandbox);
    } catch (error) {
      return recordSpawnFailure(this.activityLog ?? processServerLogSink(), request.runId, error);
    } finally {
      this.spawning = false;
    }
  }

  private spawnPreflight(
    request: RuntimeSupervisorLaunchRequest,
  ):
    | RuntimeSupervisorPreflightResult
    | { readonly ok: false; readonly failureCode: "spawn-failed" } {
    const preflight = this.preflight(request);
    if (!preflight.ok) return preflight;
    if (this.spawning || (this.boundRunId !== undefined && this.ownedTrees.size !== 0)) {
      this.recordTreeRefusal("conflict");
      return { ok: false, failureCode: "spawn-failed" };
    }
    return preflight;
  }

  private recordOwnedTree(
    request: RuntimeSupervisorLaunchRequest,
    tree: RuntimeProcessTree,
    sandbox: PreparedRuntimeSandboxLaunch,
  ): RuntimeSupervisorSpawnResult {
    this.ownedTrees.add(tree);
    this.ownedRunIds.set(tree, request.runId);
    this.ownedTreeBindingIds.set(tree, request.treeBindingId);
    const isolation = tree.isolation?.();
    const sandboxAttestation =
      isolation === undefined
        ? sandbox.attestation
        : windowsProcessObservation(sandbox.attestation);
    return {
      ok: true,
      tree,
      sandboxAttestation,
      ...(this.backend.processGuardUnavailable?.(tree) === true
        ? { processGuardUnavailable: true }
        : {}),
    };
  }

  private recordTreeRefusal(errorKind: "validation-failed" | "conflict"): void {
    (this.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        RUNTIME_CONFINEMENT_FAILED_OPERATION,
        { level: "error", correlationId: correlationIdOrUnknown(this.boundRunId), errorKind },
        { launchPhase: "tree-ownership" },
      ),
    );
  }

  public terminate(tree: RuntimeProcessTree, signal: RuntimeTreeSignal): void {
    this.assertOwned(tree);
    this.backend.signalTree(tree, signal);
  }

  public async waitForCompleteTreeExit(
    tree: RuntimeProcessTree,
    timeoutMs: number,
  ): Promise<RuntimeTreeExitResult> {
    this.assertOwned(tree);
    return this.recordExit(tree, await this.backend.waitForCompleteTreeExit(tree, timeoutMs));
  }

  public async reconcile(tree: RuntimeProcessTree): Promise<RuntimeTreeExitResult> {
    const receipt = this.reapedReceipts.get(tree);
    if (receipt !== undefined) return { status: "reaped", receipt };
    const rootExit = this.rootExits.get(tree);
    if (rootExit !== undefined) return { status: "root-exited", receipt: rootExit };
    this.assertOwned(tree);
    return this.recordExit(tree, await this.backend.reconcileTreeExit(tree));
  }

  private assertOwned(tree: RuntimeProcessTree): void {
    if (!this.ownedTrees.has(tree)) throw new Error("runtime-tree-not-owned");
  }

  private canReleaseRoot(tree: RuntimeProcessTree): boolean {
    if (this.backend.identity.platform !== "win32") return false;
    if (
      this.backend.identity.backend === "windows-job-object" &&
      this.backend.supervisorExitOnly?.(tree) === true
    )
      return true;
    return (
      tree.isolation?.() === "process-guard-unavailable" &&
      this.backend.processGuardUnavailable?.(tree) === true &&
      this.backend.rootExitWithoutTable?.(tree) === true
    );
  }

  private recordExit(tree: RuntimeProcessTree, reaped: boolean): RuntimeTreeExitResult {
    if (!reaped && !this.canReleaseRoot(tree)) return { status: "recovery-required" };
    const runId = this.ownedRunIds.get(tree);
    const treeBindingId = this.ownedTreeBindingIds.get(tree);
    if (runId === undefined || treeBindingId === undefined) {
      throw new Error("runtime-tree-binding-missing");
    }
    this.ownedTrees.delete(tree);
    const binding = { runId, treeId: tree.treeId, treeBindingId };
    if (!reaped) {
      const receipt = Object.freeze({ ...binding, rootOnly: true as const });
      VALID_ROOT_EXITS.add(receipt);
      this.rootExits.set(tree, receipt);
      return { status: "root-exited", receipt };
    }
    const receipt = Object.freeze(binding);
    VALID_REAP_RECEIPTS.add(receipt);
    this.reapedReceipts.set(tree, receipt);
    return { status: "reaped", receipt };
  }
}

function recordSpawnFailure(
  sink: ServerLogSink,
  runId: string,
  error: unknown,
): RuntimeSupervisorSpawnResult {
  // The backend already logged the typed creation outcome, including deferred errors without a pid.
  if (error instanceof WindowsRuntimeStartRefused)
    return { ok: false, failureCode: "runtime-supervisor-refused" };
  // The backend logged this admission refusal before attempting the runtime launch.
  if (error instanceof WindowsWorkspaceVolumeUnsupported)
    return { ok: false, failureCode: "workspace-volume-unsupported" };
  if (error instanceof UnguardedChoiceRequiredError)
    return { ok: false, failureCode: "unprotected-choice-required" };
  const errorKind: ActivityLogErrorKind =
    error instanceof TypeError ? "validation-failed" : "internal";
  sink.write(
    activityLogEvent(
      RUNTIME_CONFINEMENT_FAILED_OPERATION,
      { level: "error", correlationId: correlationIdOrUnknown(runId), errorKind },
      {
        launchPhase: "process-spawn",
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
      },
    ),
  );
  return { ok: false, failureCode: "spawn-failed" };
}

function runtimeSandboxRequest(
  request: RuntimeSupervisorLaunchRequest,
): LongLivedRuntimeSandboxRequest {
  return {
    command: request.executable,
    args: request.args,
    cwd: request.cwd,
    runtimeSource: request.runtimeSource,
    modelSource: request.modelSource,
    authorityEnvelopeDigest: request.authorityEnvelopeDigest,
    policy: request.egressPolicy,
  };
}

function defaultSandboxPlanner(
  request: LongLivedRuntimeSandboxRequest,
): LongLivedRuntimeSandboxDecision {
  return planLongLivedRuntimeSandbox(request, probeBackends(), process.platform);
}

function preparedSandboxIsValid(
  sandbox: Extract<LongLivedRuntimeSandboxDecision, { kind: "wrapped" }>,
): boolean {
  return (
    sandbox.command.length > 0 &&
    !sandbox.command.includes("\0") &&
    Buffer.byteLength(sandbox.command, "utf8") <= 4 * 1024 &&
    sandbox.args.length <= 64 &&
    sandbox.args.every(
      (argument) => !argument.includes("\0") && Buffer.byteLength(argument, "utf8") <= 4 * 1024,
    ) &&
    (sandbox.attestation.backend !== "seatbelt" || sandbox.command === "/usr/bin/sandbox-exec")
  );
}

function profileIsClosed(profile: unknown): boolean {
  if (typeof profile !== "object" || profile === null || Array.isArray(profile)) return false;
  const record = profile as Record<string, unknown>;
  return (
    Object.keys(record).length === CLOSED_PROFILE_KEYS.length &&
    CLOSED_PROFILE_KEYS.every((key) => record[key] === false)
  );
}

const CLOSED_PROFILE_KEYS = [
  "upstreamEditAuthority",
  "upstreamShellAuthority",
  "upstreamGitAuthority",
  "upstreamDeliveryAuthority",
  "upstreamConnectorAuthority",
  "upstreamBrowserAuthority",
  "unrestrictedNetworkAuthority",
] as const;

function backendMatches(
  backend: RuntimeProcessBackend,
  qualification: RuntimeQualificationIdentity,
): boolean {
  return (
    backend.identity.platform === qualification.platform &&
    backend.identity.arch === qualification.arch &&
    backend.identity.backend === qualification.backend
  );
}
