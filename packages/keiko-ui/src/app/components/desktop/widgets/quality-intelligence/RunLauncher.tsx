"use client";

// Quality Intelligence run launcher (Issue #280, Epic #270).
// Source input (requirements text + policy profile) → start a run → live SSE progress → on
// completion notify the panel to refresh + select the new run. Accessible: labelled inputs,
// aria-live progress region, focus-visible controls, 24×24 min targets.

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent,
  type ReactNode,
} from "react";
import { isQualityIntelligenceJudgeEligible } from "@oscharko-dev/keiko-contracts/runtime/qualityIntelligence/bffWire";
import type {
  QualityIntelligenceModelRouting,
  QualityIntelligenceFigmaSnapshotSource,
  QualityIntelligenceImageSource,
  QualityIntelligenceInlineSource,
  QualityIntelligenceRunStreamMessage,
  QualityIntelligenceSkippedSource,
  QualityIntelligenceStartRunRequest,
  QualityIntelligenceModelPolicy,
  QualityIntelligenceModelPolicyResponse,
  QualityIntelligenceModelPreflightSummary,
  QualityIntelligenceRetentionPolicyId,
  ModelCapability,
} from "@oscharko-dev/keiko-contracts";
import { pickWithNativeDialog } from "@/lib/native-file-dialog";
import { useQiTranslate as useTranslate, type I18nTranslate } from "./qi-i18n";
import {
  knowledgePodGuidanceText,
  useLocalKnowledgeTranslate,
  type I18nTranslate as LocalKnowledgeTranslate,
} from "@/app/local-knowledge/local-knowledge-i18n";
import { useNativeFileDialogCapability } from "@/app/components/desktop/hooks/useNativeFileDialogCapability";
import { NumberControlStepper } from "@/app/components/desktop/NumberControlStepper";
import {
  fetchQiModelPolicy,
  cancelQiRun,
  preflightQiModelPolicy,
  saveQiModelPolicy,
  startQiRun,
} from "@/lib/quality-intelligence-api";
import {
  capsulesForKnowledgePodUi,
  capsuleSetsForKnowledgePodUi,
  fetchCapsules,
  fetchCapsuleSets,
  type CapsuleListEntry,
  type CapsuleSetListEntry,
  type KnowledgePodUiGuidance,
} from "@/lib/local-knowledge-api";
import { Icons } from "@/app/components/desktop/Icons";
import KeikoSelect from "../../KeikoSelect";
import { helpTarget } from "../../help/helpTarget";
import { NATIVE_BLOCK_STYLE } from "../../native-element-styles";
import { formatCodedError, formatError } from "./qiShared";
import { buildConnectedRunSources } from "./connectedSources";
import type { ConnectedRunSource } from "./connectedSources";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const ReviewIcon = Icons.review;
const FolderIcon = Icons.folder;
const FileIcon = Icons.file;
const LayersIcon = Icons.layers;

const PROFILES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "regression-default", label: "Regression (default)" },
  { id: "banking-default", label: "Banking" },
  { id: "insurance-default", label: "Insurance" },
];

type ManualSourceKind = "requirements" | "workspace" | "file" | "capsule" | "capsule-set";
type FetchCapsulesFn = typeof fetchCapsules;
type FetchCapsuleSetsFn = typeof fetchCapsuleSets;
type FetchQiModelPolicyFn = typeof fetchQiModelPolicy;
type SaveQiModelPolicyFn = typeof saveQiModelPolicy;
type PreflightQiModelPolicyFn = typeof preflightQiModelPolicy;
type CancelQiRunFn = typeof cancelQiRun;

type QiPreflightUiStatus = "working" | "checking" | "failed" | "unavailable" | "passed";
type QiJudgeAvailability = "available" | "no-compatible-model" | "preflight-unavailable";

const SOURCE_KIND_OPTIONS: ReadonlyArray<{ id: ManualSourceKind; label: string; hint: string }> = [
  { id: "requirements", label: "Requirements", hint: "Paste text" },
  { id: "workspace", label: "Folder", hint: "Browse local" },
  { id: "file", label: "File", hint: "Browse local" },
  { id: "capsule", label: "Knowledge Pod", hint: "Local Knowledge" },
  { id: "capsule-set", label: "Knowledge Pod Set", hint: "Local Knowledge" },
];

function SourceKindIcon({ kind }: { readonly kind: ManualSourceKind }): ReactNode {
  if (kind === "requirements") return <ReviewIcon size={15} />;
  if (kind === "workspace") return <FolderIcon size={15} />;
  if (kind === "file") return <FileIcon size={15} />;
  if (kind === "capsule-set") return <LayersIcon size={15} />;

  return (
    <svg aria-hidden="true" className="qi-source-kind-icon-svg" viewBox="0 0 24 24">
      <path d="M12 3.8 19 7.7v8.6L12 20.2 5 16.3V7.7z" />
    </svg>
  );
}

interface Progress {
  readonly phase: string;
  readonly stageName: string | null;
  readonly candidates: number;
  readonly findings: number;
  readonly atomCount: number | null;
  // Coverage notice (Epic #729): sources dropped past the 16-source cap, and sources skipped because
  // they ingested to nothing usable while the healthy sources still produced the run.
  readonly droppedSourceCount: number;
  readonly skippedSources: readonly QualityIntelligenceSkippedSource[];
}

const INITIAL_PROGRESS: Progress = {
  phase: "Starting…",
  stageName: null,
  candidates: 0,
  findings: 0,
  atomCount: null,
  droppedSourceCount: 0,
  skippedSources: [],
};

// Shown when a run finishes with a server-reported "failed" status (a `done` frame, distinct from a
// thrown `error` frame). Without this the launcher would clear the spinner and surface nothing.
const QI_RUN_FAILED_MESSAGE =
  "Der Lauf wurde nicht erfolgreich abgeschlossen. Passe die Quelle an und versuche es erneut.";
const QI_MODEL_SCHEMA_VIOLATION_MESSAGE =
  "Modellausgabe entsprach nicht dem erwarteten Testfall-Schema";
const QI_UNKNOWN_TECHNICAL_DETAIL_MESSAGE =
  "Technische Fehlerdetails wurden nicht in die Nutzeransicht übernommen";

// Shown on a SUCCEEDED-but-degraded run: persisted model-stage failure evidence qualifies the
// result. The user must be told the output is not fully model-backed so it is never mistaken for an
// authoritative model result (regulated-delivery audit).
function degradedMessageFromReason(reasonSummary: string | null | undefined): string {
  const generationBase =
    "Die Modellgenerierung ist fehlgeschlagen — Keiko hat deterministische Baseline-Testfälle aus der " +
    "Evidenz erstellt. Diese sind nicht modellgestützt; prüfe das Modell-Gateway und starte den Lauf für " +
    "modellgestützte Testfälle erneut.";
  const stageBase =
    "Mindestens eine Modellphase wurde eingeschränkt abgeschlossen. Das Ergebnis ist nicht vollständig " +
    "modellgestützt; prüfe das Modell-Gateway und die Run-Evidenz, bevor du es verwendest.";
  if (reasonSummary === undefined || reasonSummary === null || reasonSummary.trim().length === 0) {
    return stageBase;
  }
  if (reasonSummary === "qi-error: UnparseableModelOutputError") {
    return `${generationBase} (Modellausgabe nicht als JSON parsebar)`;
  }
  if (reasonSummary === "qi-error: QI_PROMPT_TOO_LARGE") {
    return `${generationBase} (Quellkontext für das Modell zu groß)`;
  }
  if (reasonSummary === "qi-error: QI_MODEL_SCHEMA_VIOLATION") {
    return `${generationBase} (${QI_MODEL_SCHEMA_VIOLATION_MESSAGE})`;
  }
  if (reasonSummary.startsWith("qi-judge-")) return stageBase;
  return `${stageBase} (${QI_UNKNOWN_TECHNICAL_DETAIL_MESSAGE})`;
}

