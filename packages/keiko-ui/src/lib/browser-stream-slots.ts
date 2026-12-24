// A browser allows six HTTP/1.1 connections per origin. Persistent streams may hold four of them;
// the other two stay free so a finite read (a run status read, readiness, a snapshot) never queues
// behind streams until its own deadline expires (U-37). The reservation covers the EventSource and
// fetch-event streams admitted here, and the one stream that carries every Chat turn of a page
// (`chat-turn-transport`): however many Chats answer at once they take one slot, so concurrent Chats
// and Workbenches never take the two reserved connections and a Stop or an approval never waits for
// a turn to end (#4681). While that stream waits for a slot, its turns say so. The ceiling is enforced at admission by an
// origin-wide Web Locks pool shared by every document of the origin: the shared event-source pool
// and every direct stream take a lease before they open a connection.
export const PERSISTENT_STREAM_CONNECTION_CEILING = 4;

export function persistentStreamSlotName(index: number): string {
  return `keiko:persistent-stream:${String(index)}`;
}

// Direct streams probe from the top to leave the shared pool as many slots as possible.
export function directStreamSlotNames(count = PERSISTENT_STREAM_CONNECTION_CEILING): string[] {
  return Array.from({ length: count }, (_, offset) => persistentStreamSlotName(count - 1 - offset));
}
