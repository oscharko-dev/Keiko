"use client";

import dynamic from "next/dynamic";
import { McpConnectionFeedback } from "./McpConnectionFeedback";
const McpSettingsPanel = dynamic(() =>
  import("./McpSettingsPanel").then((module) => module.McpSettingsPanel),
);
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { VOICE_PERSONAS } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import {
  deactivateChatModel,
  fetchConfig,
  fetchModels,
  resetModelRequestCache,
  runGatewayReadiness,
} from "@/lib/api";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { ApiError } from "@/lib/api-shared-primitives";
import { LOCALE_LABELS, useLocale, useSetLocale } from "@/lib/i18n";
import { isNetworkFailureMessage } from "@/lib/network-failure";
import { useSettingsTranslate as useTranslate, type I18nTranslate } from "./settings-i18n";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { DynamicChunkLoadFailure } from "../../DynamicChunkLoadFailure";
import { DebuggingSettings } from "./DebuggingSettings";
import { EditorSettingsPanel } from "./EditorSettingsPanel";
import { ManagedLanguageSettings } from "./ManagedLanguageSettings";
import { AutonomySettings } from "./AutonomySettings";
import { BrowserApprovalSettings } from "../../browser/BrowserApprovalSettings";
import type { ModelCapability, SafeGatewayConfig, VoicePersona } from "@/lib/types";
import { describeVoiceProviderAvailability } from "@/lib/types";
import { Icons } from "../../Icons";

import KeikoSelect from "../../KeikoSelect";
import { PERSONA_KEYS } from "../../VoiceDialogMode";
import {
  readVoicePersonaPreference,
  VOICE_PERSONA_CHANGED_EVENT,
  VOICE_PERSONA_STORAGE_KEY,
  writeVoicePersonaPreference,
} from "../../hooks/useVoiceDialogMode";
import { Toggle } from "../shared/Toggle";
import {
  GATEWAY_CONFIG_UPDATED_EVENT,
  GATEWAY_MODEL_READINESS_UPDATED_EVENT,
  GATEWAY_SETUP_REQUEST_EVENT,
  consumePendingGatewaySetup,
  notifyGatewayConfigUpdated,
  notifyGatewayModelReadinessUpdated,
} from "../shared/gatewaySetupBus";
import {
  WALLPAPER_ENABLED_EVENT,
  WALLPAPER_ENABLED_KEY,
  WALLPAPER_OPACITY_EVENT,
  WALLPAPER_OPACITY_KEY,
  FRAME_INNER_GLOW_STRENGTH_EVENT,
  FRAME_INNER_GLOW_STRENGTH_KEY,
  FRAME_BORDER_STRENGTH_EVENT,
  FRAME_BORDER_STRENGTH_KEY,
  applyFrameInnerGlowStrength,
  WORKSPACE_BACKGROUND_BRIGHTNESS_EVENT,
  WORKSPACE_BACKGROUND_BRIGHTNESS_KEY,
  WORKSPACE_GRID_STRENGTH_EVENT,
  WORKSPACE_GRID_STRENGTH_KEY,
  WORKSPACE_CAMERA_SMOOTHNESS_EVENT,
  WORKSPACE_CAMERA_SMOOTHNESS_KEY,
  applyFrameBorderStrength,
  applyWorkspaceBackgroundBrightness,
  applyWorkspaceGridStrength,
  readFrameBorderStrength,
  readFrameInnerGlowStrength,
  readWallpaperEnabled,
  readWallpaperOpacity,
  readWorkspaceBackgroundBrightness,
  readWorkspaceCameraSmoothness,
  readWorkspaceGridStrength,
} from "../../workspace-appearance";
import { ModelsTabContent } from "./ModelSettingsView";
import { readinessErrorMessage, readinessResult, type ReadinessRunState } from "./modelReadiness";
import tabStyles from "./SettingsTabs.module.css";

// The gateway setup dialog is reached only by an explicit gesture (`setupOpen`), exactly like the
// shell's own gesture-only modals (ADR-0042 D3.6) — a static import here pulled the whole dialog
// (and the config-upload import surface behind it) into the first-load chunk. A failed chunk load
// must not leave `setupOpen` true with nothing on screen — the shared fallback surfaces the
// redacted error and a retry (review finding on #3031).
const GatewaySetupDialog = dynamic(
  () => import("../../modals/GatewaySetupDialog").then((mod) => mod.GatewaySetupDialog),
  { ssr: false, loading: DynamicChunkLoadFailure },
);

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const ActivityIcon = Icons.activity;
const BrowserIcon = Icons.browser;
const MicIcon = Icons.mic;

const SettingsIcon = Icons.settings;

function voicePersonasFromModels(models: readonly ModelCapability[]): readonly VoicePersona[] {
  const present = new Set<VoicePersona>();
  for (const model of models) {
    for (const persona of describeVoiceProviderAvailability(model).personas) {
      present.add(persona);
    }
  }
  return VOICE_PERSONAS.filter((persona) => present.has(persona));
}

