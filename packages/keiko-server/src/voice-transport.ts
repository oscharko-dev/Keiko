import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket, type RawData } from "ws";
import { resolveCorrelationId, UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
import type { IncomingMessage } from "node:http";
import type { UiHandlerDeps } from "./deps.js";
import { isAllowedHost } from "./host-check.js";
import { isVoiceRealtimeCapable } from "./read-handlers.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { getServerLogger } from "./observability/index.js";
import { checkBffRouteAuthority } from "./bff-route-authority.js";
import {
  requestStreamAuthority,
  requestStreamOwner,
  SSE_AUTHORITY_WATCH_INTERVAL_MS,
} from "./sse-write.js";

export function rawDataToString(data: RawData, isBinary: boolean): string | undefined {
  if (isBinary) {
    return undefined;
  }
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

export function rawDataByteLength(data: RawData): number {
  if (typeof data === "string") return Buffer.byteLength(data, "utf8");
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  }
  return Buffer.from(data).byteLength;
}

function closeVoiceSockets(server: WebSocketServer): void {
  for (const client of server.clients) client.close(1001, "server shutting down");
  server.close();
}

// Both voice transports require a browser Origin, an allowed loopback Host/Origin pair,
// and the full realtime capability. Preserve the short-circuit order of these gates.
export function isVoiceUpgradeAllowed(
  req: IncomingMessage,
  port: number,
  deps: UiHandlerDeps,
): boolean {
  return (
    typeof req.headers.origin === "string" &&
    isAllowedHost(req, port) &&
    isVoiceRealtimeCapable(deps)
  );
}

interface VoiceUpgradeContext {
  readonly port: number;
  readonly handlerDeps: () => UiHandlerDeps;
}

// The all-open socket ceiling of one transport, enforced at the HTTP upgrade boundary.
export interface VoiceUpgradeCeiling {
  readonly transport: VoiceSocketTransport;
  readonly maxOpenSockets: number;
}

export function acceptVoiceUpgrade(
  context: VoiceUpgradeContext,
  spec: VoiceSocketPlaneSpec,
  server: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  onConnection: (ws: WebSocket, deps: UiHandlerDeps, correlationId: string) => void,
): boolean {
  const deps = context.handlerDeps();
  if (!isVoiceUpgradeAllowed(req, context.port, deps)) return false;
  // Resolve once so every later negotiation diagnostic retains the same request identity.
  const correlationId = resolveCorrelationId(req);
  if (!checkBffRouteAuthority(deps, req, spec)) {
    endUpgrade(
      socket,
      [
        "HTTP/1.1 401 Unauthorized",
        "Connection: close",
        `X-Keiko-Correlation-Id: ${correlationId}`,
        "Content-Length: 0",
        "",
        "",
      ].join("\r\n"),
    );
    return true;
  }
  // The ceiling is checked before ws sees the upgrade: a refused overflow never allocates or tracks
  // a WebSocket and never arms a close or terminate timer. The count includes this attempt.
  const observedCount = server.clients.size + 1;
  if (voiceSocketExceedsCap(observedCount, spec.maxOpenSockets)) {
    refuseVoiceUpgradeForCapacity(socket, correlationId, spec.transport, observedCount);
    return true;
  }
  server.handleUpgrade(req, socket, head, (ws) => {
    bindVoiceSocketToSession(ws, req, spec.transport, correlationId);
    onConnection(ws, deps, correlationId);
  });
  return true;
}

const voiceSocketOwners = new WeakMap<WebSocket, string>();
const voiceSocketAuthorities = new WeakMap<WebSocket, () => boolean>();

/** The browser session a voice socket was admitted on; a resumed voice session must match it. */
export function voiceSocketOwner(ws: WebSocket): string | undefined {
  return voiceSocketOwners.get(ws);
}

/**
 * Whether the browser session a voice socket was admitted on is still live. It outlives the socket,
 * so a negotiation retained for a reconnect ends with its browser session, not only with its TTL.
 */
export function voiceSocketAuthority(ws: WebSocket): (() => boolean) | undefined {
  return voiceSocketAuthorities.get(ws);
}

/** The close code a voice socket ends with once the browser session that opened it has ended. */
export const VOICE_SESSION_ENDED_CLOSE_CODE = 1008;

/**
 * ADR-0141: a voice socket carries the browser session that opened it for its whole life. Once that
 * session is revoked or expired, no further frame reaches the transport and the socket closes within
 * one watch interval, which also ends its pending negotiation; heartbeats never renew the session.
 */
function bindVoiceSocketToSession(
  ws: WebSocket,
  req: IncomingMessage,
  transport: VoiceSocketTransport,
  correlationId: string,
): void {
  const live = requestStreamAuthority(req);
  if (live === undefined) return;
  const owner = requestStreamOwner(req);
  if (owner !== undefined) voiceSocketOwners.set(ws, owner);
  voiceSocketAuthorities.set(ws, live);
  const end = (): void => {
    clearInterval(timer);
    if (isRejectedVoiceSocket(ws)) return;
    getServerLogger().info(
      activityLogEvent(
        VOICE_SESSION_AUTHORITY_ENDED_OPERATION,
        { correlationId, errorKind: "authority-denied" },
        { transport },
      ),
    );
    closeRejectedSocket(ws, VOICE_SESSION_ENDED_CLOSE_CODE, "browser session ended", correlationId);
  };
  const timer = setInterval(() => {
    if (!live()) end();
  }, SSE_AUTHORITY_WATCH_INTERVAL_MS);
  timer.unref();
  ws.once("close", () => {
    clearInterval(timer);
  });
  const emit = ws.emit.bind(ws);
  ws.emit = (event: string | symbol, ...args: unknown[]): boolean => {
    if (event === "message" && !live()) {
      end();
      return false;
    }
    return emit(event, ...args);
  };
  // Asynchronous provider output (a negotiation answer, a transcript) goes through the same gate:
  // nothing reaches a socket whose browser session has ended, even between two watch ticks.
  const send = ws.send.bind(ws) as (...args: unknown[]) => void;
  ws.send = ((...args: unknown[]): void => {
    if (!live()) {
      end();
      return;
    }
    send(...args);
  }) as WebSocket["send"];
}

export type VoiceUpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;

// What one voice transport fixes about its sockets: the ceiling, the largest frame, the liveness
// sweep interval and the upgrade requests it owns.
export interface VoiceSocketPlaneSpec extends VoiceUpgradeCeiling {
  readonly authority: "human";
  readonly pattern: string;
  readonly maxFrameBytes: number;
  readonly heartbeatIntervalMs: number;
  readonly matches: (req: IncomingMessage) => boolean;
}

export interface VoiceSocketPlane {
  readonly server: WebSocketServer;
  readonly handleUpgrade: VoiceUpgradeHandler;
  // Starts the liveness sweep on the first call; later calls change nothing.
  readonly startHeartbeat: (sweep: () => void) => void;
  // Shutdown: stops the sweep and closes every socket.
  readonly close: () => void;
}

interface VoiceHeartbeat {
  readonly start: (sweep: () => void) => void;
  readonly stop: () => void;
}

function createVoiceHeartbeat(intervalMs: number): VoiceHeartbeat {
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    start: (sweep): void => {
      if (timer !== undefined) return;
      timer = setInterval(sweep, intervalMs);
      // Do not keep the Node process alive solely for the heartbeat.
      timer.unref();
    },
    stop: (): void => {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
    },
  };
}

