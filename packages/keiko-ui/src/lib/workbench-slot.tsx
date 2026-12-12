"use client";

// Parallel Coding Workbenches (owner decision 2026-12-12): every Coding Workbench window owns one
// slot on the server, and every request it makes names that slot, so its runs, active workspace and
// live activity never mix with another Workbench's. Slot 0 is the first Workbench and sends nothing,
// exactly as every request did before; every other surface (Chat, Files, Editor) stays on slot 0.
import { createContext, useContext, type ReactNode } from "react";
import {
  WORKBENCH_SLOT_HEADER,
  WORKBENCH_SLOT_QUERY_PARAM,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

export const PRIMARY_WORKBENCH_SLOT = 0;

const WorkbenchSlotContext = createContext<number>(PRIMARY_WORKBENCH_SLOT);

export function WorkbenchSlotProvider({
  slot,
  children,
}: {
  readonly slot: number;
  readonly children: ReactNode;
}): ReactNode {
  return <WorkbenchSlotContext.Provider value={slot}>{children}</WorkbenchSlotContext.Provider>;
}

/** The slot of the Coding Workbench window the calling component renders in (0 outside one). */
export function useWorkbenchSlot(): number {
  return useContext(WorkbenchSlotContext);
}

/**
 * A DOM id unique to one Coding Workbench window: slot 0 keeps the plain id, a further Workbench
 * adds its slot. Several Workbenches are open in one document, so a fixed id would make a label,
 * a description or a "go to the question" shortcut reach another Workbench's element (#4681).
 */
export function workbenchDomId(slot: number, id: string): string {
  return slot === PRIMARY_WORKBENCH_SLOT ? id : `${id}-workbench-${String(slot)}`;
}

/** {@link workbenchDomId} for the Workbench the calling component renders in. */
export function useWorkbenchDomId(): (id: string) => string {
  const slot = useWorkbenchSlot();
  return (id: string): string => workbenchDomId(slot, id);
}

/** The request headers that name a Workbench slot; none for slot 0. */
export function workbenchSlotHeaders(
  slot: number = PRIMARY_WORKBENCH_SLOT,
): Record<string, string> {
  return slot === PRIMARY_WORKBENCH_SLOT ? {} : { [WORKBENCH_SLOT_HEADER]: String(slot) };
}

/**
 * `init` with the slot's header added; the caller's own headers are kept. Slot 0 returns `init`
 * unchanged, so the first Workbench's requests stay byte-identical to before.
 */
export function withWorkbenchSlot<T extends RequestInit | undefined>(
  init: T,
  slot: number = PRIMARY_WORKBENCH_SLOT,
): T | RequestInit {
  if (slot === PRIMARY_WORKBENCH_SLOT) return init;
  const headers = new Headers(init?.headers);
  headers.set(WORKBENCH_SLOT_HEADER, String(slot));
  return { ...init, headers: Object.fromEntries(headers.entries()) };
}

/** `path` with the slot as a query parameter, for a request that cannot carry a header. */
export function withWorkbenchSlotQuery(
  path: string,
  slot: number = PRIMARY_WORKBENCH_SLOT,
): string {
  if (slot === PRIMARY_WORKBENCH_SLOT) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}${WORKBENCH_SLOT_QUERY_PARAM}=${String(slot)}`;
}
