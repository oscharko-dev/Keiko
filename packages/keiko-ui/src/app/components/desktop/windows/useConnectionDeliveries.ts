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

export interface DeliveringEdge {
  /** Changes with every delivery, so the line sends that delivery's points once. */
  readonly sequence: number;
  readonly passages: number;
}

export interface DeliveryEdge {
  readonly c: Connection;
  readonly chatWindowId: string | undefined;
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

/** The connections whose source is delivering right now. Without a delivery there is none. */
export function useConnectionDeliveries(
  edges: readonly DeliveryEdge[],
  runtimes: ReadonlyMap<string, ChatWindowRuntimeTarget>,
): ReadonlyMap<string, DeliveringEdge> {
  const [delivering, setDelivering] = useState<ReadonlyMap<string, DeliveringEdge>>(new Map());
  const latest = useRef({ edges, runtimes });
  useEffect(() => {
    latest.current = { edges, runtimes };
  }, [edges, runtimes]);
  useEffect(() => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    let sequence = 0;
    const calm = (id: string): void => {
      timers.delete(id);
      setDelivering((previous) => {
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
    };
    const receive = (chatId: string, delivery: DesktopChatSourceDelivery): void => {
      const { edges: current, runtimes: targets } = latest.current;
      for (const id of deliveryEdgeIds(current, targets, chatId, delivery.source)) {
        sequence += 1;
        const edge = { sequence, passages: delivery.passages };
        setDelivering((previous) => new Map(previous).set(id, edge));
        clearTimeout(timers.get(id));
        timers.set(
          id,
          setTimeout(() => calm(id), deliveryMs(delivery.passages)),
        );
      }
    };
    const unsubscribe = subscribeChatSourceDeliveries(receive);
    return (): void => {
      unsubscribe();
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, []);
  return delivering;
}
