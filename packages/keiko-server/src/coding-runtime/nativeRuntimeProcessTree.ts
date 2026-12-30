import { Readable, Writable } from "node:stream";
import { AbortDeadlineRaceError, raceAbortDeadline } from "../abort-race.js";

import {
  MAX_PACKET_BYTES,
  RESPONSE_HEADER_BYTES,
  encodeControlPacket,
  validResponsePayloadLength,
} from "./nativeRuntimeProcessProtocol.js";
import type {
  NativeRuntimeResourceLimitReason,
  RuntimeProcessTree,
} from "./runtimeProcessSupervisor.js";

export interface NativeRuntimeHelperProcess {
  readonly pid?: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly controlInput: Writable;
  readonly controlOutput: Readable;
  readonly stopHelper?: () => void;
  readonly failedToStart?: boolean | undefined;
  onExit(listener: (code: number | null) => void): void;
  onError(listener: () => void): void;
}

// After the helper's exit is observed, its control pipe may still hold the bytes it wrote just
// before exiting (the reap proof). They are accepted until the pipe closes, bounded by this grace
// so a pipe that never closes cannot hold a reap judgement open (audit 2026-10, finding 7).
const CONTROL_DRAIN_GRACE_MS = 2_000;

/** The operating system of the supervisor that answers on the control pipe. */
export type NativeRuntimeSupervisorPlatform = "win32" | "darwin" | "linux";
export type MacosProcessGuardUnavailable = "helper-start-failed" | "monitor-unavailable";
export type WindowsLaunchVerdict =
  "identified" | "probe-silent-exit" | "probe-mismatch" | "probe-timeout" | "cancelled";

type RefusalWords = Readonly<Record<number, string>>;

// Each supervisor numbers its KRS1 refusals itself (`error_code` in its own
// keiko_runtime_supervisor.c), and the numbers overlap with other meanings: 6 is a grants frame on
// Windows, an unavailable monitor on macOS and an unavailable kernel facility on Linux. A refusal is
// therefore read with the table of the supervisor that sent it. Only the Windows words start with
// `supervisor-`; the run failure codes of supervisorRefusal.ts and the reap proof below are
// Windows statements and must never be drawn from another supervisor's number.
const WINDOWS_REFUSALS: RefusalWords = {
  1: "supervisor-protocol",
  2: "supervisor-job-create",
  3: "supervisor-process-create",
  4: "supervisor-job-assign",
  5: "supervisor-job-observe",
  6: "supervisor-grants-frame",
  7: "supervisor-grants-directory",
  8: "supervisor-grants-acl",
  9: "supervisor-grants-capability",
  10: "supervisor-gateway-connect",
  11: "supervisor-gateway-admit",
  // #4068 W1: the user environment key could not be closed to the tree.
  12: "supervisor-environment-guard",
  // #4068 (ADR-0043 D21): the relayed launch's own steps, all before the job exists.
  13: "supervisor-relay-frame",
  14: "supervisor-relay-profile",
  15: "supervisor-relay-start",
  // #4495: no interactive window station (an SSH or service session), and an image path too long
  // for a relayed tree's root. 16 and 17 are unused (#4496).
  18: "supervisor-no-desktop",
  19: "supervisor-image-path",
  // The verification step's root was suspended inside its job when the host stopped it.
  20: "supervisor-step-stopped",
};

const MACOS_REFUSALS: RefusalWords = {
  1: "macos-supervisor-protocol",
  3: "macos-supervisor-process-create",
  5: "macos-supervisor-tree-observe",
  6: "macos-supervisor-monitor-unavailable",
  // KEIKO-0433: reconcile found the handle, but a live connection already owns that session.
  7: "macos-supervisor-tree-already-supervised",
};

const LINUX_REFUSALS: RefusalWords = {
  1: "linux-supervisor-protocol",
  3: "linux-supervisor-process-create",
  5: "linux-supervisor-tree-observe",
  6: "linux-supervisor-native-unavailable",
};

const SUPERVISOR_REFUSALS: Readonly<Record<NativeRuntimeSupervisorPlatform, RefusalWords>> = {
  win32: WINDOWS_REFUSALS,
  darwin: MACOS_REFUSALS,
  linux: LINUX_REFUSALS,
};

const UNKNOWN_REFUSAL: Readonly<Record<NativeRuntimeSupervisorPlatform, string>> = {
  win32: "supervisor-unknown",
  darwin: "macos-supervisor-unknown",
  linux: "linux-supervisor-unknown",
};

