// The one meta line of a document pod's row, per state (design-system/knowledge-pods.html
// #mock-long-states). Pure: the words come from the catalog, the numbers from the server's run
// summary, the estimate from run-eta. A state without run data falls back to what the pod holds.

import type { LocalKnowledgeCapsuleRunSummary } from "@oscharko-dev/keiko-contracts";
import type { I18nTranslate } from "./local-knowledge-i18n";
import { failureCause } from "./failure-cause";
import { currentDocumentNumber, finishedDocuments, share } from "./pod-run-model";
import type { PodRowStateKind } from "./pod-row-state";
import { processedAtText } from "./processed-at";
import { roundRemaining } from "./run-eta";
import { spanText } from "./run-span-text";

function processingMeta(
  run: LocalKnowledgeCapsuleRunSummary,
  input: Pick<RowMetaInput, "answering" | "remainingMs">,
  t: I18nTranslate,
): string | undefined {
  if (run.status !== "running") return undefined;
  const wait = run.searchModelWaitMs;
  if (wait !== undefined && Number.isSafeInteger(wait) && wait >= 10000) {
    return t("localKnowledge.pod.meta.searchModelWait", { seconds: Math.floor(wait / 1000) });
  }
  const finished = finishedDocuments(run);
  if (finished >= run.totalDocuments) return undefined;
  const current = currentDocumentNumber(finished, run.totalDocuments);
  const line = t("localKnowledge.pod.meta.runDocument", { current, total: run.totalDocuments });
  const parts = [line];
  if (input.remainingMs !== undefined) {
    const duration = spanText(roundRemaining(input.remainingMs), t);
    parts.push(t("localKnowledge.pod.meta.timeLeft", { duration }));
  }
  if (input.answering === true) parts.push(t("localKnowledge.pod.meta.keepsAnswering"));
  return parts.join(" · ");
}

function pausedMeta(run: LocalKnowledgeCapsuleRunSummary, t: I18nTranslate): string {
  const done =
    run.totalDocuments === 1
      ? t("localKnowledge.pod.meta.documents.one")
      : t("localKnowledge.pod.meta.pausedDone", {
          done: finishedDocuments(run),
          total: run.totalDocuments,
        });
  return run.resumableDocuments > 0 ? `${done} · ${t("localKnowledge.pod.meta.placeKept")}` : done;
}

function partlyReadMeta(run: LocalKnowledgeCapsuleRunSummary, t: I18nTranslate): string {
  const values = {
    done: run.processedDocuments + run.skippedDocuments,
    total: run.totalDocuments,
    count: run.failedDocuments,
  };
  // Documents the search model could not take are not unreadable files: name the real cause.
  if (failureCause(run.lastErrorCode) === "search-model")
    return t("localKnowledge.pod.meta.partlyReadSearchModel", values);
  return run.failedDocuments === 1
    ? t("localKnowledge.pod.meta.partlyRead.one", values)
    : t("localKnowledge.pod.meta.partlyRead.many", values);
}

// Only the unavailable gateway proves a connection problem. The adapter can also refuse
// a document, and the summary omits the detailed cause.
function failedMeta(run: LocalKnowledgeCapsuleRunSummary, t: I18nTranslate): string {
  if (failureCause(run.lastErrorCode) !== "search-model")
    return t("localKnowledge.pod.meta.failed");
  return run.lastErrorCode === "EMBEDDING_GATEWAY_UNAVAILABLE"
    ? t("localKnowledge.pod.meta.failedSearchModel")
    : t("localKnowledge.pod.meta.modelProcessingStopped");
}

/** "6 documents · processed today, 17:12", as the pod page's state line says it. */
function readyMeta(
  run: LocalKnowledgeCapsuleRunSummary,
  input: RowMetaInput,
  t: I18nTranslate,
): string | undefined {
  if (run.status !== "succeeded" || run.finishedAt === undefined) return undefined;
  if (Number.isNaN(new Date(run.finishedAt).getTime())) return undefined;
  return `${input.documents} · ${processedAtText(run.finishedAt, input.now, input.locale, t)}`;
}

export interface RowMetaInput {
  readonly kind: PodRowStateKind;
  readonly run: LocalKnowledgeCapsuleRunSummary | undefined;
  /** What the pod holds ("5 documents"); the line when the state has nothing more to say. */
  readonly documents: string;
  readonly remainingMs: number | undefined;
  /** The pod is processed again and keeps answering meanwhile. */
  readonly answering?: boolean;
  /** The clock and locale the ready row names its last processing time with. */
  readonly now: number;
  readonly locale: string;
}

function runMeta(
  input: RowMetaInput,
  run: LocalKnowledgeCapsuleRunSummary,
  t: I18nTranslate,
): string | undefined {
  switch (input.kind) {
    case "processing":
      return processingMeta(run, input, t);
    case "paused":
      return pausedMeta(run, t);
    case "partly-read":
      return partlyReadMeta(run, t);
    case "failed":
      return failedMeta(run, t);
    case "ready":
      return readyMeta(run, input, t);
    default:
      return undefined;
  }
}

export function rowRunMeta(input: RowMetaInput, t: I18nTranslate): string | undefined {
  if (input.kind === "interrupted") return t("localKnowledge.pod.meta.interrupted");
  return input.run === undefined ? undefined : runMeta(input, input.run, t);
}

/** The documents bar of a processing row; none without a total. */
export function rowRunProgress(
  kind: PodRowStateKind,
  run: LocalKnowledgeCapsuleRunSummary | undefined,
): number | undefined {
  if (kind !== "processing" || run?.status !== "running") return undefined;
  return share(Math.min(run.totalDocuments, finishedDocuments(run)), run.totalDocuments);
}
