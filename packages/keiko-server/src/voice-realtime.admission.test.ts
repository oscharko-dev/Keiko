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
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import {
  FakeVoiceUpgradeSocket,
  sendClientFrame,
} from "../../../tests/support/voice-upgrade-socket.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import { createPairedBrowserFixture } from "./coding-app-session/_support.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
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

const pairedBrowser = createPairedBrowserFixture();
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

function fakeUpgrade(): { readonly req: IncomingMessage; readonly socket: FakeVoiceUpgradeSocket } {
  const socket = new FakeVoiceUpgradeSocket();
  const req = new IncomingMessage(socket as unknown as Socket);
  req.method = "GET";
  req.url = VOICE_CONTROL_PATH;
  req.headers = {
    host: `127.0.0.1:${String(TEST_PORT)}`,
    origin: `http://127.0.0.1:${String(TEST_PORT)}`,
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-key": TEST_WS_KEY,
    cookie: pairedBrowser.cookie,
    "sec-websocket-version": "13",
  };
  return { req, socket };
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
    codingAppSessionChannel: pairedBrowser.channel,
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

  it("refuses an upgrade beyond the all-socket cap before any WebSocket is allocated", () => {
    const { plane, sink } = harness();
    vi.useFakeTimers();
    const upgrades = vi.spyOn(WebSocketServer.prototype, "handleUpgrade");
    const idle: FakeVoiceUpgradeSocket[] = [];
    for (let admitted = 0; admitted < MAX_OPEN_VOICE_CONTROL_SOCKETS; admitted += 1) {
      const { req, socket } = fakeUpgrade();
      plane.handleUpgrade(req, socket, Buffer.alloc(0));
      idle.push(socket);
    }
    expect(admissionEvents(sink)).toEqual([]);
    expect(idle.every((socket) => socket.closeCodes().length === 0)).toBe(true);
    expect(upgrades).toHaveBeenCalledTimes(MAX_OPEN_VOICE_CONTROL_SOCKETS);
    const pendingTimers = vi.getTimerCount();

    const { req, socket } = fakeUpgrade();
    expect(plane.handleUpgrade(req, socket, Buffer.alloc(0))).toBe(true);

    // The refusal is a plain HTTP answer on the raw socket: ws never saw this upgrade, so the
    // tracked client count stays at the ceiling and no close or terminate timer was armed for it.
    expect(upgrades).toHaveBeenCalledTimes(MAX_OPEN_VOICE_CONTROL_SOCKETS);
    expect(vi.getTimerCount()).toBe(pendingTimers);
    expect(socket.writtenText()).toMatch(/^HTTP\/1\.1 503 /u);
    expect(socket.writtenText()).toContain("Connection: close");
    expect(socket.closeCodes()).toEqual([]);
    expect(socket.writableEnded).toBe(true);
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

  it("logs no second outcome when the opening frame deadline passes on an already refused socket", async () => {
    const { plane, sink } = harness();
    vi.useFakeTimers();
    const { req, socket } = fakeUpgrade();
    plane.handleUpgrade(req, socket, Buffer.alloc(0));

    vi.advanceTimersByTime(FIRST_FRAME_DEADLINE_MS - 100);
    await sendClientFrame(socket, "not json");
    expect(socket.closeCodes()).toEqual([1008]);
    vi.advanceTimersByTime(200);

    expect(
      sink.events.filter((event) => event.op === "voice.live-dictation.initial-frame-timeout"),
    ).toEqual([]);
    expect(socket.closeCodes()).toEqual([1008]);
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
    const { plane, sink, chatId } = harness();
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
      reason: "active-session-cap",
      observedCount: MAX_ACTIVE_SESSIONS,
      errorKind: "rate-limited",
    });
    expect(persisted.correlationId).not.toBe(UNKNOWN_CORRELATION_ID);
  });
});

function openingRefusals(sink: BufferedServerLogSink): BufferedServerLogSink["events"] {
  return sink.events.filter((event) => event.op === "voice.transport.opening-refused");
}

function sessionCreateWith(chatId: string, overrides: Record<string, unknown>): string {
  return JSON.stringify({
    ...(JSON.parse(sessionCreate(chatId, 0)) as Record<string, unknown>),
    ...overrides,
  });
}