/**
 * F-02 (review of #2847): a readiness run is live evidence about ONE gateway configuration, so the
 * panel remembers runs together with the configuration generation they measured instead of in a bare
 * model-keyed map. This mirrors the server holder that owns `verification()`: there, replacing the
 * config through `set()` structurally invalidates the recorded verdict, and a verdict whose observed
 * generation is stale is dropped rather than recorded. The panel needs the identical two guards —
 * a superseded generation never reaches the display, and a run that started before a configuration
 * change never overwrites what the current configuration measured.
 */
interface ReadinessLedger {
  readonly generation: number;
  readonly runs: Record<string, ReadinessRunState>;
}

const NO_READINESS_RUNS: Record<string, ReadinessRunState> = {};
const INITIAL_READINESS_LEDGER: ReadinessLedger = { generation: 0, runs: NO_READINESS_RUNS };

/**
 * The remembered runs that describe the CURRENT configuration. A ledger left behind by a superseded
 * generation contributes nothing: neither the gateway verification badge nor a per-model readiness
 * summary may outlive the configuration it was measured against.
 */
function readinessRunsForGeneration(
  ledger: ReadinessLedger,
  generation: number,
): Record<string, ReadinessRunState> {
  return ledger.generation === generation ? ledger.runs : NO_READINESS_RUNS;
}

/**
 * Records one run under the generation it observed. A verdict that resolves after the configuration
 * changed keeps its own (older) generation and therefore stays out of the display, and it may never
 * clobber a ledger a newer configuration has already written.
 */
function recordReadinessRun(
  ledger: ReadinessLedger,
  observedGeneration: number,
  modelId: string,
  state: ReadinessRunState,
): ReadinessLedger {
  if (observedGeneration < ledger.generation) return ledger;
  const runs = observedGeneration === ledger.generation ? ledger.runs : NO_READINESS_RUNS;
  return { generation: observedGeneration, runs: { ...runs, [modelId]: state } };
}

function clearReadinessRun(
  ledger: ReadinessLedger,
  generation: number,
  modelId: string,
): ReadinessLedger {
  if (ledger.generation !== generation || ledger.runs[modelId] === undefined) return ledger;
  const runs = { ...ledger.runs };
  Reflect.deleteProperty(runs, modelId);
  return { generation, runs };
}

/**
 * A value identity for the configuration the panel currently holds. Credential-free by construction
 * (the safe projection carries no key or base URL), so a rotated credential is invisible here and
 * arrives as GATEWAY_CONFIG_UPDATED_EVENT instead; this catches the replacements that ARE visible —
 * a different provider/model set, or the configuration disappearing entirely.
 */
function gatewayConfigIdentity(config: SafeGatewayConfig | null, present: boolean): string {
  if (!present) return "absent";
  if (config === null) return "present";
  return `present:${JSON.stringify(config.providers)}`;
}

function invalidateServerReadinessObservations(
  models: readonly ModelCapability[],
): readonly ModelCapability[] {
  return models.map((model) =>
    model.conversationReady === undefined ? model : { ...model, conversationReady: undefined },
  );
}

// A refusal states its reason ("the check is still running"), and that is what the person acts on.
// Anything else, a lost answer for one, leaves open whether the model was deactivated.
function deactivationRefused(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

async function confirmedInactive(modelId: string): Promise<boolean> {
  try {
    // A read already in flight could predate the change. Give reconciliation its own request.
    const { models } = await fetchModels(newClientCorrelationId());
    return models.some((model) => model.id === modelId && model.conversationReady !== true);
  } catch {
    // Keep the unconfirmed notice and retry action when the read also fails.
    return false;
  }
}

function deactivationFailure(
  error: unknown,
  t: I18nTranslate,
): { readonly message: string; readonly deactivationFailed: { readonly title: string } } {
  const refused = deactivationRefused(error);
  const title = refused
    ? t("settings.models.deactivateRefused")
    : t("settings.models.deactivateUnconfirmed");
  return {
    message: refused ? error.message : t("settings.models.deactivateFailed"),
    deactivationFailed: { title },
  };
}

function isRecordFailure(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "code" in error && error.code === "RECORD_FAILED"
  );
}

interface GeneralPrefsProps {
  readonly voicePersonas: readonly VoicePersona[];
  readonly openUpdatesWindow?: (() => void) | undefined;
}

