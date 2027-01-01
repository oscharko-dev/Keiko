"use client";

// #4821 — changing the ONE central embedding model. When the configured model differs from the one
// the pods were indexed with, the Knowledge Pods hub explains the consequence, asks the person to
// confirm, and lets them choose per pod (or for all): re-index now, delete, or leave as is. While the
// change runs, the hub shows each pod's progress and offers to stop it. A run that settles with a
// failed pod offers a retry with the same choices (it sends only what is still missing), and a pod
// left as it is in an earlier
// change stays listed with its own re-index or delete action, so no state is a dead end. Nothing is
// re-indexed or deleted without that choice; the server owns the migration and its atomic cutover.

import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  EmbeddingMigrationPodStatus,
  EmbeddingMigrationRequestChoice,
  EmbeddingMigrationStatusResponse,
  EmbeddingMigrationTargetModel,
} from "@oscharko-dev/keiko-contracts";
import { oneOr } from "./counted-key";
import { SearchModelSettingsContext } from "./search-model-settings-context";
import { useFocusFallback } from "@/app/components/desktop/useFocusFallback";
import { useDialogTabTrap } from "@/app/components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { InlineMessage } from "@/app/components/desktop/widgets/shared/InlineMessage";
import {
  cancelEmbeddingMigration,
  fetchEmbeddingMigration,
  startEmbeddingMigration,
} from "@/lib/local-knowledge-api";
import { ApiError } from "@/lib/api";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { createVisibilityPoller } from "@/lib/visibility-poller";
import { formatError } from "./format-error";
import { useConfirmDialogEscape } from "./disconnect-dialog";
import { LevelGlyph } from "./level-glyph";
import { Dialog, dialogParts } from "@/app/components/desktop/widgets/shared/Dialog";
import {
  useLocalKnowledgeTranslate as useTranslate,
  type I18nTranslate,
  type LocalKnowledgeMessageKey,
} from "./local-knowledge-i18n";
import styles from "./embedding-migration-panel.module.css";

const POLL_INTERVAL_MS = 2_000;
const CHOICES: readonly EmbeddingMigrationRequestChoice[] = ["reindex", "delete", "leave"];
// A pod left behind by an earlier change is re-indexed or deleted: leaving it again changes nothing.
const REPAIR_CHOICES: readonly EmbeddingMigrationRequestChoice[] = ["reindex", "delete"];
const CHOICE_KEYS: Readonly<Record<EmbeddingMigrationRequestChoice, LocalKnowledgeMessageKey>> = {
  reindex: "localKnowledge.migration.choice.reindex",
  delete: "localKnowledge.migration.choice.delete",
  leave: "localKnowledge.migration.choice.leave",
};

type Choices = Readonly<Record<string, EmbeddingMigrationRequestChoice>>;
type Step = "confirm" | "choose";
// "change": the configured model differs from the active one. "repair": the model is current, but
// pods indexed with another model (left in an earlier change, or from before the upgrade) still need a
// re-index. "unfinished": nothing is left to choose, but an earlier change is still open and holds
// what it processed, so it has to be discarded.
type Mode = "change" | "repair" | "unfinished";

function reindexRequiredPods(
  status: EmbeddingMigrationStatusResponse,
): readonly EmbeddingMigrationPodStatus[] {
  return status.pods.filter((pod) => pod.reindexRequired === true);
}

function modeOf(status: EmbeddingMigrationStatusResponse): Mode | undefined {
  if (status.needed) return "change";
  if (status.running || reindexRequiredPods(status).length > 0) return "repair";
  return status.run === undefined ? undefined : "unfinished";
}

// The pods the dialog asks about: every pod for a change, only the pods left behind for a repair.
function podsToDecide(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
): readonly EmbeddingMigrationPodStatus[] {
  return mode === "change" ? status.pods : reindexRequiredPods(status);
}

// A pod left unfinished with nothing wrong with it: the run was ended from outside, or the pod
// changed under it. Amber, never red (design-system/messages.html: interrupted).
const ENDED_FROM_OUTSIDE = new Set([
  "changed-during-migration",
  "interrupted",
  "target-changed",
  "target-not-configured",
]);
// A pod Keiko may not process is no failure either (design-system/messages.html: blocked is never
// red): denied by its own settings is neutral, a source that waits on the person is amber.
const NOT_PROCESSED = new Set(["policy-denied", "source-refused"]);

function errorCount(status: EmbeddingMigrationStatusResponse): number {
  return status.pods.filter(
    (pod) =>
      pod.state === "failed" &&
      pod.errorCode !== "cancelled" &&
      !ENDED_FROM_OUTSIDE.has(pod.errorCode ?? "") &&
      !NOT_PROCESSED.has(pod.errorCode ?? ""),
  ).length;
}

function notProcessedCount(status: EmbeddingMigrationStatusResponse): number {
  return status.pods.filter(
    (pod) => pod.state === "failed" && NOT_PROCESSED.has(pod.errorCode ?? ""),
  ).length;
}

// Every pod that still needs a new attempt, whatever ended the last one.
function failedPodCount(status: EmbeddingMigrationStatusResponse): number {
  return status.pods.filter((pod) => pod.state === "failed" && pod.errorCode !== "cancelled")
    .length;
}

function report(message: string, error: unknown): void {
  reportClientDiagnostic(message, {
    correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
    errorEvidence: clientErrorEvidence(error),
  });
}

// ---------------------------------------------------------------------------
// Status polling
// ---------------------------------------------------------------------------

interface MigrationState {
  readonly status: EmbeddingMigrationStatusResponse | undefined;
  // The last read failed: with no status at all the hub says so, instead of showing nothing.
  readonly failed: boolean;
  readonly reloading: boolean;
  readonly reload: () => void;
  readonly replace: (status: EmbeddingMigrationStatusResponse) => void;
}

function useMigrationStatus(onSettled: () => void, overviewRevision: number): MigrationState {
  const [status, setStatus] = useState<EmbeddingMigrationStatusResponse | undefined>(undefined);
  const [tick, setTick] = useState(0);
  // Counts every settled request, success or failure, so a failed poll still arms the next one.
  const [settled, setSettled] = useState(0);
  const [failed, setFailed] = useState(false);
  const [reloading, setReloading] = useState(false);
  // Bumped by every status the panel sets itself (a start or stop answer): a read that began before
  // it is older than that answer and must not overwrite it.
  const version = useRef(0);
  const reload = useCallback((): void => {
    setReloading(true);
    setTick((value) => value + 1);
  }, []);
  const replace = useCallback((next: EmbeddingMigrationStatusResponse): void => {
    version.current += 1;
    setStatus(next);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const startedAt = version.current;
    fetchEmbeddingMigration({ signal: controller.signal })
      .then((next) => {
        if (controller.signal.aborted) return;
        setFailed(false);
        if (version.current === startedAt) setStatus(next);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setFailed(true);
        report("Embedding-model change status could not be loaded.", error);
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        setReloading(false);
        setSettled((value) => value + 1);
      });
    return (): void => {
      controller.abort();
    };
  }, [tick, overviewRevision]);

  usePollWhileRunning(status?.running === true, settled, reload, onSettled);
  return { status, failed, reloading, reload, replace };
}

/** Reads the status again while a change runs, and reports its end once. */
function usePollWhileRunning(
  running: boolean,
  settled: number,
  reload: () => void,
  onSettled: () => void,
): void {
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) onSettled();
    wasRunning.current = running;
    if (!running) return undefined;
    // Arm just one read. Its settlement schedules the next one, even after a failure.
    const poller = createVisibilityPoller(() => {
      poller.stop();
      document.removeEventListener("visibilitychange", poller.sync);
      reload();
    }, POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", poller.sync);
    poller.start();
    return (): void => {
      document.removeEventListener("visibilitychange", poller.sync);
      poller.stop();
    };
  }, [running, settled, reload, onSettled]);
}

// ---------------------------------------------------------------------------
// Per-pod progress
// ---------------------------------------------------------------------------

const FAILURE_REASON_KEYS: Readonly<Record<string, LocalKnowledgeMessageKey>> = {
  incomplete: "localKnowledge.migration.reason.incomplete",
  "changed-during-migration": "localKnowledge.migration.reason.changed",
  interrupted: "localKnowledge.migration.reason.interrupted",
  "policy-denied": "localKnowledge.migration.reason.policyDenied",
  "source-refused": "localKnowledge.migration.reason.sourceRefused",
  "shadow-identity-mismatch": "localKnowledge.migration.reason.indexMismatch",
  "target-changed": "localKnowledge.migration.reason.settingsChanged",
  "target-not-configured": "localKnowledge.migration.reason.settingsChanged",
  // An error of Keiko's own, not the model's refusal.
  unexpected: "localKnowledge.migration.reason.unexpected",
};

