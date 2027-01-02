"use client";

// The pod page while a pod is processed (design-system/knowledge-pods.html#mock-long): the
// documents line and bar, the large document being read with its three steps in plain words, the
// large documents of the run, how long it runs and, once the numbers are steady, about how long is
// left. It reads only the detail the 2 s poll already fetched, and it shows only what that proves.

import { FileTypeIcon } from "../../components/desktop/files/FileTypeIcon";
import type { ReactNode } from "react";
import type {
  CapsuleLargeDocumentHealth,
  LargeDocumentJobProgress,
} from "@oscharko-dev/keiko-contracts";
import { Icons } from "@/app/components/desktop/Icons";
import { useLocale } from "@/lib/i18n";
import { formatBytes, formatCount } from "@/lib/format";
import type { CapsuleDetail } from "@/lib/local-knowledge-api";
import {
  useLocalKnowledgeTranslate as useTranslate,
  type I18nTranslate,
  type LocalKnowledgeMessageKey,
} from "../local-knowledge-i18n";
import {
  currentLargeDocument,
  currentDocumentNumber,
  estimableStep,
  finishedDocuments,
  isActiveLargeDocument,
  podKeepsAnswering,
  runSteps,
  share,
  wholePercent,
  type RunStep,
} from "../pod-run-model";
import { roundElapsed, roundRemaining } from "../run-eta";
import { spanText } from "../run-span-text";
import { useRunEstimates, type MeasuredStep } from "../use-run-estimate";
import styles from "../pod-row.module.css";
import { oneOr } from "../counted-key";

// PascalCase names for the shared glyphs used as JSX components here.
const { check: CheckIcon, clock: ClockIcon, files: FilesIcon } = Icons;

export interface PodRunCardProps {
  readonly detail: CapsuleDetail | null;
  readonly now: number;
}

function Bar({
  value,
  className,
}: {
  readonly value: number;
  readonly className?: string | undefined;
}): ReactNode {
  return (
    <div className={className === undefined ? styles.cmpBar : `${styles.cmpBar} ${className}`}>
      <span style={{ width: `${String(wholePercent(value))}%` }} />
    </div>
  );
}

function stepValue(
  step: RunStep,
  doc: LargeDocumentJobProgress,
  t: I18nTranslate,
  locale: string,
): string {
  const n = (value: number): string => formatCount(value, locale);
  if (step.key === "read") {
    return doc.totalPages === undefined
      ? t(oneOr(doc.processedPages, "localKnowledge.run.pages"), { count: n(doc.processedPages) })
      : t(oneOr(doc.totalPages, "localKnowledge.run.pagesOf"), {
          done: n(doc.processedPages),
          total: n(doc.totalPages),
        });
  }
  if (step.key === "split")
    return t(oneOr(doc.chunkCount, "localKnowledge.run.passages"), { count: n(doc.chunkCount) });
  const ratio = share(doc.embeddedChunkCount, doc.chunkCount) ?? 0;
  return t("localKnowledge.run.searchable", {
    done: n(doc.embeddedChunkCount),
    total: n(doc.chunkCount),
    percent: wholePercent(ratio),
  });
}

const STEP_LABEL = {
  read: "localKnowledge.run.step.read",
  split: "localKnowledge.run.step.split",
  search: "localKnowledge.run.step.search",
} as const;

