// What a browser receives of a memory result (#4698 review). Retrieval stamps each rendered entry
// with the version it was rendered from (a digest of the whole record's text, and the ids and
// digests of the earlier values it showed) so every send boundary can check it. That identity is
// the server's own: a response projects it away explicitly, so a clipped excerpt never travels
// with a digest of the text it clipped, nor with ids of records the excerpt does not show.

import type {
  ConversationMemoryContextEntryWire,
  ConversationMemoryResultWire,
  ConversationStandingProfileEntryWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  MemoryContextBlock,
  MemoryContextBlockEntry,
} from "@oscharko-dev/keiko-memory-retrieval";

function publicEntry(
  entry: ConversationMemoryContextEntryWire,
): ConversationMemoryContextEntryWire {
  if (entry.version === undefined) return entry;
  const { version: _version, ...shown } = entry;
  return shown;
}

function publicProfileEntry(
  entry: ConversationStandingProfileEntryWire,
): ConversationStandingProfileEntryWire {
  return { memoryId: entry.memoryId, text: entry.text };
}

/** A Chat memory result as a response carries it: without any rendered version. */
export function publicConversationMemoryResult(
  memory: ConversationMemoryResultWire,
): ConversationMemoryResultWire {
  const { context } = memory;
  const { profile } = context;
  return {
    ...memory,
    context: {
      ...context,
      memories: context.memories.map(publicEntry),
      ...(profile === undefined
        ? {}
        : { profile: { ...profile, entries: profile.entries.map(publicProfileEntry) } }),
    },
  };
}

function publicBlockEntry(
  entry: MemoryContextBlockEntry,
): Omit<MemoryContextBlockEntry, "bodySha256" | "earlierValueVersions"> {
  const { bodySha256: _digest, earlierValueVersions: _earlier, ...shown } = entry;
  return shown;
}

/** A retrieval's context block as `/api/memory/context` returns it: without rendered versions. */
export function publicMemoryContextBlock(block: MemoryContextBlock): {
  readonly text: string;
  readonly memories: readonly Omit<
    MemoryContextBlockEntry,
    "bodySha256" | "earlierValueVersions"
  >[];
} {
  return { text: block.text, memories: block.memories.map(publicBlockEntry) };
}
