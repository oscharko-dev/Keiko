import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { describe, expect, it } from "vitest";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import type { KnowledgeLogEvent, KnowledgeLogSink } from "../knowledge-log.js";
import { inPodRefreshTurn } from "./pod-refresh-turn.js";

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

  it("runs nothing for a caller that aborts while waiting, and keeps the pod's order", async () => {
    const held = gate();
    const controller = new AbortController();
    const { lines, logSink } = recorder();
    let abortedRan = false;
    let laterRan = false;
    const first = inPodRefreshTurn({ capsuleId: POD }, () => held.open);
    const aborted = inPodRefreshTurn({ capsuleId: POD, signal: controller.signal, logSink }, () => {
      abortedRan = true;
      return Promise.resolve();
    });
    const later = inPodRefreshTurn({ capsuleId: POD }, () => {
      laterRan = true;
      return Promise.resolve();
    });

    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(laterRan).toBe(false);
    held.release();
    await Promise.all([first, later]);

    expect(abortedRan).toBe(false);
    expect(laterRan).toBe(true);
    expect(phases(lines)).toStrictEqual(["queued", "abandoned"]);
  });

  it("gives the next refresh its turn when the earlier one fails", async () => {
    const failing = inPodRefreshTurn({ capsuleId: POD }, () => Promise.reject(new Error("read")));
    const next = inPodRefreshTurn({ capsuleId: POD }, () => Promise.resolve("next"));
    await expect(failing).rejects.toThrow("read");
    await expect(next).resolves.toBe("next");
  });
});
