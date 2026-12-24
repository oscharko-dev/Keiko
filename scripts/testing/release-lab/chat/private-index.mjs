import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { check } from "../desktop/proof.mjs";

export function assertProjection({ content, documents }, input) {
  check(content === input.question, "document-visible-draft");
  check(documents.length === 1 && documents[0].displayName === input.name, "document-ownership");
  const { text } = documents[0];
  check(text.includes(input.code) && text.includes(input.marker), "document-content");
  check(!text.includes(input.personal), "document-unredacted");
  check(text === input.projected, "document-projection-changed");
}

function entries(db, chatId) {
  return db
    .prepare(
      "SELECT content, document_context_json AS documents FROM chat_messages WHERE chat_id=? AND role='user' AND document_context_json IS NOT NULL",
    )
    .all(chatId);
}

// The live join goes through chat_messages, so it cannot see text that outlives its message.
// Ask the index itself: a purged document must leave no posting behind.
function assertPurged(db, table, input) {
  const left = db
    .prepare("SELECT rowid FROM " + table + " WHERE " + table + " MATCH ?")
    .all(input.marker);
  check(left.length === 0, "document-index-residue");
}

function assertRecall(db, table, input) {
  const matches = db
    .prepare(
      "SELECT m.chat_id AS id FROM " +
        table +
        " f JOIN chat_messages m ON m.rowid=f.rowid WHERE " +
        table +
        " MATCH ? AND m.document_context_json IS NOT NULL",
    )
    .all(input.marker);
  check(matches.length === 1, "document-recall-count");
  check(matches[0].id === input.id, "document-recall-scope");
}

function inspectStore(stateDir, inspect) {
  const db = new DatabaseSync(join(stateDir, "ui", "keiko-ui.db"), { readOnly: true });
  try {
    inspect(db);
  } finally {
    db.close();
  }
}

export function inspectPurgedIndex(stateDir, input) {
  inspectStore(stateDir, (db) => {
    assertPurged(db, "chat_history_words", input);
    assertPurged(db, "chat_history_fragments", input);
    check(entries(db, input.id).length === 0, "document-stored-count");
  });
}

export function inspectIndex(stateDir, input) {
  inspectStore(stateDir, (db) => {
    const rows = entries(db, input.id);
    check(rows.length === 1, "document-stored-count");
    assertProjection({ content: rows[0].content, documents: JSON.parse(rows[0].documents) }, input);
    assertRecall(db, "chat_history_words", input);
    assertRecall(db, "chat_history_fragments", input);
  });
}

export function assertPrivate(rows, inputs) {
  check(rows.length > 0 && inputs.length === 2, "document-logs");
  const text = JSON.stringify(rows);
  for (const input of inputs) {
    for (const field of ["marker", "code", "personal", "question"])
      check(!text.includes(input[field]), "document-log-body");
  }
}
