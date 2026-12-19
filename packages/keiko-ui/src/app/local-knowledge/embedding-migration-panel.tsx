"use client";

// #4821 — changing the ONE central embedding model. When the configured model differs from the one
// the pods were indexed with, the Knowledge Pods hub explains the consequence, asks the person to
// confirm, and lets them choose per pod (or for all): re-index now, delete, or leave as is. While the
// change runs, the hub shows each pod's progress and offers to stop it. A run that settles with a
// failed pod offers a retry with the same choices (it re-indexes the chosen pods again), and a pod
// left as it is in an earlier
// change stays listed with its own re-index or delete action, so no state is a dead end. Nothing is
// re-indexed or deleted without that choice; the server owns the migration and its atomic cutover.

import { createPortal } from "react-dom";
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
} from "@oscharko-dev/keiko-contracts";
import { useDialogTabTrap } from "@/app/components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { NATIVE_DIALOG_STYLE } from "@/app/components/desktop/native-element-styles";
import {
  cancelEmbeddingMigration,
  fetchEmbeddingMigration,
  startEmbeddingMigration,
} from "@/lib/local-knowledge-api";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { formatError } from "./format-error";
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
  readonly reload: () => void;
  readonly replace: (status: EmbeddingMigrationStatusResponse) => void;
}

