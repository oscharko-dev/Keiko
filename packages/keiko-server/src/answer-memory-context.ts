import {
  CHAT_MESSAGE_MEMORY_CONTEXT_MAX_IDS,
  type ChatMessageMemoryContext,
  type ConversationMemoryResultWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";

// #4215: the record of which retrieved memories were SENT to the model for one assistant answer.
// Ids only; the standing profile is supplied with every answer and is never listed. A caller passes
// the ids of the prompt it actually built, never the retrieval result: memory that was retrieved
// but dropped by prompt fitting, or never placed in a prompt, must not appear here.

/** Absent when memory was not in play for the turn: no information, never "no memory". */
export function answerMemoryContext(
  memory: ConversationMemoryResultWire | undefined,
  sentMemoryIds: readonly string[],
): ChatMessageMemoryContext | undefined {
  if (memory?.context.enabled !== true) return undefined;
  const retrieved = new Set(memory.context.memories.map((entry) => entry.memoryId));
  const ids = [...new Set(sentMemoryIds)]
    .filter((id) => retrieved.has(id))
    .slice(0, CHAT_MESSAGE_MEMORY_CONTEXT_MAX_IDS);
  return { schemaVersion: 1, sentMemoryIds: ids };
}

/**
 * A grounded answer places the whole retrieved block in the question it hands the synthesis
 * model, so those memories were sent exactly when a synthesis request was dispatched (the sent
 * prompt is what `promptContext` measures) and the block had text. Anything else sent none.
 */
export function groundedAnswerMemoryContext(
  memory: ConversationMemoryResultWire | undefined,
  modelRequestDispatched: boolean,
): ChatMessageMemoryContext | undefined {
  if (memory?.context.enabled !== true) return undefined;
  const blockSent = modelRequestDispatched && memory.context.text.trim().length > 0;
  return answerMemoryContext(
    memory,
    blockSent ? memory.context.memories.map((entry) => entry.memoryId) : [],
  );
}
