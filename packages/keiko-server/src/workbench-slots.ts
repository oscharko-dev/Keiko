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
import type { UiHandlerDeps } from "./deps.js";

/** The outcome of matching a request to a Workbench slot. */
export type WorkbenchSlotSelection =
  | { readonly kind: "selected"; readonly deps: UiHandlerDeps; readonly slot: number }
  | { readonly kind: "unavailable" };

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

function namedSlot(req: IncomingMessage): string | null | undefined {
  const header = req.headers[WORKBENCH_SLOT_HEADER];
  if (typeof header === "string") return header;
  if (Array.isArray(header)) return null;
  const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
  return query.has(WORKBENCH_SLOT_QUERY_PARAM) ? query.get(WORKBENCH_SLOT_QUERY_PARAM) : undefined;
}

/**
 * A run's own call (a bearer runtime capability) belongs to the slot whose authority minted that
 * capability, whatever else the request names; capability authentication is a pure read. Any other
 * request belongs to the slot it names, or to slot 0 when it names none. A named slot that is not
 * open in this server is refused rather than served by another Workbench.
 */
export function selectWorkbenchSlotDeps(
  base: UiHandlerDeps,
  req: IncomingMessage,
): WorkbenchSlotSelection {
  const slots = base.workbenchSlotDeps;
  const capability = bearerCapability(req);
  if (capability !== undefined && slots !== undefined) {
    return capabilitySlot(base, slots, capability);
  }
  const named = namedSlot(req);
  if (named === undefined) return { kind: "selected", deps: base, slot: 0 };
  const slot = parseWorkbenchSlot(named);
  if (slot === 0) return { kind: "selected", deps: base, slot };
  const deps = slot === undefined ? undefined : slots?.get(slot);
  return deps === undefined || slot === undefined
    ? { kind: "unavailable" }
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
