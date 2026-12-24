// Who ended a request: the caller that asked for it, or the request's own deadline. Chat
// calls, their retries and their waits for the provider ask here, so a caller's `AbortSignal.timeout` around an
// auxiliary call is never mistaken for a provider that stayed silent. Both fire a `TimeoutError`
// DOMException, so the reason's NAME says nothing; its identity does, because a composed signal
// carries the reason of the source that fired first.

import {
  CallerDeadlineError,
  CancelledError,
  TimeoutError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { OutboundHttpEgressError, type OutboundHttpEgressErrorCode } from "./http.js";

const OWN_DEADLINES = new WeakMap<AbortSignal, readonly AbortSignal[]>();

/** The signal one dispatched request runs under: its own deadlines and its caller's signal. */
export function requestSignal(
  deadlines: readonly AbortSignal[],
  caller: AbortSignal | undefined,
): AbortSignal {
  const signal = AbortSignal.any(caller === undefined ? [...deadlines] : [...deadlines, caller]);
  OWN_DEADLINES.set(signal, deadlines);
  return signal;
}

function endedByOwnDeadline(signal: AbortSignal): boolean {
  const deadlines = OWN_DEADLINES.get(signal) ?? [];
  return deadlines.some((deadline) => deadline.aborted && deadline.reason === signal.reason);
}

function isDeadlineReason(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "TimeoutError";
}

export interface AbortMessages {
  readonly timedOut: string;
  readonly cancelled: string;
}

/** The error of an aborted signal. A signal without own deadlines is the caller's alone. */
export function abortError(
  signal: AbortSignal,
  messages: AbortMessages,
  secrets: readonly string[] = [],
): CancelledError | TimeoutError {
  if (endedByOwnDeadline(signal)) return new TimeoutError(messages.timedOut, secrets);
  return isDeadlineReason(signal.reason)
    ? new CallerDeadlineError(messages.timedOut, secrets)
    : new CancelledError(messages.cancelled, secrets);
}

/** Whether an error says that the caller, and not the provider, ended the call. */
export function endedByCaller(error: unknown): boolean {
  return error instanceof CancelledError || error instanceof CallerDeadlineError;
}

/** The signal one adapter request was sent under, and the caller's own signal within it. */
export interface RequestSignals {
  readonly signal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
}

/**
 * Which side ended a request of the adapters that answer with a closed kind instead of throwing.
 * The composed signal carries the reason of the source that fired FIRST, so a provider that stayed
 * silent is still a timeout when the caller stops a moment later.
 */
export function requestAbortKind(signals: RequestSignals): "cancelled" | "timeout" | undefined {
  const { signal, callerSignal } = signals;
  if (!signal.aborted) return undefined;
  const callerWon = callerSignal?.aborted === true && Object.is(signal.reason, callerSignal.reason);
  return callerWon ? "cancelled" : "timeout";
}

const OUTBOUND_KINDS = {
  PROXY_UNREACHABLE: "proxy-unreachable",
  PROXY_AUTH_REQUIRED: "proxy-auth-required",
  PROXY_EGRESS_FAILED: "proxy-egress-failed",
  PROXY_BLOCKED_BY_POLICY: "proxy-blocked-by-policy",
  TLS_CA_FAILURE: "tls-ca-failure",
} as const satisfies Record<OutboundHttpEgressErrorCode, string>;

export type DispatchFailureKind =
  (typeof OUTBOUND_KINDS)[OutboundHttpEgressErrorCode] | "timeout" | "cancelled" | "transport";

/**
 * Why a dispatch failed. A typed egress refusal is the transport's own evidence, so a later abort
 * never turns a blocked proxy or a certificate failure into a routine cancellation or timeout.
 */
export function classifyDispatchError(
  error: unknown,
  signal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): DispatchFailureKind {
  if (error instanceof OutboundHttpEgressError) return OUTBOUND_KINDS[error.code];
  const ended = requestAbortKind({ signal, callerSignal });
  if (ended !== undefined) return ended;
  if (error instanceof DOMException && error.name === "TimeoutError") return "timeout";
  return "transport";
}
