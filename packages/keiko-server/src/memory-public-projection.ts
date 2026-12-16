import type { ConversationMemoryContextEntryWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  MemoryContextBlock,
  MemoryContextBlockEntry,
} from "@oscharko-dev/keiko-memory-retrieval";
import { bindChatMemoryRenderedVersion, renderedVersionOf } from "./memory-admission.js";

/** Only display fields enter the Chat result. Admission gets the full version privately. */
export function publicConversationMemoryEntry(
  entry: MemoryContextBlockEntry,
): ConversationMemoryContextEntryWire {
  return bindChatMemoryRenderedVersion(
    {
      memoryId: String(entry.memoryId),
      bodyExcerpt: entry.bodyExcerpt,
      inclusionReason: entry.inclusionReason,
      sourceKind: entry.sourceKind,
      ...(entry.captureRationale === undefined ? {} : { captureRationale: entry.captureRationale }),
      sensitivity: entry.sensitivity,
      confidence: entry.confidence,
      status: entry.status,
      capturedAt: entry.capturedAt,
      ...(entry.earlierValues === undefined ? {} : { earlierValues: entry.earlierValues }),
    },
    renderedVersionOf(entry),
  );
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
