// Parallel Coding Workbenches (owner decision 2026-12-12): every further Workbench is today's
// Workbench again -- its own active workspace, runtime host, orchestrator and live run -- behind one
// BFF. This module is the thin seam that picks which Workbench a request belongs to. Each slot's
// dependency view is the server's one graph with that slot's Workbench services in place, so no
// route needs to know that more than one Workbench exists.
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
  | { readonly kind: "unavailable"; readonly reason: WorkbenchSlotRefusal };

/**
 * Why a request found no Workbench: the slot it names cannot be read (`malformed`), names a
 * Workbench this server has not opened (`not-open`), or the run it is about lives in such a
 * Workbench (`run-owner-closed`), e.g. after the configured limit was lowered.
 */
export type WorkbenchSlotRefusal = "malformed" | "not-open" | "run-owner-closed";

const RUNTIME_AUDIENCES = ["model-gateway", "tool-facade"] as const;

function bearerCapability(req: IncomingMessage): string | undefined {
  const value = req.headers.authorization;
  if (typeof value !== "string" || !value.startsWith("Bearer ")) return undefined;
  const capability = value.slice("Bearer ".length);
  return capability.length === 0 ? undefined : capability;
}

function authenticatedHere(deps: UiHandlerDeps, capability: string): boolean {
  const authenticator = deps.runtimeCapabilityAuthenticator;
  if (authenticator === undefined) return false;
  return RUNTIME_AUDIENCES.some((audience) => {
    const outcome = authenticator.authenticate(capability, audience);
    return (
      typeof outcome === "object" && outcome !== null && (outcome as { ok?: unknown }).ok === true
    );
  });
}

function capabilitySlot(
  base: UiHandlerDeps,
  slots: ReadonlyMap<number, UiHandlerDeps>,
  capability: string,
): WorkbenchSlotSelection {
  for (const [slot, deps] of slots) {
    if (authenticatedHere(deps, capability)) return { kind: "selected", deps, slot };
  }
  return { kind: "selected", deps: base, slot: 0 };
}

function runOwner(
  base: UiHandlerDeps,
  slots: ReadonlyMap<number, UiHandlerDeps> | undefined,
  runId: string | undefined,
): WorkbenchSlotSelection | undefined {
  // Ownership is read even when no further Workbench is open (the limit lowered to one): a run a
  // closed Workbench started is refused, never served by the first one.
  if (runId === undefined) return undefined;
  const slot = base.codingRuntimeSnapshotStore?.workbenchSlotOf?.(runId);
  if (slot === undefined) return undefined;
  if (slot === 0) return { kind: "selected", deps: base, slot };
  const deps = slots?.get(slot);
  return deps === undefined
    ? { kind: "unavailable", reason: "run-owner-closed" }
    : { kind: "selected", deps, slot };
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

/**
 * A run's own call (a bearer runtime capability) belongs to the slot whose authority minted that
 * capability, whatever else the request names; capability authentication is a pure read. A request
 * about one run (`runId`) belongs to the slot that run lives in. Any other request belongs to the
 * slot it names, or to slot 0 when it names none. A named slot that is not
 * open in this server is refused rather than served by another Workbench.
 */
export function selectWorkbenchSlotDeps(
  base: UiHandlerDeps,
  req: IncomingMessage,
  runId?: string,
): WorkbenchSlotSelection {
  const slots = base.workbenchSlotDeps;
  const capability = bearerCapability(req);
  if (capability !== undefined && slots !== undefined) {
    return capabilitySlot(base, slots, capability);
  }
  const owner = runOwner(base, slots, runId);
  if (owner !== undefined) return owner;
  const named = namedSlot(req);
  if (named === undefined) return { kind: "selected", deps: base, slot: 0 };
  const slot = parseWorkbenchSlot(named);
  if (slot === undefined) return { kind: "unavailable", reason: "malformed" };
  if (slot === 0) return { kind: "selected", deps: base, slot };
  const deps = slots?.get(slot);
  return deps === undefined
    ? { kind: "unavailable", reason: "not-open" }
    : { kind: "selected", deps, slot };
}

/**
 * The BFF's own calls on behalf of one Workbench's run name that run's slot, so they reach the same
 * Workbench services the run was started in. Slot 0 sends nothing, as before.
 */
export function withWorkbenchSlot(fetchFn: typeof fetch, slot: number): typeof fetch {
  if (slot === 0) return fetchFn;
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(WORKBENCH_SLOT_HEADER, String(slot));
    return fetchFn(input, { ...init, headers });
  };
}

const WORKBENCH_SLOT_REFUSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.workbench-slot.refused",
  owner: "keiko-server",
  category: "process",
  emitter: "workbench-slots.logWorkbenchSlotRefused",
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
