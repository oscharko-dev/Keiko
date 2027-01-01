import { randomUUID } from "node:crypto";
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
 * The fallback notice stays closed for every window, task and browser tab until Keiko is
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
  failureClasses: ["runtime-confinement-unavailable", "runtime-process-guard-unavailable"],
  proofIds: ["runtime.process-guard.notice-closed.line"],
  releaseImpact: "patch",
});

const WINDOWS_COMMANDS_NOTICE = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "runtime.windows-commands.notice",
  category: "process",
  owner: "keiko-server",
  emitter: "protection-notice.windowsWorkbenchNotice",
  fields: {
    programStart: { type: "string", dataClass: "opaque-id", required: true, maxLength: 36 },
    notices: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["runtime.windows-commands.notice.line"],
  releaseImpact: "patch",
});

type NoticeDeps = Pick<
  UiHandlerDeps,
  | "activityLog"
  | "mcpConnections"
  | "editorSettingsControl"
  | "codingRuntimeHostQualified"
  | "codingRuntimePortableTarget"
  | "openCodeGatewayReadinessRegistry"
>;

function windowsNoticeApplies(deps: NoticeDeps, ctx: RouteContext, source: NoticeSource): boolean {
  if (source === "mcp") {
    const connections = deps.mcpConnections?.inspect(ctx.correlationId ?? newCorrelationId()) ?? [];
    return connections.some((row) => row.state === "connected" && row.windowsTracked === true);
  }
  const windows = deps.codingRuntimePortableTarget === "windows-x64";
  const native = deps.openCodeGatewayReadinessRegistry?.toolProfile === "native";
  return windows && native && deps.codingRuntimeHostQualified === true;
}

async function windowsWorkbenchNotice(
  deps: NoticeDeps,
  ctx: RouteContext,
  start: string,
  source: NoticeSource,
): Promise<RouteResult> {
  let show = false;
  if (windowsNoticeApplies(deps, ctx, source)) {
    show = (await deps.editorSettingsControl?.claimWindowsCommandsNotice?.()) === true;
    (deps.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        WINDOWS_COMMANDS_NOTICE,
        { correlationId: ctx.correlationId ?? newCorrelationId() },
        { programStart: start, notices: Number(show), completeness: "complete", loss: "none" },
      ),
    );
  }
  return {
    status: 200,
    body: { show },
    headers: { "Cache-Control": "no-store" },
  };
}

export interface ProtectionNoticeHandlers {
  readonly read: () => RouteResult;
  readonly close: (ctx: RouteContext, deps: NoticeDeps) => Promise<RouteResult>;
}

const REFUSED: RouteResult = {
  status: 400,
  body: errorBody("BAD_REQUEST", "The notice can only be closed."),
};

const TOO_LARGE: RouteResult = {
  status: 413,
  body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
};

/**
 * Anything but a single close flag on the session notice is refused with one of the two fixed answers. The parser
 * reports its refusals in the same shape a request body could have, so nothing of it is passed on.
 */
function refusal(body: object): RouteResult | undefined {
  if ("closed" in body && body.closed === true && Object.keys(body).length === 1) return undefined;
  return "status" in body && body.status === TOO_LARGE.status ? TOO_LARGE : REFUSED;
}

function noticeSource(body: object): NoticeSource | undefined {
  if (!("shown" in body) || body.shown !== true) return undefined;
  const count = Object.keys(body).length;
  if (count === 1) return "workbench";
  return count === 2 && "mcp" in body && body.mcp === true ? "mcp" : undefined;
}

/** One set of handlers holds one program start's answer; `routes.ts` creates it once. */
export function createProtectionNoticeHandlers(): ProtectionNoticeHandlers {
  let closed = false;
  // Lets a page tell a close it could not hand over in time from one that still counts.
  const start = randomUUID();
  const answer = (): RouteResult => ({
    status: 200,
    body: { closed, start },
    headers: { "Cache-Control": "no-store" },
  });
  return {
    read: answer,
    async close(ctx, deps): Promise<RouteResult> {
      const body = await readJsonObject(ctx.req, MAX_BODY_BYTES);
      const source = noticeSource(body);
      if (source !== undefined) return windowsWorkbenchNotice(deps, ctx, start, source);
      const refused = refusal(body);
      if (refused !== undefined) return refused;
      const outcome = closed ? "already-closed" : "closed";
      closed = true;
      (deps.activityLog ?? processServerLogSink()).write(
        activityLogEvent(
          PROTECTION_NOTICE_CLOSED_OPERATION,
          { correlationId: ctx.correlationId ?? newCorrelationId() },
          { outcome, completeness: "complete", loss: "none" },
        ),
      );
      return answer();
    },
  };
}

type NoticeSource = "mcp" | "workbench";
