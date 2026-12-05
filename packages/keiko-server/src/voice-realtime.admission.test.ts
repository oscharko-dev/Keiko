// Admission-limit regression tests for the voice control plane's WebSocket transport: every open
// socket (not only validated sessions) is capped, a socket that never sends `session.create` is
// closed at a first-frame deadline, and a rejected socket that ignores the close handshake is
// terminated after a bounded grace. The plane is driven through its one exported entry point,
// `createVoiceControlPlane(...).handleUpgrade`, over a real `node:stream.Duplex` fake transport so
// `ws` performs a genuine handshake and frame parse; no port is opened and no timer is slept on.

import { mkdtempSync } from "node:fs";
import { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { createInMemoryUiStore } from "./store/index.js";
import {
  createVoiceControlPlane,
  MAX_OPEN_VOICE_CONTROL_SOCKETS,
  VOICE_CONTROL_PATH,
} from "./voice-realtime.js";
import {
  VOICE_INITIAL_FRAME_TIMEOUT_MS,
  VOICE_REJECT_TERMINATE_TIMEOUT_MS,
} from "./voice-transport.js";

const TEST_PORT = 41_998;
const MAX_ACTIVE_SESSIONS = 64;
const FIRST_FRAME_DEADLINE_MS = 1_000;
// RFC 6455 §1.2's example nonce, derived so the file carries no key-shaped literal.
const TEST_WS_KEY = Buffer.from("the sample nonce").toString("base64");

const REALTIME_CAPABLE_CONFIG: GatewayConfig = {
  providers: [
    {
      modelId: "keiko-realtime",
      baseUrl: "https://realtime.example.com",
      apiKey: "rt-secret-token-1234567890",
      timeoutMs: 1_000,
      maxRetries: 2,
      retryBaseDelayMs: 10,
    },
  ],
  circuitBreaker: { failureThreshold: 5, cooldownMs: 1_000, halfOpenProbes: 1 },
  capabilities: [
    {
      id: "keiko-realtime",
      kind: "voice",
      contextWindow: 0,
      maxOutputTokens: 0,
      toolCalling: false,
      structuredOutput: false,
      streaming: false,
      supportsImageInput: false,
      supportsDocumentInput: false,
      supportsSpeechInput: true,
      supportsRealtimeVoice: true,
      realtimeTranscriptionModel: "configured-realtime-transcription",
      voiceProviderLocality: "azure-foundry",
      workflowEligible: false,
      costClass: "low",
      latencyClass: "fast",
      throughputHint: "azure foundry realtime",
      preferredUseCases: ["Conversation"],
      knownLimitations: [],
    },
  ],
};

// A real Duplex whose only fake part is the byte transport: inbound bytes are pushed by the test,
// outbound bytes (the 101 response and every frame) are recorded.
class FakeUpgradeSocket extends Duplex {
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

function fakeUpgrade(): { readonly req: IncomingMessage; readonly socket: FakeUpgradeSocket } {
  const socket = new FakeUpgradeSocket();
  const req = new IncomingMessage(socket as unknown as Socket);
  req.method = "GET";
  req.url = VOICE_CONTROL_PATH;
  req.headers = {
    host: `127.0.0.1:${String(TEST_PORT)}`,
    origin: `http://127.0.0.1:${String(TEST_PORT)}`,
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-key": TEST_WS_KEY,
    "sec-websocket-version": "13",
  };
  return { req, socket };
}

// One masked client text frame (RFC 6455 §5.2) carrying `text`, with a zero masking key.
function clientTextFrame(text: string): Buffer {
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
async function sendClientFrame(socket: FakeUpgradeSocket, text: string): Promise<void> {
  socket.push(clientTextFrame(text));
  await nextTick();
  await nextTick();
}

function harness(): {
  readonly plane: ReturnType<typeof createVoiceControlPlane>;
  readonly sink: BufferedServerLogSink;
  readonly chatId: string;
} {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  const store = createInMemoryUiStore();
  const projectPath = mkdtempSync(join(tmpdir(), "keiko-voice-admission-"));
  store.createProject(projectPath, "Voice admission test");
  const chatId = store.createChat(projectPath, "Voice chat", "chat").id;
  const deps: UiHandlerDeps = {
    config: REALTIME_CAPABLE_CONFIG,
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
  };
  const plane = createVoiceControlPlane({
    port: TEST_PORT,
    handlerDeps: () => deps,
    initialFrameTimeoutMs: FIRST_FRAME_DEADLINE_MS,
  });
  return { plane, sink, chatId };
}

// The admission operations (capacity refusal, first-frame timeout) recorded so far.
function admissionEvents(sink: BufferedServerLogSink): readonly unknown[] {
  return sink.events.filter((event) => event.op.startsWith("voice.live-dictation."));
}

function sessionCreate(chatId: string, n: number): string {
  return JSON.stringify({
    protocolVersion: "1",
    sessionId: `sess-admission-${String(n)}`,
    seq: 0,
    direction: "client-to-host",
    kind: "session.create",
    idempotencyKey: `idem-admission-${String(n)}`,
    requestedProfile: "full-realtime",
    negotiationMode: "proxied-sdp",
    chatContext: { chatId },
  });
}

afterEach(() => {
  resetServerLogger();
  vi.useRealTimers();
});

describe("voice control admission limits", () => {
  it("keeps the transport ceiling above the session cap and the deadlines bounded", () => {
    expect(MAX_OPEN_VOICE_CONTROL_SOCKETS).toBeGreaterThan(MAX_ACTIVE_SESSIONS);
    expect(VOICE_INITIAL_FRAME_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    expect(VOICE_REJECT_TERMINATE_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });

  it("closes a socket that upgrades and sends nothing once the first-frame deadline passes", () => {
    const { plane, sink } = harness();
    vi.useFakeTimers();
    const { req, socket } = fakeUpgrade();
    expect(plane.handleUpgrade(req, socket, Buffer.alloc(0))).toBe(true);

    vi.advanceTimersByTime(FIRST_FRAME_DEADLINE_MS - 1);
    expect(socket.closeCodes()).toEqual([]);
    expect(admissionEvents(sink)).toEqual([]);
    vi.advanceTimersByTime(1);

    expect(socket.closeCodes()).toEqual([1008]);
    const timeouts = sink.events.filter(
      (event) => event.op === "voice.live-dictation.initial-frame-timeout",
    );
    expect(timeouts).toHaveLength(1);
    const persisted = expectActivityLogProof(
      "voice.live-dictation.initial-frame-timeout.deadline",
      formatActivityLogProofLine(timeouts[0] ?? {}),
    );
    expect(persisted).toMatchObject({ errorKind: "timeout", transport: "control" });
  });

  it("refuses upgrades beyond the all-socket cap while earlier pre-session sockets stay open", () => {
    const { plane, sink } = harness();
    vi.useFakeTimers();
    const idle: FakeUpgradeSocket[] = [];
    for (let admitted = 0; admitted < MAX_OPEN_VOICE_CONTROL_SOCKETS; admitted += 1) {
      const { req, socket } = fakeUpgrade();
      plane.handleUpgrade(req, socket, Buffer.alloc(0));
      idle.push(socket);
    }
    expect(admissionEvents(sink)).toEqual([]);
    expect(idle.every((socket) => socket.closeCodes().length === 0)).toBe(true);

    const { req, socket } = fakeUpgrade();
    expect(plane.handleUpgrade(req, socket, Buffer.alloc(0))).toBe(true);

    expect(socket.closeCodes()).toEqual([1013]);
    expect(idle.every((open) => open.closeCodes().length === 0)).toBe(true);
    const rejections = sink.events.filter(
      (event) => event.op === "voice.live-dictation.capacity-rejected",
    );
    expect(rejections).toHaveLength(1);
    const persisted = expectActivityLogProof(
      "voice.live-dictation.capacity-rejected.count",
      formatActivityLogProofLine(rejections[0] ?? {}),
    );
    expect(persisted).toMatchObject({
      transport: "control",
      reason: "socket-cap",
      observedCount: MAX_OPEN_VOICE_CONTROL_SOCKETS + 1,
      errorKind: "rate-limited",
    });
  });

  it("terminates a rejected socket that never completes the close handshake after the grace", () => {
    const { plane } = harness();
    vi.useFakeTimers();
    const { req, socket } = fakeUpgrade();
    plane.handleUpgrade(req, socket, Buffer.alloc(0));

    vi.advanceTimersByTime(FIRST_FRAME_DEADLINE_MS);
    expect(socket.closeCodes()).toEqual([1008]);
    vi.advanceTimersByTime(VOICE_REJECT_TERMINATE_TIMEOUT_MS - 1);
    expect(socket.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(socket.destroyed).toBe(true);
  });

  it("leaves a client that sends session.create in time untouched", async () => {
    const { plane, sink, chatId } = harness();
    vi.useFakeTimers();
    const { req, socket } = fakeUpgrade();
    plane.handleUpgrade(req, socket, Buffer.alloc(0));
    const writesBefore = socket.writes.length;

    vi.advanceTimersByTime(FIRST_FRAME_DEADLINE_MS - 1);
    await sendClientFrame(socket, sessionCreate(chatId, 0));
    vi.advanceTimersByTime(VOICE_INITIAL_FRAME_TIMEOUT_MS + VOICE_REJECT_TERMINATE_TIMEOUT_MS);

    expect(socket.writes.length).toBeGreaterThan(writesBefore);
    expect(socket.closeCodes()).toEqual([]);
    expect(socket.destroyed).toBe(false);
    expect(admissionEvents(sink)).toEqual([]);
  });

  it("still holds the 64-session cap for validated sessions", async () => {
    const { plane, chatId } = harness();
    vi.useFakeTimers();
    for (let n = 0; n < MAX_ACTIVE_SESSIONS; n += 1) {
      const { req, socket } = fakeUpgrade();
      plane.handleUpgrade(req, socket, Buffer.alloc(0));
      await sendClientFrame(socket, sessionCreate(chatId, n));
      expect(socket.closeCodes()).toEqual([]);
    }

    const { req, socket } = fakeUpgrade();
    plane.handleUpgrade(req, socket, Buffer.alloc(0));
    await sendClientFrame(socket, sessionCreate(chatId, MAX_ACTIVE_SESSIONS));

    expect(socket.closeCodes()).toEqual([1013]);
  });
});