// The socket server of one voice transport, the upgrade handler that admits into it and its
// liveness sweep. Both transports build theirs here, so the ceiling is checked the same way for each.
export function createVoiceSocketPlane(
  context: VoiceUpgradeContext,
  spec: VoiceSocketPlaneSpec,
  onConnection: (ws: WebSocket, deps: UiHandlerDeps, correlationId: string) => void,
): VoiceSocketPlane {
  const server = new WebSocketServer({ maxPayload: spec.maxFrameBytes, noServer: true });
  const heartbeat = createVoiceHeartbeat(spec.heartbeatIntervalMs);
  return {
    server,
    handleUpgrade: (req, socket, head) =>
      spec.matches(req) &&
      acceptVoiceUpgrade(context, spec, server, req, socket, head, onConnection),
    startHeartbeat: heartbeat.start,
    close: (): void => {
      heartbeat.stop();
      closeVoiceSockets(server);
    },
  };
}

// Both voice transports (dialogue control and live dictation) admit a socket through the helpers
// below and report a refusal on the same two operations. The operation names predate voice control's
// use of them; the `transport` field says which transport refused the socket.
const VOICE_TRANSPORT_VALUES = ["control", "live-dictation"] as const;
export type VoiceSocketTransport = (typeof VOICE_TRANSPORT_VALUES)[number];
const TRANSPORT_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
  values: VOICE_TRANSPORT_VALUES,
} as const;

const VOICE_CAPACITY_REJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "voice.live-dictation.capacity-rejected",
  category: "http",
  owner: "keiko-server",
  emitter: "voice-transport.recordVoiceCapacityRejection",
  fields: {
    observedCount: { type: "integer", dataClass: "count", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["active-session-cap", "socket-cap"],
    },
    transport: TRANSPORT_FIELD,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["voice-live-dictation-admission"],
  proofIds: ["voice.live-dictation.capacity-rejected.count"],
  releaseImpact: "patch",
});

