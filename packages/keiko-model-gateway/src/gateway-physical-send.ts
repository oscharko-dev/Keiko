import type { GatewayCallRequest } from "./gateway.js";

/**
 * The request as one physical provider send may carry it (#4698 review). Every HTTP request a call
 * sends passes here right before it goes out: the first attempt, each retry and correction, and a
 * compatibility re-dispatch inside one attempt. The caller's gate is awaited first (a paused run
 * holds here and ends the send by throwing), then the caller's message refresh is applied to the
 * messages this send would carry, so caller-placed context that went stale while the call waited
 * never rides along. A throw from either sends nothing.
 */
export async function physicalSendRequest<T extends GatewayCallRequest>(request: T): Promise<T> {
  await request.beforePhysicalSend?.(request.cancellationSignal);
  const refresh = request.refreshAttemptMessages;
  return refresh === undefined ? request : { ...request, messages: refresh(request.messages) };
}
