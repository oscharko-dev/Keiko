// Shared fake transport for the voice WebSocket admission tests. The socket is a real
// `node:stream.Duplex`, so `ws` performs a genuine handshake and frame parse against it; only the
// byte transport is fake. Inbound bytes are pushed by the test, outbound bytes are recorded.

import { Duplex } from "node:stream";

export class FakeVoiceUpgradeSocket extends Duplex {
  public readonly writes: Buffer[] = [];

  public override _read(): void {
    // Inbound bytes arrive only through `push` from the test.
  }

  public override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    callback();
  }

  // Everything written so far, as text. Used to read a plain HTTP refusal.
  public writtenText(): string {
    return Buffer.concat(this.writes).toString("latin1");
  }

  // The close codes of every server close frame written so far. `ws` writes a frame as separate
  // header and payload chunks, so the wire is re-assembled and walked frame by frame.
  public closeCodes(): number[] {
    const wire = Buffer.concat(this.writes);
    const headEnd = wire.indexOf("\r\n\r\n");
    const codes: number[] = [];
    let offset = headEnd < 0 ? wire.length : headEnd + 4;
    while (offset + 2 <= wire.length) {
      const opcode = (wire[offset] ?? 0) & 0x0f;
      const short = (wire[offset + 1] ?? 0) & 0x7f;
      const headerBytes = short === 126 ? 4 : 2;
      const length = short === 126 ? wire.readUInt16BE(offset + 2) : short;
      if (opcode === 0x8 && length >= 2) codes.push(wire.readUInt16BE(offset + headerBytes));
      offset += headerBytes + length;
    }
    return codes;
  }
}

// One masked client text frame (RFC 6455 §5.2) carrying `text`, with a zero masking key.
export function clientTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const header =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, Buffer.alloc(4), payload]);
}

function nextTick(): Promise<void> {
  return new Promise<void>((resolve) => {
    process.nextTick(resolve);
  });
}

// Delivers one client frame and lets the stream hand it to `ws`'s receiver (it dispatches on the
// next tick) without advancing any fake timer.
export async function sendClientFrame(socket: FakeVoiceUpgradeSocket, text: string): Promise<void> {
  socket.push(clientTextFrame(text));
  await nextTick();
  await nextTick();
}
