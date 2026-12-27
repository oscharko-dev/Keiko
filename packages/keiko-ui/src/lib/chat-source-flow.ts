// What the connected sources of a Chat delivered into an open request, as it arrives. A leaf module:
// the request watcher publishes, the connection lines listen.
import type { DesktopChatSourceDelivery } from "@oscharko-dev/keiko-contracts/bff-wire";

export type ChatSourceDeliveryListener = (
  chatId: string,
  delivery: DesktopChatSourceDelivery,
) => void;

const listeners = new Set<ChatSourceDeliveryListener>();

export function subscribeChatSourceDeliveries(listener: ChatSourceDeliveryListener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function publishChatSourceDelivery(
  chatId: string,
  delivery: DesktopChatSourceDelivery,
): void {
  for (const listener of listeners) listener(chatId, delivery);
}
