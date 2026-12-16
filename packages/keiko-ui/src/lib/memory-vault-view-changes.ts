import type { ConversationMemoryResultWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { CLIENT_STAGE_DURATION_MS_MAX } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "./bff-correlation";
import { reportClientDiagnostic } from "./client-diagnostics";

interface MemoryVaultViewChange {
  /**
   * `changed-elsewhere`: another tab changed memory; nothing is known gone, so a view hides content
   * it can no longer vouch for, keeps its rows, focus and open dialogs, and reads again.
   */
  readonly kind: "updated" | "edited" | "removed" | "cleared" | "invalidated" | "changed-elsewhere";
  readonly ids: readonly string[];
  /** Local to the originating view, which also handles its write result. Never broadcast. */
  readonly origin?: symbol;
}

type Listener = (change: MemoryVaultViewChange) => void;
const listeners = new Set<Listener>();

/**
 * Other tabs of this origin learn that the memory view changed, never what changed: the message is
 * a constant, so no id or text crosses the channel, and each receiving tab reads again from the
 * server (#4698 review).
 */
const CROSS_TAB_CHANNEL = "keiko-memory-vault-view";
const CROSS_TAB_INVALIDATED = "invalidated";
let crossTab: BroadcastChannel | undefined;

function crossTabChannel(): BroadcastChannel | undefined {
  if (crossTab !== undefined || typeof BroadcastChannel === "undefined") return crossTab;
  crossTab = new BroadcastChannel(CROSS_TAB_CHANNEL);
  // Node's channel (tests, server rendering) would otherwise hold its process open.
  (crossTab as BroadcastChannel & { readonly unref?: () => void }).unref?.();
  crossTab.onmessage = (event: MessageEvent<unknown>): void => {
    if (event.data !== CROSS_TAB_INVALIDATED) return;
    deliverMemoryVaultViewChange({ kind: "changed-elsewhere", ids: [] });
  };
  return crossTab;
}

export function subscribeMemoryVaultViewChanges(listener: Listener): () => void {
  crossTabChannel();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Completed live turns carry server-persisted candidates and confirmed removals. The same wire
// on a historical turn is for display and does not announce a new change.
export function notifyCompletedChatMemoryChanges(
  memory: ConversationMemoryResultWire | undefined,
): void {
  const updated = new Set<string>();
  const removed = new Set<string>();
  for (const action of memory?.actions ?? []) {
    if (action.kind === "candidate") updated.add(action.proposalId);
    if (action.kind === "forget" && action.forgotten === true && !action.requiresConfirmation) {
      removed.add(action.memoryId);
    }
  }
  for (const id of removed) updated.delete(id);
  notifyMemoryVaultViewChange({ kind: "removed", ids: [...removed] });
  notifyMemoryVaultViewChange({ kind: "updated", ids: [...updated] });
}

export function notifyMemoryVaultViewChange(change: MemoryVaultViewChange): void {
  const wholeView =
    change.kind !== "updated" && change.kind !== "edited" && change.kind !== "removed";
  if (change.ids.length === 0 && !wholeView) return;
  crossTabChannel()?.postMessage(CROSS_TAB_INVALIDATED);
  deliverMemoryVaultViewChange(change);
}

/** Tells this tab's listeners; a change another tab announced is delivered here only. */
function deliverMemoryVaultViewChange(change: MemoryVaultViewChange): void {
  if (listeners.size === 0) return;
  const correlationId = newClientCorrelationId();
  const stage = "memory vault view change";
  reportClientDiagnostic("Memory vault view change started.", {
    correlationId,
    stageReport: { stage, phase: "started", ordinal: 1 },
  });
  const startedAt = performance.now();
  let failureReported = false;
  for (const listener of listeners) {
    try {
      listener(change);
    } catch {
      if (!failureReported) {
        reportClientDiagnostic("Memory vault view notification failed.", {
          correlationId,
          kind: "other",
          failureStage: stage,
        });
        failureReported = true;
      }
    }
  }
  const durationMs = Math.min(
    CLIENT_STAGE_DURATION_MS_MAX,
    Math.max(0, Math.round(performance.now() - startedAt)),
  );
  reportClientDiagnostic("Memory vault view change settled.", {
    correlationId,
    stageReport: { stage, phase: "settled", ordinal: 1, durationMs },
  });
}
