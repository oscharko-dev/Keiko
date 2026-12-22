import { once } from "node:events";
import { PassThrough, type Readable, type Writable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  encodeControlPacket,
  MAX_PACKET_BYTES,
  RESPONSE_HEADER_BYTES,
} from "./nativeRuntimeProcessProtocol.js";
import {
  NativeRuntimeTree,
  NON_WINDOWS_SUPERVISOR_REFUSALS,
  type NativeRuntimeHelperProcess,
} from "./nativeRuntimeProcessTree.js";
import { supervisorRefusalFailureCode } from "./supervisorRefusal.js";

// KEIKO-0347: the packet-framing / reassembly state machine had no direct co-located test —
// existing coverage exercised it only through the higher-level backend. These tests pin the
// three edges the machine is supposed to defend: a proof packet that arrives split across
// chunks must still be recognised, a packet whose framed payloadLength is illegal (> 64) must
// finish the tree, and a byte stream that exceeds MAX_PACKET_BYTES before yielding a valid
// packet must also finish the tree.

interface HelperHarness {
  readonly helper: NativeRuntimeHelperProcess;
  readonly controlOutput: PassThrough;
  readonly controlInput: PassThrough;
  emitExit: (code: number | null) => void;
}

function harness(): HelperHarness {
  const stdin: Writable = new PassThrough();
  const stdout: Readable = new PassThrough();
  const stderr: Readable = new PassThrough();
  const controlInput = new PassThrough();
  const controlOutput = new PassThrough();
  let emit: (code: number | null) => void = () => undefined;
  const helper: NativeRuntimeHelperProcess = {
    stdin,
    stdout,
    stderr,
    controlInput,
    controlOutput,
    onExit(listener): void {
      emit = listener;
    },
    onError(): void {
      // Never used in these tests; the class registers it internally.
    },
  };
  return {
    helper,
    controlOutput,
    controlInput,
    emitExit: (code): void => {
      emit(code);
    },
  };
}

function proofPacket(rootExitCode = 0): Buffer {
  // KRS1 magic + protocol version 1 + kind 2 (reap proof) + payloadLength 8 + 8 bytes of body:
  // the root's exit code, then the observed active-process count (0 = proved).
  const header = Buffer.alloc(RESPONSE_HEADER_BYTES);
  header.write("KRS1", 0, "ascii");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(2, 6);
  header.writeUInt32LE(8, 8);
  const body = Buffer.alloc(8);
  body.writeUInt32LE(rootExitCode, 0);
  body.writeUInt32LE(0, 4);
  return Buffer.concat([header, body]);
}

