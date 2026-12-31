// Which supplied memories an answer actually drew on. This is remembered for "Vergiss das" and never
// strengthens a memory: an answer repeating a false memory must not entrench it (#4212).

import type { MemoryId, MemoryScope } from "@oscharko-dev/keiko-contracts";
import { wholeMemoryWords } from "@oscharko-dev/keiko-contracts/memory";
import { poolWordsInScopes, type PoolWords } from "@oscharko-dev/keiko-memory-retrieval";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";

import { vaultAsQueryPort } from "./memory-query-port.js";

const MAX_USED_PER_TURN = 3;
const DISTINCTIVE_TOKEN_LENGTH = 6;

// A word of at least three characters that most of the person's memories do not state, read by the
// same rule as retrieval reads them (#4205 L5): no list of any language names words that say nothing.
const MIN_TOKEN_LENGTH = 3;

// An answer drew on a memory only when it repeats a word no other memory of the store states. A word
// several memories share ("the", "und", "Postgres") cannot tell which of them the answer used, and a
// wrong attribution would offer the wrong memory to "Vergiss das", so the rule fails toward naming
// none. The count includes the memory itself only when the store holds it.
function statedByNoOther(token: string, pool: PoolWords, inPool: boolean): boolean {
  return pool.statedBy(token) <= (inPool ? 1 : 0);
}

function distinctiveTokens(text: string, pool: PoolWords): readonly string[] {
  // Retrieval may suggest a fact from a segment. Attribution can authorize a later Forget.
  return [...new Set(wholeMemoryWords(text))].filter(
    (token) => token.length >= MIN_TOKEN_LENGTH && !pool.isCommon(token),
  );
}

interface AnswerPool {
  readonly words: PoolWords;
  // The memories the words were counted over; a supplied memory outside them adds none of its own.
  readonly memoryIds: ReadonlySet<string>;
}

function answerUsesMemory(
  memory: { readonly memoryId: string; readonly bodyExcerpt: string },
  assistantText: string,
  { words: pool, memoryIds }: AnswerPool,
): boolean {
  const memoryTokens = distinctiveTokens(memory.bodyExcerpt, pool);
  if (memoryTokens.length === 0) return false;
  const assistantTokens = new Set(distinctiveTokens(assistantText, pool));
  const shared = memoryTokens.filter((token) => assistantTokens.has(token));
  const inPool = memoryIds.has(memory.memoryId);
  if (!shared.some((token) => statedByNoOther(token, pool, inPool))) return false;
  if (shared.some((token) => token.length >= DISTINCTIVE_TOKEN_LENGTH)) return true;
  if (shared.length >= 2) return true;
  return shared.length === 1 && memoryTokens.length <= 3;
}

export type { AnswerPool };

export function memoriesUsedInAnswer(
  memories: readonly { readonly memoryId: MemoryId | string; readonly bodyExcerpt: string }[],
  assistantText: string,
  pool: AnswerPool,
): readonly MemoryId[] {
  const ids: MemoryId[] = [];
  for (const memory of memories) {
    if (ids.length >= MAX_USED_PER_TURN) break;
    const id = memory.memoryId as MemoryId;
    if (!ids.includes(id) && answerUsesMemory(memory, assistantText, pool)) {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * The memories an answer drew on, weighed against the memories of the scopes it was recalled from.
 * A failed read throws into the caller's post-commit guard: no use is recorded (fail closed).
 */
export function memoriesUsedInConversationAnswer(
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[],
  memories: readonly { readonly memoryId: MemoryId | string; readonly bodyExcerpt: string }[],
  assistantText: string,
): readonly MemoryId[] {
  return memoriesUsedInAnswer(
    memories,
    assistantText,
    poolWordsInScopes(vaultAsQueryPort(vault), { scopes, nowMs: Date.now() }),
  );
}
