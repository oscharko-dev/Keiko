import { useEffect, useRef, useState } from "react";
import type {
  DesktopChatSourceDelivery,
  DesktopChatSourceRef,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { subscribeChatSourceDeliveries } from "@/lib/chat-source-flow";
import type { ChatConnectedScope } from "@/lib/types";
import type { ChatWindowRuntimeTarget } from "./chatWindowActivity";
import { deliveryMs } from "./connectionParticles";
import type { Connection } from "./types";

export interface Delivery {
  /** Counts up with every delivery, so the line sends each one's points once. */
  readonly sequence: number;
  readonly passages: number;
}

/** A connection's deliveries that are still on their way; the last one is the newest. */
export type DeliveringEdge = readonly Delivery[];

// A still sign needs a moment to be seen.
const MIN_ACTIVE_MS = 2000;

export interface DeliveryEdge {
  readonly c: Connection;
  readonly chatWindowId: string | undefined;
  readonly d: string;
  readonly scope?: ChatConnectedScope | null;
}

function sameSource(edge: DeliveryEdge, source: DesktopChatSourceRef): boolean {
  if (source.kind !== "folder")
    return edge.c.boundConnectorKind === source.kind && edge.c.boundConnectorId === source.id;
  const scope = edge.scope;
  return (
    scope !== undefined &&
    scope !== null &&
    scope.root === source.root &&
    scope.relativePaths.join("\n") === source.relativePaths.join("\n")
  );
}

export function deliveryEdgeIds(
  edges: readonly DeliveryEdge[],
  runtimes: ReadonlyMap<string, ChatWindowRuntimeTarget>,
  chatId: string,
  source: DesktopChatSourceRef,
): readonly string[] {
  return edges
    .filter(
      (edge) =>
        edge.chatWindowId !== undefined &&
        runtimes.get(edge.chatWindowId)?.conversationId === chatId &&
        sameSource(edge, source),
    )
    .map((edge) => edge.c.id);
}

type Delivering = ReadonlyMap<string, DeliveringEdge>;
type Update = (change: (previous: Delivering) => Delivering) => void;

// Keeps each connection's deliveries until the last point of the newest one has arrived.
function deliveryLedger(update: Update): {
  readonly arrive: (id: string, d: string, passages: number) => void;
  readonly close: () => void;
} {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const until = new Map<string, number>();
  let sequence = 0;
  const calm = (id: string): void => {
    until.delete(id);
    update((previous) => {
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  };
  return {
    arrive(id, d, passages): void {
      sequence += 1;
      const delivery = { sequence, passages };
      // Several deliveries can arrive in one tick: each is kept until the line calms.
      update((previous) => new Map(previous).set(id, [...(previous.get(id) ?? []), delivery]));
      const now = Date.now();
      const span = Math.max(MIN_ACTIVE_MS, deliveryMs(d, passages));
      const end = Math.max(until.get(id) ?? 0, now + span);
      until.set(id, end);
      clearTimeout(timers.get(id));
      timers.set(
        id,
        setTimeout(() => calm(id), end - now),
      );
    },
    close(): void {
      for (const timer of timers.values()) clearTimeout(timer);
    },
  };
}

/** The connections whose source is delivering right now. Without a delivery there is none. */
export function useConnectionDeliveries(
  edges: readonly DeliveryEdge[],
  runtimes: ReadonlyMap<string, ChatWindowRuntimeTarget>,
): Delivering {
  const [delivering, setDelivering] = useState<Delivering>(new Map());
  const latest = useRef({ edges, runtimes });
  useEffect(() => {
    latest.current = { edges, runtimes };
  }, [edges, runtimes]);
  useEffect(() => {
    const ledger = deliveryLedger(setDelivering);
    const receive = (chatId: string, delivery: DesktopChatSourceDelivery): void => {
      const { edges: current, runtimes: targets } = latest.current;
      const ids = deliveryEdgeIds(current, targets, chatId, delivery.source);
      for (const edge of current) {
        if (ids.includes(edge.c.id)) ledger.arrive(edge.c.id, edge.d, delivery.passages);
      }
    };
    const unsubscribe = subscribeChatSourceDeliveries(receive);
    return (): void => {
      unsubscribe();
      ledger.close();
    };
  }, []);
  return delivering;
}
