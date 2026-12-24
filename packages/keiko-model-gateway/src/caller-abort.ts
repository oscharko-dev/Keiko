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
