import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { RawData, WebSocket } from "ws";
import {
  closeRejectedSocket,
  isRejectedVoiceSocket,
  rawDataByteLength,
  rawDataToString,
} from "./voice-transport.js";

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
