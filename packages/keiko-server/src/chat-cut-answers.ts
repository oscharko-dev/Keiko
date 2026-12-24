// The one reading of the stored "unfinished answer" records over a list of messages. Every server
// path that hands an earlier answer on asks here, so none takes a cut answer for complete.
import { chatCutAnswerReason, type ChatCutAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";

export const CUT_ANSWER_NOTE =
  "[Keiko: this answer was cut off at the model's length limit and is not complete.]";

interface AnswerRow {
  readonly id: string;
  readonly role: string;
  readonly content: string;
}

/**
 * Ids of the answers in `rows` that a turn records as unfinished. The records of all earlier turns
 * count: two turns of one chat can overlap, and an answer then follows a later question.
 */
export function cutAnswerIds<Row extends AnswerRow>(
  rows: readonly Row[],
  recordsOfTurn: (user: Row) => readonly ChatCutAnswer[] | undefined,
): ReadonlySet<string> {
  const cut = new Set<string>();
  const records: ChatCutAnswer[] = [];
  for (const row of rows) {
    if (row.role === "user") records.push(...(recordsOfTurn(row) ?? []));
    else if (row.role === "assistant" && chatCutAnswerReason(records, row.content) !== undefined)
      cut.add(row.id);
  }
  return cut;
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
