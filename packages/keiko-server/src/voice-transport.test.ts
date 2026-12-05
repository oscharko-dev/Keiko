import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RawData, WebSocket } from "ws";
import { emitServerDiagnostic } from "./diagnostics-log.js";
import {
  closeRejectedSocket,
  isRejectedVoiceSocket,
  rawDataByteLength,
  rawDataToString,
  VOICE_REJECT_TERMINATE_TIMEOUT_MS,
} from "./voice-transport.js";

vi.mock("./diagnostics-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./diagnostics-log.js")>()),
  emitServerDiagnostic: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(emitServerDiagnostic).mockClear();
});

const frames: readonly {
  name: string;
  encode: (bytes: Buffer) => RawData;
}[] = [
  { name: "buffer", encode: (bytes): RawData => bytes },
  {
    name: "fragments split inside a UTF-8 character",
    encode: (bytes): RawData => [bytes.subarray(0, 9), bytes.subarray(9)],
  },
  { name: "array buffer", encode: (bytes): RawData => Uint8Array.from(bytes).buffer },
];

describe.each(frames)("voice transport: $name", ({ encode }) => {
  it.each(["Keiko Grüße 🌍", ""])("preserves text and byte length for %j", (text) => {
    const bytes = Buffer.from(text, "utf8");
    const data = encode(bytes);

    expect(rawDataToString(data, false)).toBe(text);
    expect(rawDataByteLength(data)).toBe(bytes.byteLength);
    expect(rawDataToString(data, true)).toBeUndefined();
  });
});

class RecordingSocket extends EventEmitter {
  public closeCalls = 0;

  public close(): void {
    this.closeCalls += 1;
  }

  public terminate(): void {
    this.emit("close");
  }
}

describe("voice transport: refusing a socket", () => {
  it("refuses a socket once, however often a peer that ignores the close keeps sending", () => {
    const socket = new RecordingSocket();
    const ws = socket as unknown as WebSocket;
    expect(isRejectedVoiceSocket(ws)).toBe(false);

    for (let frame = 0; frame < 500; frame += 1) {
      closeRejectedSocket(ws, 1009, "control frame too large");
    }

    expect(isRejectedVoiceSocket(ws)).toBe(true);
    expect(socket.closeCalls).toBe(1);
    expect(socket.listenerCount("error")).toBe(1);
    expect(socket.listenerCount("close")).toBe(1);
    socket.terminate();
  });
});

class ThrowingTerminateSocket extends RecordingSocket {
  public override terminate(): void {
    throw new Error("socket already destroyed");
  }
}

describe("voice transport: a refused socket that cannot be terminated", () => {
  it("records the failure under the socket's correlation id once the grace ends", () => {
    vi.useFakeTimers();
    const ws = new ThrowingTerminateSocket() as unknown as WebSocket;

    closeRejectedSocket(ws, 1008, "refused", "corr-terminate-failure");
    expect(emitServerDiagnostic).not.toHaveBeenCalled();
    vi.advanceTimersByTime(VOICE_REJECT_TERMINATE_TIMEOUT_MS);

    expect(emitServerDiagnostic).toHaveBeenCalledTimes(1);
    expect(vi.mocked(emitServerDiagnostic).mock.calls[0]?.[1]).toMatchObject({
      correlationId: "corr-terminate-failure",
      operation: "voice.transport.terminate-rejected-socket",
      source: "voice.transport",
      errorClass: "Error",
    });
  });

  it("does not record anything when the peer acknowledges the close in time", () => {
    vi.useFakeTimers();
    const socket = new ThrowingTerminateSocket();

    closeRejectedSocket(socket as unknown as WebSocket, 1008, "refused", "corr-acknowledged");
    socket.emit("close");
    vi.advanceTimersByTime(VOICE_REJECT_TERMINATE_TIMEOUT_MS * 2);

    expect(emitServerDiagnostic).not.toHaveBeenCalled();
  });
});