function failureReason(
  code: string | undefined,
  { activeConfigured, mode }: ProgressView,
  t: I18nTranslate,
): string {
  if (code === "chunk-text-unavailable") {
    // Without the previous model a rebuild has to wait until the change has ended without this pod.
    return activeConfigured || mode === "repair"
      ? t("localKnowledge.migration.reason.textMissing")
      : t("localKnowledge.migration.reason.textMissingUnconfigured");
  }
  const key = FAILURE_REASON_KEYS[code ?? ""] ?? "localKnowledge.migration.reason.other";
  return t(key);
}

// A pod left as it is needs nothing when it is on the run's model already: every pod a repair does
// not name, and a pod that was processed with the new model before the change.
function isCurrentPod(pod: EmbeddingMigrationPodStatus, mode: Mode): boolean {
  if (pod.choice !== "leave") return false;
  return pod.onTargetModel === true || (mode === "repair" && pod.reindexRequired !== true);
}

interface ProgressView {
  readonly mode: Mode;
  readonly to: string;
  /** The model the pods answer with can be reached. */
  readonly activeConfigured: boolean;
  /** The previous model is still active and configured, so its pods answer until the change ends. */
  readonly previousAnswers: boolean;
}

function progressView(status: EmbeddingMigrationStatusResponse, mode: Mode): ProgressView {
  // Pods are compared with the run's model while it runs, and with the configured one otherwise.
  const target = status.running ? (status.run?.target ?? status.target) : status.target;
  return {
    mode,
    to: (target ?? status.run?.target ?? status.active)?.modelId ?? "",
    activeConfigured: status.activeConfigured,
    previousAnswers: mode === "change" && status.activeConfigured,
  };
}

function leftPodText(
  pod: EmbeddingMigrationPodStatus,
  view: ProgressView,
  t: I18nTranslate,
): string {
  return view.previousAnswers && pod.reindexRequired !== true && pod.chunkCount > 0
    ? t("localKnowledge.migration.state.leftAnswering")
    : t("localKnowledge.migration.state.left");
}

function currentPodText(
  pod: EmbeddingMigrationPodStatus,
  { activeConfigured, to }: ProgressView,
  t: I18nTranslate,
): string {
  // Until the change is complete, questions are asked with the previous model.
  if (pod.reindexRequired === true) {
    return t("localKnowledge.migration.state.currentAfterChange", { to });
  }
  return activeConfigured
    ? t("localKnowledge.migration.state.current", { to })
    : t("localKnowledge.migration.state.currentUnconfigured", { to });
}

function failedStateText(
  pod: EmbeddingMigrationPodStatus,
  view: ProgressView,
  t: I18nTranslate,
): string {
  const reason = failureReason(pod.errorCode, view, t);
  if (NOT_PROCESSED.has(pod.errorCode ?? "")) {
    return t("localKnowledge.migration.state.notProcessed", { reason });
  }
  const key = ENDED_FROM_OUTSIDE.has(pod.errorCode ?? "")
    ? "localKnowledge.migration.state.unfinished"
    : "localKnowledge.migration.state.failed";
  return t(key, { reason });
}

function podStateText(
  pod: EmbeddingMigrationPodStatus,
  view: ProgressView,
  t: I18nTranslate,
): string {
  if (isCurrentPod(pod, view.mode)) return currentPodText(pod, view, t);
  if (pod.choice === "leave") return leftPodText(pod, view, t);
  if (pod.state === "reindexing") {
    return t(oneOr(pod.chunkCount, "localKnowledge.migration.state.reindexing"), {
      embedded: (pod.embeddedCount ?? 0).toString(),
      total: pod.chunkCount.toString(),
    });
  }
  if (pod.waitingForProcessing === true) return t("localKnowledge.migration.state.waiting");
  if (pod.state === "ready") return t("localKnowledge.migration.state.ready");
  // A stop the person asked for is not a failure.
  if (pod.state === "failed" && pod.errorCode === "cancelled") {
    return t("localKnowledge.migration.state.stopped");
  }
  if (pod.state === "failed") return failedStateText(pod, view, t);
  return t("localKnowledge.migration.state.pending");
}

function failedTone(code: string | undefined): "warn" | "danger" | "neutral" {
  if (code === "policy-denied") return "neutral";
  return ENDED_FROM_OUTSIDE.has(code ?? "") || NOT_PROCESSED.has(code ?? "") ? "warn" : "danger";
}

function podTone(
  pod: EmbeddingMigrationPodStatus,
  mode: Mode,
): "ok" | "warn" | "danger" | "neutral" {
  if (isCurrentPod(pod, mode)) return "neutral";
  if (pod.choice === "leave") return "warn";
  if (pod.state === "ready") return "ok";
  if (pod.state === "failed" && pod.errorCode !== "cancelled") return failedTone(pod.errorCode);
  return "neutral";
}

// The bar stands only under the pod being processed; its text already says the same numbers.
function PodProgress({ pod }: { readonly pod: EmbeddingMigrationPodStatus }): ReactNode {
  if (pod.choice !== "reindex" || pod.state !== "reindexing" || pod.chunkCount === 0) return null;
  return (
    <progress
      className={styles.cmpMigrationPodBar}
      aria-label={pod.displayName}
      max={pod.chunkCount}
      value={pod.embeddedCount ?? 0}
    />
  );
}