function launchedPacket(payload: Buffer): Buffer {
  const header = Buffer.alloc(RESPONSE_HEADER_BYTES);
  header.write("KRS1", 0, "ascii");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(1, 6);
  header.writeUInt32LE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

function resourceProofPacket(reason: number, activeProcesses = 0): Buffer {
  const normal = proofPacket();
  normal.writeUInt32LE(12, 8);
  normal.writeUInt32LE(activeProcesses, RESPONSE_HEADER_BYTES + 4);
  const resource = Buffer.alloc(4);
  resource.writeUInt32LE(reason);
  return Buffer.concat([normal, resource]);
}

function refusalPacket(code: number): Buffer {
  const header = Buffer.alloc(RESPONSE_HEADER_BYTES);
  header.write("KRS1", 0, "ascii");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(3, 6);
  header.writeUInt32LE(2, 8);
  const body = Buffer.alloc(2);
  body.writeUInt16LE(code, 0);
  return Buffer.concat([header, body]);
}

describe.each(["darwin", "linux"] as const)("%s native launch transcript", (platform) => {
  const launch = launchedPacket(Buffer.alloc(0));
  const reap = proofPacket();
  it.each([
    ["bare reconciliation reply", [reap]],
    ["reversed", [reap, launch]],
    ["foreign Windows sweep", [launchedPacket(Buffer.alloc(16)), reap]],
    ["joined refusal", [Buffer.concat([launch, reap, refusalPacket(6)])]],
    ["late refusal", [launch, reap, refusalPacket(6)]],
    ["duplicate reap", [launch, reap, reap]],
    ["joined trailing header", [Buffer.concat([launch, reap, launch.subarray(0, 7)])]],
    ["late trailing byte", [launch, reap, Buffer.from([0])]],
  ] as const)("rejects an invalid transcript (%s)", async (_reason, chunks) => {
    const h = harness();
    const reaped = vi.fn();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform, { reaped });
    const proof = tree.waitForProof(1_000);
    h.emitExit(0);
    for (const chunk of chunks) h.controlOutput.write(chunk);
    h.controlOutput.end();
    await expect(proof).resolves.toBe(false);
    await expect(tree.waitForProof(1_000)).resolves.toBe(false);
    expect(tree.hasReapProof()).toBe(false);
    expect(tree.rootExitCode()).toBeUndefined();
    expect(reaped).not.toHaveBeenCalled();
    await expect(tree.macosFallbackReason(new AbortController().signal)).resolves.toBeUndefined();
  });

  it.each([
    ["close", 0],
    ["error", 0],
    ["failed exit", 1],
    ["signal", null],
  ] as const)("discards a full receipt after %s", async (fault, exitCode) => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform);
    const proof = tree.waitForProof(1_000);
    h.controlOutput.write(Buffer.concat([launch, reap]));
    h.emitExit(exitCode);
    if (fault === "close") h.controlOutput.destroy();
    else if (fault === "error") h.controlOutput.destroy(new Error("read"));
    else h.controlOutput.end();
    await expect(proof).resolves.toBe(false);
    expect(tree.hasReapProof()).toBe(false);
  });

  it.each(["before reply", "during drain"] as const)(
    "accepts a complete stop receipt when the unread force write fails %s",
    async (timing) => {
      const h = harness();
      const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform);
      const exits = vi.fn();
      tree.onTreeExit(exits);
      const proof = tree.waitForProof(1_000);
      h.controlOutput.write(launch);
      tree.sendControl(2);
      expect(h.controlInput.read()).toEqual(encodeControlPacket(2));
      tree.sendControl(3);
      expect(h.controlInput.readableLength).toBe(encodeControlPacket(3).length);
      if (timing === "during drain") h.emitExit(0);
      h.controlInput.emit("error", new Error("EPIPE"));
      if (timing === "before reply") {
        expect(exits).not.toHaveBeenCalled();
        h.emitExit(0);
      }
      expect(tree.hasReapProof()).toBe(false);
      h.controlOutput.end(proofPacket(137));
      await expect(proof).resolves.toBe(true);
      expect(tree.runtimeExitCode(0)).toBe(137);
      expect(exits).toHaveBeenCalledExactlyOnceWith(0);
    },
  );

  it("rejects a truncated reply even after a broken stop write", async () => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform);
    h.controlOutput.write(launch);
    tree.sendControl(2);
    h.controlInput.emit("error", new Error("EPIPE"));
    h.controlOutput.end(reap.subarray(0, -1));
    h.emitExit(0);
    await expect(tree.waitForProof(1_000)).resolves.toBe(false);
    expect(tree.runtimeExitCode(0)).toBeNull();
  });

  it("waits for the helper exit after a split receipt and EOF", async () => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform);
    const proof = tree.waitForProof(1_000);
    const drained = once(h.controlOutput, "end");
    h.controlOutput.write(launch);
    h.controlOutput.write(reap.subarray(0, -1));
    h.controlOutput.end(reap.subarray(-1));
    await drained;
    expect(tree.hasReapProof()).toBe(false);
    tree.sendControl(3);
    expect(h.controlInput.readableLength).toBe(0);
    h.emitExit(0);
    await expect(proof).resolves.toBe(true);
    expect(tree.rootExitCode()).toBeUndefined();
  });
});

it("publishes the macOS resource reason only after a complete native launch transcript", async () => {
  const h = harness();
  const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "darwin");
  const proof = tree.waitForProof(1_000);
  h.emitExit(0);
  h.controlOutput.write(launchedPacket(Buffer.alloc(0)));
  h.controlOutput.write(resourceProofPacket(2));
  expect(tree.resourceLimitReason()).toBeUndefined();
  h.controlOutput.end();
  await expect(proof).resolves.toBe(true);
  expect(tree.resourceLimitReason()).toBe("native-process-bound");
  expect(tree.rootExitCode()).toBeUndefined();
});