function GeneralPrefs({ voicePersonas, openUpdatesWindow }: GeneralPrefsProps): ReactNode {
  const locale = useLocale();
  const setLocale = useSetLocale();
  const t = useTranslate();
  const tUi = useOptionalWidgetTranslate();
  const voicePersonaOptions = useMemo(
    () => (voicePersonas.length > 0 ? voicePersonas : VOICE_PERSONAS),
    [voicePersonas],
  );
  const [voicePersona, setVoicePersona] = useState<VoicePersona>(
    () => readVoicePersonaPreference(voicePersonaOptions) ?? voicePersonaOptions[0]!,
  );
  const [wallpaperEnabled, setWallpaperEnabled] = useState<boolean>(readWallpaperEnabled);
  const [wp, setWp] = useState<number>(readWallpaperOpacity);
  const [bgBrightness, setBgBrightness] = useState<number>(readWorkspaceBackgroundBrightness);
  const [gridStrength, setGridStrength] = useState<number>(readWorkspaceGridStrength);
  const [cameraSmoothness, setCameraSmoothness] = useState<number>(readWorkspaceCameraSmoothness);
  const [frameBorderStrength, setFrameBorderStrength] = useState<number>(readFrameBorderStrength);
  const [frameInnerGlowStrength, setFrameInnerGlowStrength] = useState<number>(
    readFrameInnerGlowStrength,
  );

  useEffect(() => {
    setVoicePersona(readVoicePersonaPreference(voicePersonaOptions) ?? voicePersonaOptions[0]!);
  }, [voicePersonaOptions]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const applyStoredPreference = (): void => {
      setVoicePersona(readVoicePersonaPreference(voicePersonaOptions) ?? voicePersonaOptions[0]!);
    };
    const applyStoragePreference = (event: StorageEvent): void => {
      if (event.key === VOICE_PERSONA_STORAGE_KEY) {
        applyStoredPreference();
      }
    };
    // The announced voice wins over storage, which may have refused the write.
    const applyAnnounced = (event: Event): void => {
      const announced = voicePersonaOptions.find(
        (persona) => persona === (event as CustomEvent<unknown>).detail,
      );
      if (announced === undefined) applyStoredPreference();
      else setVoicePersona(announced);
    };
    window.addEventListener(VOICE_PERSONA_CHANGED_EVENT, applyAnnounced);
    window.addEventListener("storage", applyStoragePreference);
    return (): void => {
      window.removeEventListener(VOICE_PERSONA_CHANGED_EVENT, applyAnnounced);
      window.removeEventListener("storage", applyStoragePreference);
    };
  }, [voicePersonaOptions]);

  const voiceSections = [
    {
      options: voicePersonaOptions.map((persona) => ({
        value: persona,
        label: tUi(PERSONA_KEYS[persona]),
      })),
    },
  ];

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(WALLPAPER_ENABLED_KEY, wallpaperEnabled ? "true" : "false");
    } catch {
      /* ignore quota / private mode */
    }
    window.dispatchEvent(new CustomEvent(WALLPAPER_ENABLED_EVENT, { detail: wallpaperEnabled }));
  }, [wallpaperEnabled]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(WALLPAPER_OPACITY_KEY, String(wp));
    } catch {
      /* ignore quota / private mode */
    }
    window.dispatchEvent(new CustomEvent(WALLPAPER_OPACITY_EVENT, { detail: wp }));
  }, [wp]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(WORKSPACE_BACKGROUND_BRIGHTNESS_KEY, String(bgBrightness));
    } catch {
      /* ignore quota / private mode */
    }
    applyWorkspaceBackgroundBrightness(bgBrightness);
    window.dispatchEvent(
      new CustomEvent(WORKSPACE_BACKGROUND_BRIGHTNESS_EVENT, { detail: bgBrightness }),
    );
  }, [bgBrightness]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(WORKSPACE_GRID_STRENGTH_KEY, String(gridStrength));
    } catch {
      /* ignore quota / private mode */
    }
    applyWorkspaceGridStrength(gridStrength);
    window.dispatchEvent(new CustomEvent(WORKSPACE_GRID_STRENGTH_EVENT, { detail: gridStrength }));
  }, [gridStrength]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(WORKSPACE_CAMERA_SMOOTHNESS_KEY, String(cameraSmoothness));
    } catch {
      /* ignore quota / private mode */
    }
    window.dispatchEvent(
      new CustomEvent(WORKSPACE_CAMERA_SMOOTHNESS_EVENT, { detail: cameraSmoothness }),
    );
  }, [cameraSmoothness]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(FRAME_BORDER_STRENGTH_KEY, String(frameBorderStrength));
    } catch {
      /* ignore quota / private mode */
    }
    applyFrameBorderStrength(frameBorderStrength);
    window.dispatchEvent(
      new CustomEvent(FRAME_BORDER_STRENGTH_EVENT, { detail: frameBorderStrength }),
    );
  }, [frameBorderStrength]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(FRAME_INNER_GLOW_STRENGTH_KEY, String(frameInnerGlowStrength));
    } catch {
      /* ignore quota / private mode */
    }
    applyFrameInnerGlowStrength(frameInnerGlowStrength);
    window.dispatchEvent(
      new CustomEvent(FRAME_INNER_GLOW_STRENGTH_EVENT, { detail: frameInnerGlowStrength }),
    );
  }, [frameInnerGlowStrength]);

  // CSS uses --p to fill the track; React's CSSProperties doesn't know custom props.
  const fill: CSSProperties = { ["--p"]: `${String(wp)}%` } as CSSProperties;
  const bgFill: CSSProperties = { ["--p"]: `${String(bgBrightness)}%` } as CSSProperties;
  const gridFill: CSSProperties = { ["--p"]: `${String(gridStrength)}%` } as CSSProperties;
  const cameraSmoothnessFill: CSSProperties = {
    ["--p"]: `${String(cameraSmoothness)}%`,
  } as CSSProperties;
  const frameBorderFill: CSSProperties = {
    ["--p"]: `${String(frameBorderStrength)}%`,
  } as CSSProperties;
  const frameInnerGlowFill: CSSProperties = {
    ["--p"]: `${String(frameInnerGlowStrength)}%`,
  } as CSSProperties;
  const languageHelpId = "settings-language-help";
  const languageSections = [
    {
      options: [
        { value: "en", label: LOCALE_LABELS.en },
        { value: "de", label: LOCALE_LABELS.de },
      ],
    },
  ] as const;
  return (
    <>
      <div className="set-sec-h">
        <div>
          <div className="set-sec-t">{t("settings.language.title")}</div>
          <div className="set-sec-d">{t("settings.language.description")}</div>
        </div>
      </div>
      <div className="gpref">
        <div className="gpref-row">
          <span className="gpref-label">{t("settings.language.label")}</span>
          <KeikoSelect
            ariaLabel={t("settings.language.label")}
            ariaDescribedBy={languageHelpId}
            attached={false}
            leadingVisual={<BrowserIcon size={15} />}
            menuMinWidth={172}
            onValueChange={(next) => {
              if (next === "en" || next === "de") setLocale(next);
            }}
            sections={languageSections}
            showMenuHeader={false}
            triggerClassName="settings-language-select"
            value={locale}
          />
        </div>
        <div id={languageHelpId} className="gpref-help">
          {t("settings.language.help")}
        </div>
      </div>
      <div className="set-sec-h">
        <div>
          <div className="set-sec-t">{t("settings.updates.title")}</div>
          <div className="set-sec-d" id="settings-updates-help">
            {t("settings.updates.description")}
          </div>
        </div>
        <div className="set-sec-actions">
          <button
            type="button"
            className="set-add"
            aria-describedby="settings-updates-help"
            disabled={openUpdatesWindow === undefined}
            onClick={openUpdatesWindow}
          >
            <ActivityIcon size={14} />
            {t("settings.updates.open")}
          </button>
        </div>
      </div>
      <div className="set-sec-h">
        <div>
          <div className="set-sec-t">{t("settings.voice.title")}</div>
          <div className="set-sec-d">{t("settings.voice.description")}</div>
        </div>
      </div>
      <div className="gpref">
        <div className="gpref-row">
          <span className="gpref-label">{t("settings.voice.label")}</span>
          <KeikoSelect
            ariaLabel={t("settings.voice.label")}
            ariaDescribedBy="settings-voice-help"
            attached={false}
            leadingVisual={<MicIcon size={15} />}
            menuMinWidth={172}
            onValueChange={(next) => {
              if ((voicePersonaOptions as readonly string[]).includes(next)) {
                const selected = next as VoicePersona;
                setVoicePersona(selected);
                writeVoicePersonaPreference(selected);
              }
            }}
            sections={voiceSections}
            showMenuHeader={false}
            triggerClassName="settings-language-select"
            value={voicePersona}
          />
        </div>
        <div id="settings-voice-help" className="gpref-help">
          {voicePersonas.length > 0 ? t("settings.voice.help") : t("settings.voice.unavailable")}
        </div>
      </div>
      <div className="set-sec-h">
        <div>
          <div className="set-sec-t">{t("settings.wallpaper.title")}</div>
          <div className="set-sec-d">{t("settings.wallpaper.description")}</div>
        </div>
      </div>
      <div className="gpref">
        <div className="gpref-row">
          <div>
            <div className="gpref-label">{t("settings.wallpaper.toggle")}</div>
            <div className="gpref-help">
              {wallpaperEnabled ? t("settings.wallpaper.running") : t("settings.wallpaper.stopped")}
            </div>
          </div>
          <Toggle
            on={wallpaperEnabled}
            onChange={setWallpaperEnabled}
            label={t("settings.wallpaper.toggle")}
          />
        </div>
        <div className="gpref-row">
          <label className="gpref-label" htmlFor="wp-op">
            {t("settings.wallpaper.opacity")}
          </label>
          <span className="gpref-val mono">{wp}%</span>
        </div>
        <input
          id="wp-op"
          className="gpref-slider"
          type="range"
          min={0}
          max={100}
          step={1}
          value={wp}
          disabled={!wallpaperEnabled}
          onChange={(e) => setWp(Number.parseInt(e.target.value, 10))}
          style={fill}
          aria-label={t("settings.wallpaper.opacity")}
        />
        <div className="gpref-scale">
          <span>{t("settings.scale.off")}</span>
          <span>{t("settings.scale.full")}</span>
        </div>
      </div>
      <div className="gpref">
        <div className="gpref-row">
          <label className="gpref-label" htmlFor="ws-bg-bright">
            {t("settings.workspace.backgroundBrightness")}
          </label>
          <span className="gpref-val mono">{bgBrightness}%</span>
        </div>
        <input
          id="ws-bg-bright"
          className="gpref-slider"
          type="range"
          min={0}
          max={100}
          step={1}
          value={bgBrightness}
          onChange={(e) => setBgBrightness(Number.parseInt(e.target.value, 10))}
          style={bgFill}
          aria-label={t("settings.workspace.backgroundBrightness")}
        />
        <div className="gpref-scale">
          <span>{t("settings.scale.base")}</span>
          <span>{t("settings.scale.lighter")}</span>
        </div>
      </div>
      <div className="gpref">
        <div className="gpref-row">
          <label className="gpref-label" htmlFor="ws-grid-strength">
            {t("settings.workspace.gridStrength")}
          </label>
          <span className="gpref-val mono">{gridStrength}%</span>
        </div>
        <input
          id="ws-grid-strength"
          className="gpref-slider"
          type="range"
          min={0}
          max={100}
          step={1}
          value={gridStrength}
          onChange={(e) => setGridStrength(Number.parseInt(e.target.value, 10))}
          style={gridFill}
          aria-label={t("settings.workspace.gridStrength")}
        />
        <div className="gpref-scale">
          <span>{t("settings.scale.subtle")}</span>
          <span>{t("settings.scale.strong")}</span>
        </div>
      </div>
      <div className="gpref">
        <div className="gpref-row">
          <label className="gpref-label" htmlFor="ws-camera-smoothness">
            {t("settings.workspace.cameraAnimation")}
          </label>
          <span className="gpref-val mono">{cameraSmoothness}%</span>
        </div>
        <input
          id="ws-camera-smoothness"
          className="gpref-slider"
          type="range"
          min={0}
          max={100}
          step={1}
          value={cameraSmoothness}
          onChange={(e) => setCameraSmoothness(Number.parseInt(e.target.value, 10))}
          style={cameraSmoothnessFill}
          aria-label={t("settings.workspace.cameraAnimation")}
        />
        <div className="gpref-scale">
          <span>{t("settings.workspace.cameraAnimationMinimal")}</span>
          <span>{t("settings.workspace.cameraAnimationSmooth")}</span>
        </div>
        <div className="gpref-help">{t("settings.workspace.cameraAnimationHelp")}</div>
      </div>
      <div className="gpref">
        <div className="gpref-row">
          <label className="gpref-label" htmlFor="frame-border-strength">
            {t("settings.workspace.borderStrength")}
          </label>
          <span className="gpref-val mono">{frameBorderStrength}%</span>
        </div>
        <input
          id="frame-border-strength"
          className="gpref-slider"
          type="range"
          min={0}
          max={100}
          step={1}
          value={frameBorderStrength}
          onChange={(e) => setFrameBorderStrength(Number.parseInt(e.target.value, 10))}
          style={frameBorderFill}
          aria-label={t("settings.workspace.borderStrength")}
        />
        <div className="gpref-scale">
          <span>{t("settings.scale.subtle")}</span>
          <span>{t("settings.scale.strong")}</span>
        </div>
      </div>
      <div className="gpref">
        <div className="gpref-row">
          <label className="gpref-label" htmlFor="frame-inner-glow-strength">
            {t("settings.workspace.innerGlow")}
          </label>
          <span className="gpref-val mono">{frameInnerGlowStrength}%</span>
        </div>
        <input
          id="frame-inner-glow-strength"
          className="gpref-slider"
          type="range"
          min={0}
          max={100}
          step={1}
          value={frameInnerGlowStrength}
          onChange={(e) => setFrameInnerGlowStrength(Number.parseInt(e.target.value, 10))}
          style={frameInnerGlowFill}
          aria-label={t("settings.workspace.innerGlow")}
        />
        <div className="gpref-scale">
          <span>{t("settings.scale.off")}</span>
          <span>{t("settings.scale.strong")}</span>
        </div>
      </div>
    </>
  );
}

