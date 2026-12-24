// One refresh of a pod at a time. A source refresh reads its source, indexes what it read and then
// publishes the outcome: pruned documents, titles, the fingerprint baseline and the sync record.
// Only the indexing part holds the pod (`active-runs.ts`), so a second refresh could read, finish and
// publish while the first one was still reading, and the first one then wrote its older view over it.
//
// The repository scan, the manual crawl and the apply step of a connector sync therefore take their
// turn here, in this process, in the order of arrival. A connector's provider fetch happens before
// its turn: that one sync of a pod runs at a time is its caller's duty. A refresh waits for a plain
// indexing run through the pod hold, and no such run ever waits for a turn.

import { randomUUID } from "node:crypto";

import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import {
  knowledgeLogCorrelationId,
  logDigest,
  startKnowledgeLogTimer,
  type KnowledgeLogSink,
} from "../knowledge-log.js";
import { emitIndexingActivity } from "./orchestrator-activity-log.js";

export interface PodRefreshTurn {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly logSink?: KnowledgeLogSink | undefined;
  /** The id of the refresh, so that its wait can be read with the rest of its lines. */
  readonly runId?: string | undefined;
}

interface PodQueue {
  // The end of the newest turn.
  tail: Promise<void>;
  // Turns that have not ended yet, running or waiting.
  open: number;
}

const QUEUES = new Map<string, PodQueue>();

/**
 * Runs `refresh` once every earlier refresh of the pod has ended. A caller whose signal aborts while
 * it waits keeps its place: the refresh then runs with the aborted signal and reports its own
 * cancelled outcome, as it does without a wait.
 */
export async function inPodRefreshTurn<T>(
  turn: PodRefreshTurn,
  refresh: () => Promise<T>,
): Promise<T> {
  const key = String(turn.capsuleId);
  const queue = QUEUES.get(key) ?? { tail: Promise.resolve(), open: 0 };
  QUEUES.set(key, queue);
  const earlier = queue.open > 0 ? queue.tail : undefined;
  let end = (): void => undefined;
  queue.tail = new Promise<void>((resolve) => {
    end = resolve;
  });
  queue.open += 1;
  try {
    if (earlier !== undefined) await waitForTurn(turn, earlier);
    return await refresh();
  } finally {
    queue.open -= 1;
    if (queue.open === 0) QUEUES.delete(key);
    end();
  }
}

async function waitForTurn(turn: PodRefreshTurn, earlier: Promise<void>): Promise<void> {
  const context = {
    jobId: knowledgeLogCorrelationId(turn.runId ?? randomUUID()),
    capsuleIdDigest: logDigest(String(turn.capsuleId)),
  };
  const elapsed = startKnowledgeLogTimer();
  const log = (phase: "queued" | "started"): void => {
    emitIndexingActivity(turn.logSink, {
      op: "indexing.source.refresh-turn",
      context,
      phase,
      durationMs: elapsed(),
    });
  };
  log("queued");
  await earlier;
  log("started");
}
