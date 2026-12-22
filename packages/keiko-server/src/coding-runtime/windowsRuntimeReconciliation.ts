import {
  RESPONSE_HEADER_BYTES,
  validResponsePayloadLength,
} from "./nativeRuntimeProcessProtocol.js";
import type { NativeRuntimeHelperProcess } from "./nativeRuntimeProcessTree.js";

import {
  descendantsOf,
  windowsUnguardedProcessHost,
  type InterruptedWindowsRoot,
  type UnguardedProcessEntry,
  type UnguardedProcessHost,
} from "./windowsUnguardedRuntime.js";
import { decimalFileTime } from "./windowsProcessTable.js";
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
  if (!entry) return "absent";
  if (matches.length !== 1 || pid === process.pid || entry.parentPid === process.pid)
    return "ambiguous";
  if (createdAt === undefined) return "identity-missing";
  if (createdAt !== entry.createdAt) return "identity-mismatch";
  return observedFamily(entry, snapshot.rows);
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
  return remains ? "stop-unconfirmed" : "stopped";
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

/** The preparation deadline continues through the helper's private control channel. */
export function confirmWindowsJobExit(
  child: NativeRuntimeHelperProcess,
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    let packet = Buffer.alloc(0);
    let exited = false;
    let ended = false;
    let settled = false;
    function finish(proven: boolean): void {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", failed);
      if (!exited) child.stopHelper?.();
      resolve(proven);
    }
    function failed(): void {
      finish(false);
    }
    signal.addEventListener("abort", failed, { once: true });
    child.onError(failed);
    for (const pipe of [
      child.stdin,
      child.stdout,
      child.stderr,
      child.controlInput,
      child.controlOutput,
    ]) {
      pipe.on("error", failed);
    }
    child.onExit((code) => {
      exited = true;
      if (code !== 0 || ended) finish(code === 0 && validProof(packet));
    });
    child.controlOutput.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (packet.length + chunk.length > PROOF_LENGTH) failed();
      else packet = Buffer.concat([packet, chunk]);
    });
    child.controlOutput.once("end", () => {
      ended = true;
      if (exited) finish(validProof(packet));
    });
    child.controlOutput.once("close", () => {
      if (!ended) failed();
    });
    if (signal.aborted) failed();
  });
}

// LAUNCHED binds the runtime to the supervisor's kill-on-close job. Remember its family while
// the supervisor still owns the job. A later policy refusal can then be checked without ever
// signalling by PID or executing the refused helper again.
export class WindowsJobObservation {
  private snapshot?: Promise<void>;
  private readonly known = new Map<number, string>();
  private exited = false;
  public refused = false;

  public constructor(
    private readonly child: NativeRuntimeHelperProcess,
    private readonly host: UnguardedProcessHost,
    private readonly context?: RuntimeCleanupContext,
  ) {
    child.onExit(() => {
      this.exited = true;
    });
  }

  public launched(): void {
    const pid = this.child.pid;
    if (pid === undefined || this.exited) return;
    this.snapshot = this.capture(pid);
  }

  private async capture(pid: number): Promise<void> {
    let rows: readonly UnguardedProcessEntry[] | undefined;
    try {
      rows = await this.host.listProcesses(true);
    } catch (error) {
      // No observed identities means the original job still needs a native receipt.
      reportRuntimeCleanupFailure(this.context, "windows-job-capture", error);
      return;
    } finally {
      this.host.releaseProcessTable?.();
    }
    if (!rows || this.exited) return;
    const owner = rows.find((row) => row.pid === pid && row.parentPid === process.pid);
    if (!owner) return;
    this.known.set(pid, owner.createdAt);
    this.remember(pid, rows);
  }

  private remember(pid: number, rows: readonly UnguardedProcessEntry[]): void {
    for (const entry of descendantsOf(pid, rows, this.known))
      this.known.set(entry.pid, entry.createdAt);
  }

  public async absent(): Promise<boolean> {
    await this.snapshot;
    const pid = this.child.pid;
    if (!this.exited || pid === undefined || this.known.size < 2) return false;
    let rows: readonly UnguardedProcessEntry[] | undefined;
    try {
      rows = await this.host.listProcesses(true);
    } finally {
      this.host.releaseProcessTable?.();
    }
    if (!rows?.length) return false;
    // A surviving grandchild may have lost its intermediate parent since the previous read.
    this.remember(pid, rows);
    return !rows.some((entry) => this.known.get(entry.pid) === entry.createdAt);
  }
}
