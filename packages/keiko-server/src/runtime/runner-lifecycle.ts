import {
  causeChain,
  createServerLogger,
  keikoStackFrames,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import type { EditorVerificationEventKind } from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";

const RUNNER_SUBSCRIBER_FAILED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runner.subscriber.failed",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "runtime.runner-lifecycle.createRunnerEventSubscriptions",
  fields: {
    runner: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["command", "verification"],
    },
    eventKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "run-started",
        "step-started",
        "step-completed",
        "run-completed",
        "run-cancelled",
        "run-failed",
      ],
    },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "timeline",
  failureClasses: ["runner-subscriber"],
  proofIds: ["runner.subscriber.failed.emitted-line"],
  releaseImpact: "patch",
});

export interface CancellableRunnerExecution {
  readonly controller: AbortController;
  cancelledByUser: boolean;
}

export function abortRunnerExecution(entry: CancellableRunnerExecution | undefined): boolean {
  if (entry === undefined) return false;
  entry.cancelledByUser = true;
  entry.controller.abort();
  return true;
}

interface RunnerEventSubscriptions<Event> {
  readonly subscribe: (listener: (event: Event) => void) => () => void;
  readonly emit: (event: Event, observation: RunnerSubscriberObservation) => void;
}

interface RunnerSubscriberObservation {
  readonly activityLog: ServerLogSink;
  readonly runner: "command" | "verification";
  readonly correlationId: string;
  readonly onSubscriberFailure?: () => void;
}

export function createRunnerEventSubscriptions<
  Event extends { readonly kind: EditorVerificationEventKind },
>(): RunnerEventSubscriptions<Event> {
  const listeners = new Set<(event: Event) => void>();
  return {
    subscribe: (listener): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    emit: (event, observation): void => {
      const eventKind = event.kind;
      [...listeners].forEach((listener) => {
        try {
          listener(event);
        } catch (error) {
          const logger = createServerLogger({ sink: observation.activityLog, level: "warn" });
          logger.warn(() =>
            activityLogEvent(
              RUNNER_SUBSCRIBER_FAILED,
              {
                correlationId: correlationIdOrUnknown(observation.correlationId),
                errorKind: "internal",
              },
              {
                runner: observation.runner,
                eventKind,
                frames: keikoStackFrames(error),
                causeChain: causeChain(error),
              },
            ),
          );
          observation.onSubscriberFailure?.();
        }
      });
    },
  };
}
