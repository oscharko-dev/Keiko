import { expect, it } from "vitest";
import {
  assertCancelledHistory,
  assertCancellation,
} from "../../../../scripts/testing/release-lab/chat/cancel-evidence.mjs";

const turns = [
  { role: "user", turnState: "cancelled", content: "one" },
  { role: "user", content: "two" },
  { role: "assistant", content: "new" },
];
it("LAB-0026 rejects lost or duplicated turns and cross-turn text", () => {
  const read = (rows: object[]): void => {
    assertCancelledHistory(rows, "one", "two", "new");
  };
  expect(() => {
    read(turns);
  }).not.toThrow();
  for (const rows of [
    turns.slice(1),
    [...turns, ...turns],
    [...turns].reverse(),
    turns.map((row) => ({ ...row, turnState: "complete" })),
    turns.map((row) => (row.role === "assistant" ? { ...row, content: "oldnew" } : row)),
  ])
    expect(() => {
      read(rows);
    }).toThrow();
});

function events(correlationId: string, terminal: string): object[] {
  return ["gateway.stream.started", "chat.request.dispatch", terminal].map((op) => ({
    correlationId,
    op,
    stream: true,
    streaming: true,
    loss: "none",
    completeness: "complete",
    finishReason: "stop",
  }));
}
it("requires a real cancellation outcome followed by a separate clean completion", () => {
  const stopped = events("first", "gateway.stream.abandoned");
  const success = events("second", "gateway.stream.completed");
  const actual = [...stopped, ...success];
  expect(() => {
    assertCancellation(actual);
  }).not.toThrow();
  for (const cases of [
    success,
    [...success, ...stopped],
    [...stopped, ...stopped],
    [...actual, ...success.slice(1)],
    [...stopped.slice(0, 2), ...success],
    actual.map((row) => ({ ...row, loss: "unknown" })),
    actual.map((row) => ({ ...row, finishReason: "length" })),
  ])
    expect(() => {
      assertCancellation(cases);
    }).toThrow();
});
