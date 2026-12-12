// Workbench window selection is a BFF concern. Runtime listeners use authenticated run IDs.
import type { IncomingMessage } from "node:http";
import {
  parseWorkbenchSlot,
  WORKBENCH_SLOT_HEADER,
  WORKBENCH_SLOT_QUERY_PARAM,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { UiHandlerDeps } from "./deps.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { getServerLogger } from "./observability/index.js";

/** The outcome of matching a request to a Workbench slot. */
export type WorkbenchSlotSelection =
  | { readonly kind: "selected"; readonly deps: UiHandlerDeps; readonly slot: number }
  | {
      readonly kind: "unavailable";
      readonly reason: WorkbenchSlotRefusal;
    };

/**
 * Why a request found no Workbench: the slot it names cannot be read (`malformed`), names a
 * Workbench this server has not opened (`not-open`). `run-owner-closed` remains readable in
 * reports captured before a durable run could be reached after lowering the limit.
 */
export type WorkbenchSlotRefusal = "malformed" | "not-open" | "run-owner-closed";

function runOwner(
  base: UiHandlerDeps,
  selection: UiHandlerDeps["workbenchSelection"],
  runId: string | undefined,
): WorkbenchSlotSelection | undefined {
  if (runId === undefined) return undefined;
  const slot = base.codingRuntimeSnapshotStore?.workbenchSlotOf?.(runId);
  if (slot === undefined) return undefined;
  if (slot === 0) return { kind: "selected", deps: base, slot };
  return { kind: "selected", deps: selection?.(slot) ?? base, slot };
}

const RUN_SCOPED_PREFIX = "/api/coding-workbench/runtime/runs/";
const RUN_QUERY_ROUTES: ReadonlySet<string> = new Set([
  "/api/coding-workbench/app-session/channel/answer",
  "/api/coding-workbench/app-session/channel/tool-detail",
]);

/** The run a Workbench request is about: a runtime run route's id or a channel read's `runId`. */
export function workbenchRequestRunId(
  url: URL,
  params: Readonly<Record<string, string>>,
): string | undefined {
  if (url.pathname.startsWith(RUN_SCOPED_PREFIX)) return params.runId;
  if (!RUN_QUERY_ROUTES.has(url.pathname)) return undefined;
  const runIds = url.searchParams.getAll("runId");
  return runIds.length === 1 ? runIds[0] : undefined;
}

function namedSlot(req: IncomingMessage): string | null | undefined {
  const header = req.headers[WORKBENCH_SLOT_HEADER];
  if (typeof header === "string") return header;
  if (Array.isArray(header)) return null;
  const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
  return query.has(WORKBENCH_SLOT_QUERY_PARAM) ? query.get(WORKBENCH_SLOT_QUERY_PARAM) : undefined;
}

export function selectWorkbenchRequest(
  base: UiHandlerDeps,
  req: IncomingMessage,
  runId?: string,
): WorkbenchSlotSelection {
  const selection = base.workbenchSelection;
  const owner = runOwner(base, selection, runId);
  if (owner !== undefined) return owner;
  const named = namedSlot(req);
  if (named === undefined) return { kind: "selected", deps: base, slot: 0 };
  const slot = parseWorkbenchSlot(named);
  if (slot === undefined) return { kind: "unavailable", reason: "malformed" };
  if (slot === 0) return { kind: "selected", deps: base, slot };
  const deps = selection?.(slot);
  return deps === undefined
    ? { kind: "unavailable", reason: "not-open" }
    : { kind: "selected", deps, slot };
}

const WORKBENCH_SLOT_REFUSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.workbench-slot.refused",
  owner: "keiko-server",
  category: "process",
  emitter: "workbench-selection.logWorkbenchSlotRefused",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["malformed", "not-open", "run-owner-closed"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-workbench-slot-refused"],
  proofIds: ["coding-runtime.workbench-slot.refused.line"],
  releaseImpact: "patch",
});

/** One body-free line for a request refused because it found no Workbench to serve it. */
export function logWorkbenchSlotRefused(
  reason: WorkbenchSlotRefusal,
  correlationId: string | undefined,
): void {
  getServerLogger().info(
    activityLogEvent(
      WORKBENCH_SLOT_REFUSED,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { reason, completeness: "complete", loss: "none" },
    ),
  );
}