/** Every word a macOS or Linux supervisor refusal can read as; none is a Windows refusal. */
export const NON_WINDOWS_SUPERVISOR_REFUSALS: readonly string[] = Object.freeze([
  ...Object.values(MACOS_REFUSALS),
  ...Object.values(LINUX_REFUSALS),
  UNKNOWN_REFUSAL.darwin,
  UNKNOWN_REFUSAL.linux,
]);

// The refusals the Windows supervisor sends before it has created its job object, so before any
// process of the tree existed (windows/keiko_runtime_supervisor.c: the gateway, grants and
// environment steps and the job creation itself precede `launch_in_job`). `supervisor-protocol` is
// excluded because a reconcile helper answers it for a tree that may exist, and every refusal
// after the job exists (`process-create`, `job-assign`, `job-observe`, `gateway-admit`) leaves a
// tree that needs its own proof. Only a refusal named here, received before a launch response,
// proves nothing was left. The macOS and Linux supervisors are not in this set: their refusals
// prove nothing here, and their trees keep the proof they always needed.
const REFUSED_BEFORE_TREE_EXISTED: ReadonlySet<string> = new Set([
  "supervisor-job-create",
  "supervisor-grants-frame",
  "supervisor-grants-directory",
  "supervisor-grants-acl",
  "supervisor-grants-capability",
  "supervisor-gateway-connect",
  "supervisor-environment-guard",
  "supervisor-relay-frame",
  "supervisor-relay-profile",
  "supervisor-relay-start",
  "supervisor-no-desktop",
  "supervisor-image-path",
]);

/**
 * What a confined Windows supervisor's launch response states about its sweeps: the stale tree
 * entries (#4068) and the profiles of runs whose supervisor is gone (#4495).
 */
export interface NativeRuntimeLaunchSweep {
  readonly removed: number;
  readonly failed: number;
  readonly profilesRemoved: number;
  readonly profilesFailed: number;
}

function positiveWaitBudget(timeoutMs: number): number | undefined {
  return Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined;
}

// Only a deadline before helper dispatch leaves the original job check unattempted.
export type NativeJobCheckResult =
  boolean | "expired-before-dispatch" | "expired-after-dispatch" | "no-receipt";
export type NativeJobObservation = boolean | "root-only";

/** What the supervisor of a tree reports about it, as it reports it. */
export interface NativeRuntimeTreeObserver {
  readonly expectedWindowsLaunchBytes?: number;
  readonly observeJob?: (deadlineAtMs: number) => Promise<NativeJobObservation>;
  readonly reconcileJob?: (remainingMs: number) => Promise<NativeJobCheckResult>;
  readonly launched?: () => void;
  readonly controlWriteFailed?: (error: unknown, durationMs: number) => void;
  readonly launchSweep?: (sweep: NativeRuntimeLaunchSweep) => void;
  /** The tree's root exit code from the reap proof (#4495); a number, never text. */
  readonly reaped?: (rootExitCode: number) => void;
}

// A confined Windows launch response carries the sweeps' four counts; every other launch is empty.
const WINDOWS_LAUNCH_REPLY_PREFIX = Buffer.from([75, 82, 83, 49, 1, 0]);
const LAUNCH_SWEEP_BYTES = 16;
const REAP_PROOF_BYTES = 8;
const RESOURCE_REAP_PROOF_BYTES = 12;
const RESOURCE_REAP_REASONS: ReadonlyMap<number, NativeRuntimeResourceLimitReason> = new Map([
  [1, "native-memory-bound"],
  [2, "native-process-bound"],
  [3, "native-resource-monitor-unavailable"],
]);

interface ReapProof {
  readonly rootExitCode: number;
  readonly resourceLimit?: NativeRuntimeResourceLimitReason;
}

function decodeReapProof(payload: Buffer): ReapProof | undefined {
  if (payload.length !== REAP_PROOF_BYTES && payload.length !== RESOURCE_REAP_PROOF_BYTES)
    return undefined;
  if (payload.readUInt32LE(4) !== 0) return undefined;
  const rootExitCode = payload.readUInt32LE(0);
  if (payload.length === REAP_PROOF_BYTES) return { rootExitCode };
  const resourceLimit = RESOURCE_REAP_REASONS.get(payload.readUInt32LE(REAP_PROOF_BYTES));
  return resourceLimit === undefined ? undefined : { rootExitCode, resourceLimit };
}