describe("NativeRuntimeTree Windows transcript", () => {
  const launch = launchedPacket(Buffer.alloc(16));
  const reap = proofPacket();
  const active = proofPacket();
  active.writeUInt32LE(1, RESPONSE_HEADER_BYTES + 4);

  it.each([
    ["missing launch", [reap]],
    ["reversed", [Buffer.concat([reap, launch])]],
    ["duplicate launch", [launch, launch, reap]],
    ["duplicate launch before reconciliation", [launch, launch]],
    ["duplicate reap", [launch, reap, proofPacket(137)]],
    ["trailing header", [Buffer.concat([launch, reap, launch.subarray(0, 7)])]],
    ["late trailing byte", [launch, reap, Buffer.from([0])]],
    ["resource proof with trailing bytes", [launch, resourceProofPacket(2), Buffer.alloc(2)]],
    ["active processes", [launch, active]],
    ["active followed by empty", [launch, active, reap]],
  ] as const)("rejects an invalid Windows transcript (%s)", async (_reason, chunks) => {
    const h = harness();
    const reaped = vi.fn();
    const reconcileJob = vi.fn(() => Promise.resolve(true));
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32", {
      reaped,
      reconcileJob,
    });
    const proof = tree.waitForProof(1_000);
    const drained = once(h.controlOutput, "end");
    h.emitExit(0);
    for (const chunk of chunks) h.controlOutput.write(chunk);
    h.controlOutput.end();
    await drained;
    await expect(proof).resolves.toBe(false);
    await expect(tree.waitForProof(1_000)).resolves.toBe(false);
    await expect(tree.reconcileExit()).resolves.toBe(false);
    expect(tree.hasReapProof()).toBe(false);
    expect(tree.runtimeExitCode(0)).toBeNull();
    expect(tree.rootExitCode()).toBeUndefined();
    expect(tree.resourceLimitReason()).toBeUndefined();
    expect(reaped).not.toHaveBeenCalled();
    expect(reconcileJob).not.toHaveBeenCalled();
  });

  it("checks a clean launch at the deadline only on recovery and retains a failed check", async () => {
    const h = harness();
    const reconcileJob = vi.fn(() => Promise.resolve(false));
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32", { reconcileJob });
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      h.controlOutput.write(launch);
      const waiting = tree.waitForProof(1_000);
      now.mockReturnValue(1_000);
      h.emitExit(null);
      h.controlOutput.end();
      await expect(waiting).resolves.toBe(false);
      expect(reconcileJob).not.toHaveBeenCalled();
      await expect(tree.reconcileExit()).resolves.toBe(false);
      await expect(tree.reconcileExit()).resolves.toBe(false);
      await expect(tree.waitForProof(1_000)).resolves.toBe(false);
      expect(reconcileJob).toHaveBeenCalledExactlyOnceWith(1_000);
    } finally {
      now.mockRestore();
    }
  });

  it("withholds the Windows transcript until the final byte has drained", async () => {
    const h = harness();
    const reaped = vi.fn();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32", { reaped });
    const proof = tree.waitForProof(1_000);
    for (const byte of Buffer.concat([launch, proofPacket(137)])) {
      h.controlOutput.write(Buffer.from([byte]));
    }
    expect(tree.hasReapProof()).toBe(false);
    expect(reaped).not.toHaveBeenCalled();
    h.emitExit(0);
    h.controlOutput.end();
    await expect(proof).resolves.toBe(true);
    expect(reaped).toHaveBeenCalledExactlyOnceWith(137);
    expect(tree.runtimeExitCode(0)).toBe(137);
  });

  it.each(["error", "close", "failed exit"] as const)(
    "discards a complete Windows transcript after %s",
    async (fault) => {
      const h = harness();
      const reaped = vi.fn();
      const reconcileJob = vi.fn(() => Promise.resolve(true));
      const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32", {
        reaped,
        reconcileJob,
      });
      h.controlOutput.write(Buffer.concat([launch, reap]));
      h.emitExit(fault === "failed exit" ? 1 : 0);
      if (fault === "error") h.controlOutput.emit("error", new Error("read"));
      if (fault === "close") h.controlOutput.destroy();
      else h.controlOutput.end();
      await expect(tree.waitForProof(1_000)).resolves.toBe(false);
      await expect(tree.reconcileExit()).resolves.toBe(false);
      expect(tree.runtimeExitCode(0)).toBeNull();
      expect(reaped).not.toHaveBeenCalled();
      expect(reconcileJob).not.toHaveBeenCalled();
    },
  );
});

