import {
  RESPONSE_HEADER_BYTES,
  validResponsePayloadLength,
} from "./nativeRuntimeProcessProtocol.js";
import type {
  NativeJobObservation,
  NativeRuntimeHelperProcess,
} from "./nativeRuntimeProcessTree.js";

import {
  DESCENDANT_POLL_MS,
  descendantsOf,
  processTableStaysClosed,
  windowsUnguardedProcessHost,
  type InterruptedWindowsRoot,
  type UnguardedProcessEntry,
  type UnguardedProcessHost,
} from "./windowsUnguardedRuntime.js";
import { hasUnlinkedProcess } from "./windowsForeignProcessEvidence.js";
import { childrenByParent, decimalFileTime } from "./windowsProcessTable.js";
import {
  reportRuntimeCleanupFailure,
  type RuntimeCleanupContext,
} from "./codingRuntimeReapEvidence.js";

export type { InterruptedWindowsRoot };

export type WindowsRootReconciliation =
  | "absent"
  | "rebooted"
  | "stopped"
  | "identity-missing"
  | "identity-mismatch"
  | "table-unavailable"
  | "ambiguous"
  | "stop-unconfirmed";

type RecoveryHost = Pick<
  UnguardedProcessHost,
  "listProcesses" | "killTree" | "readBootTime" | "releaseProcessTable"
>;

interface RootSnapshot {
  readonly rows: readonly UnguardedProcessEntry[];
  readonly bootTime: string | undefined;
}

async function interruptedSnapshot(
  host: RecoveryHost,
  context: RuntimeCleanupContext | undefined,
): Promise<RootSnapshot | undefined> {
  try {
    // Each decision uses a complete frame and a clean reader exit.
    const rows = await host.listProcesses(true);
    if (!rows?.length) return undefined;
    return { rows, bootTime: host.readBootTime?.() };
  } catch (error) {
    reportRuntimeCleanupFailure(context, "windows-snapshot", error);
    return undefined;
  } finally {
    host.releaseProcessTable?.();
  }
}

function bootDecision(
  stored: string | undefined,
  observed: string | undefined,
): "ambiguous" | "rebooted" | undefined {
  if (stored === undefined || observed === undefined) return undefined;
  if (!decimalFileTime(stored) || !decimalFileTime(observed)) return "ambiguous";
  return stored === observed ? undefined : "rebooted";
}

function validRootPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= 0xffffffff;
}

function matchInterruptedRoot(
  root: InterruptedWindowsRoot,
  snapshot: RootSnapshot,
): WindowsRootReconciliation | Map<number, string> {
  const boot = bootDecision(root.bootTime, snapshot.bootTime);
  if (boot) return boot;
  const { pid, createdAt } = root;
  if (!validRootPid(pid)) return "ambiguous";
  const matches = snapshot.rows.filter((entry) => entry.pid === pid);
  const entry = matches[0];
  if (!entry) return absentRoot(root, snapshot.rows);
  if (matches.length !== 1 || pid === process.pid || entry.parentPid === process.pid)
    return "ambiguous";
  if (createdAt === undefined) return "identity-missing";
  if (createdAt !== entry.createdAt) return "identity-mismatch";
  return observedFamily(entry, snapshot.rows);
}

// A later startup can clear the note once the possible survivors have gone or Windows
// has restarted. A missing parent never grants permission to stop its possible children.
function absentRoot(
  root: InterruptedWindowsRoot,
  rows: readonly UnguardedProcessEntry[],
): WindowsRootReconciliation {
  const { createdAt } = root;
  if (createdAt === undefined) {
    return rows.some((row) => row.parentPid === root.pid) ? "stop-unconfirmed" : "absent";
  }
  if (!decimalFileTime(createdAt) || createdAt === "0") return "ambiguous";
  return hasUnlinkedProcess(createdAt, rows) ? "stop-unconfirmed" : "absent";
}

function observedFamily(
  root: UnguardedProcessEntry,
  rows: readonly UnguardedProcessEntry[],
): "ambiguous" | Map<number, string> {
  if (root.createdAt === "0" || rows.some((row) => !decimalFileTime(row.createdAt)))
    return "ambiguous";
  const known = new Map([[root.pid, root.createdAt]]);
  for (const child of descendantsOf(root.pid, rows, known)) known.set(child.pid, child.createdAt);
  // A stale parent reference can name an older child of another holder of the PID.
  if (known.has(process.pid) || known.has(root.parentPid)) return "ambiguous";
  if (rows.some((row) => known.has(row.parentPid) && !known.has(row.pid))) return "ambiguous";
  return known;
}

