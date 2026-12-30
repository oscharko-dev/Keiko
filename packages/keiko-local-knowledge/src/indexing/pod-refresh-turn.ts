// One refresh of a pod at a time. A source refresh reads its source, indexes what it read and then
// publishes the outcome: pruned documents, titles, the fingerprint baseline and the sync record.
// The pod is held (`active-runs.ts`) from the start of the indexing until the outcome is published
// (`drain-indexing.ts`), but not while the source is read. A second refresh could therefore read,
// finish and publish while the first one was still reading, and the first one then wrote its older
// view over it.
//
// The repository scan, the manual crawl and the apply step of a connector sync therefore take their
// turn here, in this process, in the order of arrival. A connector's provider fetch happens before
// its turn: that one sync of a pod runs at a time is its caller's duty. A refresh waits for a plain
// indexing run through the pod hold, and no such run ever waits for a turn. A refresh that starts no
// run of its own has no hold to wait through: it publishes through `whenNoRunWritesPod`.

import { randomUUID } from "node:crypto";

import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import {
  knowledgeLogCorrelationId,
  logDigest,
  startKnowledgeLogTimer,
  type KnowledgeLogSink,
} from "../knowledge-log.js";
import { isPodBeingIndexed, waitUntilPodIsIdle } from "./active-runs.js";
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

/**
 * Runs `publish` once no indexing run writes the pod, or once the signal aborts: `publish` then has to
 * report a cancelled outcome and leave the pod alone. It must be synchronous, so that no run can start
 * writing the pod between the check and its last row.
 */
export function whenNoRunWritesPod<T>(
  turn: PodRefreshTurn,
  signal: AbortSignal | undefined,
  publish: () => T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const fail = (error: unknown): void => {
      reject(
        error instanceof Error
          ? error
          : new Error("Could not publish Pod refresh", { cause: error }),
      );
    };
    const publishWhenIdle = (): void => {
      if (!isPodBeingIndexed(turn.capsuleId) || signal?.aborted === true) {
        resolve(publish());
        return;
      }
      // Another writer may already have acquired the Pod when a release wakes this waiter.
      const idle = waitUntilPodIsIdle(turn.capsuleId, signal);
      waitForTurn(turn, idle, signal).then(publishWhenIdle).catch(fail);
    };
    try {
      publishWhenIdle();
    } catch (error) {
      fail(error);
    }
  });
}

// `giveUp` is the signal that ends the wait early. After its abort the other run may still write the
// pod, so no line says that it has ended. A wait in the queue has none: it always lasts to the end.
async function waitForTurn(
  turn: PodRefreshTurn,
  earlier: Promise<void>,
  giveUp?: AbortSignal,
): Promise<void> {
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
  if (giveUp?.aborted !== true) log("started");
}
