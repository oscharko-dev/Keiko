// A page of a chat shows a cut answer as cut only when the question that holds its record is on the
// page too (#4885). Such a page reaches back to it, so that no answer and no earlier version of one
// is shown as finished.
import {
  chatTurnEndAnswerFingerprint,
  type ChatCutAnswer,
  type ChatMessage,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ChatMessagePage, CutQuestion, UiStore } from "./store/types.js";

type PageStore = Pick<UiStore, "listCutQuestions" | "listMessagePage">;

// How many rows one read takes on the way back.
const REACH_BACK_ROWS = 64;

/**
 * What the way back still looks for. Rows are read newest first, so a record only ever names an
 * answer that stands after its question, and one record names one answer.
 */
class UnnamedAnswers {
  // Answer texts read and not yet named, and records of questions not yet read, by fingerprint.
  private readonly answers = new Map<string, number>();
  private readonly records = new Map<string, number>();
  // The fingerprints that have both: only for these is it worth reading further back.
  private readonly open = new Set<string>();

  constructor(older: readonly CutQuestion[]) {
    for (const question of older) {
      for (const record of question.cutAnswers) this.count(this.records, record.answer, 1);
    }
  }

  worthReadingOn(): boolean {
    return this.open.size > 0;
  }

  /** Reads the row before those read so far; true when a record of it names an answer. */
  read(row: ChatMessage, older: boolean): boolean {
    if (row.role === "assistant") this.addAnswer(row);
    let named = false;
    for (const record of recordsOf(row)) {
      if (older) this.count(this.records, record.answer, -1);
      if ((this.answers.get(record.answer) ?? 0) === 0) continue;
      this.count(this.answers, record.answer, -1);
      named = true;
    }
    return named;
  }

  private addAnswer(row: ChatMessage): void {
    const versions = (row.responseVersions ?? []).map((version) => version.content);
    for (const content of new Set([row.content, ...versions])) {
      this.count(this.answers, chatTurnEndAnswerFingerprint(content), 1);
    }
  }

  private count(of: Map<string, number>, fingerprint: string, delta: number): void {
    of.set(fingerprint, (of.get(fingerprint) ?? 0) + delta);
    const both =
      (this.answers.get(fingerprint) ?? 0) > 0 && (this.records.get(fingerprint) ?? 0) > 0;
    if (both) this.open.add(fingerprint);
    else this.open.delete(fingerprint);
  }
}

function recordsOf(row: ChatMessage): readonly ChatCutAnswer[] {
  return row.role === "user" ? (row.toolTranscript?.cutAnswers ?? []) : [];
}

/**
 * `page`, led by the rows back to every question that its answers need. Each row is read once, on
 * the way back from the page. Beyond the rows taken in, a page costs one read of the chat's earlier
 * recorded questions and at most one batch of rows.
 */
export function withCutQuestions(
  store: PageStore,
  chatId: string,
  page: ChatMessagePage,
): ChatMessagePage {
  const [first] = page.messages;
  if (first === undefined || page.earlierCursor === undefined) return page;
  const older = store.listCutQuestions(chatId, first.id);
  if (older.length === 0) return page;
  const unnamed = new UnnamedAnswers(older);
  for (const row of [...page.messages].reverse()) unnamed.read(row, false);
  return reachBack(store, chatId, page, unnamed);
}

/** The rows before `cursor`, newest first, each with the cursor a page starting at it has. */
function* rowsBefore(
  store: PageStore,
  chatId: string,
  cursor: string | undefined,
): Generator<readonly [ChatMessage, string | undefined]> {
  let next = cursor;
  while (next !== undefined) {
    const earlier = store.listMessagePage(chatId, REACH_BACK_ROWS, next);
    if (earlier === undefined) return;
    next = earlier.earlierCursor;
    for (const [at, row] of [...earlier.messages.entries()].reverse()) {
      yield [row, at > 0 || next !== undefined ? row.id : undefined];
    }
  }
}

/** `page`, led by the rows from the oldest question on that names one of its answers. */
function reachBack(
  store: PageStore,
  chatId: string,
  page: ChatMessagePage,
  unnamed: UnnamedAnswers,
): ChatMessagePage {
  if (!unnamed.worthReadingOn()) return page;
  const taken: ChatMessage[] = [];
  let needed = 0;
  let earlierCursor = page.earlierCursor;
  for (const [row, cursor] of rowsBefore(store, chatId, page.earlierCursor)) {
    taken.push(row);
    if (unnamed.read(row, true)) {
      needed = taken.length;
      earlierCursor = cursor;
    }
    if (!unnamed.worthReadingOn()) break;
  }
  if (needed === 0) return page;
  const messages = [...taken.slice(0, needed).reverse(), ...page.messages];
  return earlierCursor === undefined ? { messages } : { messages, earlierCursor };
}