const VOICE_INITIAL_FRAME_TIMEOUT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "voice.live-dictation.initial-frame-timeout",
  category: "http",
  owner: "keiko-server",
  emitter: "voice-transport.startVoiceInitialFrameDeadline",
  fields: { transport: TRANSPORT_FIELD },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["voice-live-dictation-admission"],
  proofIds: ["voice.live-dictation.initial-frame-timeout.deadline"],
  releaseImpact: "patch",
});

// Every cause for which a transport refuses a socket's opening frame. The vocabulary is closed: a
// refusal records which cause fired, never anything the frame carried.
const VOICE_OPENING_REFUSAL_REASONS = [
  "invalid-opening-frame",
  "expected-session-create",
  "dialogue-fields-not-accepted",
  "invalid-session-identifiers",
  "profile-mismatch",
  "invalid-transcription-language",
  "missing-chat-context",
  "unknown-chat-context",
  "idempotency-mismatch",
  "session-already-attached",
] as const;
export type VoiceOpeningRefusalReason = (typeof VOICE_OPENING_REFUSAL_REASONS)[number];

// The close each cause answers with and the closed failure kind it is recorded under.
const OPENING_REFUSALS: Readonly<
  Record<
    VoiceOpeningRefusalReason,
    { readonly code: number; readonly text: string; readonly errorKind: ActivityLogErrorKind }
  >
> = {
  "invalid-opening-frame": {
    code: 1008,
    text: "invalid opening frame",
    errorKind: "invalid-request",
  },
  "expected-session-create": {
    code: 1008,
    text: "expected session.create",
    errorKind: "invalid-request",
  },
  "dialogue-fields-not-accepted": {
    code: 1008,
    text: "dialogue fields are not accepted",
    errorKind: "invalid-request",
  },
  "invalid-session-identifiers": {
    code: 1008,
    text: "invalid session identifiers",
    errorKind: "invalid-request",
  },
  "profile-mismatch": {
    code: 1008,
    text: "profile/negotiation mismatch",
    errorKind: "invalid-request",
  },
  "invalid-transcription-language": {
    code: 1008,
    text: "invalid transcription language",
    errorKind: "invalid-request",
  },
  "missing-chat-context": {
    code: 1008,
    text: "missing chat context",
    errorKind: "invalid-request",
  },
  "unknown-chat-context": {
    code: 1008,
    text: "unknown chat context",
    errorKind: "invalid-request",
  },
  "idempotency-mismatch": {
    code: 1008,
    text: "idempotency binding mismatch",
    errorKind: "conflict",
  },
  "session-already-attached": {
    code: 1013,
    text: "session already attached",
    errorKind: "rate-limited",
  },
};

const VOICE_OPENING_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "voice.transport.opening-refused",
  category: "http",
  owner: "keiko-server",
  emitter: "voice-transport.rejectVoiceOpening",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: VOICE_OPENING_REFUSAL_REASONS,
    },
    transport: TRANSPORT_FIELD,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["voice-live-dictation-admission"],
  proofIds: ["voice.transport.opening-refused.reason"],
  releaseImpact: "patch",
});

const VOICE_SESSION_AUTHORITY_ENDED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "voice.transport.session-authority-ended",
  category: "http",
  owner: "keiko-server",
  emitter: "voice-transport.bindVoiceSocketToSession",
  fields: { transport: TRANSPORT_FIELD },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["voice-live-dictation-admission"],
  proofIds: ["voice.transport.session-authority-ended.close"],
  releaseImpact: "patch",
});

// A pre-session socket that never sends its opening frame is closed after this deadline.
export const VOICE_INITIAL_FRAME_TIMEOUT_MS = 5_000;
// A rejected socket that ignores the close handshake would otherwise pin the server for ws's
// default 30 s close timeout. Terminate after 2 s if the client has not acknowledged.
export const VOICE_REJECT_TERMINATE_TIMEOUT_MS = 2_000;

// Pure transport-ceiling predicate. The count includes the just-admitted WebSocket.
export function voiceSocketExceedsCap(openSocketCount: number, maxOpenSockets: number): boolean {
  return openSocketCount > maxOpenSockets;
}

// ws 8.x emits 'error' on the WebSocket for a protocol error during close; an unhandled event
// terminates the Node process. Attach a NOOP listener before close(), then fall back to
// terminate() after a bounded grace so a stuck rejected socket cannot pin the server for ws's
// default 30 s close-timeout.
const rejectedSockets = new WeakSet<WebSocket>();