describe("NativeRuntimeTree packet reassembly", () => {
  it("keeps a native resource reason alongside a complete reap proof", async () => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    h.controlOutput.emit("data", launchedPacket(Buffer.alloc(0)));
    const packet = resourceProofPacket(1);
    h.controlOutput.emit("data", packet.subarray(0, -1));
    const proof = tree.waitForProof(1_000);
    h.controlOutput.emit("data", packet.subarray(-1));
    h.controlOutput.end();
    h.emitExit(0);
    await expect(proof).resolves.toBe(true);
    expect(tree.resourceLimitReason()).toBe("native-memory-bound");
  });

  it.each([
    ["darwin", 1, 2],
    ["darwin", 4, 0],
    ["linux", 1, 0],
  ] as const)(
    "refuses %s resource reap proof with reason %i and %i observed processes",
    async (platform, reason, activeProcesses) => {
      const h = harness();
      const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform);
      h.controlOutput.write(launchedPacket(Buffer.alloc(0)));
      h.controlOutput.end(resourceProofPacket(reason, activeProcesses));
      h.emitExit(0);
      await expect(tree.waitForProof(1_000)).resolves.toBe(false);
      expect(tree.hasReapProof()).toBe(false);
      expect(tree.resourceLimitReason()).toBeUndefined();
    },
  );

  it("reassembles a reap-proof packet that arrives split across chunks", async () => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    h.controlOutput.write(launchedPacket(Buffer.alloc(0)));
    const packet = proofPacket();
    // Emit the packet in three progressively small chunks.
    h.controlOutput.emit("data", packet.subarray(0, 4));
    h.controlOutput.emit("data", packet.subarray(4, RESPONSE_HEADER_BYTES));
    expect(tree.hasReapProof()).toBe(false);
    h.controlOutput.emit("data", packet.subarray(RESPONSE_HEADER_BYTES));
    const drained = once(h.controlOutput, "end");
    h.controlOutput.end();
    await drained;
    h.emitExit(0);
    expect(tree.hasReapProof()).toBe(true);
    await expect(tree.waitForProof(10)).resolves.toBe(true);
  });

  it("wakes a pending waitForProof once a split packet completes and drains", async () => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    h.controlOutput.write(launchedPacket(Buffer.alloc(0)));
    const packet = proofPacket();
    h.controlOutput.emit("data", packet.subarray(0, 4));
    const waiter = tree.waitForProof(1_000);
    h.controlOutput.emit("data", packet.subarray(4));
    h.emitExit(0);
    h.controlOutput.end();
    await expect(waiter).resolves.toBe(true);
  });

  it("finishes the tree on a byte stream that overflows MAX_PACKET_BYTES before a valid packet", () => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((code) => exits.push(code));
    // Start a valid header — payloadLength 40 leaves a full packet of RESPONSE_HEADER_BYTES + 40 =
    // 52 bytes. Emit the header and the first bytes of the payload without ever completing the
    // packet, then push additional data until the accumulated buffer exceeds MAX_PACKET_BYTES.
    const header = Buffer.alloc(RESPONSE_HEADER_BYTES);
    header.write("KRS1", 0, "ascii");
    header.writeUInt16LE(1, 4);
    header.writeUInt16LE(2, 6);
    header.writeUInt32LE(40, 8);
    h.controlOutput.emit("data", header);
    // Push a large chunk of body bytes — but stop just short so parseResponses does not accept.
    h.controlOutput.emit("data", Buffer.alloc(20));
    expect(exits).toEqual([]);
    // Now overflow: a very large chunk pushes total accumulated bytes past MAX_PACKET_BYTES.
    h.controlOutput.emit("data", Buffer.alloc(MAX_PACKET_BYTES + 1));
    expect(exits).toEqual([null]);
    expect(tree.hasReapProof()).toBe(false);
  });

  it("finishes the tree on a framed packet whose payloadLength exceeds the 64-byte cap", () => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((code) => exits.push(code));
    const header = Buffer.alloc(RESPONSE_HEADER_BYTES);
    header.write("KRS1", 0, "ascii");
    header.writeUInt16LE(1, 4);
    header.writeUInt16LE(2, 6);
    // 65 > validResponsePayloadLength's cap of 64 → parseResponses finishes.
    header.writeUInt32LE(65, 8);
    h.controlOutput.emit("data", header);
    expect(exits).toEqual([null]);
  });

  it("finishes the tree on a header whose magic string is not KRS1", () => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((code) => exits.push(code));
    const header = Buffer.alloc(RESPONSE_HEADER_BYTES);
    header.write("XXXX", 0, "ascii");
    header.writeUInt16LE(1, 4);
    header.writeUInt16LE(2, 6);
    header.writeUInt32LE(0, 8);
    h.controlOutput.emit("data", header);
    expect(exits).toEqual([null]);
  });

  it("forwards a child exit to onTreeExit and resolves pending waiters with the current proof state", async () => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((code) => exits.push(code));
    const waiter = tree.waitForProof(1_000);
    // A real helper's control pipe is closed once it has exited; nothing more can arrive.
    h.controlOutput.end();
    h.emitExit(0);
    expect(exits).toEqual([0]);
    await expect(waiter).resolves.toBe(false);
    // A second waitForProof after the tree has ended immediately resolves false.
    await expect(tree.waitForProof(1_000)).resolves.toBe(false);
  });

  // Audit finding 7: the helper's `exit` can be observed before the last bytes of its control pipe
  // have been read, so a reap proof written just before exiting was discarded and a clean reap was
  // judged unproven. The proof is now accepted until the control pipe closes (bounded by a grace).
  it("accepts a reap proof that is read after the helper exit was observed", async () => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((code) => exits.push(code));
    const waiter = tree.waitForProof(1_000);

    h.emitExit(0);
    expect(exits).toEqual([0]);
    h.controlOutput.write(launchedPacket(Buffer.alloc(0)));
    h.controlOutput.write(proofPacket());
    h.controlOutput.end();

    await expect(waiter).resolves.toBe(true);
    expect(tree.hasReapProof()).toBe(true);
    await expect(tree.waitForProof(10)).resolves.toBe(true);
  });

  it("settles an unproven reap once the closed control pipe delivered nothing", async () => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    const waiter = tree.waitForProof(1_000);

    h.emitExit(0);
    h.controlOutput.end();

    await expect(waiter).resolves.toBe(false);
    expect(tree.hasReapProof()).toBe(false);
  });

  describe("with a control pipe that never closes", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("stops waiting for a proof after a bounded grace", async () => {
      vi.useFakeTimers();
      const h = harness();
      const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
      const waiter = tree.waitForProof(60_000);

      h.emitExit(0);
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(waiter).resolves.toBe(false);
    });

    it.each(["win32", "darwin", "linux"] as const)(
      "never revives a complete %s transcript after the drain deadline",
      async (platform) => {
        vi.useFakeTimers();
        const h = harness();
        const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform);
        const waiter = tree.waitForProof(60_000);
        h.emitExit(0);
        const launch = launchedPacket(Buffer.alloc(platform === "win32" ? 16 : 0));
        h.controlOutput.write(Buffer.concat([launch, proofPacket()]));
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(waiter).resolves.toBe(false);
        const drained = once(h.controlOutput, "end");
        h.controlOutput.end();
        await drained;
        expect(tree.hasReapProof()).toBe(false);
        if (platform === "win32") expect(tree.runtimeExitCode(0)).toBeNull();
      },
    );
  });

  it("closes a failed control writer and waits for the actual helper exit", async () => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((code) => exits.push(code));

    expect(() => h.controlInput.emit("error", new Error("EPIPE"))).not.toThrow();

    expect(exits).toEqual([]);
    const write = vi.spyOn(h.controlInput, "write");
    tree.sendControl(2);
    expect(write).not.toHaveBeenCalled();
    h.controlOutput.end();
    h.emitExit(1);
    expect(exits).toEqual([1]);
    await expect(tree.waitForProof(1_000)).resolves.toBe(false);
  });

  it("treats an error on the control output pipe as the end of the helper", () => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((code) => exits.push(code));

    expect(() => h.controlOutput.emit("error", new Error("EIO"))).not.toThrow();

    expect(exits).toEqual([null]);
  });
});

