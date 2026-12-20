"use client";

// Whether any Knowledge Pod is being processed, for the left rail's ring
// (design-system/knowledge-pods.html#mock-long-states). It reads the shared Knowledge Pod catalog,
// so chat windows and the rail share one request; it re-reads at once when a run is started, on
// focus or visibility, and every few seconds only while a pod is processing, so the ring goes away
// when the last one is ready. Nothing polls while every pod is at rest.

import { useCallback, useEffect, useState } from "react";
import { KNOWLEDGE_PODS_CHANGED_EVENT, type CapsuleListEntry } from "@/lib/local-knowledge-api";
import { createVisibilityPoller } from "@/lib/visibility-poller";
import { finishedDocuments, share } from "@/app/local-knowledge/pod-run-model";
import { runWasInterrupted } from "@/app/local-knowledge/pod-row-state";
import { loadKnowledgeCatalog } from "./knowledge-catalog";

export interface KnowledgePodsProcessing {
  readonly processing: boolean;
  /** Documents done of all across the pods being processed; undefined without a total. */
  readonly share: number | undefined;
}

const AT_REST: KnowledgePodsProcessing = { processing: false, share: undefined };
const WHILE_PROCESSING_MS = 5_000;
/** A start request answers before the server has marked its run; one more read catches up. */
const AFTER_START_MS = 2_000;

function isProcessing(capsule: CapsuleListEntry): boolean {
  return capsule.lifecycleState === "indexing" && !runWasInterrupted(capsule.latestRun);
}

/** Pure: the ring's state from the listed pods. */
export function knowledgePodsProcessing(
  capsules: readonly CapsuleListEntry[],
): KnowledgePodsProcessing {
  const running = capsules.filter(isProcessing);
  if (running.length === 0) return AT_REST;
  let done = 0;
  let total = 0;
  for (const capsule of running) {
    const run = capsule.latestRun;
    if (run?.status !== "running") continue;
    total += run.totalDocuments;
    done += Math.min(run.totalDocuments, finishedDocuments(run));
  }
  return { processing: true, share: share(done, total) };
}

function sameState(a: KnowledgePodsProcessing, b: KnowledgePodsProcessing): boolean {
  return a.processing === b.processing && a.share === b.share;
}

export function useKnowledgePodsProcessing(): KnowledgePodsProcessing {
  const [state, setState] = useState<KnowledgePodsProcessing>(AT_REST);
  const read = useCallback((maxAgeMs: number): void => {
    void loadKnowledgeCatalog(maxAgeMs).then((snapshot) => {
      if (snapshot.loadError !== null) return;
      const next = knowledgePodsProcessing(snapshot.capsules);
      setState((current) => (sameState(current, next) ? current : next));
    });
  }, []);

  useEffect(() => {
    read(WHILE_PROCESSING_MS);
    let followUp: number | undefined;
    const onStart = (): void => {
      read(0);
      window.clearTimeout(followUp);
      followUp = window.setTimeout(() => read(0), AFTER_START_MS);
    };
    const onVisible = (): void => {
      if (document.visibilityState !== "hidden") read(WHILE_PROCESSING_MS);
    };
    window.addEventListener(KNOWLEDGE_PODS_CHANGED_EVENT, onStart);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return (): void => {
      window.clearTimeout(followUp);
      window.removeEventListener(KNOWLEDGE_PODS_CHANGED_EVENT, onStart);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [read]);

  useEffect(() => {
    if (!state.processing) return undefined;
    const poller = createVisibilityPoller(
      () => read(WHILE_PROCESSING_MS - 500),
      WHILE_PROCESSING_MS,
    );
    poller.start();
    document.addEventListener("visibilitychange", poller.sync);
    return (): void => {
      poller.stop();
      document.removeEventListener("visibilitychange", poller.sync);
    };
  }, [state.processing, read]);

  return state;
}
