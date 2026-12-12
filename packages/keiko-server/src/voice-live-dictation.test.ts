import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
// Unit coverage for the pure request-shape helpers in the live dictation control plane (Keiko
// Voice P3). The WebSocket upgrade/session machinery itself is exercised end to end elsewhere
// (voice-control-ws.test.ts); this file targets the small standalone validators.

import { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  FakeVoiceUpgradeSocket,
  sendClientFrame,
} from "../../../tests/support/voice-upgrade-socket.js";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import {
  createVoiceLiveDictationPlane,
  liveDictationSessionAtCap,
  MAX_ACTIVE_LIVE_DICTATION_SESSIONS,
  MAX_OPEN_LIVE_DICTATION_SOCKETS,
  resolveRequestedTranscriptionLanguage,
  VOICE_LIVE_TRANSCRIBE_PATH,
} from "./voice-live-dictation.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

describe("resolveRequestedTranscriptionLanguage", () => {
  it("returns undefined when no language was requested", () => {
    expect(resolveRequestedTranscriptionLanguage(undefined)).toBeUndefined();
  });

  it("returns the validated hint when present and well-formed", () => {
    expect(resolveRequestedTranscriptionLanguage("en-US")).toBe("en-US");
  });

  it("returns null when a language was requested but is malformed", () => {
    expect(resolveRequestedTranscriptionLanguage("1")).toBeNull();
  });

  it("returns null when a language was requested but is not a string", () => {
    expect(resolveRequestedTranscriptionLanguage(42)).toBeNull();
  });
});

describe("live dictation admission limits (#3190)", () => {
  it("caps only validated sessions at the sibling realtime limit", () => {
    expect(MAX_ACTIVE_LIVE_DICTATION_SESSIONS).toBe(64);
    expect(liveDictationSessionAtCap(MAX_ACTIVE_LIVE_DICTATION_SESSIONS - 1)).toBe(false);
    expect(liveDictationSessionAtCap(MAX_ACTIVE_LIVE_DICTATION_SESSIONS)).toBe(true);
  });

  it("keeps a separate, looser cap on raw sockets", () => {
    expect(MAX_OPEN_LIVE_DICTATION_SOCKETS).toBe(MAX_ACTIVE_LIVE_DICTATION_SESSIONS * 4);
  });
});

