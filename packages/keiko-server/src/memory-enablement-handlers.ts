import { parseUpdateMemoryEnablementWire } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { readJsonRequestBodyOutcome } from "./bounded-request-body.js";
import { correlationIdOrUnknown } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { memoryEnablement } from "./memory-enablement.js";
import { logMemoryPersonSwitchChanged } from "./memory-enablement-log.js";
import { stopPendingMemoryLearning } from "./memory-learning.js";
import { processServerLogSink } from "./process-log-sink.js";
import { errorBody, type RouteContext, type RouteResult } from "./routes.js";

const MAX_ENABLEMENT_BODY_BYTES = 256;

export function handleGetMemoryEnablement(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const chat = ctx.url.searchParams.get("chat");
  if (chat !== null && chat !== "on" && chat !== "off") {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "chat must be on or off.", ctx.correlationId),
    };
  }
  return { status: 200, body: memoryEnablement(deps, chat === null ? undefined : chat === "on") };
}

export async function handlePutMemoryEnablement(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const outcome = await readJsonRequestBodyOutcome(
    ctx.req,
    MAX_ENABLEMENT_BODY_BYTES,
    ctx.correlationId,
  );
  if (outcome.kind === "rejected") return outcome.response;
  const update = parseUpdateMemoryEnablementWire(outcome.value);
  if (update === undefined) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "Invalid memory switch update.", ctx.correlationId),
    };
  }
  const previous = memoryEnablement(deps).person;
  deps.store.writeMemoryPersonSetting(update.enabled);
  const correlationId = correlationIdOrUnknown(ctx.correlationId);
  if (!update.enabled) stopPendingMemoryLearning(deps, correlationId);
  if (previous !== update.enabled) {
    logMemoryPersonSwitchChanged(
      deps.activityLog ?? processServerLogSink(),
      { previous, current: update.enabled },
      correlationId,
    );
  }
  return { status: 200, body: memoryEnablement(deps) };
}
