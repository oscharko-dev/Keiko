import { isMemoriaVivaOffered } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { WindowType } from "./WindowsRegistry";

/**
 * Window types the interface does not offer in this release (owner decision 2026-12-18, #4846).
 * The features stay in the product; only the way in is closed until each one is re-decided before
 * 2.0: MemoriaViva, the Prompt Enhancer, Quality Intelligence (hub and run cards) and Figma
 * Snapshot (manager and the source windows derived from it).
 *
 * This is the one list every entry path reads: the left rail, the command palette, the workspace's
 * `add` and `toggleTool`, restored and synced layouts, and the workspace clipboard; MemoriaViva's
 * other entry points (the Chat memory controls and the Workbench's run memories) read it through
 * `isMemoryInterfaceOffered`. Removing a type here gives back all of its entry points at once.
 */
export const INTERFACE_HIDDEN_WINDOW_TYPES: ReadonlySet<WindowType> = new Set<WindowType>([
  // MemoriaViva follows the release's one decision, which also switches the server's memory off.
  ...(isMemoriaVivaOffered() ? [] : (["memoria"] as const)),
  "promptEnhancer",
  "quality",
  "qiRun",
  "figma",
  "figmaView",
  "figmaJson",
  "figmaImage",
]);

/** Whether the interface offers this window type at all. */
export function isWindowTypeOffered(type: WindowType): boolean {
  return !INTERFACE_HIDDEN_WINDOW_TYPES.has(type);
}

/**
 * Whether any MemoriaViva surface is shown: the window, the Chat memory controls and the run
 * memories of a Coding Workbench all follow the MemoriaViva window type.
 */
export function isMemoryInterfaceOffered(): boolean {
  return isWindowTypeOffered("memoria");
}

/** The Figma access token only serves Figma Snapshot, so its setup field follows that window. */
export function isFigmaSetupOffered(): boolean {
  return isWindowTypeOffered("figma");
}
