// A sealed chat image lives 30 minutes, and since a committed turn keeps the image it was asked with
// (ADR-0114 D5) no composer deletes it earlier. Expired records used to go only when the next image
// was uploaded, so the last ones of a conversation could stay on disk for good. This owner removes
// them when they expire, and shortly after a start those an earlier process left behind. Every image
// the store gives up on its own is counted here, whichever call did it.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  createConversationAttachmentStore,
  conversationAttachmentStoreDir,
  type AttachmentRemovalReason,
  type ConversationAttachmentStore,
  type CreateConversationAttachmentStoreOptions,
} from "./conversation-attachment-store.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import type { ServerDiagnosticSink } from "./diagnostics-log.js";
import { getServerLogger } from "./observability/index.js";

/** Leaves a start its own work; nothing reads an expired record in the meantime. */
export const STARTUP_EXPIRY_DELAY_MS = 60_000;
const MIN_EXPIRY_DELAY_MS = 1_000;
/** No live record outlasts this window, so a clock that jumped cannot postpone the next check. */
const MAX_EXPIRY_DELAY_MS = 30 * 60_000 + MIN_EXPIRY_DELAY_MS;

const CHAT_ATTACHMENTS_REMOVED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.attachments.removed",
  category: "http",
  owner: "keiko-server",
  emitter: "conversation-attachment-expiry.logRemoved",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      values: ["expired", "made-room"],
      required: true,
    },
    deletedCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-admission"],
  proofIds: ["chat.attachments.removed.line"],
  releaseImpact: "patch",
});

function logRemoved(
  correlationId: string,
  reason: AttachmentRemovalReason,
  deletedCount: number,
): void {
  getServerLogger().info(
    activityLogEvent(
      CHAT_ATTACHMENTS_REMOVED,
      { correlationId },
      { reason, deletedCount, completeness: "complete", loss: "none" },
    ),
  );
}

export interface ExpiringAttachmentStoreOptions extends Omit<
  CreateConversationAttachmentStoreOptions,
  "onRemoved"
> {
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

type Within = <T>(correlationId: string | undefined, call: () => T) => T;

/** The same store, with every removal counted on the timeline of the call that caused it. */
function openCountedStore(options: ExpiringAttachmentStoreOptions): {
  readonly store: ConversationAttachmentStore;
  readonly within: Within;
} {
  // The store is synchronous, so a removal belongs to the call that is running.
  let running: string | undefined;
  const store = createConversationAttachmentStore({
    ...options,
    onRemoved: (reason, count) => {
      logRemoved(running ?? randomUUID(), reason, count);
    },
  });
  const within: Within = (correlationId, call) => {
    running = correlationId;
    try {
      return call();
    } finally {
      running = undefined;
    }
  };
  return { store, within };
}

function reportFailedExpiry(
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string,
  error: unknown,
): void {
  emitServerDiagnostic(
    diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: "chat.attachments.expire",
      source: "chat.attachment-expiry",
      error,
      redact: () => "expired chat images could not be removed",
    }),
  );
}

/** Runs `expire` once after a delay within the bounds above; one check is pending at a time. */
function createExpiryTimer(expire: () => void): (delayMs: number) => void {
  let armed = false;
  return (delayMs): void => {
    if (armed) return;
    armed = true;
    setTimeout(
      () => {
        armed = false;
        expire();
      },
      Math.min(MAX_EXPIRY_DELAY_MS, Math.max(MIN_EXPIRY_DELAY_MS, delayMs)),
    ).unref();
  };
}

/** The production attachment store: the same store, plus the timer that keeps its lifetime true. */
export function createExpiringConversationAttachmentStore(
  options: ExpiringAttachmentStoreOptions,
): ConversationAttachmentStore {
  const { store, within } = openCountedStore(options);
  const storeDir = conversationAttachmentStoreDir(options.runtimeStateDir);
  const now = options.now ?? Date.now;
  const arm = createExpiryTimer(() => {
    if (!existsSync(storeDir)) return;
    const correlationId = randomUUID();
    try {
      const { nextExpiryAt } = within(correlationId, store.purgeExpired);
      if (nextExpiryAt !== undefined) arm(nextExpiryAt - now());
    } catch (error) {
      reportFailedExpiry(options.diagnostics, correlationId, error);
      // The vault may be readable again later; an expired record is refused to every reader anyway.
      arm(MAX_EXPIRY_DELAY_MS);
    }
  });

  if (existsSync(storeDir)) arm(STARTUP_EXPIRY_DELAY_MS);
  return {
    ...store,
    put: (input): ReturnType<ConversationAttachmentStore["put"]> => {
      const stored = within(input.correlationId, () => store.put(input));
      arm(stored.expiresAt - now());
      return stored;
    },
    resolve: (ref, binding, correlationId): Buffer =>
      within(correlationId, () => store.resolve(ref, binding)),
  };
}