function ProgressList({
  pods,
  view,
  headingId,
}: {
  readonly pods: readonly EmbeddingMigrationPodStatus[];
  readonly view: ProgressView;
  readonly headingId: string;
}): ReactNode {
  const t = useTranslate();
  return (
    <ul className={styles.cmpMigrationPods} aria-labelledby={headingId}>
      {pods.map((pod) => (
        <li
          key={pod.capsuleId}
          className={styles.cmpMigrationPod}
          data-tone={podTone(pod, view.mode)}
        >
          <span className={styles.cmpMigrationPodName}>{pod.displayName}</span>
          <span className={styles.cmpMigrationPodState}>{podStateText(pod, view, t)}</span>
          <PodProgress pod={pod} />
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Banner
// ---------------------------------------------------------------------------

function hasPodResults(status: EmbeddingMigrationStatusResponse): boolean {
  if (status.starting === true) return false;
  return status.running || status.pods.some((pod) => pod.state !== undefined);
}

// What a new start would move to: the configured model, which the dialog asks to confirm.
function modelValues(status: EmbeddingMigrationStatusResponse): Record<string, string> {
  return { from: status.active?.modelId ?? "", to: status.target?.modelId ?? "" };
}

// What the shown progress or result belongs to: the run's own model. The configuration can name
// another one meanwhile, which this run never used.
function runValues(status: EmbeddingMigrationStatusResponse): Record<string, string> {
  const values = modelValues(status);
  return status.run === undefined ? values : { ...values, to: status.run.target.modelId };
}

// A retry repeats the change that failed. When the configured model is another one by now, the next
// start is a new change, and the person confirms it as one.
function retriesSameChange(status: EmbeddingMigrationStatusResponse): boolean {
  if (failedPodCount(status) === 0 || status.keepsWork === false) return false;
  return status.run === undefined || status.run.target.modelId === status.target?.modelId;
}

// A run that left pods unprocessed without failing. Blocked pods say so themselves, and trying again
// alone would not help them; so they replace the unfinished text only when they are all that is open
// and nothing starts over.
function unfailedText(status: EmbeddingMigrationStatusResponse, t: I18nTranslate): string {
  const blocked = notProcessedCount(status);
  if (blocked === 0) return interruptedText(status, t);
  const summary = t("localKnowledge.migration.notProcessedSummary", {
    ...runValues(status),
    count: blocked.toString(),
  });
  return blocked === failedPodCount(status) && status.keepsWork !== false
    ? summary
    : `${interruptedText(status, t)} ${summary}`;
}

// A promise to continue holds only while the model and its connection are the ones of the open
// change.
function interruptedText(status: EmbeddingMigrationStatusResponse, t: I18nTranslate): string {
  if (status.keepsWork !== false) {
    return t("localKnowledge.migration.interrupted", runValues(status));
  }
  // Without a configured model nothing is known about what a later start keeps.
  return t(
    status.target === undefined
      ? "localKnowledge.migration.unfinishedUnconfigured"
      : "localKnowledge.migration.interruptedStartOver",
    runValues(status),
  );
}

function changeBannerText(status: EmbeddingMigrationStatusResponse, t: I18nTranslate): string {
  const values = modelValues(status);
  const configured = status.activeConfigured;
  if (status.running) {
    return configured
      ? t("localKnowledge.migration.running", runValues(status))
      : t("localKnowledge.migration.runningUnconfigured", runValues(status));
  }
  const failed = errorCount(status);
  if (failed === 0 && failedPodCount(status) > 0) {
    return unfailedText(status, t);
  }
  if (failed > 0) {
    const counts = {
      ...runValues(status),
      failed: failed.toString(),
      total: status.pods.length.toString(),
    };
    return configured
      ? t(oneOr(status.pods.length, "localKnowledge.migration.failedSummary"), counts)
      : t(oneOr(status.pods.length, "localKnowledge.migration.failedSummaryUnconfigured"), counts);
  }
  return configured
    ? t("localKnowledge.migration.needed", values)
    : t("localKnowledge.migration.neededUnconfigured", values);
}

function bannerText(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
  t: I18nTranslate,
): string {
  const summary = migrationSummary(status, mode, t);
  const usesEarlierModel =
    mode === "change" &&
    status.activeConfigured &&
    status.pods.some((pod) => pod.reindexRequired === true && pod.onTargetModel !== true);
  return usesEarlierModel ? `${summary} ${t("localKnowledge.migration.earlierModel")}` : summary;
}

function migrationSummary(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
  t: I18nTranslate,
): string {
  if (status.starting === true) {
    return t("localKnowledge.migration.starting", runValues(status));
  }
  if (mode === "change") return changeBannerText(status, t);
  if (mode === "unfinished") {
    return t(
      status.activeConfigured
        ? "localKnowledge.migration.unfinished"
        : "localKnowledge.migration.unfinishedUnconfigured",
      runValues(status),
    );
  }
  if (status.running) return t("localKnowledge.migration.runningRepair", runValues(status));
  const failed = errorCount(status);
  if (failed === 0 && failedPodCount(status) > 0) {
    return unfailedText(status, t);
  }
  if (failed > 0) {
    return t("localKnowledge.migration.repairFailed", {
      ...runValues(status),
      failed: failed.toString(),
    });
  }
  return repairText(status, t);
}

function repairText(status: EmbeddingMigrationStatusResponse, t: I18nTranslate): string {
  const pods = reindexRequiredPods(status);
  // The promise to answer again holds only for pods whose content may be processed.
  const open = pods.filter((pod) => pod.externalEmbeddingsDenied !== true);
  const names = (open.length === 0 ? pods : open).map((pod) => pod.displayName).join(", ");
  if (open.length === 0) return t("localKnowledge.migration.repairLocalOnly", { names });
  const text =
    status.target === undefined
      ? t("localKnowledge.migration.repairNoTarget", { names })
      : t("localKnowledge.migration.repair", { ...modelValues(status), names });
  if (open.length === pods.length) return text;
  const local = pods.filter((pod) => pod.externalEmbeddingsDenied === true);
  const rest = t("localKnowledge.migration.repairLocalOnly", {
    names: local.map((pod) => pod.displayName).join(", "),
  });
  return `${text} ${rest}`;
}

// One short sentence for assistive technology: how far the run is, or how many pods failed. The
// per-pod counters are not live, so a screen reader is not flooded every poll.
function progressSummary(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
  t: I18nTranslate,
): string {
  const failed = failedPodCount(status);
  if (status.starting === true || mode === "unfinished") return "";
  if (!status.running) {
    return failed > 0
      ? t("localKnowledge.migration.summary.failed", { failed: failed.toString() })
      : "";
  }
  const chosen = status.pods.filter((pod) => pod.choice === "reindex");
  if (chosen.length === 1) {
    return t("localKnowledge.migration.summary.single", {
      done: chosen[0]?.state === "ready" ? "1" : "0",
    });
  }
  return t("localKnowledge.migration.summary.running", {
    done: chosen.filter((pod) => pod.state === "ready").length.toString(),
    total: chosen.length.toString(),
  });
}

// The run the person saw is over or replaced: nothing of theirs is left to stop, and the reloaded
// status shows what runs now.
function runIsOver(error: unknown): boolean {
  return error instanceof ApiError && error.code === "MIGRATION_RUN_CHANGED";
}

// Ends a change by its run id: a running one is stopped, one that ended is discarded.
const END_KINDS = {
  stop: {
    label: "localKnowledge.migration.stop",
    pending: "localKnowledge.migration.stopping",
    failed: "localKnowledge.migration.stopFailed",
  },
  discard: {
    label: "localKnowledge.migration.discard",
    pending: "localKnowledge.migration.discarding",
    failed: "localKnowledge.migration.discardFailed",
  },
} as const satisfies Record<string, Record<string, LocalKnowledgeMessageKey>>;

const END_REPORTS: Readonly<Record<keyof typeof END_KINDS, string>> = {
  stop: "Embedding-model change could not be stopped.",
  discard: "Embedding-model change could not be discarded.",
};

function useEndRun(
  kind: keyof typeof END_KINDS,
  runId: string | undefined,
  onEnded: () => void,
  onGone: () => void,
): { readonly ending: boolean; readonly failed: boolean; readonly end: () => void } {
  const [ending, setEnding] = useState(false);
  const [failed, setFailed] = useState(false);
  const end = (): void => {
    if (runId === undefined) return;
    setEnding(true);
    setFailed(false);
    cancelEmbeddingMigration(runId)
      .then(onEnded)
      .catch((error: unknown) => {
        report(END_REPORTS[kind], error);
        if (runIsOver(error)) {
          onGone();
          return;
        }
        // The button stays disabled after a successful stop until the run is gone; only a failed
        // stop gives it back, with the reason in words.
        setEnding(false);
        setFailed(true);
      });
  };
  return { ending, failed, end };
}

function EndRunButton({
  kind,
  runId,
  note,
  onEnded,
  onGone = onEnded,
}: {
  readonly kind: keyof typeof END_KINDS;
  readonly runId: string | undefined;
  readonly note: string | undefined;
  readonly onEnded: () => void;
  /** The run was over or replaced before this request: nothing was ended by it. */
  readonly onGone?: () => void;
}): ReactNode {
  const t = useTranslate();
  const { ending, failed, end } = useEndRun(kind, runId, onEnded, onGone);
  const keys = END_KINDS[kind];
  return (
    <>
      <Button size="sm" disabled={runId === undefined} working={ending} onClick={end}>
        {ending ? t(keys.pending) : t(keys.label)}
      </Button>
      {note === undefined ? null : <p className={styles.cmpMigrationNote}>{note}</p>}
      {failed ? (
        <InlineMessage
          role="alert"
          tone="danger"
          title={t(keys.failed)}
          icon={<LevelGlyph level="danger" />}
        />
      ) : null}
    </>
  );
}

function stopNote(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
  t: I18nTranslate,
): string | undefined {
  // While the model is still being checked nothing is processed and nothing is deleted yet.
  if (mode !== "change" || status.starting === true) return undefined;
  return status.activeConfigured
    ? t("localKnowledge.migration.stopNote", runValues(status))
    : t("localKnowledge.migration.stopNoteUnconfigured", runValues(status));
}

function bannerAction(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
  t: I18nTranslate,
): string {
  if (retriesSameChange(status)) return t("localKnowledge.migration.retry");
  const processable = reindexRequiredPods(status).some(
    (pod) => pod.externalEmbeddingsDenied !== true,
  );
  return mode === "repair" && processable
    ? t("localKnowledge.migration.repairAction")
    : t("localKnowledge.migration.choose");
}

// A change that ended without publishing stays open until the person tries again or discards it.
function DiscardChange({
  status,
  onDiscarded,
  onGone,
}: {
  readonly status: EmbeddingMigrationStatusResponse;
  readonly onDiscarded: () => void;
  readonly onGone: () => void;
}): ReactNode {
  const t = useTranslate();
  if (status.run === undefined) return null;
  return (
    <EndRunButton
      key={status.run.id}
      kind="discard"
      runId={status.run.id}
      note={t("localKnowledge.migration.discardNote", runValues(status))}
      onEnded={onDiscarded}
      onGone={onGone}
    />
  );
}

function ChooseButton({
  status,
  mode,
  onChoose,
}: {
  readonly status: EmbeddingMigrationStatusResponse;
  readonly mode: Mode;
  readonly onChoose: () => void;
}): ReactNode {
  const t = useTranslate();
  if (mode === "unfinished") return null;
  // Without a configured search model there is nothing to process the pods with.
  if (status.target === undefined) {
    const stuck =
      mode === "repair" &&
      reindexRequiredPods(status).every((pod) => pod.externalEmbeddingsDenied === true);
    if (stuck) return null;
    return <p className={styles.cmpMigrationNote}>{t("localKnowledge.migration.noTarget")}</p>;
  }
  return (
    <Button variant="primary" onClick={onChoose}>
      {bannerAction(status, mode, t)}
    </Button>
  );
}

function BannerActions({
  status,
  mode,
  onChoose,
  onReload,
  onDiscarded,
  onGone,
}: {
  readonly status: EmbeddingMigrationStatusResponse;
  readonly mode: Mode;
  readonly onChoose: () => void;
  readonly onReload: () => void;
  readonly onDiscarded: () => void;
  readonly onGone: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className={styles.cmpMigrationActions}>
      {status.running ? (
        <EndRunButton
          key={status.run?.id}
          kind="stop"
          runId={status.run?.id}
          note={stopNote(status, mode, t)}
          onEnded={onReload}
        />
      ) : (
        <>
          <ChooseButton status={status} mode={mode} onChoose={onChoose} />
          <DiscardChange {...{ status, onDiscarded, onGone }} />
        </>
      )}
    </div>
  );
}

// Progress is worth knowing, a pod that could not be processed is a failure, everything else
// waits for the person (design-system/messages.html).
function bannerLevel(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
): "danger" | "info" | "warn" {
  if (mode !== "unfinished" && errorCount(status) > 0) return "danger";
  return status.running ? "info" : "warn";
}

function MigrationBanner({
  status,
  mode,
  headingRef,
  onChoose,
  onReload,
  onDiscarded,
  onGone,
}: {
  readonly status: EmbeddingMigrationStatusResponse;
  readonly mode: Mode;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly onChoose: () => void;
  readonly onReload: () => void;
  readonly onDiscarded: () => void;
  readonly onGone: () => void;
}): ReactNode {
  const t = useTranslate();
  const progressId = useId();
  const level = bannerLevel(status, mode);
  return (
    <div className={styles.cmpMigrationBanner}>
      <InlineMessage
        tone={level}
        headingRef={headingRef}
        title={t("localKnowledge.migration.title")}
        body={bannerText(status, mode, t)}
        icon={<LevelGlyph level={level} />}
      >
        <output className="visually-hidden">{progressSummary(status, mode, t)}</output>
        {mode !== "unfinished" && hasPodResults(status) ? (
          <>
            <h3 id={progressId} className="visually-hidden">
              {t("localKnowledge.migration.progress")}
            </h3>
            <ProgressList
              pods={status.pods}
              view={progressView(status, mode)}
              headingId={progressId}
            />
          </>
        ) : null}
        <BannerActions {...{ status, mode, onChoose, onReload, onDiscarded, onGone }} />
      </InlineMessage>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dialog: confirm, then choose per pod
// ---------------------------------------------------------------------------

function ConfirmStep({ status }: { readonly status: EmbeddingMigrationStatusResponse }): ReactNode {
  const t = useTranslate();
  const documentCount = status.pods.reduce((sum, pod) => sum + pod.documentCount, 0);
  return (
    <>
      <p className={dialogParts.body}>
        {status.activeConfigured
          ? t("localKnowledge.migration.confirm.body", modelValues(status))
          : t("localKnowledge.migration.confirm.bodyUnconfigured", modelValues(status))}
      </p>
      <p className={dialogParts.body}>
        {status.pods.length === 1
          ? t("localKnowledge.migration.confirm.onePod")
          : t("localKnowledge.set.podCountText", { count: status.pods.length.toString() })}
        {" · "}
        {documentCount === 1
          ? t("localKnowledge.pod.meta.documents.one")
          : t("localKnowledge.pod.meta.documents.many", { count: documentCount.toString() })}
      </p>
    </>
  );
}

// A pod whose settings keep its content local cannot be processed. It can always be left as it is,
// also in a repair, so deleting it is never the price of processing the others.
function optionsFor(
  pod: EmbeddingMigrationPodStatus,
  options: readonly EmbeddingMigrationRequestChoice[],
): readonly EmbeddingMigrationRequestChoice[] {
  if (pod.externalEmbeddingsDenied !== true) return options;
  const kept = options.filter((choice) => choice !== "reindex");
  return kept.includes("leave") ? kept : ["leave", ...kept];
}

// A choice made before the pod's settings changed counts as not made.
function allowedChoices(
  pods: readonly EmbeddingMigrationPodStatus[],
  choices: Choices,
  options: readonly EmbeddingMigrationRequestChoice[],
): Choices {
  return Object.fromEntries(
    pods.flatMap((pod) => {
      const choice = choices[pod.capsuleId];
      return choice === undefined || !optionsFor(pod, options).includes(choice)
        ? []
        : [[pod.capsuleId, choice]];
    }),
  );
}

function modeOptions(mode: Mode): readonly EmbeddingMigrationRequestChoice[] {
  return mode === "change" ? CHOICES : REPAIR_CHOICES;
}

function ChoiceGroup({
  deleteLabel,
  legend,
  note,
  options,
  value,
  onChange,
}: {
  readonly deleteLabel?: string;
  readonly legend: string;
  readonly note?: string | undefined;
  readonly options: readonly EmbeddingMigrationRequestChoice[];
  readonly value: EmbeddingMigrationRequestChoice | undefined;
  readonly onChange: (choice: EmbeddingMigrationRequestChoice) => void;
}): ReactNode {
  const t = useTranslate();
  const name = useId();
  const noteId = useId();
  return (
    <fieldset
      className={styles.cmpMigrationChoice}
      aria-describedby={note === undefined ? undefined : noteId}
    >
      <legend className={styles.cmpMigrationChoiceLegend}>{legend}</legend>
      {options.map((choice) => (
        <label key={choice} className={styles.cmpMigrationChoiceOption} data-choice={choice}>
          <input
            type="radio"
            name={name}
            value={choice}
            checked={value === choice}
            onChange={() => onChange(choice)}
          />
          {choice === "delete" && deleteLabel !== undefined ? deleteLabel : t(CHOICE_KEYS[choice])}
        </label>
      ))}
      {note === undefined ? null : (
        <p id={noteId} className={styles.cmpMigrationChoiceNote}>
          {note}
        </p>
      )}
    </fieldset>
  );
}

// Whether "for all pods" shows `value`: every pod that offers it has it. A pod that does not offer it
// cannot take the answer and does not count.
function allChoice(
  pods: readonly EmbeddingMigrationPodStatus[],
  choices: Choices,
  offered: readonly EmbeddingMigrationRequestChoice[],
): EmbeddingMigrationRequestChoice | undefined {
  return offered.find((value) =>
    pods.every(
      (pod) => !optionsFor(pod, offered).includes(value) || choices[pod.capsuleId] === value,
    ),
  );
}

function undecidedCount(pods: readonly EmbeddingMigrationPodStatus[], choices: Choices): number {
  return pods.filter((pod) => choices[pod.capsuleId] === undefined).length;
}

// A pod processed with the new model already keeps answering when it is left as it is, so the
// person need not pay for processing it twice.
function podLegend(pod: EmbeddingMigrationPodStatus, to: string, t: I18nTranslate): string {
  const values = { name: pod.displayName, documentCount: pod.documentCount.toString() };
  const single = pod.documentCount === 1;
  if (pod.onTargetModel !== true) {
    return t(
      single ? "localKnowledge.migration.choose.pod.one" : "localKnowledge.migration.choose.pod",
      values,
    );
  }
  return t(
    single
      ? "localKnowledge.migration.choose.podCurrent.one"
      : "localKnowledge.migration.choose.podCurrent",
    { ...values, to },
  );
}

function PodChoiceList({
  pods,
  to,
  options,
  choices,
  onChoices,
}: {
  readonly pods: readonly EmbeddingMigrationPodStatus[];
  readonly to: string;
  readonly options: readonly EmbeddingMigrationRequestChoice[];
  readonly choices: Choices;
  readonly onChoices: (next: Choices) => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className={styles.cmpMigrationPodChoices}>
      {pods.map((pod) => (
        <ChoiceGroup
          key={pod.capsuleId}
          legend={podLegend(pod, to, t)}
          deleteLabel={t("localKnowledge.pod.delete.confirm")}
          note={
            pod.externalEmbeddingsDenied === true
              ? t("localKnowledge.migration.choose.localOnly")
              : undefined
          }
          options={optionsFor(pod, options)}
          value={choices[pod.capsuleId]}
          onChange={(choice) => onChoices({ ...choices, [pod.capsuleId]: choice })}
        />
      ))}
    </div>
  );
}

function ChooseStep({
  pods,
  to,
  mode,
  choices,
  onChoices,
  children,
}: {
  readonly pods: readonly EmbeddingMigrationPodStatus[];
  readonly to: string;
  readonly mode: Mode;
  readonly choices: Choices;
  readonly onChoices: (next: Choices) => void;
  readonly children?: ReactNode;
}): ReactNode {
  const t = useTranslate();
  const options = modeOptions(mode);
  const offered = options.filter((choice) =>
    pods.some((pod) => optionsFor(pod, options).includes(choice)),
  );
  const commonChoice = allChoice(pods, choices, offered);
  const mixed = commonChoice === undefined && undecidedCount(pods, choices) === 0;
  // A pod that cannot take the answer keeps only "leave": an earlier "delete" never stays unnoticed
  // beside another answer for all, so that pod is asked again.
  const setAll = (choice: EmbeddingMigrationRequestChoice): void => {
    onChoices(
      Object.fromEntries(
        pods.flatMap((pod) => {
          if (optionsFor(pod, options).includes(choice)) return [[pod.capsuleId, choice]];
          return choices[pod.capsuleId] === "leave" ? [[pod.capsuleId, "leave"]] : [];
        }),
      ),
    );
  };
  return (
    <>
      <ChoiceGroup
        legend={t("localKnowledge.migration.choose.all")}
        options={offered}
        value={commonChoice}
        note={mixed ? t("localKnowledge.migration.choose.mixed") : undefined}
        onChange={setAll}
      />
      <PodChoiceList {...{ pods, to, options, choices, onChoices }} />
      {children}
    </>
  );
}

// Says why Start is disabled, and is the disabled button's description: a choice still open comes
// first, otherwise the deletion still needs its confirmation.
function StartHint({
  id,
  open,
  needsAck,
}: {
  readonly id: string;
  readonly open: number;
  readonly needsAck: boolean;
}): ReactNode {
  const t = useTranslate();
  if (open === 0 && !needsAck) return null;
  return (
    <p id={id} className={styles.cmpMigrationNote}>
      {open > 0
        ? t("localKnowledge.migration.choose.missing", { count: open.toString() })
        : t("localKnowledge.migration.choose.needsAck")}
    </p>
  );
}

function DeleteAcknowledgement({
  names,
  documentCount,
  acknowledged,
  onAcknowledged,
}: {
  readonly names: readonly string[];
  readonly documentCount: number;
  readonly acknowledged: boolean;
  readonly onAcknowledged: (value: boolean) => void;
}): ReactNode {
  const t = useTranslate();
  if (names.length === 0) return null;
  return (
    <div className={styles.cmpMigrationDelete}>
      <p className={styles.cmpMigrationDeleteWarning}>
        {t(
          documentCount === 1
            ? "localKnowledge.migration.choose.deleteWarning.one"
            : "localKnowledge.migration.choose.deleteWarning",
          { names: names.join(", "), documentCount: documentCount.toString() },
        )}
      </p>
      <label className={styles.cmpMigrationChoiceOption}>
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(event) => onAcknowledged(event.target.checked)}
        />
        {t("localKnowledge.migration.choose.deleteAck")}
      </label>
    </div>
  );
}

interface DialogProps {
  readonly status: EmbeddingMigrationStatusResponse;
  // The model the person confirmed: the start names only this one, never a refreshed target.
  readonly target: EmbeddingMigrationTargetModel;
  readonly mode: Mode;
  readonly initialStep: Step;
  readonly targetChanged: boolean;
  readonly onCancel: () => void;
  readonly onRefresh: () => void;
  // Why the last start was refused. The panel keeps it: the refusal can restart the dialog.
  readonly refusal: string | null;
  readonly onRefused: (reason: string | null, explainsRestart?: boolean) => void;
  // A refusal that leaves nothing to decide closes the dialog: the panel says it instead.
  readonly onClosingRefusal: (reason: string, holds: RefusalHolds) => void;
  readonly onStarting: (starting: boolean) => void;
  readonly onStarted: (status: EmbeddingMigrationStatusResponse) => void;
}

// The request covers every pod: the pods the dialog shows with their choice, and in a repair every
// other pod as "leave", which keeps it exactly as it is. A choice for a pod that is no longer shown
// (its state changed while the dialog was open) is never sent.
function requestedChoices(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
  choices: Choices,
): { readonly capsuleId: string; readonly choice: EmbeddingMigrationRequestChoice }[] {
  const shown = new Set(podsToDecide(status, mode));
  return status.pods.flatMap((pod) => {
    const choice = shown.has(pod) ? choices[pod.capsuleId] : "leave";
    return choice === undefined ? [] : [{ capsuleId: pod.capsuleId, choice }];
  });
}

// The server's refusals of a start are English; the person reads them in their own language.
const REFUSAL_KEYS: Readonly<Record<string, LocalKnowledgeMessageKey>> = {
  MIGRATION_RUNNING: "localKnowledge.migration.refused.running",
  NO_EMBEDDING_MODEL: "localKnowledge.migration.refused.noModel",
  MIGRATION_NOT_NEEDED: "localKnowledge.migration.refused.notNeeded",
  MIGRATION_CHOICES_INCOMPLETE: "localKnowledge.migration.refused.choices",
  MIGRATION_POD_UNKNOWN: "localKnowledge.migration.refused.missingPod",
  MIGRATION_POD_NOT_LEFT_BEHIND: "localKnowledge.migration.refused.upToDatePod",
  MIGRATION_CANCELLED: "localKnowledge.migration.refused.cancelled",
  MIGRATION_TARGET_CHANGED: "localKnowledge.migration.refused.targetChanged",
  // The check of the new model before the start failed.
  LOCAL_KNOWLEDGE_CONFLICT: "localKnowledge.migration.refused.preflight",
};

type RefusalHolds = (status: EmbeddingMigrationStatusResponse) => boolean;

// These leave nothing to decide, so the refreshed status closes the dialog; each with what keeps
// its reason true.
const CLOSING_REFUSALS: Readonly<Record<string, RefusalHolds>> = {
  MIGRATION_NOT_NEEDED: (status) => !status.needed,
  NO_EMBEDDING_MODEL: (status) => status.target === undefined,
};

function refusalText(cause: unknown, t: I18nTranslate): string {
  const key = cause instanceof ApiError ? REFUSAL_KEYS[cause.code] : undefined;
  return key === undefined ? formatError(cause, t) : t(key);
}

function useStartMigration(
  props: Pick<
    DialogProps,
    | "status"
    | "target"
    | "mode"
    | "onStarted"
    | "onRefresh"
    | "onRefused"
    | "onClosingRefusal"
    | "onStarting"
  >,
  choices: Choices,
): { readonly starting: boolean; readonly start: () => void } {
  const t = useTranslate();
  const [starting, setStarting] = useState(false);
  // Guards a second click that lands before the disabled state renders.
  const inFlight = useRef(false);
  const start = (): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setStarting(true);
    props.onStarting(true);
    props.onRefused(null);
    startEmbeddingMigration(props.target, requestedChoices(props.status, props.mode, choices))
      .then(props.onStarted)
      .catch((cause: unknown) => {
        report("Embedding-model change could not be started.", cause);
        const reason = refusalText(cause, t);
        props.onRefused(
          reason,
          cause instanceof ApiError && cause.code === "MIGRATION_TARGET_CHANGED",
        );
        const holds = cause instanceof ApiError ? CLOSING_REFUSALS[cause.code] : undefined;
        if (holds !== undefined) props.onClosingRefusal(reason, holds);
        // The pod list may have changed since the dialog opened (a pod created or deleted, a run
        // started elsewhere): refresh it so the next attempt decides for the pods that exist now.
        props.onRefresh();
      })
      .finally(() => {
        inFlight.current = false;
        setStarting(false);
        props.onStarting(false);
      });
  };
  return { starting, start };
}

// The pods the person chose to delete, from the pods that exist now. The acknowledgement is tied to
// exactly this set: changing which pods are deleted asks for it again.
function podsToDelete(
  pods: readonly EmbeddingMigrationPodStatus[],
  choices: Choices,
): { readonly names: readonly string[]; readonly documentCount: number; readonly key: string } {
  const chosen = pods.filter((pod) => choices[pod.capsuleId] === "delete");
  return {
    names: chosen.map((pod) => pod.displayName),
    documentCount: chosen.reduce((total, pod) => total + pod.documentCount, 0),
    key: chosen.map((pod) => pod.capsuleId).join("\n"),
  };
}

function StartButton({
  enabled,
  starting,
  deleteCount,
  processes,
  hintId,
  errorId,
  onStart,
}: {
  readonly enabled: boolean;
  readonly starting: boolean;
  readonly deleteCount: number;
  /** False in a repair that processes no pod. */
  readonly processes: boolean;
  readonly hintId: string;
  readonly errorId: string | undefined;
  readonly onStart: () => void;
}): ReactNode {
  const t = useTranslate();
  const describedBy = [enabled ? undefined : hintId, errorId].filter(Boolean).join(" ");
  const idle = processes ? "start" : "apply";
  const label =
    deleteCount > 0
      ? t("localKnowledge.migration.choose.startDelete", { count: deleteCount.toString() })
      : t(`localKnowledge.migration.choose.${idle}`);
  return (
    <Button
      variant={deleteCount > 0 ? "danger" : "primary"}
      disabled={!enabled && !starting}
      working={starting}
      aria-describedby={describedBy.length > 0 ? describedBy : undefined}
      onClick={onStart}
    >
      {starting ? t("localKnowledge.migration.choose.starting") : label}
    </Button>
  );
}

interface ActionsProps {
  readonly processes: boolean;
  readonly step: Step;
  readonly canGoBack: boolean;
  readonly startEnabled: boolean;
  readonly starting: boolean;
  readonly deleteCount: number;
  readonly hintId: string;
  readonly errorId: string | undefined;
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
  readonly onCancel: () => void;
  readonly onBack: () => void;
  readonly onContinue: () => void;
  readonly onStart: () => void;
}

function DialogActions(props: ActionsProps): ReactNode {
  const t = useTranslate();
  return (
    <div className={dialogParts.actions}>
      <Button
        ref={props.cancelRef}
        variant="ghost"
        disabled={props.starting}
        onClick={props.onCancel}
      >
        {t("common.cancel")}
      </Button>
      {props.step === "choose" && props.canGoBack ? (
        <Button variant="ghost" disabled={props.starting} onClick={props.onBack}>
          {t("localKnowledge.migration.back")}
        </Button>
      ) : null}
      {props.step === "confirm" ? (
        <Button variant="primary" onClick={props.onContinue}>
          {t("common.continue")}
        </Button>
      ) : (
        <StartButton
          enabled={props.startEnabled}
          starting={props.starting}
          deleteCount={props.deleteCount}
          processes={props.processes}
          hintId={props.hintId}
          errorId={props.errorId}
          onStart={props.onStart}
        />
      )}
    </div>
  );
}

// Moves focus to the step's title whenever the step changes, so the new question is announced and
// focus never stays on a button that just turned disabled.
function useStepFocus(titleRef: RefObject<HTMLHeadingElement | null>, step: Step): void {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    titleRef.current?.focus();
  }, [titleRef, step]);
}

function useDialogFocus(
  step: Step,
  onCancel: () => void,
): {
  readonly dialogRef: RefObject<HTMLDialogElement | null>;
  readonly titleRef: RefObject<HTMLHeadingElement | null>;
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
  readonly focus: ReturnType<typeof useFocusFallback<HTMLDivElement>>;
} {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogTabTrap(dialogRef);
  // The dialog is the focus scope: focus a person already moved into it (a step title) stays there.
  useModalInteractionLock({ initialFocusRef: cancelRef, modalFocusScopeRef: dialogRef });
  useConfirmDialogEscape(dialogRef, onCancel);
  useStepFocus(titleRef, step);
  // A refusal can leave Start inactive, a refreshed list can take a choice away: the title stays.
  const focus = useFocusFallback<HTMLDivElement>(() => titleRef.current);
  return { dialogRef, titleRef, cancelRef, focus };
}

// A retry starts from the choices of the run that settled: a failed or finished pod keeps
// "re-index", a pod left as it is keeps "leave". A repair starts with "re-index" for every pod it
// names, so re-indexing them is one click on Start, and with "leave" for a pod that cannot be
// processed. Deleting is never preselected.
function initialChoices(pods: readonly EmbeddingMigrationPodStatus[], mode: Mode): Choices {
  const repairChoice = (pod: EmbeddingMigrationPodStatus): EmbeddingMigrationRequestChoice =>
    pod.externalEmbeddingsDenied === true ? "leave" : "reindex";
  const wanted = Object.fromEntries(
    pods.flatMap((pod) => {
      const choice = mode === "repair" ? repairChoice(pod) : pod.choice;
      return choice === undefined ? [] : [[pod.capsuleId, choice]];
    }),
  );
  return allowedChoices(pods, wanted, modeOptions(mode));
}

function useDialogChoices(
  pods: readonly EmbeddingMigrationPodStatus[],
  mode: Mode,
): {
  readonly choices: Choices;
  readonly setChoices: (next: Choices) => void;
  readonly toDelete: ReturnType<typeof podsToDelete>;
  readonly acknowledged: boolean;
  readonly acknowledge: (value: boolean) => void;
  readonly startEnabled: boolean;
  /** False in a repair that processes no pod. */
  readonly processes: boolean;
} {
  const [chosen, setChosen] = useState<Choices>(() => initialChoices(pods, mode));
  const choices = allowedChoices(pods, chosen, modeOptions(mode));
  const [acknowledgedKey, setAcknowledgedKey] = useState<string | null>(null);
  const toDelete = podsToDelete(pods, choices);
  const acknowledged = acknowledgedKey === toDelete.key;
  return {
    choices,
    setChoices: setChosen,
    toDelete,
    processes: mode !== "repair" || Object.values(choices).includes("reindex"),
    startEnabled:
      pods.length > 0 &&
      undecidedCount(pods, choices) === 0 &&
      (toDelete.names.length === 0 || acknowledged),
    acknowledged,
    acknowledge: (value) => setAcknowledgedKey(value ? toDelete.key : null),
  };
}

function DialogError({
  id,
  error,
}: {
  readonly id: string;
  readonly error: string | null;
}): ReactNode {
  if (error === null) return null;
  return (
    <div id={id}>
      <InlineMessage role="alert" tone="warn" title={error} icon={<LevelGlyph level="warn" />} />
    </div>
  );
}

// The dialog asks about the pods that exist now; a list that changed while it was open is said.
// The live region stays mounted, so a screen reader announces what appears in it.
function ListChanged({ changed }: { readonly changed: boolean }): ReactNode {
  const t = useTranslate();
  return (
    <output className={styles.cmpMigrationNote}>
      {changed ? t("localKnowledge.migration.choose.listChanged") : null}
    </output>
  );
}

// Why the dialog started over, as its description: it is remounted, so a live region would not be
// read. It is answered once the person starts again.
function useRestartNote(targetChanged: boolean): {
  readonly id: string | undefined;
  readonly dismiss: () => void;
} {
  const id = useId();
  const [dismissed, setDismissed] = useState(false);
  return { id: targetChanged && !dismissed ? id : undefined, dismiss: () => setDismissed(true) };
}

/** Whether the pods asked about are others than when the dialog opened. */
function useListChanged(pods: readonly EmbeddingMigrationPodStatus[]): boolean {
  const key = pods.map((pod) => pod.capsuleId).join("\n");
  const [openedWith] = useState(key);
  return key !== openedWith;
}

// While the start is in flight, the dialog cannot be dismissed: the change (and any deletion) goes
// ahead on the server, and closing would read as if it had been cancelled.
function useGuardedCancel(starting: boolean, onCancel: () => void): () => void {
  return useCallback((): void => {
    if (!starting) onCancel();
  }, [starting, onCancel]);
}

const STEP_TITLE_KEYS: Readonly<Record<Step, LocalKnowledgeMessageKey>> = {
  confirm: "localKnowledge.migration.confirm.title",
  choose: "localKnowledge.migration.choose.title",
};

// What the Start button says and whether it works, from the choices made.
function startState({
  startEnabled,
  processes,
  toDelete,
}: ReturnType<typeof useDialogChoices>): Pick<
  ActionsProps,
  "startEnabled" | "processes" | "deleteCount"
> {
  return { startEnabled, processes, deleteCount: toDelete.names.length };
}

function MigrationDialog(props: DialogProps): ReactNode {
  const t = useTranslate();
  const { status, mode, initialStep } = props;
  const hintId = useId();
  const errorId = useId();
  const [step, setStep] = useState<Step>(initialStep);
  const pods = podsToDecide(status, mode);
  const listChanged = useListChanged(pods);
  const choices = useDialogChoices(pods, mode);
  const { starting, start } = useStartMigration(props, choices.choices);
  const restart = useRestartNote(props.targetChanged);
  const cancel = useGuardedCancel(starting, props.onCancel);
  const { dialogRef, titleRef, cancelRef, focus } = useDialogFocus(step, cancel);
  return (
    <Dialog
      dialogRef={dialogRef}
      titleRef={titleRef}
      title={t(STEP_TITLE_KEYS[step])}
      {...(step === "choose" && choices.toDelete.names.length > 0 ? { role: "alertdialog" } : {})}
      className={styles.cmpMigrationDialog}
      busy={starting}
      {...(restart.id === undefined ? {} : { descriptionId: restart.id })}
    >
      <div {...focus} className={styles.cmpMigrationFocus}>
        <StepContent
          {...{ step, status, listChanged, pods, mode, hintId, choices }}
          noteId={restart.id}
          to={props.target.modelId}
        />
        <DialogError id={errorId} error={props.refusal} />
        <DialogActions
          step={step}
          canGoBack={initialStep === "confirm"}
          {...startState(choices)}
          starting={starting}
          hintId={hintId}
          errorId={props.refusal === null ? undefined : errorId}
          cancelRef={cancelRef}
          onCancel={cancel}
          onBack={() => setStep("confirm")}
          onContinue={() => setStep("choose")}
          onStart={() => {
            restart.dismiss();
            start();
          }}
        />
      </div>
    </Dialog>
  );
}

// What the step shows, under the reason the dialog started over, if it has one.
function StepContent({
  noteId,
  step,
  status,
  listChanged,
  choices,
  ...subject
}: {
  readonly noteId: string | undefined;
  readonly step: Step;
  readonly status: EmbeddingMigrationStatusResponse;
  readonly listChanged: boolean;
  readonly choices: ReturnType<typeof useDialogChoices>;
  readonly pods: readonly EmbeddingMigrationPodStatus[];
  readonly to: string;
  readonly mode: Mode;
  readonly hintId: string;
}): ReactNode {
  const t = useTranslate();
  return (
    <>
      {noteId === undefined ? null : (
        <p id={noteId} className={styles.cmpMigrationNote}>
          {t("localKnowledge.migration.targetChanged")}
        </p>
      )}
      {step === "confirm" ? (
        <ConfirmStep status={status} />
      ) : (
        <>
          <ListChanged changed={listChanged} />
          <MigrationChoices {...choices} {...subject} />
        </>
      )}
    </>
  );
}

function MigrationChoices({
  pods,
  to,
  mode,
  choices,
  setChoices,
  toDelete,
  acknowledged,
  acknowledge,
  startEnabled,
  hintId,
}: ReturnType<typeof useDialogChoices> & {
  readonly pods: readonly EmbeddingMigrationPodStatus[];
  readonly to: string;
  readonly mode: Mode;
  readonly hintId: string;
}): ReactNode {
  return (
    <ChooseStep {...{ pods, to, mode, choices }} onChoices={setChoices}>
      <DeleteAcknowledgement
        names={toDelete.names}
        documentCount={toDelete.documentCount}
        acknowledged={acknowledged}
        onAcknowledged={acknowledge}
      />
      <StartHint id={hintId} open={undecidedCount(pods, choices)} needsAck={!startEnabled} />
    </ChooseStep>
  );
}

// ---------------------------------------------------------------------------
// Panel — root export
// ---------------------------------------------------------------------------

interface OpenDialog {
  readonly step: Step;
  readonly mode: Mode;
  readonly target: EmbeddingMigrationTargetModel;
  /** The configured model or its connection changed while this dialog was open. */
  readonly targetChanged?: boolean;
}

// What the person is deciding about: the model with its connection, and whether every pod is asked
// about or only the ones left behind.
interface DialogSubject {
  readonly mode: Mode;
  readonly target: EmbeddingMigrationTargetModel;
}

function subjectKey(subject: DialogSubject): string {
  return `${subject.mode}:${subject.target.revision}`;
}

// While another window's change runs there is nothing to decide: the banner explains it. This
// window's own start reports itself as running too while its model is checked; its dialog stays until
// the status was read again after the answer, because a refusal is shown there.
function dialogSubject(
  status: EmbeddingMigrationStatusResponse | undefined,
  mode: Mode | undefined,
  ownStart: boolean,
): DialogSubject | undefined {
  const nothingToChoose = mode === undefined || mode === "unfinished";
  return status?.target === undefined || (status.running && !ownStart) || nothingToChoose
    ? undefined
    : { mode, target: status.target };
}

// The choices and a deletion acknowledgement belong to the subject the person confirmed. When a
// refreshed status names another one, the dialog starts over at `restartStep`; when there is
// nothing left to decide, it closes.
function useMigrationDialog(
  subject: DialogSubject | undefined,
  restartStep: Step,
  restartExplained: boolean,
): {
  readonly dialog: OpenDialog | null;
  readonly open: (step: Step) => void;
  readonly close: () => void;
} {
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  if (dialog !== null && (subject === undefined || subjectKey(dialog) !== subjectKey(subject))) {
    setDialog(
      subject === undefined
        ? null
        : {
            step: restartStep,
            ...subject,
            targetChanged: !restartExplained && subject.target.revision !== dialog.target.revision,
          },
    );
  }
  return {
    dialog,
    open: (step) => setDialog(subject === undefined ? null : { step, ...subject }),
    close: () => setDialog(null),
  };
}

function dialogSteps(
  status: EmbeddingMigrationStatusResponse | undefined,
  mode: Mode | undefined,
): {
  readonly first: Step;
  readonly restart: Step;
} {
  if (status === undefined || mode !== "change") return { first: "choose", restart: "choose" };
  // A retry skips the explanation the person already confirmed for this change.
  return { first: retriesSameChange(status) ? "choose" : "confirm", restart: "confirm" };
}

/** The dialog with the state of this window's own start, which keeps it open until it is answered. */
function usePanelDialog(
  { status, reloading, failed }: MigrationState,
  mode: Mode | undefined,
): ReturnType<typeof useMigrationDialog> & {
  readonly refusal: string | null;
  readonly setRefusal: (reason: string | null, explainsRestart?: boolean) => void;
  readonly setStarting: (starting: boolean) => void;
} {
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState<{ reason: string; explainsRestart: boolean } | null>(null);
  const refusal = refused?.reason ?? null;
  const setRefusal = useCallback((reason: string | null, explainsRestart = false): void => {
    setRefused(reason === null ? null : { reason, explainsRestart });
  }, []);
  // After a refusal the status last read may still name this start: it counts until the next one.
  const ownStart = starting || (refusal !== null && (reloading || failed));
  const dialog = useMigrationDialog(
    dialogSubject(status, mode, ownStart),
    dialogSteps(status, mode).restart,
    refused?.explainsRestart === true,
  );
  return { ...dialog, refusal, setRefusal, setStarting };
}

// When the check fails the hub cannot say whether pods need a decision, or whether what it shows is
// still current. It says that calmly and offers the check again.
function StatusUnknown({
  outdated,
  checking,
  onRetry,
}: {
  /** An earlier answer stands beside this notice. */
  readonly outdated: boolean;
  readonly checking: boolean;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <InlineMessage
      role="status"
      title={t("localKnowledge.migration.unknown.title")}
      body={t(
        outdated
          ? "localKnowledge.migration.unknown.outdated"
          : "localKnowledge.migration.unknown.body",
      )}
      icon={<LevelGlyph level="hint" />}
      actions={
        <Button size="sm" working={checking} onClick={onRetry}>
          {t("localKnowledge.migration.unknown.retry")}
        </Button>
      }
    />
  );
}

// Beside a banner the notice says that the banner may be outdated; alone, that nothing is known.
function failedCheck(state: MigrationState, mode: Mode | undefined): ReactNode {
  return state.failed ? (
    <StatusUnknown
      outdated={mode !== undefined}
      checking={state.reloading}
      onRetry={state.reload}
    />
  ) : null;
}

interface PanelNotice {
  readonly tone: "warn" | "ok";
  readonly title: string;
  /** What the person acted on is gone, so the notice takes the focus. */
  readonly focus?: boolean;
  /** Why it was shown still holds; absent for what stays true. */
  readonly holds?: (status: EmbeddingMigrationStatusResponse) => boolean;
}

// What the person has to learn although the dialog, or the whole banner, is gone: why a start was
// refused, which pod could not be deleted, or that the change was discarded.
function Notice({
  notice,
  headingRef,
  onClose,
}: {
  readonly notice: PanelNotice;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly onClose: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <InlineMessage
      tone={notice.tone}
      title={notice.title}
      // A notice that takes the focus is a heading and is read there. Any other one is announced, and
      // then holds no heading: an <output> takes phrasing content only.
      headingRef={notice.focus === true ? headingRef : undefined}
      announce={notice.focus !== true}
      icon={<LevelGlyph level={notice.tone} />}
      close={{ label: t("localKnowledge.migration.noticeClose"), onClose }}
    />
  );
}

interface EmbeddingMigrationPanelProps {
  readonly onPodsChanged: () => void;
  readonly overviewRevision?: number;
  /** Takes the focus when a notice is closed and no banner is left. */
  readonly fallbackFocusRef?: RefObject<HTMLElement | null>;
}

function usePanelNotice(
  status: EmbeddingMigrationStatusResponse | undefined,
  fallbackFocusRef: RefObject<HTMLElement | null> | undefined,
): {
  readonly noticeElement: ReactNode;
  readonly bannerRef: RefObject<HTMLHeadingElement | null>;
  /** What stays when a control of the panel leaves: its banner, or else the page's heading. */
  readonly remaining: () => HTMLElement | null | undefined;
  readonly say: (next: PanelNotice | undefined) => void;
} {
  const [notice, setNotice] = useState<PanelNotice | undefined>(undefined);
  const noticeRef = useRef<HTMLHeadingElement>(null);
  const bannerRef = useRef<HTMLHeadingElement>(null);
  const shown = status === undefined || (notice?.holds?.(status) ?? true) ? notice : undefined;
  // A notice that was true and no longer is leaves for good: it never comes back on its own.
  const held = useRef<PanelNotice | undefined>(undefined);
  useEffect(() => {
    if (shown !== undefined) held.current = shown;
    else if (notice !== undefined && held.current === notice) setNotice(undefined);
  }, [shown, notice]);
  // After the render: the notice does not exist before it.
  useEffect(() => {
    if (shown?.focus === true) noticeRef.current?.focus();
  }, [shown]);
  // The close button leaves with its notice: focus goes to what stays, never to the top of the page.
  const remaining = (): HTMLElement | null | undefined =>
    bannerRef.current ?? fallbackFocusRef?.current;
  const close = (): void => {
    remaining()?.focus();
    setNotice(undefined);
  };
  const noticeElement =
    shown === undefined ? null : <Notice notice={shown} headingRef={noticeRef} onClose={close} />;
  return { noticeElement, bannerRef, remaining, say: setNotice };
}

interface PanelActionsInput {
  readonly state: Pick<MigrationState, "reload" | "replace">;
  readonly status: EmbeddingMigrationStatusResponse;
  readonly mode: Mode;
  readonly dialog: {
    readonly open: (step: Step) => void;
    readonly close: () => void;
    readonly setRefusal: (reason: string | null, explainsRestart?: boolean) => void;
  };
  readonly say: (notice: PanelNotice | undefined) => void;
  readonly onPodsChanged: () => void;
  readonly focusBanner: () => void;
  readonly t: I18nTranslate;
}

function panelActions(input: PanelActionsInput): {
  readonly choose: () => void;
  readonly started: (next: EmbeddingMigrationStatusResponse) => void;
  readonly discarded: () => void;
  readonly gone: () => void;
} {
  const { state, status, mode, dialog, say, onPodsChanged, focusBanner, t } = input;
  const choose = (): void => {
    // The dialog decides for the pods that exist now, not for the list the banner loaded.
    state.reload();
    dialog.setRefusal(null);
    say(undefined);
    dialog.open(dialogSteps(status, mode).first);
  };
  const started = (next: EmbeddingMigrationStatusResponse): void => {
    dialog.close();
    state.replace(next);
    onPodsChanged();
    if (next.notDeleted !== undefined) {
      const names = next.notDeleted.join(", ");
      say({ tone: "warn", title: t("localKnowledge.migration.notDeleted", { names }) });
    }
    // The button that opened the dialog is gone while the change runs: focus its banner.
    queueMicrotask(focusBanner);
  };
  const discarded = (): void => {
    say({ tone: "ok", title: t("localKnowledge.migration.discarded"), focus: true });
    state.reload();
  };
  const gone = (): void => {
    say({ tone: "warn", title: t("localKnowledge.migration.alreadyEnded"), focus: true });
    state.reload();
  };
  return { choose, started, discarded, gone };
}

// The open dialog with what it reports back to the panel.
function PanelDialog({
  dialog,
  status,
  close,
  reload,
  refusal,
  setRefusal,
  setStarting,
  say,
  started,
}: Pick<ReturnType<typeof usePanelDialog>, "dialog" | "close" | "refusal" | "setRefusal"> & {
  readonly status: EmbeddingMigrationStatusResponse;
  readonly reload: () => void;
  readonly setStarting: (starting: boolean) => void;
  readonly say: (notice: PanelNotice | undefined) => void;
  readonly started: (next: EmbeddingMigrationStatusResponse) => void;
}): ReactNode {
  if (dialog === null) return null;
  return (
    <MigrationDialog
      key={subjectKey(dialog)}
      status={status}
      target={dialog.target}
      mode={dialog.mode}
      initialStep={dialog.step}
      targetChanged={dialog.targetChanged === true}
      onCancel={close}
      onRefresh={reload}
      refusal={refusal}
      onRefused={setRefusal}
      onClosingRefusal={(title, holds) => say({ tone: "warn", title, holds, focus: true })}
      onStarting={setStarting}
      onStarted={started}
    />
  );
}

function useMissingModelNotice(status: EmbeddingMigrationStatusResponse | undefined): ReactNode {
  const onOpenModelSettings = useContext(SearchModelSettingsContext);
  const t = useTranslate();
  if (status?.active === undefined || status.activeConfigured) return null;
  return (
    <InlineMessage
      tone="warn"
      announce="now"
      title={t("localKnowledge.compatibility.label.notConfigured")}
      body={status.active.modelId}
      icon={<LevelGlyph level="warn" />}
      actions={
        onOpenModelSettings === undefined ? undefined : (
          <Button variant="ghost" onClick={onOpenModelSettings}>
            {t("localKnowledge.searchModel.action")}
          </Button>
        )
      }
    />
  );
}

function useMigrationNotices(
  state: MigrationState,
  mode: Mode | undefined,
  notice: ReactNode,
): ReactNode {
  const missingModel = useMissingModelNotice(state.status);
  const check = failedCheck(state, mode);
  if (missingModel === null && check === null && notice === null) return null;
  // Keep the focused notice mounted when the last banner leaves and this becomes the only child.
  return (
    <Fragment key="notices">
      {missingModel}
      {check}
      {notice}
    </Fragment>
  );
}

export function EmbeddingMigrationPanel({
  onPodsChanged,
  overviewRevision = 0,
  fallbackFocusRef,
}: EmbeddingMigrationPanelProps): ReactNode {
  const t = useTranslate();
  const state = useMigrationStatus(onPodsChanged, overviewRevision);
  const { status, reload } = state;
  const { noticeElement, bannerRef, remaining, say } = usePanelNotice(status, fallbackFocusRef);
  const focus = useFocusFallback<HTMLDivElement>(remaining);
  const mode = status === undefined ? undefined : modeOf(status);
  const { dialog, open, close, refusal, setRefusal, setStarting } = usePanelDialog(state, mode);
  const notices = useMigrationNotices(state, mode, noticeElement);
  if (status === undefined || mode === undefined) {
    if (notices === null) return null;
    return (
      <div {...focus} className={styles.cmpMigrationFocus}>
        {notices}
      </div>
    );
  }
  const { choose, started, discarded, gone } = panelActions({
    state,
    status,
    mode,
    dialog: { open, close, setRefusal },
    say,
    onPodsChanged,
    focusBanner: () => bannerRef.current?.focus(),
    t,
  });
  return (
    <div {...focus} className={styles.cmpMigrationFocus}>
      {notices}
      <MigrationBanner
        {...{ status, mode, headingRef: bannerRef }}
        onChoose={choose}
        onReload={reload}
        onDiscarded={discarded}
        onGone={gone}
      />
      <PanelDialog
        {...{ dialog, status, close, reload, refusal, setRefusal, setStarting, say, started }}
      />
    </div>
  );
}
