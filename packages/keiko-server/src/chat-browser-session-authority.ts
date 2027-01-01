import type { IncomingMessage } from "node:http";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { guardedModelPort, withAttemptCheck } from "./gateway-attempt-check.js";
import type { UiHandlerDeps } from "./deps.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { bindDepsRoot } from "./request-deps-root.js";
import { errorBody, type RouteResult } from "./routes.js";
import {
  isRequestAuthorityEnded,
  requestStreamAuthority,
  requestStreamOwner,
} from "./sse-write.js";

export type ChatTurnOperation =
  "POST /api/desktop/chat" | "POST /api/desktop/chat/regenerate" | "POST /api/desktop/chat/stream";

const CODE = "BROWSER_SESSION_REQUIRED";
const MESSAGE = "Connect a browser to use this route.";

/**
 * Binds the browser session ingress admitted `req` on to this request's dependencies, so a provider
 * dispatch deep inside the turn (including a retried attempt) can re-check it without the request.
 */
export function withChatTurnBrowserSession(
  deps: UiHandlerDeps,
  req: IncomingMessage,
): UiHandlerDeps {
  return bindDepsRoot(
    {
      ...deps,
      chatTurnBrowserSessionEnded: (): boolean => isRequestAuthorityEnded(req),
      chatAskHumanBrowserCurrent:
        requestStreamOwner(req) === undefined ? undefined : requestStreamAuthority(req),
    },
    deps,
  );
}

/** The ingress refusal for a Chat turn whose browser session ended, with its body-free diagnostic. */
export function chatTurnBrowserSessionRefusal(
  deps: Pick<UiHandlerDeps, "diagnostics">,
  correlationId: string | undefined,
  operation: ChatTurnOperation,
): RouteResult {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation,
      source: "chat.turn.browser-session",
      error: Object.assign(new Error(MESSAGE), { code: CODE }),
      redact: () => MESSAGE,
    }),
  );
  return { status: 401, body: errorBody(CODE, MESSAGE, correlationId) };
}

/**
 * Re-checks the browser session that ingress admitted `req` on. A Chat turn can wait for its chat's
 * queue, the gateway readiness and its provider preparation; a session that ended in between must
 * neither persist the turn nor dispatch it (ADR-0141, #4673). Returns the ingress refusal, or
 * `undefined` while the session is still live or the request was not admitted on a browser session.
 */
export function chatTurnBrowserSessionEnded(
  req: IncomingMessage | undefined,
  deps: Pick<UiHandlerDeps, "diagnostics">,
  correlationId: string | undefined,
  operation: ChatTurnOperation,
): RouteResult | undefined {
  if (req === undefined || !isRequestAuthorityEnded(req)) return undefined;
  return chatTurnBrowserSessionRefusal(deps, correlationId, operation);
}

// The provider attempts each Chat turn admitted, across its compaction summaries and its answer,
// keyed by the turn's own request-bound liveness check (one per request).
const admittedAttemptsByTurn = new WeakMap<() => boolean, { count: number }>();

/** How many provider attempts this request's Chat turn has dispatched so far (#4673). */
export function chatTurnAdmittedAttempts(
  deps: Pick<UiHandlerDeps, "chatTurnBrowserSessionEnded">,
): number {
  const ended = deps.chatTurnBrowserSessionEnded;
  return ended === undefined ? 0 : (admittedAttemptsByTurn.get(ended)?.count ?? 0);
}

/**
 * Admits one physical provider attempt of this request's Chat turn: `false` once the bound browser
 * session ended, otherwise the attempt is counted for the turn and `true` (ADR-0141, #4673). A
 * request without a bound session is always admitted.
 */
export function admitChatTurnAttempt(
  deps: Pick<UiHandlerDeps, "chatTurnBrowserSessionEnded">,
): boolean {
  const ended = deps.chatTurnBrowserSessionEnded;
  if (ended === undefined) return true;
  if (ended()) return false;
  const admitted = admittedAttemptsByTurn.get(ended) ?? { count: 0 };
  admitted.count += 1;
  admittedAttemptsByTurn.set(ended, admitted);
  return true;
}

/**
 * Checks the bound browser session on every physical provider attempt, a gateway transport retry
 * included, so a session that ends between attempts sends nothing further. `refuse` throws the
 * caller's own failure for an ended session.
 */
export function withChatTurnBrowserSessionAttempts(
  model: ModelPort,
  deps: Pick<UiHandlerDeps, "chatTurnBrowserSessionEnded">,
  refuse: () => never,
): ModelPort {
  if (deps.chatTurnBrowserSessionEnded === undefined) return model;
  return guardedModelPort(model, (request) =>
    withAttemptCheck(request, () => {
      if (!admitChatTurnAttempt(deps)) refuse();
    }),
  );
}
