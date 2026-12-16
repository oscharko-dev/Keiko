// Parallel Coding Workbenches (owner decision 2026-12-12): up to the parallel-session limit of
// Coding Workbench windows are open at once, each bound to its own server slot. The first one is
// slot 0 with the window id "coding" it always had; every further one takes the lowest free slot.
import { MAX_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { codingWorkbenchWindowId } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { isLocalAbsolutePath } from "@oscharko-dev/keiko-contracts/text-safety";
import type { WindowType } from "../windows/WindowsRegistry";
import type { AppWindow } from "../windows/types";

/**
 * The one-shot cfg marker that asks `add("coding", …)` for a further Workbench instead of focusing
 * the open one. It is consumed when the window is allocated and never persisted.
 */
export const NEW_WORKBENCH_CFG_KEY = "newWorkbench";

export function isCodingWorkbenchSlot(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < MAX_PARALLEL_SESSION_LIMIT
  );
}

/** The server slot a Coding Workbench window owns; a window from before slots is the first one. */
export function codingWindowSlot(win: Pick<AppWindow, "cfg">): number {
  const slot = win.cfg["workbenchSlot"];
  return isCodingWorkbenchSlot(slot) ? slot : 0;
}

/** True when this `add` asks for a further Coding Workbench rather than the open one. */
export function opensNewWorkbench(type: WindowType, cfg: AppWindow["cfg"] | undefined): boolean {
  return type === "coding" && cfg?.[NEW_WORKBENCH_CFG_KEY] === true;
}

/** The lowest slot below `limit` no open Coding Workbench window holds, or null when all are held. */
export function lowestFreeWorkbenchSlot(list: readonly AppWindow[], limit: number): number | null {
  const held = new Set(list.filter((win) => win.type === "coding").map(codingWindowSlot));
  const bound = Math.min(limit, MAX_PARALLEL_SESSION_LIMIT);
  for (let slot = 0; slot < bound; slot += 1) {
    if (!held.has(slot)) return slot;
  }
  return null;
}

/**
 * The id and cfg of a newly allocated Coding Workbench window in `slot`: the one-shot request marker
 * is dropped and the slot recorded, so the window and every request it sends name the same slot.
 */
export function allocatedCodingWindow(
  slot: number,
  cfg: AppWindow["cfg"] | undefined,
): { readonly id: string; readonly cfg: AppWindow["cfg"] } {
  const { [NEW_WORKBENCH_CFG_KEY]: _request, ...rest } = cfg ?? {};
  return { id: codingWorkbenchWindowId(slot), cfg: { ...rest, workbenchSlot: slot } };
}

/**
 * The cfg that hands a Chat answer to a coding task: always a further Workbench with the answer as
 * its draft. An open Workbench may be running or paused on another task, and its composer would
 * send the seed into that run under that run's repository and authority. At the parallel-session
 * limit the add is refused and the limit notice names the open Workbenches to close.
 */
export function codingTaskHandoffCfg(
  text: string,
  seedId: string,
  source?: ChatHandoffMessageSource,
): AppWindow["cfg"] {
  return {
    [NEW_WORKBENCH_CFG_KEY]: true,
    taskSeed: text,
    taskSeedId: seedId,
    ...(source === undefined
      ? {}
      : { taskSeedReference: JSON.stringify({ id: seedId, ...source }) }),
  };
}

export interface ChatHandoffMessageSource {
  readonly chatId: string;
  readonly messageId: string;
  readonly projectPath: string;
  readonly version: number;
  readonly turnUserMessageId?: string;
}

export interface ChatHandoffReference extends ChatHandoffMessageSource {
  readonly id: string;
}

const HANDOFF_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const MAX_HANDOFF_REFERENCE_JSON_CHARS = 4_096;
const MAX_HANDOFF_PROJECT_PATH_CHARS = 1_024;

function handoffToken(value: unknown): value is string {
  return typeof value === "string" && HANDOFF_TOKEN.test(value);
}

function decodeHandoffCoordinates(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || value.length > MAX_HANDOFF_REFERENCE_JSON_CHARS)
    return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

function handoffProjectPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_HANDOFF_PROJECT_PATH_CHARS &&
    isLocalAbsolutePath(value)
  );
}

function handoffVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Reads only the closed scope and version coordinates; no Chat text can pass this boundary. */
export function chatHandoffReferenceOf(value: unknown): ChatHandoffReference | undefined {
  const parsed = decodeHandoffCoordinates(value);
  if (parsed === undefined) return undefined;
  const { id, chatId, messageId, projectPath, version, turnUserMessageId } = parsed;
  if (!handoffToken(id) || !handoffToken(chatId) || !handoffToken(messageId)) return undefined;
  if (turnUserMessageId !== undefined && !handoffToken(turnUserMessageId)) return undefined;
  if (!handoffProjectPath(projectPath) || !handoffVersion(version)) return undefined;
  return {
    id,
    chatId,
    messageId,
    projectPath,
    version,
    ...(turnUserMessageId === undefined ? {} : { turnUserMessageId }),
  };
}