function failureMessageFromReason(reasonSummary: string | null | undefined): string {
  if (reasonSummary === undefined || reasonSummary === null || reasonSummary.trim().length === 0) {
    return QI_RUN_FAILED_MESSAGE;
  }
  if (reasonSummary === "qi-run-error") {
    return (
      "Die Modellgenerierung ist fehlgeschlagen, bevor nutzbare Testfälle zurückgegeben wurden. " +
      "Versuche es mit einer kleineren Quelle oder prüfe das ausgewählte Modell-Gateway."
    );
  }
  if (reasonSummary === "qi-error: UnparseableModelOutputError") {
    return (
      "Das Modell hat eine Ausgabe geliefert, die nicht zu Testfällen geparst werden konnte. " +
      "Versuche es erneut oder nutze ein Modell mit strukturierter JSON-Ausgabe."
    );
  }
  if (reasonSummary === "qi-error: QI_PROMPT_TOO_LARGE") {
    return "Der zusammengestellte Quellkontext ist für das Modell zu groß. Reduziere die Quelle und versuche es erneut.";
  }
  if (reasonSummary === "qi-error: QI_MODEL_SCHEMA_VIOLATION") {
    return `${QI_RUN_FAILED_MESSAGE} (${QI_MODEL_SCHEMA_VIOLATION_MESSAGE})`;
  }
  return `${QI_RUN_FAILED_MESSAGE} (${QI_UNKNOWN_TECHNICAL_DETAIL_MESSAGE})`;
}

// Screen-reader announcement for the always-mounted progress live region (a11y M-01). The visible
// spinner+text stays conditional, but the announcement region is mounted from first render and only
// its text changes — the reliable aria-live pattern. Empty while idle so nothing is announced.
function progressAnnouncement(running: boolean, progress: Progress): string {
  if (!running) return "";
  if (progress.stageName === null && progress.candidates === 0 && progress.findings === 0) {
    return "Generating test cases…";
  }
  const stage = progress.stageName !== null ? `Stage: ${progress.stageName}. ` : "";
  const cases = `${progress.candidates.toString()} test case${progress.candidates !== 1 ? "s" : ""}`;
  const findingsSuffix = progress.findings !== 1 ? "s" : "";
  const findings =
    progress.findings > 0 ? `, ${progress.findings.toString()} finding${findingsSuffix}` : "";
  return `${stage}${cases}${findings}`;
}

function skippedSourceDetail(source: QualityIntelligenceSkippedSource): string {
  switch (source.code) {
    case "QI_IMAGE_DESCRIPTION_UNAVAILABLE":
      return `${source.label} (image was readable, but the image model produced no usable description)`;
    case "QI_IMAGE_UNAVAILABLE":
      return `${source.label} (stored image could not be found or read)`;
    case "QI_FIGMA_SNAPSHOT_UNAVAILABLE":
      return `${source.label} (stored Figma snapshot could not be found or read)`;
    case "QI_SOURCE_EMPTY":
      return `${source.label} (source produced no usable evidence)`;
    case "QI_SOURCE_DENIED":
      return `${source.label} (source is in a protected location)`;
    case "QI_SOURCE_TOO_LARGE":
      return `${source.label} (source is too large for this run)`;
    case "QI_SOURCE_UNSUPPORTED":
      return `${source.label} (source format is not supported)`;
    case "QI_WORKSPACE_NOT_FOUND":
      return `${source.label} (workspace path could not be read)`;
    case "QI_CAPSULE_UNAVAILABLE":
      return `${source.label} (knowledge source is unavailable)`;
    default:
      return `${source.label} (could not be read)`;
  }
}

function skippedSourcesNotice(
  skippedSources: readonly QualityIntelligenceSkippedSource[],
): string | null {
  if (skippedSources.length === 0) return null;
  const count = skippedSources.length.toString();
  const noun = skippedSources.length !== 1 ? "sources were" : "source was";
  return `${count} connected ${noun} skipped: ${skippedSources.map(skippedSourceDetail).join(", ")}.`;
}

function reduceProgress(prev: Progress, msg: QualityIntelligenceRunStreamMessage): Progress {
  if (msg.type === "accepted") {
    return {
      ...prev,
      phase: "Ingested sources",
      atomCount: msg.atomCount,
      droppedSourceCount: msg.droppedSourceCount ?? 0,
      skippedSources: msg.skippedSources ?? [],
    };
  }
  if (msg.type === "event") {
    const candidates = msg.kind === "candidate:proposed" ? prev.candidates + 1 : prev.candidates;
    const findings = msg.kind === "finding:recorded" ? prev.findings + 1 : prev.findings;
    const stageName = msg.stageName ?? prev.stageName;
    return { ...prev, phase: msg.kind, stageName, candidates, findings };
  }
  return prev;
}

export interface RunLauncherProps {
  readonly onRunCompleted?:
    | ((runId: string, recheckableSources: readonly QualityIntelligenceInlineSource[]) => void)
    | undefined;
  readonly startImpl?: typeof startQiRun;
  readonly cancelImpl?: CancelQiRunFn;
  readonly fetchQiModelPolicyImpl?: FetchQiModelPolicyFn;
  readonly saveQiModelPolicyImpl?: SaveQiModelPolicyFn;
  readonly preflightQiModelPolicyImpl?: PreflightQiModelPolicyFn;
  readonly fetchCapsulesImpl?: FetchCapsulesFn;
  readonly fetchCapsuleSetsImpl?: FetchCapsuleSetsFn;
  /**
   * Folder bound via a Workspace relationship edge to a Files window (Epic #270 Slice 1). When
   * present it is the default "Generate" source — so a knowledge worker connects a Fachkonzept
   * folder and generates from it without typing a path. Manual input (below) still overrides it.
   */
  readonly connectedRoot?: string | null;
  /**
   * Single active file in the connected Files window (Epic #709, Issue #714). When the connected
   * Files window has a focused file, it takes precedence over the folder root: Generate draws from
   * exactly that one Fachkonzept document. Manual input still overrides it.
   */
  readonly connectedFilePath?: string | null;
  /**
   * All connected Files window roots (Epic #729 N+1). When non-empty, Generate sends one workspace
   * source per root (deduped, capped at 16). Falls back to `connectedRoot` when empty/undefined.
   * Manual input and `connectedFilePath` both still take precedence.
   */
  readonly connectedRoots?: readonly string[] | undefined;
  /**
   * Capsule ids from connected Connector windows (Epic #710 #718). Each becomes one capsule source
   * appended after workspace sources. Manual input and connectedFilePath take precedence.
   */
  readonly connectedCapsuleIds?: readonly string[] | undefined;
  /**
   * Capsule-set ids from connected Connector windows (Epic #710 #718). Each becomes one capsule-set
   * source appended after the capsule sources; the server expands the set into its member capsules.
   * Manual input and connectedFilePath take precedence.
   */
  readonly connectedCapsuleSetIds?: readonly string[] | undefined;
  /**
   * Figma Snapshot run ids from connected Figma Snapshot windows (Epic #750 #756). Each becomes one
   * figma-snapshot source appended after capsule-set sources. The server loads the stored snapshot
   * and injects the IR into the QI generation context.
   */
  readonly connectedFigmaSnapshotRunIds?: readonly string[] | undefined;
  /**
   * Figma Snapshot sources from connected Figma windows. When present, it supersedes the run-id-only
   * list so selected screen ids can scope large boards to one or two masks.
   */
  readonly connectedFigmaSnapshotSources?:
    readonly QualityIntelligenceFigmaSnapshotSource[] | undefined;
  /** Image-only sources from connected Figma Image windows. */
  readonly connectedImageSources?: readonly QualityIntelligenceImageSource[] | undefined;
  /** Persisted retention setting applied to the evidence manifest produced by this run. */
  readonly retentionPolicyId?: QualityIntelligenceRetentionPolicyId | undefined;
}

