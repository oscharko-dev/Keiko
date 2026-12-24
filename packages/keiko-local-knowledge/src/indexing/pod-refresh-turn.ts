// One refresh of a pod at a time. A source refresh reads its source, indexes what it read and then
// publishes the outcome: pruned documents, titles, the fingerprint baseline and the sync record.
// Only the indexing part holds the pod (`active-runs.ts`), so a second refresh could read, finish and
// publish while the first one was still reading, and the first one then wrote its older view over it.
// Every refresh entry point therefore takes its turn here, from the first read to the last write.
//
// The order is the order of arrival. A turn is never shared with a plain indexing run, which holds
// only the pod, so the two waits cannot block each other.

import { randomUUID } from "node:crypto";

import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { logDigest, startKnowledgeLogTimer, type KnowledgeLogSink } from "../knowledge-log.js";
import { emitIndexingActivity } from "./orchestrator-activity-log.js";
import type { IndexingLogContext } from "./types.js";

export interface PodRefreshTurn {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly signal?: AbortSignal | undefined;
  readonly logSink?: KnowledgeLogSink | undefined;
}

// The end of the newest turn of each pod. Removed again once nothing waits behind it.
const TAILS = new Map<string, Promise<void>>();

/**
 * Runs `refresh` once every earlier refresh of the pod has ended. A caller whose signal aborts while
 * it waits gets the abort reason and nothing is run; a refresh that is already running is not stopped
 * here, it observes its own signal.
 */
export async function inPodRefreshTurn<T>(
  turn: PodRefreshTurn,
  refresh: () => Promise<T>,
): Promise<T> {
  const key = String(turn.capsuleId);
  const earlier = TAILS.get(key);
  let end = (): void => undefined;
  const mine = new Promise<void>((resolve) => {
    end = resolve;
  });
  const tail = earlier === undefined ? mine : earlier.then(() => mine);
  TAILS.set(key, tail);
  try {
    if (earlier !== undefined) await waitForTurn(turn, earlier);
    return await refresh();
  } finally {
    end();
    void tail.then(() => {
      if (TAILS.get(key) === tail) TAILS.delete(key);
    });
  }
}

async function waitForTurn(turn: PodRefreshTurn, earlier: Promise<void>): Promise<void> {
  const context: IndexingLogContext = {
    jobId: randomUUID(),
    capsuleIdDigest: logDigest(String(turn.capsuleId)),
  };
  const elapsed = startKnowledgeLogTimer();
  const log = (phase: "queued" | "started" | "abandoned"): void => {
    emitIndexingActivity(turn.logSink, {
      op: "indexing.source.refresh-turn",
      context,
      phase,
      durationMs: elapsed(),
    });
  };
  log("queued");
  await endOrAbort(earlier, turn.signal);
  if (turn.signal?.aborted === true) {
    log("abandoned");
    turn.signal.throwIfAborted();
  }
  log("started");
}

async function endOrAbort(earlier: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return earlier;
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const settle = (): void => {
      signal.removeEventListener("abort", settle);
      resolve();
    };
    signal.addEventListener("abort", settle, { once: true });
    void earlier.then(settle);
  });
}
