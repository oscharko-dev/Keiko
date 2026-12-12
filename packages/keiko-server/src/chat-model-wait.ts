// Owner decision 2026-12-12: at peak hours a customer's model gateway (LiteLLM, Azure) answers from
// fast to very slow, and an overloaded one refuses with 429/503 for minutes. A Chat turn must stay
// attached and keep waiting, as a coding turn does (#3873): it rides out such an outage under the
// gateway's outage window, only BEFORE any answer text reached the person (the gateway never
// replays a stream that committed content), and the person can cancel at any time.
//
// While the gateway retries or waits for the provider, the Chat says so calmly instead of looking
// stuck: the turn's stream carries one `model-status` frame when the wait begins (`retrying`) and
// one when the gateway answers again (`recovered`). Each frame is recorded on
// `chat.stream.model-status`, so the status the person saw can be rebuilt from the log. Counts and
// closed words only.
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { DesktopChatModelStatusState } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  GatewayCallRequest,
  GatewayRetryNotice,
  GatewayRetryObserver,
} from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { processServerLogSink, type ProcessServerLogSink } from "./process-log-sink.js";

export const CHAT_STREAM_MODEL_STATUS_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.stream.model-status",
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-model-wait.recordChatModelStatus",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["retrying", "recovered"],
    },
    // What the `retrying` frame followed: a scheduled retry of a failed provider attempt (counted
    // from 1), or an admission held by the circuit breaker or a provider cooldown. Joins the
    // `gateway.retry.scheduled` / `gateway.circuit.wait` line of the same correlation id.
    trigger: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["retry-scheduled", "admission-wait"],
    },
    attempt: { type: "integer", dataClass: "count", required: false },
    // Where the state went (Codex review #12): a `model-status` frame on a streamed turn's stream,
    // or the status a buffered request's window polls. A polled status is stored, not transmitted:
    // the window may read it or not before it clears.
    delivery: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["stream-frame", "polled-status"],
    },
    // `stream-frame`: whether the frame reached the person's stream (`false` when the stream had
    // already ended). `polled-status`: whether the state was stored for the window to read.
    written: { type: "boolean", dataClass: "closed-enum", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-model-wait"],
  proofIds: ["chat.stream.model-status.emitted-line"],
  releaseImpact: "patch",
});

export const CHAT_STREAM_QUEUED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.stream.queued",
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-model-wait.recordQueuedChatStream",
  fields: {
    // `opened`: the turn still waited (behind the same chat's running turn, or for the model's
    // readiness) after `waitedMs`, so its stream opened and kept the connection alive.
    state: { type: "string", dataClass: "closed-enum", required: true, values: ["opened"] },
    waitedMs: { type: "integer", dataClass: "duration", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-model-wait"],
  proofIds: ["chat.stream.queued.emitted-line"],
  releaseImpact: "patch",
});

/** Records that a queued streamed turn opened its stream while it still waited. */
export function recordQueuedChatStream(
  correlationId: string | undefined,
  waitedMs: number,
  log: Pick<ProcessServerLogSink, "write"> = processServerLogSink(),
): void {
  log.write(
    activityLogEvent(
      CHAT_STREAM_QUEUED_OPERATION,
      { level: "info", correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
      { state: "opened", waitedMs, completeness: "complete", loss: "none" },
    ),
  );
}

/**
 * A Chat model call rides out a gateway outage (owner decision 2026-12-12): buffered sends and
 * regenerations wait like a streamed turn, retrying only retryable failures before content and
 * honouring `Retry-After`. A streamed turn adds its own observer. Knowledge-grounded answers are
 * wrapped too: the gateway names each retry to their synthesis grant, which counts logical
 * synthesis attempts, so an outage never spends the second synthesis call.
 */
export function withChatOutageWindow(model: ModelPort): ModelPort {
  const { callStream } = model;
  return {
    call: (request, signal) => model.call({ ...request, outagePolicy: "outage-window" }, signal),
    ...(callStream === undefined
      ? {}
      : {
          callStream: (request, signal) =>
            callStream.call(model, { ...request, outagePolicy: "outage-window" }, signal),
        }),
  };
}

/** The request fields that let a Chat turn ride out a gateway outage and hear it. */
export type ChatModelWaitPolicy = Pick<GatewayCallRequest, "outagePolicy" | "retryObserver">;

export interface ChatModelWaitTrace {
  /** Spread into the turn's gateway request. */
  readonly policy: ChatModelWaitPolicy;
}

/**
 * The turn's ear on the gateway's outage. `write` puts one `model-status` frame on the turn's
 * stream and returns whether it was written. The observer runs inside the gateway's retry loop,
 * synchronously; a failure is recorded on the gateway's own `gateway.retry.observer-failed` line
 * and never changes the call.
 */
export type ChatModelStatusDelivery = "stream-frame" | "polled-status";

export function chatModelWaitTrace(
  write: (state: DesktopChatModelStatusState) => boolean,
  correlationId: string | undefined,
  delivery: ChatModelStatusDelivery = "stream-frame",
  log: Pick<ProcessServerLogSink, "write"> = processServerLogSink(),
): ChatModelWaitTrace {
  const record = (
    state: DesktopChatModelStatusState,
    notice: Exclude<GatewayRetryNotice, { kind: "settled" }> | undefined,
  ): void => {
    recordChatModelStatus(log, correlationId, { state, delivery, written: write(state) }, notice);
  };
  let waiting = false;
  const observer: GatewayRetryObserver = (notice: GatewayRetryNotice): void => {
    if (notice.kind === "settled") {
      // Any settled call ends the outage it waited through; a later call reports its own.
      const recovered = waiting && notice.outcome === "answered";
      waiting = false;
      if (recovered) record("recovered", undefined);
      return;
    }
    if (waiting) return;
    waiting = true;
    record("retrying", notice);
  };
  return { policy: { outagePolicy: "outage-window", retryObserver: observer } };
}

function recordChatModelStatus(
  log: Pick<ProcessServerLogSink, "write">,
  correlationId: string | undefined,
  status: {
    readonly state: DesktopChatModelStatusState;
    readonly delivery: ChatModelStatusDelivery;
    readonly written: boolean;
  },
  notice: Exclude<GatewayRetryNotice, { kind: "settled" }> | undefined,
): void {
  log.write(
    activityLogEvent(
      CHAT_STREAM_MODEL_STATUS_OPERATION,
      { level: "info", correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
      {
        state: status.state,
        ...triggerFields(notice),
        delivery: status.delivery,
        written: status.written,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function triggerFields(notice: Exclude<GatewayRetryNotice, { kind: "settled" }> | undefined): {
  readonly trigger?: "retry-scheduled" | "admission-wait";
  readonly attempt?: number;
} {
  if (notice === undefined) return {};
  return notice.kind === "scheduled"
    ? { trigger: "retry-scheduled", attempt: notice.attempt }
    : { trigger: "admission-wait" };
}
