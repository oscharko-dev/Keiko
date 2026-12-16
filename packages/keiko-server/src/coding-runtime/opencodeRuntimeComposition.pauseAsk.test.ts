// #4698 review: a governed ask the run's pause held keeps its window; the server moves the
// runtime's stamp on by exactly the time it held the ask, and judges every other ask as before.
import { describe, expect, it } from "vitest";

import { askRebasedForPause } from "./opencodeRuntimeComposition.js";

const STAMP = "2026-01-01T01:00:00.000Z";

function ask(expiresAt: unknown): Readonly<Record<string, unknown>> {
  return {
    action: "permission-request",
    runId: "run-1",
    actionId: "action-1",
    properties: { id: "per_1", permission: "keiko_governed", metadata: { expiresAt, kind: "x" } },
  };
}

describe("a governed ask held by the run's pause", () => {
  it("moves the runtime's stamp on by the time the server held it", () => {
    const held = askRebasedForPause(ask(STAMP), 2 * 60 * 60_000);
    expect(held).toMatchObject({
      action: "permission-request",
      properties: {
        id: "per_1",
        metadata: { expiresAt: "2026-01-01T03:00:00.000Z", kind: "x" },
      },
    });
  });

  it("passes an ask that was not held, or carries no well-formed stamp, on unchanged", () => {
    const unheld = ask(STAMP);
    expect(askRebasedForPause(unheld, 0)).toBe(unheld);
    for (const malformed of [ask("not-a-time"), ask(7), { action: "permission-request" }])
      expect(askRebasedForPause(malformed, 60_000)).toBe(malformed);
  });
});
