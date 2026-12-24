import { check } from "../desktop/proof.mjs";

const operations = [
  "gateway.stream.started",
  "chat.request.dispatch",
  "chat.response.streamed",
  "gateway.stream.completed",
];

export function streamEvents(rows) {
  const starts = rows.filter((row) => row.op === operations[0] && row.streaming === true);
  check(starts.length === 1 && starts[0].correlationId, "ambiguous-stream");
  const turn = rows.filter((row) => row.correlationId === starts[0].correlationId);
  const events = turn.filter((row) => operations.includes(row.op));
  check(
    events.length === operations.length &&
      events.every((row, index) => row.op === operations[index]),
    "stream-lifecycle",
  );
  check(
    turn.every((row) => row.loss === "none" && row.completeness === "complete"),
    "timeline-loss",
  );
  const [, dispatch, stream, completion] = events;
  check(
    dispatch.stream === true && stream.dataEvents > 1 && stream.outcome === "completed",
    "incomplete-stream",
  );
  check(completion.chunkCount > 0 && completion.finishReason === "stop", "wrong-terminal");
  return { events: stream.dataEvents };
}

export function assertAnswer({ reply, persisted, rendered, reloaded }) {
  check(
    reply && persisted === reply && rendered === reply && reloaded === reply,
    "answer-mismatch",
  );
}

export function liveOnly(result) {
  check(
    result.model === "local-profile" && /^[a-f0-9]{64}$/u.test(result.modelSha256),
    "unverified-model-path",
  );
  check(result.events > 1 && result.replyVerified === true, "missing-stream-witness");
}

export function clientHealth({ errors, consoleErrors, violations }) {
  check(errors === 0, "page-error");
  check(consoleErrors === 0, "console-error");
  check(violations === 0, "accessibility");
}
