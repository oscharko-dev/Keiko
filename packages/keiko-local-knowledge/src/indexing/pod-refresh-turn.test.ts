import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { describe, expect, it, vi } from "vitest";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import type { KnowledgeLogEvent, KnowledgeLogSink } from "../knowledge-log.js";
import { holdPodForIndexing, isPodBeingIndexed, waitUntilPodIsIdle } from "./active-runs.js";
import { inPodRefreshTurn, whenNoRunWritesPod } from "./pod-refresh-turn.js";

const POD = "cap-turn" as KnowledgeCapsuleId;

interface Gate {
  readonly open: Promise<void>;
  readonly release: () => void;
}

function gate(): Gate {
  let release = (): void => undefined;
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { open, release };
}

function recorder(): { readonly lines: KnowledgeLogEvent[]; readonly logSink: KnowledgeLogSink } {
  const lines: KnowledgeLogEvent[] = [];
  return {
    lines,
    logSink: {
      write: (event): void => {
        lines.push(event);
      },
    },
  };
}

const phases = (lines: readonly KnowledgeLogEvent[]): readonly unknown[] =>
  lines.map((line) => line.extra?.phase);

describe("inPodRefreshTurn", () => {
  it("starts a refresh of a pod only after the earlier one has ended, in arrival order", async () => {
    const first = gate();
    const order: string[] = [];
    const { lines, logSink } = recorder();
    const run = (name: string, held?: Gate): Promise<void> =>
      inPodRefreshTurn({ capsuleId: POD, logSink }, async () => {
        order.push(`${name} starts`);
        await held?.open;
        order.push(`${name} ends`);
      });

    const all = [run("one", first), run("two"), run("three")];
    await Promise.resolve();
    expect(order).toStrictEqual(["one starts"]);
    first.release();
    await Promise.all(all);

    expect(order).toStrictEqual([
      "one starts",
      "one ends",
      "two starts",
      "two ends",
      "three starts",
      "three ends",
    ]);
    expect(phases(lines)).toStrictEqual(["queued", "queued", "started", "started"]);
    const [queued] = lines;
    if (queued === undefined) throw new Error("no queued line");
    expect(queued.op).toBe("indexing.source.refresh-turn");
    expect(queued.correlationId).not.toBe(lines[1]?.correlationId);
    expectActivityLogProof(
      "indexing.source.refresh-turn.phase",
      formatActivityLogProofLine(queued),
    );
  });

  it("records how long a refresh waited", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const held = gate();
      const { lines, logSink } = recorder();
      const one = inPodRefreshTurn({ capsuleId: POD }, () => held.open);
      const two = inPodRefreshTurn({ capsuleId: POD, logSink }, () => Promise.resolve());
      vi.advanceTimersByTime(4_000);
      held.release();
      await Promise.all([one, two]);

      expect(lines.map((line) => line.durationMs)).toStrictEqual([0, 4_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not make refreshes of different pods wait for each other", async () => {
    const held = gate();
    const slow = inPodRefreshTurn({ capsuleId: POD }, () => held.open);
    await expect(
      inPodRefreshTurn({ capsuleId: "cap-other" as KnowledgeCapsuleId }, () =>
        Promise.resolve("done"),
      ),
    ).resolves.toBe("done");
    held.release();
    await slow;
  });

  it("keeps the place of a caller that waits, whatever the callers around it do", async () => {
    const first = gate();
    const second = gate();
    const order: string[] = [];
    const { lines, logSink } = recorder();
    const run = (name: string, held?: Gate): Promise<void> =>
      inPodRefreshTurn({ capsuleId: POD, logSink, runId: `run-${name}` }, async () => {
        order.push(name);
        await held?.open;
      });

    const one = run("first-one", first);
    const two = run("second-one", second);
    first.release();
    await one;
    const three = run("third-one");
    await Promise.resolve();
    expect(order).toStrictEqual(["first-one", "second-one"]);
    second.release();
    await Promise.all([two, three]);

    expect(order).toStrictEqual(["first-one", "second-one", "third-one"]);
    const byRun = lines.map((line) => [line.correlationId, line.extra?.phase]);
    expect(byRun).toStrictEqual([
      ["run-second-one", "queued"],
      ["run-second-one", "started"],
      ["run-third-one", "queued"],
      ["run-third-one", "started"],
    ]);
  });

  it("does not queue a refresh once every earlier one has been answered", async () => {
    const held = gate();
    const { lines, logSink } = recorder();
    const one = inPodRefreshTurn({ capsuleId: POD }, () => held.open);
    const two = inPodRefreshTurn({ capsuleId: POD }, () => Promise.resolve());
    held.release();
    await Promise.all([one, two]);

    await inPodRefreshTurn({ capsuleId: POD, logSink }, () => Promise.resolve());

    expect(lines).toStrictEqual([]);
  });

  it("gives the next refresh its turn when the earlier one fails", async () => {
    const failing = inPodRefreshTurn({ capsuleId: POD }, () => Promise.reject(new Error("read")));
    const next = inPodRefreshTurn({ capsuleId: POD }, () => Promise.resolve("next"));
    await expect(failing).rejects.toThrow("read");
    await expect(next).resolves.toBe("next");
  });
});

describe("whenNoRunWritesPod", () => {
  it("publishes at once and without a line when no run writes the pod", async () => {
    const { lines, logSink } = recorder();

    await expect(
      whenNoRunWritesPod({ capsuleId: POD, logSink }, undefined, () => "published"),
    ).resolves.toBe("published");

    expect(lines).toStrictEqual([]);
  });

  it("waits again when another run takes the pod first", async () => {
    const { lines, logSink } = recorder();
    const publish = vi.fn();
    const releaseFirst = holdPodForIndexing(POD);
    let releaseSecond = (): void => undefined;
    const second = waitUntilPodIsIdle(POD, undefined).then(() => {
      releaseSecond = holdPodForIndexing(POD);
    });
    try {
      const published = whenNoRunWritesPod({ capsuleId: POD, logSink }, undefined, publish);
      releaseFirst();
      await second;
      await vi.waitFor(() => {
        expect(phases(lines)).toStrictEqual(["queued", "started", "queued"]);
      });
      expect(publish).not.toHaveBeenCalled();
      releaseSecond();
      await published;
    } finally {
      releaseFirst();
      releaseSecond();
    }

    expect(publish).toHaveBeenCalledOnce();
    expect(phases(lines)).toStrictEqual(["queued", "started", "queued", "started"]);
  });

  it.each([false, true])(
    "preserves a non-Error publication cause (waiting %s)",
    async (waiting) => {
      const release = waiting ? holdPodForIndexing(POD) : undefined;
      const cause = Symbol("publication");
      const published = whenNoRunWritesPod({ capsuleId: POD }, undefined, (): void => {
        AbortSignal.abort(cause).throwIfAborted();
      });
      release?.();
      await expect(published).rejects.toBeInstanceOf(Error);
      await expect(published).rejects.toHaveProperty("cause", cause);
    },
  );

  it("rejects with the publication error after the indexing run releases the pod", async () => {
    const release = holdPodForIndexing(POD);
    const error = new Error("fixture publication failed");
    try {
      const published = whenNoRunWritesPod({ capsuleId: POD }, undefined, (): never => {
        throw error;
      });
      const rejected = expect(published).rejects.toBe(error);
      release();
      await rejected;
    } finally {
      release();
    }
  });

  it("writes no started line when the wait is cancelled while a run still writes the pod", async () => {
    const { lines, logSink } = recorder();
    const controller = new AbortController();
    const heldAtPublish: boolean[] = [];
    const release = holdPodForIndexing(POD);
    try {
      const published = whenNoRunWritesPod({ capsuleId: POD, logSink }, controller.signal, () => {
        heldAtPublish.push(isPodBeingIndexed(POD));
      });
      expect(phases(lines)).toStrictEqual(["queued"]);
      controller.abort();
      await published;
    } finally {
      release();
    }

    expect(heldAtPublish).toStrictEqual([true]);
    expect(phases(lines)).toStrictEqual(["queued"]);
  });
});
