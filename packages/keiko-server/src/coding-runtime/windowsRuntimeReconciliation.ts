import {
  RESPONSE_HEADER_BYTES,
  validResponsePayloadLength,
} from "./nativeRuntimeProcessProtocol.js";
import type { NativeRuntimeHelperProcess } from "./nativeRuntimeProcessTree.js";

import {
  descendantsOf,
  type UnguardedProcessEntry,
  type UnguardedProcessHost,
} from "./windowsUnguardedRuntime.js";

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
    } catch {
      // No observed identities means the original job still needs a native receipt.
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
