import type {
  DesktopChatSourceDelivery,
  DesktopChatSourceRef,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError, chatModelStatusKey } from "./api";
import { publishChatSourceDelivery } from "./chat-source-flow";
import { clientErrorEvidence } from "./client-error-evidence";
import { reportClientDiagnostic } from "./client-diagnostics";
import { bffFetchJson, bffRequestErrorKind } from "./http";

// The first searches of a grounded request are over within seconds, so the window asks often then
// and calmly afterwards, while the answer is written and the model may read more.
const FAST_POLL_MS = 300;
const FAST_POLLS = 20;
const SLOW_POLL_MS = 2000;

function isSourceRef(value: unknown): value is DesktopChatSourceRef {
  if (typeof value !== "object" || value === null) return false;
  const ref = value as Record<string, unknown>;
  if (ref["kind"] === "folder")
    return typeof ref["root"] === "string" && Array.isArray(ref["relativePaths"]);
  return (
    (ref["kind"] === "capsule" || ref["kind"] === "capsule-set") && typeof ref["id"] === "string"
  );
}

function isDelivery(value: unknown): value is DesktopChatSourceDelivery {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry["sequence"] === "number" &&
    typeof entry["passages"] === "number" &&
    isSourceRef(entry["source"])
  );
}

async function readDeliveries(statusKey: string): Promise<readonly DesktopChatSourceDelivery[]> {
  const value = await bffFetchJson<unknown>(
    `/api/desktop/chat/model-status?statusKey=${encodeURIComponent(statusKey)}`,
  );
  const list =
    typeof value === "object" && value !== null
      ? (value as { deliveries?: unknown }).deliveries
      : undefined;
  return Array.isArray(list) ? list.filter(isDelivery) : [];
}

function reportFailedRead(error: unknown): void {
  reportClientDiagnostic("Chat source delivery observation failed.", {
    kind: "other",
    correlationId: error instanceof ApiError ? error.correlationId : undefined,
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

/**
 * Follows what each source delivers into the request `signal` cancels and publishes every delivery
 * once. The returned stop reads one last time, so a search that ended between two polls is not lost.
 */
export function watchChatSourceDeliveries(signal: AbortSignal, chatId: string): () => void {
  const statusKey = chatModelStatusKey(signal);
  let seen = 0;
  let polls = 0;
  let stopped = false;
  let failing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (): Promise<void> => {
    try {
      for (const delivery of await readDeliveries(statusKey)) {
        // A person's Stop ends the movement too, also for a read that was already under way.
        if (signal.aborted) return;
        if (delivery.sequence <= seen) continue;
        seen = delivery.sequence;
        publishChatSourceDelivery(chatId, delivery);
      }
      failing = false;
    } catch (error) {
      if (!failing) reportFailedRead(error);
      failing = true;
    }
  };
  const poll = async (): Promise<void> => {
    await read();
    if (!stopped && !signal.aborted) schedule();
  };
  function schedule(): void {
    polls += 1;
    timer = setTimeout(
      () => {
        void poll();
      },
      // Once the sources have answered, only a further search can follow.
      polls <= FAST_POLLS && seen === 0 ? FAST_POLL_MS : SLOW_POLL_MS,
    );
  }
  schedule();
  return (): void => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    if (!signal.aborted) void read();
  };
}
