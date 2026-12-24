// A page of a chat shows a cut answer as cut only when the question that holds its record is on the
// page too (#4885). Such a page reaches back to it, so that no answer and no earlier version of one
// is shown as finished.
import {
  chatTurnEndAnswerFingerprint,
  type ChatMessage,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ChatMessagePage, UiStore } from "./store/types.js";

type PageStore = Pick<UiStore, "listCutQuestions" | "listMessagePage">;

/** Shown answer texts, by fingerprint, that no shown record names yet. */
type Unnamed = Map<string, number>;

// How many rows one read takes on the way back.
const REACH_BACK_ROWS = 64;

/**
 * `page`, led by the rows back to every question that its answers need. A record names one answer,
 * as the reading of the page does. Rows are looked at once, when the page takes them in.
 */
export function withCutQuestions(
  store: PageStore,
  chatId: string,
  page: ChatMessagePage,
): ChatMessagePage {
  const [first] = page.messages;
  if (first === undefined || page.earlierCursor === undefined) return page;
  let older = store.listCutQuestions(chatId, first.id);
  const unnamed: Unnamed = new Map();
  let shown = page;
  let added = page.messages;
  while (older.length > 0 && added.length > 0) {
    readRows(unnamed, added);
    const at = oldestNeeded(older, unnamed);
    const needed = older[at];
    if (needed === undefined) break;
    const next = reachBack(store, chatId, shown, needed.id);
    added = next.messages.slice(0, next.messages.length - shown.messages.length);
    shown = next;
    // The questions from `needed` on are shown now, and are read with the rows taken in.
    older = older.slice(0, at);
  }
  return shown;
}

/** Adds the answers of `rows`, then lets the records of their questions name them. */
function readRows(unnamed: Unnamed, rows: readonly ChatMessage[]): void {
  for (const row of rows) {
    if (row.role !== "assistant") continue;
    const versions = (row.responseVersions ?? []).map((version) => version.content);
    for (const content of new Set([row.content, ...versions])) {
      const fingerprint = chatTurnEndAnswerFingerprint(content);
      unnamed.set(fingerprint, (unnamed.get(fingerprint) ?? 0) + 1);
    }
  }
  for (const row of rows) takeRecords(unnamed, row);
}

/** Whether a record of this question names an answer still unnamed; each one that does uses it up. */
function takeRecords(unnamed: Unnamed, question: ChatMessage): boolean {
  let named = false;
  for (const record of question.toolTranscript?.cutAnswers ?? []) {
    const open = unnamed.get(record.answer) ?? 0;
    if (open === 0) continue;
    unnamed.set(record.answer, open - 1);
    named = true;
  }
  return named;
}

/** Where in `older` the oldest question stands that a shown answer needs; -1 for none. */
function oldestNeeded(older: readonly ChatMessage[], unnamed: Unnamed): number {
  const open: Unnamed = new Map(unnamed);
  let oldest = -1;
  for (let at = older.length - 1; at >= 0; at -= 1) {
    const question = older[at];
    if (question !== undefined && takeRecords(open, question)) oldest = at;
  }
  return oldest;
}

/** `page`, led by the rows from `rowId` on. */
function reachBack(
  store: PageStore,
  chatId: string,
  page: ChatMessagePage,
  rowId: string,
): ChatMessagePage {
  const chunks: (readonly ChatMessage[])[] = [];
  let cursor = page.earlierCursor;
  while (cursor !== undefined) {
    const earlier = store.listMessagePage(chatId, REACH_BACK_ROWS, cursor);
    if (earlier === undefined) break;
    const at = earlier.messages.findIndex((row) => row.id === rowId);
    chunks.unshift(at < 0 ? earlier.messages : earlier.messages.slice(at));
    cursor = at > 0 ? rowId : earlier.earlierCursor;
    if (at >= 0) break;
  }
  const messages = [...chunks.flat(), ...page.messages];
  return cursor === undefined ? { messages } : { messages, earlierCursor: cursor };
}
