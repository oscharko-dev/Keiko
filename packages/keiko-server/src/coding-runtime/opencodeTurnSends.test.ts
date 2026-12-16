import { describe, expect, it, vi } from "vitest";

import { turnSendsSettled, turnStartingSend, type TurnSendRun } from "./opencodeTurnSends.js";

describe("the run's turn-starting sends", () => {
  it("settles at once when nothing is in flight", async () => {
    await expect(turnSendsSettled({})).resolves.toBeUndefined();
  });

  it("records every send until it settled, answered or failed", async () => {
    const run: TurnSendRun = {};
    let answer: (value: string) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    const answered = turnStartingSend(
      run,
      new Promise<string>((resolve) => {
        answer = resolve;
      }),
    );
    const failed = turnStartingSend(
      run,
      new Promise<string>((_resolve, reject) => {
        fail = reject;
      }),
    );
    expect(run.turnSendsInFlight?.size).toBe(2);
    const settled = turnSendsSettled(run, 60_000);
    answer("receipt");
    fail(new Error("refused"));
    await expect(answered).resolves.toBe("receipt");
    await expect(failed).rejects.toThrow("refused");
    await expect(settled).resolves.toBeUndefined();
    expect(run.turnSendsInFlight?.size).toBe(0);
  });

  it("stops waiting for a send that never answers once its bound passed", async () => {
    vi.useFakeTimers();
    try {
      const run: TurnSendRun = {};
      void turnStartingSend(run, new Promise<void>(() => undefined));
      const settled = turnSendsSettled(run, 1_000);
      const seen = vi.fn();
      void settled.then(seen);
      await vi.advanceTimersByTimeAsync(999);
      expect(seen).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(seen).toHaveBeenCalledOnce();
      expect(run.turnSendsInFlight?.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