type Tab = "mcp" | "models" | "general" | "editor" | "languages" | "debugging" | "security";

/** The tabs another window may open Settings on. */
export type SettingsInitialTab = Extract<Tab, "mcp" | "models" | "editor">;

// uiux-fix C287: raw transport strings ("HTTP 500", "Failed to fetch") are
// codes, not explanations — map them to a human-readable message. Messages
// from the BFF error envelope (anything else) pass through unchanged.
function describeSettingsLoadError(error: unknown, t: I18nTranslate): string {
  const fallback = t("settings.models.loadError");
  if (!(error instanceof Error)) return fallback;
  const message = error.message.trim();
  if (message.length === 0) return fallback;
  // The backend answered, only without an explanation of its own: saying it did not is untrue.
  if (/^HTTP \d+$/u.test(message)) return t("settings.models.loadErrorAnswered");
  // Browser-native fetch failure strings (Chrome / Safari / Firefox).
  if (isNetworkFailureMessage(message)) return fallback;
  return message;
}

// Issue #1399: receive gateway-setup deep-link requests. The latch covers "Settings was just
// opened" (read on mount), the event covers "Settings already open" (live listener). Both paths
// gate on consuming the latch so exactly ONE of them claims a given request (the bus invariant).
// Named module-scope helper (not a closure over the whole component) so the effect body stays flat.
function bindGatewaySetupRequestListener(claim: () => void): () => void {
  if (consumePendingGatewaySetup()) claim();
  const onRequest = (): void => {
    if (consumePendingGatewaySetup()) claim();
  };
  window.addEventListener(GATEWAY_SETUP_REQUEST_EVENT, onRequest);
  return () => {
    window.removeEventListener(GATEWAY_SETUP_REQUEST_EVENT, onRequest);
  };
}