// #4068: the supervisor names the step that refused a confined tree. The host recorded every such
// refusal as exit code `signal`, so a broker or grant failure on Windows left no reason in the log.
describe("NativeRuntimeTree supervisor refusals", () => {
  describe.each([
    ["win32", 8, "supervisor-grants-acl"],
    ["darwin", 6, "macos-supervisor-monitor-unavailable"],
  ] as const)("%s refusal transcript", (platform, code, reason) => {
    it.each([
      ["split", "trailing byte", Buffer.from([0])],
      ["joined", "trailing byte", Buffer.from([0])],
      ["split", "launch", launchedPacket(Buffer.alloc(0))],
      ["joined", "launch", launchedPacket(Buffer.alloc(0))],
    ] as const)(
      "withholds proof and fallback for a %s refusal followed by %s",
      async (mode, _kind, tail) => {
        const h = harness();
        const launched = vi.fn();
        const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform, { launched });
        const proof = tree.waitForProof(1_000);
        const fallback = tree.macosFallbackReason(new AbortController().signal);
        const packet = refusalPacket(code);
        const drained = once(h.controlOutput, "end");
        if (mode === "split") {
          h.controlOutput.write(packet);
          h.controlOutput.end(tail);
        } else h.controlOutput.end(Buffer.concat([packet, tail]));
        h.emitExit(1);
        await drained;
        await expect(proof).resolves.toBe(false);
        await expect(fallback).resolves.toBeUndefined();
        expect(tree.hasReapProof()).toBe(false);
        expect(tree.failureReason()).toBe(reason);
        expect(launched).not.toHaveBeenCalled();
      },
    );

    it.each([0, 2, null])("refuses a contradictory helper exit %s", async (exitCode) => {
      const h = harness();
      const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform);
      const fallback = tree.macosFallbackReason(new AbortController().signal);
      h.emitExit(exitCode);
      h.controlOutput.end(refusalPacket(code));
      await expect(tree.waitForProof(1_000)).resolves.toBe(false);
      await expect(fallback).resolves.toBeUndefined();
      expect(tree.failureReason()).toBe(reason);
    });

    it.each(["close", "error"] as const)(
      "requires clean EOF after refusal on %s",
      async (fault) => {
        const h = harness();
        const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform);
        const fallback = tree.macosFallbackReason(new AbortController().signal);
        h.controlOutput.write(refusalPacket(code));
        tree.sendControl(3);
        expect(h.controlInput.readableLength).toBe(0);
        h.emitExit(1);
        h.controlOutput.destroy(fault === "error" ? new Error("read") : undefined);
        await expect(tree.waitForProof(1_000)).resolves.toBe(false);
        await expect(fallback).resolves.toBeUndefined();
        expect(tree.failureReason()).toBe(reason);
      },
    );

    it("waits for the refusal exit after the final fragment and EOF", async () => {
      const h = harness();
      const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform);
      const proof = tree.waitForProof(1_000);
      const controller = new AbortController();
      const cancelled = tree.macosFallbackReason(controller.signal);
      const packet = refusalPacket(code);
      const drained = once(h.controlOutput, "end");
      h.controlOutput.write(packet.subarray(0, -1));
      h.controlOutput.end(packet.subarray(-1));
      await drained;
      controller.abort();
      await expect(cancelled).resolves.toBeUndefined();
      expect(tree.hasReapProof()).toBe(false);
      h.emitExit(1);
      await expect(proof).resolves.toBe(platform === "win32");
      await expect(tree.macosFallbackReason(new AbortController().signal)).resolves.toBe(
        platform === "darwin" ? "monitor-unavailable" : undefined,
      );
      expect(tree.failureReason()).toBe(reason);
    });
  });

  it.each(["split", "joined"])(
    "never starts Seatbelt after an earlier reap in a %s refusal transcript",
    async (mode) => {
      const h = harness();
      const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "darwin");
      const fallback = tree.macosFallbackReason(new AbortController().signal);
      if (mode === "split") {
        h.controlOutput.write(proofPacket());
        h.controlOutput.end(refusalPacket(6));
      } else h.controlOutput.end(Buffer.concat([proofPacket(), refusalPacket(6)]));
      h.emitExit(1);
      await expect(fallback).resolves.toBeUndefined();
    },
  );

  it.each([
    [1, "supervisor-protocol"],
    [3, "supervisor-process-create"],
    [7, "supervisor-grants-directory"],
    [10, "supervisor-gateway-connect"],
    [11, "supervisor-gateway-admit"],
    [12, "supervisor-environment-guard"],
    [18, "supervisor-no-desktop"],
    [19, "supervisor-image-path"],
    [99, "supervisor-unknown"],
  ])("names refusal code %i as %s and observes the helper exit", (code, reason) => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((exit) => exits.push(exit));
    expect(tree.failureReason()).toBeUndefined();
    h.controlOutput.end(refusalPacket(code));
    expect(tree.failureReason()).toBe(reason);
    expect(exits).toEqual([]);
    h.emitExit(1);
    expect(exits).toEqual([1]);
  });

  // The start path reported `runtime-reap-unproven` for a launch the supervisor refused before it
  // had created any process. Only a refusal that precedes the job object proves nothing is left.
  it.each([
    [2, "supervisor-job-create"],
    [6, "supervisor-grants-frame"],
    [7, "supervisor-grants-directory"],
    [8, "supervisor-grants-acl"],
    [9, "supervisor-grants-capability"],
    [10, "supervisor-gateway-connect"],
    [12, "supervisor-environment-guard"],
    [13, "supervisor-relay-frame"],
    [14, "supervisor-relay-profile"],
    [15, "supervisor-relay-start"],
    [18, "supervisor-no-desktop"],
    [19, "supervisor-image-path"],
  ])("proves nothing was left to reap after refusal %i (%s)", async (code) => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    h.emitExit(1);
    h.controlOutput.write(refusalPacket(code));
    expect(tree.hasReapProof()).toBe(false);
    h.controlOutput.end();
    await expect(tree.waitForProof(50)).resolves.toBe(true);
    expect(tree.hasReapProof()).toBe(true);
  });

  it.each([
    [1, "protocol: a reconcile helper answers it for a tree that may exist"],
    [3, "process-create: the job object exists"],
    [4, "job-assign: the job object exists"],
    [5, "job-observe: the tree ran"],
    [11, "gateway-admit: the suspended tree exists"],
    [99, "an unknown code"],
  ])("leaves the reap unproven after refusal %i (%s)", async (code) => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    h.controlOutput.end(refusalPacket(code));
    h.emitExit(1);
    expect(tree.hasReapProof()).toBe(false);
    await expect(tree.waitForProof(50)).resolves.toBe(false);
  });

  it("never lets a refusal prove the absence of a tree the supervisor already launched", async () => {
    const h = harness();
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    const launched = Buffer.alloc(RESPONSE_HEADER_BYTES);
    launched.write("KRS1", 0, "ascii");
    launched.writeUInt16LE(1, 4);
    launched.writeUInt16LE(1, 6);
    h.controlOutput.emit("data", launched);
    h.controlOutput.end(refusalPacket(8));
    h.emitExit(1);
    expect(tree.failureReason()).toBe("supervisor-grants-acl");
    expect(tree.hasReapProof()).toBe(false);
    await expect(tree.waitForProof(50)).resolves.toBe(false);
  });

  // The three supervisors number their refusals themselves. Read with the Windows table, the macOS
  // "monitor unavailable" (6) and the Linux "kernel facility unavailable" (6) were a Windows grants
  // frame: the run settled with a Windows sentence on a Mac, and a refusal proved a reap by
  // coincidence. Each supervisor's number is read with its own words, and only the Windows
  // supervisor's refusal proves that no tree existed or becomes a Windows run failure.
  it.each([
    ["darwin", 1, "macos-supervisor-protocol"],
    ["darwin", 3, "macos-supervisor-process-create"],
    ["darwin", 5, "macos-supervisor-tree-observe"],
    ["darwin", 6, "macos-supervisor-monitor-unavailable"],
    ["darwin", 7, "macos-supervisor-tree-already-supervised"],
    ["darwin", 8, "macos-supervisor-unknown"],
    ["linux", 1, "linux-supervisor-protocol"],
    ["linux", 3, "linux-supervisor-process-create"],
    ["linux", 5, "linux-supervisor-tree-observe"],
    ["linux", 6, "linux-supervisor-native-unavailable"],
    ["linux", 7, "linux-supervisor-unknown"],
  ] as const)(
    "reads a %s supervisor's refusal %i as %s, never as proof or a Windows cause",
    async (supervisor, code, reason) => {
      const h = harness();
      const tree = new NativeRuntimeTree("a".repeat(32), h.helper, supervisor);
      h.controlOutput.end(refusalPacket(code));
      h.emitExit(1);
      expect(tree.failureReason()).toBe(reason);
      expect(tree.hasReapProof()).toBe(false);
      await expect(tree.waitForProof(50)).resolves.toBe(false);
      expect(supervisorRefusalFailureCode(reason)).toBeUndefined();
    },
  );

  it("maps no word of a macOS or Linux supervisor to a Windows run failure", () => {
    expect(NON_WINDOWS_SUPERVISOR_REFUSALS.length).toBeGreaterThanOrEqual(11);
    for (const word of NON_WINDOWS_SUPERVISOR_REFUSALS) {
      expect(word.startsWith("supervisor-")).toBe(false);
      expect(supervisorRefusalFailureCode(word)).toBeUndefined();
    }
  });
});