/** One startup attempt. A later PID check cannot make Windows tree termination atomic. */
export async function reconcileInterruptedWindowsRoot(
  root: InterruptedWindowsRoot,
  suppliedHost?: RecoveryHost,
  context?: RuntimeCleanupContext,
): Promise<WindowsRootReconciliation> {
  const host = suppliedHost ?? windowsUnguardedProcessHost(true, context);
  const before = await interruptedSnapshot(host, context);
  if (!before) return "table-unavailable";
  const family = matchInterruptedRoot(root, before);
  if (typeof family === "string") return family;
  if (root.createdAt === undefined) return "identity-missing";
  try {
    await host.killTree(root.pid);
  } catch (error) {
    reportRuntimeCleanupFailure(context, "windows-tree-stop", error);
    return "stop-unconfirmed";
  }
  const after = await interruptedSnapshot(host, context);
  if (!after) return "stop-unconfirmed";
  const remains = after.rows.some(
    (row) => family.get(row.pid) === row.createdAt || family.has(row.parentPid),
  );
  if (remains || hasUnlinkedProcess(root.createdAt, after.rows)) return "stop-unconfirmed";
  return "stopped";
}

// reconcile_job sends exactly one KRS1 REAPED with eight zero bytes. Its first
// word is reserved, not the exit code of the interrupted runtime.
const PROOF_LENGTH = RESPONSE_HEADER_BYTES + 8;

function validProof(packet: Buffer): boolean {
  return (
    packet.length === PROOF_LENGTH &&
    validResponsePayloadLength(packet) === 8 &&
    packet.readUInt16LE(6) === 2 &&
    packet.readBigUInt64LE(RESPONSE_HEADER_BYTES) === 0n
  );
}

function observeVerifierPipes(child: NativeRuntimeHelperProcess, failed: () => void): void {
  for (const pipe of [
    child.stdin,
    child.stdout,
    child.stderr,
    child.controlInput,
    child.controlOutput,
  ]) {
    pipe.on("error", failed);
  }
}

/** The preparation deadline continues through the helper's private control channel. */
export function confirmWindowsJobExit(
  child: NativeRuntimeHelperProcess,
  signal: AbortSignal,
  onEvidence: () => void,
): Promise<boolean | "no-receipt"> {
  return new Promise((resolve) => {
    let packet = Buffer.alloc(0);
    let exit: number | null | undefined;
    let ended = false;
    let settled = false;
    function finish(proven: boolean | "no-receipt"): void {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", failed);
      if (exit === undefined) child.stopHelper?.();
      resolve(proven);
    }
    function failed(): void {
      if (!signal.aborted) onEvidence();
      finish(false);
    }
    signal.addEventListener("abort", failed, { once: true });
    child.onError(failed);
    observeVerifierPipes(child, failed);
    function drained(): void {
      if (!ended || exit === undefined) return;
      // Only a completely empty channel leaves no receipt. Damaged or negative evidence stands.
      finish(packet.length === 0 ? "no-receipt" : exit === 0 && validProof(packet));
    }
    child.onExit((code) => {
      exit = code;
      drained();
    });
    child.controlOutput.on("data", (chunk: Buffer) => {
      if (settled) return;
      // The outer deadline can win even after a partial or negative reply arrived.
      if (chunk.length > 0) onEvidence();
      if (packet.length + chunk.length > PROOF_LENGTH) failed();
      else packet = Buffer.concat([packet, chunk]);
    });
    child.controlOutput.once("end", () => {
      ended = true;
      drained();
    });
    child.controlOutput.once("close", () => {
      if (!ended) failed();
    });
    if (signal.aborted) failed();
  });
}

// Observe the exact helper handle from creation. Only a launch, its live process family
// and a later clean list together establish that the observed family has gone.
export class WindowsJobObservation {
  private readonly pid?: number;
  private snapshot: Promise<void> | undefined;
  private readonly poll: NodeJS.Timeout | undefined;
  private stopped?: Promise<void>;
  private readonly known = new Map<number, string>();
  private readonly possibleParents = new Map<number, bigint>();
  private exited = false;
  private acknowledged = false;
  private familySeen = false;
  private captureState: "ready" | "missed-exit" | "failed" = "ready";
  private checking = false;

  private readonly host: UnguardedProcessHost;
  private readonly context: RuntimeCleanupContext | undefined;

  public constructor(
    child: NativeRuntimeHelperProcess,
    host: UnguardedProcessHost,
    context?: RuntimeCleanupContext,
  ) {
    this.host = host;
    this.context = context;
    child.onExit(() => {
      this.rootExited();
    });
    const pid = child.pid;
    if (pid === undefined || !validRootPid(pid) || pid === process.pid || this.exited) return;
    this.pid = pid;
    const sample = (): void => {
      if (this.exited) return;
      this.snapshot ??= this.capture(pid).finally(() => {
        this.snapshot = undefined;
      });
    };
    this.poll = setInterval(sample, DESCENDANT_POLL_MS);
    this.poll.unref();
    sample();
  }

