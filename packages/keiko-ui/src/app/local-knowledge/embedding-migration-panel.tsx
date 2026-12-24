"use client";

// #4821 — changing the ONE central embedding model. When the configured model differs from the one
// the pods were indexed with, the Knowledge Pods hub explains the consequence, asks the person to
// confirm, and lets them choose per pod (or for all): re-index now, delete, or leave as is. While the
// change runs, the hub shows each pod's progress and offers to stop it. A run that settles with a
// failed pod offers a retry with the same choices (it re-indexes the chosen pods again), and a pod
// left as it is in an earlier
// change stays listed with its own re-index or delete action, so no state is a dead end. Nothing is
// re-indexed or deleted without that choice; the server owns the migration and its atomic cutover.

import {
  useCallback,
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
import { formatError } from "./format-error";
import { useConfirmDialogEscape } from "./disconnect-dialog";
import { LevelGlyph } from "./level-glyph";
import { KnowledgePodDialog } from "./knowledge-pod-dialog";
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
// pods indexed with another model (left in an earlier change, or from before the upgrade) still need a re-index.
type Mode = "change" | "repair";

function reindexRequiredPods(
  status: EmbeddingMigrationStatusResponse,
): readonly EmbeddingMigrationPodStatus[] {
  return status.pods.filter((pod) => pod.reindexRequired === true);
}

function modeOf(status: EmbeddingMigrationStatusResponse): Mode | undefined {
  if (status.needed) return "change";
  if (status.running || reindexRequiredPods(status).length > 0) return "repair";
  return undefined;
}

// The pods the dialog asks about: every pod for a change, only the pods left behind for a repair.
function podsToDecide(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
): readonly EmbeddingMigrationPodStatus[] {
  return mode === "change" ? status.pods : reindexRequiredPods(status);
}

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
    const timer = setTimeout(reload, POLL_INTERVAL_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [running, settled, reload, onSettled]);
}

// ---------------------------------------------------------------------------
// Per-pod progress
// ---------------------------------------------------------------------------