// #4068 B1 crash rule: a confined Windows launch response states what its stale-grant sweep
// removed and could not remove; every other launch response stays empty.
describe("NativeRuntimeTree launch responses", () => {
  function sweepPayload(counts: readonly number[]): Buffer {
    const payload = Buffer.alloc(4 * counts.length);
    counts.forEach((count, index) => payload.writeUInt32LE(count, 4 * index));
    return payload;
  }

  it("hands a confined launch's sweep counts to the backend and keeps the tree running", () => {
    const h = harness();
    const sweeps: unknown[] = [];
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32", {
      launchSweep: (sweep): number => sweeps.push(sweep),
    });
    tree.onTreeExit((exit) => exits.push(exit));
    h.controlOutput.emit("data", launchedPacket(sweepPayload([3, 1, 2, 4])));
    expect(sweeps).toEqual([{ removed: 3, failed: 1, profilesRemoved: 2, profilesFailed: 4 }]);
    expect(exits).toEqual([]);
  });

  // The eight-byte response of a supervisor before #4495 carries no profile counts.
  it("ends the tree on a launch response with the grant sweep only", () => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((exit) => exits.push(exit));
    h.controlOutput.emit("data", launchedPacket(sweepPayload([3, 1])));
    expect(exits).toEqual([null]);
  });

  it("accepts an empty launch response without a sweep", () => {
    const h = harness();
    const sweeps: unknown[] = [];
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32", {
      launchSweep: (sweep): number => sweeps.push(sweep),
    });
    tree.onTreeExit((exit) => exits.push(exit));
    h.controlOutput.emit("data", launchedPacket(Buffer.alloc(0)));
    expect(sweeps).toEqual([]);
    expect(exits).toEqual([]);
  });

  it("ends the tree on a launch response of any other length", () => {
    const h = harness();
    const exits: (number | null)[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32");
    tree.onTreeExit((exit) => exits.push(exit));
    h.controlOutput.emit("data", launchedPacket(Buffer.alloc(4)));
    expect(exits).toEqual([null]);
  });
});

