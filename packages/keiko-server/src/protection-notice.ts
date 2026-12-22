import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { newCorrelationId } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { readJsonObject } from "./files.js";
import { processServerLogSink } from "./process-log-sink.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

/**
 * Remembers that a person closed the Workbench notice about a run without its process guard (#4931).
 *
 * Seen once is enough: the notice stays closed for every window, task and browser tab until Keiko is
 * started again. So the fact lives in this process and nowhere else. It is never written to disk,
 * and a browser asks for it instead of keeping its own copy. The run itself keeps its marker, and
 * its details keep the words.
 */

const MAX_BODY_BYTES = 256;

export const PROTECTION_NOTICE_CLOSE_OUTCOMES = ["closed", "already-closed"] as const;

const PROTECTION_NOTICE_CLOSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.process-guard.notice-closed",
  category: "process",
  owner: "keiko-server",
  emitter: "protection-notice.close",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: PROTECTION_NOTICE_CLOSE_OUTCOMES,
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["runtime-process-guard-unavailable"],
  proofIds: ["runtime.process-guard.notice-closed.line"],
  releaseImpact: "patch",
});

type NoticeDeps = Pick<UiHandlerDeps, "activityLog">;

export interface ProtectionNoticeHandlers {
  readonly read: () => RouteResult;
  readonly close: (ctx: RouteContext, deps: NoticeDeps) => Promise<RouteResult>;
}

function isRouteResult(value: Record<string, unknown> | RouteResult): value is RouteResult {
  return typeof value.status === "number" && "body" in value;
}

function answer(closed: boolean): RouteResult {
  return { status: 200, body: { closed }, headers: { "Cache-Control": "no-store" } };
}

/** One set of handlers holds one program start's answer; `routes.ts` creates it once. */
export function createProtectionNoticeHandlers(): ProtectionNoticeHandlers {
  let closed = false;
  return {
    read: () => answer(closed),
    async close(ctx, deps): Promise<RouteResult> {
      const body = await readJsonObject(ctx.req, MAX_BODY_BYTES);
      if (isRouteResult(body)) return body;
      if (body.closed !== true)
        return { status: 400, body: errorBody("BAD_REQUEST", "The notice can only be closed.") };
      const outcome = closed ? "already-closed" : "closed";
      closed = true;
      (deps.activityLog ?? processServerLogSink()).write(
        activityLogEvent(
          PROTECTION_NOTICE_CLOSED_OPERATION,
          { correlationId: ctx.correlationId ?? newCorrelationId() },
          { outcome, completeness: "complete", loss: "none" },
        ),
      );
      return answer(true);
    },
  };
}
