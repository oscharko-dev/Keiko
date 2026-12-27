// The one reading of the stored "unfinished answer" records over a list of messages. Every server
// path that hands an earlier answer on asks here, so none takes a cut answer for complete.
import {
  chatCutAnswerReason,
  type ChatCutAnswer,
  type ChatMessage,
} from "@oscharko-dev/keiko-contracts/bff-wire";

export const CUT_ANSWER_NOTE =
  "[Keiko: this answer was cut off at the model's length limit and is not complete.]";

interface AnswerRow {
  readonly id: string;
  readonly role: string;
  readonly content: string;
  readonly groundedAnswer?: ChatMessage["groundedAnswer"];
  readonly responseVersions?: ChatMessage["responseVersions"];
}

/**
 * Ids of the answers in `rows` that a turn records as unfinished. The records of all earlier turns
 * count, because two turns of one chat can overlap and an answer then follows a later question. A
 * record marks one answer only, so a later finished answer with the same text stays finished. A
 * grounded answer says it itself, in its incomplete-answer marker.
 */
export function cutAnswerIds<Row extends AnswerRow>(
  rows: readonly Row[],
  recordsOfTurn: (user: Row) => readonly ChatCutAnswer[] | undefined,
): ReadonlySet<string> {
  const cut = new Set<string>();
  const records: ChatCutAnswer[] = [];
  for (const row of rows) {
    if (row.role === "user") records.push(...(recordsOfTurn(row) ?? []));
    else if (row.role === "assistant") {
      if (takeRecord(records, row.content) || markedCut(row)) cut.add(row.id);
      useUpVersionRecords(records, row);
    }
  }
  return cut;
}

/** Whether a record names this answer; the record is used up by it. */
function takeRecord(records: ChatCutAnswer[], answer: string): boolean {
  const index = records.findIndex((record) => chatCutAnswerReason([record], answer) !== undefined);
  if (index < 0) return false;
  records.splice(index, 1);
  return true;
}

// A record of an earlier version belongs to this answer too and names no later one.
function useUpVersionRecords(records: ChatCutAnswer[], row: AnswerRow): void {
  for (const version of row.responseVersions ?? []) {
    if (version.content !== row.content) takeRecord(records, version.content);
  }
}

function markedCut(row: AnswerRow): boolean {
  return (
    row.groundedAnswer?.uncertainty.some((marker) => marker.kind === "incomplete-answer") === true
  );
}

/** The rows as they read, each unfinished answer led by its note, so a later cap keeps the note. */
export function withCutNotes<Row extends AnswerRow>(
  rows: readonly Row[],
  recordsOfTurn: (user: Row) => readonly ChatCutAnswer[] | undefined,
): readonly Row[] {
  const cut = cutAnswerIds(rows, recordsOfTurn);
  return rows.map((row) =>
    cut.has(row.id) ? { ...row, content: `${CUT_ANSWER_NOTE}\n${row.content}` } : row,
  );
}
