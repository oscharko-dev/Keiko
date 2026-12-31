"use client";

// Settings → Models: connection, model roles and the model list, in that order
// (design-system/settings-models.html). The panel owns the data and the readiness ledger
// (SettingsPanel.tsx); this view renders it with one row shape, one button size and the one
// severity mapping (design-system/messages.html#mapping): red only when a check ran and failed.

import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type { GatewayVerificationState } from "@oscharko-dev/keiko-contracts";
import { isInconclusiveReadinessProbe } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  gatewayVerificationContradictsReadiness,
  gatewayVerificationFromProbeOutcome,
  UNVERIFIED_GATEWAY,
} from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import { applyGatewayVerifiedCapabilities, type VerifiedGatewayCapabilityFields } from "@/lib/api";
import { copyTextToClipboard } from "@/lib/clipboard";
import { formatClockTime, formatMediumDateTime } from "@/lib/format";
import { useLocale, useTranslate as useGlobalTranslate } from "@/lib/i18n";
import type {
  GatewayReadinessProbeResult,
  GatewayReadinessReport,
  ModelCapability,
  SafeGatewayConfig,
} from "@/lib/types";
import {
  describeVoiceProviderAvailability,
  isConfiguredVoiceProvider,
  isConversationEligibleModel,
} from "@/lib/types";
import { Icons } from "../../Icons";
import { PodGlyphs } from "@/app/local-knowledge/pod-glyphs";
import { InlineMessage } from "../shared/InlineMessage";
import { SetupHint } from "../../SetupHint";
import { useDialogTabTrap } from "../../hooks/useDialogTabTrap";
import { ActionsMenu, type ActionsMenuItem } from "../shared/ActionsMenu";
import { Button } from "../shared/Button";
import { StatusLabel, type StatusTone } from "../shared/StatusLabel";
import { requestGatewaySetup } from "../shared/gatewaySetupBus";
import editorStyles from "./EditorSettingsPanel.module.css";
import styles from "./ModelSettings.module.css";
import { RerankerControl, SearchModelControl, useRoleSettings } from "./ModelRoleControls";
import {
  chatReadinessFailed,
  chatReadinessInconclusive,
  chatReadinessPassed,
  firstActionableProbeMessage,
  formatGatewayReadinessReport,
  isDeactivationFailed,
  isDeactivationPending,
  readinessErrorMessage,
  readinessResult,
  toolCallingNote,
  toolCallingOutcomeOf,
  voiceSetupIssue,
  type ReadinessRunState,
} from "./modelReadiness";
import { useSettingsTranslate as useTranslate, type I18nTranslate } from "./settings-i18n";
import { LevelGlyph } from "@/app/local-knowledge/level-glyph";

const { alert: AlertGlyph } = PodGlyphs;

type ObservableCapabilityField = keyof VerifiedGatewayCapabilityFields;

interface CapabilityDisagreement {
  readonly field: ObservableCapabilityField;
  readonly configured: boolean | number;
  readonly observed: boolean | number;
}

const BOOLEAN_CAPABILITY_PROBES = [
  ["streaming", "streaming"],
  ["toolCalling", "tool_calling"],
  ["structuredOutput", "json_schema"],
  ["supportsImageInput", "image_input"],
  ["supportsDocumentInput", "document_input"],
] as const satisfies readonly (readonly [
  Exclude<ObservableCapabilityField, "contextWindow">,
  string,
])[];

function observedProbeValue(
  report: GatewayReadinessReport,
  probeName: string,
): boolean | undefined {
  const probe = report.probes.find((candidate) => candidate.name === probeName);
  if (probe?.status === "passed") return true;
  return probe?.capabilityObservation;
}

function capabilityDisagreements(
  model: ModelCapability,
  report: GatewayReadinessReport,
): readonly CapabilityDisagreement[] {
  const disagreements: CapabilityDisagreement[] = [];
  for (const [field, probe] of BOOLEAN_CAPABILITY_PROBES) {
    const observed = observedProbeValue(report, probe);
    const configured = model[field];
    if (observed !== undefined && configured !== observed) {
      disagreements.push({ field, configured, observed });
    }
  }
  // The long-context probe proves a lower bound: offer it only when it RAISES the stored window.
  // A gateway that declares no token limits leaves the 4,096 setup placeholder in place, and the
  // Coding Workbench refuses any model under 32,000 (customer report on 1.1.0).
  const testedContextTokens = report.verifiedCapabilities.testedContextTokens;
  if (testedContextTokens !== undefined && testedContextTokens > model.contextWindow) {
    disagreements.push({
      field: "contextWindow",
      configured: model.contextWindow,
      observed: testedContextTokens,
    });
  }
  return disagreements;
}

function capabilityFieldLabel(field: ObservableCapabilityField, t: I18nTranslate): string {
  if (field === "contextWindow") return t("settings.models.capabilityContextWindow");
  if (field === "toolCalling") return t("settings.models.capabilityTools");
  if (field === "structuredOutput") return t("settings.models.capabilityJson");
  if (field === "supportsImageInput") return t("settings.models.capabilityImage");
  if (field === "supportsDocumentInput") return t("settings.models.capabilityPdf");
  return t("settings.models.capabilityStreaming");
}

// Numbers follow the UI language, never the host's default locale (#4068: a de-DE Windows host
// rendered "4.096" inside English copy).
function displayCapabilityValue(value: boolean | number, t: I18nTranslate, locale: string): string {
  if (typeof value === "number") return new Intl.NumberFormat(locale).format(value);
  return value ? t("settings.models.yes") : t("settings.models.no");
}

