import type { Duplex } from "node:stream";
import type { WebSocket, RawData, WebSocketServer } from "ws";
import { resolveCorrelationId } from "./correlation.js";
import type { IncomingMessage } from "node:http";
import type { UiHandlerDeps } from "./deps.js";
import { isAllowedHost } from "./host-check.js";
import { isVoiceRealtimeCapable } from "./read-handlers.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { getServerLogger } from "./observability/index.js";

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

export function closeVoiceSockets(server: WebSocketServer): void {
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

export function acceptVoiceUpgrade(
  context: VoiceUpgradeContext,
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
  server.handleUpgrade(req, socket, head, (ws) => {
    onConnection(ws, deps, correlationId);
  });
  return true;
}

export type VoiceUpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;

export function createVoiceUpgradeHandler(
  context: VoiceUpgradeContext,
  server: WebSocketServer,
  matches: (req: IncomingMessage) => boolean,
  onConnection: (ws: WebSocket, deps: UiHandlerDeps, correlationId: string) => void,
): VoiceUpgradeHandler {
  return (req, socket, head) =>
    matches(req) && acceptVoiceUpgrade(context, server, req, socket, head, onConnection);
}

// The registrations below are shared by both voice transports (dialogue control and live dictation).
// Their registrations are the canonical live-dictation admission operations (the `emitter` label is
// part of the canonical contract and is kept verbatim); voice control reuses them rather than
// adding an operation, so a refused or timed-out control socket is told apart by its correlation id.
const VOICE_CAPACITY_REJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "voice.live-dictation.capacity-rejected",
  category: "http",
  owner: "keiko-server",
  emitter: "voice-live-dictation.rejectForCapacity",
  fields: {
    observedCount: { type: "integer", dataClass: "count", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["active-session-cap", "socket-cap"],
    },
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
  emitter: "voice-live-dictation.startInitialFrameDeadline",
  fields: {},
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["voice-live-dictation-admission"],
  proofIds: ["voice.live-dictation.initial-frame-timeout.deadline"],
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
export function closeRejectedSocket(ws: WebSocket, code: number, reason: string): void {
  ws.on("error", () => {
    // NOOP — swallow protocol errors on a socket we are already rejecting.
  });
  ws.close(code, reason);
  const terminateTimer = setTimeout(() => {
    try {
      ws.terminate();
    } catch {
      // NOOP — terminate is best-effort; a socket already gone is fine.
    }
  }, VOICE_REJECT_TERMINATE_TIMEOUT_MS);
  ws.on("close", () => {
    clearTimeout(terminateTimer);
  });
}

export function rejectVoiceSocketForCapacity(
  ws: WebSocket,
  correlationId: string,
  reason: "active-session-cap" | "socket-cap",
  observedCount: number,
  closeReason: string,
): void {
  getServerLogger().info(
    activityLogEvent(
      VOICE_CAPACITY_REJECTED_OPERATION,
      { correlationId, errorKind: "rate-limited" },
      { reason, observedCount },
    ),
  );
  closeRejectedSocket(ws, 1013, closeReason);
}

// Starts the first-frame deadline for a freshly upgraded socket. The caller clears the returned
// timer once a valid opening frame arrives or the socket closes.
export function startVoiceInitialFrameDeadline(
  ws: WebSocket,
  correlationId: string,
  timeoutMs: number,
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    getServerLogger().info(
      activityLogEvent(
        VOICE_INITIAL_FRAME_TIMEOUT_OPERATION,
        { correlationId, errorKind: "timeout" },
        {},
      ),
    );
    closeRejectedSocket(ws, 1008, "initial session frame deadline exceeded");
  }, timeoutMs);
  timer.unref();
  return timer;
}
