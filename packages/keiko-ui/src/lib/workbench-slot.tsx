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

export type WorkbenchSlot = number;

export const PRIMARY_WORKBENCH_SLOT: WorkbenchSlot = 0;

const WorkbenchSlotContext = createContext<WorkbenchSlot>(PRIMARY_WORKBENCH_SLOT);

export function WorkbenchSlotProvider({
  slot,
  children,
}: {
  readonly slot: WorkbenchSlot;
  readonly children: ReactNode;
}): ReactNode {
  return <WorkbenchSlotContext.Provider value={slot}>{children}</WorkbenchSlotContext.Provider>;
}

/** The slot of the Coding Workbench window the calling component renders in (0 outside one). */
export function useWorkbenchSlot(): WorkbenchSlot {
  return useContext(WorkbenchSlotContext);
}

/** The request headers that name a Workbench slot; none for slot 0. */
export function workbenchSlotHeaders(
  slot: WorkbenchSlot = PRIMARY_WORKBENCH_SLOT,
): Record<string, string> {
  return slot === PRIMARY_WORKBENCH_SLOT ? {} : { [WORKBENCH_SLOT_HEADER]: String(slot) };
}

/**
 * `init` with the slot's header added; the caller's own headers are kept. Slot 0 returns `init`
 * unchanged, so the first Workbench's requests stay byte-identical to before.
 */
export function withWorkbenchSlot<T extends RequestInit | undefined>(
  init: T,
  slot: WorkbenchSlot = PRIMARY_WORKBENCH_SLOT,
): T | RequestInit {
  if (slot === PRIMARY_WORKBENCH_SLOT) return init;
  const headers = new Headers(init?.headers);
  headers.set(WORKBENCH_SLOT_HEADER, String(slot));
  return { ...init, headers: Object.fromEntries(headers.entries()) };
}

/** `path` with the slot as a query parameter, for a request that cannot carry a header. */
export function withWorkbenchSlotQuery(
  path: string,
  slot: WorkbenchSlot = PRIMARY_WORKBENCH_SLOT,
): string {
  if (slot === PRIMARY_WORKBENCH_SLOT) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}${WORKBENCH_SLOT_QUERY_PARAM}=${String(slot)}`;
}
