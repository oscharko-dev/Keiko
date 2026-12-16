import {
  ContextOverflowError,
  CallerAttemptAdmissionError,
  completePartialStreamUsage,
  GatewayError,
  ProviderError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import type { GatewayCallRequest } from "./gateway.js";
import type { UsageMetadata } from "./types.js";

export { CallerAttemptAdmissionError } from "@oscharko-dev/keiko-security/errors/gateway";

type AttemptAdmission = NonNullable<GatewayCallRequest["attemptAdmission"]>;
export type AttemptAdmissionInput = Parameters<AttemptAdmission>[0];

/** Internal gateway-to-adapter handoff; callers' attempt admission still receives counts only. */
export const transportAttemptAdmission = Symbol("transportAttemptAdmission");
/** Provider health can observe a failed connection without treating it as dispatched spend. */
export const observeTransportFailure = Symbol("observeTransportFailure");

export interface TransportAttemptRequest extends GatewayCallRequest {
  readonly [observeTransportFailure]?: () => void;
  readonly [transportAttemptAdmission]?: (
    input: AttemptAdmissionInput,
    messages: GatewayCallRequest["messages"],
  ) => ReturnType<AttemptAdmission>;
}

export function settleCallerAttempt(
  reservation: ReturnType<NonNullable<GatewayCallRequest["attemptAdmission"]>>,
  usage: Pick<UsageMetadata, "promptTokens" | "completionTokens"> | undefined,
  dispatched: boolean,
  outputState: "observed" | "none" | "unknown" = usage === undefined ? "unknown" : "observed",
): void {
  reservation?.settle(usage, dispatched, outputState);
}

export function settleFailedCallerAttempt(
  reservation: ReturnType<NonNullable<GatewayCallRequest["attemptAdmission"]>>,
  failure: unknown,
  dispatched: boolean,
): void {
  settleCallerAttempt(
    reservation,
    failedCallerAttemptUsage(failure),
    dispatched,
    dispatched ? failedCallerOutputState(failure) : "none",
  );
}

export function callerAdmittedRequest(
  request: GatewayCallRequest,
  reservation: ReturnType<NonNullable<GatewayCallRequest["attemptAdmission"]>>,
): GatewayCallRequest {
  const limit = reservation?.maxOutputTokens;
  if (limit === undefined) return request;
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    (request.maxOutputTokens !== undefined && limit > request.maxOutputTokens)
  )
    throw new CallerAttemptAdmissionError("Caller output grant must narrow the requested cap");
  return { ...request, maxOutputTokens: limit };
}

function failedCallerOutputState(failure: unknown): "observed" | "none" | "unknown" {
  if (failure instanceof GatewayError && (failure.partialUsage?.completionTokens ?? 0) > 0)
    return "observed";
  if (failure instanceof ContextOverflowError && failure.partialUsage === undefined) return "none";
  if (
    failure instanceof ProviderError &&
    failure.httpStatus >= 400 &&
    failure.partialUsage === undefined
  )
    return "none";
  return "unknown";
}

function failedCallerAttemptUsage(
  failure: unknown,
): Pick<UsageMetadata, "promptTokens" | "completionTokens"> | undefined {
  return failure instanceof GatewayError
    ? completePartialStreamUsage(failure.partialUsage)
    : undefined;
}

export function onceCallerReservation(
  reservation: NonNullable<ReturnType<NonNullable<GatewayCallRequest["attemptAdmission"]>>>,
): typeof reservation {
  let settled = false;
  return {
    ...reservation,
    settle(usage, dispatched, outputState): void {
      if (settled) return;
      settled = true;
      reservation.settle(usage, dispatched, outputState);
    },
  };
}
