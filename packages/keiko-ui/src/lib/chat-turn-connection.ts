// Each buffered request owns its signal, including when several chats share the page stream.
const connections = new WeakMap<AbortSignal, (waiting: boolean) => void>();

export function observeTurnConnection(
  signal: AbortSignal,
  publish: (waiting: boolean) => void,
): void {
  connections.set(signal, publish);
}

export function turnConnectionObserver(
  signal: AbortSignal | null | undefined,
): ((waiting: boolean) => void) | undefined {
  return signal == null ? undefined : connections.get(signal);
}
