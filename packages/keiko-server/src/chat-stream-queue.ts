// Codex review #5 (2026-12-12): a streamed Chat turn waits for the same chat's running turn before
// it sends any SSE header. Since a turn can now ride out a gateway outage for minutes, a second
// turn of that chat could wait longer than the browser's header watchdog (60 s) and be dropped as a
// dead connection. A turn that still waits after QUEUED_STREAM_OPEN_MS opens its stream and keeps
// it alive with the usual heartbeat; the browser's short idle limit still guards an admitted
// stream, and a queued request stays cancellable through the same request lifecycle.
import { recordQueuedChatStream } from "./chat-model-wait.js";
import type { ProcessServerLogSink } from "./process-log-sink.js";
import { isDetachedRequestResponse } from "./request-cancellation.js";
import type { RouteContext } from "./routes.js";
import { openSseResponse, startSseHeartbeat } from "./sse.js";

/** How long a streamed turn may wait before its stream opens (well inside the 60 s watchdog). */
export const QUEUED_STREAM_OPEN_MS = 10_000;

export interface QueuedStreamHold {
  /** Whether the stream opened while the turn still waited. */
  readonly opened: () => boolean;
  /**
   * Opens the stream now (a wait notice must reach the window before the open timer fires).
   * Returns whether the stream is open; a cancelled or already answered request stays closed.
   */
  readonly openNow: () => boolean;
  /** Ends the hold: the turn's own stream (or its outcome) takes over. Idempotent. */
  readonly settle: () => void;
}

export function holdQueuedChatStream(
  ctx: RouteContext,
  controller: AbortController,
  openAfterMs = QUEUED_STREAM_OPEN_MS,
  log?: Pick<ProcessServerLogSink, "write">,
): QueuedStreamHold {
  let opened = false;
  let settled = false;
  let stopHeartbeat: (() => void) | undefined;
  const heldSince = Date.now();
  const open = (): boolean => {
    if (opened) return true;
    if (
      settled ||
      controller.signal.aborted ||
      ctx.res.headersSent ||
      isDetachedRequestResponse(ctx.res)
    )
      return false;
    openSseResponse(ctx.res, { correlationId: ctx.correlationId, openFrame: false });
    opened = true;
    stopHeartbeat = startSseHeartbeat(ctx.res, undefined, undefined, {
      controller,
      ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
    });
    // The measured wait: a timer that fires late under load says so.
    recordQueuedChatStream(ctx.correlationId, Math.max(0, Date.now() - heldSince), log);
    return true;
  };
  const timer = setTimeout(open, openAfterMs);
  return {
    opened: (): boolean => opened,
    openNow: (): boolean => {
      clearTimeout(timer);
      return open();
    },
    settle: (): void => {
      settled = true;
      clearTimeout(timer);
      stopHeartbeat?.();
      stopHeartbeat = undefined;
    },
  };
}