function useMigrationStatus(onSettled: () => void): MigrationState {
  const [status, setStatus] = useState<EmbeddingMigrationStatusResponse | undefined>(undefined);
  const [tick, setTick] = useState(0);
  // Counts every settled request, success or failure, so a failed poll still arms the next one.
  const [settled, setSettled] = useState(0);
  const wasRunning = useRef(false);
  // Bumped by every status the panel sets itself (a start or stop answer): a read that began before
  // it is older than that answer and must not overwrite it.
  const version = useRef(0);
  const reload = useCallback((): void => setTick((value) => value + 1), []);
  const replace = useCallback((next: EmbeddingMigrationStatusResponse): void => {
    version.current += 1;
    setStatus(next);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const startedAt = version.current;
    fetchEmbeddingMigration({ signal: controller.signal })
      .then((next) => {
        if (version.current === startedAt) setStatus(next);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        report("Embedding-model change status could not be loaded.", error);
      })
      .finally(() => {
        if (!controller.signal.aborted) setSettled((value) => value + 1);
      });
    return (): void => {
      controller.abort();
    };
  }, [tick]);

  const running = status?.running === true;
  useEffect(() => {
    if (wasRunning.current && !running) onSettled();
    wasRunning.current = running;
    if (!running) return undefined;
    const timer = setTimeout(reload, POLL_INTERVAL_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [running, settled, reload, onSettled]);

  return { status, reload, replace };
}

// ---------------------------------------------------------------------------
// Per-pod progress
// ---------------------------------------------------------------------------

function failureReason(code: string | undefined, t: I18nTranslate): string {
  if (code === "incomplete") return t("localKnowledge.migration.reason.incomplete");
  if (code === "changed-during-migration") return t("localKnowledge.migration.reason.changed");
  if (code === "interrupted") return t("localKnowledge.migration.reason.interrupted");
  if (code === "policy-denied") return t("localKnowledge.migration.reason.policyDenied");
  return t("localKnowledge.migration.reason.other");
}

// A repair re-indexes only pods left behind; every other pod is sent as "leave" because it is
// already on the active model and keeps answering, so it is never shown as unavailable.
function isCurrentPod(pod: EmbeddingMigrationPodStatus, mode: Mode): boolean {
  return mode === "repair" && pod.choice === "leave" && pod.reindexRequired !== true;
}

function podStateText(
  pod: EmbeddingMigrationPodStatus,
  mode: Mode,
  to: string,
  t: I18nTranslate,
): string {
  if (isCurrentPod(pod, mode)) return t("localKnowledge.migration.state.current", { to });
  if (pod.choice === "leave") return t("localKnowledge.migration.state.left");
  if (pod.state === "reindexing") {
    return t("localKnowledge.migration.state.reindexing", {
      embedded: (pod.embeddedCount ?? 0).toString(),
      total: pod.chunkCount.toString(),
    });
  }
  if (pod.state === "ready") return t("localKnowledge.migration.state.ready");
  // A stop the person asked for is not a failure.
  if (pod.state === "failed" && pod.errorCode === "cancelled") {
    return t("localKnowledge.migration.state.stopped");
  }
  if (pod.state === "failed") {
    return t("localKnowledge.migration.state.failed", { reason: failureReason(pod.errorCode, t) });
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
  mode,
  to,
  headingId,
}: {
  readonly pods: readonly EmbeddingMigrationPodStatus[];
  readonly mode: Mode;
  readonly to: string;
  readonly headingId: string;
}): ReactNode {
  const t = useTranslate();
  return (
    <ul className={styles.cmpMigrationPods} aria-labelledby={headingId}>
      {pods.map((pod) => (
        <li key={pod.capsuleId} className={styles.cmpMigrationPod} data-tone={podTone(pod, mode)}>
          <span className={styles.cmpMigrationPodName}>{pod.displayName}</span>
          <span className={styles.cmpMigrationPodState}>{podStateText(pod, mode, to, t)}</span>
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

function modelValues(status: EmbeddingMigrationStatusResponse): Record<string, string> {
  return { from: status.active?.modelId ?? "", to: status.target?.modelId ?? "" };
}

function changeBannerText(status: EmbeddingMigrationStatusResponse, t: I18nTranslate): string {
  const values = modelValues(status);
  const configured = status.activeConfigured;
  if (status.running) {
    return configured
      ? t("localKnowledge.migration.running", values)
      : t("localKnowledge.migration.runningUnconfigured", values);
  }
  const failed = failedPodCount(status);
  if (failed > 0) {
    const counts = { ...values, failed: failed.toString(), total: status.pods.length.toString() };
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
  if (status.running) return t("localKnowledge.migration.runningRepair", modelValues(status));
  const failed = failedPodCount(status);
  if (failed > 0) {
    return t("localKnowledge.migration.repairFailed", {
      ...modelValues(status),
      failed: failed.toString(),
    });
  }
  return t("localKnowledge.migration.repair", {
    ...modelValues(status),
    names: reindexRequiredPods(status)
      .map((pod) => pod.displayName)
      .join(", "),
  });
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

function StopButton({
  note,
  onStopped,
}: {
  readonly note: string | undefined;
  readonly onStopped: () => void;
}): ReactNode {
  const t = useTranslate();
  const [stopping, setStopping] = useState(false);
  const [failed, setFailed] = useState(false);
  const stop = (): void => {
    setStopping(true);
    setFailed(false);
    cancelEmbeddingMigration()
      .then(onStopped)
      .catch((error: unknown) => {
        report("Embedding-model change could not be stopped.", error);
        // The button stays disabled after a successful stop until the run is gone; only a failed
        // stop gives it back, with the reason in words.
        setStopping(false);
        setFailed(true);
      });
  };
  return (
    <>
      <button type="button" className="lk-btn lk-btn-ghost" disabled={stopping} onClick={stop}>
        {stopping ? t("localKnowledge.migration.stopping") : t("localKnowledge.migration.stop")}
      </button>
      {note === undefined ? null : <p className={styles.cmpMigrationNote}>{note}</p>}
      {failed ? (
        <p role="alert" className={styles.cmpMigrationError}>
          {t("localKnowledge.migration.stopFailed")}
        </p>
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
    ? t("localKnowledge.migration.stopNote", modelValues(status))
    : t("localKnowledge.migration.stopNoteUnconfigured");
}

function bannerAction(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
  t: I18nTranslate,
): string {
  if (failedPodCount(status) > 0) return t("localKnowledge.migration.retry");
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
  return (
    <div className={styles.cmpMigrationActions}>
      {status.running ? (
        <StopButton note={stopNote(status, mode, t)} onStopped={onReload} />
      ) : (
        <button type="button" className="lk-btn lk-btn-primary" onClick={onChoose}>
          {bannerAction(status, mode, t)}
        </button>
      )}
    </div>
  );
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
  const headingId = useId();
  const progressId = useId();
  return (
    <section
      className={styles.cmpMigrationBanner}
      data-tone={failedPodCount(status) > 0 ? "danger" : "warn"}
      aria-labelledby={headingId}
    >
      <h2 id={headingId} ref={headingRef} className={styles.cmpMigrationTitle} tabIndex={-1}>
        {t("localKnowledge.migration.title")}
      </h2>
      <p className={styles.cmpMigrationText}>{bannerText(status, mode, t)}</p>
      <p role="status" className="visually-hidden">
        {progressSummary(status, t)}
      </p>
      {hasPodResults(status) ? (
        <>
          <h3 id={progressId} className="visually-hidden">
            {t("localKnowledge.migration.progress")}
          </h3>
          <ProgressList
            pods={status.pods}
            mode={mode}
            to={status.active?.modelId ?? status.target?.modelId ?? ""}
            headingId={progressId}
          />
        </>
      ) : null}
      <BannerActions status={status} mode={mode} onChoose={onChoose} onReload={onReload} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Dialog: confirm, then choose per pod
// ---------------------------------------------------------------------------

function ConfirmStep({
  status,
  titleId,
}: {
  readonly status: EmbeddingMigrationStatusResponse;
  readonly titleId: string;
}): ReactNode {
  const t = useTranslate();
  const documentCount = status.pods.reduce((sum, pod) => sum + pod.documentCount, 0);
  return (
    <>
      <h2 id={titleId} className="mc-dialog-title" tabIndex={-1}>
        {t("localKnowledge.migration.confirm.title")}
      </h2>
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

function PodChoiceList({
  pods,
  options,
  choices,
  onChoices,
}: {
  readonly pods: readonly EmbeddingMigrationPodStatus[];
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
          legend={t("localKnowledge.migration.choose.pod", {
            name: pod.displayName,
            documentCount: pod.documentCount.toString(),
          })}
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
  mode,
  titleId,
  choices,
  onChoices,
  children,
}: {
  readonly pods: readonly EmbeddingMigrationPodStatus[];
  readonly mode: Mode;
  readonly titleId: string;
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
      <h2 id={titleId} className="mc-dialog-title" tabIndex={-1}>
        {t("localKnowledge.migration.choose.title")}
      </h2>
      <ChoiceGroup
        legend={t("localKnowledge.migration.choose.all")}
        options={options}
        value={allChoice(pods, choices)}
        onChange={setAll}
      />
      <PodChoiceList pods={pods} options={options} choices={choices} onChoices={onChoices} />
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
  readonly targetModelId: string;
  readonly mode: Mode;
  readonly initialStep: Step;
  readonly onCancel: () => void;
  readonly onRefresh: () => void;
  readonly onStarted: (status: EmbeddingMigrationStatusResponse) => void;
}

// The request covers every pod: the decided pods with their choice, and in a repair every pod that
// is already on the current model as "leave", which keeps it exactly as it is.
function requestedChoices(
  status: EmbeddingMigrationStatusResponse,
  mode: Mode,
  choices: Choices,
): { readonly capsuleId: string; readonly choice: EmbeddingMigrationRequestChoice }[] {
  return status.pods.flatMap((pod) => {
    const choice =
      choices[pod.capsuleId] ??
      (mode === "repair" && pod.reindexRequired !== true ? "leave" : undefined);
    return choice === undefined ? [] : [{ capsuleId: pod.capsuleId, choice }];
  });
}

function useStartMigration(
  props: Pick<DialogProps, "status" | "targetModelId" | "mode" | "onStarted" | "onRefresh">,
  choices: Choices,
): { readonly starting: boolean; readonly error: string | null; readonly start: () => void } {
  const t = useTranslate();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Guards a second click that lands before the disabled state renders.
  const inFlight = useRef(false);
  const start = (): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setStarting(true);
    setError(null);
    startEmbeddingMigration(
      props.targetModelId,
      requestedChoices(props.status, props.mode, choices),
    )
      .then(props.onStarted)
      .catch((cause: unknown) => {
        report("Embedding-model change could not be started.", cause);
        setError(formatError(cause, t));
        // The pod list may have changed since the dialog opened (a pod created or deleted, a run
        // started elsewhere): refresh it so the next attempt decides for the pods that exist now.
        props.onRefresh();
      })
      .finally(() => {
        inFlight.current = false;
        setStarting(false);
      });
  };
  return { starting, error, start };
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
    <button
      type="button"
      className={`lk-btn ${deleteCount > 0 ? "lk-btn-danger" : "lk-btn-primary"}`}
      disabled={!enabled || starting}
      aria-describedby={enabled ? undefined : hintId}
      onClick={onStart}
    >
      {starting ? t("localKnowledge.migration.choose.starting") : label}
    </button>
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
      <button
        ref={props.cancelRef}
        type="button"
        className="lk-btn lk-btn-ghost"
        disabled={props.starting}
        onClick={props.onCancel}
      >
        {t("common.cancel")}
      </button>
      {props.step === "choose" && props.canGoBack ? (
        <button
          type="button"
          className="lk-btn lk-btn-ghost"
          disabled={props.starting}
          onClick={props.onBack}
        >
          {t("localKnowledge.migration.back")}
        </button>
      ) : null}
      {props.step === "confirm" ? (
        <button type="button" className="lk-btn lk-btn-primary" onClick={props.onContinue}>
          {t("common.continue")}
        </button>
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

function useEscape(dialogRef: RefObject<HTMLDialogElement | null>, onCancel: () => void): void {
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onCancel();
    };
    dialog.addEventListener("keydown", onKeyDown);
    return (): void => {
      dialog.removeEventListener("keydown", onKeyDown);
    };
  }, [dialogRef, onCancel]);
}

// Moves focus to the step's title whenever the step changes, so the new question is announced and
// focus never stays on a button that just turned disabled.
function useStepFocus(
  dialogRef: RefObject<HTMLDialogElement | null>,
  titleId: string,
  step: Step,
): void {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    dialogRef.current?.querySelector<HTMLElement>(`[id="${titleId}"]`)?.focus();
  }, [dialogRef, titleId, step]);
}

function useDialogFocus(
  dialogRef: RefObject<HTMLDialogElement | null>,
  cancelRef: RefObject<HTMLButtonElement | null>,
  onCancel: () => void,
): void {
  useDialogTabTrap(dialogRef);
  // The dialog is the focus scope: focus a person already moved into it (a step title) stays there.
  useModalInteractionLock({ initialFocusRef: cancelRef, modalFocusScopeRef: dialogRef });
  useEscape(dialogRef, onCancel);
}

// A retry starts from the choices of the run that settled: a failed or finished pod keeps
// "re-index", a pod left as it is keeps "leave". A repair starts with "re-index" for every pod
// that does not answer, so re-indexing them is one click on Start; deleting is never preselected.
// The person can still change any of them.
function initialChoices(pods: readonly EmbeddingMigrationPodStatus[], mode: Mode): Choices {
  return Object.fromEntries(
    pods.flatMap((pod) => {
      if (pod.choice !== undefined) return [[pod.capsuleId, pod.choice]];
      return mode === "repair" && pod.reindexRequired === true ? [[pod.capsuleId, "reindex"]] : [];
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
    <p role="alert" className={styles.cmpMigrationError}>
      {error}
    </p>
  );
}

// While the start is in flight, the dialog cannot be dismissed: the change (and any deletion) goes
// ahead on the server, and closing would read as if it had been cancelled.
function useGuardedCancel(starting: boolean, onCancel: () => void): () => void {
  return useCallback((): void => {
    if (!starting) onCancel();
  }, [starting, onCancel]);
}

function DialogFrame({
  dialogRef,
  titleId,
  starting,
  children,
}: {
  readonly dialogRef: RefObject<HTMLDialogElement | null>;
  readonly titleId: string;
  readonly starting: boolean;
  readonly children: ReactNode;
}): ReactNode {
  return createPortal(
    <div className="mc-dialog-backdrop">
      <dialog
        ref={dialogRef}
        className={`mc-dialog ${styles.cmpMigrationDialog}`}
        open
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={starting}
        tabIndex={-1}
        style={NATIVE_DIALOG_STYLE}
      >
        {children}
      </dialog>
    </div>,
    document.body,
  );
}

function MigrationDialog(props: DialogProps): ReactNode {
  const { status, mode, initialStep } = props;
  const [titleId, hintId] = [useId(), useId()];
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [step, setStep] = useState<Step>(initialStep);
  const pods = podsToDecide(status, mode);
  const { choices, setChoices, toDelete, acknowledged, acknowledge, startEnabled } =
    useDialogChoices(pods, mode);
  const { starting, error, start } = useStartMigration(props, choices);
  const cancel = useGuardedCancel(starting, props.onCancel);
  useDialogFocus(dialogRef, cancelRef, cancel);
  useStepFocus(dialogRef, titleId, step);
  return (
    <DialogFrame dialogRef={dialogRef} titleId={titleId} starting={starting}>
      {step === "confirm" ? (
        <ConfirmStep status={status} titleId={titleId} />
      ) : (
        <ChooseStep
          pods={pods}
          mode={mode}
          titleId={titleId}
          choices={choices}
          onChoices={setChoices}
        >
          <DeleteAcknowledgement
            names={toDelete.names}
            acknowledged={acknowledged}
            onAcknowledged={acknowledge}
          />
          <StartHint id={hintId} open={undecidedCount(pods, choices)} needsAck={!startEnabled} />
        </ChooseStep>
      )}
      <DialogError error={error} />
      <DialogActions
        step={step}
        canGoBack={initialStep === "confirm"}
        startEnabled={startEnabled}
        starting={starting}
        deleteCount={toDelete.names.length}
        hintId={hintId}
        cancelRef={cancelRef}
        onCancel={cancel}
        onBack={() => setStep("confirm")}
        onContinue={() => setStep("choose")}
        onStart={start}
      />
    </DialogFrame>
  );
}

// ---------------------------------------------------------------------------
// Panel — root export
// ---------------------------------------------------------------------------

interface OpenDialog {
  readonly step: Step;
  readonly target: string;
}

// The choices and a deletion acknowledgement belong to the model the person confirmed. When a
// refreshed status names another one, the dialog starts over at `restartStep` for the new model.
function useMigrationDialog(
  target: string | undefined,
  restartStep: Step,
): {
  readonly dialog: OpenDialog | null;
  readonly open: (step: Step) => void;
  readonly close: () => void;
} {
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  if (dialog !== null && target !== undefined && dialog.target !== target) {
    setDialog({ step: restartStep, target });
  }
  return {
    dialog,
    open: (step) => setDialog({ step, target: target ?? "" }),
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
  return { first: failedPodCount(status) === 0 ? "confirm" : "choose", restart: "confirm" };
}

export function EmbeddingMigrationPanel({
  onPodsChanged,
}: {
  readonly onPodsChanged: () => void;
}): ReactNode {
  const { status, reload, replace } = useMigrationStatus(onPodsChanged);
  const bannerRef = useRef<HTMLHeadingElement>(null);
  const mode = status === undefined ? undefined : modeOf(status);
  const steps = dialogSteps(status, mode);
  const { dialog, open, close } = useMigrationDialog(
    status === undefined ? undefined : (status.target?.modelId ?? ""),
    steps.restart,
  );
  // A status that cannot be read shows nothing here: the failure is reported as a diagnostic, and
  // each pod's own row still states whether its index matches the model in use.
  if (status === undefined || mode === undefined) return null;
  return (
    <>
      <MigrationBanner
        status={status}
        mode={mode}
        headingRef={bannerRef}
        onChoose={() => {
          // The dialog decides for the pods that exist now, not for the list the banner loaded.
          reload();
          open(steps.first);
        }}
        onReload={reload}
      />
      {dialog !== null && !status.running ? (
        <MigrationDialog
          key={dialog.target}
          status={status}
          targetModelId={dialog.target}
          mode={mode}
          initialStep={dialog.step}
          onCancel={close}
          onRefresh={reload}
          onStarted={(next) => {
            close();
            replace(next);
            onPodsChanged();
            // The button that opened the dialog is gone while the change runs: focus its banner.
            queueMicrotask(() => bannerRef.current?.focus());
          }}
        />
      ) : null}
    </>
  );
}
