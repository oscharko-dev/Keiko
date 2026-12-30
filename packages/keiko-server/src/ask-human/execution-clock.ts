import type { ProductAskHuman } from "./product.js";

/** Only active work uses this clock. No grant, timestamp, lease, or approval may read it. */
export interface InformationWait {
  readonly begin: (requestId: string) => void;
  readonly finish: (requestId: string) => void;
}

export function informationWaitClock(now: () => number): InformationWait & {
  readonly pausedMs: () => number;
} {
  const open = new Set<string>();
  let since = 0;
  let completed = 0;
  function activeWait(): number {
    return open.size === 0 ? 0 : Math.max(0, now() - since);
  }
  return {
    begin(requestId): void {
      if (open.size === 0) since = now();
      open.add(requestId);
    },
    finish(requestId): void {
      if (open.size === 1 && open.has(requestId)) completed += activeWait();
      open.delete(requestId);
    },
    pausedMs: () => completed + activeWait(),
  };
}

type Clock = ReturnType<typeof informationWaitClock>;
const turns = new WeakMap<ProductAskHuman["store"], Map<string, Clock>>();

/** Chat execution metering is local to the admitted turn. Its wall-time permission is immutable. */
export function chatExecutionTime(
  product: ProductAskHuman | undefined,
  runId: string,
): () => number {
  if (!product) return Date.now;
  const active = turns.get(product.store) ?? new Map<string, Clock>();
  turns.set(product.store, active);
  const clock = active.get(runId) ?? informationWaitClock(Date.now);
  active.set(runId, clock);
  return (): number => Date.now() - clock.pausedMs();
}

export function waitingForChatInformation(
  store: ProductAskHuman["store"],
  runId: string,
  requestId: string,
  phase: keyof InformationWait,
): void {
  turns.get(store)?.get(runId)?.[phase](requestId);
}

export function releaseChatExecutionTime(
  product: ProductAskHuman | undefined,
  runId: string,
): void {
  if (product) turns.get(product.store)?.delete(runId);
}
