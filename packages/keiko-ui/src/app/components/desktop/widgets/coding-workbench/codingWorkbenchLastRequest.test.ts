import { describe, expect, it } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTurn,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { lastRequest, lastRequestKey } from "./codingWorkbenchLastRequest";

const at = (minute: number): string => new Date(Date.UTC(2026, 11, 22, 10, minute)).toISOString();

function turn(
  turnId: string,
  minute: number,
  facts: { readonly byKeiko?: boolean; readonly truncated?: boolean } = {},
): CodingSafeActivityTurn {
  return {
    turnId,
    messages: [
      {
        messageId: turnId,
        role: "user",
        ...(facts.byKeiko === true ? { origin: "keiko" as const } : {}),
        occurredAt: at(minute),
        truncated: false,
        segments: [],
      },
    ],
    tools: [{ callId: turnId, tool: "read", state: "succeeded", occurredAt: at(minute) }],
    truncated: facts.truncated ?? false,
  };
}

function feed(
  turns: readonly CodingSafeActivityTurn[],
  truncated = false,
): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run",
    updatedAt: at(9),
    truncated,
    droppedEventCount: 0,
    turns,
  };
}

const seen = (value: AvailableCodingSafeActivityFeed): unknown => {
  const request = lastRequest(value);
  return (
    request && {
      tools: request.tools.map(({ callId }) => callId),
      startedAt: request.startedAt,
      opensRun: request.opensRun,
    }
  );
};

describe("the person's newest request", () => {
  it("is unknown while nothing was asked", () => {
    expect(lastRequest(feed([]))).toBeUndefined();
    expect(
      lastRequest(feed([{ turnId: "empty", messages: [], tools: [], truncated: false }])),
    ).toBeUndefined();
  });

  it("begins with the run when nothing was asked before it", () => {
    const only = [turn("first", 1), turn("goes-on", 2, { byKeiko: true })];
    const expected = { tools: ["first", "goes-on"], startedAt: Date.parse(at(1)), opensRun: true };
    expect(seen(feed(only))).toEqual(expected);
    // Something may have been asked before what is left.
    expect(seen(feed(only, true))).toEqual({ ...expected, opensRun: false });
    expect(seen(feed([turn("first", 1, { truncated: true }), ...only.slice(1)]))).toEqual({
      ...expected,
      opensRun: false,
    });
  });

  it("leaves earlier requests out and takes Keiko's continuations in", () => {
    const turns = [
      turn("first", 1),
      turn("second", 2),
      turn("check", 3, { byKeiko: true }),
      turn("deliver", 4, { byKeiko: true }),
    ];
    expect(seen(feed(turns))).toEqual({
      tools: ["second", "check", "deliver"],
      startedAt: Date.parse(at(2)),
      opensRun: false,
    });
  });

  it("has a key of its own that a continuation does not change", () => {
    const first = [turn("first", 1)];
    const key = lastRequestKey(feed(first));
    expect(key).toBeDefined();
    expect(lastRequestKey(feed([...first, turn("goes-on", 2, { byKeiko: true })]))).toBe(key);
    expect(lastRequestKey(feed([...first, turn("second", 3)]))).not.toBe(key);
    expect(lastRequestKey(feed([]))).toBeUndefined();
    expect(lastRequestKey(null)).toBeUndefined();
  });

  it("uses what is left when the request itself was dropped", () => {
    expect(seen(feed([turn("goes-on", 3, { byKeiko: true })], true))).toEqual({
      tools: ["goes-on"],
      startedAt: Date.parse(at(3)),
      opensRun: false,
    });
  });
});