function writeControlPacket(
  input: Writable,
  kind: 2 | 3,
  reportControlFailure: (error: unknown) => void,
): void {
  try {
    input.write(encodeControlPacket(kind));
  } catch (error) {
    reportControlFailure(error);
  }
}

export class NativeRuntimeTree implements RuntimeProcessTree {
  public get verificationPid(): number | undefined {
    return this.child.pid;
  }

  public readonly treeId: string;
  public readonly stdin: Writable;
  public readonly stdout: Readable;
  public readonly stderr: Readable;
  private resolveMacosLaunch: (reason: MacosProcessGuardUnavailable | undefined) => void = () =>
    undefined;
  private readonly macosLaunch = new Promise<MacosProcessGuardUnavailable | undefined>(
    (resolve) => {
      this.resolveMacosLaunch = resolve;
    },
  );
  private windowsUnconfirmed = false;
  private firstWindowsReply: (
    verdict: "identified" | "probe-silent-exit" | "probe-mismatch",
  ) => void = () => undefined;
  private readonly windowsReply = new Promise<
    "identified" | "probe-silent-exit" | "probe-mismatch"
  >((resolve) => {
    this.firstWindowsReply = resolve;
  });
  private terminalCode: number | null = null;
  private readonly exitCallbacks = new Set<(code: number | null) => void>();
  private readonly proofWaiters = new Set<(proved: boolean) => void>();
  private responseBytes = Buffer.alloc(0);
  private controlFailed = false;
  private writerFailed = false;
  // The backend writes the launch packet immediately after constructing this tree.
  private lastWriteAt = performance.now();
  private pendingReap: ReapProof | undefined;
  private proved = false;
  private helperExited = false;
  private recoveryBudgetMs: number | undefined;
  private reconciliation?: Promise<NativeJobCheckResult>;
  private observation?: Promise<NativeJobObservation>;
  private supervisorOnly = false;
  private recheck: Promise<boolean> | undefined;
  // A launch response arrived: the supervisor created the tree, so no refusal can prove it absent.
  private launched = false;
  private ended = false;
  private refusal: string | undefined;
  private resourceLimit: NativeRuntimeResourceLimitReason | undefined;
  private rootExit: number | undefined;
  // The helper exited but its control pipe has not closed yet: a proof may still arrive.
  private draining = false;
  private drainTimer: ReturnType<typeof setTimeout> | undefined;

  public constructor(
    recoveryHandle: string,
    private readonly child: NativeRuntimeHelperProcess,
    // Named by every caller: a refusal number means something else for each supervisor.
    private readonly supervisor: NativeRuntimeSupervisorPlatform,
    private readonly observer: NativeRuntimeTreeObserver = {},
  ) {
    this.treeId = recoveryHandle;
    this.stdin = child.stdin;
    this.stdout = child.stdout;
    this.stderr = child.stderr;
    child.controlOutput.on("data", (chunk: Buffer) => {
      this.acceptResponse(chunk);
    });
    const closed = (): void => {
      this.settleDrain();
    };
    child.controlOutput.once("end", closed);
    child.controlOutput.once("close", closed);
    // Only the reply pipe carries proof. Both streams need error handlers even after exit.
    child.controlOutput.on("error", () => {
      this.failControl();
    });
    child.controlInput.on("error", this.closeWriter);
    child.onExit((code) => {
      this.helperExited = true;
      this.finish(code, true);
    });
    child.onError(() => {
      this.failControl();
    });
  }

  public onTreeExit(callback: (code: number | null) => void): void {
    if (this.ended) {
      queueMicrotask(() => {
        callback(this.terminalCode);
      });
    } else this.exitCallbacks.add(callback);
  }

  public async macosFallbackReason(
    signal: AbortSignal,
  ): Promise<MacosProcessGuardUnavailable | undefined> {
    if (signal.aborted || this.supervisor !== "darwin") return undefined;
    if (this.child.failedToStart === true) return "helper-start-failed";
    return await new Promise((resolve) => {
      const abort = (): void => {
        resolve(undefined);
      };
      signal.addEventListener("abort", abort, { once: true });
      void this.macosLaunch.then((reason) => {
        signal.removeEventListener("abort", abort);
        resolve(reason);
      });
    });
  }

