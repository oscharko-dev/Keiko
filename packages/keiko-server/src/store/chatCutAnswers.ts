// Which stored answers the model cut at its length limit (#4885). A table of its own rather than a
// key in the tool transcript: an older Keiko refuses a transcript with an unknown key, and with it
// the whole Chat, but reads past a table it does not know. For the same reason the table is not a
// numbered migration, which an older Keiko would refuse as a newer store.
import type { DatabaseSync } from "node:sqlite";

import {
  CHAT_CUT_ANSWERS_MAX,
  isChatCutAnswer,
  type ChatCutAnswer,
} from "@oscharko-dev/keiko-contracts/bff-wire";

import { invalidRequest } from "./errors.js";

export function ensureChatCutAnswersTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_answer_cuts (
    message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
    answer TEXT NOT NULL CHECK (length(answer) <= 64),
    reason TEXT NOT NULL CHECK (length(reason) <= 32),
    PRIMARY KEY (message_id, answer)
  ) STRICT`);
}

/**
 * The records of a user turn as one column of the message row, so reading a Chat costs no statement
 * per message. `id` is the message's: the cut table has no column of that name.
 */
export const CHAT_CUT_ANSWERS_COLUMN =
  "(SELECT json_group_array(json_object('reason', reason, 'answer', answer) ORDER BY rowid) FROM chat_answer_cuts WHERE message_id = id) AS cut_answers_json";

/** The records oldest first, and how many rows did not read as one. */
export function parseChatCutAnswers(json: string): {
  readonly records: readonly ChatCutAnswer[];
  readonly dropped: number;
} {
  const rows = JSON.parse(json) as readonly unknown[];
  const records = rows.filter(isChatCutAnswer);
  return { records, dropped: rows.length - records.length };
}

/** One record per answer text. A full list refuses: an older answer never loses its record. */
export function insertChatCutAnswer(db: DatabaseSync, messageId: string, cut: ChatCutAnswer): void {
  deleteChatCutAnswer(db, messageId, cut.answer);
  const held = db
    .prepare("SELECT COUNT(*) AS count FROM chat_answer_cuts WHERE message_id = ?")
    .get(messageId);
  if (Number(held?.count) >= CHAT_CUT_ANSWERS_MAX) throw invalidRequest("Too many cut answers.");
  db.prepare("INSERT INTO chat_answer_cuts (message_id, answer, reason) VALUES (?, ?, ?)").run(
    messageId,
    cut.answer,
    cut.reason,
  );
}

export function deleteChatCutAnswer(db: DatabaseSync, messageId: string, answer: string): void {
  db.prepare("DELETE FROM chat_answer_cuts WHERE message_id = ? AND answer = ?").run(
    messageId,
    answer,
  );
}