/** A step's count shows once the step began; a step still ahead shows its name only. */
function StepRow({
  step,
  doc,
}: {
  readonly step: RunStep;
  readonly doc: LargeDocumentJobProgress;
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const searchShare = share(doc.embeddedChunkCount, doc.chunkCount);
  return (
    <li data-status={step.status}>
      {step.status === "done" ? <CheckIcon size={13} /> : null}
      {step.status === "now" ? <ClockIcon size={13} /> : null}
      {step.status === "later" ? <span className={styles.cmpDot} /> : null}
      <span>{t(STEP_LABEL[step.key])}</span>
      <span className={styles.cmpNum}>
        {step.status === "later" ? "" : stepValue(step, doc, t, locale)}
      </span>
      {step.key === "search" && step.status === "now" && searchShare !== undefined ? (
        <Bar value={searchShare} className={styles.cmpStepBar} />
      ) : null}
    </li>
  );
}

function LargeDocumentCard({
  doc,
  time,
}: {
  readonly doc: LargeDocumentJobProgress;
  readonly time: string | undefined;
}): ReactNode {
  const locale = useLocale();
  return (
    <div className={styles.cmpRunCard} data-testid="pod-run-document">
      <div className={styles.cmpRunDoc}>
        <FileTypeIcon name={doc.safeDisplayName} size={16} />
        <span className={styles.cmpName}>{doc.safeDisplayName}</span>
        <span>{doc.sizeBytes === undefined ? "" : formatBytes(doc.sizeBytes, locale)}</span>
      </div>
      <ol className={styles.cmpSteps}>
        {runSteps(doc.phase).map((step) => (
          <StepRow key={step.key} step={step} doc={doc} />
        ))}
      </ol>
      {time === undefined ? null : (
        <div className={styles.cmpTime} data-testid="pod-run-time">
          {time}
        </div>
      )}
    </div>
  );
}

/** The large documents of this pod: done or now. Documents not begun yet are not known here. */
function LargeDocumentList({ health }: { readonly health: CapsuleLargeDocumentHealth }): ReactNode {
  const t = useTranslate();
  const listed = health.progress.filter(
    (doc) => isActiveLargeDocument(doc) || doc.phase === "complete" || doc.phase === "embedded",
  );
  if (listed.length < 2) return null;
  return (
    <ul className={styles.cmpDocList} data-testid="pod-run-documents">
      {listed.map((doc) => {
        const now = isActiveLargeDocument(doc);
        return (
          <li key={String(doc.documentId)} data-status={now ? "now" : "done"}>
            {now ? <ClockIcon size={13} /> : <CheckIcon size={13} />}
            <span>
              <FileTypeIcon name={doc.safeDisplayName} size={14} inline />
              {doc.safeDisplayName}
            </span>
            <span>{t(now ? "localKnowledge.run.now" : "localKnowledge.run.done")}</span>
          </li>
        );
      })}
    </ul>
  );
}

function timeLine(elapsedMs: number, remaining: number | undefined, t: I18nTranslate): string {
  const elapsed = spanText(roundElapsed(elapsedMs), t);
  return remaining === undefined
    ? t("localKnowledge.run.time", { elapsed })
    : t("localKnowledge.run.timeLeft", {
        elapsed,
        remaining: spanText(roundRemaining(remaining), t),
      });
}

function measuredSteps(
  doc: LargeDocumentJobProgress | undefined,
): ReadonlyMap<string, MeasuredStep> {
  const step = doc === undefined ? undefined : estimableStep(doc);
  return step === undefined ? new Map() : new Map([["document", step]]);
}

interface RunDocuments {
  readonly startedAt: number | undefined;
  readonly finished: number;
  readonly total: number;
  readonly name?: string | undefined;
}

/** The running job's document counts; nothing before the poll has read a running job. */
function runDocuments(detail: CapsuleDetail | null): RunDocuments {
  const job = detail?.indexingJobs[0];
  if (job?.status !== "running") return { startedAt: undefined, finished: 0, total: 0 };
  const total = job.totalDocuments;
  return {
    startedAt: job.startedAt,
    finished: Math.min(total, finishedDocuments(job)),
    total,
    name: detail?.currentDocumentName,
  };
}

/**
 * What a person can do meanwhile. Whether the pod answers is the server's word: a first processing
 * says that it does not answer yet, a pod that is processed again says that it keeps answering. A
 * large document keeps its place over a restart, so its note says so either way.
 */
function runNote(detail: CapsuleDetail | null, large: boolean): LocalKnowledgeMessageKey {
  if (detail !== null && podKeepsAnswering(detail.capsule.lifecycleState, detail.health)) {
    return large ? "localKnowledge.run.noteAnsweringLarge" : "localKnowledge.run.noteAnswering";
  }
  return large ? "localKnowledge.run.note" : "localKnowledge.add.runNote";
}

/** A large document shows its own steps; otherwise the run's time line stands alone. */
function RunProgressLine({
  doc,
  time,
}: {
  readonly doc: ReturnType<typeof currentLargeDocument>;
  readonly time: string | undefined;
}): ReactNode {
  if (doc !== undefined) return <LargeDocumentCard doc={doc} time={time} />;
  if (time === undefined) return null;
  return (
    <div className={styles.cmpTime} data-testid="pod-run-time">
      {time}
    </div>
  );
}

function passageProgress(
  staged: NonNullable<CapsuleDetail["replacementProgress"]>,
  locale: string,
  t: I18nTranslate,
): ReactNode {
  return (
    <div>
      <output className={styles.cmpName}>
        {t("localKnowledge.migration.state.reindexing", {
          embedded: formatCount(staged.embedded, locale),
          total: formatCount(staged.total, locale),
        })}
      </output>
      <Bar value={share(staged.embedded, staged.total) ?? 0} />
    </div>
  );
}

/** The file in progress and its place in the run; the place alone until the name is known. */
function RunDocumentLine({
  name,
  position,
}: {
  readonly name: string | undefined;
  readonly position: string;
}): ReactNode {
  return (
    <div className={styles.cmpRunDoc}>
      {name === undefined ? <FilesIcon size={15} /> : <FileTypeIcon name={name} size={16} />}
      <span className={styles.cmpName} title={name}>
        {name ?? position}
      </span>
      {name === undefined ? null : <span>{position}</span>}
    </div>
  );
}

function documentProgress(
  { finished, total, name }: RunDocuments,
  large: boolean,
  t: I18nTranslate,
): ReactNode {
  return (
    <>
      {!large && finished < total ? (
        <RunDocumentLine
          name={name}
          position={t("localKnowledge.pod.meta.runDocument", {
            current: currentDocumentNumber(finished, total),
            total,
          })}
        />
      ) : null}
      {/* One document has no documents bar: it would stand at 0 % while its steps advance. */}
      {total > 1 ? (
        <div
          role="img"
          aria-label={t("localKnowledge.pod.state.processingCount", { done: finished, total })}
        >
          <Bar value={finished / total} />
        </div>
      ) : null}
    </>
  );
}

export function PodRunCard({ detail, now }: PodRunCardProps): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const health = detail?.largeDocumentHealth;
  const staged = detail?.replacementProgress;
  const doc = staged === undefined ? currentLargeDocument(health?.progress ?? []) : undefined;
  const estimates = useRunEstimates(measuredSteps(doc), detail);
  const documents = runDocuments(detail);
  const { startedAt } = documents;
  // Only real numbers: how long it runs shows once the run's own start is read, never a guess.
  const time =
    startedAt === undefined ? undefined : timeLine(now - startedAt, estimates.get("document"), t);
  return (
    <section
      className={styles.cmpRun}
      aria-label={t("localKnowledge.run.region")}
      data-testid="pod-run"
    >
      {staged === undefined
        ? documentProgress(documents, doc !== undefined, t)
        : passageProgress(staged, locale, t)}
      <RunProgressLine doc={doc} time={time} />
      {health === undefined ? null : <LargeDocumentList health={health} />}
      {detail === null ? null : (
        <p className={styles.cmpHelp}>{t(runNote(detail, doc !== undefined))}</p>
      )}
    </section>
  );
}