function CapabilityApplyConfirmDialog({
  onAccept,
  onDecline,
}: {
  readonly onAccept: () => void;
  readonly onDecline: () => void;
}): ReactNode {
  const t = useTranslate();
  const dialogRef = useRef<HTMLDivElement>(null);
  const decline = useEffectEvent(onDecline);
  useDialogTabTrap(dialogRef);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") decline();
    };
    document.addEventListener("keydown", onKeyDown);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener?.isConnected === true) opener.focus();
    };
  }, []);
  return (
    <div className={editorStyles.confirmBackdrop}>
      <div
        ref={dialogRef}
        className={editorStyles.confirmDialog}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="capability-apply-confirm-title"
        aria-describedby="capability-apply-confirm-body"
        tabIndex={-1}
      >
        <h4 className={editorStyles.confirmTitle} id="capability-apply-confirm-title">
          {t("settings.models.applyVerifiedConfirmTitle")}
        </h4>
        <p className={editorStyles.confirmBody} id="capability-apply-confirm-body">
          {t("settings.models.applyVerifiedConfirm")}
        </p>
        <div className={editorStyles.confirmActions}>
          <Button onClick={onDecline}>{t("settings.models.applyVerifiedDecline")}</Button>
          <Button variant="primary" onClick={onAccept}>
            {t("settings.models.applyVerifiedAccept")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function useApplyVerifiedCapabilities(
  model: ModelCapability,
  disagreements: readonly CapabilityDisagreement[],
  observedGeneration: number,
  onApplied: (model: ModelCapability, observedGeneration: number) => void,
): {
  readonly applying: boolean;
  readonly applyError: string | undefined;
  readonly apply: () => Promise<void>;
} {
  const t = useTranslate();
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | undefined>();
  const apply = async (): Promise<void> => {
    setApplying(true);
    setApplyError(undefined);
    try {
      const fields = Object.fromEntries(
        disagreements.map(({ field, observed }) => [field, observed]),
      ) as VerifiedGatewayCapabilityFields;
      const response = await applyGatewayVerifiedCapabilities(model.id, fields);
      onApplied(response.model, observedGeneration);
    } catch (error) {
      setApplyError(readinessErrorMessage(error, t));
    } finally {
      setApplying(false);
    }
  };
  return { applying, applyError, apply };
}

function DisagreementLines({
  disagreements,
}: {
  readonly disagreements: readonly CapabilityDisagreement[];
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  return disagreements.map(({ field, configured, observed }) => (
    <div className={styles.cmpModelNoteLine} key={field}>
      {t("settings.models.capabilityDifference", {
        field: capabilityFieldLabel(field, t),
        configured: displayCapabilityValue(configured, t, locale),
        observed: displayCapabilityValue(observed, t, locale),
      })}
    </div>
  ));
}

function CapabilityDisagreementActions({
  model,
  report,
  observedGeneration,
  onApplied,
}: {
  readonly model: ModelCapability;
  readonly report: GatewayReadinessReport;
  readonly observedGeneration: number;
  readonly onApplied: (model: ModelCapability, observedGeneration: number) => void;
}): ReactNode {
  const t = useTranslate();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const disagreements = capabilityDisagreements(model, report);
  const { applying, applyError, apply } = useApplyVerifiedCapabilities(
    model,
    disagreements,
    observedGeneration,
    onApplied,
  );
  if (disagreements.length === 0) return null;
  return (
    <div className={styles.cmpModelNote} data-testid="capability-disagreements">
      <div>{t("settings.models.capabilityDisagreement")}</div>
      <DisagreementLines disagreements={disagreements} />
      <div>
        <Button size="sm" disabled={applying} onClick={() => setConfirmOpen(true)}>
          {applying
            ? t("settings.models.applyingVerified")
            : t("settings.models.applyVerifiedValues")}
        </Button>
      </div>
      {applyError === undefined ? null : (
        <div role="alert">
          {t("settings.models.applyVerifiedFailed")} {applyError}
        </div>
      )}
      {confirmOpen ? (
        <CapabilityApplyConfirmDialog
          onAccept={() => {
            setConfirmOpen(false);
            void apply();
          }}
          onDecline={() => setConfirmOpen(false)}
        />
      ) : null}
    </div>
  );
}

// What Keiko learned about this deployment (#4351), shown so an operator can see it.
function ReasoningOnToolTurnsNote({ model }: { readonly model: ModelCapability }): ReactNode {
  const t = useTranslate();
  if (model.reasoningOnToolTurns !== "detected") return null;
  return (
    <div className={styles.cmpModelRowNote}>
      {t("settings.models.reasoningOnToolTurnsDetected")}
    </div>
  );
}

// The first probe issue and, for a model admitted with a limit, the closed tool-calling note.
function ReadinessNotes({ report }: { readonly report: GatewayReadinessReport }): ReactNode {
  const t = useTranslate();
  const warning = firstActionableProbeMessage(report);
  const toolNote = toolCallingNote(report, t);
  const outcome = toolCallingOutcomeOf(report);
  return (
    <>
      {warning === undefined ? null : <div className={styles.cmpModelNote}>{warning}</div>}
      {toolNote === undefined ? null : (
        <div
          className={outcome === "called-unforced" ? styles.cmpModelNoteLine : styles.cmpModelNote}
        >
          {toolNote}
        </div>
      )}
    </>
  );
}

/**
 * A deactivation that failed or could not be recorded says nothing about the gateway, and a check
 * that did not finish (timeout, unreachable, busy) is no verdict: neither may paint the gateway red.
 */
function saysNothingAboutGateway(run: ReadinessRunState): boolean {
  const result = readinessResult(run);
  return (
    isDeactivationPending(result) || isDeactivationFailed(result) || chatReadinessInconclusive(run)
  );
}

const FAILED_VERIFICATION: GatewayVerificationState = "failed";
const PARTIAL_VERIFICATION: GatewayVerificationState = "partial";
const VERIFIED_GATEWAY: GatewayVerificationState = "verified";

/**
 * F-01: the gateway summary is the panel's own verdict, and "connected" used to mean nothing more
 * than "a config file parsed". The readiness runs this panel already performs are the only live
 * evidence about the gateway, so the summary is derived from them: a probe that failed (or a run
 * whose transport threw) demotes the summary, a passing one promotes it, and a gateway nobody has
 * checked reads as unverified. The worst outcome across the checked models wins — one reachable
 * model does not make a gateway whose other model just failed a healthy one.
 */
function gatewayVerificationFromRuns(
  runs: Record<string, ReadinessRunState>,
  models: readonly ModelCapability[],
): GatewayVerificationState {
  let best = gatewayVerificationFromServerObservations(models, runs);
  for (const run of Object.values(runs)) {
    const result = readinessResult(run);
    if (saysNothingAboutGateway(run)) continue;
    if (result?.status === "error") return FAILED_VERIFICATION;
    if (result?.status !== "done") continue;
    const state = gatewayVerificationFromProbeOutcome(result.report.overallStatus);
    if (best === UNVERIFIED_GATEWAY) {
      best = state;
    } else if (state !== UNVERIFIED_GATEWAY) {
      best = worseGatewayVerification(best, state);
    }
  }
  return best;
}

function worseGatewayVerification(
  left: GatewayVerificationState,
  right: GatewayVerificationState,
): GatewayVerificationState {
  const severity: Readonly<Record<GatewayVerificationState, number>> = {
    verified: 0,
    unverified: 1,
    partial: 2,
    failed: 3,
  };
  return severity[left] >= severity[right] ? left : right;
}

function gatewayVerificationFromServerObservations(
  models: readonly ModelCapability[],
  runs: Record<string, ReadinessRunState>,
): GatewayVerificationState {
  let observed: GatewayVerificationState = UNVERIFIED_GATEWAY;
  for (const model of models) {
    const localResult = readinessResult(runs[model.id]);
    // A deactivation that failed says nothing about the gateway: the server's observation stands.
    const checkedHere = localResult !== undefined && !isDeactivationFailed(localResult);
    if (!isConversationEligibleModel(model) || checkedHere) continue;
    if (model.conversationReady === false) return FAILED_VERIFICATION;
    if (model.conversationReady === true) observed = VERIFIED_GATEWAY;
  }
  return observed;
}

function computeGatewayStatusLabel(
  gatewayConfigured: boolean,
  hasDiscoveredModels: boolean,
  verification: GatewayVerificationState,
  t: I18nTranslate,
): string {
  if (!gatewayConfigured) return t("settings.models.setupRequired");
  if (gatewayVerificationContradictsReadiness(verification)) {
    return t("settings.models.probeFailed");
  }
  // A gateway with no discovered models keeps saying so: there is nothing for a probe to confirm,
  // and "configured" already withholds the connection claim (uiux-fix C286's distinction).
  if (!hasDiscoveredModels) return t("settings.models.configured");
  // "connected" is a claim about reaching the gateway, so only a passing probe earns it.
  if (verification === UNVERIFIED_GATEWAY) return t("settings.models.configured");
  return t("settings.models.connected");
}

// uiux-fix C286: with models discovered but zero conversation-eligible ones
// (e.g. embedding/OCR-only gateways) the detail must not claim chat works.
function computeGatewayStatusDetail(
  gatewayConfigured: boolean,
  hasDiscoveredModels: boolean,
  chatCount: number,
  verification: GatewayVerificationState,
  t: I18nTranslate,
): string {
  if (!gatewayConfigured) return t("settings.models.detailSetup");
  if (!hasDiscoveredModels) return t("settings.models.detailNoModels");
  if (chatCount === 0) return t("settings.models.detailNoChat");
  if (gatewayVerificationContradictsReadiness(verification)) {
    return t("settings.models.detailProbeFailed");
  }
  if (verification === UNVERIFIED_GATEWAY) return t("settings.models.detailNotVerified");
  return t("settings.models.detailReady");
}

// ─── Status: one glyph and one word per row, from the one severity mapping ───────────────────────

interface RowStatus {
  readonly tone: StatusTone;
  readonly label: string;
}

function RowStatusLabel({
  status,
  testId,
  innerTestId,
}: {
  readonly status: RowStatus;
  readonly testId?: string | undefined;
  readonly innerTestId?: string | undefined;
}): ReactNode {
  return (
    <StatusLabel
      tone={status.tone}
      className={styles.cmpModelStatus}
      testId={testId}
      innerTestId={innerTestId}
    >
      {status.label}
    </StatusLabel>
  );
}

function gatewayStatus(
  gatewayConfigured: boolean,
  hasDiscoveredModels: boolean,
  verification: GatewayVerificationState,
  t: I18nTranslate,
): RowStatus {
  const label = computeGatewayStatusLabel(gatewayConfigured, hasDiscoveredModels, verification, t);
  if (gatewayVerificationContradictsReadiness(verification)) return { tone: "danger", label };
  if (verification === VERIFIED_GATEWAY || verification === PARTIAL_VERIFICATION) {
    return { tone: "ok", label };
  }
  return { tone: "neutral", label };
}

function chatModelStatus(
  model: ModelCapability,
  readiness: ReadinessRunState | undefined,
  t: I18nTranslate,
): RowStatus {
  // A known verdict stays on screen while a re-check runs; only a model without one says "Checking".
  // A check that did not finish (timeout, busy gateway) is not a failure, and a deactivation whose
  // record could not be written already took the model out of use: the details say what to retry.
  if (isDeactivationPending(readiness)) {
    return { tone: "neutral", label: t("settings.models.statusInactive") };
  }
  if (chatReadinessInconclusive(readiness)) {
    return { tone: "neutral", label: t("settings.models.statusInconclusive") };
  }
  if (chatReadinessFailed(readiness, model.conversationReady)) {
    return { tone: "danger", label: t("settings.models.statusCheckFailed") };
  }
  if (chatReadinessPassed(readiness, model.conversationReady)) {
    return { tone: "ok", label: t("settings.models.statusActive") };
  }
  if (readiness?.status === "running") {
    return { tone: "busy", label: t("settings.models.statusChecking") };
  }
  return { tone: "neutral", label: t("settings.models.statusInactive") };
}

function otherModelStatus(
  model: ModelCapability,
  embeddingModelId: string | undefined,
  t: I18nTranslate,
): RowStatus {
  if (model.kind === "embedding") {
    return model.id === embeddingModelId
      ? { tone: "ok", label: t("settings.models.statusInUse") }
      : { tone: "ok", label: t("settings.models.statusReady") };
  }
  if (isConfiguredVoiceProvider(model)) {
    return voiceSetupIssue(model) === undefined
      ? { tone: "ok", label: t("settings.models.statusReady") }
      : { tone: "neutral", label: t("settings.models.statusNeedsSetup") };
  }
  // Special-purpose models are simply there to be used; the capability line says what for.
  return { tone: "ok", label: t("settings.models.statusReady") };
}

// ─── Meta line: what the model can do, in words ──────────────────────────────────────────────────

function contextLabel(
  model: ModelCapability,
  t: I18nTranslate,
  locale: string,
): string | undefined {
  if (model.contextWindowAssumed === true || model.contextWindow <= 0) return undefined;
  const thousands = new Intl.NumberFormat(locale).format(Math.round(model.contextWindow / 1000));
  return t("settings.models.metaContext", { count: thousands });
}

// Only a refused check says a model cannot use tools; not checked must never read as cannot, and a
// passed check that lapsed is not a model nobody checked.
function toolsMissingKey(
  model: ModelCapability,
):
  | "settings.models.metaNoTools"
  | "settings.models.metaToolsUnchecked"
  | "settings.models.metaToolsRecheck" {
  const status = model.toolCallingVerification?.status;
  if (status === "unsupported") return "settings.models.metaNoTools";
  return status === "verified"
    ? "settings.models.metaToolsRecheck"
    : "settings.models.metaToolsUnchecked";
}

function chatMeta(model: ModelCapability, t: I18nTranslate, locale: string): string {
  const parts: string[] = [];
  if (model.toolCalling) parts.push(t("settings.models.metaTools"));
  if (model.structuredOutput) parts.push(t("settings.models.metaStructured"));
  if (model.supportsImageInput) parts.push(t("settings.models.metaImages"));
  if (model.supportsDocumentInput) parts.push(t("settings.models.metaPdfs"));
  const context = contextLabel(model, t, locale);
  if (context !== undefined) parts.push(context);
  if (!model.toolCalling) parts.push(t(toolsMissingKey(model)));
  return parts.join(" · ");
}

// Issue #1557 (AC4, ADR-0094 D5): what a configured voice provider offers, read only from enum and
// boolean fields, never a base URL, credential or provider voice id.
function voiceProviderAvailabilityLabel(model: ModelCapability, t: I18nTranslate): string {
  const availability = describeVoiceProviderAvailability(model);
  const capabilities: string[] = [];
  if (availability.speechToText) {
    capabilities.push(t("settings.models.voiceCapabilitySpeechToText"));
  }
  if (availability.speechOutput)
    capabilities.push(t("settings.models.voiceCapabilitySpeechOutput"));
  if (availability.realtimeVoice) {
    capabilities.push(t("settings.models.voiceCapabilityRealtimeDialogue"));
  }
  const capabilityText =
    capabilities.length > 0 ? capabilities.join(", ") : t("settings.models.voiceCapabilityVoice");
  const personaText =
    availability.personas.length > 0
      ? t("settings.models.voicePersonas", { personas: availability.personas.join(", ") })
      : "";
  return t("settings.models.voiceProviderAvailable", {
    capabilities: capabilityText,
    personas: personaText,
  });
}

function otherMeta(
  model: ModelCapability,
  embeddingModelId: string | undefined,
  t: I18nTranslate,
): string {
  if (model.kind === "embedding") {
    return model.id === embeddingModelId
      ? t("settings.models.metaEmbeddingRole")
      : t("settings.models.metaEmbeddingSpare");
  }
  if (isConfiguredVoiceProvider(model)) {
    const issue = voiceSetupIssue(model);
    return issue === undefined ? voiceProviderAvailabilityLabel(model, t) : t(issue);
  }
  if (model.kind === "ocr-vision") return t("settings.models.metaOcr");
  return t("settings.models.metaNotChat");
}

const MODEL_GLYPH: Readonly<Record<ModelCapability["kind"], (typeof Icons)[keyof typeof Icons]>> = {
  chat: Icons.llm,
  embedding: Icons.embedding,
  "ocr-vision": Icons.eye,
  voice: Icons.mic,
};

// ─── Check details ───────────────────────────────────────────────────────────────────────────────

const PROBE_LABEL_KEYS = {
  chat: "settings.models.probeChat",
  streaming: "settings.models.probeStreaming",
  tool_calling: "settings.models.probeTools",
  json_schema: "settings.models.probeJson",
  embedding: "settings.models.probeEmbedding",
  reranker: "settings.models.probeReranker",
  reasoning: "settings.models.probeReasoning",
  image_input: "settings.models.probeImage",
  document_input: "settings.models.probePdf",
  long_context: "settings.models.probeLongContext",
} as const satisfies Readonly<Record<GatewayReadinessProbeResult["name"], string>>;

function probeOutcome(probe: GatewayReadinessProbeResult, t: I18nTranslate): RowStatus {
  const label = t(PROBE_LABEL_KEYS[probe.name]);
  if (probe.status === "passed") return { tone: "ok", label };
  if (probe.status === "skipped") {
    return { tone: "neutral", label: t("settings.models.probeSkipped", { label }) };
  }
  if (probe.status === "unsupported") {
    return { tone: "neutral", label: t("settings.models.probeUnsupported", { label }) };
  }
  // Only the chat answer decides whether a model works; its real failure reads like the row does.
  // A missing extra (streaming, tools, …) stays a calm "not confirmed".
  const tone = probe.name === "chat" && !isInconclusiveReadinessProbe(probe) ? "danger" : "neutral";
  return { tone, label: t("settings.models.probeNotPassed", { label }) };
}

function CheckFooter({ report }: { readonly report: GatewayReadinessReport }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const at = report.checkedAt;
  const today = new Date(at).toDateString() === new Date().toDateString();
  const checked = today
    ? t("settings.models.checkedAt", { time: formatClockTime(at, locale, true) })
    : t("settings.models.checkedOn", { date: formatMediumDateTime(at, locale) });
  const parts = [checked];
  const tested = report.verifiedCapabilities.testedContextTokens;
  if (tested !== undefined) {
    parts.push(
      t("settings.models.checkContext", { count: new Intl.NumberFormat(locale).format(tested) }),
    );
  }
  return <div className={styles.cmpModelNoteLine}>{parts.join(" · ")}</div>;
}

function CheckDetails({
  model,
  report,
  observedGeneration,
  onCapabilityApplied,
}: {
  readonly model: ModelCapability;
  readonly report: GatewayReadinessReport;
  readonly observedGeneration: number;
  readonly onCapabilityApplied: (model: ModelCapability, observedGeneration: number) => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className={styles.cmpModelDetails} data-testid={`model-check-${model.id}`}>
      <ul className={styles.cmpModelChecks} aria-label={t("settings.models.verifiedCapabilities")}>
        {report.probes.map((probe) => (
          <li key={probe.name}>
            <RowStatusLabel status={probeOutcome(probe, t)} />
          </li>
        ))}
      </ul>
      <ReadinessNotes report={report} />
      <CapabilityDisagreementActions
        model={model}
        report={report}
        observedGeneration={observedGeneration}
        onApplied={onCapabilityApplied}
      />
      <CheckFooter report={report} />
    </div>
  );
}

function CheckProgress({ deep }: { readonly deep: boolean }): ReactNode {
  const t = useTranslate();
  return (
    <output className={styles.cmpModelDetails}>
      {t("settings.models.checkingReadiness", {
        mode: deep
          ? t("settings.models.readinessModeDeep")
          : t("settings.models.readinessModeBasic"),
      })}
    </output>
  );
}

function ReadinessDetails(props: {
  readonly model: ModelCapability;
  readonly readiness: ReadinessRunState | undefined;
  readonly observedGeneration: number;
  readonly onCapabilityApplied: (model: ModelCapability, observedGeneration: number) => void;
}): ReactNode {
  const { readiness } = props;
  const t = useTranslate();
  if (readiness === undefined || readiness.status === "idle") return null;
  if (readiness.status === "running") return <CheckProgress deep={readiness.deep} />;
  if (readiness.status === "error") {
    // A deactivation without a confirmed answer breaks nothing: it waits for another try.
    return isDeactivationFailed(readiness) ? (
      <div className={styles.cmpModelNotice}>
        <InlineMessage
          role="status"
          tone="warn"
          title={readiness.deactivationFailed?.title ?? readiness.message}
          body={readiness.message}
          icon={<AlertGlyph size={16} />}
        />
      </div>
    ) : (
      <div className={styles.cmpModelNotice}>
        <InlineMessage
          role="alert"
          tone="danger"
          title={t(
            isDeactivationPending(readiness)
              ? "settings.models.deactivateNotSaved"
              : "settings.models.checkNotRun",
          )}
          body={readiness.message}
          icon={<LevelGlyph level="danger" />}
        />
      </div>
    );
  }
  return <CheckDetails {...props} report={readiness.report} />;
}

// ─── Row actions: one button of one width, everything else in the row menu ──────────────────────

interface ChatRowHandlers {
  readonly onRunReadiness: (modelId: string, deep: boolean) => void;
  readonly onDeactivate: (modelId: string) => void;
}

function useReportCopy(): {
  readonly status: string;
  readonly failed: boolean;
  readonly copy: (report: GatewayReadinessReport) => void;
} {
  const t = useTranslate();
  const globalT = useGlobalTranslate();
  const [status, setStatus] = useState("");
  const [failed, setFailed] = useState(false);
  const copy = (report: GatewayReadinessReport): void => {
    setStatus("");
    copyTextToClipboard(formatGatewayReadinessReport(report, globalT)).then(
      () => {
        setFailed(false);
        setStatus(t("settings.models.reportCopied"));
      },
      () => {
        setFailed(true);
        setStatus(t("settings.models.reportCopyFailed"));
      },
    );
  };
  return { status, failed, copy };
}

function chatMenuItems(
  model: ModelCapability,
  readiness: ReadinessRunState | undefined,
  handlers: ChatRowHandlers,
  copyReport: (report: GatewayReadinessReport) => void,
  t: I18nTranslate,
): readonly ActionsMenuItem[] {
  const running = readiness?.status === "running";
  const items: ActionsMenuItem[] = [];
  if (!running) {
    items.push({
      key: "deep",
      label: t("settings.models.deepProbes"),
      description: t("settings.models.deepProbesHint"),
      onSelect: () => handlers.onRunReadiness(model.id, true),
    });
  }
  const result = readinessResult(readiness);
  if (result?.status === "done") {
    items.push({
      key: "copy",
      label: t("settings.models.copyReport"),
      onSelect: () => copyReport(result.report),
    });
  }
  const activated = !running && chatReadinessPassed(readiness, model.conversationReady);
  if (activated || isDeactivationPending(readiness)) {
    items.push({
      key: "deactivate",
      label: t("settings.models.deactivate"),
      description: t("settings.models.deactivateHint"),
      testId: `model-deactivate-${model.id}`,
      onSelect: () => handlers.onDeactivate(model.id),
    });
  }
  return items;
}

// One quiet action per row: Activate moves a model forward (accent), a failed model asks for a
// new check (default), a working model keeps "Check again" as a ghost so it does not compete.
function chatActionVariant(activated: boolean, failed: boolean): "accent" | "default" | "ghost" {
  if (failed) return "default";
  return activated ? "ghost" : "accent";
}

function ChatRowActions({
  model,
  readiness,
  handlers,
  copyReport,
}: {
  readonly model: ModelCapability;
  readonly readiness: ReadinessRunState | undefined;
  readonly handlers: ChatRowHandlers;
  readonly copyReport: (report: GatewayReadinessReport) => void;
}): ReactNode {
  const t = useTranslate();
  const running = readiness?.status === "running";
  const activated = chatReadinessPassed(readiness, model.conversationReady);
  const failed = chatReadinessFailed(readiness, model.conversationReady);
  const items = chatMenuItems(model, readiness, handlers, copyReport, t);
  return (
    <div className={styles.cmpModelActions}>
      <Button
        size="sm"
        aligned
        variant={chatActionVariant(activated, failed)}
        disabled={running}
        onClick={() => handlers.onRunReadiness(model.id, false)}
      >
        {activated || failed ? t("settings.models.runReadiness") : t("settings.models.activate")}
      </Button>
      <ActionsMenu
        label={t("settings.models.moreActions", { model: model.id })}
        items={items}
        disabled={items.length === 0}
        testId={`model-menu-${model.id}`}
      />
    </div>
  );
}

// ─── Rows ────────────────────────────────────────────────────────────────────────────────────────

interface ModelRowProps {
  readonly model: ModelCapability;
  readonly readiness: ReadinessRunState | undefined;
  readonly observedGeneration: number;
  readonly handlers: ChatRowHandlers;
  readonly onCapabilityApplied: (model: ModelCapability, observedGeneration: number) => void;
}

function RowFrame({
  busy,
  glyph: Glyph,
  name,
  meta,
  status,
  actions,
  testId,
  innerTestId,
  modelId,
  children,
}: {
  readonly glyph: (typeof Icons)[keyof typeof Icons];
  readonly name: string;
  readonly meta: string;
  readonly status: RowStatus;
  readonly busy?: boolean;
  readonly actions?: ReactNode;
  readonly testId?: string;
  readonly innerTestId?: string;
  /** Names the model a row stands for, so tools can find the row without reading its text. */
  readonly modelId?: string;
  readonly children?: ReactNode;
}): ReactNode {
  return (
    <li className={styles.cmpModelItem} data-model-row={modelId} aria-busy={busy}>
      <div className={styles.cmpModelRow}>
        <span className={styles.cmpModelGlyph} aria-hidden="true">
          <Glyph size={16} />
        </span>
        <div className={styles.cmpModelText}>
          <div className={styles.cmpModelName} data-row-name="">
            {name}
          </div>
          <div className={styles.cmpModelMeta}>{meta}</div>
        </div>
        <RowStatusLabel status={status} testId={testId} innerTestId={innerTestId} />
        {actions == null ? null : <div className={styles.cmpModelActions}>{actions}</div>}
      </div>
      {children}
    </li>
  );
}

function ChatModelRow(
  props: ModelRowProps & { readonly copyReport: (report: GatewayReadinessReport) => void },
): ReactNode {
  const { model, readiness, handlers } = props;
  const t = useTranslate();
  const locale = useLocale();
  return (
    <RowFrame
      busy={readiness?.status === "running"}
      glyph={Icons.llm}
      name={model.id}
      meta={chatMeta(model, t, locale)}
      status={chatModelStatus(model, readiness, t)}
      testId={`model-status-${model.id}`}
      modelId={model.id}
      innerTestId="conv-elig-ok"
      actions={
        <ChatRowActions
          model={model}
          readiness={readiness}
          handlers={handlers}
          copyReport={props.copyReport}
        />
      }
    >
      {chatModelStatus(model, readiness, t).tone === "danger" ? (
        <p className={styles.cmpModelRowNote}>{t("settings.models.statusFailedNote")}</p>
      ) : null}
      <ReasoningOnToolTurnsNote model={model} />
      <ReadinessDetails
        model={model}
        readiness={readiness}
        observedGeneration={props.observedGeneration}
        onCapabilityApplied={props.onCapabilityApplied}
      />
    </RowFrame>
  );
}

// Stable hooks for the status word of a non-chat row; they name the kind, not the colour.
function otherStatusTestId(model: ModelCapability): string {
  if (model.kind === "embedding") return "embedding-elig-ok";
  if (isConfiguredVoiceProvider(model)) {
    return voiceSetupIssue(model) === undefined ? "voice-elig-ok" : "voice-elig-setup";
  }
  return "conv-elig-no";
}

function OtherModelRow({
  model,
  embeddingModelId,
}: {
  readonly model: ModelCapability;
  readonly embeddingModelId: string | undefined;
}): ReactNode {
  const t = useTranslate();
  const voiceIssue = isConfiguredVoiceProvider(model) && voiceSetupIssue(model) !== undefined;
  return (
    <RowFrame
      glyph={MODEL_GLYPH[model.kind]}
      name={model.id}
      meta={otherMeta(model, embeddingModelId, t)}
      status={otherModelStatus(model, embeddingModelId, t)}
      testId={`model-status-${model.id}`}
      modelId={model.id}
      innerTestId={otherStatusTestId(model)}
      actions={
        voiceIssue ? (
          <Button size="sm" aligned onClick={requestGatewaySetup}>
            {t("settings.models.configureAudio")}
          </Button>
        ) : null
      }
    />
  );
}

// ─── Model list, grouped by kind ─────────────────────────────────────────────────────────────────

interface ModelGroups {
  readonly chat: readonly ModelCapability[];
  readonly embedding: readonly ModelCapability[];
  readonly other: readonly ModelCapability[];
}

function groupModels(models: readonly ModelCapability[]): ModelGroups {
  return {
    chat: models.filter((model) => isConversationEligibleModel(model)),
    embedding: models.filter(
      (model) => !isConversationEligibleModel(model) && model.kind === "embedding",
    ),
    other: models.filter(
      (model) => !isConversationEligibleModel(model) && model.kind !== "embedding",
    ),
  };
}

// A group is named by a heading over its own list, so its name is never counted as a model row.
function ModelGroup({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}): ReactNode {
  const headingId = useId();
  return (
    <div className={styles.cmpModelGroup}>
      <h4 className={styles.cmpModelGroupTitle} id={headingId}>
        {label}
      </h4>
      <ul className={styles.cmpModelRows} aria-labelledby={headingId}>
        {children}
      </ul>
    </div>
  );
}

interface ModelListProps extends Omit<ModelRowProps, "model" | "readiness"> {
  readonly models: readonly ModelCapability[];
  readonly readiness: Record<string, ReadinessRunState>;
  readonly embeddingModelId: string | undefined;
}

function ModelList(props: ModelListProps): ReactNode {
  const t = useTranslate();
  const groups = groupModels(props.models);
  const report = useReportCopy();
  return (
    <div className={styles.cmpModelList}>
      <output
        className="visually-hidden"
        role={report.failed ? "alert" : undefined}
        aria-live={report.failed ? undefined : "polite"}
      >
        {report.status}
      </output>
      {groups.chat.length > 0 ? (
        <ModelGroup label={t("settings.models.groupChat")}>
          {groups.chat.map((model) => (
            <ChatModelRow
              key={model.id}
              {...props}
              model={model}
              readiness={props.readiness[model.id]}
              copyReport={report.copy}
            />
          ))}
        </ModelGroup>
      ) : null}
      {groups.embedding.length > 0 ? (
        <ModelGroup label={t("settings.models.groupEmbedding")}>
          {groups.embedding.map((model) => (
            <OtherModelRow key={model.id} model={model} embeddingModelId={props.embeddingModelId} />
          ))}
        </ModelGroup>
      ) : null}
      {groups.other.length > 0 ? (
        <ModelGroup label={t("settings.models.groupOther")}>
          {groups.other.map((model) => (
            <OtherModelRow key={model.id} model={model} embeddingModelId={props.embeddingModelId} />
          ))}
        </ModelGroup>
      ) : null}
    </div>
  );
}

// ─── Sections ────────────────────────────────────────────────────────────────────────────────────

function SectionHead({
  id,
  title,
  description,
}: {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
}): ReactNode {
  return (
    <div className={styles.cmpSectionHead}>
      <div>
        <h3 className={styles.cmpSectionTitle} id={id}>
          {title}
        </h3>
        {description === undefined ? null : <p className={styles.cmpSectionText}>{description}</p>}
      </div>
    </div>
  );
}

// The gateway row speaks about the connection. When at least one model works, the gateway answered:
// it reads "Connected" and the failed model's own row carries the red, so one failure never paints
// the whole page red (severity mapping, design-system/messages.html#mapping). Only when no model
// works does the gateway itself read as failed.
function gatewayRowView(
  models: readonly ModelCapability[],
  readiness: Record<string, ReadinessRunState>,
  t: I18nTranslate,
): { readonly status: RowStatus; readonly detail: string } {
  const chatModels = models.filter(isConversationEligibleModel);
  const verification = gatewayVerificationFromRuns(readiness, models);
  const someModelWorks = chatModels.some((model) =>
    chatReadinessPassed(readiness[model.id], model.conversationReady),
  );
  if (gatewayVerificationContradictsReadiness(verification) && someModelWorks) {
    return {
      status: { tone: "ok", label: t("settings.models.connected") },
      detail: t("settings.models.detailSomeFailed"),
    };
  }
  return {
    status: gatewayStatus(true, models.length > 0, verification, t),
    detail: computeGatewayStatusDetail(true, models.length > 0, chatModels.length, verification, t),
  };
}

function ConnectionSection({
  models,
  readiness,
  onOpenSetup,
}: {
  readonly models: readonly ModelCapability[];
  readonly readiness: Record<string, ReadinessRunState>;
  readonly onOpenSetup: () => void;
}): ReactNode {
  const t = useTranslate();
  const headingId = useId();
  const { status, detail } = gatewayRowView(models, readiness, t);
  return (
    <section className={styles.cmpSection} aria-labelledby={headingId}>
      <SectionHead id={headingId} title={t("settings.models.sectionConnection")} />
      <ul className={styles.cmpModelList}>
        <RowFrame
          glyph={Icons.server}
          name={t("settings.models.gatewayTitle")}
          meta={
            models.length === 1
              ? t("settings.models.gatewayMetaOne")
              : t("settings.models.gatewayMeta", { count: models.length })
          }
          status={status}
          testId="gateway-status"
          actions={
            <Button size="sm" aligned onClick={onOpenSetup}>
              {t("settings.models.editConnection")}
            </Button>
          }
        >
          <p className={styles.cmpModelRowNote}>{detail}</p>
        </RowFrame>
      </ul>
    </section>
  );
}

function RoleRow({
  glyph: Glyph,
  name,
  meta,
  value,
  testId,
}: {
  readonly glyph: (typeof Icons)[keyof typeof Icons];
  readonly name: string;
  readonly meta: string;
  readonly value: ReactNode;
  readonly testId: string;
}): ReactNode {
  return (
    <li className={styles.cmpModelItem}>
      <div className={`${styles.cmpModelRow} ${styles.cmpRoleRow}`}>
        <span className={styles.cmpModelGlyph} aria-hidden="true">
          <Glyph size={16} />
        </span>
        <div className={styles.cmpModelText}>
          <div className={styles.cmpModelName} data-row-name="">
            {name}
          </div>
          <div className={styles.cmpModelMeta}>{meta}</div>
        </div>
        <div
          className={typeof value === "string" ? styles.cmpRoleValue : styles.cmpRoleControl}
          data-testid={testId}
        >
          {value}
        </div>
      </div>
    </li>
  );
}

type RoleSettings = ReturnType<typeof useRoleSettings>;

function ChatRoleRow({
  newChatModelId,
  known,
}: {
  readonly newChatModelId: string | undefined;
  readonly known: boolean;
}): ReactNode {
  const t = useTranslate();
  const value = known
    ? (newChatModelId ?? t("settings.models.roleChatValue"))
    : t("settings.models.roleUnknown");
  return (
    <RoleRow
      glyph={Icons.llm}
      name={t("settings.models.roleChat")}
      meta={t("settings.models.roleChatHint")}
      value={value}
      testId="model-role-chat"
    />
  );
}

function SearchRoleRow({
  settings,
  publish,
  embeddingModelId,
  known,
}: Pick<RoleSettings, "settings" | "publish"> & {
  readonly embeddingModelId: string | undefined;
  readonly known: boolean;
}): ReactNode {
  const t = useTranslate();
  const none = t(known ? "settings.models.roleNone" : "settings.models.roleUnknown");
  const current = known ? embeddingModelId : undefined;
  const value =
    settings === null || settings.embeddingModelIds.length === 0 ? (
      (current ?? none)
    ) : (
      <SearchModelControl settings={settings} onSaved={publish} />
    );
  return (
    <RoleRow
      glyph={Icons.embedding}
      name={t("settings.models.roleEmbedding")}
      meta={t("settings.models.roleEmbeddingHint")}
      value={value}
      testId="model-role-embedding"
    />
  );
}

function RerankerRoleRow({
  settings,
  publish,
  config,
  known,
}: Pick<RoleSettings, "settings" | "publish"> & {
  readonly config: SafeGatewayConfig | null;
  readonly known: boolean;
}): ReactNode {
  const t = useTranslate();
  const configured = known ? (config?.reranker?.modelId ?? null) : undefined;
  // Null: no reranker is chosen. Undefined: the settings could not be read.
  const rerankerModelId = settings === null ? configured : settings.rerankerModelId;
  const none = t(known ? "settings.models.roleOff" : "settings.models.roleUnknown");
  const meta =
    rerankerModelId === null
      ? t("settings.models.roleRerankerOffHint")
      : t("settings.models.roleRerankerHint");
  const value =
    settings === null ? (
      (rerankerModelId ?? none)
    ) : (
      <RerankerControl settings={settings} onSaved={publish} />
    );
  return (
    <RoleRow
      glyph={Icons.filter}
      name={t("settings.models.roleReranker")}
      meta={meta}
      value={value}
      testId="model-role-reranker"
    />
  );
}

// The retry button is disabled while the check runs and leaves when it succeeds. Once the check has
// ended, focus returns to it or goes to its section, unless the person has moved on meanwhile.
function useRetryFocus(
  failed: boolean,
  checking: boolean,
  retry: () => void,
): {
  readonly sectionRef: RefObject<HTMLElement | null>;
  readonly retryRef: RefObject<HTMLButtonElement | null>;
  readonly onRetry: () => void;
} {
  const sectionRef = useRef<HTMLElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const retried = useRef(false);
  const started = useRef(false);
  useEffect(() => {
    // Only the end of the retried check counts. A press can land before the effect of the failed
    // read has run, and that late run must not use up the press.
    if (checking) started.current = retried.current;
    if (checking || !started.current) return;
    started.current = false;
    retried.current = false;
    const { activeElement, body } = document;
    if (activeElement !== body && sectionRef.current?.contains(activeElement) !== true) return;
    (failed ? retryRef : sectionRef).current?.focus();
  }, [failed, checking]);
  return {
    sectionRef,
    retryRef,
    onRetry: (): void => {
      retried.current = true;
      retry();
    },
  };
}

function RolesLoadFailed({
  checking,
  retryRef,
  onRetry,
}: {
  readonly checking: boolean;
  readonly retryRef: RefObject<HTMLButtonElement | null>;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <InlineMessage
      role="status"
      tone="warn"
      title={t("settings.models.roleLoadFailed")}
      icon={<AlertGlyph size={16} />}
      actions={
        <Button ref={retryRef} size="sm" disabled={checking} onClick={onRetry}>
          {t("settings.models.retry")}
        </Button>
      }
    />
  );
}

function RolesSection({
  embeddingModelId,
  newChatModelId,
  modelError,
  config,
  configGeneration,
}: Pick<
  ModelsTabContentProps,
  "embeddingModelId" | "newChatModelId" | "modelError" | "config" | "configGeneration"
>): ReactNode {
  const t = useTranslate();
  const headingId = useId();
  const { settings, failed, checking, retry, publish } = useRoleSettings(configGeneration);
  const { sectionRef, retryRef, onRetry } = useRetryFocus(failed, checking, retry);
  // After a failed load nothing is claimed: neither the earlier model nor that there is none.
  const known = modelError === undefined && !failed;
  return (
    <section
      ref={sectionRef}
      className={styles.cmpSection}
      aria-labelledby={headingId}
      tabIndex={-1}
    >
      <SectionHead
        id={headingId}
        title={t("settings.models.sectionRoles")}
        description={t("settings.models.sectionRolesHint")}
      />
      <ul className={styles.cmpModelList}>
        <ChatRoleRow known={known} newChatModelId={newChatModelId} />
        <SearchRoleRow
          known={known}
          embeddingModelId={embeddingModelId}
          settings={settings}
          publish={publish}
        />
        <RerankerRoleRow known={known} config={config} settings={settings} publish={publish} />
      </ul>
      {failed ? (
        <RolesLoadFailed checking={checking} retryRef={retryRef} onRetry={onRetry} />
      ) : null}
    </section>
  );
}

// ─── The tab ─────────────────────────────────────────────────────────────────────────────────────

export interface ModelsTabContentProps {
  readonly gatewayConfigured: boolean;
  readonly models: readonly ModelCapability[];
  readonly embeddingModelId: string | undefined;
  readonly newChatModelId: string | undefined;
  readonly modelError: string | undefined;
  readonly loadingModels: boolean;
  readonly readiness: Record<string, ReadinessRunState>;
  readonly configGeneration: number;
  readonly config: SafeGatewayConfig | null;
  readonly onOpenSetup: () => void;
  readonly onRetry: () => void;
  readonly onRunReadiness: (modelId: string, deep: boolean) => void;
  readonly onDeactivate: (modelId: string) => void;
  readonly onCapabilityApplied: (model: ModelCapability, observedGeneration: number) => void;
}

const ErrorIcon = Icons.error;

function LoadError({
  message,
  onRetry,
}: {
  readonly message: string;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className={styles.cmpLoadError} role="alert">
      <ErrorIcon size={16} aria-hidden="true" />
      <span>{message}</span>
      <Button size="sm" onClick={onRetry}>
        {t("settings.models.retry")}
      </Button>
    </div>
  );
}

function ModelsSection(props: Omit<ModelsTabContentProps, "onRetry">): ReactNode {
  const t = useTranslate();
  const headingId = useId();
  const body =
    props.models.length === 0 ? (
      <output className={styles.cmpModelEmpty}>
        {props.loadingModels ? t("settings.models.loading") : t("settings.models.emptyConfigured")}
      </output>
    ) : (
      <ModelList
        models={props.models}
        readiness={props.readiness}
        observedGeneration={props.configGeneration}
        embeddingModelId={props.embeddingModelId}
        handlers={{ onRunReadiness: props.onRunReadiness, onDeactivate: props.onDeactivate }}
        onCapabilityApplied={props.onCapabilityApplied}
      />
    );
  return (
    <section className={styles.cmpSection} aria-labelledby={headingId}>
      <SectionHead
        id={headingId}
        title={t("settings.models.sectionModels")}
        description={t("settings.models.activationHint")}
      />
      {body}
    </section>
  );
}

// The server read no model record: its permissions let other accounts change it.
function ModelMemoryHint({ config }: Pick<ModelsTabContentProps, "config">): ReactNode {
  const t = useTranslate();
  if (config?.modelMemoryRefused !== true) return null;
  return (
    <SetupHint
      mark="model"
      flush
      title={t("settings.models.memoryRefused")}
      body={t("settings.models.memoryRefusedBody")}
      testId="models-memory-hint"
      actions={[]}
    />
  );
}

function CredentialHint({ config }: Pick<ModelsTabContentProps, "config">): ReactNode {
  const t = useTranslate();
  const missing = config?.modelsMissingCredentials;
  if (missing === undefined || missing.length === 0) return null;
  return (
    <SetupHint
      mark="model"
      flush
      title={t("settings.models.restoreKey", { models: missing.join(", ") })}
      body={t("settings.models.restoreKeyBody")}
      testId="models-credential-hint"
      actions={[]}
    />
  );
}

export function ModelsTabContent(props: ModelsTabContentProps): ReactNode {
  const t = useTranslate();
  const error =
    props.modelError === undefined ? null : (
      <LoadError message={props.modelError} onRetry={props.onRetry} />
    );
  // Until the first load answers, nothing is known: no setup hint for a gateway that may exist.
  if (!props.gatewayConfigured && props.loadingModels && props.modelError === undefined) {
    return (
      <div className={styles.cmpModelSettings}>
        <output className={styles.cmpModelEmpty}>{t("settings.models.loading")}</output>
      </div>
    );
  }
  if (!props.gatewayConfigured) {
    // A failed load says nothing about the stored connection: no invitation to set up a new one.
    if (error !== null) return <div className={styles.cmpModelSettings}>{error}</div>;
    return (
      <div className={styles.cmpModelSettings}>
        <SetupHint
          mark="model"
          flush
          title={t("settings.models.hintConnectTitle")}
          body={t("settings.models.hintConnectBody")}
          testId="models-connect-hint"
          actions={[
            {
              label: t("settings.models.connectGateway"),
              primary: true,
              onSelect: props.onOpenSetup,
            },
          ]}
        />
      </div>
    );
  }
  return (
    <div className={styles.cmpModelSettings}>
      {error}
      <CredentialHint config={props.config} />
      <ModelMemoryHint config={props.config} />
      <ConnectionSection
        models={props.models}
        readiness={props.readiness}
        onOpenSetup={props.onOpenSetup}
      />
      <RolesSection {...props} />
      <ModelsSection {...props} />
    </div>
  );
}
