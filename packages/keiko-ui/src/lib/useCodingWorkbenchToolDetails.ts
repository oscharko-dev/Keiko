"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  CodingWorkbenchToolDetailReader,
  type CodingWorkbenchToolDetails,
} from "./codingWorkbenchToolDetailReader";

export { toolDetailKey } from "./codingWorkbenchToolDetailReader";
export type {
  CodingWorkbenchToolDetails,
  CodingWorkbenchToolDetailState,
} from "./codingWorkbenchToolDetailReader";

const NO_DETAILS: CodingWorkbenchToolDetails = new Map();

export interface UseCodingWorkbenchToolDetailsResult {
  readonly details: CodingWorkbenchToolDetails;
  /**
   * A row whose texts the feed shed is shown: read them under the run that made the call, again once
   * its state (`version`) moved.
   */
  readonly readToolDetail: (runId: string, callId: string, version?: string) => void;
  /** Retire a disclosure's demand, including a refresh deferred behind an in-flight read. */
  readonly cancelQueuedToolDetail: (runId: string, callId: string) => void;
  /** Read a call whose read failed again. */
  readonly retryToolDetail: (runId: string, callId: string) => void;
}

interface PublishedDetails {
  readonly runId: string;
  readonly details: CodingWorkbenchToolDetails;
}

/**
 * The shed tool texts of one timeline (#4586), keyed by `toolDetailKey(runId, callId)`. Held per
 * feed run: another feed starts from nothing, and the previous feed's texts are never rendered for it.
 */
export function useCodingWorkbenchToolDetails(
  runId: string | undefined,
): UseCodingWorkbenchToolDetailsResult {
  const [published, setPublished] = useState<PublishedDetails | null>(null);
  const readerRef = useRef<CodingWorkbenchToolDetailReader | undefined>(undefined);
  // The reader starts with the first row that asks: a row's effect runs before this hook's own, so a
  // reader created in an effect here would miss the rows shown on the first render.
  const readerFor = useCallback((): CodingWorkbenchToolDetailReader | undefined => {
    if (runId === undefined) return undefined;
    const current = readerRef.current;
    if (current?.runId === runId && !current.disposed) return current;
    current?.dispose();
    const reader = new CodingWorkbenchToolDetailReader(runId, (details) => {
      setPublished({ runId, details });
    });
    readerRef.current = reader;
    return reader;
  }, [runId]);
  useEffect(
    () => (): void => {
      readerRef.current?.dispose();
      readerRef.current = undefined;
    },
    [runId],
  );
  const readToolDetail = useCallback(
    (callRunId: string, callId: string, version?: string): void => {
      readerFor()?.want(callRunId, callId, version);
    },
    [readerFor],
  );
  const cancelQueuedToolDetail = useCallback(
    (callRunId: string, callId: string): void => {
      const current = readerRef.current;
      if (current !== undefined && current.runId === runId) current.cancelQueued(callRunId, callId);
    },
    [runId],
  );
  const retryToolDetail = useCallback(
    (callRunId: string, callId: string): void => {
      readerFor()?.retry(callRunId, callId);
    },
    [readerFor],
  );
  const details = published !== null && published.runId === runId ? published.details : NO_DETAILS;
  return { details, readToolDetail, cancelQueuedToolDetail, retryToolDetail };
}