// #4495: the reap proof's first word is the root's exit code; the host used to read only the count.
describe("NativeRuntimeTree root exit codes", () => {
  it.each([0, 1, 137, 0xc0000142, 0xe04b0001, 0xe04b0002])(
    "reports root exit code %i from the reap proof",
    async (code) => {
      const h = harness();
      const reaped: number[] = [];
      const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32", {
        reaped: (rootExitCode): number => reaped.push(rootExitCode),
      });
      h.controlOutput.write(launchedPacket(Buffer.alloc(0)));
      h.controlOutput.end(proofPacket(code));
      h.emitExit(0);
      await expect(tree.waitForProof(1_000)).resolves.toBe(true);
      expect(reaped).toEqual([code]);
      expect(tree.rootExitCode()).toBe(code);
      expect(tree.hasReapProof()).toBe(true);
      expect(tree.failureReason()).toBeUndefined();
    },
  );

  it("withholds both root codes when a second reap follows the first", async () => {
    const h = harness();
    const reaped: number[] = [];
    const tree = new NativeRuntimeTree("a".repeat(32), h.helper, "win32", {
      reaped: (rootExitCode): number => reaped.push(rootExitCode),
    });
    h.controlOutput.write(launchedPacket(Buffer.alloc(16)));
    h.controlOutput.end(Buffer.concat([proofPacket(0xe04b0002), proofPacket(0)]));
    h.emitExit(0);
    await expect(tree.waitForProof(1_000)).resolves.toBe(false);
    expect(reaped).toEqual([]);
    expect(tree.rootExitCode()).toBeUndefined();
    expect(tree.runtimeExitCode(0)).toBeNull();
  });

  describe.each(["darwin", "linux"] as const)("%s POSIX runtime exit", (platform) => {
    it.each([0, 7, 137, 255])(
      "reports root code %i only after clean helper completion",
      async (code) => {
        const h = harness();
        const reaped = vi.fn();
        const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform, { reaped });
        h.controlOutput.write(launchedPacket(Buffer.alloc(0)));
        h.controlOutput.end(proofPacket(code));
        expect.soft(tree.runtimeExitCode(0)).toBeNull();
        h.emitExit(0);
        await expect(tree.waitForProof(1_000)).resolves.toBe(true);
        expect(tree.runtimeExitCode(0)).toBe(code);
        expect(tree.runtimeExitCode(null)).toBeNull();
        expect(tree.runtimeExitCode(1)).toBe(1);
        expect(reaped).not.toHaveBeenCalled();
        expect(tree.rootExitCode()).toBeUndefined();
        expect(tree.failureReason()).toBeUndefined();
        expect(tree.hasReapProof()).toBe(true);
      },
    );

    it.each([256, 0xc0000142])(
      "rejects foreign exit word %i without a Windows event",
      async (code) => {
        const h = harness();
        const reaped = vi.fn();
        const tree = new NativeRuntimeTree("a".repeat(32), h.helper, platform, { reaped });
        h.controlOutput.write(launchedPacket(Buffer.alloc(0)));
        h.controlOutput.end(proofPacket(code));
        h.emitExit(0);
        await expect(tree.waitForProof(1_000)).resolves.toBe(false);
        expect(reaped).not.toHaveBeenCalled();
        expect(tree.rootExitCode()).toBeUndefined();
        expect(tree.runtimeExitCode(0)).toBeNull();
        expect(tree.hasReapProof()).toBe(false);
      },
    );
  });
});