  public launched(): void {
    this.acknowledged = true;
  }

  private rootExited(): void {
    this.exited = true;
    clearInterval(this.poll);
    if (this.pid !== undefined) this.stopped = this.stopPolling();
  }

  private async stopPolling(): Promise<void> {
    try {
      await this.snapshot;
      if (this.captureState === "ready") this.host.releaseProcessTable?.();
      await this.host.waitForProcessTableClose?.();
    } catch (error) {
      this.captureState = "failed";
      reportRuntimeCleanupFailure(this.context, "windows-reader-stop", error);
    }
  }

  private async capture(pid: number): Promise<void> {
    try {
      const rows = await this.host.listProcesses();
      if (rows?.length) {
        this.captureState = "ready";
        this.remember(pid, rows);
      } else {
        // An unavailable first poll that finishes after exit gives no family evidence.
        // Only the independent final reader can now establish a root-only result.
        this.captureState =
          this.exited && this.possibleParents.size === 0 ? "missed-exit" : "failed";
      }
    } catch (error) {
      this.captureState = "failed";
      reportRuntimeCleanupFailure(this.context, "windows-job-capture", error);
    }
    if (this.captureState !== "ready") {
      if (processTableStaysClosed(this.host)) clearInterval(this.poll);
      try {
        this.host.releaseProcessTable?.();
      } catch (error) {
        this.captureState = "failed";
        reportRuntimeCleanupFailure(this.context, "windows-reader-stop", error);
      }
    }
  }

  // A reused PID severs the identity link, but an orphan can still name the prior
  // holder as its parent. Keep those links only for checking absence, never for signalling.
  private rememberPossibleParents(pid: number, rows: readonly UnguardedProcessEntry[]): void {
    this.possibleParents.set(pid, BigInt(this.known.get(pid) ?? "0"));
    const children = childrenByParent(rows);
    const pending = [...this.possibleParents.keys()];
    for (const parent of pending) {
      for (const child of children.get(parent) ?? []) {
        if (child.pid === pid || !this.possibleChild(child)) continue;
        const previous = this.possibleParents.get(child.pid);
        const created = BigInt(child.createdAt);
        if (previous !== undefined && previous <= created) continue;
        this.possibleParents.set(child.pid, created);
        pending.push(child.pid);
      }
    }
  }

  private possibleChild(entry: UnguardedProcessEntry): boolean {
    const earliest = this.possibleParents.get(entry.parentPid);
    return earliest !== undefined && BigInt(entry.createdAt) >= earliest;
  }

  private remember(pid: number, rows: readonly UnguardedProcessEntry[]): void {
    const owner = rows.find((row) => row.pid === pid && row.parentPid === process.pid);
    if (!this.exited && owner && !this.known.has(pid)) this.known.set(pid, owner.createdAt);
    this.rememberPossibleParents(pid, rows);
    const known = new Map(this.known);
    // Without a creation time every possible direct child must remain in the absence check.
    if (!known.has(pid)) known.set(pid, "0");
    const family = descendantsOf(
      pid,
      rows.filter((entry) => entry.pid !== pid),
      known,
    );
    if (
      !this.exited &&
      owner &&
      this.known.get(pid) === owner.createdAt &&
      family.some((entry) => entry.parentPid === pid)
    )
      this.familySeen = true;
    for (const entry of family) this.known.set(entry.pid, entry.createdAt);
  }

  public async absent(signal?: AbortSignal): Promise<NativeJobObservation> {
    const pid = this.pid;
    if (!this.exited || pid === undefined || this.checking) return false;
    this.checking = true;
    try {
      await this.stopped;
      if (this.captureState === "failed") {
        this.captureState = "ready";
        return false;
      }
      if (signal?.aborted) return false;
      return await this.checkFinalList(pid, signal);
    } finally {
      this.checking = false;
    }
  }

  private async checkFinalList(pid: number, signal?: AbortSignal): Promise<NativeJobObservation> {
    const snapshot = await interruptedSnapshot(this.host, this.context);
    if (!snapshot) return false;
    this.remember(pid, snapshot.rows);
    if (signal?.aborted || snapshot.rows.some((entry) => this.remains(pid, entry))) return false;
    return this.acknowledged && this.familySeen ? true : "root-only";
  }

  private remains(pid: number, entry: UnguardedProcessEntry): boolean {
    return (
      (entry.pid === pid && !this.known.has(pid)) ||
      this.known.get(entry.pid) === entry.createdAt ||
      this.possibleChild(entry)
    );
  }
}