function failureReason(
  code: string | undefined,
  { activeConfigured, mode }: ProgressView,
  t: I18nTranslate,
): string {
  if (code === "incomplete") return t("localKnowledge.migration.reason.incomplete");
  if (code === "changed-during-migration") return t("localKnowledge.migration.reason.changed");
  if (code === "interrupted") return t("localKnowledge.migration.reason.interrupted");
  if (code === "policy-denied") return t("localKnowledge.migration.reason.policyDenied");
  if (code === "source-refused") return t("localKnowledge.migration.reason.sourceRefused");
  if (code === "chunk-text-unavailable") {
    // Without the previous model a rebuild has to wait until the change has ended without this pod.
    return activeConfigured || mode === "repair"
      ? t("localKnowledge.migration.reason.textMissing")
      : t("localKnowledge.migration.reason.textMissingUnconfigured");
  }
  return t("localKnowledge.migration.reason.other");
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

function podStateText(
  pod: EmbeddingMigrationPodStatus,
  view: ProgressView,
  t: I18nTranslate,
): string {
  if (isCurrentPod(pod, view.mode)) return currentPodText(pod, view, t);
  if (pod.choice === "leave") return leftPodText(pod, view, t);
  if (pod.state === "reindexing") {
    return t("localKnowledge.migration.state.reindexing", {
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
  if (pod.state === "failed") {
    return t("localKnowledge.migration.state.failed", {
      reason: failureReason(pod.errorCode, view, t),
    });
  }
  return t("localKnowledge.migration.state.pending");
}

function podTone(
  pod: EmbeddingMigrationPodStatus,
  mode: Mode,
): "ok" | "warn" | "danger" | "neutral" {
  if (isCurrentPod(pod, mode)) return "neutral";
  if (pod.choice === "leave") return "warn";
  if (pod.state === "ready") return "ok";
  if (pod.state === "failed" && pod.errorCode !== "cancelled") return "danger";
  return "neutral";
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
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Banner
// ---------------------------------------------------------------------------

function hasPodResults(status: EmbeddingMigrationStatusResponse): boolean {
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
  if (failedPodCount(status) === 0) return false;
  return status.run === undefined || status.run.target.modelId === status.target?.modelId;
}

function changeBannerText(status: EmbeddingMigrationStatusResponse, t: I18nTranslate): string {
  const values = modelValues(status);
  const configured = status.activeConfigured;
  if (status.running) {
    return configured
      ? t("localKnowledge.migration.running", runValues(status))
      : t("localKnowledge.migration.runningUnconfigured", runValues(status));
  }
  const failed = failedPodCount(status);
  if (failed > 0) {
    const counts = {
      ...runValues(status),
      failed: failed.toString(),
      total: status.pods.length.toString(),
    };
    return configured
      ? t("localKnowledge.migration.failedSummary", counts)
      : t("localKnowledge.migration.failedSummaryUnconfigured", counts);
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
  if (mode === "change") return changeBannerText(status, t);
  if (status.running) return t("localKnowledge.migration.runningRepair", runValues(status));
  const failed = failedPodCount(status);
  if (failed > 0) {
    return t("localKnowledge.migration.repairFailed", {
      ...runValues(status),
      failed: failed.toString(),
    });
  }
  const names = reindexRequiredPods(status)
    .map((pod) => pod.displayName)
    .join(", ");
  return status.target === undefined
    ? t("localKnowledge.migration.repairNoTarget", { names })
    : t("localKnowledge.migration.repair", { ...modelValues(status), names });
}

// One short sentence for assistive technology: how far the run is, or how many pods failed. The
// per-pod counters are not live, so a screen reader is not flooded every poll.
function progressSummary(status: EmbeddingMigrationStatusResponse, t: I18nTranslate): string {
  const failed = failedPodCount(status);
  if (!status.running) {
    return failed > 0
      ? t("localKnowledge.migration.summary.failed", { failed: failed.toString() })
      : "";
  }
  const chosen = status.pods.filter((pod) => pod.choice === "reindex");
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

function StopButton({
  runId,
  note,
  onStopped,
}: {
  readonly runId: string | undefined;
  readonly note: string | undefined;
  readonly onStopped: () => void;
}): ReactNode {
  const t = useTranslate();
  const [stopping, setStopping] = useState(false);
  const [failed, setFailed] = useState(false);
  const stop = (): void => {
    if (runId === undefined) return;
    setStopping(true);
    setFailed(false);
    cancelEmbeddingMigration(runId)
      .then(onStopped)
      .catch((error: unknown) => {
        report("Embedding-model change could not be stopped.", error);
        if (runIsOver(error)) {
          onStopped();
          return;
        }
        // The button stays disabled after a successful stop until the run is gone; only a failed
        // stop gives it back, with the reason in words.
        setStopping(false);
        setFailed(true);
      });
  };
  return (
    <>
      <Button variant="ghost" disabled={stopping || runId === undefined} onClick={stop}>
        {stopping ? t("localKnowledge.migration.stopping") : t("localKnowledge.migration.stop")}
      </Button>
      {note === undefined ? null : <p className={styles.cmpMigrationNote}>{note}</p>}
      {failed ? (
        <InlineMessage
          role="alert"
          tone="danger"
          title={t("localKnowledge.migration.stopFailed")}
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
  if (mode === "repair") return undefined;
  return status.activeConfigured
    ? t("localKnowledge.migration.stopNote", runValues(status))
    : t("localKnowledge.migration.stopNoteUnconfigured");
}

function bannerAction(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
  t: I18nTranslate,
): string {
  if (retriesSameChange(status)) return t("localKnowledge.migration.retry");
  return mode === "repair"
    ? t("localKnowledge.migration.repairAction")
    : t("localKnowledge.migration.choose");
}

function BannerActions({
  status,
  mode,
  onChoose,
  onReload,
}: {
  readonly status: EmbeddingMigrationStatusResponse;
  readonly mode: Mode;
  readonly onChoose: () => void;
  readonly onReload: () => void;
}): ReactNode {
  const t = useTranslate();
  // Without a configured search model there is nothing to process the pods with.
  if (!status.running && status.target === undefined) {
    return <p className={styles.cmpMigrationNote}>{t("localKnowledge.migration.noTarget")}</p>;
  }
  return (
    <div className={styles.cmpMigrationActions}>
      {status.running ? (
        <StopButton
          key={status.run?.id}
          runId={status.run?.id}
          note={stopNote(status, mode, t)}
          onStopped={onReload}
        />
      ) : (
        <Button variant="primary" onClick={onChoose}>
          {bannerAction(status, mode, t)}
        </Button>
      )}
    </div>
  );
}

// Progress is worth knowing, a pod that could not be processed is a failure, everything else
// waits for the person (design-system/messages.html).
function bannerLevel(status: EmbeddingMigrationStatusResponse): "danger" | "info" | "warn" {
  if (failedPodCount(status) > 0) return "danger";
  return status.running ? "info" : "warn";
}

function MigrationBanner({
  status,
  mode,
  headingRef,
  onChoose,
  onReload,
}: {
  readonly status: EmbeddingMigrationStatusResponse;
  readonly mode: Mode;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly onChoose: () => void;
  readonly onReload: () => void;
}): ReactNode {
  const t = useTranslate();
  const progressId = useId();
  const level = bannerLevel(status);
  return (
    <div className={styles.cmpMigrationBanner}>
      <InlineMessage
        tone={level}
        headingRef={headingRef}
        title={t("localKnowledge.migration.title")}
        body={bannerText(status, mode, t)}
        icon={<LevelGlyph level={level} />}
      >
        <output className="visually-hidden">{progressSummary(status, t)}</output>
        {hasPodResults(status) ? (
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
        <BannerActions status={status} mode={mode} onChoose={onChoose} onReload={onReload} />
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
      <p className="mc-dialog-body">
        {status.activeConfigured
          ? t("localKnowledge.migration.confirm.body", modelValues(status))
          : t("localKnowledge.migration.confirm.bodyUnconfigured", modelValues(status))}
      </p>
      <p className="mc-dialog-body">
        {t("localKnowledge.migration.confirm.counts", {
          podCount: status.pods.length.toString(),
          documentCount: documentCount.toString(),
        })}
      </p>
    </>
  );
}

function ChoiceGroup({
  legend,
  options,
  value,
  onChange,
}: {
  readonly legend: string;
  readonly options: readonly EmbeddingMigrationRequestChoice[];
  readonly value: EmbeddingMigrationRequestChoice | undefined;
  readonly onChange: (choice: EmbeddingMigrationRequestChoice) => void;
}): ReactNode {
  const t = useTranslate();
  const name = useId();
  return (
    <fieldset className={styles.cmpMigrationChoice}>
      <legend className={styles.cmpMigrationChoiceLegend}>{legend}</legend>
      {options.map((choice) => (
        <label key={choice} className={styles.cmpMigrationChoiceOption}>
          <input
            type="radio"
            name={name}
            value={choice}
            checked={value === choice}
            onChange={() => onChange(choice)}
          />
          {t(CHOICE_KEYS[choice])}
        </label>
      ))}
    </fieldset>
  );
}

function allChoice(
  pods: readonly EmbeddingMigrationPodStatus[],
  choices: Choices,
): EmbeddingMigrationRequestChoice | undefined {
  const [first] = pods;
  if (first === undefined) return undefined;
  const value = choices[first.capsuleId];
  return pods.every((pod) => choices[pod.capsuleId] === value) ? value : undefined;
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
          options={options}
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
  const options = mode === "change" ? CHOICES : REPAIR_CHOICES;
  const setAll = (choice: EmbeddingMigrationRequestChoice): void => {
    onChoices(Object.fromEntries(pods.map((pod) => [pod.capsuleId, choice])));
  };
  return (
    <>
      <ChoiceGroup
        legend={t("localKnowledge.migration.choose.all")}
        options={options}
        value={allChoice(pods, choices)}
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
  acknowledged,
  onAcknowledged,
}: {
  readonly names: readonly string[];
  readonly acknowledged: boolean;
  readonly onAcknowledged: (value: boolean) => void;
}): ReactNode {
  const t = useTranslate();
  if (names.length === 0) return null;
  return (
    <div className={styles.cmpMigrationDelete}>
      <p className={styles.cmpMigrationDeleteWarning}>
        {t("localKnowledge.migration.choose.deleteWarning", { names: names.join(", ") })}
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
  readonly onCancel: () => void;
  readonly onRefresh: () => void;
  // Why the last start was refused. The panel keeps it: the refusal can restart the dialog.
  readonly refusal: string | null;
  readonly onRefused: (reason: string | null) => void;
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

function useStartMigration(
  props: Pick<
    DialogProps,
    "status" | "target" | "mode" | "onStarted" | "onRefresh" | "onRefused" | "onStarting"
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
        props.onRefused(formatError(cause, t));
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
): { readonly names: readonly string[]; readonly key: string } {
  const chosen = pods.filter((pod) => choices[pod.capsuleId] === "delete");
  return {
    names: chosen.map((pod) => pod.displayName),
    key: chosen.map((pod) => pod.capsuleId).join("\n"),
  };
}

function StartButton({
  enabled,
  starting,
  deleteCount,
  hintId,
  onStart,
}: {
  readonly enabled: boolean;
  readonly starting: boolean;
  readonly deleteCount: number;
  readonly hintId: string;
  readonly onStart: () => void;
}): ReactNode {
  const t = useTranslate();
  const label =
    deleteCount > 0
      ? t("localKnowledge.migration.choose.startDelete", { count: deleteCount.toString() })
      : t("localKnowledge.migration.choose.start");
  return (
    <Button
      variant={deleteCount > 0 ? "danger" : "primary"}
      disabled={!enabled || starting}
      aria-describedby={enabled ? undefined : hintId}
      onClick={onStart}
    >
      {starting ? t("localKnowledge.migration.choose.starting") : label}
    </Button>
  );
}

interface ActionsProps {
  readonly step: Step;
  readonly canGoBack: boolean;
  readonly startEnabled: boolean;
  readonly starting: boolean;
  readonly deleteCount: number;
  readonly hintId: string;
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
  readonly onCancel: () => void;
  readonly onBack: () => void;
  readonly onContinue: () => void;
  readonly onStart: () => void;
}

function DialogActions(props: ActionsProps): ReactNode {
  const t = useTranslate();
  return (
    <div className="mc-dialog-actions">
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
          hintId={props.hintId}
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
  dialogRef: RefObject<HTMLDialogElement | null>,
  cancelRef: RefObject<HTMLButtonElement | null>,
  onCancel: () => void,
): void {
  useDialogTabTrap(dialogRef);
  // The dialog is the focus scope: focus a person already moved into it (a step title) stays there.
  useModalInteractionLock({ initialFocusRef: cancelRef, modalFocusScopeRef: dialogRef });
  useConfirmDialogEscape(dialogRef, onCancel);
}

// A retry starts from the choices of the run that settled: a failed or finished pod keeps
// "re-index", a pod left as it is keeps "leave". A repair starts with "re-index" for every pod it
// names, so re-indexing them is one click on Start: it does not offer "leave", so a "leave" stored
// by the earlier change must not stay chosen unseen. Deleting is never preselected.
function initialChoices(pods: readonly EmbeddingMigrationPodStatus[], mode: Mode): Choices {
  return Object.fromEntries(
    pods.flatMap((pod) => {
      const choice = mode === "repair" ? "reindex" : pod.choice;
      return choice === undefined ? [] : [[pod.capsuleId, choice]];
    }),
  );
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
} {
  const [choices, setChoices] = useState<Choices>(() => initialChoices(pods, mode));
  const [acknowledgedKey, setAcknowledgedKey] = useState<string | null>(null);
  const toDelete = podsToDelete(pods, choices);
  const acknowledged = acknowledgedKey === toDelete.key;
  return {
    choices,
    setChoices,
    toDelete,
    startEnabled:
      pods.length > 0 &&
      undecidedCount(pods, choices) === 0 &&
      (toDelete.names.length === 0 || acknowledged),
    acknowledged,
    acknowledge: (value) => setAcknowledgedKey(value ? toDelete.key : null),
  };
}

function DialogError({ error }: { readonly error: string | null }): ReactNode {
  if (error === null) return null;
  return (
    <InlineMessage role="alert" tone="warn" title={error} icon={<LevelGlyph level="warn" />} />
  );
}

// While the start is in flight, the dialog cannot be dismissed: the change (and any deletion) goes
// ahead on the server, and closing would read as if it had been cancelled.
function useGuardedCancel(starting: boolean, onCancel: () => void): () => void {
  return useCallback((): void => {
    if (!starting) onCancel();
  }, [starting, onCancel]);
}

function MigrationDialog(props: DialogProps): ReactNode {
  const t = useTranslate();
  const { status, mode, initialStep } = props;
  const hintId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [step, setStep] = useState<Step>(initialStep);
  const pods = podsToDecide(status, mode);
  const choices = useDialogChoices(pods, mode);
  const { starting, start } = useStartMigration(props, choices.choices);
  const cancel = useGuardedCancel(starting, props.onCancel);
  useDialogFocus(dialogRef, cancelRef, cancel);
  useStepFocus(titleRef, step);
  const title =
    step === "confirm"
      ? t("localKnowledge.migration.confirm.title")
      : t("localKnowledge.migration.choose.title");
  return (
    <KnowledgePodDialog
      dialogRef={dialogRef}
      titleRef={titleRef}
      title={title}
      className={styles.cmpMigrationDialog}
      busy={starting}
    >
      {step === "confirm" ? (
        <ConfirmStep status={status} />
      ) : (
        <MigrationChoices {...choices} {...{ pods, mode, hintId }} to={props.target.modelId} />
      )}
      <DialogError error={props.refusal} />
      <DialogActions
        step={step}
        canGoBack={initialStep === "confirm"}
        startEnabled={choices.startEnabled}
        starting={starting}
        deleteCount={choices.toDelete.names.length}
        hintId={hintId}
        cancelRef={cancelRef}
        onCancel={cancel}
        onBack={() => setStep("confirm")}
        onContinue={() => setStep("choose")}
        onStart={start}
      />
    </KnowledgePodDialog>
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
  return status?.target === undefined || (status.running && !ownStart) || mode === undefined
    ? undefined
    : { mode, target: status.target };
}

// The choices and a deletion acknowledgement belong to the subject the person confirmed. When a
// refreshed status names another one, the dialog starts over at `restartStep`; when there is
// nothing left to decide, it closes.
function useMigrationDialog(
  subject: DialogSubject | undefined,
  restartStep: Step,
): {
  readonly dialog: OpenDialog | null;
  readonly open: (step: Step) => void;
  readonly close: () => void;
} {
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  if (dialog !== null && (subject === undefined || subjectKey(dialog) !== subjectKey(subject))) {
    setDialog(subject === undefined ? null : { step: restartStep, ...subject });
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
  readonly setRefusal: (reason: string | null) => void;
  readonly setStarting: (starting: boolean) => void;
} {
  const [starting, setStarting] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // After a refusal the status last read may still name this start: it counts until the next one.
  const ownStart = starting || (refusal !== null && (reloading || failed));
  const dialog = useMigrationDialog(
    dialogSubject(status, mode, ownStart),
    dialogSteps(status, mode).restart,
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
        <Button size="sm" disabled={checking} onClick={onRetry}>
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

interface EmbeddingMigrationPanelProps {
  readonly onPodsChanged: () => void;
  readonly overviewRevision?: number;
}

export function EmbeddingMigrationPanel({
  onPodsChanged,
  overviewRevision = 0,
}: EmbeddingMigrationPanelProps): ReactNode {
  const state = useMigrationStatus(onPodsChanged, overviewRevision);
  const { status, reload, replace } = state;
  const bannerRef = useRef<HTMLHeadingElement>(null);
  const mode = status === undefined ? undefined : modeOf(status);
  const { dialog, open, close, refusal, setRefusal, setStarting } = usePanelDialog(state, mode);
  if (status === undefined || mode === undefined) return failedCheck(state, mode);
  const choose = (): void => {
    // The dialog decides for the pods that exist now, not for the list the banner loaded.
    reload();
    setRefusal(null);
    open(dialogSteps(status, mode).first);
  };
  const started = (next: EmbeddingMigrationStatusResponse): void => {
    close();
    replace(next);
    onPodsChanged();
    // The button that opened the dialog is gone while the change runs: focus its banner.
    queueMicrotask(() => bannerRef.current?.focus());
  };
  return (
    <>
      {failedCheck(state, mode)}
      <MigrationBanner
        status={status}
        mode={mode}
        headingRef={bannerRef}
        onChoose={choose}
        onReload={reload}
      />
      {dialog !== null ? (
        <MigrationDialog
          key={subjectKey(dialog)}
          status={status}
          target={dialog.target}
          mode={dialog.mode}
          initialStep={dialog.step}
          onCancel={close}
          onRefresh={reload}
          refusal={refusal}
          onRefused={setRefusal}
          onStarting={setStarting}
          onStarted={started}
        />
      ) : null}
    </>
  );
}