describe("voice control refused opening frames", () => {
  const refusals: readonly {
    readonly reason: string;
    readonly errorKind: string;
    readonly frame: (chatId: string) => string;
  }[] = [
    { reason: "invalid-opening-frame", errorKind: "invalid-request", frame: () => "not json" },
    {
      reason: "expected-session-create",
      errorKind: "invalid-request",
      frame: () => JSON.stringify({ kind: "something-else" }),
    },
    {
      reason: "invalid-session-identifiers",
      errorKind: "invalid-request",
      frame: (chatId) => sessionCreateWith(chatId, { idempotencyKey: "has a space" }),
    },
    {
      reason: "profile-mismatch",
      errorKind: "invalid-request",
      frame: (chatId) =>
        sessionCreateWith(chatId, {
          requestedProfile: "speech-to-text",
          negotiationMode: "disabled",
        }),
    },
    {
      reason: "missing-chat-context",
      errorKind: "invalid-request",
      frame: (chatId) => sessionCreateWith(chatId, { chatContext: undefined }),
    },
    {
      reason: "unknown-chat-context",
      errorKind: "invalid-request",
      frame: () => sessionCreateWith("", { chatContext: { chatId: "no-such-chat" } }),
    },
  ];

  it.each(refusals)(
    "records one body-free line for $reason under the socket's correlation id",
    async ({ reason, errorKind, frame }) => {
      const { plane, sink, chatId } = harness();
      vi.useFakeTimers();
      const { req, socket } = fakeUpgrade();
      plane.handleUpgrade(req, socket, Buffer.alloc(0));

      await sendClientFrame(socket, frame(chatId));

      expect(socket.closeCodes()).toEqual([1008]);
      const lines = openingRefusals(sink);
      expect(lines).toHaveLength(1);
      const persisted = expectActivityLogProof(
        "voice.transport.opening-refused.reason",
        formatActivityLogProofLine(lines[0] ?? {}),
      );
      expect(persisted).toMatchObject({ transport: "control", reason, errorKind });
      expect(persisted.correlationId).not.toBe(UNKNOWN_CORRELATION_ID);
      expect(Object.keys(persisted).sort()).not.toContain("sessionId");
      expect(JSON.stringify(persisted)).not.toContain("no-such-chat");
    },
  );

  it("records an idempotency binding mismatch and a second attach of the same session", async () => {
    const { plane, sink, chatId } = harness();
    vi.useFakeTimers();
    const first = fakeUpgrade();
    plane.handleUpgrade(first.req, first.socket, Buffer.alloc(0));
    await sendClientFrame(first.socket, sessionCreate(chatId, 0));

    const attached = fakeUpgrade();
    plane.handleUpgrade(attached.req, attached.socket, Buffer.alloc(0));
    await sendClientFrame(attached.socket, sessionCreate(chatId, 0));
    const mismatched = fakeUpgrade();
    plane.handleUpgrade(mismatched.req, mismatched.socket, Buffer.alloc(0));
    await sendClientFrame(mismatched.socket, sessionCreateWith(chatId, { sessionId: "other" }));

    expect(attached.socket.closeCodes()).toEqual([1013]);
    expect(mismatched.socket.closeCodes()).toEqual([1008]);
    expect(openingRefusals(sink).map((line) => [line.extra, line.errorKind])).toEqual([
      [
        expect.objectContaining({ reason: "session-already-attached", transport: "control" }),
        "rate-limited",
      ],
      [
        expect.objectContaining({ reason: "idempotency-mismatch", transport: "control" }),
        "conflict",
      ],
    ]);
  });

  it("drops every frame that arrives after the socket was refused", async () => {
    const { plane, sink } = harness();
    vi.useFakeTimers();
    const { req, socket } = fakeUpgrade();
    plane.handleUpgrade(req, socket, Buffer.alloc(0));

    await sendClientFrame(socket, "not json");
    await sendClientFrame(socket, "still not json");
    await sendClientFrame(socket, "and again");

    expect(socket.closeCodes()).toEqual([1008]);
    expect(openingRefusals(sink)).toHaveLength(1);
  });
});