// Human-readable kind name for a connected source, used in the accessible connected-source list.
function sourceKindLabel(source: ConnectedRunSource): string {
  switch (source.kind) {
    case "file":
      return "File";
    case "workspace":
      return "Folder";
    case "capsule":
      return "Knowledge Pod";
    case "capsule-set":
      return "Knowledge Pod Set";
    case "figma-snapshot":
      return source.label.startsWith("JSON ·") ? "Figma JSON" : "Figma snapshot";
    case "image":
      return "Image";
  }
}

function sourceKindSentenceLabel(source: ConnectedRunSource): string {
  switch (source.kind) {
    case "file":
      return "file";
    case "workspace":
      return "folder";
    case "capsule":
    case "capsule-set":
      return sourceKindLabel(source);
    case "figma-snapshot":
      return source.label.startsWith("JSON ·") ? "Figma JSON" : "figma snapshot";
    case "image":
      return "image";
  }
}

// The displayable value (path or opaque id) for a connected source.
function sourceValue(source: ConnectedRunSource): string {
  switch (source.kind) {
    case "file":
    case "workspace":
      return source.path;
    case "capsule":
      return source.capsuleId;
    case "capsule-set":
      return source.capsuleSetId;
    case "figma-snapshot":
      return source.screenIds !== undefined && source.screenIds.length > 0
        ? `${source.snapshotRunId}#${source.screenIds.join(",")}`
        : source.snapshotRunId;
    case "image":
      return `${source.snapshotRunId}#${source.screenId}`;
  }
}

// Stable React key / dedupe key for a connected source (kind + path or id).
function sourceItemKey(source: ConnectedRunSource): string {
  return `${source.kind}:${sourceValue(source)}`;
}

function recheckableSourcesForWindow(
  sources: QualityIntelligenceStartRunRequest["sources"],
): readonly QualityIntelligenceInlineSource[] {
  return sources.filter((source) => source.kind !== "requirements");
}

function compactTokenCount(value: number): string {
  if (value >= 1000) return `${Math.round(value / 1000).toString()}k`;
  return value > 0 ? value.toString() : "n/a";
}

function modelOption(
  model: ModelCapability,
  recommendedId: string | undefined,
): {
  readonly value: string;
  readonly label: string;
  readonly description: string;
  readonly badge?: string;
} {
  const features = [
    model.structuredOutput ? "JSON" : null,
    model.supportsResponseFormat === true ? "response_format" : null,
    `ctx ${compactTokenCount(model.contextWindow)}`,
    model.latencyClass,
    model.costClass,
  ].filter((part): part is string => part !== null);
  return {
    value: model.id,
    label: model.id,
    description: features.join(" · "),
    ...(model.id === recommendedId ? { badge: "Recommended" } : {}),
  };
}

function preflightStatusFromSummary(
  summary: QualityIntelligenceModelPreflightSummary | undefined,
): QiPreflightUiStatus {
  if (summary === undefined) return "working";
  if (summary.status === "failed") return "failed";
  if (summary.status === "unavailable") return "unavailable";
  if (summary.status === "passed") return "passed";
  return "working";
}

function judgeAvailabilityFromRouting(
  routing: QualityIntelligenceModelRouting,
): QiJudgeAvailability {
  if (routing.resolved.judgeUnavailableReason === "no-compatible-model") {
    return "no-compatible-model";
  }
  return routing.preflight.judge?.status === "unavailable" ? "preflight-unavailable" : "available";
}

function judgeUnavailableMessage(
  availability: QiJudgeAvailability,
  t: I18nTranslate,
): string | null {
  if (availability === "no-compatible-model") {
    return t("qi.launcher.judgeUnavailable.noCompatible");
  }
  if (availability === "preflight-unavailable") {
    return t("qi.launcher.judgeUnavailable.preflight");
  }
  return null;
}

function preflightStatusFromRouting(routing: QualityIntelligenceModelRouting): QiPreflightUiStatus {
  const { preflight } = routing;
  if (
    preflight.status === "failed" ||
    preflight.generation?.status === "failed" ||
    preflight.judge?.status === "failed"
  ) {
    return "failed";
  }
  if (judgeAvailabilityFromRouting(routing) !== "available") return "unavailable";
  return preflightStatusFromSummary(preflight);
}

function generationPreflightBlocks(routing: QualityIntelligenceModelRouting): boolean {
  if (routing.preflight.status === "failed") return true;
  const status = routing.preflight.generation?.status ?? routing.preflight.status;
  return (
    status === "failed" ||
    (status === "unavailable" && routing.resolved.testDesignModelId !== undefined)
  );
}

function preflightStatusLabel(status: QiPreflightUiStatus): string {
  if (status === "checking") return "checking";
  if (status === "failed") return "failed";
  if (status === "unavailable") return "unavailable";
  // A passed preflight must NOT read as "working" (indistinguishable from the idle/checking pill) —
  // give it a distinct terminal label so a resolved good state is announced clearly (GEN-UI-A11Y-022).
  if (status === "passed") return "Ready";
  return "working";
}

function sourceKindLabelForUi(source: ConnectedRunSource, t: I18nTranslate): string {
  if (source.kind === "file") return t("qi.launcher.source.file");
  if (source.kind === "workspace") return t("qi.launcher.source.folder");
  if (source.kind === "capsule") return "Knowledge Pod";
  if (source.kind === "capsule-set") return "Knowledge Pod Set";
  if (source.kind === "figma-snapshot") {
    return source.label.startsWith("JSON ·") ? "Figma JSON" : t("qi.launcher.source.figmaSnapshot");
  }
  return t("qi.launcher.source.image");
}

function manualSourceKindLabel(kind: ManualSourceKind, t: I18nTranslate): string {
  if (kind === "requirements") return t("qi.launcher.source.requirements");
  if (kind === "workspace") return t("qi.launcher.source.folder");
  if (kind === "file") return t("qi.launcher.source.file");
  if (kind === "capsule") return "Knowledge Pod";
  return "Knowledge Pod Set";
}

function sourceKindSentenceLabelForUi(source: ConnectedRunSource, t: I18nTranslate): string {
  if (source.kind === "file") return t("qi.launcher.source.fileLower");
  if (source.kind === "workspace") return t("qi.launcher.source.folderLower");
  if (source.kind === "capsule" || source.kind === "capsule-set")
    return sourceKindLabelForUi(source, t);
  if (source.kind === "figma-snapshot") {
    return source.label.startsWith("JSON ·")
      ? "Figma JSON"
      : t("qi.launcher.source.figmaSnapshotLower");
  }
  return t("qi.launcher.source.imageLower");
}

// ---------------------------------------------------------------------------------------------
// Pure derived-value helpers for RunLauncher (SonarCloud typescript:S3776): each replaces a
// nested-ternary expression that used to live inline in the component body. Extracting them keeps
// every branch, condition, and result unchanged while moving the branching out of the component's
// own cognitive-complexity budget.
// ---------------------------------------------------------------------------------------------

function isManualSourceReady(
  sourceKind: ManualSourceKind,
  text: string,
  pathReady: boolean,
  capsuleId: string,
  capsuleSetId: string,
): boolean {
  if (sourceKind === "requirements") return text.trim().length > 0;
  if (sourceKind === "workspace" || sourceKind === "file") return pathReady;
  if (sourceKind === "capsule") return capsuleId.trim().length > 0;
  return capsuleSetId.trim().length > 0;
}

function isConnectedFallbackAllowed(
  sourceKind: ManualSourceKind,
  text: string,
  pathReady: boolean,
): boolean {
  if (sourceKind === "requirements") return text.trim().length === 0;
  if (sourceKind === "workspace" || sourceKind === "file") return !pathReady;
  return false;
}

function selectedKnowledgePodGuidance(
  sourceKind: ManualSourceKind,
  selectedCapsule: CapsuleListEntry | undefined,
  selectedCapsuleSet: CapsuleSetListEntry | undefined,
): KnowledgePodUiGuidance | undefined {
  if (sourceKind === "capsule") return selectedCapsule?.knowledgePod?.guidance;
  if (sourceKind === "capsule-set") return selectedCapsuleSet?.knowledgePod?.guidance;
  return undefined;
}