interface SettingsLoadHandlers {
  // F-02: config + presence + the generation they belong to are applied as ONE step. Splitting them
  // is what let a readiness run started in the same commit be attributed to the previous generation.
  readonly applyConfig: (config: SafeGatewayConfig | null, present: boolean) => void;
  readonly setModels: (models: readonly ModelCapability[]) => void;
  readonly setEmbeddingModelId: (modelId: string | undefined) => void;
  readonly setNewChatModelId: (modelId: string | undefined) => void;
  readonly setModelError: (message: string | undefined) => void;
  readonly setLoadingModels: (loading: boolean) => void;
  readonly isCancelled: () => boolean;
}

// uiux-fix C287: explicit-params helper (not a closure over the whole component) so the load
// effect stays a single call instead of an inline async function with its own try/catch/finally.
async function loadSettingsData(handlers: SettingsLoadHandlers, t: I18nTranslate): Promise<void> {
  handlers.setLoadingModels(true);
  handlers.setModelError(undefined);
  try {
    const [configPayload, modelPayload] = await Promise.all([fetchConfig(), fetchModels()]);
    if (handlers.isCancelled()) return;
    if (configPayload.configUnreadable)
      handlers.setModelError(t("settings.models.connectionUnreadable"));
    handlers.applyConfig(configPayload.config, configPayload.configPresent);
    handlers.setModels(modelPayload.models);
    handlers.setEmbeddingModelId(modelPayload.embeddingModelId);
    handlers.setNewChatModelId(modelPayload.newChatModelId);
  } catch (error) {
    if (handlers.isCancelled()) return;
    // Which search model is in use belongs to the answer that did not come.
    handlers.setEmbeddingModelId(undefined);
    handlers.setNewChatModelId(undefined);
    handlers.setModelError(describeSettingsLoadError(error, t));
  } finally {
    if (!handlers.isCancelled()) handlers.setLoadingModels(false);
  }
}

