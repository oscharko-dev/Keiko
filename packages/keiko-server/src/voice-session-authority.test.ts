// ADR-0141 (#4673): a voice socket lives only as long as the browser session that opened it. These
// pins drive both voice planes through their real upgrade entry point with the real session
// registry; only the byte transport is fake.
import { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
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
import {
  FakeVoiceUpgradeSocket,
  sendClientFrame,
} from "../../../tests/support/voice-upgrade-socket.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { SSE_AUTHORITY_WATCH_INTERVAL_MS } from "./sse-write.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import {
  createVoiceLiveDictationPlane,
  VOICE_LIVE_TRANSCRIBE_PATH,
} from "./voice-live-dictation.js";
import { createVoiceControlPlane, VOICE_CONTROL_PATH } from "./voice-realtime.js";
import { VOICE_SESSION_ENDED_CLOSE_CODE } from "./voice-transport.js";

const TEST_PORT = 41_997;
const TEST_WS_KEY = Buffer.from("the sample nonce").toString("base64");
const IDLE_TTL_MS = 60_000;

const REALTIME_CAPABLE_CONFIG: GatewayConfig = {
  providers: [
    {
      modelId: "keiko-realtime",
      baseUrl: "https://realtime.example.com",
      apiKey: "rt-test-value-not-a-credential",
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

interface Plane {
  readonly handleUpgrade: (
    req: IncomingMessage,
    socket: FakeVoiceUpgradeSocket,
    head: Buffer,
  ) => boolean;
}

interface PlaneCase {
  readonly transport: "live-dictation" | "control";
  readonly path: string;
  readonly create: (deps: UiHandlerDeps) => Plane;
}

const PLANES: readonly PlaneCase[] = [
  {
    transport: "live-dictation",
    path: VOICE_LIVE_TRANSCRIBE_PATH,
    create: (deps) => createVoiceLiveDictationPlane({ port: TEST_PORT, handlerDeps: () => deps }),
  },
  {
    transport: "control",
    path: VOICE_CONTROL_PATH,
    create: (deps) => createVoiceControlPlane({ port: TEST_PORT, handlerDeps: () => deps }),
  },
];

function upgrade(
  path: string,
  cookie: string,
): {
  readonly req: IncomingMessage;
  readonly socket: FakeVoiceUpgradeSocket;
} {
  const socket = new FakeVoiceUpgradeSocket();
  const req = new IncomingMessage(socket as unknown as Socket);
  req.method = "GET";
  req.url = path;
  req.headers = {
    host: `127.0.0.1:${String(TEST_PORT)}`,
    origin: `http://127.0.0.1:${String(TEST_PORT)}`,
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-key": TEST_WS_KEY,
    cookie,
    "sec-websocket-version": "13",
  };
  return { req, socket };
}

function harness(planeCase: PlaneCase): {
  readonly sink: BufferedServerLogSink;
  readonly socket: FakeVoiceUpgradeSocket;
  readonly signOut: () => void;
  readonly rotate: () => string;
  readonly setNow: (value: number) => void;
} {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  let now = 0;
  const paired = createPairedBrowserFixture({ now: () => now, idleTtlMs: IDLE_TTL_MS });
  const deps: UiHandlerDeps = {
    codingAppSessionChannel: paired.channel,
    config: REALTIME_CAPABLE_CONFIG,
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
  };
  const { req, socket } = upgrade(planeCase.path, paired.cookie);
  expect(planeCase.create(deps).handleUpgrade(req, socket, Buffer.alloc(0))).toBe(true);
  expect(socket.writtenText()).toMatch(/^HTTP\/1\.1 101 /u);
  return {
    sink,
    socket,
    signOut: (): void => {
      paired.channel.signOut(paired.cookie.slice(paired.cookie.indexOf("=") + 1));
    },
    rotate: (): string => {
      const rotated = paired.channel.rotate(paired.cookie.slice(paired.cookie.indexOf("=") + 1));
      if (!rotated.rotated) throw new Error("expected the idle proof to rotate");
      return `${paired.cookie.slice(0, paired.cookie.indexOf("="))}=${rotated.cookieToken}`;
    },
    setNow: (value): void => {
      now = value;
    },
  };
}

function ops(sink: BufferedServerLogSink, op: string): BufferedServerLogSink["events"] {
  return sink.events.filter((event) => event.op === op);
}

afterEach(() => {
  resetServerLogger();
  vi.useRealTimers();
});

describe.each(PLANES)("$transport socket bound to its browser session (ADR-0141)", (planeCase) => {
  it("processes no frame after sign-out and closes with one body-free line", async () => {
    vi.useFakeTimers();
    const { sink, socket, signOut } = harness(planeCase);
    signOut();

    await sendClientFrame(socket, "not json");

    expect(socket.closeCodes()).toEqual([VOICE_SESSION_ENDED_CLOSE_CODE]);
    // The frame never reached the transport: a processed frame would have been refused here.
    expect(ops(sink, "voice.transport.opening-refused")).toEqual([]);
    const lines = ops(sink, "voice.transport.session-authority-ended");
    expect(lines).toHaveLength(1);
    const persisted = expectActivityLogProof(
      "voice.transport.session-authority-ended.close",
      formatActivityLogProofLine(lines[0] ?? {}),
    );
    expect(persisted).toMatchObject({
      transport: planeCase.transport,
      errorKind: "authority-denied",
    });
    await sendClientFrame(socket, "still not json");
    expect(socket.closeCodes()).toEqual([VOICE_SESSION_ENDED_CLOSE_CODE]);
    expect(ops(sink, "voice.transport.session-authority-ended")).toHaveLength(1);
  });

  it("closes an idle socket at its session's expiry without any frame renewing it", () => {
    vi.useFakeTimers();
    const { sink, socket, setNow } = harness(planeCase);
    vi.advanceTimersByTime(SSE_AUTHORITY_WATCH_INTERVAL_MS);
    expect(socket.closeCodes()).toEqual([]);

    setNow(IDLE_TTL_MS);
    vi.advanceTimersByTime(SSE_AUTHORITY_WATCH_INTERVAL_MS);

    expect(socket.closeCodes()).toEqual([VOICE_SESSION_ENDED_CLOSE_CODE]);
    expect(ops(sink, "voice.transport.session-authority-ended")).toHaveLength(1);
  });

  it("closes a socket admitted on a rotated proof", () => {
    vi.useFakeTimers();
    const { sink, socket, rotate } = harness(planeCase);
    rotate();
    vi.advanceTimersByTime(SSE_AUTHORITY_WATCH_INTERVAL_MS);

    expect(socket.closeCodes()).toEqual([VOICE_SESSION_ENDED_CLOSE_CODE]);
    expect(ops(sink, "voice.transport.session-authority-ended")).toHaveLength(1);
  });
});