// The selected source's guidance, worded in the user's language (the guidance itself is a closed
// code; the wording lives in the Local Knowledge catalog).
function resolveSelectedSourceGuidance(
  sourceKind: ManualSourceKind,
  selectedCapsule: CapsuleListEntry | undefined,
  selectedCapsuleSet: CapsuleSetListEntry | undefined,
  lkT: LocalKnowledgeTranslate,
): { readonly label: string; readonly description: string } | undefined {
  const guidance = selectedKnowledgePodGuidance(sourceKind, selectedCapsule, selectedCapsuleSet);
  return guidance === undefined ? undefined : knowledgePodGuidanceText(guidance, lkT);
}

function parseSeedInput(trimmedSeed: string): number | undefined {
  if (trimmedSeed.length === 0) return undefined;
  return /^\d+$/u.test(trimmedSeed) ? Number(trimmedSeed) : Number.NaN;
}

function isSeedValid(parsedSeed: number | undefined): boolean {
  return (
    parsedSeed === undefined || (Number.isSafeInteger(parsedSeed) && Number.isFinite(parsedSeed))
  );
}

function resolveGenerateDescribedBy(
  ready: boolean,
  seedValid: boolean,
  generateHintId: string,
  seedErrorId: string,
): string | undefined {
  if (!ready) return generateHintId;
  if (!seedValid) return seedErrorId;
  return undefined;
}

// Coverage-notice sentence for sources dropped past the 16-source cap (Epic #729) — the pure
// sibling of skippedSourcesNotice() above, sharing the same "build once, reuse for the visible
// notice and the sr-only live region" pattern.
function droppedSourcesNotice(droppedSourceCount: number): string | null {
  if (droppedSourceCount === 0) return null;
  const plural = droppedSourceCount !== 1;
  return `${droppedSourceCount.toString()} source${plural ? "s" : ""} over the 16-source limit ${plural ? "were" : "was"} not included.`;
}

// APG radiogroup step for the source-type radios: Right/Down moves forward, Left/Up moves back,
// any other key does not move the selection.
function arrowKeyDelta(key: string): number {
  if (key === "ArrowRight" || key === "ArrowDown") return 1;
  if (key === "ArrowLeft" || key === "ArrowUp") return -1;
  return 0;
}