// True once a socket was refused. A peer that ignores the close handshake can keep sending frames
// until the terminate grace ends; its message handler drops them instead of working on them.
export function isRejectedVoiceSocket(ws: WebSocket): boolean {
  return rejectedSockets.has(ws);
}

export function closeRejectedSocket(
  ws: WebSocket,
  code: number,
  reason: string,
  correlationId: string = UNKNOWN_CORRELATION_ID,
): void {
  // One refusal per socket: a second call would add listeners and a timer for every frame a peer
  // sends after it was refused.
  if (rejectedSockets.has(ws)) return;
  rejectedSockets.add(ws);
  ws.on("error", () => {
    // NOOP — swallow protocol errors on a socket we are already rejecting.
  });
  ws.close(code, reason);
  const terminateTimer = setTimeout(() => {
    try {
      ws.terminate();
    } catch (error) {
      // Terminate is best-effort and the socket is already refused; the failure is recorded so a
      // socket that could not be torn down is visible, and it never reaches the timer's caller.
      emitServerDiagnostic(
        undefined,
        serverDiagnosticFromError({
          correlationId,
          operation: "voice.transport.terminate-rejected-socket",
          source: "voice.transport",
          error,
          redact: (): string => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
        }),
      );
    }
  }, VOICE_REJECT_TERMINATE_TIMEOUT_MS);
  terminateTimer.unref();
  ws.on("close", () => {
    clearTimeout(terminateTimer);
  });
}

interface VoiceCapacityRefusal {
  readonly transport: VoiceSocketTransport;
  readonly reason: "active-session-cap" | "socket-cap";
  readonly observedCount: number;
}

function recordVoiceCapacityRejection(correlationId: string, refusal: VoiceCapacityRefusal): void {
  getServerLogger().info(
    activityLogEvent(
      VOICE_CAPACITY_REJECTED_OPERATION,
      { correlationId, errorKind: "rate-limited" },
      refusal,
    ),
  );
}

export function rejectVoiceSocketForCapacity(
  ws: WebSocket,
  correlationId: string,
  refusal: VoiceCapacityRefusal,
  closeReason: string,
): void {
  recordVoiceCapacityRejection(correlationId, refusal);
  closeRejectedSocket(ws, 1013, closeReason, correlationId);
}

const VOICE_UPGRADE_CAPACITY_RESPONSE = [
  "HTTP/1.1 503 Service Unavailable",
  "Connection: close",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Length: 0",
  "",
  "",
].join("\r\n");

// Refuses an upgrade that would exceed the all-open socket ceiling with a plain HTTP answer on the
// raw socket, before any WebSocket exists for it.
function refuseVoiceUpgradeForCapacity(
  socket: Duplex,
  correlationId: string,
  transport: VoiceSocketTransport,
  observedCount: number,
): void {
  recordVoiceCapacityRejection(correlationId, {
    transport,
    reason: "socket-cap",
    observedCount,
  });
  endUpgrade(socket, VOICE_UPGRADE_CAPACITY_RESPONSE);
}

function endUpgrade(socket: Duplex, response: string): void {
  socket.on("error", () => {
    socket.destroy();
  });
  socket.once("finish", () => {
    socket.destroy();
  });
  socket.end(response);
}

// Refuses a socket's opening frame: records the closed cause under the socket's correlation id, then
// closes the socket. The record carries no frame content and no identifier from the frame.
export function rejectVoiceOpening(
  ws: WebSocket,
  correlationId: string,
  transport: VoiceSocketTransport,
  reason: VoiceOpeningRefusalReason,
): void {
  const refusal = OPENING_REFUSALS[reason];
  getServerLogger().info(
    activityLogEvent(
      VOICE_OPENING_REFUSED_OPERATION,
      { correlationId, errorKind: refusal.errorKind },
      { transport, reason },
    ),
  );
  closeRejectedSocket(ws, refusal.code, refusal.text, correlationId);
}

// Starts the first-frame deadline for a freshly upgraded socket. The caller clears the returned
// timer once a valid opening frame arrives or the socket closes.
export function startVoiceInitialFrameDeadline(
  ws: WebSocket,
  correlationId: string,
  transport: VoiceSocketTransport,
  timeoutMs: number,
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    // A socket already refused (for example for an invalid opening frame just before the deadline)
    // has its outcome; a second timeout line would report one socket twice.
    if (isRejectedVoiceSocket(ws)) return;
    getServerLogger().info(
      activityLogEvent(
        VOICE_INITIAL_FRAME_TIMEOUT_OPERATION,
        { correlationId, errorKind: "timeout" },
        { transport },
      ),
    );
    closeRejectedSocket(ws, 1008, "initial session frame deadline exceeded", correlationId);
  }, timeoutMs);
  timer.unref();
  return timer;
}