// Activity Log proofs (#3532) for the live-dictation admission plane. `rejectForCapacity` and
// `startInitialFrameDeadline` are private methods of the plane implementation, so they are driven
// through the one exported entry point that reaches them: `createVoiceLiveDictationPlane(...)
// .handleUpgrade(req, sock, head)`, the same seam `server.ts` calls on a real HTTP upgrade. The
// fake socket is a real `node:stream.Duplex` (not a mock of `ws`'s internals), so `ws`'s own
// `WebSocketServer.handleUpgrade` performs a real handshake against it — no real network/port is
// ever opened.
describe("voice-live-dictation Activity Log proofs (#3532)", () => {
  const pairedBrowser = createPairedBrowserFixture();
  const TEST_PORT = 41_999;
  // RFC 6455 §1.2's example Sec-WebSocket-Key: the base64 of its sample nonce, derived here so the
  // file carries no key-shaped literal for the secret scan to read as a credential.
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

  function liveDictationDeps(): UiHandlerDeps {
    return {
      codingAppSessionChannel: pairedBrowser.channel,
      config: REALTIME_CAPABLE_CONFIG,
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store: createInMemoryUiStore(),
    };
  }

  // Builds one fake upgrade request/socket pair accepted by isAllowedHost + isVoiceRealtimeCapable
  // and by `ws`'s own header validation (a well-formed Sec-WebSocket-Key/Version).
  function fakeUpgrade(): {
    readonly req: IncomingMessage;
    readonly socket: FakeVoiceUpgradeSocket;
  } {
    const socket = new FakeVoiceUpgradeSocket();
    const req = new IncomingMessage(socket as unknown as Socket);
    req.method = "GET";
    req.url = VOICE_LIVE_TRANSCRIBE_PATH;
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

  function captureServerLog(): BufferedServerLogSink {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    return sink;
  }

  afterEach(() => {
    resetServerLogger();
    vi.useRealTimers();
  });

  it("resolves voice.live-dictation.capacity-rejected.count once the open-socket ceiling is exceeded (#3190)", () => {
    const sink = captureServerLog();
    const deps = liveDictationDeps();
    const plane = createVoiceLiveDictationPlane({ port: TEST_PORT, handlerDeps: () => deps });
    vi.useFakeTimers();
    const upgrades = vi.spyOn(WebSocketServer.prototype, "handleUpgrade");

    for (let admitted = 0; admitted < MAX_OPEN_LIVE_DICTATION_SOCKETS; admitted += 1) {
      const { req, socket } = fakeUpgrade();
      plane.handleUpgrade(req, socket, Buffer.alloc(0));
    }
    expect(sink.events).toHaveLength(0);
    expect(upgrades).toHaveBeenCalledTimes(MAX_OPEN_LIVE_DICTATION_SOCKETS);
    const pendingTimers = vi.getTimerCount();

    const { req, socket } = fakeUpgrade();
    const accepted = plane.handleUpgrade(req, socket, Buffer.alloc(0));
    expect(accepted).toBe(true);

    // Refused as a plain HTTP answer before ws sees the upgrade: nothing is tracked or timed.
    expect(upgrades).toHaveBeenCalledTimes(MAX_OPEN_LIVE_DICTATION_SOCKETS);
    expect(vi.getTimerCount()).toBe(pendingTimers);
    expect(socket.writtenText()).toMatch(/^HTTP\/1\.1 503 /u);
    expect(socket.writtenText()).toContain("Connection: close");
    expect(socket.closeCodes()).toEqual([]);
    expect(socket.writableEnded).toBe(true);

    const rejections = sink.events.filter(
      (event) => event.op === "voice.live-dictation.capacity-rejected",
    );
    expect(rejections).toHaveLength(1);
    const persisted = expectActivityLogProof(
      "voice.live-dictation.capacity-rejected.count",
      formatActivityLogProofLine(rejections[0] ?? {}),
    );
    expect(persisted).toMatchObject({
      transport: "live-dictation",
      reason: "socket-cap",
      observedCount: MAX_OPEN_LIVE_DICTATION_SOCKETS + 1,
      errorKind: "rate-limited",
    });
  });

  it("logs no second outcome when the opening frame deadline passes on an already refused socket", async () => {
    const sink = captureServerLog();
    const deps = liveDictationDeps();
    const plane = createVoiceLiveDictationPlane({
      port: TEST_PORT,
      handlerDeps: () => deps,
      initialFrameTimeoutMs: 1_000,
    });
    vi.useFakeTimers();
    const { req, socket } = fakeUpgrade();
    plane.handleUpgrade(req, socket, Buffer.alloc(0));

    vi.advanceTimersByTime(900);
    await sendClientFrame(socket, "not json");
    expect(socket.closeCodes()).toEqual([1008]);
    vi.advanceTimersByTime(200);

    expect(
      sink.events.filter((event) => event.op === "voice.live-dictation.initial-frame-timeout"),
    ).toEqual([]);
  });

  function openingRefusals(sink: BufferedServerLogSink): BufferedServerLogSink["events"] {
    return sink.events.filter((event) => event.op === "voice.transport.opening-refused");
  }

  function liveSessionCreate(overrides: Record<string, unknown>): string {
    return JSON.stringify({
      protocolVersion: "1",
      sessionId: "sess-live-0",
      seq: 0,
      direction: "client-to-host",
      kind: "session.create",
      idempotencyKey: "idem-live-0",
      requestedProfile: "full-realtime",
      negotiationMode: "proxied-sdp",
      ...overrides,
    });
  }

  const liveRefusals: readonly {
    readonly reason: string;
    readonly frame: string;
  }[] = [
    { reason: "invalid-opening-frame", frame: "not json" },
    { reason: "expected-session-create", frame: JSON.stringify({ kind: "something-else" }) },
    {
      reason: "dialogue-fields-not-accepted",
      frame: liveSessionCreate({ chatContext: { chatId: "any-chat" } }),
    },
    {
      reason: "invalid-session-identifiers",
      frame: liveSessionCreate({ idempotencyKey: "has a space" }),
    },
    {
      reason: "profile-mismatch",
      frame: liveSessionCreate({ requestedProfile: "speech-to-text", negotiationMode: "disabled" }),
    },
    {
      reason: "invalid-transcription-language",
      frame: liveSessionCreate({ transcriptionLanguage: "1" }),
    },
  ];

  it.each(liveRefusals)(
    "records one body-free line for $reason under the socket's correlation id",
    async ({ reason, frame }) => {
      const sink = captureServerLog();
      const deps = liveDictationDeps();
      const plane = createVoiceLiveDictationPlane({ port: TEST_PORT, handlerDeps: () => deps });
      vi.useFakeTimers();
      const { req, socket } = fakeUpgrade();
      plane.handleUpgrade(req, socket, Buffer.alloc(0));

      await sendClientFrame(socket, frame);

      expect(socket.closeCodes()).toEqual([1008]);
      const lines = openingRefusals(sink);
      expect(lines).toHaveLength(1);
      const persisted = expectActivityLogProof(
        "voice.transport.opening-refused.reason",
        formatActivityLogProofLine(lines[0] ?? {}),
      );
      expect(persisted).toMatchObject({ transport: "live-dictation", reason });
      expect(persisted.correlationId).not.toBe(UNKNOWN_CORRELATION_ID);
      expect(JSON.stringify(persisted)).not.toContain("any-chat");
    },
  );

  it("drops every frame that arrives after the socket was refused", async () => {
    const sink = captureServerLog();
    const deps = liveDictationDeps();
    const plane = createVoiceLiveDictationPlane({ port: TEST_PORT, handlerDeps: () => deps });
    vi.useFakeTimers();
    const { req, socket } = fakeUpgrade();
    plane.handleUpgrade(req, socket, Buffer.alloc(0));

    await sendClientFrame(socket, "not json");
    await sendClientFrame(socket, "still not json");
    await sendClientFrame(socket, "and again");

    expect(socket.closeCodes()).toEqual([1008]);
    expect(openingRefusals(sink)).toHaveLength(1);
  });

  it("records the session cap with the socket's correlation id", async () => {
    const sink = captureServerLog();
    const deps = liveDictationDeps();
    const plane = createVoiceLiveDictationPlane({ port: TEST_PORT, handlerDeps: () => deps });
    vi.useFakeTimers();
    for (let n = 0; n < MAX_ACTIVE_LIVE_DICTATION_SESSIONS; n += 1) {
      const { req, socket } = fakeUpgrade();
      plane.handleUpgrade(req, socket, Buffer.alloc(0));
      await sendClientFrame(
        socket,
        liveSessionCreate({
          sessionId: `sess-live-${String(n)}`,
          idempotencyKey: `idem-${String(n)}`,
        }),
      );
      expect(socket.closeCodes()).toEqual([]);
    }

    const { req, socket } = fakeUpgrade();
    plane.handleUpgrade(req, socket, Buffer.alloc(0));
    await sendClientFrame(socket, liveSessionCreate({}));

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
      transport: "live-dictation",
      reason: "active-session-cap",
      observedCount: MAX_ACTIVE_LIVE_DICTATION_SESSIONS,
    });
    expect(persisted.correlationId).not.toBe(UNKNOWN_CORRELATION_ID);
  });

  it("resolves voice.live-dictation.initial-frame-timeout.deadline when no session.create frame arrives in time", () => {
    const sink = captureServerLog();
    const deps = liveDictationDeps();
    const plane = createVoiceLiveDictationPlane({
      port: TEST_PORT,
      handlerDeps: () => deps,
      initialFrameTimeoutMs: 1_000,
    });
    vi.useFakeTimers();

    const { req, socket } = fakeUpgrade();
    plane.handleUpgrade(req, socket, Buffer.alloc(0));
    expect(sink.events).toHaveLength(0);
    vi.advanceTimersByTime(1_000);

    const timeouts = sink.events.filter(
      (event) => event.op === "voice.live-dictation.initial-frame-timeout",
    );
    expect(timeouts).toHaveLength(1);
    const persisted = expectActivityLogProof(
      "voice.live-dictation.initial-frame-timeout.deadline",
      formatActivityLogProofLine(timeouts[0] ?? {}),
    );
    expect(persisted).toMatchObject({
      op: "voice.live-dictation.initial-frame-timeout",
      errorKind: "timeout",
      transport: "live-dictation",
    });
  });
});
