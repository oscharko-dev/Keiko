import { check } from "../desktop/proof.mjs";

export function assertCancelledHistory(rows, first, next, answer) {
  check(rows.length === 3, "cancel-turn-count");
  const [cancelled, sent, reply] = rows;
  check(
    cancelled.role === "user" && cancelled.turnState === "cancelled" && cancelled.content === first,
    "cancel-state",
  );
  check(sent.role === "user" && sent.content === next, "cancel-next");
  check(reply.role === "assistant" && reply.content === answer, "cancel-late-content");
}

function stream(rows, correlation) {
  const turn = rows.filter((row) => row.correlationId === correlation);
  check(
    turn.length > 0 && turn.every((row) => row.loss === "none" && row.completeness === "complete"),
    "cancel-evidence-incomplete",
  );
  const dispatched = turn.filter((row) => row.op === "chat.request.dispatch" && row.stream);
  check(dispatched.length === 1, "cancel-replayed");
  const terminal = turn.filter((row) =>
    ["gateway.stream.completed", "gateway.stream.failed", "gateway.stream.abandoned"].includes(
      row.op,
    ),
  );
  check(terminal.length === 1, "cancel-terminal");
  return terminal[0];
}

export function assertCancellation(rows) {
  const starts = rows.filter(
    (row) => row.op === "gateway.stream.started" && row.streaming === true,
  );
  const ids = starts.map((row) => row.correlationId);
  check(ids.length === 2 && ids.every(Boolean) && new Set(ids).size === 2, "cancel-streams");
  const cancelled = stream(rows, ids[0]);
  const next = stream(rows, ids[1]);
  check(
    cancelled.op === "gateway.stream.abandoned" ||
      (cancelled.op === "gateway.stream.failed" && cancelled.errorKind === "cancelled"),
    "cancel-outcome",
  );
  check(next.op === "gateway.stream.completed" && next.finishReason === "stop", "cancel-successor");
}
