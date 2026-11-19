// #4214: the person's memory switch over HTTP. `GET` reads the three inputs, the effective state and
// who decided; `PUT` stores the person's own decision. The operator's switch is startup
// configuration and has no write route.

import { parseUpdateMemoryEnablementWire } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { readJsonRequestBodyOutcome } from "./bounded-request-body.js";
import { correlationIdOrUnknown } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { memoryEnablement, memoryPersonEnabled } from "./memory-enablement.js";
import { logMemoryPersonSwitchChanged } from "./memory-enablement-log.js";
import { memoryLearningRuntime } from "./memory-learning.js";
import { errorBody, type RouteContext, type RouteResult } from "./routes.js";

const MAX_ENABLEMENT_BODY_BYTES = 256;

function chatInput(ctx: RouteContext): boolean | undefined | "invalid" {
  const raw = ctx.url.searchParams.get("chat");
  if (raw === null) return undefined;
  if (raw === "on") return true;
  return raw === "off" ? false : "invalid";
}

export function handleGetMemoryEnablement(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const chat = chatInput(ctx);
  if (chat === "invalid") {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "chat must be on or off.", ctx.correlationId),
    };
  }
  return { status: 200, body: memoryEnablement(deps, chat) };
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
  const parsed = parseUpdateMemoryEnablementWire(outcome.value);
  if (parsed === undefined) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "Invalid memory switch update.", ctx.correlationId),
    };
  }
  const previous = memoryPersonEnabled(deps);
  deps.store.writeMemoryPersonSetting(parsed.enabled);
  if (previous !== parsed.enabled) {
    const correlationId = correlationIdOrUnknown(ctx.correlationId);
    logMemoryPersonSwitchChanged({ previous, current: parsed.enabled }, correlationId);
    // Turns marked while memory was on are consumed now, never learned if the switch comes back on.
    if (!parsed.enabled) void memoryLearningRuntime(deps).memoryTurnedOff(correlationId);
  }
  return { status: 200, body: memoryEnablement(deps) };
}