// F-02: `generation` is the configuration this run measures, captured before the request leaves. It
// travels with every recorded state so a late verdict is attributed to the configuration it actually
// observed — never to whichever one happens to be current when the response lands.
async function runModelReadinessCheck(
  modelId: string,
  deep: boolean,
  generation: number,
  setLedger: (updater: (current: ReadinessLedger) => ReadinessLedger) => void,
  t: I18nTranslate,
): Promise<void> {
  const record = (state: ReadinessRunState): void => {
    setLedger((current) => recordReadinessRun(current, generation, modelId, state));
  };
  setLedger((current) => {
    const previous = readinessResult(
      current.generation === generation ? current.runs[modelId] : undefined,
    );
    return recordReadinessRun(current, generation, modelId, { status: "running", deep, previous });
  });
  try {
    const report = await runGatewayReadiness(
      modelId,
      deep ? { includeDeepProbes: true } : undefined,
    );
    record({ status: "done", report });
    notifyGatewayModelReadinessUpdated();
  } catch (error) {
    record({ status: "error", message: readinessErrorMessage(error, t) });
  }
}

export { formatGatewayReadinessReport } from "./modelReadiness";

export function SettingsPanel({
  openUpdatesWindow,
  openWorkspaceTrust,
  initialTab,
  onInitialTabHandled,
  root,
}: {
  readonly openUpdatesWindow?: (() => void) | undefined;
  readonly openWorkspaceTrust?: (() => void) | undefined;
  readonly initialTab?: SettingsInitialTab | undefined;
  readonly onInitialTabHandled?: (() => void) | undefined;
  readonly root?: string | undefined;
} = {}): ReactNode {
  const t = useTranslate();
  const workspaceT = useOptionalWidgetTranslate();
  const [tab, setTab] = useState<Tab>("models");
  useEffect(() => {
    if (initialTab !== undefined) {
      setTab(initialTab);
      onInitialTabHandled?.();
    }
  }, [initialTab, onInitialTabHandled]);
  const [models, setModels] = useState<readonly ModelCapability[]>([]);
  const [embeddingModelId, setEmbeddingModelId] = useState<string | undefined>();
  const [newChatModelId, setNewChatModelId] = useState<string | undefined>();
  const [config, setConfig] = useState<SafeGatewayConfig | null>(null);
  const [configPresent, setConfigPresent] = useState(false);
  const [loadingModels, setLoadingModels] = useState(true);
  const [modelError, setModelError] = useState<string | undefined>();
  // F-02: readiness runs are remembered per configuration generation, never as a bare model-keyed
  // map — see ReadinessLedger. The generation is the panel's monotonic count of observed
  // configuration changes; a run tagged with an older one is evidence about a replaced gateway.
  const [readinessLedger, setReadinessLedger] = useState<ReadinessLedger>(INITIAL_READINESS_LEDGER);
  const [configGeneration, setConfigGeneration] = useState(0);
  const configGenerationRef = useRef(0);
  const measuredConfigIdentity = useRef(gatewayConfigIdentity(null, false));
  const [setupOpen, setSetupOpen] = useState(false);
  // Issue #1399: a PAT error in the Figma Snapshot window can deep-link here to open the
  // gateway-setup dialog on its Figma access-token section. The request is latched until config
  // has loaded so preserveExisting (and thus the focused field + copy) is settled before the
  // dialog mounts — opening it mid-load would flash first-run wording and focus the wrong input.
  const [pendingSetupRequest, setPendingSetupRequest] = useState(false);
  // uiux-fix C287: bumping the tick re-runs the load effect (Retry button).
  const [reloadTick, setReloadTick] = useState(0);

  // Issue #1399: receive gateway-setup deep-link requests. The latch covers "Settings was just
  // opened" (read on mount), the event covers "Settings already open" (live listener). Both paths
  // gate on consuming the latch so exactly ONE of them claims a given request (the bus invariant).
  useEffect(() => {
    const claim = (): void => {
      setTab("models");
      setPendingSetupRequest(true);
    };
    return bindGatewaySetupRequestListener(claim);
  }, []);

  // Issue #1399: open the dialog only once config has RESOLVED (loaded without error) so
  // preserveExisting (edit-mode wording + Figma-token focus) is settled before the dialog mounts.
  // On a load failure the request stays latched — the panel shows its own error + Retry, and a
  // successful retry then opens the dialog correctly rather than in misleading first-run wording.
  useEffect(() => {
    if (pendingSetupRequest && !loadingModels && modelError === undefined) {
      setSetupOpen(true);
      setPendingSetupRequest(false);
    }
  }, [pendingSetupRequest, loadingModels, modelError]);

  // F-02: applying a loaded configuration also advances the generation when it is not the one the
  // remembered runs measured — a replacement performed anywhere else (another window, the CLI, the
  // first-run dialog) must not leave this panel presenting the old gateway's verdict as current
  // verification. It happens in the same commit as the config itself so that a readiness run started
  // from the very first render of that configuration is attributed to it, not to its predecessor.
  const advanceConfigGeneration = useCallback((): void => {
    configGenerationRef.current += 1;
    setConfigGeneration(configGenerationRef.current);
  }, []);

  const applyConfig = useCallback(
    (next: SafeGatewayConfig | null, present: boolean): void => {
      setConfig(next);
      setConfigPresent(present);
      const identity = gatewayConfigIdentity(next, present);
      if (measuredConfigIdentity.current === identity) return;
      measuredConfigIdentity.current = identity;
      advanceConfigGeneration();
    },
    [advanceConfigGeneration],
  );

  useEffect(() => {
    let cancelled = false;
    void loadSettingsData(
      {
        applyConfig,
        setModels,
        setEmbeddingModelId,
        setNewChatModelId,
        setModelError,
        setLoadingModels,
        isCancelled: () => cancelled,
      },
      t,
    );
    return (): void => {
      cancelled = true;
    };
  }, [applyConfig, reloadTick, t]);

  // F-02: a credential update replaces the configuration without changing anything the safe
  // projection can show, so the write is announced instead of inferred. Advancing the generation is
  // all it takes: every remembered run is tagged with the generation it measured.
  useEffect(() => {
    const onConfigUpdated = (): void => {
      setModels(invalidateServerReadinessObservations);
      advanceConfigGeneration();
      setReloadTick((tick) => tick + 1);
    };
    window.addEventListener(GATEWAY_CONFIG_UPDATED_EVENT, onConfigUpdated);
    return (): void => {
      window.removeEventListener(GATEWAY_CONFIG_UPDATED_EVENT, onConfigUpdated);
    };
  }, [advanceConfigGeneration]);

  useEffect(() => {
    // A model picked in a Chat, an answered turn, or a new Chat with a picked model changes the
    // default a new Chat starts with. This window hears of its own Chats as an upsert (`notifyChatUpsert`); a change made in
    // another window shows with the next load.
    const onModelReadinessUpdated = (): void => {
      resetModelRequestCache();
      setReloadTick((tick) => tick + 1);
    };
    window.addEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, onModelReadinessUpdated);
    window.addEventListener("keiko:chat-upsert", onModelReadinessUpdated);
    return (): void => {
      window.removeEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, onModelReadinessUpdated);
      window.removeEventListener("keiko:chat-upsert", onModelReadinessUpdated);
    };
  }, []);

  const voicePersonas = useMemo(() => voicePersonasFromModels(models), [models]);
  const gatewayConfigured = configPresent;
  const readiness = readinessRunsForGeneration(readinessLedger, configGeneration);

  async function handleRunReadiness(modelId: string, deep: boolean): Promise<void> {
    await runModelReadinessCheck(modelId, deep, configGeneration, setReadinessLedger, t);
  }

  // Deactivation sends nothing to the provider. The remembered activation of this generation is
  // dropped with it, so the row reads "not activated" again and the Chat picker refreshes.
  async function handleDeactivate(modelId: string): Promise<void> {
    const generation = configGenerationRef.current;
    try {
      await deactivateChatModel(modelId);
    } catch (error) {
      // A refused record update (500 RECORD_FAILED) still deactivated the model in the process, so
      // the picker and the rows refresh, and Deactivate stays available to retry the record.
      const recordFailed = isRecordFailure(error);
      const failure: ReadinessRunState = {
        status: "error",
        ...(recordFailed
          ? { message: readinessErrorMessage(error, t), deactivationPending: true }
          : deactivationFailure(error, t)),
      };
      setReadinessLedger((ledger) => recordReadinessRun(ledger, generation, modelId, failure));
      if (recordFailed) notifyGatewayModelReadinessUpdated();
      else if (!deactivationRefused(error) && (await confirmedInactive(modelId))) {
        if (generation !== configGenerationRef.current) return;
        setReadinessLedger((ledger) =>
          ledger.runs[modelId] === failure
            ? clearReadinessRun(ledger, generation, modelId)
            : ledger,
        );
        notifyGatewayModelReadinessUpdated();
      }
      return;
    }
    setReadinessLedger((ledger) => clearReadinessRun(ledger, generation, modelId));
    notifyGatewayModelReadinessUpdated();
  }

  return (
    <div className="set">
      <div className="set-tabs">
        {(
          [
            "models",
            "mcp",
            "general",
            "editor",
            "languages",
            "debugging",
            "security",
          ] as readonly Tab[]
        ).map((id) => (
          <button
            type="button"
            key={id}
            className={`set-tab ${tabStyles.cmpSettingsTab ?? ""}`}
            data-on={tab === id}
            // uiux-fix C070: expose the active tab to assistive technology —
            // toggle-button pattern, same as the density buttons in
            // RelationshipListPanel (state was previously CSS-only via data-on).
            aria-pressed={tab === id}
            // GEN-UI-A11Y-010: onClick alone drives the tab switch — the extra
            // onPointerDown duplicated the state update (double setTab) without
            // adding keyboard reach, so it is removed.
            onClick={() => setTab(id)}
          >
            {/* uiux-fix C147: the tab shows the remote model gateway, not local models */}
            {settingsTabLabel(id, t)}
          </button>
        ))}
      </div>
      <div className="set-body">
        {tab === "mcp" && (
          <McpConnectionFeedback>
            <McpSettingsPanel />
          </McpConnectionFeedback>
        )}
        {tab === "models" && (
          <ModelsTabContent
            gatewayConfigured={gatewayConfigured}
            models={models}
            embeddingModelId={embeddingModelId}
            newChatModelId={newChatModelId}
            modelError={modelError}
            loadingModels={loadingModels}
            readiness={readiness}
            configGeneration={configGeneration}
            config={config}
            onOpenSetup={() => setSetupOpen(true)}
            onRetry={() => setReloadTick((tick) => tick + 1)}
            onRunReadiness={(modelId, deep) => {
              void handleRunReadiness(modelId, deep);
            }}
            onDeactivate={(modelId) => {
              void handleDeactivate(modelId);
            }}
            onCapabilityApplied={(updatedModel, observedGeneration) => {
              if (configGenerationRef.current !== observedGeneration) return;
              setModels((current) =>
                current.map((model) => (model.id === updatedModel.id ? updatedModel : model)),
              );
              setReadinessLedger((ledger) =>
                clearReadinessRun(ledger, observedGeneration, updatedModel.id),
              );
              notifyGatewayConfigUpdated();
              setReloadTick((tick) => tick + 1);
            }}
          />
        )}
        {tab === "models" && setupOpen ? (
          <GatewaySetupDialog
            onCancel={() => setSetupOpen(false)}
            preserveExisting={gatewayConfigured}
            storedApiKeyHeaderName={config?.providers[0]?.credentialHeaderName}
            storedModels={models}
          />
        ) : null}
        {tab === "general" && (
          <GeneralPrefs voicePersonas={voicePersonas} openUpdatesWindow={openUpdatesWindow} />
        )}
        {tab === "editor" && <EditorSettingsPanel root={root} />}
        {tab === "languages" && (
          <ManagedLanguageSettings root={root} onOpenWorkspaceTrust={openWorkspaceTrust} />
        )}
        {tab === "debugging" && <DebuggingSettings root={root} />}
        {tab === "security" && (
          <div className="set-list">
            <BrowserApprovalSettings />
            <AutonomySettings root={root} />
            <div className="set-sec-h">
              <div>
                <div className="set-sec-t">{workspaceT("workspaceTrust.title")}</div>
                <div className="set-sec-d">{workspaceT("workspaceTrust.settings.description")}</div>
              </div>
              <button
                type="button"
                className="set-add"
                disabled={openWorkspaceTrust === undefined}
                onClick={openWorkspaceTrust}
              >
                <SettingsIcon size={14} />
                {workspaceT("workspaceTrust.settings.open")}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function settingsTabLabel(tab: Tab, t: I18nTranslate): string {
  if (tab === "mcp") return t("settings.tabs.mcp");
  if (tab === "models") return t("settings.tabs.models");
  if (tab === "general") return t("settings.tabs.general");
  if (tab === "editor") return t("settings.tabs.editor");
  if (tab === "languages") return t("settings.tabs.languages");
  if (tab === "debugging") return t("settings.tabs.debugging");
  return t("settings.tabs.security");
}