export function RunLauncher({
  onRunCompleted,
  startImpl = startQiRun,
  cancelImpl = cancelQiRun,
  fetchQiModelPolicyImpl = fetchQiModelPolicy,
  saveQiModelPolicyImpl = saveQiModelPolicy,
  preflightQiModelPolicyImpl = preflightQiModelPolicy,
  fetchCapsulesImpl = fetchCapsules,
  fetchCapsuleSetsImpl = fetchCapsuleSets,
  connectedRoot = null,
  connectedFilePath = null,
  connectedRoots,
  connectedCapsuleIds,
  connectedCapsuleSetIds,
  connectedFigmaSnapshotRunIds,
  connectedFigmaSnapshotSources,
  connectedImageSources,
  retentionPolicyId = "qi:short-30d",
}: RunLauncherProps): ReactNode {
  const t = useTranslate();
  const lkT = useLocalKnowledgeTranslate();
  const [label, setLabel] = useState("");
  const [sourceKind, setSourceKind] = useState<ManualSourceKind>("requirements");
  const [text, setText] = useState("");
  const [path, setPath] = useState("");
  const [capsuleId, setCapsuleId] = useState("");
  const [capsuleSetId, setCapsuleSetId] = useState("");
  const [capsules, setCapsules] = useState<readonly CapsuleListEntry[]>([]);
  const [capsuleSets, setCapsuleSets] = useState<readonly CapsuleSetListEntry[]>([]);
  const [connectorLoading, setConnectorLoading] = useState(false);
  const [connectorError, setConnectorError] = useState<string | null>(null);
  const [profileId, setProfileId] = useState("regression-default");
  const [modelPolicy, setModelPolicy] = useState<QualityIntelligenceModelPolicy>({
    policyVersion: 1,
  });
  const [modelPolicyResponse, setModelPolicyResponse] =
    useState<QualityIntelligenceModelPolicyResponse | null>(null);
  const [modelPolicyLoading, setModelPolicyLoading] = useState(false);
  const [modelPolicySaving, setModelPolicySaving] = useState(false);
  const [modelPolicyError, setModelPolicyError] = useState<string | null>(null);
  const [preflightStatus, setPreflightStatus] = useState<QiPreflightUiStatus>("working");
  const [judgeAvailability, setJudgeAvailability] = useState<QiJudgeAvailability>("available");
  const [seed, setSeed] = useState("");
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress>(INITIAL_PROGRESS);
  const [error, setError] = useState<string | null>(null);
  const [degradedNotice, setDegradedNotice] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const completedRunIdRef = useRef<string | null>(null);
  const failureReasonRef = useRef<string | null>(null);
  // Synchronous double-submit guard: handleStart's `running` check reads a React state closure, so
  // two clicks dispatched before React commits setRunning(true) both see running===false and both
  // launch a run (doubling model-gateway cost). A ref closes that window before any state update.
  const isStartingRef = useRef(false);

  // Fold EVERY connected Files/Connector/Figma window into one deduped, capped multi-source list
  // (Epic #729 N+1): a focused single file, connected folders, capsules, capsule-sets, AND figma
  // snapshots are aggregated together — the additive replacement for the old file-exclusive
  // precedence that suppressed the rest. Manual input (below) still overrides the connected sources.
  const connectedSources = buildConnectedRunSources({
    connectedRoot,
    connectedFilePath,
    connectedRoots,
    connectedCapsuleIds,
    connectedCapsuleSetIds,
    connectedFigmaSnapshotRunIds,
    connectedFigmaSnapshotSources,
    connectedImageSources,
  });
  const hasConnected = connectedSources.length > 0;
  const selectedCapsule = capsules.find((c) => c.id === capsuleId);
  const selectedCapsuleSet = capsuleSets.find((s) => s.id === capsuleSetId);
  const selectedSourceGuidance = resolveSelectedSourceGuidance(
    sourceKind,
    selectedCapsule,
    selectedCapsuleSet,
    lkT,
  );
  const pathReady = path.trim().length > 0;
  const manualReady = isManualSourceReady(sourceKind, text, pathReady, capsuleId, capsuleSetId);
  const connectedFallbackAllowed = isConnectedFallbackAllowed(sourceKind, text, pathReady);
  const ready = manualReady || (connectedFallbackAllowed && hasConnected);
  const qiModels = modelPolicyResponse?.models ?? [];
  const generationModels = qiModels.filter((model) => model.kind === "chat");
  const judgeModels = qiModels.filter(isQualityIntelligenceJudgeEligible);
  const recommendedGenerationId = modelPolicyResponse?.recommendedPolicy.testDesignModelId;
  const recommendedJudgeId = modelPolicyResponse?.recommendedPolicy.judgeModelId;
  const selectedGenerationModelId =
    modelPolicy.testDesignModelId ?? recommendedGenerationId ?? generationModels[0]?.id ?? "";
  const selectedJudgeModelId = modelPolicyResponse?.resolved.judgeModelId ?? "";
  const unavailableJudgeMessage = judgeUnavailableMessage(judgeAvailability, t);
  const trimmedSeed = seed.trim();
  const parsedSeed = parseSeedInput(trimmedSeed);
  const seedValid = isSeedValid(parsedSeed);
  const stepSeed = (delta: number): void => {
    const current = Number.parseInt(seed.trim(), 10);
    const base = Number.isFinite(current) ? current : 0;
    setSeed(String(Math.max(0, base + delta)));
    setError(null);
  };
  const handleSeedWheel = (event: WheelEvent<HTMLInputElement>): void => {
    if (running || event.deltaY === 0) return;
    event.preventDefault();
    const direction = event.deltaY < 0 ? 1 : -1;
    stepSeed(direction);
  };
  // Generate stays focusable when blocked (aria-disabled, not native disabled) so keyboard and
  // screen-reader users can reach it and hear WHY it is inactive via aria-describedby — the same
  // governance pattern as GovernedActionButton in CandidatesPane (Epic #712).
  const generateBlocked = !ready || !seedValid;
  const generateHintId = useId();
  const seedErrorId = useId();
  const labelHintId = useId();
  const sourceTypeLabelId = useId();
  const sourcePathLabelId = useId();
  const sourceGuidanceId = useId();
  const nativeUnsupportedNoteId = useId();
  const nativeDialogSupported = useNativeFileDialogCapability();
  const generateDescribedBy = resolveGenerateDescribedBy(
    ready,
    seedValid,
    generateHintId,
    seedErrorId,
  );
  const chooseSourceKind = useCallback((next: ManualSourceKind): void => {
    setSourceKind(next);
    setError(null);
    setConnectorError(null);
  }, []);

  // Epic #1941 (ADR-0118) — Browse opens the native OS dialog and the validated absolute path
  // lands in the same `path` state that manual typing writes to (one state cell, no drift risk).
  // Cancellation changes nothing; busy/unsupported/failure become launcher copy.
  const openNativeSourcePicker = useCallback((): void => {
    const isFile = sourceKind === "file";
    void pickWithNativeDialog({
      mode: isFile ? "open-file" : "open-directory",
      title: isFile ? "Choose file source" : "Choose folder source",
      ...(path.trim().length > 0 ? { defaultPath: path.trim() } : {}),
    }).then((outcome) => {
      if (outcome.kind === "picked" && outcome.paths[0] !== undefined) {
        setPath(outcome.paths[0]);
        setError(null);
        return;
      }
      if (outcome.kind === "busy") setError("A native dialog is already open. Close it first.");
      if (outcome.kind === "unsupported") {
        setError("Native dialogs are unavailable on this platform.");
      }
      if (outcome.kind === "error") setError(outcome.message);
    });
  }, [path, sourceKind]);

  const onSourceKindPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, next: ManualSourceKind): void => {
      if (running || event.button !== 0) return;
      chooseSourceKind(next);
    },
    [chooseSourceKind, running],
  );

  // APG radiogroup keyboard model (WCAG 2.1.1): arrow keys move the selection and roving focus
  // across the source-type radios — the native <select> this replaced had this for free.
  // The handler lives on each radio (which is a natively focusable <button>), not on the group
  // container — an interactive container would need its own tab stop, which the APG roving-tabindex
  // model deliberately avoids. The focused radio receives the arrow key and we move to its sibling.
  const onSourceKindKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
      if (running) return;
      const delta = arrowKeyDelta(event.key);
      if (delta === 0) return;
      event.preventDefault();
      const count = SOURCE_KIND_OPTIONS.length;
      const currentIndex = Math.max(
        0,
        SOURCE_KIND_OPTIONS.findIndex((option) => option.id === sourceKind),
      );
      const nextIndex = (currentIndex + delta + count) % count;
      const next = SOURCE_KIND_OPTIONS[nextIndex];
      if (next === undefined) return;
      chooseSourceKind(next.id);
      event.currentTarget.parentElement
        ?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
        [nextIndex]?.focus();
    },
    [chooseSourceKind, running, sourceKind],
  );

  const onMessage = useCallback((msg: QualityIntelligenceRunStreamMessage): void => {
    if (msg.type === "accepted") {
      activeRunIdRef.current = msg.runId;
    }
    if (
      msg.type === "event" &&
      (msg.kind === "stage:failed" || msg.kind === "run:failed") &&
      typeof msg.reasonSummary === "string"
    ) {
      failureReasonRef.current = msg.reasonSummary;
    }
    // Open the result card ONLY for a run that actually succeeded. The server always emits a
    // terminal `done` frame with the final status on the non-throwing path (runRoutes.ts
    // streamRunExecution); a thrown failure emits an `error` frame and no `done`. The old code
    // captured the runId on `accepted`, so EVERY run that started opened a result card — a failed
    // run then showed an error banner AND a spurious card for a run that produced nothing.
    if (msg.type === "done") {
      if (msg.status === "succeeded") {
        completedRunIdRef.current = msg.runId;
        // The run produced (baseline) test cases, so the result card still opens — but a degraded run
        // must be flagged so the user knows the model never ran (not a silent green success).
        if (msg.degraded === true) {
          setDegradedNotice(degradedMessageFromReason(msg.reasonSummary ?? null));
        }
      } else if (msg.status === "failed") {
        setError(failureMessageFromReason(msg.reasonSummary ?? failureReasonRef.current));
      }
      // "cancelled" is a user action — no error, no card.
      activeRunIdRef.current = null;
    }
    if (msg.type === "error") {
      activeRunIdRef.current = null;
      setError(formatCodedError(msg.code, msg.message));
    }
    setProgress((prev) => reduceProgress(prev, msg));
  }, []);

  const applyModelPolicyResponse = useCallback(
    (response: QualityIntelligenceModelPolicyResponse): void => {
      const nextJudgeAvailability: QiJudgeAvailability =
        response.resolved.judgeUnavailableReason === "no-compatible-model"
          ? "no-compatible-model"
          : "available";
      setModelPolicyResponse(response);
      setModelPolicy(response.policy);
      setJudgeAvailability(nextJudgeAvailability);
      setPreflightStatus(
        nextJudgeAvailability === "available"
          ? preflightStatusFromSummary(undefined)
          : "unavailable",
      );
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    async function loadPolicy(): Promise<void> {
      setModelPolicyLoading(true);
      setModelPolicyError(null);
      try {
        const response = await fetchQiModelPolicyImpl();
        if (!cancelled) applyModelPolicyResponse(response);
      } catch (err) {
        if (!cancelled) setModelPolicyError(formatError(err));
      } finally {
        if (!cancelled) setModelPolicyLoading(false);
      }
    }
    void loadPolicy();
    return () => {
      cancelled = true;
    };
  }, [applyModelPolicyResponse, fetchQiModelPolicyImpl]);

  const updateModelPolicy = useCallback(
    async (patch: Partial<QualityIntelligenceModelPolicy>): Promise<void> => {
      const next: QualityIntelligenceModelPolicy = {
        ...modelPolicy,
        ...patch,
        policyVersion: 1,
      };
      setModelPolicy(next);
      setModelPolicySaving(true);
      setModelPolicyError(null);
      setPreflightStatus("working");
      try {
        const response = await saveQiModelPolicyImpl(next);
        applyModelPolicyResponse(response);
      } catch (err) {
        setModelPolicyError(formatError(err));
      } finally {
        setModelPolicySaving(false);
      }
    },
    [applyModelPolicyResponse, modelPolicy, saveQiModelPolicyImpl],
  );

  const needsConnectorList = sourceKind === "capsule" || sourceKind === "capsule-set";

  useEffect(() => {
    if (!needsConnectorList) return;
    let cancelled = false;
    async function loadConnectors(): Promise<void> {
      setConnectorLoading(true);
      setConnectorError(null);
      try {
        const [capsuleResult, capsuleSetResult] = await Promise.allSettled([
          fetchCapsulesImpl({ includeKnowledgePods: true }),
          fetchCapsuleSetsImpl({ includeKnowledgePods: true }),
        ]);
        if (cancelled) return;
        if (capsuleResult.status === "fulfilled") {
          setCapsules(
            capsulesForKnowledgePodUi(capsuleResult.value).filter(
              (capsule) => capsule.lifecycleState === "ready",
            ),
          );
        } else {
          setCapsules([]);
          if (sourceKind === "capsule") setConnectorError(formatError(capsuleResult.reason));
        }
        if (capsuleSetResult.status === "fulfilled") {
          setCapsuleSets(capsuleSetsForKnowledgePodUi(capsuleSetResult.value));
        } else {
          setCapsuleSets([]);
          if (sourceKind === "capsule-set") setConnectorError(formatError(capsuleSetResult.reason));
        }
      } finally {
        if (!cancelled) setConnectorLoading(false);
      }
    }
    void loadConnectors();
    return () => {
      cancelled = true;
    };
  }, [fetchCapsulesImpl, fetchCapsuleSetsImpl, needsConnectorList, sourceKind]);

  useEffect(() => {
    if (sourceKind === "capsule") {
      const next = capsules.some((c) => c.id === capsuleId) ? capsuleId : (capsules[0]?.id ?? "");
      if (next !== capsuleId) setCapsuleId(next);
    }
    if (sourceKind === "capsule-set") {
      const next = capsuleSets.some((s) => s.id === capsuleSetId)
        ? capsuleSetId
        : (capsuleSets[0]?.id ?? "");
      if (next !== capsuleSetId) setCapsuleSetId(next);
    }
  }, [capsuleId, capsuleSetId, capsuleSets, capsules, sourceKind]);

  const buildManualSources = useCallback(():
    QualityIntelligenceStartRunRequest["sources"] | null => {
    const trimmedLabel = label.trim();
    if (sourceKind === "requirements" && text.trim().length > 0) {
      return [{ kind: "requirements", label: trimmedLabel || "Requirements", text }];
    }
    if (sourceKind === "workspace" && path.trim().length > 0) {
      return [{ kind: "workspace", label: trimmedLabel || "Folder", path: path.trim() }];
    }
    if (sourceKind === "file" && path.trim().length > 0) {
      return [{ kind: "file", label: trimmedLabel || "File", path: path.trim() }];
    }
    if (sourceKind === "capsule" && capsuleId.trim().length > 0) {
      return [
        {
          kind: "capsule",
          label: trimmedLabel || selectedCapsule?.displayName || "Knowledge Pod",
          capsuleId: capsuleId.trim(),
        },
      ];
    }
    if (sourceKind === "capsule-set" && capsuleSetId.trim().length > 0) {
      return [
        {
          kind: "capsule-set",
          label: trimmedLabel || selectedCapsuleSet?.displayName || "Knowledge Pod Set",
          capsuleSetId: capsuleSetId.trim(),
        },
      ];
    }
    return null;
  }, [capsuleId, capsuleSetId, label, path, selectedCapsule, selectedCapsuleSet, sourceKind, text]);

  const handleStart = useCallback(async (): Promise<void> => {
    // Defensive guard — the Generate button already no-ops while blocked (aria-disabled pattern),
    // and an invalid seed surfaces as an inline field error next to the input.
    if (!ready || running || !seedValid) return;
    // Synchronous guard against a double-click race React state cannot close (see isStartingRef).
    if (isStartingRef.current) return;
    isStartingRef.current = true;
    setRunning(true);
    setError(null);
    setDegradedNotice(null);
    setProgress(INITIAL_PROGRESS);
    activeRunIdRef.current = null;
    completedRunIdRef.current = null;
    failureReasonRef.current = null;
    const controller = new AbortController();
    abortRef.current = controller;
    // Precedence: manual input overrides everything; otherwise ALL connected sources go together
    // (Epic #729 N+1 — file + folders + capsules in one request).
    const sources: QualityIntelligenceStartRunRequest["sources"] =
      buildManualSources() ?? (connectedSources as QualityIntelligenceStartRunRequest["sources"]);
    const request: QualityIntelligenceStartRunRequest = {
      sources,
      profileId,
      retentionPolicyId,
      ...(modelPolicyResponse !== null ? { modelPolicy } : {}),
      ...(parsedSeed !== undefined ? { seed: parsedSeed } : {}),
    };
    try {
      if (modelPolicyResponse !== null) {
        setPreflightStatus("checking");
        const preflight = await preflightQiModelPolicyImpl(modelPolicy);
        const status = preflightStatusFromRouting(preflight.modelRouting);
        setPreflightStatus(status);
        setJudgeAvailability(judgeAvailabilityFromRouting(preflight.modelRouting));
        if (generationPreflightBlocks(preflight.modelRouting)) {
          setError(
            preflight.modelRouting.preflight.generation?.message ??
              "The selected Quality Intelligence model is unavailable.",
          );
          return;
        }
      }
      await startImpl(request, controller.signal, onMessage);
      const runId = completedRunIdRef.current;
      if (runId !== null) onRunCompleted?.(runId, recheckableSourcesForWindow(sources));
    } catch (err) {
      if (!controller.signal.aborted) setError(formatError(err));
    } finally {
      setRunning(false);
      abortRef.current = null;
      activeRunIdRef.current = null;
      isStartingRef.current = false;
    }
  }, [
    ready,
    profileId,
    retentionPolicyId,
    modelPolicy,
    modelPolicyResponse,
    running,
    connectedSources,
    buildManualSources,
    onMessage,
    onRunCompleted,
    parsedSeed,
    preflightQiModelPolicyImpl,
    seedValid,
    startImpl,
  ]);

  const handleCancel = useCallback((): void => {
    const runId = activeRunIdRef.current;
    abortRef.current?.abort();
    if (runId !== null) {
      activeRunIdRef.current = null;
      void cancelImpl(runId).catch(() => {
        /* local abort already stopped the stream; stale server-side cancel errors are non-fatal */
      });
    }
  }, [cancelImpl]);

  function renderWorkflowBar(): ReactNode {
    const controlsDisabled = running || modelPolicyLoading || modelPolicySaving;
    return (
      <div className="qi-workflow-bar" aria-label={t("qi.launcher.workflow.aria")}>
        <div className="qi-workflow-stage qi-workflow-stage-static">
          <span className="qi-workflow-stage-label">{t("qi.launcher.workflow.source")}</span>
          <span className="qi-workflow-stage-badge">{t("qi.launcher.workflow.deterministic")}</span>
        </div>
        <div className="qi-workflow-stage qi-workflow-stage-model">
          <span className="qi-workflow-stage-label">{t("qi.launcher.workflow.generate")}</span>
          <KeikoSelect
            triggerClassName="qi-model-select"
            value={selectedGenerationModelId}
            ariaLabel={t("qi.launcher.generationModel")}
            disabled={controlsDisabled || generationModels.length === 0}
            placeholder={t("qi.launcher.noChatModel")}
            menuTitle={t("qi.launcher.generationModel")}
            menuClassName="qi-model-menu"
            mono
            sections={[
              {
                options: generationModels.map((model) =>
                  modelOption(model, recommendedGenerationId),
                ),
              },
            ]}
            onValueChange={(next) => {
              void updateModelPolicy({ testDesignModelId: next });
            }}
          />
        </div>
        <div className="qi-workflow-stage qi-workflow-stage-model">
          <span className="qi-workflow-stage-label">{t("qi.launcher.workflow.judge")}</span>
          <KeikoSelect
            triggerClassName="qi-model-select"
            value={selectedJudgeModelId}
            ariaLabel={t("qi.launcher.judgeModel")}
            disabled={controlsDisabled || judgeModels.length === 0}
            placeholder={t("qi.launcher.noJudgeModel")}
            menuTitle={t("qi.launcher.judgeModel")}
            menuClassName="qi-model-menu"
            mono
            sections={[
              {
                options: judgeModels.map((model) => modelOption(model, recommendedJudgeId)),
              },
            ]}
            onValueChange={(next) => {
              void updateModelPolicy({ judgeModelId: next });
            }}
          />
        </div>
        {(
          [
            t("qi.launcher.workflow.coverage"),
            t("qi.launcher.workflow.validate"),
            t("qi.launcher.workflow.finalize"),
          ] as const
        ).map((stage) => (
          <div key={stage} className="qi-workflow-stage qi-workflow-stage-static">
            <span className="qi-workflow-stage-label">{stage}</span>
            <span className="qi-workflow-stage-badge">
              {t("qi.launcher.workflow.deterministic")}
            </span>
          </div>
        ))}
        {/* The visible pill is aria-hidden and the announcement is owned by the sibling sr-only
            live region below (GEN-UI-A11Y-022): a bare pill whose text changes is not reliably
            re-announced, so a persistent role="status" region carries "Preflight: <state>". */}
        <span className="qi-preflight-status" data-status={preflightStatus} aria-hidden="true">
          {preflightStatusLabel(preflightStatus)}
        </span>
        <span className="sr-only" role="status" aria-live="polite">
          {t("qi.launcher.preflightStatus", { status: preflightStatusLabel(preflightStatus) })}
        </span>
      </div>
    );
  }

  function renderRequirementsSourceField(): ReactNode {
    return (
      <label className="qi-field">
        <span className="qi-field-label">{t("qi.launcher.requirements")}</span>
        <textarea
          className="qi-textarea"
          value={text}
          rows={6}
          placeholder={t("qi.launcher.requirementsPlaceholder")}
          disabled={running}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
      </label>
    );
  }

  function renderPathSourceField(): ReactNode {
    const isFile = sourceKind === "file";
    return (
      <div className="qi-field">
        <span className="qi-field-label" id={sourcePathLabelId}>
          {isFile ? t("qi.launcher.filePath") : t("qi.launcher.folderPath")}
        </span>
        <div className="qi-path-picker">
          <input
            type="text"
            className="qi-path-value qi-monospace"
            aria-labelledby={sourcePathLabelId}
            title={path}
            placeholder={
              isFile ? t("qi.launcher.chooseLocalFile") : t("qi.launcher.chooseLocalFolder")
            }
            value={path}
            disabled={running}
            onChange={(e) => {
              setPath(e.target.value);
              setError(null);
            }}
          />
          <button
            type="button"
            className="qi-btn qi-btn-secondary qi-browse-btn"
            {...helpTarget("common.browse")}
            disabled={running || !nativeDialogSupported}
            aria-describedby={nativeDialogSupported ? undefined : nativeUnsupportedNoteId}
            onClick={openNativeSourcePicker}
          >
            {t("common.browse")}
          </button>
        </div>
        {!nativeDialogSupported ? (
          <span id={nativeUnsupportedNoteId} className="qi-field-note">
            {t("qi.launcher.nativeDialogUnavailable")}
          </span>
        ) : null}
      </div>
    );
  }

  function renderCapsuleOptions(): ReactNode {
    return capsules.map((cap) => (
      <option key={cap.id} value={cap.id}>
        {cap.displayName}
      </option>
    ));
  }

  function renderCapsuleSetOptions(): ReactNode {
    return capsuleSets.map((set) => (
      <option key={set.id} value={set.id}>
        {`${set.displayName} (${String(set.capsuleCount)} pods)`}
      </option>
    ));
  }

  function renderCapsuleSourceField(): ReactNode {
    const isCapsule = sourceKind === "capsule";
    const options = isCapsule ? capsules : capsuleSets;
    const selectDisabled =
      running || connectorLoading || connectorError !== null || options.length === 0;
    return (
      <label className="qi-field">
        <span className="qi-field-label">{isCapsule ? "Knowledge Pod" : "Knowledge Pod Set"}</span>
        <select
          className="qi-select"
          value={isCapsule ? capsuleId : capsuleSetId}
          disabled={selectDisabled}
          aria-describedby={selectedSourceGuidance !== undefined ? sourceGuidanceId : undefined}
          onChange={(e) => {
            if (isCapsule) setCapsuleId(e.target.value);
            else setCapsuleSetId(e.target.value);
          }}
        >
          {connectorLoading ? (
            <option value="">{t("qi.launcher.loadingKnowledgePods")}</option>
          ) : null}
          {!connectorLoading && options.length === 0 ? (
            <option value="">
              {isCapsule
                ? t("qi.launcher.noReadyKnowledgePods")
                : t("qi.launcher.noKnowledgePodSets")}
            </option>
          ) : null}
          {isCapsule ? renderCapsuleOptions() : renderCapsuleSetOptions()}
        </select>
        {selectedSourceGuidance !== undefined ? (
          <span
            className="qi-field-hint"
            id={sourceGuidanceId}
            role="note"
            data-testid="qi-source-guidance"
          >
            {selectedSourceGuidance.label}: {selectedSourceGuidance.description}
          </span>
        ) : null}
      </label>
    );
  }

  function renderSourceInput(): ReactNode {
    if (sourceKind === "requirements") return renderRequirementsSourceField();
    if (sourceKind === "workspace" || sourceKind === "file") return renderPathSourceField();
    return renderCapsuleSourceField();
  }

  // Coverage-notice sentences are built once and shared by the visible notice AND the persistent
  // sr-only live region (uiux-fix F047 C155: the notice was a role="status" element inserted
  // together with its content, which screen readers often skip).
  const droppedNotice = droppedSourcesNotice(progress.droppedSourceCount);
  const skippedNotice = skippedSourcesNotice(progress.skippedSources);
  const coverageAnnouncement = [droppedNotice, skippedNotice]
    .filter((line): line is string => line !== null)
    .join(" ");

  function renderConnectedSourceSummary(): ReactNode {
    const first = connectedSources[0];
    if (connectedSources.length === 1 && first !== undefined) {
      return (
        <div className="qi-connected-source" data-testid="qi-connected-source">
          <span className="qi-connected-kind">
            {t("qi.launcher.connectedSingle", {
              source: sourceKindSentenceLabelForUi(first, t),
            })}
          </span>
          <span className="qi-connected-path qi-monospace" title={sourceValue(first)}>
            {sourceValue(first)}
          </span>
          <span className="qi-connected-hint">
            {manualReady
              ? t("qi.launcher.manualOverridesSingle")
              : t("qi.launcher.generateUsesConnectedSingle", {
                  source: sourceKindSentenceLabelForUi(first, t),
                })}
          </span>
        </div>
      );
    }
    if (connectedSources.length > 1) {
      return (
        <div className="qi-connected-source" data-testid="qi-connected-source">
          <span className="qi-connected-kind">
            {t("qi.launcher.connectedSources", { count: connectedSources.length })}
          </span>
          <ul className="qi-connected-roots" aria-label={t("qi.launcher.connectedSourcesAria")}>
            {connectedSources.map((s) => (
              <li key={sourceItemKey(s)} className="qi-connected-root-item">
                <span className="qi-connected-root-name">{sourceKindLabelForUi(s, t)}</span>
                <span className="qi-connected-path qi-monospace" title={sourceValue(s)}>
                  {sourceValue(s)}
                </span>
              </li>
            ))}
          </ul>
          <span className="qi-connected-hint">
            {manualReady
              ? t("qi.launcher.manualOverridesMultiple")
              : t("qi.launcher.generateUsesAllConnected")}
          </span>
        </div>
      );
    }
    return null;
  }

  function renderSourceLabelField(): ReactNode {
    return (
      <label className="qi-field">
        <span className="qi-field-label">{t("qi.launcher.sourceLabel")}</span>
        <input
          type="text"
          className="qi-input"
          value={label}
          placeholder={t("qi.launcher.sourceLabelPlaceholder")}
          disabled={running}
          aria-describedby={hasConnected && !manualReady ? labelHintId : undefined}
          onChange={(e) => {
            setLabel(e.target.value);
          }}
        />
        {hasConnected && !manualReady ? (
          <span className="qi-field-hint" id={labelHintId}>
            {t("qi.launcher.manualLabelHint")}
          </span>
        ) : null}
      </label>
    );
  }

  function renderSourceKindField(): ReactNode {
    return (
      <div className="qi-field qi-field-kind">
        <span className="qi-field-label" id={sourceTypeLabelId}>
          {t("qi.launcher.sourceType")}
        </span>
        <div
          className="qi-source-kind-grid"
          {...helpTarget("qi.launcher.sourceType")}
          role="radiogroup"
          aria-labelledby={sourceTypeLabelId}
          aria-disabled={running || undefined}
        >
          {SOURCE_KIND_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="qi-source-kind-option"
              role="radio"
              aria-label={manualSourceKindLabel(option.id, t)}
              data-tip={manualSourceKindLabel(option.id, t)}
              aria-checked={sourceKind === option.id}
              tabIndex={sourceKind === option.id ? 0 : -1}
              disabled={running}
              onPointerDown={(event) => {
                onSourceKindPointerDown(event, option.id);
              }}
              onClick={() => chooseSourceKind(option.id)}
              onKeyDown={onSourceKindKeyDown}
            >
              <span className="qi-source-kind-label">{manualSourceKindLabel(option.id, t)}</span>
              <span className="qi-source-kind-icon" aria-hidden="true">
                <SourceKindIcon kind={option.id} />
              </span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  // ONE persistent button that swaps label/handler between Generate and Cancel: two
  // conditionally-rendered buttons would unmount the focused element on every state change and
  // drop keyboard focus onto <body> (WCAG 2.4.3, audit C031).
  function renderGenerateButton(): ReactNode {
    return (
      <>
        <button
          type="button"
          className={running ? "qi-btn qi-btn-secondary" : "qi-btn qi-btn-primary"}
          {...helpTarget("qi.launcher.generateTestCases")}
          aria-disabled={(!running && generateBlocked) || undefined}
          aria-describedby={running ? undefined : generateDescribedBy}
          onClick={() => {
            if (running) {
              handleCancel();
              return;
            }
            if (generateBlocked) return;
            void handleStart();
          }}
        >
          {running ? t("common.cancel") : t("qi.launcher.generateTestCases")}
        </button>
        {!running && !ready ? (
          <span className="qi-generate-hint" id={generateHintId}>
            {t("qi.launcher.generateHint")}
          </span>
        ) : null}
      </>
    );
  }

  function renderProgressBlock(): ReactNode {
    if (!running) return null;
    // Visible-only progress block (aria-hidden): the announcement is owned by the persistent
    // sr-only region below (a11y M-01), so this block must not also be a live region or it would
    // double-announce. Kept conditional for layout.
    const findingsKey =
      progress.findings === 1
        ? "qi.launcher.progress.findingsOne"
        : "qi.launcher.progress.findingsMany";
    const findingsText = progress.findings > 0 ? t(findingsKey, { count: progress.findings }) : "";
    return (
      <div className="qi-progress" data-testid="qi-launch-progress" aria-hidden="true">
        <span className="qi-progress-spinner" aria-hidden="true" />
        <span className="qi-progress-text">
          {progress.stageName !== null
            ? t("qi.launcher.progress.stage", { stage: progress.stageName })
            : ""}
          {t(
            progress.candidates === 1
              ? "qi.launcher.progress.candidatesOne"
              : "qi.launcher.progress.candidatesMany",
            { count: progress.candidates },
          )}
          {/* "1 finding", not "1 findings" — same singular/plural care as the test-case count
              (uiux-fix F047 C276), now via the locale catalogs. */}
          {findingsText}
        </span>
      </div>
    );
  }

  function renderCoverageNotice(): ReactNode {
    if (droppedNotice === null && skippedNotice === null) return null;
    return (
      <div className="qi-coverage-notice" data-testid="qi-coverage-notice">
        {droppedNotice !== null ? <p className="qi-coverage-line">{droppedNotice}</p> : null}
        {skippedNotice !== null ? <p className="qi-coverage-line">{skippedNotice}</p> : null}
      </div>
    );
  }

  return (
    <section className="qi-launcher" aria-label={t("qi.launcher.startAria")}>
      <header className="qi-col-header">
        <h2 className="qi-col-title" {...helpTarget("qi.launcher.newRun")}>
          {t("qi.launcher.newRun")}
        </h2>
      </header>
      <div className="qi-launcher-body">
        {renderWorkflowBar()}
        {unavailableJudgeMessage !== null ? (
          <p
            className="qi-degraded-notice"
            style={NATIVE_BLOCK_STYLE}
            aria-hidden="true"
            data-testid="qi-judge-unavailable"
          >
            {unavailableJudgeMessage}
          </p>
        ) : null}
        {/* This region stays mounted while policy/preflight data changes so async messages announce. */}
        <span
          className="sr-only"
          role="status"
          aria-live="polite"
          data-testid="qi-judge-availability-announcement"
        >
          {unavailableJudgeMessage ?? ""}
        </span>
        {modelPolicyError !== null ? (
          <p className="lk-alert" role="alert" data-testid="qi-model-policy-error">
            {modelPolicyError}
          </p>
        ) : null}
        {renderConnectedSourceSummary()}
        <div className="qi-launcher-row">
          {renderSourceLabelField()}
          {renderSourceKindField()}
        </div>
        {renderSourceInput()}
        {connectorError !== null ? (
          <p className="lk-alert" role="alert" data-testid="qi-connector-error">
            {connectorError}
          </p>
        ) : null}
        <div className="qi-launcher-controls">
          <div
            className="qi-field qi-field-inline qi-policy-profile-field"
            {...helpTarget("qi.launcher.policyProfile")}
          >
            <span className="qi-field-label">{t("qi.launcher.policyProfile")}</span>
            <KeikoSelect
              triggerClassName="qi-select"
              value={profileId}
              ariaLabel={t("qi.launcher.policyProfile")}
              disabled={running}
              menuTitle={t("qi.launcher.policy")}
              menuClassName="qi-policy-profile-menu"
              sections={[
                {
                  options: PROFILES.map((profile) => ({
                    value: profile.id,
                    label: profile.label,
                  })),
                },
              ]}
              onValueChange={setProfileId}
            />
          </div>
          <label className="qi-field qi-field-inline">
            <span className="qi-field-label">{t("qi.launcher.seedOptional")}</span>
            <span className="number-control qi-number-control">
              <input
                type="number"
                min={0}
                step={1}
                className="qi-input number-control-input"
                {...helpTarget("qi.launcher.seedOptional")}
                value={seed}
                placeholder={t("qi.launcher.seedPlaceholder")}
                disabled={running}
                aria-invalid={seedValid ? undefined : true}
                aria-describedby={seedValid ? undefined : seedErrorId}
                onChange={(e) => {
                  setSeed(e.target.value);
                  setError(null);
                }}
                onWheel={handleSeedWheel}
              />
              <NumberControlStepper
                label={t("qi.launcher.seed")}
                disabled={running}
                onStepUp={() => stepSeed(1)}
                onStepDown={() => stepSeed(-1)}
              />
            </span>
            {!seedValid ? (
              <span className="qi-field-error" id={seedErrorId}>
                {t("qi.launcher.seedError")}
              </span>
            ) : null}
          </label>
          {renderGenerateButton()}
        </div>
        {renderProgressBlock()}
        {/* Always-mounted progress live region (a11y M-01): a region inserted together with its
            content is unreliably announced by AT, so the visible block above is aria-hidden and this
            persistent sr-only region carries the announcement — empty string while idle. */}
        <p className="sr-only" role="status" aria-live="polite" data-testid="qi-launch-progress-sr">
          {progressAnnouncement(running, progress)}
        </p>
        {/* Persistent live region for the coverage notice (uiux-fix F047 C155) — mounted from the
            first render; the visible notice below stays conditional and carries no live role. */}
        <p className="sr-only" role="status" aria-live="polite">
          {coverageAnnouncement}
        </p>
        {renderCoverageNotice()}
        {degradedNotice !== null ? (
          <output
            className="qi-degraded-notice"
            style={NATIVE_BLOCK_STYLE}
            data-testid="qi-launch-degraded"
          >
            {degradedNotice}
          </output>
        ) : null}
        {error !== null ? (
          <p className="lk-alert" role="alert" data-testid="qi-launch-error">
            {error}
          </p>
        ) : null}
      </div>
    </section>
  );
}
