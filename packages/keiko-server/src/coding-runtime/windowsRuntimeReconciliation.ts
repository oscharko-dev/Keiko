import {
  RESPONSE_HEADER_BYTES,
  validResponsePayloadLength,
} from "./nativeRuntimeProcessProtocol.js";
import type { NativeRuntimeHelperProcess } from "./nativeRuntimeProcessTree.js";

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
