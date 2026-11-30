"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  CodingWorkbenchToolDetailReader,
  type CodingWorkbenchToolDetails,
} from "./codingWorkbenchToolDetailReader";

export type {
  CodingWorkbenchToolDetails,
  CodingWorkbenchToolDetailState,
} from "./codingWorkbenchToolDetailReader";

const NO_DETAILS: CodingWorkbenchToolDetails = new Map();

export interface UseCodingWorkbenchToolDetailsResult {
  readonly details: CodingWorkbenchToolDetails;
  /** A row whose texts the feed shed is shown: read them, again once its state (`version`) moved. */
  readonly readToolDetail: (callId: string, version?: string) => void;
  /** Read a call whose read failed again. */
  readonly retryToolDetail: (callId: string) => void;
}

interface PublishedDetails {
  readonly runId: string;
  readonly details: CodingWorkbenchToolDetails;
}

/**
 * One run's shed tool texts (#4586). Held per run: another run starts from nothing, and the previous
 * run's texts are never rendered for it.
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
    (callId: string, version?: string): void => {
      readerFor()?.want(callId, version);
    },
    [readerFor],
  );
  const retryToolDetail = useCallback(
    (callId: string): void => {
      readerFor()?.retry(callId);
    },
    [readerFor],
  );
  const details = published !== null && published.runId === runId ? published.details : NO_DETAILS;
  return { details, readToolDetail, retryToolDetail };
}