  public async awaitWindowsLaunch(
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<WindowsLaunchVerdict> {
    try {
      return await raceAbortDeadline(() => this.windowsReply, {
        signal,
        deadlineAtMs,
        nowMs: () => performance.now(),
      });
    } catch (error) {
      if (signal.aborted) return "cancelled";
      if (!(error instanceof AbortDeadlineRaceError)) throw error;
      return "probe-timeout";
    }
  }

  public windowsStartEndedWithoutProof(): boolean {
    return this.helperExited && !this.launched && this.refusal === undefined;
  }

  public windowsStartupUnconfirmed(): boolean {
    return this.windowsUnconfirmed;
  }

  public async terminateUnconfirmedWindowsStart(deadlineAtMs: number): Promise<void> {
    this.windowsUnconfirmed = true;
    // The released supervisor reads the private control pipe after its folder grants.
    // Keep it open: EOF is an invalid opcode to that supervisor and cannot earn REAPED.
    if (!this.ended && !this.writerFailed && this.refusal === undefined && !this.pendingReap) {
      this.lastWriteAt = performance.now();
      writeControlPacket(this.child.controlInput, 3, this.closeWriter);
    }
    const grace = Math.max(CONTROL_DRAIN_GRACE_MS, Math.ceil(deadlineAtMs - performance.now()));
    await this.waitForNativeProof(grace);
  }

  public sendControl(kind: 2 | 3): void {
    if (
      this.windowsUnconfirmed ||
      this.writerFailed ||
      this.ended ||
      this.refusal !== undefined ||
      this.pendingReap
    )
      return;
    this.lastWriteAt = performance.now();
    writeControlPacket(this.child.controlInput, kind, this.closeWriter);
  }

  // POSIX supervisors consume only the first stop packet. The force write can fail while
  // REAPED is still in flight. Only the helper exit and the drained reply decide the result.
  private readonly closeWriter = (error: unknown): void => {
    if (this.writerFailed) return;
    this.writerFailed = true;
    this.child.controlInput.destroy();
    this.observer.controlWriteFailed?.(error, performance.now() - this.lastWriteAt);
  };

  public hasReapProof(): boolean {
    return this.proved;
  }

  public hasSupervisorExitOnly(): boolean {
    return this.supervisorOnly;
  }

  public async waitForProof(timeoutMs: number): Promise<boolean> {
    this.recoveryBudgetMs ??= positiveWaitBudget(timeoutMs);
    const started = performance.now();
    const proven = await this.waitForNativeProof(timeoutMs);
    if (proven || !this.canReconcile()) return proven;
    const remaining = Math.floor(timeoutMs - (performance.now() - started));
    if (!Number.isSafeInteger(remaining) || remaining <= 0) return false;
    return this.checkJob(remaining, false);
  }

  /** Only an explicit recovery request can ask for fresh evidence after the first attempt. */
  public reconcileExit(): Promise<boolean> {
    if (this.proved || !this.canReconcile() || this.recoveryBudgetMs === undefined)
      return Promise.resolve(this.proved);
    this.recheck ??= this.checkJob(this.recoveryBudgetMs, true).finally(() => {
      this.recheck = undefined;
    });
    return this.recheck;
  }

  private async checkJob(timeoutMs: number, recovery: boolean): Promise<boolean> {
    const result = await this.checkOriginalJob(timeoutMs, recovery);
    if (result === true) this.proved = true;
    // A definitive verifier result stands. Only an absent reply or an expiry without
    // conflicting evidence permits observation after the original supervisor drained.
    if (typeof result === "boolean" || !this.observer.observeJob || !this.canReconcile())
      return this.proved;
    if (recovery || !this.observation) {
      // The independent read has its own existing wait, starting after verification.
      const budget = this.recoveryBudgetMs ?? timeoutMs;
      this.observation = this.observer.observeJob(performance.now() + budget);
    }
    const observed = await this.observation;
    if (observed === true) this.proved = true;
    if (observed === "root-only") this.supervisorOnly = true;
    return this.proved;
  }

  private async checkOriginalJob(
    timeoutMs: number,
    recovery: boolean,
  ): Promise<NativeJobCheckResult> {
    // The verifier can terminate a named job. Only LAUNCHED binds this name to our supervisor.
    if (!this.launched) return "no-receipt";
    if (!this.observer.reconcileJob) return false;
    // A timeout before creation is the only result that leaves the dispatch available.
    if (
      !this.reconciliation ||
      (recovery && (await this.reconciliation) === "expired-before-dispatch")
    )
      this.reconciliation = this.observer.reconcileJob(timeoutMs);
    return this.reconciliation;
  }

  private completeTranscript(): boolean {
    return (
      this.helperExited &&
      !this.draining &&
      !this.controlFailed &&
      this.child.controlOutput.readableEnded &&
      this.responseBytes.length === 0
    );
  }

  private canReconcile(): boolean {
    // Only an exited helper with a clean drain and no receipt can be observed independently.
    return (
      this.supervisor === "win32" &&
      !this.supervisorOnly &&
      this.completeTranscript() &&
      this.refusal === undefined &&
      this.pendingReap === undefined &&
      this.rootExit === undefined
    );
  }

  private waitForNativeProof(timeoutMs: number): Promise<boolean> {
    if (this.proved) return Promise.resolve(true);
    if ((this.ended && !this.draining) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
      return Promise.resolve(false);
    return new Promise((resolveProof) => {
      const settle = (proved: boolean): void => {
        clearTimeout(timer);
        this.proofWaiters.delete(settle);
        resolveProof(proved);
      };
      const timer = setTimeout(() => {
        settle(false);
      }, timeoutMs);
      this.proofWaiters.add(settle);
    });
  }

  private acceptResponse(chunk: Buffer): void {
    if (
      (this.ended && !this.draining) ||
      this.pendingReap !== undefined ||
      this.refusal !== undefined ||
      this.responseBytes.length + chunk.length > MAX_PACKET_BYTES
    ) {
      this.failControl();
      return;
    }
    this.responseBytes = Buffer.concat([this.responseBytes, chunk]);
    if (this.hasForeignWindowsStartupPrefix()) {
      this.failControl();
      return;
    }
    this.parseResponses();
  }

  private hasForeignWindowsStartupPrefix(): boolean {
    if (this.observer.expectedWindowsLaunchBytes === undefined || this.launched) return false;
    const length = Math.min(this.responseBytes.length, WINDOWS_LAUNCH_REPLY_PREFIX.length);
    return !this.responseBytes
      .subarray(0, length)
      .equals(WINDOWS_LAUNCH_REPLY_PREFIX.subarray(0, length));
  }

  private parseResponses(): void {
    while (this.responseBytes.length >= RESPONSE_HEADER_BYTES) {
      const payloadLength = validResponsePayloadLength(this.responseBytes);
      if (payloadLength === undefined) {
        this.failControl();
        return;
      }
      const packetLength = RESPONSE_HEADER_BYTES + payloadLength;
      if (this.responseBytes.length < packetLength) return;
      const packet = this.responseBytes.subarray(0, packetLength);
      this.responseBytes = this.responseBytes.subarray(packetLength);
      if (!this.acceptResponsePacket(packet)) return;
    }
  }

  private acceptResponsePacket(packet: Buffer): boolean {
    const kind = packet.readUInt16LE(6);
    if (kind === 1 && !this.launched && this.acceptLaunchPacket(packet)) {
      this.launched = true;
      this.firstWindowsReply("identified");
      this.resolveMacosLaunch(undefined);
      this.observer.launched?.();
      return true;
    }
    if (kind === 2 && this.acceptReapPacket(packet.subarray(RESPONSE_HEADER_BYTES))) return true;
    if (kind === 3 && packet.length === RESPONSE_HEADER_BYTES + 2) {
      this.recordRefusal(packet);
      if (this.responseBytes.length === 0) {
        this.completeWindowsRefusal();
        return true;
      }
    }
    this.failControl();
    return false;
  }

  private completeWindowsRefusal(): void {
    this.firstWindowsReply(
      this.refusal === UNKNOWN_REFUSAL.win32 ? "probe-mismatch" : "identified",
    );
  }

  private acceptReapPacket(payload: Buffer): boolean {
    // Every launch helper sends LAUNCHED then a single REAPED. A bare reconciliation
    // reply belongs to a different invocation. EOF excludes a trailer in another chunk.
    if (!this.launched || this.responseBytes.length !== 0) return false;
    const proof = decodeReapProof(payload);
    if (!proof || (proof.resourceLimit !== undefined && this.supervisor === "linux")) return false;
    // Both POSIX helpers encode WEXITSTATUS or the signal sentinel 137.
    if (this.supervisor !== "win32" && proof.rootExitCode > 255) return false;
    this.pendingReap = proof;
    return true;
  }

  private recordRefusal(packet: Buffer): void {
    // The first refusal names the failure even if trailing data invalidates its evidence.
    const words = SUPERVISOR_REFUSALS[this.supervisor];
    this.refusal =
      words[packet.readUInt16LE(RESPONSE_HEADER_BYTES)] ?? UNKNOWN_REFUSAL[this.supervisor];
  }

  private confirmRefusal(refusal: string): void {
    // Both launch helpers return 1 through cleanup for a refusal before runtime creation.
    // Only that exit and the complete refusal alone can prove absence or allow Seatbelt.
    if (this.launched || this.terminalCode !== 1) return;
    if (REFUSED_BEFORE_TREE_EXISTED.has(refusal)) this.proved = true;
    if (refusal === "macos-supervisor-monitor-unavailable")
      this.resolveMacosLaunch("monitor-unavailable");
  }

  private confirmReap(): void {
    const proof = this.pendingReap;
    if (!proof || this.terminalCode !== 0) return;
    this.resourceLimit = proof.resourceLimit;
    this.proved = true;
    this.rootExit = proof.rootExitCode;
    if (this.supervisor === "win32") this.observer.reaped?.(this.rootExit);
  }

  // A launch response is the bare header or, on a confined Windows launch, the header and the
  // sweeps' four counts. Any other length is malformed and ends the tree.
  private acceptLaunchPacket(packet: Buffer): boolean {
    const expected = this.observer.expectedWindowsLaunchBytes;
    if (expected !== undefined && packet.length !== RESPONSE_HEADER_BYTES + expected) return false;
    if (packet.length === RESPONSE_HEADER_BYTES) return true;
    if (this.supervisor !== "win32" || packet.length !== RESPONSE_HEADER_BYTES + LAUNCH_SWEEP_BYTES)
      return false;
    this.observer.launchSweep?.({
      removed: packet.readUInt32LE(RESPONSE_HEADER_BYTES),
      failed: packet.readUInt32LE(RESPONSE_HEADER_BYTES + 4),
      profilesRemoved: packet.readUInt32LE(RESPONSE_HEADER_BYTES + 8),
      profilesFailed: packet.readUInt32LE(RESPONSE_HEADER_BYTES + 12),
    });
    return true;
  }

  /** The root's exit code from the Windows supervisor's reap proof, once it arrived (#4495). */
  public rootExitCode(): number | undefined {
    return this.supervisor === "win32" ? this.rootExit : undefined;
  }

  public runtimeExitCode(observed: number | null): number | null {
    if (observed !== 0) return observed;
    // All launch helpers return zero for a delivered receipt. Only that original
    // receipt carries the runtime result. An empty reconciled job has no such code.
    return this.launched && this.proved ? (this.rootExit ?? null) : null;
  }

  /** The closed step at which the supervisor refused the tree, when it said so (#4068). */
  public failureReason(): string | undefined {
    return this.refusal;
  }

  public resourceLimitReason(): NativeRuntimeResourceLimitReason | undefined {
    return this.resourceLimit;
  }

  private failControl(): void {
    this.firstWindowsReply("probe-mismatch");
    this.controlFailed = true;
    this.finish(null);
  }

  private finish(code: number | null, awaitControlDrain = false): void {
    if (this.ended) {
      // A violation or pipe error after the exit: no proof can follow, so stop waiting for one.
      if (!awaitControlDrain) this.settleDrain();
      return;
    }
    this.ended = true;
    this.terminalCode = code;
    if (awaitControlDrain && !this.controlClosed()) {
      this.draining = true;
      this.drainTimer = setTimeout(() => {
        this.failControl();
      }, CONTROL_DRAIN_GRACE_MS);
      this.drainTimer.unref();
    } else {
      this.completeProof();
    }
    for (const callback of this.exitCallbacks) callback(code);
  }

  private controlClosed(): boolean {
    const output = this.child.controlOutput;
    return output.readableEnded || output.destroyed;
  }

  private settleDrain(): void {
    if (!this.draining) return;
    this.draining = false;
    if (this.drainTimer !== undefined) clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    this.completeProof();
  }

  private completeProof(): void {
    if (this.completeTranscript()) {
      if (this.refusal !== undefined) this.confirmRefusal(this.refusal);
      else this.confirmReap();
    }
    this.firstWindowsReply(
      this.responseBytes.length === 0 ? "probe-silent-exit" : "probe-mismatch",
    );
    this.resolveMacosLaunch(undefined);
    this.resolveProofWaiters(this.proved);
  }

  private resolveProofWaiters(proved: boolean): void {
    for (const waiter of this.proofWaiters) waiter(proved);
  }
}
