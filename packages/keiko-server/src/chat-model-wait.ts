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
    // Whether the frame reached the person's stream: `false` when the stream had already ended.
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
export function chatModelWaitTrace(
  write: (state: DesktopChatModelStatusState) => boolean,
  correlationId: string | undefined,
  log: Pick<ProcessServerLogSink, "write"> = processServerLogSink(),
): ChatModelWaitTrace {
  let waiting = false;
  const observer: GatewayRetryObserver = (notice: GatewayRetryNotice): void => {
    if (notice.kind === "settled") {
      // Any settled call ends the outage it waited through; a later call reports its own.
      const recovered = waiting && notice.outcome === "answered";
      waiting = false;
      if (recovered)
        recordChatModelStatus(log, correlationId, "recovered", write("recovered"), undefined);
      return;
    }
    if (waiting) return;
    waiting = true;
    recordChatModelStatus(log, correlationId, "retrying", write("retrying"), notice);
  };
  return { policy: { outagePolicy: "outage-window", retryObserver: observer } };
}

function recordChatModelStatus(
  log: Pick<ProcessServerLogSink, "write">,
  correlationId: string | undefined,
  state: DesktopChatModelStatusState,
  written: boolean,
  notice: Exclude<GatewayRetryNotice, { kind: "settled" }> | undefined,
): void {
  log.write(
    activityLogEvent(
      CHAT_STREAM_MODEL_STATUS_OPERATION,
      { level: "info", correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
      {
        state,
        ...triggerFields(notice),
        written,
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
