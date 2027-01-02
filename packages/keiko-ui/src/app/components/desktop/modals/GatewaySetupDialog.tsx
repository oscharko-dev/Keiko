"use client";

import {
  useEffect,
  useEffectEvent,
  useId,
  useCallback,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import {
  isCompleteRealtimeVoiceCapability,
  selectRealtimeVoiceCapability,
  selectSpeechOutputCapability,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import type {
  GatewaySetupEmbeddingChangeAction,
  GatewaySetupEmbeddingChangePreview,
  GatewaySetupEmbeddingChangeResponse,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import {
  ApiError,
  fetchConfig,
  fetchModels,
  setupGateway,
  type GatewaySetupInput,
  type GatewaySetupResponse,
} from "@/lib/api";
import { bffFetchJson } from "@/lib/http";
import { useTranslate, type MessageValues } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-messages.en";
import {
  OPTIONAL_WIDGET_EN_MESSAGES,
  type OptionalWidgetMessageKey,
} from "@/lib/i18n-messages.optional.en";
import { formatWaitDuration } from "@/lib/model-speed";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import type { ModelCapability, VoiceProviderLocality } from "@/lib/types";
import { Icons } from "../Icons";
import KeikoSelect from "../KeikoSelect";
import { useTheme } from "../hooks/useTheme";
import { restoreModalTriggerFocus } from "../hooks/useModalInteractionLock";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { NATIVE_BLOCK_STYLE } from "../native-element-styles";
import dynamic from "next/dynamic";
import { DisclosureSummary } from "../widgets/shared/DisclosureSummary";
import { notifyGatewayConfigUpdated } from "../widgets/shared/gatewaySetupBus";
import { OPEN_MODEL_MIGRATION_EVENT } from "../widgets/panels/model-retrieval-navigation";
import {
  SearchModelChangeImpact,
  searchModelChangeAction,
} from "../widgets/panels/SearchModelChangeImpact";
import { useSecondClock } from "../widgets/coding-workbench/useSecondClock";
import { useSettingsTranslate } from "../widgets/panels/settings-i18n";
import { DynamicChunkLoadFailure } from "../DynamicChunkLoadFailure";
import type { GatewayConfigUploadFields } from "./gatewayConfigParsing";
import { isFigmaSetupOffered } from "../windows/interfaceOffer";

// The upload path (control + fail-closed parser) is not first-paint-critical: loading it as its
// own chunk keeps the setup page inside the static-export first-load budget (bundle gate). A
// failed upload-chunk load must not make the feature silently disappear from an otherwise
// working dialog — the shared fallback surfaces the redacted error and a retry (#3031).
const GatewayConfigUpload = dynamic(
  () => import("./GatewayConfigUpload").then((mod) => mod.GatewayConfigUpload),
  { ssr: false, loading: DynamicChunkLoadFailure },
);
import styles from "./GatewaySetupDialog.module.css";
import { GatewayCertificateInUse, GatewayCertificateStatus } from "./GatewayCertificate";
import { shownErrorCode } from "@/lib/browser-session-wait";

/**
 * The dialog is loaded only through next/dynamic boundaries, so its own copy lives in the
 * lazily-loaded optional widget catalog (initial-page gzip ceiling, ADR-0042 D3.6) while a
 * handful of shared keys (common.*, rail.*) stay in the eager catalog. This translator serves
 * both: membership in the optional EN catalog — the key source of truth for both locales —
 * decides the route, so no prefix guessing and no double bookkeeping at the call sites.
 */
type GatewaySetupTranslate = (
  key: MessageKey | OptionalWidgetMessageKey,
  values?: MessageValues,
) => string;

function useGatewaySetupTranslate(): GatewaySetupTranslate {
  const tGlobal = useTranslate();
  const tOptional = useOptionalWidgetTranslate();
  return useCallback(
    (key: MessageKey | OptionalWidgetMessageKey, values?: MessageValues): string =>
      key in OPTIONAL_WIDGET_EN_MESSAGES
        ? tOptional(key as OptionalWidgetMessageKey, values)
        : tGlobal(key as MessageKey, values),
    [tGlobal, tOptional],
  );
}

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const CubeIcon = Icons.cube;
const MoonIcon = Icons.moon;
const SunIcon = Icons.sun;

const SUBMIT_INPUT_TYPES = new Set(["text", "url", "email", "number", "password", "search", "tel"]);

function isSubmitInputEnter(event: globalThis.KeyboardEvent): boolean {
  return (
    event.key === "Enter" &&
    !event.defaultPrevented &&
    !event.isComposing &&
    event.target instanceof HTMLInputElement &&
    // Select popups portal into the dialog; their inputs retain their own Enter behavior.
    event.target.closest(".gw-form")?.parentElement === event.currentTarget &&
    SUBMIT_INPUT_TYPES.has(event.target.type)
  );
}

// Human-readable message first; the machine code (useful for support) is kept
// separate and rendered as a secondary mono line, never as a raw
// "CODE: message" prefix in the first-run flow (audit C191 — pattern:
// RelationshipCreateDialog / error-and-denial-ux.md).
function errorDetails(error: unknown): { readonly message: string; readonly code?: string } {
  if (error instanceof ApiError) {
    const code = shownErrorCode(error.code);
    return { message: error.message, ...(code === undefined ? {} : { code }) };
  }
  if (error instanceof Error) {
    return { message: error.message };
  }
  return { message: "The gateway could not be configured." };
}

function deploymentNamesFromInput(value: string): readonly string[] {
  return Array.from(
    new Set(
      value
        .split(/[\n,]/u)
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  );
}

function timeoutMsFromInput(
  value: string,
  label: string,
  t: GatewaySetupTranslate,
): number | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(t("gatewaySetup.ui.timeoutPositive", { label }));
  }
  return parsed;
}

function isMicrosoftFoundryUrl(value: string): boolean {
  try {
    return new URL(value.trim()).hostname.endsWith(".services.ai.azure.com");
  } catch {
    return false;
  }
}

function skippedModelSummary(skippedModelIds: readonly string[]): string {
  if (skippedModelIds.length === 0) return "";
  // "Could not verify", not "incompatible": a deployment can also be skipped for a transient reason
  // (rate-limit, timeout, content-filter), so the wording must not over-claim a permanent capability
  // verdict the smoke cannot prove.
  return ` Could not verify deployment${skippedModelIds.length === 1 ? "" : "s"}: ${skippedModelIds.join(", ")}.`;
}

// The operator must learn which models the gateway offered that Keiko will not use, and why. A
// silent green "setup succeeded" over a gateway whose only embedding model was refused is what made
// the LiteLLM field incident undiagnosable.
function unusableModelSummary(t: GatewaySetupTranslate, result: GatewaySetupResponse): string {
  const parts: string[] = [];
  const unsupported = result.unsupportedModels ?? [];
  if (unsupported.length > 0) {
    const models = unsupported.map((entry) => `${entry.id} (${entry.reason})`).join(", ");
    parts.push(t("gatewaySetup.unusable.unsupported", { models }));
  }
  const dropped = result.droppedEmbeddingModelIds ?? [];
  if (dropped.length > 0) {
    parts.push(t("gatewaySetup.unusable.dropped", { models: dropped.join(", ") }));
  }
  const unverified = result.unverifiedEmbeddingModelIds ?? [];
  if (unverified.length > 0) {
    parts.push(t("gatewaySetup.unusable.unverified", { models: unverified.join(", ") }));
  }
  const unverifiedChat = result.unverifiedChatModelIds ?? [];
  if (unverifiedChat.length > 0) {
    parts.push(t("gatewaySetup.unusable.unverifiedChat", { models: unverifiedChat.join(", ") }));
  }
  return parts.join("");
}

function storedVoiceModels(models: readonly ModelCapability[]): readonly string[] {
  return models.filter((model) => model.kind === "voice").map((model) => model.id);
}

function storedRealtimeModelId(models: readonly ModelCapability[]): string | undefined {
  return selectRealtimeVoiceCapability(models)?.id;
}

function storedSpeechOutputModelId(models: readonly ModelCapability[]): string | undefined {
  return selectSpeechOutputCapability(models)?.id;
}

function storedSemanticRealtimeModelId(models: readonly ModelCapability[]): string | undefined {
  const electedRealtime = selectRealtimeVoiceCapability(models);
  return electedRealtime?.supportsSemanticTurnDetection === true ? electedRealtime.id : undefined;
}

function storedSemanticTurnDetection(models: readonly ModelCapability[]): boolean {
  return storedSemanticRealtimeModelId(models) !== undefined;
}

function storedWorkflowEligibleModelIds(models: readonly ModelCapability[]): string {
  return models
    .filter((model) => model.kind === "chat" && model.workflowEligible === true)
    .map((model) => model.id)
    .join("\n");
}

function semanticTurnDetectionForIdentity(
  preserveExisting: boolean,
  storedModels: readonly ModelCapability[],
  replacementRealtimeModelId: string,
  replacementBaseUrl = "",
): boolean {
  const storedModelId = storedSemanticRealtimeModelId(storedModels);
  if (!preserveExisting || storedModelId === undefined) {
    return false;
  }
  const submittedModelId = replacementRealtimeModelId.trim();
  if (submittedModelId === "") return replacementBaseUrl.trim() === "";
  return submittedModelId === storedModelId && replacementBaseUrl.trim() === "";
}

const STORED_VOICE_ENDPOINT_IDENTITY = Symbol("stored-voice-endpoint");
type ProviderIdentity = string | typeof STORED_VOICE_ENDPOINT_IDENTITY;
interface ProviderIdentityReference {
  current: ProviderIdentity | undefined;
}

function modelIdentity(
  value: string,
  storedModelId: string | undefined,
): ProviderIdentity | undefined {
  return value.trim() || storedModelId;
}

function endpointIdentity(
  value: string,
  preserveExisting: boolean,
  hasStoredVoiceProvider: boolean,
): ProviderIdentity | undefined {
  const submitted = value.trim();
  // The identity is CANONICAL, like the server's: a trailing slash or a differently-cased
  // hostname is the same endpoint, so retyping one must not reset the deployments and the
  // protocol as though the operator had moved hosts (review finding on #3048).
  if (submitted !== "") return canonicalEndpointIdentity(submitted);
  return preserveExisting && hasStoredVoiceProvider ? STORED_VOICE_ENDPOINT_IDENTITY : undefined;
}

function transitionProviderIdentity(
  reference: ProviderIdentityReference,
  next: ProviderIdentity | undefined,
  resetDependencies: () => void,
  commit: boolean,
): void {
  if (reference.current !== undefined && reference.current !== next) {
    resetDependencies();
  }
  if (commit) reference.current = next;
}

type SelectableVoiceCapability =
  "supportsSpeechInput" | "supportsRealtimeVoice" | "supportsSpeechOutput";

function voiceCapabilitySelected(
  replacementModelId: string,
  preserveExisting: boolean,
  storedModels: readonly ModelCapability[],
  capability: SelectableVoiceCapability,
): boolean {
  if (replacementModelId.trim() !== "") return true;
  return (
    preserveExisting &&
    storedModels.some((model) => model.kind === "voice" && model[capability] === true)
  );
}

const VOICE_PROVIDER_LOCALITIES: ReadonlySet<VoiceProviderLocality> = new Set([
  "azure-foundry",
  "customer-hosted",
  "local-only",
  "gateway-managed",
]);

// The audio endpoint PROTOCOL is operator-settable now: a manual endpoint move must be able to
// state how the new host speaks, or the save is refused rather than silently degrading an Azure
// deployment-path endpoint to the OpenAI-compatible URL shape (review finding on #3042). The
// empty option is what an unstated protocol looks like on a fresh or non-Azure setup.
function voiceRealtimeAuthModeSections(
  t: GatewaySetupTranslate,
): readonly [{ readonly options: readonly { readonly value: string; readonly label: string }[] }] {
  return [
    {
      options: [
        { value: "", label: t("gatewaySetup.voice.endpointStyle.unstated") },
        { value: "api-key", label: t("gatewaySetup.voice.realtimeAuthMode.apiKey") },
        { value: "ephemeral-session", label: t("gatewaySetup.voice.realtimeAuthMode.ephemeral") },
      ],
    },
  ];
}

function voiceEndpointStyleSections(
  t: GatewaySetupTranslate,
): readonly [{ readonly options: readonly { readonly value: string; readonly label: string }[] }] {
  return [
    {
      options: [
        { value: "", label: t("gatewaySetup.voice.endpointStyle.unstated") },
        {
          value: "openai-compatible",
          label: t("gatewaySetup.voice.endpointStyle.openaiCompatible"),
        },
        {
          value: "azure-openai-deployment",
          label: t("gatewaySetup.voice.endpointStyle.azureDeploymentPath"),
        },
      ],
    },
  ];
}

// #3638: the model gateway (chat/embedding) connection's own protocol selector — the manual-entry
// twin of voiceEndpointStyleSections above, so an Azure deployment-path chat gateway can be
// configured by hand instead of only through a config-file import (packages/keiko-server's setup
// route already accepts `endpointStyle`/`apiVersion` on the generic connection unconditionally;
// see setupEndpointProtocol in gateway-setup.ts).
function gatewayEndpointStyleSections(
  t: GatewaySetupTranslate,
): readonly [{ readonly options: readonly { readonly value: string; readonly label: string }[] }] {
  return [
    {
      options: [
        { value: "", label: t("gatewaySetup.gateway.endpointStyle.unstated") },
        {
          value: "openai-compatible",
          label: t("gatewaySetup.gateway.endpointStyle.openaiCompatible"),
        },
        {
          value: "azure-openai-deployment",
          label: t("gatewaySetup.gateway.endpointStyle.azureDeploymentPath"),
        },
      ],
    },
  ];
}

function voiceProviderLocalitySections(t: GatewaySetupTranslate): readonly [
  {
    readonly options: readonly { readonly value: VoiceProviderLocality; readonly label: string }[];
  },
] {
  return [
    {
      options: [
        { value: "azure-foundry", label: t("gatewaySetup.voice.locality.azureFoundry") },
        { value: "customer-hosted", label: t("gatewaySetup.voice.locality.customerHosted") },
        { value: "local-only", label: t("gatewaySetup.voice.locality.localOnly") },
        { value: "gateway-managed", label: t("gatewaySetup.voice.locality.gatewayManaged") },
      ],
    },
  ];
}

function isVoiceProviderLocality(value: string): value is VoiceProviderLocality {
  return VOICE_PROVIDER_LOCALITIES.has(value as VoiceProviderLocality);
}

function trimOrUndefined(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

// The "Replace model gateway settings" / "Update voice dictation credentials"
// fields live inside collapsed <details>. Those fields are not rendered, so
// the Tab trap must skip them — otherwise Tab parks focus on an invisible
// input and the user appears to lose focus (GEN-UI-FOCUS-015). This matches
// the visibility intent of NewWindowDialog.focusableInside (which filters
// offsetParent === null), but tests the <details open> ancestor directly
// because jsdom always reports offsetParent === null and cannot compute
// layout. The <summary> that toggles the details stays reachable so the
// collapsed section can be opened by keyboard.
function focusableInside(root: HTMLElement): readonly HTMLElement[] {
  const nodes = root.querySelectorAll<HTMLElement>(
    "button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex='-1'])",
  );
  const out: HTMLElement[] = [];
  nodes.forEach((node) => {
    if (node.closest("[hidden]") !== null) return;
    const details = node.tagName === "SUMMARY" ? null : node.closest("details");
    if (details !== null && !details.open) return;
    out.push(node);
  });
  return out;
}

function bumpDatasetOpenCounter(root: HTMLElement, countKey: string, flagAttribute: string): void {
  const previousCount = Number(root.dataset[countKey] ?? "0");
  root.dataset[countKey] = String(previousCount + 1);
  root.setAttribute(flagAttribute, "true");
}

function dropDatasetOpenCounter(root: HTMLElement, countKey: string, flagAttribute: string): void {
  const nextCount = Math.max(0, Number(root.dataset[countKey] ?? "1") - 1);
  if (nextCount === 0) {
    delete root.dataset[countKey];
    root.removeAttribute(flagAttribute);
  } else {
    root.dataset[countKey] = String(nextCount);
  }
}

interface VoiceCredentialInputFields {
  readonly voiceBaseUrl: string;
  readonly voiceEndpointStyle: string;
  readonly voiceApiVersion: string;
  readonly voiceRealtimeAuthMode: string;
  readonly voiceApiKey: string;
  readonly voiceApiKeyHeaderName: string;
  readonly voiceModelId: string;
  readonly voiceRealtimeModelId: string;
  readonly voiceRealtimeTranscriptionModelId: string;
  readonly voiceSpeechOutputModelId: string;
  readonly voiceTimeoutMs: string;
  readonly voiceSemanticTurnDetectionConfigured: boolean;
  readonly voiceSpeechSynthesisInstructionsConfigured: boolean;
  readonly voiceOutputVoiceIdConfigured: boolean;
  readonly voiceProviderLocalityConfigured: boolean;
}

function hasVoiceCredentialInput(fields: VoiceCredentialInputFields): boolean {
  const textInputs = [
    fields.voiceBaseUrl,
    // The endpoint protocol is voice credential input like any other: without it the save stayed
    // disabled for the one correction the visible fields exist to allow (review finding on
    // #3048). In fresh mode this also makes a protocol stated with no deployment report the
    // canonical "name a deployment" error instead of being ignored.
    fields.voiceEndpointStyle,
    fields.voiceApiVersion,
    fields.voiceRealtimeAuthMode,
    fields.voiceApiKey,
    fields.voiceApiKeyHeaderName,
    fields.voiceModelId,
    fields.voiceRealtimeModelId,
    fields.voiceRealtimeTranscriptionModelId,
    fields.voiceSpeechOutputModelId,
    fields.voiceTimeoutMs,
  ];
  const configuredFlags = [
    fields.voiceSemanticTurnDetectionConfigured,
    fields.voiceSpeechSynthesisInstructionsConfigured,
    fields.voiceOutputVoiceIdConfigured,
    fields.voiceProviderLocalityConfigured,
  ];
  return textInputs.some((value) => value.trim() !== "") || configuredFlags.includes(true);
}

function hasExplicitVoiceDeployment(fields: VoiceCredentialInputFields): boolean {
  return (
    fields.voiceModelId.trim() !== "" ||
    fields.voiceRealtimeModelId.trim() !== "" ||
    fields.voiceSpeechOutputModelId.trim() !== ""
  );
}

interface DerivedSubmitFields {
  readonly parsedDeploymentNames: readonly string[];
  readonly parsedImageInputModelIds: readonly string[];
  readonly parsedWorkflowEligibleModelIds: readonly string[];
  readonly parsedTimeoutMs: number | undefined;
  readonly parsedVoiceTimeoutMs: number | undefined;
}

type GatewaySuccessMode = "standard" | "voice";

interface CoreGatewayFields {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly apiKeyHeaderName: string;
}

function hasCoreGatewayFieldInput(
  fields: CoreGatewayFields,
  derived: Pick<
    DerivedSubmitFields,
    "parsedDeploymentNames" | "parsedImageInputModelIds" | "parsedWorkflowEligibleModelIds"
  >,
): boolean {
  return (
    fields.baseUrl.trim() !== "" ||
    fields.apiKey.trim() !== "" ||
    fields.apiKeyHeaderName.trim() !== "" ||
    derived.parsedDeploymentNames.length > 0 ||
    derived.parsedImageInputModelIds.length > 0
  );
}

interface AnyGatewayCredentialFields {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly apiKeyHeaderName: string;
  readonly timeoutMs: string;
  readonly parsedDeploymentNames: readonly string[];
  readonly parsedImageInputModelIds: readonly string[];
  readonly parsedWorkflowEligibleModelIds: readonly string[];
  readonly workflowEligibleModelIdsConfigured: boolean;
  readonly voiceCredentialInput: boolean;
}

function hasAnyGatewayCredentialInput(fields: AnyGatewayCredentialFields): boolean {
  return (
    fields.baseUrl.trim() !== "" ||
    fields.apiKey.trim() !== "" ||
    fields.apiKeyHeaderName.trim() !== "" ||
    fields.timeoutMs.trim() !== "" ||
    fields.parsedDeploymentNames.length > 0 ||
    fields.parsedImageInputModelIds.length > 0 ||
    fields.workflowEligibleModelIdsConfigured ||
    fields.voiceCredentialInput
  );
}

interface CanSubmitInput {
  readonly busy: boolean;
  readonly success: string | undefined;
  readonly requiresGatewayCredentials: boolean;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly hasGatewayCredentialInput: boolean;
  readonly hasFigmaCredentialInput: boolean;
}

function computeCanSubmit(input: CanSubmitInput): boolean {
  if (input.busy || input.success !== undefined) return false;
  return input.requiresGatewayCredentials
    ? input.baseUrl.trim() !== "" && input.apiKey.trim() !== ""
    : input.hasGatewayCredentialInput || input.hasFigmaCredentialInput;
}

interface DialogCopy {
  readonly title: string;
  readonly description: string;
  readonly submitRequirements: string;
}

function computeDialogCopy(
  preserveExisting: boolean,
  connectionCheck: ConnectionCheck,
  t: GatewaySetupTranslate,
): DialogCopy {
  let description: string;
  if (connectionCheck === "unreadable") {
    description = t("gatewaySetup.ui.copy.connectionUnreadable");
  } else if (connectionCheck === "unavailable") {
    description = t("gatewaySetup.ui.copy.connectionCheckFailed");
  } else {
    description = preserveExisting
      ? t("gatewaySetup.ui.copy.descriptionUpdate")
      : t("gatewaySetup.ui.copy.descriptionSetup");
  }
  return {
    title: preserveExisting
      ? t("gatewaySetup.ui.copy.titleUpdate")
      : t("gatewaySetup.ui.copy.titleSetup"),
    description,
    submitRequirements: preserveExisting
      ? t("gatewaySetup.ui.copy.requirementsUpdate")
      : t("gatewaySetup.ui.copy.requirementsSetup"),
  };
}

function validateFoundryDeploymentNames(
  baseUrl: string,
  parsedDeploymentNames: readonly string[],
  t: GatewaySetupTranslate,
): string | undefined {
  if (isMicrosoftFoundryUrl(baseUrl) && parsedDeploymentNames.length === 0) {
    return t("gatewaySetup.ui.foundryDeploymentsRequired");
  }
  return undefined;
}

type SubmitTimeoutsResult =
  | {
      readonly ok: true;
      readonly timeoutMs: number | undefined;
      readonly voiceTimeoutMs: number | undefined;
    }
  | { readonly ok: false; readonly message: string };

function parseSubmitTimeouts(
  timeoutMs: string,
  voiceTimeoutMs: string,
  t: GatewaySetupTranslate,
): SubmitTimeoutsResult {
  try {
    return {
      ok: true,
      timeoutMs: timeoutMsFromInput(timeoutMs, t("gatewaySetup.ui.requestTimeoutLabel"), t),
      voiceTimeoutMs: timeoutMsFromInput(
        voiceTimeoutMs,
        t("gatewaySetup.ui.voiceRequestTimeoutLabel"),
        t,
      ),
    };
  } catch (error_) {
    return {
      ok: false,
      message: error_ instanceof Error ? error_.message : t("gatewaySetup.ui.timeoutInvalid"),
    };
  }
}

interface VoiceCredentialPayloadInput {
  readonly voiceBaseUrl: string;
  readonly voiceApiKey: string;
  readonly voiceApiKeyHeaderName: string;
  readonly voiceModelId: string;
  readonly voiceRealtimeModelId: string;
  readonly voiceRealtimeTranscriptionModelId: string;
  readonly voiceSupportsSemanticTurnDetection: boolean;
  readonly voiceSemanticTurnDetectionConfigured: boolean;
  readonly voiceSupportsSpeechSynthesisInstructions: boolean;
  readonly voiceSpeechSynthesisInstructionsConfigured: boolean;
  readonly voiceSpeechOutputModelId: string;
  readonly voiceOutputVoiceId: string;
  readonly voiceOutputVoiceIdConfigured: boolean;
  readonly voiceProviderLocality: VoiceProviderLocality;
  readonly voiceProviderLocalityConfigured: boolean;
  readonly voiceTimeoutMs: number | undefined;
  readonly preserveExisting: boolean;
}

// Only an EXPLICIT tuning statement travels — true sets, false clears, unconfigured leaves the
// stored template in charge; both flags are file-scoped exactly alike (#3037).
function voiceTuningPayloadFields(
  input: VoiceCredentialPayloadInput,
): Pick<
  GatewaySetupInput,
  "voiceSupportsSemanticTurnDetection" | "voiceSupportsSpeechSynthesisInstructions"
> {
  return {
    ...(input.voiceSemanticTurnDetectionConfigured
      ? { voiceSupportsSemanticTurnDetection: input.voiceSupportsSemanticTurnDetection }
      : {}),
    ...(input.voiceSpeechSynthesisInstructionsConfigured
      ? { voiceSupportsSpeechSynthesisInstructions: input.voiceSupportsSpeechSynthesisInstructions }
      : {}),
  };
}

function buildVoiceCredentialFields(
  input: VoiceCredentialPayloadInput,
): Pick<
  GatewaySetupInput,
  | "voiceBaseUrl"
  | "voiceApiKey"
  | "voiceApiKeyHeaderName"
  | "voiceSpeechToTextModelId"
  | "voiceRealtimeModelId"
  | "voiceRealtimeTranscriptionModelId"
  | "voiceSupportsSemanticTurnDetection"
  | "voiceSupportsSpeechSynthesisInstructions"
  | "voiceSpeechOutputModelId"
  | "voiceOutputVoiceId"
  | "voiceProviderLocality"
  | "voiceTimeoutMs"
> {
  const voiceBaseUrl = trimOrUndefined(input.voiceBaseUrl);
  const voiceApiKey = trimOrUndefined(input.voiceApiKey);
  const voiceApiKeyHeaderName = trimOrUndefined(input.voiceApiKeyHeaderName);
  const voiceSpeechToTextModelId = trimOrUndefined(input.voiceModelId);
  const voiceRealtimeModelId = trimOrUndefined(input.voiceRealtimeModelId);
  const voiceRealtimeTranscriptionModelId = trimOrUndefined(
    input.voiceRealtimeTranscriptionModelId,
  );
  const voiceSpeechOutputModelId = trimOrUndefined(input.voiceSpeechOutputModelId);
  const voiceOutputVoiceId = trimOrUndefined(input.voiceOutputVoiceId);
  return {
    ...(voiceBaseUrl === undefined ? {} : { voiceBaseUrl }),
    ...(voiceApiKey === undefined ? {} : { voiceApiKey }),
    ...(voiceApiKeyHeaderName === undefined ? {} : { voiceApiKeyHeaderName }),
    ...(voiceSpeechToTextModelId === undefined ? {} : { voiceSpeechToTextModelId }),
    ...(voiceRealtimeModelId === undefined ? {} : { voiceRealtimeModelId }),
    ...(voiceRealtimeTranscriptionModelId === undefined
      ? {}
      : { voiceRealtimeTranscriptionModelId }),
    ...voiceTuningPayloadFields(input),
    ...(voiceSpeechOutputModelId === undefined ? {} : { voiceSpeechOutputModelId }),
    ...(voiceOutputVoiceId === undefined || !input.voiceOutputVoiceIdConfigured
      ? {}
      : { voiceOutputVoiceId }),
    ...(!input.preserveExisting || input.voiceProviderLocalityConfigured
      ? { voiceProviderLocality: input.voiceProviderLocality }
      : {}),
    ...(input.voiceTimeoutMs === undefined ? {} : { voiceTimeoutMs: input.voiceTimeoutMs }),
  };
}

interface GatewayFormFields {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly apiKeyHeaderName: string;
  readonly timeoutMs: string;
  readonly deploymentNames: string;
  readonly imageInputModelIds: string;
  readonly imageInputModelIdsConfigured: boolean;
  /** Imported embedding-kind ids asserted to the setup route (empty when nothing was imported). */
  readonly importedEmbeddingModelIds: readonly string[];
  readonly workflowEligibleModelIds: string;
  readonly workflowEligibleModelIdsConfigured: boolean;
  readonly voiceBaseUrl: string;
  readonly voiceApiKey: string;
  readonly voiceApiKeyHeaderName: string;
  readonly voiceModelId: string;
  readonly voiceRealtimeModelId: string;
  readonly voiceRealtimeTranscriptionModelId: string;
  readonly voiceSupportsSemanticTurnDetection: boolean;
  readonly voiceSemanticTurnDetectionConfigured: boolean;
  readonly voiceSupportsSpeechSynthesisInstructions: boolean;
  readonly voiceSpeechSynthesisInstructionsConfigured: boolean;
  readonly voiceSpeechOutputModelId: string;
  readonly voiceOutputVoiceId: string;
  readonly voiceOutputVoiceIdConfigured: boolean;
  readonly voiceProviderLocality: VoiceProviderLocality;
  readonly voiceProviderLocalityConfigured: boolean;
  readonly voiceTimeoutMs: string;
  /** Voice endpoint protocol imported from a config upload (empty = nothing imported). */
  readonly importedVoiceEndpointStyle: string;
  readonly importedVoiceApiVersion: string;
  /** Operator-stated audio endpoint protocol (visible fields) — empty means "not stated". */
  readonly voiceEndpointStyle: string;
  readonly voiceApiVersion: string;
  readonly voiceRealtimeAuthMode: string;
  /**
   * The audio URL an UPLOADED protocol was declared for; empty once the operator states the
   * protocol themselves. A fresh dialog never commits an endpoint identity, so the binding —
   * not an identity transition — is what keeps an uploaded protocol from riding a retyped URL.
   */
  readonly voiceProtocolBoundBaseUrl: string;
  readonly importedVoiceRealtimeAuthMode: string;
  /** The uploaded endpoint URL the imported protocol is bound to. */
  readonly importedVoiceEndpointBaseUrl: string;
  /**
   * Generic endpoint protocol: the operator's own statement (#3638, via gatewayEndpointStyleSections
   * / GatewayApiVersionField) or one imported from a config upload, bound to its gateway URL
   * (#3042) — see importedEndpointPayload.
   */
  readonly importedEndpointStyle: string;
  readonly importedApiVersion: string;
  readonly importedEndpointBaseUrl: string;
  readonly figmaAccessToken: string;
  readonly preserveExisting: boolean;
  readonly hasStoredVoiceProvider: boolean;
  readonly storedRealtimeModelId: string | undefined;
}

// The endpoint PROTOCOL policy is the server's, not the dialog's. Four review rounds on #3048
// each corrected a client-side rule that had guessed wrong, because the dialog cannot see the
// stored provider's protocol: whether a restatement is required, and whether an api version can
// be inherited, both depend on it. The server can see it, decides on the whole request, and
// answers with named errors (GATEWAY_AZURE_ENDPOINT_REQUIRES_API_VERSION,
// GATEWAY_API_VERSION_REQUIRES_AZURE_ENDPOINT, and the migration restatement rules). What stays
// here is the dialog's own job: which fields are visible, what an upload hydrates, and what an
// endpoint change clears or restores.
function endpointMigrationValidationError(
  fields: GatewayFormFields,
  t: GatewaySetupTranslate,
): string | undefined {
  if (!fields.preserveExisting || !fields.hasStoredVoiceProvider) return undefined;
  if (fields.voiceBaseUrl.trim() === "") return undefined;
  if (
    fields.voiceApiKey.trim() !== "" &&
    fields.voiceProviderLocalityConfigured &&
    hasExplicitVoiceDeployment(fields)
  ) {
    return undefined;
  }
  return t("gatewaySetup.voice.endpointMigrationRequired");
}

function realtimeTranscriptionRequired(fields: GatewayFormFields): boolean {
  const submittedRealtime = fields.voiceRealtimeModelId.trim();
  if (submittedRealtime === "") return false;
  if (!fields.preserveExisting) return true;
  if (fields.voiceBaseUrl.trim() !== "") return true;
  return submittedRealtime !== fields.storedRealtimeModelId;
}

/**
 * Mirrors the gateway's canonicalBaseUrlIdentity: an endpoint is the SAME endpoint across
 * trailing slashes and case-insensitive origin spelling, so a semantics-preserving edit must not
 * throw the uploaded protocol away (review finding on #3046). Anything the URL parser rejects
 * falls back to the trimmed text, which keeps the comparison total.
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}

const CHAT_COMPLETIONS_SUFFIX = "/chat/completions";

// The server's normalizeBaseUrl also drops a terminal /chat/completions before comparing, so
// trimming an imported URL down to the endpoint the server would derive is NOT an endpoint
// change. A narrower client copy read it as one and dropped the imported protocol (review
// findings on #3046 and #3048). The rule is mirrored rather than imported: keiko-ui may not
// depend on keiko-model-gateway (ADR-0019), and the shape is pinned on both sides.
function normalizedEndpoint(raw: string): string {
  const trimmed = stripTrailingSlashes(raw.trim());
  return trimmed.endsWith(CHAT_COMPLETIONS_SUFFIX)
    ? stripTrailingSlashes(trimmed.slice(0, -CHAT_COMPLETIONS_SUFFIX.length))
    : trimmed;
}

// ONE identity for both sections: the generic gateway and the audio endpoint are compared by the
// same server rule (`sameBaseUrlIdentity`), so they are compared by the same rule here.
function canonicalEndpointIdentity(raw: string): string {
  const normalized = normalizedEndpoint(raw);
  try {
    return stripTrailingSlashes(new URL(normalized).href);
  } catch {
    return normalized;
  }
}

// The GENERIC protocol — hand-stated (#3638) or imported — rides only on a submit that still
// points at the endpoint it applies to: an UPLOADED protocol rides only while the form still
// points at the uploaded gateway endpoint (a manually retyped URL must not inherit the file's
// protocol, #3042; an edit that does not change the endpoint's identity keeps it, #3046). A
// HAND-STATED protocol (importedEndpointBaseUrl still empty — nothing was ever uploaded, OR the
// operator's own statement released a prior upload's binding, see setChatEndpointStyle /
// setChatApiVersion below) carries no such binding and rides with whatever endpoint is currently
// entered — including a preserve-mode blank Base URL, which means "keep the stored endpoint" and
// is therefore an endpoint too (PR #3625 review).
function importedEndpointPayload(fields: GatewayFormFields): Partial<GatewaySetupInput> {
  const submittedBaseUrl = fields.baseUrl.trim();
  // A blank URL in preserve mode means "keep the stored endpoint" (mirrors
  // statedVoiceEndpointPayload's twin rule): a hand-stated protocol applies to that endpoint and
  // must still submit. An UPLOADED protocol stays bound to its own uploaded URL, which a blank
  // field can no longer match, so it is dropped exactly like any other endpoint mismatch below.
  if (submittedBaseUrl === "") {
    return fields.preserveExisting && fields.importedEndpointBaseUrl === ""
      ? statedEndpointProtocolFields(fields)
      : {};
  }
  // An empty binding means the file declared a protocol but left the URL to the operator, so it
  // applies to whatever endpoint is entered — the same "unbound" rule the voice twin uses. The
  // imported values always come from the CURRENT file, so this can never resurrect an earlier
  // upload's protocol (review findings on #3046).
  if (
    fields.importedEndpointBaseUrl !== "" &&
    canonicalEndpointIdentity(submittedBaseUrl) !==
      canonicalEndpointIdentity(fields.importedEndpointBaseUrl)
  ) {
    return {};
  }
  return statedEndpointProtocolFields(fields);
}

function statedEndpointProtocolFields(fields: GatewayFormFields): Partial<GatewaySetupInput> {
  return {
    ...(fields.importedEndpointStyle === "" ? {} : { endpointStyle: fields.importedEndpointStyle }),
    ...(fields.importedApiVersion === "" ? {} : { apiVersion: fields.importedApiVersion }),
  };
}

// The VISIBLE protocol fields are the operator's own statement, so they ride a manual endpoint
// move — which the server refuses without one — instead of being lost with it. What they never
// do is travel to an endpoint nobody stated them for: every statement, uploaded or hand-made,
// is bound to the endpoint it was made against, and the identity reset clears both the fields
// and their binding (review findings on #3042 and #3048).
function statedVoiceEndpointPayload(fields: GatewayFormFields): Partial<GatewaySetupInput> {
  const submittedBaseUrl = fields.voiceBaseUrl.trim();
  // A blank URL in preserve mode means "keep the stored endpoint", so a statement made against
  // it is about that endpoint and must be submitted. An UPLOADED protocol carries the URL it was
  // declared for and stays behind (review finding on #3048).
  if (submittedBaseUrl === "") {
    return fields.preserveExisting && fields.voiceProtocolBoundBaseUrl === ""
      ? statedVoiceProtocolFields(fields)
      : {};
  }
  // A protocol rides only while the form still points at the endpoint it was stated for — the
  // uploaded URL for an import, the URL in the form for a hand statement (#3042, #3048).
  if (
    fields.voiceProtocolBoundBaseUrl !== "" &&
    canonicalEndpointIdentity(fields.voiceProtocolBoundBaseUrl) !==
      canonicalEndpointIdentity(submittedBaseUrl)
  ) {
    return {};
  }
  return statedVoiceProtocolFields(fields);
}

function statedVoiceProtocolFields(fields: GatewayFormFields): Partial<GatewaySetupInput> {
  return {
    ...(fields.voiceEndpointStyle === "" ? {} : { voiceEndpointStyle: fields.voiceEndpointStyle }),
    ...(fields.voiceApiVersion.trim() === ""
      ? {}
      : { voiceApiVersion: fields.voiceApiVersion.trim() }),
    ...(fields.voiceRealtimeAuthMode === ""
      ? {}
      : { voiceRealtimeAuthMode: fields.voiceRealtimeAuthMode }),
  };
}

function buildSetupGatewayPayload(
  fields: GatewayFormFields,
  derived: DerivedSubmitFields,
  voiceCredentialFields: Partial<GatewaySetupInput>,
): GatewaySetupInput {
  return {
    baseUrl: trimOrUndefined(fields.baseUrl),
    apiKey: trimOrUndefined(fields.apiKey),
    apiKeyHeaderName: trimOrUndefined(fields.apiKeyHeaderName),
    ...(derived.parsedTimeoutMs === undefined ? {} : { timeoutMs: derived.parsedTimeoutMs }),
    deploymentNames: derived.parsedDeploymentNames,
    preserveExisting: fields.preserveExisting,
    ...(derived.parsedImageInputModelIds.length === 0 && !fields.imageInputModelIdsConfigured
      ? {}
      : { imageInputModelIds: derived.parsedImageInputModelIds }),
    ...(fields.importedEmbeddingModelIds.length === 0
      ? {}
      : { embeddingModelIds: fields.importedEmbeddingModelIds }),
    ...statedVoiceEndpointPayload(fields),
    ...importedEndpointPayload(fields),
    ...(!fields.workflowEligibleModelIdsConfigured
      ? {}
      : { workflowEligibleModelIds: derived.parsedWorkflowEligibleModelIds }),
    ...voiceCredentialFields,
    ...(fields.figmaAccessToken.trim() === ""
      ? {}
      : { figmaAccessToken: fields.figmaAccessToken.trim() }),
  };
}

function voiceCredentialFieldsForMode(
  fields: GatewayFormFields,
  derived: DerivedSubmitFields,
  mode: GatewaySuccessMode,
): Partial<GatewaySetupInput> {
  if (mode === "standard") {
    return {};
  }
  return buildVoiceCredentialFields({
    voiceBaseUrl: fields.voiceBaseUrl,
    voiceApiKey: fields.voiceApiKey,
    voiceApiKeyHeaderName: fields.voiceApiKeyHeaderName,
    voiceModelId: fields.voiceModelId,
    voiceRealtimeModelId: fields.voiceRealtimeModelId,
    voiceRealtimeTranscriptionModelId: fields.voiceRealtimeTranscriptionModelId,
    voiceSupportsSemanticTurnDetection: fields.voiceSupportsSemanticTurnDetection,
    voiceSemanticTurnDetectionConfigured: fields.voiceSemanticTurnDetectionConfigured,
    voiceSupportsSpeechSynthesisInstructions: fields.voiceSupportsSpeechSynthesisInstructions,
    voiceSpeechSynthesisInstructionsConfigured: fields.voiceSpeechSynthesisInstructionsConfigured,
    voiceSpeechOutputModelId: fields.voiceSpeechOutputModelId,
    voiceOutputVoiceId: fields.voiceOutputVoiceId,
    voiceOutputVoiceIdConfigured: fields.voiceOutputVoiceIdConfigured,
    voiceProviderLocality: fields.voiceProviderLocality,
    voiceProviderLocalityConfigured: fields.voiceProviderLocalityConfigured,
    voiceTimeoutMs: derived.parsedVoiceTimeoutMs,
    preserveExisting: fields.preserveExisting,
  });
}

function figmaOnlyMessage(t: GatewaySetupTranslate, mode: GatewaySuccessMode): string {
  if (mode === "voice") {
    return t("gatewaySetup.voice.success.audioAndFigma");
  }
  return t("gatewaySetup.ui.success.figmaOnly");
}

function figmaAndGatewaySettingsMessage(
  t: GatewaySetupTranslate,
  mode: GatewaySuccessMode,
): string {
  if (mode === "voice") {
    return t("gatewaySetup.voice.success.gatewayAudioAndFigma");
  }
  return t("gatewaySetup.ui.success.gatewayAndFigma");
}

function noFigmaNoGatewayCredentialsMessage(
  t: GatewaySetupTranslate,
  mode: GatewaySuccessMode,
): string {
  if (mode === "voice") {
    return t("gatewaySetup.voice.success.audio");
  }
  return t("gatewaySetup.ui.success.gateway");
}

function figmaAndVerifiedModelsMessage(
  t: GatewaySetupTranslate,
  mode: GatewaySuccessMode,
  verifiedModelSummary: string,
  skippedSummary: string,
): string {
  if (mode === "voice") {
    return t("gatewaySetup.voice.success.verifiedAudioAndFigma", {
      verified: verifiedModelSummary,
      skipped: skippedSummary,
    });
  }
  return t("gatewaySetup.ui.success.verifiedAndFigma", {
    verified: verifiedModelSummary,
    skipped: skippedSummary,
  });
}

function verifiedModelsMessage(
  t: GatewaySetupTranslate,
  mode: GatewaySuccessMode,
  verifiedModelSummary: string,
  skippedSummary: string,
): string {
  if (mode === "voice") {
    return t("gatewaySetup.voice.success.verifiedAudio", {
      verified: verifiedModelSummary,
      skipped: skippedSummary,
    });
  }
  return t("gatewaySetup.ui.success.verified", {
    verified: verifiedModelSummary,
    skipped: skippedSummary,
  });
}

interface ResolveSuccessMessageInput {
  readonly t: GatewaySetupTranslate;
  readonly submittedFigmaCredential: boolean;
  readonly submittedGatewaySettings: boolean;
  readonly submittedGatewayCredentials: boolean;
  readonly mode: GatewaySuccessMode;
  readonly verifiedModelSummary: string;
  readonly skippedSummary: string;
}

function resolveSuccessMessage(input: ResolveSuccessMessageInput): string {
  const {
    t,
    submittedFigmaCredential,
    submittedGatewaySettings,
    submittedGatewayCredentials,
    mode,
    verifiedModelSummary,
    skippedSummary,
  } = input;
  // The discovery findings ride on EVERY success branch: a preserve-mode save that only touched
  // Figma or settings still re-ran discovery, so refusing to mention what it refused would put the
  // operator back in front of a silent green message.
  if (submittedFigmaCredential && !submittedGatewaySettings) {
    return `${figmaOnlyMessage(t, mode)}${skippedSummary}`;
  }
  if (submittedFigmaCredential && !submittedGatewayCredentials) {
    return `${figmaAndGatewaySettingsMessage(t, mode)}${skippedSummary}`;
  }
  if (!submittedFigmaCredential && !submittedGatewayCredentials) {
    return `${noFigmaNoGatewayCredentialsMessage(t, mode)}${skippedSummary}`;
  }
  if (submittedFigmaCredential) {
    return figmaAndVerifiedModelsMessage(t, mode, verifiedModelSummary, skippedSummary);
  }
  return verifiedModelsMessage(t, mode, verifiedModelSummary, skippedSummary);
}

type GatewaySubmissionOutcome =
  | { readonly kind: "validation-error"; readonly message: string }
  | { readonly kind: "embedding-preview"; readonly preview: GatewaySetupEmbeddingChangePreview }
  | {
      readonly kind: "success";
      readonly message: string;
      readonly waitForContinue: boolean;
      readonly rerankerId: string | undefined;
    };

function sendGatewaySetup(
  body: GatewaySetupInput,
  revision: string | undefined,
): Promise<GatewaySetupResponse | GatewaySetupEmbeddingChangeResponse> {
  const action: GatewaySetupEmbeddingChangeAction | undefined =
    revision === undefined ? undefined : { action: "confirm", revision };
  const payload = action === undefined ? body : { ...body, embeddingSelection: action };
  return setupGateway(payload);
}

function voiceModelValidationError(
  fields: GatewayFormFields,
  t: GatewaySetupTranslate,
): string | undefined {
  if (
    realtimeTranscriptionRequired(fields) &&
    fields.voiceRealtimeTranscriptionModelId.trim() === ""
  ) {
    return t("gatewaySetup.voice.realtimeTranscriptionRequired");
  }
  if (
    fields.voiceSpeechOutputModelId.trim() !== "" &&
    (!fields.voiceOutputVoiceIdConfigured || fields.voiceOutputVoiceId.trim() === "")
  ) {
    return t("gatewaySetup.voice.outputVoiceRequired");
  }
  return undefined;
}

function voiceRoleValidationError(
  fields: GatewayFormFields,
  t: GatewaySetupTranslate,
): string | undefined {
  if (
    fields.voiceRealtimeTranscriptionModelId.trim() !== "" &&
    fields.voiceRealtimeModelId.trim() === ""
  ) {
    return t("gatewaySetup.voice.realtimeRequired");
  }
  if (
    !fields.preserveExisting &&
    hasVoiceCredentialInput(fields) &&
    !hasExplicitVoiceDeployment(fields)
  ) {
    return t("gatewaySetup.voice.deploymentRequired");
  }
  return voiceModelValidationError(fields, t);
}

async function performGatewaySubmission(
  fields: GatewayFormFields,
  t: GatewaySetupTranslate,
  revision: string | undefined,
  gatewayCertificate?: string,
): Promise<GatewaySubmissionOutcome> {
  const parsedDeploymentNames = deploymentNamesFromInput(fields.deploymentNames);
  const foundryError = validateFoundryDeploymentNames(fields.baseUrl, parsedDeploymentNames, t);
  if (foundryError !== undefined) {
    return { kind: "validation-error", message: foundryError };
  }
  const endpointMigrationError = endpointMigrationValidationError(fields, t);
  if (endpointMigrationError !== undefined) {
    return { kind: "validation-error", message: endpointMigrationError };
  }
  const voiceError = voiceRoleValidationError(fields, t);
  if (voiceError !== undefined) {
    return { kind: "validation-error", message: voiceError };
  }
  const timeoutsResult = parseSubmitTimeouts(fields.timeoutMs, fields.voiceTimeoutMs, t);
  if (!timeoutsResult.ok) {
    return { kind: "validation-error", message: timeoutsResult.message };
  }
  const derived: DerivedSubmitFields = {
    parsedDeploymentNames,
    parsedImageInputModelIds: deploymentNamesFromInput(fields.imageInputModelIds),
    parsedWorkflowEligibleModelIds: deploymentNamesFromInput(fields.workflowEligibleModelIds),
    parsedTimeoutMs: timeoutsResult.timeoutMs,
    parsedVoiceTimeoutMs: timeoutsResult.voiceTimeoutMs,
  };
  const successMode: GatewaySuccessMode = hasVoiceCredentialInput(fields) ? "voice" : "standard";
  const voiceCredentialFields = voiceCredentialFieldsForMode(fields, derived, successMode);
  const submittedGatewayCredentials =
    !fields.preserveExisting || hasCoreGatewayFieldInput(fields, derived);
  const submittedGatewaySettings =
    submittedGatewayCredentials ||
    derived.parsedTimeoutMs !== undefined ||
    fields.imageInputModelIdsConfigured ||
    fields.workflowEligibleModelIdsConfigured;
  const submittedFigmaCredential = fields.figmaAccessToken.trim() !== "";
  const result = await sendGatewaySetup(
    {
      ...buildSetupGatewayPayload(fields, derived, voiceCredentialFields),
      ...(gatewayCertificate === undefined ? {} : { gatewayCertificate }),
    },
    revision,
  );
  if (!result.ok) return { kind: "embedding-preview", preview: result.embeddingChange };
  const count = result.testedModelIds.length;
  const verified = t(
    count === 1 ? "gatewaySetup.ui.verifiedModels.one" : "gatewaySetup.ui.verifiedModels.other",
    { count },
  );
  const verifiedModelSummary =
    count === 0 ? verified : `${verified}: ${result.testedModelIds.join(", ")}`;
  return {
    kind: "success",
    message: resolveSuccessMessage({
      t,
      submittedFigmaCredential,
      submittedGatewaySettings,
      submittedGatewayCredentials,
      mode: successMode,
      verifiedModelSummary,
      skippedSummary:
        skippedModelSummary(result.skippedModelIds ?? []) + unusableModelSummary(t, result),
    }),
    rerankerId: result.config.reranker?.modelId,
    waitForContinue: !fields.preserveExisting || reportedModelCount(result) > 0,
  };
}

async function savedModelCatalog(signal: AbortSignal): ReturnType<typeof fetchModels> {
  // A pre-save request may still be shared by the shell. Read the newly saved selection.
  const catalog = await fetchModels(newClientCorrelationId());
  if (signal.aborted || !catalog.startupReadinessPending) return catalog;
  return fetchModels(undefined, false, { waitForStartup: true, signal });
}

// Use the saved catalog's selections. A model that answered a probe need not be the selected one.
function SetupRoles({ rerankerId }: { readonly rerankerId: string | undefined }): ReactNode {
  const t = useGatewaySetupTranslate();
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof fetchModels>> | null>();
  useEffect(() => {
    const controller = new AbortController();
    void savedModelCatalog(controller.signal).then(
      (models) => {
        if (!controller.signal.aborted) setCatalog(models);
      },
      () => {
        if (!controller.signal.aborted) setCatalog(null);
      },
    );
    return (): void => controller.abort();
  }, []);
  if (catalog === undefined) {
    return <span style={NATIVE_BLOCK_STYLE}>{t("gatewaySetup.roles.checking")}</span>;
  }
  if (catalog === null) {
    return <span style={NATIVE_BLOCK_STYLE}>{t("gatewaySetup.roles.unavailable")}</span>;
  }
  const chat = catalog.newChatModelId ?? t("gatewaySetup.roles.noChat");
  const search = catalog.embeddingModelId ?? t("gatewaySetup.roles.noSearch");
  const reranker = rerankerId ?? t("gatewaySetup.roles.off");
  return (
    <>
      <span style={NATIVE_BLOCK_STYLE}>{t("gatewaySetup.roles.chat", { model: chat })}</span>
      <span style={NATIVE_BLOCK_STYLE}>{t("gatewaySetup.roles.search", { model: search })}</span>
      <span style={NATIVE_BLOCK_STYLE}>
        {t("gatewaySetup.roles.reranker", { model: reranker })}
      </span>
    </>
  );
}

function reportedModelCount(result: GatewaySetupResponse): number {
  return (
    (result.skippedModelIds ?? []).length +
    (result.unsupportedModels ?? []).length +
    (result.droppedEmbeddingModelIds ?? []).length +
    (result.unverifiedEmbeddingModelIds ?? []).length +
    (result.unverifiedChatModelIds ?? []).length
  );
}

interface GatewayPreservableFieldProps {
  readonly preserveExisting: boolean;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

interface GatewayValueFieldProps {
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

function GatewayFieldShell({
  className,
  label,
  children,
}: {
  readonly className: string;
  readonly label: ReactNode;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <label className={className}>
      <span>{label}</span>
      {children}
    </label>
  );
}

interface GatewayBaseUrlFieldProps {
  readonly preserveExisting: boolean;
  readonly value: string;
  readonly disabled: boolean;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

function pasteCredentialWithoutWhitespace(
  event: ClipboardEvent<HTMLInputElement>,
  onChange: Dispatch<SetStateAction<string>>,
): void {
  const pasted = event.clipboardData.getData("text");
  const sanitized = pasted.replace(/\s/gu, "");
  if (sanitized === pasted) return;

  event.preventDefault();
  const input = event.currentTarget;
  input.setRangeText(sanitized);
  onChange(input.value);
}

function GatewayBaseUrlField({
  preserveExisting,
  value,
  disabled,
  inputRef,
  onChange,
}: GatewayBaseUrlFieldProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <GatewayFieldShell
      className="gw-field gw-span-2"
      label={
        <>
          {t("gatewaySetup.ui.baseUrl")}{" "}
          {preserveExisting ? (
            <span className="dlg-opt">{t("gatewaySetup.ui.leaveBlankToKeep")}</span>
          ) : null}
        </>
      }
    >
      <input
        className="gw-input mono"
        value={value}
        placeholder={
          preserveExisting
            ? t("gatewaySetup.ui.baseUrlReplacePlaceholder")
            : "https://llm-gateway.example.com/v1"
        }
        autoComplete="off"
        disabled={disabled}
        ref={inputRef}
        onChange={(event) => onChange(event.target.value)}
        onPaste={
          preserveExisting
            ? undefined
            : (event): void => pasteCredentialWithoutWhitespace(event, onChange)
        }
      />
    </GatewayFieldShell>
  );
}

interface GatewayApiKeyFieldProps extends GatewayPreservableFieldProps {
  readonly secretsNoteId: string;
}

function GatewayApiKeyField({
  preserveExisting,
  value,
  disabled,
  onChange,
  secretsNoteId,
}: GatewayApiKeyFieldProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.ui.apiToken")}{" "}
          {preserveExisting ? (
            <span className="dlg-opt">{t("gatewaySetup.ui.leaveBlankToKeep")}</span>
          ) : null}
        </>
      }
    >
      <input
        className="gw-input mono"
        type="password"
        value={value}
        aria-describedby={secretsNoteId}
        placeholder={
          preserveExisting
            ? t("gatewaySetup.ui.apiTokenReplacePlaceholder")
            : t("gatewaySetup.ui.apiTokenPlaceholder")
        }
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onPaste={
          preserveExisting
            ? undefined
            : (event): void => pasteCredentialWithoutWhitespace(event, onChange)
        }
      />
    </GatewayFieldShell>
  );
}

function GatewayApiKeyHeaderField({
  preserveExisting,
  value,
  disabled,
  onChange,
}: GatewayPreservableFieldProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.ui.apiKeyHeader")}{" "}
          <span className="dlg-opt">{t("common.optional")}</span>
        </>
      }
    >
      <input
        className="gw-input mono"
        value={value}
        placeholder={
          preserveExisting ? t("gatewaySetup.ui.headerPreservePlaceholder") : "Authorization"
        }
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

// #3638: manual twin of VoiceApiVersionField for the generic (chat/embedding) connection. A
// single base URL field does not remove the need for identity binding — importedEndpointStyle
// and importedApiVersion also carry an UPLOADED protocol, so typing here must still release that
// binding (onChange is wired to setChatApiVersion, not the raw state setter), or a value stated
// after the Base URL was edited away from the uploaded one stayed gated on the stale upload
// (review findings on PR #3625).
function GatewayApiVersionField({ value, disabled, onChange }: GatewayValueFieldProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.gateway.apiVersion.label")}{" "}
          <span className="dlg-opt">{t("gatewaySetup.gateway.apiVersion.azureOnly")}</span>
        </>
      }
    >
      <input
        className="gw-input"
        value={value}
        disabled={disabled}
        placeholder="2025-04-01-preview"
        onChange={(event) => onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

function GatewayTimeoutField({
  preserveExisting,
  value,
  disabled,
  onChange,
}: GatewayPreservableFieldProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.ui.requestTimeout")}{" "}
          <span className="dlg-opt">{t("common.optional")}</span>
        </>
      }
    >
      <input
        className="gw-input mono"
        inputMode="numeric"
        value={value}
        placeholder={preserveExisting ? t("gatewaySetup.ui.timeoutPreservePlaceholder") : "120000"}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

function GatewayDeploymentNamesField({
  value,
  disabled,
  onChange,
}: GatewayValueFieldProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <label className="gw-field">
      <span>{t("gatewaySetup.ui.deploymentNames")}</span>
      <textarea
        className="gw-input gw-textarea mono"
        value={value}
        placeholder={t("gatewaySetup.ui.deploymentNamesPlaceholder")}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function GatewayImageInputModelsField({
  value,
  disabled,
  onChange,
}: GatewayValueFieldProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.ui.imageInputModels")}{" "}
          <span className="dlg-opt">{t("common.optional")}</span>
        </>
      }
    >
      <textarea
        className="gw-input gw-textarea mono"
        value={value}
        placeholder={t("gatewaySetup.ui.imageInputModelsPlaceholder")}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

interface GatewayWorkflowEligibleModelsFieldProps extends GatewayValueFieldProps {
  readonly t: GatewaySetupTranslate;
}

function GatewayWorkflowEligibleModelsField({
  t,
  value,
  disabled,
  onChange,
}: GatewayWorkflowEligibleModelsFieldProps): ReactNode {
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.workflowEligibleModels")}{" "}
          <span className="dlg-opt">{t("common.optional")}</span>
        </>
      }
    >
      <textarea
        className="gw-input gw-textarea mono"
        value={value}
        placeholder={t("gatewaySetup.workflowEligibleModelsPlaceholder")}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

// #3638: the generic (chat/embedding) connection's own endpoint protocol, split out of
// GatewayFieldsSection so that function stays under the repository's max-lines-per-function
// ceiling (AGENTS.md §6) — the same reason most of this dialog's fields are their own component.
// Picks its slice directly from GatewayFieldsSectionProps (rather than its own free-standing
// shape) so the two can never drift apart; GatewayFieldsSection spreads its whole `props`.
type GatewayEndpointProtocolFieldsProps = Pick<
  GatewayFieldsSectionProps,
  "endpointStyleLabelId" | "endpointStyle" | "setEndpointStyle" | "apiVersion" | "setApiVersion"
> & { readonly disabled: boolean };

function GatewayEndpointProtocolFields({
  endpointStyleLabelId,
  endpointStyle,
  setEndpointStyle,
  apiVersion,
  setApiVersion,
  disabled,
}: GatewayEndpointProtocolFieldsProps): ReactNode {
  return (
    <>
      <VoiceProtocolSelectField
        labelId={endpointStyleLabelId}
        labelKey="gatewaySetup.gateway.endpointStyle.label"
        sections={gatewayEndpointStyleSections}
        value={endpointStyle}
        disabled={disabled}
        onChange={setEndpointStyle}
      />
      <GatewayApiVersionField value={apiVersion} disabled={disabled} onChange={setApiVersion} />
    </>
  );
}

interface GatewayFieldsSectionProps {
  readonly t: GatewaySetupTranslate;
  readonly secretsNoteId: string;
  readonly preserveExisting: boolean;
  readonly busy: boolean;
  readonly success: string | undefined;
  readonly baseUrl: string;
  readonly setBaseUrl: Dispatch<SetStateAction<string>>;
  readonly baseUrlRef: RefObject<HTMLInputElement | null>;
  readonly apiKey: string;
  readonly setApiKey: Dispatch<SetStateAction<string>>;
  readonly apiKeyHeaderName: string;
  readonly setApiKeyHeaderName: Dispatch<SetStateAction<string>>;
  /** #3638: the generic connection's own endpoint protocol — see gatewayEndpointStyleSections. */
  readonly endpointStyleLabelId: string;
  readonly endpointStyle: string;
  readonly setEndpointStyle: (next: string) => void;
  readonly apiVersion: string;
  readonly setApiVersion: Dispatch<SetStateAction<string>>;
  readonly timeoutMs: string;
  readonly setTimeoutMs: Dispatch<SetStateAction<string>>;
  readonly deploymentNames: string;
  readonly setDeploymentNames: Dispatch<SetStateAction<string>>;
  readonly imageInputModelIds: string;
  readonly setImageInputModelIds: Dispatch<SetStateAction<string>>;
  readonly workflowEligibleModelIds: string;
  readonly setWorkflowEligibleModelIds: Dispatch<SetStateAction<string>>;
}

function GatewayFieldsSection(props: GatewayFieldsSectionProps): ReactNode {
  const disabled = props.busy || props.success !== undefined;
  return (
    <div className="gw-grid">
      <GatewayBaseUrlField
        preserveExisting={props.preserveExisting}
        value={props.baseUrl}
        disabled={disabled}
        inputRef={props.baseUrlRef}
        onChange={props.setBaseUrl}
      />
      <GatewayApiKeyField
        preserveExisting={props.preserveExisting}
        value={props.apiKey}
        disabled={disabled}
        onChange={props.setApiKey}
        secretsNoteId={props.secretsNoteId}
      />
      <GatewayApiKeyHeaderField
        preserveExisting={props.preserveExisting}
        value={props.apiKeyHeaderName}
        disabled={disabled}
        onChange={props.setApiKeyHeaderName}
      />
      <GatewayEndpointProtocolFields {...props} disabled={disabled} />
      <GatewayTimeoutField
        preserveExisting={props.preserveExisting}
        value={props.timeoutMs}
        disabled={disabled}
        onChange={props.setTimeoutMs}
      />
      <GatewayDeploymentNamesField
        value={props.deploymentNames}
        disabled={disabled}
        onChange={props.setDeploymentNames}
      />
      <GatewayImageInputModelsField
        value={props.imageInputModelIds}
        disabled={disabled}
        onChange={props.setImageInputModelIds}
      />
      <GatewayWorkflowEligibleModelsField
        t={props.t}
        value={props.workflowEligibleModelIds}
        disabled={disabled}
        onChange={props.setWorkflowEligibleModelIds}
      />
    </div>
  );
}

interface GatewayStoredCredentialsProps {
  readonly storedApiKeyHeaderName: string | undefined;
  readonly visibleModelNames: readonly string[];
  readonly hiddenModelCount: number;
  readonly fields: ReactNode;
}

function GatewayStoredCredentials({
  storedApiKeyHeaderName,
  visibleModelNames,
  hiddenModelCount,
  fields,
}: GatewayStoredCredentialsProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <>
      <div className="gw-current" aria-label={t("gatewaySetup.ui.storedAria")}>
        <div className="gw-current-row">
          <span>{t("gatewaySetup.ui.gatewayUrl")}</span>
          <strong>{t("gatewaySetup.ui.stored")}</strong>
        </div>
        <div className="gw-current-row">
          <span>{t("gatewaySetup.ui.apiToken")}</span>
          <strong className="mono">••••••••••••</strong>
        </div>
        <div className="gw-current-row">
          <span>{t("gatewaySetup.ui.apiKeyHeader")}</span>
          <strong className="mono">{storedApiKeyHeaderName ?? "authorization"}</strong>
        </div>
        <div className="gw-current-models">
          <span>{t("gatewaySetup.ui.configuredModels")}</span>
          <div className="gw-model-chips">
            {visibleModelNames.length === 0 ? (
              <strong>{t("gatewaySetup.ui.stored")}</strong>
            ) : (
              visibleModelNames.map((modelId) => (
                <strong key={modelId} className="mono">
                  {modelId}
                </strong>
              ))
            )}
            {hiddenModelCount > 0 ? <strong>+{hiddenModelCount.toString()}</strong> : null}
          </div>
        </div>
      </div>
      <details className="gw-replace">
        <DisclosureSummary>{t("gatewaySetup.ui.replaceGateway")}</DisclosureSummary>
        {fields}
      </details>
    </>
  );
}

interface GatewayModelSectionProps {
  readonly preserveExisting: boolean;
  readonly storedApiKeyHeaderName: string | undefined;
  readonly visibleModelNames: readonly string[];
  readonly hiddenModelCount: number;
  readonly fields: ReactNode;
}

function GatewayModelSection({
  preserveExisting,
  storedApiKeyHeaderName,
  visibleModelNames,
  hiddenModelCount,
  fields,
}: GatewayModelSectionProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <section className="gw-section" aria-labelledby="gw-model-section-title">
      <div className="gw-section-head">
        <div>
          <h2 id="gw-model-section-title">{t("gatewaySetup.ui.modelGateway")}</h2>
          <p>
            {preserveExisting
              ? t("gatewaySetup.ui.blankKeepsStored")
              : t("gatewaySetup.ui.baseUrlAndTokenRequired")}
          </p>
        </div>
      </div>
      {preserveExisting ? (
        <GatewayStoredCredentials
          storedApiKeyHeaderName={storedApiKeyHeaderName}
          visibleModelNames={visibleModelNames}
          hiddenModelCount={hiddenModelCount}
          fields={fields}
        />
      ) : (
        fields
      )}
    </section>
  );
}

interface VoiceGuidanceNoteProps {
  readonly t: GatewaySetupTranslate;
  readonly preserveExisting: boolean;
  readonly storedModels: readonly ModelCapability[];
  readonly voiceModelId: string;
  readonly voiceRealtimeModelId: string;
  readonly voiceRealtimeTranscriptionModelId: string;
  readonly voiceSpeechOutputModelId: string;
  readonly voiceOutputVoiceId: string;
}

function hasCompleteRealtimeSelection(
  modelId: string,
  transcriptionId: string,
  preserveExisting: boolean,
  storedModels: readonly ModelCapability[],
): boolean {
  const selected = modelId.trim();
  if (selected !== "" && transcriptionId.trim() !== "") return true;
  if (!preserveExisting) return false;
  return storedModels.some(
    (model) =>
      (selected === "" || model.id === selected) &&
      isCompleteRealtimeVoiceCapability({
        ...model,
        realtimeTranscriptionModel: transcriptionId.trim() || model.realtimeTranscriptionModel,
      }),
  );
}

function hasStoredOutputVoice(
  preserveExisting: boolean,
  modelId: string,
  storedModels: readonly ModelCapability[],
): boolean {
  const selected = modelId.trim();
  return (
    preserveExisting &&
    storedModels.some(
      (model) =>
        model.kind === "voice" &&
        model.supportsSpeechOutput === true &&
        (model.supportedVoicePersonas?.length ?? 0) > 0 &&
        (selected === "" || model.id === selected),
    )
  );
}

function VoiceGuidanceNote({
  t,
  preserveExisting,
  storedModels,
  voiceModelId,
  voiceRealtimeModelId,
  voiceRealtimeTranscriptionModelId,
  voiceSpeechOutputModelId,
  voiceOutputVoiceId,
}: VoiceGuidanceNoteProps): ReactNode {
  const speechInput = voiceCapabilitySelected(
    voiceModelId,
    preserveExisting,
    storedModels,
    "supportsSpeechInput",
  );
  const speechOutput = voiceCapabilitySelected(
    voiceSpeechOutputModelId,
    preserveExisting,
    storedModels,
    "supportsSpeechOutput",
  );
  const nativeRealtime = hasCompleteRealtimeSelection(
    voiceRealtimeModelId,
    voiceRealtimeTranscriptionModelId,
    preserveExisting,
    storedModels,
  );
  const storedOutputVoice = hasStoredOutputVoice(
    preserveExisting,
    voiceSpeechOutputModelId,
    storedModels,
  );
  const readAloud = speechOutput && (voiceOutputVoiceId.trim() !== "" || storedOutputVoice);
  return (
    <div className="gw-note gw-span-2">
      {t("gatewaySetup.voice.guidance")}
      <br />
      {t("gatewaySetup.voice.selectedCapabilities", {
        dictate: t(speechInput ? "common.on" : "common.off"),
        digitalVoice: t(readAloud && (nativeRealtime || speechInput) ? "common.on" : "common.off"),
        readAloud: t(readAloud ? "common.on" : "common.off"),
      })}
    </div>
  );
}

interface VoiceTextFieldProps {
  readonly label: string;
  readonly hint: string;
  readonly placeholder: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

function VoiceTextField(props: VoiceTextFieldProps): ReactNode {
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {props.label} <span className="dlg-opt">{props.hint}</span>
        </>
      }
    >
      <input
        className="gw-input mono"
        value={props.value}
        placeholder={props.placeholder}
        autoComplete="off"
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

interface VoiceDictateDeploymentFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

function VoiceDictateDeploymentField({ t, ...rest }: VoiceDictateDeploymentFieldProps): ReactNode {
  return (
    <VoiceTextField
      {...rest}
      label={t("gatewaySetup.voice.dictateDeployment")}
      hint={t("common.optional")}
      placeholder="your-transcription-deployment"
    />
  );
}

interface VoiceRealtimeDeploymentFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
  readonly onBlur?: (() => void) | undefined;
}

function VoiceRealtimeDeploymentField({
  t,
  value,
  disabled,
  onChange,
  onBlur,
}: VoiceRealtimeDeploymentFieldProps): ReactNode {
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.voice.realtimeDeployment")}{" "}
          <span className="dlg-opt">{t("common.optional")}</span>
        </>
      }
    >
      <input
        className="gw-input mono"
        value={value}
        placeholder="your-realtime-deployment"
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
      />
    </GatewayFieldShell>
  );
}

function VoiceRealtimeTranscriptionDeploymentField({
  t,
  value,
  disabled,
  requiredForRealtime,
  onChange,
}: Omit<VoiceRealtimeDeploymentFieldProps, "onBlur"> & {
  readonly requiredForRealtime: boolean;
}): ReactNode {
  return (
    <label className="gw-field">
      <span>
        {t("gatewaySetup.voice.realtimeTranscriptionDeployment")}{" "}
        <span className="dlg-opt">
          {requiredForRealtime
            ? t("gatewaySetup.voice.realtimeTranscriptionRequiredLabel")
            : t("common.optional")}
        </span>
      </span>
      <input
        className="gw-input mono"
        value={value}
        placeholder={t("gatewaySetup.voice.realtimeTranscriptionDeploymentPlaceholder")}
        autoComplete="off"
        disabled={disabled}
        aria-required={requiredForRealtime}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

interface VoiceSpeechOutputDeploymentFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
  readonly onBlur: () => void;
}

function VoiceSpeechOutputDeploymentField({
  t,
  value,
  disabled,
  onChange,
  onBlur,
}: VoiceSpeechOutputDeploymentFieldProps): ReactNode {
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.voice.speechOutputDeployment")}{" "}
          <span className="dlg-opt">{t("common.optional")}</span>
        </>
      }
    >
      <input
        className="gw-input mono"
        value={value}
        placeholder="your-speech-output-deployment"
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
      />
    </GatewayFieldShell>
  );
}

interface VoiceOutputVoiceFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

function VoiceOutputVoiceField({ t, ...rest }: VoiceOutputVoiceFieldProps): ReactNode {
  return (
    <VoiceTextField
      {...rest}
      label={t("gatewaySetup.voice.outputVoice")}
      hint={t("gatewaySetup.voice.outputVoiceHint")}
      placeholder="provider-voice-id"
    />
  );
}

interface VoiceProviderLocalityFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly labelId: string;
  readonly value: VoiceProviderLocality;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<VoiceProviderLocality>>;
}

function VoiceProviderLocalityField({
  t,
  labelId,
  value,
  disabled,
  onChange,
}: VoiceProviderLocalityFieldProps): ReactNode {
  return (
    <div className="gw-field">
      <span id={labelId}>
        {t("gatewaySetup.ui.providerLocality")}{" "}
        <span className="dlg-opt">{t("common.optional")}</span>
      </span>
      <KeikoSelect
        ariaLabelledBy={labelId}
        menuTitle={t("gatewaySetup.ui.providerLocality")}
        sections={voiceProviderLocalitySections(t)}
        showMenuHeader={false}
        triggerClassName="gw-input gw-provider-locality-select"
        menuClassName="gw-provider-locality-menu"
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (isVoiceProviderLocality(next)) onChange(next);
        }}
      />
    </div>
  );
}

interface VoiceEndpointStyleFieldProps {
  readonly labelId: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (next: string) => void;
}

interface VoiceProtocolSelectFieldProps {
  readonly labelId: string;
  readonly labelKey: MessageKey | OptionalWidgetMessageKey;
  readonly sections: (
    t: GatewaySetupTranslate,
  ) => readonly [
    { readonly options: readonly { readonly value: string; readonly label: string }[] },
  ];
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (next: string) => void;
}

// The endpoint style and the realtime auth mode are the same control with a different option
// list: one optional protocol select, labelled by its own catalog key. The server refuses an
// audio endpoint move that leaves either unstated, so the operator needs a way to state both
// (review findings on #3048).
function VoiceProtocolSelectField({
  labelId,
  labelKey,
  sections,
  value,
  disabled,
  onChange,
}: VoiceProtocolSelectFieldProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <div className="gw-field">
      <span id={labelId}>
        {t(labelKey)} <span className="dlg-opt">{t("gatewaySetup.voice.protocol.optional")}</span>
      </span>
      <KeikoSelect
        ariaLabelledBy={labelId}
        menuTitle={t(labelKey)}
        sections={sections(t)}
        showMenuHeader={false}
        triggerClassName="gw-input gw-provider-locality-select"
        menuClassName="gw-provider-locality-menu"
        value={value}
        disabled={disabled}
        onValueChange={onChange}
      />
    </div>
  );
}

interface VoiceApiVersionFieldProps {
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

function VoiceApiVersionField({ value, disabled, onChange }: VoiceApiVersionFieldProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.voice.apiVersion.label")}{" "}
          <span className="dlg-opt">{t("gatewaySetup.voice.apiVersion.azureOnly")}</span>
        </>
      }
    >
      <input
        className="gw-input"
        value={value}
        disabled={disabled}
        placeholder="2025-04-01-preview"
        onChange={(event) => onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

interface VoiceEndpointUrlFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly preserveExisting: boolean;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
  readonly onBlur: () => void;
}

function VoiceEndpointUrlField({
  t,
  preserveExisting,
  value,
  disabled,
  onChange,
  onBlur,
}: VoiceEndpointUrlFieldProps): ReactNode {
  return (
    <GatewayFieldShell
      className="gw-field gw-span-2"
      label={
        <>
          {t("gatewaySetup.voice.endpointUrl")}{" "}
          {preserveExisting ? (
            <span className="dlg-opt">{t("gatewaySetup.voice.preserveExistingHint")}</span>
          ) : null}
        </>
      }
    >
      <input
        className="gw-input mono"
        value={value}
        placeholder={
          preserveExisting
            ? t("gatewaySetup.voice.endpointReplacePlaceholder")
            : "https://voice-gateway.example.com/openai/v1"
        }
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
      />
    </GatewayFieldShell>
  );
}

interface VoiceCredentialFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly preserveExisting: boolean;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

function VoiceCredentialField({
  t,
  preserveExisting,
  value,
  disabled,
  onChange,
}: VoiceCredentialFieldProps): ReactNode {
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.voice.credential")}{" "}
          {preserveExisting ? (
            <span className="dlg-opt">{t("gatewaySetup.voice.preserveExistingHint")}</span>
          ) : null}
        </>
      }
    >
      <input
        className="gw-input mono"
        type="password"
        value={value}
        placeholder={
          preserveExisting
            ? t("gatewaySetup.voice.credentialReplacePlaceholder")
            : t("gatewaySetup.voice.credentialPlaceholder")
        }
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

interface VoiceAuthHeaderFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly preserveExisting: boolean;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

function VoiceAuthHeaderField({
  t,
  preserveExisting,
  value,
  disabled,
  onChange,
}: VoiceAuthHeaderFieldProps): ReactNode {
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.voice.authHeader")}{" "}
          <span className="dlg-opt">{t("common.advanced")}</span>
        </>
      }
    >
      <input
        className="gw-input mono"
        value={value}
        placeholder={
          preserveExisting ? t("gatewaySetup.voice.authHeaderPreservePlaceholder") : "api-key"
        }
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

interface VoiceTimeoutFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly preserveExisting: boolean;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: Dispatch<SetStateAction<string>>;
}

function VoiceTimeoutField({
  t,
  preserveExisting,
  value,
  disabled,
  onChange,
}: VoiceTimeoutFieldProps): ReactNode {
  return (
    <GatewayFieldShell
      className="gw-field"
      label={
        <>
          {t("gatewaySetup.voice.timeout")} <span className="dlg-opt">{t("common.advanced")}</span>
        </>
      }
    >
      <input
        className="gw-input mono"
        inputMode="numeric"
        value={value}
        placeholder={
          preserveExisting ? t("gatewaySetup.voice.timeoutPreservePlaceholder") : "30000"
        }
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </GatewayFieldShell>
  );
}

interface VoiceDeploymentFieldsProps {
  readonly t: GatewaySetupTranslate;
  readonly preserveExisting: boolean;
  readonly storedModels: readonly ModelCapability[];
  readonly voiceModelId: string;
  readonly setVoiceModelId: Dispatch<SetStateAction<string>>;
  readonly voiceRealtimeModelId: string;
  readonly voiceRealtimeTranscriptionModelId: string;
  readonly voiceSpeechOutputModelId: string;
  readonly setVoiceSpeechOutputModelId: Dispatch<SetStateAction<string>>;
  readonly commitVoiceSpeechOutputModelId: () => void;
  readonly voiceOutputVoiceId: string;
  readonly setVoiceOutputVoiceId: Dispatch<SetStateAction<string>>;
  readonly disabled: boolean;
}

interface VoiceSemanticTurnDetectionFieldProps {
  readonly t: GatewaySetupTranslate;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (enabled: boolean) => void;
}

function VoiceSemanticTurnDetectionField({
  t,
  checked,
  disabled,
  onChange,
}: VoiceSemanticTurnDetectionFieldProps): ReactNode {
  return (
    <label className="gw-field gw-span-2">
      <span>
        {t("gatewaySetup.voice.semanticTurnDetection")}{" "}
        <span className="dlg-opt">{t("common.advanced")}</span>
      </span>
      <span className="gw-note">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />{" "}
        {t("gatewaySetup.voice.semanticTurnDetectionHint")}
      </span>
    </label>
  );
}

function VoiceDeploymentFields(props: VoiceDeploymentFieldsProps): ReactNode {
  return (
    <>
      <VoiceGuidanceNote
        t={props.t}
        preserveExisting={props.preserveExisting}
        storedModels={props.storedModels}
        voiceModelId={props.voiceModelId}
        voiceRealtimeModelId={props.voiceRealtimeModelId}
        voiceRealtimeTranscriptionModelId={props.voiceRealtimeTranscriptionModelId}
        voiceSpeechOutputModelId={props.voiceSpeechOutputModelId}
        voiceOutputVoiceId={props.voiceOutputVoiceId}
      />
      <VoiceDictateDeploymentField
        t={props.t}
        value={props.voiceModelId}
        disabled={props.disabled}
        onChange={props.setVoiceModelId}
      />
      <VoiceSpeechOutputDeploymentField
        t={props.t}
        value={props.voiceSpeechOutputModelId}
        disabled={props.disabled}
        onChange={props.setVoiceSpeechOutputModelId}
        onBlur={props.commitVoiceSpeechOutputModelId}
      />
      <VoiceOutputVoiceField
        t={props.t}
        value={props.voiceOutputVoiceId}
        disabled={props.disabled}
        onChange={props.setVoiceOutputVoiceId}
      />
    </>
  );
}

function VoiceAdvancedDeploymentFields(
  props: VoiceFieldsSectionProps & { readonly disabled: boolean },
): ReactNode {
  return (
    <>
      <VoiceRealtimeDeploymentField
        t={props.t}
        value={props.voiceRealtimeModelId}
        disabled={props.disabled}
        onChange={props.setVoiceRealtimeModelId}
        onBlur={props.commitVoiceRealtimeModelId}
      />
      <VoiceRealtimeTranscriptionDeploymentField
        t={props.t}
        value={props.voiceRealtimeTranscriptionModelId}
        disabled={props.disabled}
        requiredForRealtime={props.voiceRealtimeModelId.trim() !== ""}
        onChange={props.setVoiceRealtimeTranscriptionModelId}
      />
      <VoiceSemanticTurnDetectionField
        t={props.t}
        checked={props.voiceSupportsSemanticTurnDetection}
        disabled={props.disabled}
        onChange={props.setVoiceSupportsSemanticTurnDetection}
      />
      <VoiceProviderLocalityField
        t={props.t}
        labelId={props.voiceProviderLocalityLabelId}
        value={props.voiceProviderLocality}
        disabled={props.disabled}
        onChange={props.setVoiceProviderLocality}
      />
      <VoiceProtocolSelectField
        labelId={props.voiceEndpointStyleLabelId}
        labelKey="gatewaySetup.voice.endpointStyle.label"
        sections={voiceEndpointStyleSections}
        value={props.voiceEndpointStyle}
        disabled={props.disabled}
        onChange={props.setVoiceEndpointStyle}
      />
      <VoiceApiVersionField
        value={props.voiceApiVersion}
        disabled={props.disabled}
        onChange={props.setVoiceApiVersion}
      />
      <VoiceProtocolSelectField
        labelId={props.voiceRealtimeAuthModeLabelId}
        labelKey="gatewaySetup.voice.realtimeAuthMode.label"
        sections={voiceRealtimeAuthModeSections}
        value={props.voiceRealtimeAuthMode}
        disabled={props.disabled}
        onChange={props.setVoiceRealtimeAuthMode}
      />
    </>
  );
}

interface VoiceConnectionFieldsProps {
  readonly t: GatewaySetupTranslate;
  readonly preserveExisting: boolean;
  readonly voiceBaseUrl: string;
  readonly setVoiceBaseUrl: Dispatch<SetStateAction<string>>;
  readonly commitVoiceBaseUrl: () => void;
  readonly voiceApiKey: string;
  readonly setVoiceApiKey: Dispatch<SetStateAction<string>>;
  readonly voiceApiKeyHeaderName: string;
  readonly setVoiceApiKeyHeaderName: Dispatch<SetStateAction<string>>;
  readonly voiceTimeoutMs: string;
  readonly setVoiceTimeoutMs: Dispatch<SetStateAction<string>>;
  readonly disabled: boolean;
}

function VoiceConnectionFields(props: VoiceConnectionFieldsProps): ReactNode {
  return (
    <>
      <VoiceEndpointUrlField
        t={props.t}
        preserveExisting={props.preserveExisting}
        value={props.voiceBaseUrl}
        disabled={props.disabled}
        onChange={props.setVoiceBaseUrl}
        onBlur={props.commitVoiceBaseUrl}
      />
      <VoiceCredentialField
        t={props.t}
        preserveExisting={props.preserveExisting}
        value={props.voiceApiKey}
        disabled={props.disabled}
        onChange={props.setVoiceApiKey}
      />
      <VoiceAuthHeaderField
        t={props.t}
        preserveExisting={props.preserveExisting}
        value={props.voiceApiKeyHeaderName}
        disabled={props.disabled}
        onChange={props.setVoiceApiKeyHeaderName}
      />
      <VoiceTimeoutField
        t={props.t}
        preserveExisting={props.preserveExisting}
        value={props.voiceTimeoutMs}
        disabled={props.disabled}
        onChange={props.setVoiceTimeoutMs}
      />
    </>
  );
}

interface VoiceFieldsSectionProps {
  readonly t: GatewaySetupTranslate;
  readonly busy: boolean;
  readonly success: string | undefined;
  readonly preserveExisting: boolean;
  readonly storedModels: readonly ModelCapability[];
  readonly voiceModelId: string;
  readonly setVoiceModelId: Dispatch<SetStateAction<string>>;
  readonly voiceRealtimeModelId: string;
  readonly setVoiceRealtimeModelId: Dispatch<SetStateAction<string>>;
  readonly commitVoiceRealtimeModelId: () => void;
  readonly voiceRealtimeTranscriptionModelId: string;
  readonly setVoiceRealtimeTranscriptionModelId: Dispatch<SetStateAction<string>>;
  readonly voiceSupportsSemanticTurnDetection: boolean;
  readonly setVoiceSupportsSemanticTurnDetection: (enabled: boolean) => void;
  readonly voiceSpeechOutputModelId: string;
  readonly setVoiceSpeechOutputModelId: Dispatch<SetStateAction<string>>;
  readonly commitVoiceSpeechOutputModelId: () => void;
  readonly voiceOutputVoiceId: string;
  readonly setVoiceOutputVoiceId: Dispatch<SetStateAction<string>>;
  readonly voiceProviderLocalityLabelId: string;
  readonly voiceEndpointStyleLabelId: string;
  readonly voiceRealtimeAuthModeLabelId: string;
  readonly voiceRealtimeAuthMode: string;
  readonly setVoiceRealtimeAuthMode: (next: string) => void;
  readonly voiceEndpointStyle: string;
  readonly setVoiceEndpointStyle: (next: string) => void;
  readonly voiceApiVersion: string;
  readonly setVoiceApiVersion: Dispatch<SetStateAction<string>>;
  readonly voiceProviderLocality: VoiceProviderLocality;
  readonly setVoiceProviderLocality: Dispatch<SetStateAction<VoiceProviderLocality>>;
  readonly voiceBaseUrl: string;
  readonly setVoiceBaseUrl: Dispatch<SetStateAction<string>>;
  readonly commitVoiceBaseUrl: () => void;
  readonly voiceApiKey: string;
  readonly setVoiceApiKey: Dispatch<SetStateAction<string>>;
  readonly voiceApiKeyHeaderName: string;
  readonly setVoiceApiKeyHeaderName: Dispatch<SetStateAction<string>>;
  readonly voiceTimeoutMs: string;
  readonly setVoiceTimeoutMs: Dispatch<SetStateAction<string>>;
}

// The endpoint-protocol and locality props travel as one group: they describe the same thing (how
// this audio connection speaks), and forwarding them individually pushed VoiceFieldsSection past
// the 50-line bar the keiko-ui suppression register only lets shrink.
function VoiceFieldsSection(props: VoiceFieldsSectionProps): ReactNode {
  const disabled = props.busy || props.success !== undefined;
  return (
    <div className="gw-grid">
      <VoiceDeploymentFields
        t={props.t}
        preserveExisting={props.preserveExisting}
        storedModels={props.storedModels}
        voiceModelId={props.voiceModelId}
        setVoiceModelId={props.setVoiceModelId}
        voiceRealtimeModelId={props.voiceRealtimeModelId}
        voiceRealtimeTranscriptionModelId={props.voiceRealtimeTranscriptionModelId}
        voiceSpeechOutputModelId={props.voiceSpeechOutputModelId}
        setVoiceSpeechOutputModelId={props.setVoiceSpeechOutputModelId}
        commitVoiceSpeechOutputModelId={props.commitVoiceSpeechOutputModelId}
        voiceOutputVoiceId={props.voiceOutputVoiceId}
        setVoiceOutputVoiceId={props.setVoiceOutputVoiceId}
        disabled={disabled}
      />
      <details className="gw-replace gw-span-2" data-testid="voice-advanced-settings">
        <DisclosureSummary>{props.t("gatewaySetup.voice.advancedSettings")}</DisclosureSummary>
        <div className="gw-grid">
          <VoiceAdvancedDeploymentFields {...props} disabled={disabled} />
          <VoiceConnectionFields
            t={props.t}
            preserveExisting={props.preserveExisting}
            voiceBaseUrl={props.voiceBaseUrl}
            setVoiceBaseUrl={props.setVoiceBaseUrl}
            commitVoiceBaseUrl={props.commitVoiceBaseUrl}
            voiceApiKey={props.voiceApiKey}
            setVoiceApiKey={props.setVoiceApiKey}
            voiceApiKeyHeaderName={props.voiceApiKeyHeaderName}
            setVoiceApiKeyHeaderName={props.setVoiceApiKeyHeaderName}
            voiceTimeoutMs={props.voiceTimeoutMs}
            setVoiceTimeoutMs={props.setVoiceTimeoutMs}
            disabled={disabled}
          />
        </div>
      </details>
    </div>
  );
}

interface VoiceStoredCredentialsProps {
  readonly t: GatewaySetupTranslate;
  readonly voiceModelNames: readonly string[];
  readonly fields: ReactNode;
  readonly needsSetup: boolean;
}

function VoiceStoredCredentials({
  t,
  voiceModelNames,
  fields,
  needsSetup,
}: VoiceStoredCredentialsProps): ReactNode {
  return (
    <>
      <div className="gw-current" aria-label={t("gatewaySetup.voice.storedAria")}>
        <div className="gw-current-row">
          <span>{t("gatewaySetup.voice.audioModels")}</span>
          <strong>
            {voiceModelNames.length > 0
              ? t("gatewaySetup.ui.stored")
              : t("gatewaySetup.ui.notConfigured")}
          </strong>
        </div>
        {voiceModelNames.length > 0 ? (
          <div className="gw-current-models">
            <span>{t("gatewaySetup.ui.voiceModels")}</span>
            <div className="gw-model-chips">
              {voiceModelNames.map((modelId) => (
                <strong key={modelId} className="mono">
                  {modelId}
                </strong>
              ))}
            </div>
          </div>
        ) : null}
      </div>
      <details className="gw-replace" open={needsSetup}>
        <DisclosureSummary>{t("gatewaySetup.voice.updateSettings")}</DisclosureSummary>
        {fields}
      </details>
    </>
  );
}

interface VoiceModelSectionProps {
  readonly t: GatewaySetupTranslate;
  readonly preserveExisting: boolean;
  readonly voiceModelNames: readonly string[];
  readonly storedModels: readonly ModelCapability[];
  readonly fields: ReactNode;
}

function storedModelsNeedVoiceSetup(models: readonly ModelCapability[]): boolean {
  return models.some(
    (model) =>
      model.kind === "voice" &&
      ((model.supportsSpeechOutput === true && (model.supportedVoicePersonas?.length ?? 0) === 0) ||
        (model.supportsRealtimeVoice === true && !isCompleteRealtimeVoiceCapability(model))),
  );
}

function VoiceModelSection({
  t,
  preserveExisting,
  voiceModelNames,
  storedModels,
  fields,
}: VoiceModelSectionProps): ReactNode {
  const needsSetup = storedModelsNeedVoiceSetup(storedModels);
  return (
    <section className="gw-section" aria-labelledby="gw-voice-section-title">
      <div className="gw-section-head">
        <div>
          <h2 id="gw-voice-section-title">{t("gatewaySetup.voice.title")}</h2>
          <p>{t("gatewaySetup.voice.description")}</p>
        </div>
      </div>
      {preserveExisting ? (
        <VoiceStoredCredentials
          t={t}
          voiceModelNames={voiceModelNames}
          needsSetup={needsSetup}
          fields={fields}
        />
      ) : (
        fields
      )}
    </section>
  );
}

interface FigmaSectionProps {
  readonly preserveExisting: boolean;
  readonly busy: boolean;
  readonly success: string | undefined;
  readonly figmaAccessToken: string;
  readonly setFigmaAccessToken: Dispatch<SetStateAction<string>>;
  readonly figmaAccessTokenRef: RefObject<HTMLInputElement | null>;
}

function FigmaSection({
  preserveExisting,
  busy,
  success,
  figmaAccessToken,
  setFigmaAccessToken,
  figmaAccessTokenRef,
}: FigmaSectionProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <section className="gw-section" aria-labelledby="gw-figma-section-title">
      <div className="gw-section-head">
        <div>
          <h2 id="gw-figma-section-title">{t("gatewaySetup.ui.figmaTitle")}</h2>
          <p>{t("gatewaySetup.ui.figmaHint")}</p>
        </div>
      </div>
      <GatewayFieldShell
        className="gw-field"
        label={
          <>
            {t("gatewaySetup.ui.figmaToken")}{" "}
            <span className="dlg-opt">{t("common.optional")}</span>
          </>
        }
      >
        <input
          className="gw-input mono"
          type="password"
          value={figmaAccessToken}
          placeholder={
            preserveExisting
              ? t("gatewaySetup.ui.figmaPreservePlaceholder")
              : t("gatewaySetup.ui.figmaPlaceholder")
          }
          autoComplete="off"
          disabled={busy || success !== undefined}
          ref={figmaAccessTokenRef}
          onChange={(event) => setFigmaAccessToken(event.target.value)}
        />
      </GatewayFieldShell>
    </section>
  );
}

function GatewayWaitTime(): ReactNode {
  const t = useGatewaySetupTranslate();
  const now = useSecondClock(true);
  const [startedAt] = useState(now);
  const elapsed = now - startedAt;
  if (elapsed < 10_000) return null;
  // Keep the live status stable for screen readers while the visible clock ticks.
  return (
    <span aria-hidden="true">
      {" "}
      {t("modelWait.elapsed", { elapsed: formatWaitDuration(elapsed) })}
    </span>
  );
}

interface GatewaySetupStatusProps {
  readonly children?: ReactNode;
  readonly error: string | undefined;
  readonly errorCode: string | undefined;
  readonly success: string | undefined;
  readonly busy: boolean;
}

function GatewaySetupStatus({
  children,
  error,
  errorCode,
  success,
  busy,
}: GatewaySetupStatusProps): ReactNode {
  const t = useGatewaySetupTranslate();
  return (
    <>
      {error !== undefined ? (
        <div className="gw-error" role="alert">
          {error}
          {errorCode !== undefined ? <div className="gw-error-code mono">{errorCode}</div> : null}
        </div>
      ) : null}
      {success !== undefined ? (
        <output className="gw-success" style={{ ...NATIVE_BLOCK_STYLE, overflowWrap: "anywhere" }}>
          {success}
          {children}
        </output>
      ) : null}
      {busy ? (
        <output className="gw-pending" style={NATIVE_BLOCK_STYLE}>
          {t("gatewaySetup.ui.testing")}
          <GatewayWaitTime />
        </output>
      ) : null}
    </>
  );
}

interface GatewaySetupActionsProps {
  readonly onCancel: (() => void) | undefined;
  readonly onSubmit: () => void;
  readonly busy: boolean;
  readonly success: string | undefined;
  readonly canSubmit: boolean;
  /** Set while a saved result waits to be read. */
  readonly onContinue: (() => void) | undefined;
}

// First setup and findings wait for Continue. A clean edit moves on, to the migration view it owes
// or to a reload. Returns the pending reload.
function advanceGatewaySetup(
  waitForContinue: boolean,
  openMigration: (() => void) | undefined,
  hold: (onContinue: () => void) => void,
): number | undefined {
  const reload = (): void => window.location.reload();
  if (waitForContinue) {
    hold(openMigration ?? reload);
    return undefined;
  }
  if (openMigration !== undefined) {
    openMigration();
    return undefined;
  }
  return window.setTimeout(reload, 800);
}

// A confirmed search-model change with affected pods hands over to their migration view.
function owedMigration(
  change: GatewaySetupEmbeddingChangePreview | undefined,
  closeDialog: (() => void) | undefined,
): (() => void) | undefined {
  if (change === undefined || closeDialog === undefined) return undefined;
  if (change.toModelId === null || change.podCount === 0) return undefined;
  return (): void => {
    closeDialog();
    window.dispatchEvent(new CustomEvent(OPEN_MODEL_MIGRATION_EVENT));
  };
}

// The submit button is replaced, so focus moves to its successor instead of being lost.
function focusOnMount(node: HTMLButtonElement | null): void {
  node?.focus();
}

function GatewaySetupActions({
  onCancel,
  onSubmit,
  busy,
  success,
  canSubmit,
  onContinue,
}: GatewaySetupActionsProps): ReactNode {
  const t = useGatewaySetupTranslate();
  if (onContinue !== undefined) {
    return (
      <div className="gw-actions">
        <button className="gw-submit" type="button" onClick={onContinue} ref={focusOnMount}>
          {t("gatewaySetup.ui.continue")}
        </button>
      </div>
    );
  }
  return (
    <div className="gw-actions">
      {onCancel !== undefined ? (
        <button
          className="gw-cancel"
          type="button"
          disabled={busy || success !== undefined}
          onClick={onCancel}
        >
          {t("common.cancel")}
        </button>
      ) : null}
      <button
        className="gw-submit"
        type="button"
        onClick={onSubmit}
        disabled={!canSubmit}
        aria-busy={busy}
        aria-describedby="gw-submit-requirements"
      >
        {busy ? t("gatewaySetup.ui.testing") : t("gatewaySetup.ui.testAndSave")}
      </button>
    </div>
  );
}

interface GatewaySetupEmbeddingConfirmationProps {
  readonly preview: GatewaySetupEmbeddingChangePreview;
  readonly busy: boolean;
  readonly error: string | undefined;
  readonly errorCode: string | undefined;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

function GatewaySetupEmbeddingConfirmation({
  preview,
  busy,
  error,
  errorCode,
  onCancel,
  onConfirm,
}: GatewaySetupEmbeddingConfirmationProps): ReactNode {
  const t = useSettingsTranslate();
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!busy) cancelRef.current?.focus();
  }, [busy]);
  return (
    <div className="gw-form">
      <div className="gw-head">
        <h1 id="gw-setup-title">{t("settings.models.roleChangeSearch")}</h1>
        <div id="gw-setup-desc">
          <SearchModelChangeImpact preview={preview} />
        </div>
      </div>
      <GatewaySetupStatus error={error} errorCode={errorCode} success={undefined} busy={busy} />
      <div className="gw-actions">
        <button
          ref={cancelRef}
          type="button"
          className="gw-cancel"
          disabled={busy}
          onClick={onCancel}
        >
          {t("settings.models.roleCancel")}
        </button>
        <button type="button" className="gw-submit" disabled={busy} onClick={onConfirm}>
          {t(searchModelChangeAction(preview))}
        </button>
      </div>
    </div>
  );
}

type ConnectionCheck = "pending" | "ready" | "unreadable" | "unavailable";

function useConnectionCheck(preserveExisting: boolean): ConnectionCheck {
  const [check, setCheck] = useState<ConnectionCheck>("pending");
  useEffect(() => {
    if (preserveExisting) return;
    let active = true;
    void fetchConfig().then(
      (stored) => {
        if (active) setCheck(stored.configUnreadable === true ? "unreadable" : "ready");
      },
      () => {
        if (active) setCheck("unavailable");
      },
    );
    return (): void => {
      active = false;
    };
  }, [preserveExisting]);
  return preserveExisting ? "ready" : check;
}

export function GatewaySetupDialog({
  onCancel,
  preserveExisting = false,
  storedApiKeyHeaderName,
  storedModels = [],
  onAwaitingContinue,
}: {
  readonly onCancel?: (() => void) | undefined;
  /** A saved result awaits Continue: a host that would unmount the dialog keeps it. */
  readonly onAwaitingContinue?: (() => void) | undefined;
  readonly preserveExisting?: boolean | undefined;
  readonly storedApiKeyHeaderName?: string | undefined;
  readonly storedModels?: readonly ModelCapability[] | undefined;
}): ReactNode {
  const t = useGatewaySetupTranslate();
  const { theme, toggle: toggleTheme } = useTheme();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const voiceProviderLocalityLabelId = useId();
  const voiceEndpointStyleLabelId = useId();
  const endpointStyleLabelId = useId();
  const voiceRealtimeAuthModeLabelId = useId();
  const secretsNoteId = useId();
  const baseUrlRef = useRef<HTMLInputElement>(null);
  const figmaAccessTokenRef = useRef<HTMLInputElement>(null);
  const draftTriggerRef = useRef<HTMLElement | null>(null);
  const restoreDraftFocus = useRef(false);
  const reloadTimerRef = useRef<number | undefined>(undefined);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiKeyHeaderName, setApiKeyHeaderName] = useState("");
  const [timeoutMs, setTimeoutMs] = useState("");
  const [deploymentNames, setDeploymentNames] = useState("");
  const [imageInputModelIds, setImageInputModelIds] = useState("");
  const [workflowEligibleModelIds, setWorkflowEligibleModelIds] = useState(() =>
    preserveExisting ? storedWorkflowEligibleModelIds(storedModels) : "",
  );
  const [imageInputModelIdsConfigured, setImageInputModelIdsConfigured] = useState(false);
  const [importedEmbeddingModelIds, setImportedEmbeddingModelIds] = useState<readonly string[]>([]);
  const [importedVoiceEndpointStyle, setImportedVoiceEndpointStyle] = useState("");
  const [importedVoiceApiVersion, setImportedVoiceApiVersion] = useState("");
  const [voiceEndpointStyle, setVoiceEndpointStyle] = useState("");
  const [voiceApiVersion, setVoiceApiVersion] = useState("");
  const [voiceProtocolBoundBaseUrl, setVoiceProtocolBoundBaseUrl] = useState("");

  // Stating the protocol by hand REBINDS it to the endpoint currently in the form (review
  // finding on #3042). Releasing the binding outright would reopen the hole it closes: after an
  // upload the endpoint identity ref is still undefined in a fresh dialog — the upload sets the
  // URL programmatically — so a later URL change fires no reset, and an unbound protocol would
  // follow the operator to the new host (review finding on #3048). An empty URL binds to
  // nothing, which is what a statement made before the endpoint is typed, or against the
  // stored endpoint in preserve mode, has to mean.
  const bindStatedVoiceProtocol = (): void => {
    setVoiceProtocolBoundBaseUrl(voiceBaseUrl.trim());
  };
  // An api version belongs to the Azure deployment path alone — the gateway parser refuses the
  // pair — so any style but that path drops the version with it, instead of returning a 400 the
  // operator has to decode and clear by hand (review findings on #3048). "Not stated" clears it
  // too, in BOTH modes: it means "inherit the stored protocol", and the stored template supplies
  // the version along with the style. Keeping a typed version there submitted it with no style,
  // which the server then paired against an inherited openai-compatible and refused.
  const statedStyleKeepsApiVersion = (next: string): boolean => next === "azure-openai-deployment";
  const [voiceRealtimeAuthMode, setVoiceRealtimeAuthMode] = useState("");
  const stateVoiceRealtimeAuthMode = (next: string): void => {
    setVoiceRealtimeAuthMode(next);
    bindStatedVoiceProtocol();
  };
  const stateVoiceEndpointStyle = (next: string): void => {
    setVoiceEndpointStyle(next);
    if (!statedStyleKeepsApiVersion(next)) setVoiceApiVersion("");
    bindStatedVoiceProtocol();
  };
  const stateVoiceApiVersion: Dispatch<SetStateAction<string>> = (value): void => {
    setVoiceApiVersion(value);
    bindStatedVoiceProtocol();
  };
  const [importedVoiceRealtimeAuthMode, setImportedVoiceRealtimeAuthMode] = useState("");
  const [importedVoiceEndpointBaseUrl, setImportedVoiceEndpointBaseUrl] = useState("");
  // #3638: also the operator's OWN manual statement now, not import-only — see
  // gatewayEndpointStyleSections / GatewayApiVersionField. Kept under its original "imported"
  // name (rather than renamed across every call site): importedEndpointPayload's gating makes a
  // hand-typed value ride the setup payload unconditionally whenever importedEndpointBaseUrl is
  // empty — nothing was ever uploaded, OR a hand statement released the binding below — and
  // otherwise only while the form still points at the endpoint an upload declared it for
  // (#3042/#3046).
  const [importedEndpointStyle, setImportedEndpointStyle] = useState("");
  const [importedApiVersion, setImportedApiVersion] = useState("");
  const [importedEndpointBaseUrl, setImportedEndpointBaseUrl] = useState("");
  // A hand statement is never bound to the last upload's URL, unlike an import (review findings on
  // PR #3625): editing the imported URL and only THEN picking a style left the binding pointed at
  // the old upload, so importedEndpointPayload compared it against the new URL and silently
  // dropped the operator's own choice. Releasing the binding — rather than rebinding it to
  // whatever the Base URL field holds right now, like bindStatedVoiceProtocol does — also covers
  // the reverse order (stating the protocol, then editing the URL): once released, the statement
  // rides unconditionally, exactly like a dialog that never saw an upload at all, including a
  // preserve-mode blank Base URL (blank = keep the stored endpoint).
  const releaseImportedEndpointBinding = (): void => setImportedEndpointBaseUrl("");
  // An api version pairs only with the Azure deployment path (server-enforced,
  // GATEWAY_API_VERSION_REQUIRES_AZURE_ENDPOINT) — clearing it when the operator switches away
  // mirrors stateVoiceEndpointStyle so a stale version never blocks an otherwise valid submit.
  const setChatEndpointStyle = (next: string): void => {
    setImportedEndpointStyle(next);
    if (next !== "azure-openai-deployment") setImportedApiVersion("");
    releaseImportedEndpointBinding();
  };
  const setChatApiVersion: Dispatch<SetStateAction<string>> = (value): void => {
    setImportedApiVersion(value);
    releaseImportedEndpointBinding();
  };
  const [uploadReadPending, setUploadReadPending] = useState(false);
  const [workflowEligibleModelIdsConfigured, setWorkflowEligibleModelIdsConfigured] =
    useState(false);
  const [voiceBaseUrl, setVoiceBaseUrl] = useState("");
  const [voiceApiKey, setVoiceApiKey] = useState("");
  const [voiceApiKeyHeaderName, setVoiceApiKeyHeaderName] = useState("");
  const [voiceModelId, setVoiceModelId] = useState("");
  const [voiceRealtimeModelId, setVoiceRealtimeModelId] = useState("");
  const [voiceRealtimeTranscriptionModelId, setVoiceRealtimeTranscriptionModelId] = useState("");
  const [voiceSupportsSemanticTurnDetection, setVoiceSupportsSemanticTurnDetection] = useState(
    () => (preserveExisting ? storedSemanticTurnDetection(storedModels) : false),
  );
  const [voiceSemanticTurnDetectionConfigured, setVoiceSemanticTurnDetectionConfigured] =
    useState(false);
  // No form control exists for speech-synthesis instruction support — the pair is file-scoped
  // hidden state set by a config upload, cleared on a speech-output identity change (#3037).
  const [voiceSupportsSpeechSynthesisInstructions, setVoiceSupportsSpeechSynthesisInstructions] =
    useState(false);
  const [
    voiceSpeechSynthesisInstructionsConfigured,
    setVoiceSpeechSynthesisInstructionsConfigured,
  ] = useState(false);
  // The model id the imported flag is BOUND to — a fresh dialog's identity ref never commits,
  // so the binding, not the ref transition, invalidates the flag when the user retypes the
  // speech-output deployment (review finding on #3041).
  const [voiceSpeechSynthesisInstructionsModelId, setVoiceSpeechSynthesisInstructionsModelId] =
    useState("");
  const [voiceSpeechOutputModelId, setVoiceSpeechOutputModelId] = useState("");
  const [voiceOutputVoiceId, setVoiceOutputVoiceId] = useState("");
  const [voiceOutputVoiceIdConfigured, setVoiceOutputVoiceIdConfigured] = useState(false);
  const [voiceProviderLocality, setVoiceProviderLocality] =
    useState<VoiceProviderLocality>("azure-foundry");
  const [voiceProviderLocalityConfigured, setVoiceProviderLocalityConfigured] = useState(false);
  const [voiceTimeoutMs, setVoiceTimeoutMs] = useState("");
  const [figmaAccessToken, setFigmaAccessToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [embeddingChange, setEmbeddingChange] = useState<GatewaySetupEmbeddingChangePreview>();
  const [error, setError] = useState<string | undefined>();
  const [errorCode, setErrorCode] = useState<string | undefined>();
  const [success, setSuccess] = useState<string | undefined>();
  const [rerankerId, setRerankerId] = useState<string | undefined>();
  const [onContinue, setOnContinue] = useState<() => void>();
  const storedVoiceProviderExists = storedVoiceModels(storedModels).length > 0;
  const realtimeIdentityRef = useRef<ProviderIdentity | undefined>(
    preserveExisting ? storedRealtimeModelId(storedModels) : undefined,
  );
  const speechOutputIdentityRef = useRef<ProviderIdentity | undefined>(
    preserveExisting ? storedSpeechOutputModelId(storedModels) : undefined,
  );
  const endpointIdentityRef = useRef<ProviderIdentity | undefined>(
    preserveExisting && storedVoiceProviderExists ? STORED_VOICE_ENDPOINT_IDENTITY : undefined,
  );

  const updateVoiceSemanticTurnDetection = (enabled: boolean): void => {
    setVoiceSupportsSemanticTurnDetection(enabled);
    setVoiceSemanticTurnDetectionConfigured(true);
  };

  const resetRealtimeDependencies = (nextModelId: string, nextBaseUrl: string): void => {
    setVoiceRealtimeTranscriptionModelId("");
    setVoiceSupportsSemanticTurnDetection(
      semanticTurnDetectionForIdentity(preserveExisting, storedModels, nextModelId, nextBaseUrl),
    );
    setVoiceSemanticTurnDetectionConfigured(false);
  };

  const resetSpeechOutputDependencies = (): void => {
    setVoiceOutputVoiceId("");
    setVoiceOutputVoiceIdConfigured(false);
    // An EXPLICIT clear, not an omission: the replacement model's template at the same endpoint
    // is the OLD provider's rawCapability, so an omitted field would re-inherit instruction
    // support onto a deployment that never declared it (review finding on #3041).
    setVoiceSupportsSpeechSynthesisInstructions(false);
    setVoiceSpeechSynthesisInstructionsConfigured(true);
    setVoiceSpeechSynthesisInstructionsModelId("");
  };

  const resetEndpointDependencies = (
    nextBaseUrl: string,
    nextIdentity: ProviderIdentity | undefined,
  ): void => {
    const restoresStoredEndpoint = nextIdentity === STORED_VOICE_ENDPOINT_IDENTITY;
    // The protocol was declared for the OLD host: a new endpoint must restate it (the save
    // refuses otherwise), so it can never travel silently (review finding on #3042). The binding
    // is part of that state — leaving it behind would point at an endpoint no field describes
    // any more (review finding on #3048).
    // Returning to the UPLOADED endpoint restores what that file declared for it, the same way
    // the stored endpoint restores its own template below. Clearing unconditionally meant undoing
    // an edit left the original Azure URL without its deployment-path protocol — the save then
    // succeeded on the OpenAI-compatible shape (review finding on #3048).
    const restoresUploadedEndpoint = restoresUploadedVoiceEndpoint(nextBaseUrl);
    setVoiceEndpointStyle(restoresUploadedEndpoint ? importedVoiceEndpointStyle : "");
    setVoiceApiVersion(restoresUploadedEndpoint ? importedVoiceApiVersion : "");
    // The realtime auth mode is protocol too and was declared for the OLD host: leaving it while
    // the binding is emptied let it ride the submit to the new endpoint alone, which the server
    // reads as a valid restatement (review finding on #3048).
    setVoiceRealtimeAuthMode(restoresUploadedEndpoint ? importedVoiceRealtimeAuthMode : "");
    setVoiceProtocolBoundBaseUrl(restoresUploadedEndpoint ? importedVoiceEndpointBaseUrl : "");
    setVoiceModelId("");
    setVoiceRealtimeModelId("");
    setVoiceSpeechOutputModelId("");
    resetRealtimeDependencies("", nextBaseUrl);
    resetSpeechOutputDependencies();
    realtimeIdentityRef.current = restoresStoredEndpoint
      ? storedRealtimeModelId(storedModels)
      : undefined;
    speechOutputIdentityRef.current = restoresStoredEndpoint
      ? storedSpeechOutputModelId(storedModels)
      : undefined;
  };

  const updateVoiceRealtimeModelId: Dispatch<SetStateAction<string>> = (value): void => {
    const next = typeof value === "function" ? value(voiceRealtimeModelId) : value;
    setVoiceRealtimeModelId(next);
    transitionProviderIdentity(
      realtimeIdentityRef,
      modelIdentity(next, preserveExisting ? storedRealtimeModelId(storedModels) : undefined),
      () => resetRealtimeDependencies(next, voiceBaseUrl),
      false,
    );
    if (!voiceSemanticTurnDetectionConfigured) {
      setVoiceSupportsSemanticTurnDetection(
        semanticTurnDetectionForIdentity(preserveExisting, storedModels, next, voiceBaseUrl),
      );
    }
  };

  const commitVoiceRealtimeModelId = (): void => {
    transitionProviderIdentity(
      realtimeIdentityRef,
      modelIdentity(
        voiceRealtimeModelId,
        preserveExisting ? storedRealtimeModelId(storedModels) : undefined,
      ),
      () => resetRealtimeDependencies(voiceRealtimeModelId, voiceBaseUrl),
      true,
    );
  };

  const updateVoiceSpeechOutputModelId: Dispatch<SetStateAction<string>> = (value): void => {
    const next = typeof value === "function" ? value(voiceSpeechOutputModelId) : value;
    setVoiceSpeechOutputModelId(next);
    transitionProviderIdentity(
      speechOutputIdentityRef,
      modelIdentity(next, preserveExisting ? storedSpeechOutputModelId(storedModels) : undefined),
      resetSpeechOutputDependencies,
      false,
    );
    invalidateDivergedSynthesisBinding(next);
  };

  // Instruction support is a property of the exact deployment the file declared it for — a
  // diverging id turns the configured flag into an EXPLICIT clear, or the server template at
  // the same endpoint would re-inherit it onto the replacement model (review finding on #3041).
  const invalidateDivergedSynthesisBinding = (next: string): void => {
    if (
      voiceSpeechSynthesisInstructionsConfigured &&
      voiceSupportsSpeechSynthesisInstructions &&
      next.trim() !== voiceSpeechSynthesisInstructionsModelId
    ) {
      setVoiceSupportsSpeechSynthesisInstructions(false);
    }
  };

  const commitVoiceSpeechOutputModelId = (): void => {
    transitionProviderIdentity(
      speechOutputIdentityRef,
      modelIdentity(
        voiceSpeechOutputModelId,
        preserveExisting ? storedSpeechOutputModelId(storedModels) : undefined,
      ),
      resetSpeechOutputDependencies,
      true,
    );
  };

  const updateVoiceBaseUrl: Dispatch<SetStateAction<string>> = (value): void => {
    const next = typeof value === "function" ? value(voiceBaseUrl) : value;
    setVoiceBaseUrl(next);
    const nextIdentity = endpointIdentity(next, preserveExisting, storedVoiceProviderExists);
    transitionProviderIdentity(
      endpointIdentityRef,
      nextIdentity,
      () => resetEndpointDependencies(next, nextIdentity),
      false,
    );
    // Typing back to the uploaded URL never leaves the committed identity, so no transition
    // fires and the restore inside the reset is never reached — the protocol stayed cleared by
    // the first divergent keystroke even though the endpoint is the original one again (review
    // finding on #3048).
    if (restoresUploadedVoiceEndpoint(next)) restoreUploadedVoiceProtocol();
  };

  const restoresUploadedVoiceEndpoint = (nextBaseUrl: string): boolean =>
    importedVoiceEndpointBaseUrl !== "" &&
    canonicalEndpointIdentity(nextBaseUrl) ===
      canonicalEndpointIdentity(importedVoiceEndpointBaseUrl);

  // Only what the RESET cleared comes back, and the binding is what says so: the reset empties
  // it, while any hand statement — including choosing "Not stated" or clearing the version —
  // rebinds to the URL in the form. Testing the fields for emptiness could not tell a cleared
  // field from a deliberately unstated one, so an equivalent URL edit undid the operator's own
  // choice (review findings on #3048).
  const restoreUploadedVoiceProtocol = (): void => {
    if (voiceProtocolBoundBaseUrl !== "") return;
    setVoiceEndpointStyle(importedVoiceEndpointStyle);
    setVoiceApiVersion(importedVoiceApiVersion);
    setVoiceRealtimeAuthMode(importedVoiceRealtimeAuthMode);
    setVoiceProtocolBoundBaseUrl(importedVoiceEndpointBaseUrl);
  };

  const commitVoiceBaseUrl = (): void => {
    const nextIdentity = endpointIdentity(
      voiceBaseUrl,
      preserveExisting,
      storedVoiceProviderExists,
    );
    transitionProviderIdentity(
      endpointIdentityRef,
      nextIdentity,
      () => resetEndpointDependencies(voiceBaseUrl, nextIdentity),
      true,
    );
  };

  const updateVoiceOutputVoiceId: Dispatch<SetStateAction<string>> = (value): void => {
    setVoiceOutputVoiceId(value);
    setVoiceOutputVoiceIdConfigured(true);
  };

  const updateVoiceProviderLocality: Dispatch<SetStateAction<VoiceProviderLocality>> = (
    value,
  ): void => {
    setVoiceProviderLocality(value);
    setVoiceProviderLocalityConfigured(true);
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;
    const active = document.activeElement;
    const trigger = active instanceof HTMLElement ? active : null;
    if (!dialog.open) dialog.showModal();
    const root = document.documentElement;
    bumpDatasetOpenCounter(root, "keikoModalOpenCount", "data-keiko-modal-open");
    bumpDatasetOpenCounter(root, "keikoGatewaySetupOpenCount", "data-keiko-gateway-setup-open");
    if (preserveExisting) {
      (figmaAccessTokenRef.current ?? baseUrlRef.current)?.focus();
    } else {
      baseUrlRef.current?.focus();
    }
    return (): void => {
      if (reloadTimerRef.current !== undefined) {
        window.clearTimeout(reloadTimerRef.current);
      }
      dropDatasetOpenCounter(root, "keikoModalOpenCount", "data-keiko-modal-open");
      dropDatasetOpenCounter(root, "keikoGatewaySetupOpenCount", "data-keiko-gateway-setup-open");
      if (dialog.open) dialog.close();
      restoreModalTriggerFocus(trigger, undefined, { modalScope: dialog });
    };
  }, [preserveExisting]);

  const submitFromInput = useEffectEvent((event: globalThis.KeyboardEvent): void => {
    if (!isSubmitInputEnter(event)) return;
    event.preventDefault();
    void submit();
  });
  const dismissFromKey = useEffectEvent((event: globalThis.KeyboardEvent): void => {
    if (busy || success !== undefined || (embeddingChange === undefined && onCancel === undefined))
      return;
    event.preventDefault();
    dismissSetup();
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;
    let compositionTarget: EventTarget | null = null;
    let compositionResetFrame: number | undefined;
    const onCompositionEnd = (event: CompositionEvent): void => {
      // WebKit can dispatch compositionend before the same keystroke's Enter (bug 324380).
      compositionTarget = event.target;
      if (compositionResetFrame !== undefined) window.cancelAnimationFrame(compositionResetFrame);
      compositionResetFrame = window.requestAnimationFrame(() => {
        compositionTarget = null;
        compositionResetFrame = undefined;
      });
    };
    const onDialogKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.target !== compositionTarget) submitFromInput(event);
      if (event.key === "Escape") {
        dismissFromKey(event);
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = focusableInside(dialog);
      if (focusables.length === 0) return;
      const first = focusables[0] as HTMLElement;
      const last = focusables.at(-1) as HTMLElement;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog.addEventListener("compositionend", onCompositionEnd);
    dialog.addEventListener("keydown", onDialogKeyDown);
    return (): void => {
      dialog.removeEventListener("compositionend", onCompositionEnd);
      dialog.removeEventListener("keydown", onDialogKeyDown);
      if (compositionResetFrame !== undefined) window.cancelAnimationFrame(compositionResetFrame);
    };
  }, []);

  useEffect(() => {
    if (embeddingChange !== undefined || !restoreDraftFocus.current) return;
    restoreDraftFocus.current = false;
    (draftTriggerRef.current ?? dialogRef.current)?.focus();
  }, [embeddingChange]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null || error === undefined || busy || embeddingChange !== undefined) return;
    const credentialsUnchanged = [baseUrl, apiKey].every((value) => value.trim() === "");
    const field =
      preserveExisting && credentialsUnchanged
        ? (figmaAccessTokenRef.current ?? baseUrlRef.current)
        : baseUrlRef.current;
    const focusable = focusableInside(dialog);
    const correctionField = focusable.find((target) => target === field);
    const draftTrigger = focusable.find((target) => target === draftTriggerRef.current);
    (correctionField ?? draftTrigger ?? dialog).focus();
  }, [apiKey, baseUrl, busy, embeddingChange, error, preserveExisting]);

  function applyUploadedConfig(fields: GatewayConfigUploadFields): void {
    if (fields.baseUrl !== undefined) setBaseUrl(fields.baseUrl);
    if (fields.apiKey !== undefined) setApiKey(fields.apiKey);
    if (fields.apiKeyHeaderName !== undefined) setApiKeyHeaderName(fields.apiKeyHeaderName);
    if (fields.timeoutMs !== undefined) setTimeoutMs(fields.timeoutMs);
    if (fields.deploymentNames.length > 0) setDeploymentNames(fields.deploymentNames.join("\n"));
    // A defined-but-empty flag list is the file explicitly declaring "none" and must clear the
    // field exactly like manual emptying would (review finding on #3031); only an undefined list
    // (the file never speaks about the flag) leaves the field untouched.
    // The CONFIGURED flags are invisible state and therefore file-scoped like every other hidden
    // import: each upload states whether THIS file speaks about the flag lists. The visible
    // textarea values persist unless the file replaces them (the user can see and correct
    // those), but a stale invisible flag from an earlier file's explicit empty list would turn
    // the next submit into a stored-flag clear the current file never asked for (#3037).
    setImageInputModelIdsConfigured(fields.imageInputModelIds !== undefined);
    if (fields.imageInputModelIds !== undefined) {
      setImageInputModelIds(fields.imageInputModelIds.join("\n"));
    }
    setWorkflowEligibleModelIdsConfigured(fields.workflowEligibleModelIds !== undefined);
    if (fields.workflowEligibleModelIds !== undefined) {
      setWorkflowEligibleModelIds(fields.workflowEligibleModelIds.join("\n"));
    }
    // Imported embedding kinds ride along invisibly — they assert the kind to the setup route
    // so a fresh save cannot chat-probe an embedding out of the config (review finding on #3037).
    // Unlike the VISIBLE fields (which the user can see and correct), hidden imported state is
    // strictly file-scoped: every successful upload REPLACES it, or a corrected second upload
    // would still submit the previous file's kind declarations (review finding on #3037).
    setImportedEmbeddingModelIds(fields.embeddingModelIds ?? []);
    if (fields.figmaAccessToken !== undefined) setFigmaAccessToken(fields.figmaAccessToken);
    applyUploadedVoiceConfig(fields);
    // GENERIC state, so it is applied here rather than inside the voice helper: every sibling in
    // there returns early when the file carries no voice section, and one added to the voice
    // entry point would silently reintroduce the stale-binding defect this function exists to
    // fix (review finding on #3046).
    applyUploadedGenericEndpoint(fields);
  }

  /**
   * Voice fields apply through the SAME update wrappers typing uses, in typing order: the base
   * URL first (its identity transition resets the dependent role fields), the realtime id before
   * its transcription id (the realtime transition clears the transcription), and the semantic
   * turn detection flag last so the file's explicit declaration wins over inherited defaults.
   */
  function applyUploadedVoiceConnection(fields: GatewayConfigUploadFields): void {
    if (fields.voiceBaseUrl !== undefined) updateVoiceBaseUrl(fields.voiceBaseUrl);
    if (fields.voiceApiKey !== undefined) setVoiceApiKey(fields.voiceApiKey);
    if (fields.voiceApiKeyHeaderName !== undefined) {
      setVoiceApiKeyHeaderName(fields.voiceApiKeyHeaderName);
    }
    if (fields.voiceTimeoutMs !== undefined) setVoiceTimeoutMs(fields.voiceTimeoutMs);
  }

  // When the file carries a voice section, its role set REPLACES the form's roles — a corrected
  // upload that removed a role must not leave the previous deployment visible, or Test & Save
  // would silently re-add it (review finding on #3037). A file with no voice section leaves the
  // fields untouched, like every other absent statement. The parser guarantees the gate is
  // whole: a voice section always carries voiceBaseUrl (a section without one is refused as
  // invalid), so role ids can never arrive while the section counts as absent (KfQ finding on
  // #3037).
  function applyUploadedVoiceRoles(fields: GatewayConfigUploadFields): void {
    const speaksAboutVoice = fields.voiceBaseUrl !== undefined;
    const applyRole = (value: string | undefined, set: (next: string) => void): void => {
      if (speaksAboutVoice) set(value ?? "");
    };
    applyRole(fields.voiceModelId, setVoiceModelId);
    applyRole(fields.voiceRealtimeModelId, updateVoiceRealtimeModelId);
    applyRole(fields.voiceRealtimeTranscriptionModelId, setVoiceRealtimeTranscriptionModelId);
    applyRole(fields.voiceSpeechOutputModelId, updateVoiceSpeechOutputModelId);
  }

  // AFTER the speech-output role update — file-scoped like the roles: a voice section that says
  // nothing about synthesis support resets the hidden pair, or a fresh dialog whose identity ref
  // never committed would submit a stale configured true without a speech-output role and make
  // the corrected file unsavable (review finding on #3041).
  function applyUploadedSynthesisSupport(fields: GatewayConfigUploadFields): void {
    if (
      fields.voiceBaseUrl === undefined &&
      fields.voiceSupportsSpeechSynthesisInstructions === undefined
    ) {
      return;
    }
    setVoiceSupportsSpeechSynthesisInstructions(
      fields.voiceSupportsSpeechSynthesisInstructions ?? false,
    );
    setVoiceSpeechSynthesisInstructionsConfigured(
      fields.voiceSupportsSpeechSynthesisInstructions !== undefined,
    );
    setVoiceSpeechSynthesisInstructionsModelId(
      fields.voiceSupportsSpeechSynthesisInstructions !== undefined
        ? (fields.voiceSpeechOutputModelId ?? "")
        : "",
    );
  }

  function applyUploadedVoiceConfig(fields: GatewayConfigUploadFields): void {
    applyUploadedVoiceConnection(fields);
    applyUploadedVoiceRoles(fields);
    // After the speech-output update above — its identity transition clears the output voice.
    // File-scoped like the roles: a voice section that dropped the profile clears the field and
    // its configured flag, or Test & Save would silently persist the removed profile (#3037).
    if (fields.voiceBaseUrl !== undefined || fields.voiceOutputVoiceId !== undefined) {
      setVoiceOutputVoiceId(fields.voiceOutputVoiceId ?? "");
      setVoiceOutputVoiceIdConfigured(fields.voiceOutputVoiceId !== undefined);
    }
    applyUploadedSynthesisSupport(fields);
    if (fields.voiceProviderLocality !== undefined) {
      setVoiceProviderLocality(fields.voiceProviderLocality);
      setVoiceProviderLocalityConfigured(true);
    }
    if (fields.voiceSemanticTurnDetection !== undefined) {
      updateVoiceSemanticTurnDetection(fields.voiceSemanticTurnDetection);
    }
    applyUploadedVoiceEndpoint(fields);
  }

  // The endpoint protocol rides along invisibly and is persisted verbatim by the setup route —
  // without it a fresh save of an Azure speech endpoint loses its deployment URL shape (#3037).
  // Hidden imported state is file-scoped: when the file speaks about the voice connection at
  // all, its protocol declaration REPLACES the previous upload's (a corrected re-upload without
  // a style must clear the stale one); a file with no voice section leaves the visible voice
  // fields — and therefore the protocol that belongs to them — untouched.
  // Twin of the voice binding below: the generic protocol is BOUND to the uploaded gateway
  // URL and cleared when the file carries none, so a stale binding cannot outlive a corrected
  // re-upload (#3042). The generic binding is file-scoped without exception — a file that
  // states no gateway URL states no protocol either, and returning early here would leave the
  // PREVIOUS file's style bound to a URL the form still holds, riding the next submit unseen.
  function applyUploadedGenericEndpoint(fields: GatewayConfigUploadFields): void {
    setImportedEndpointStyle(fields.endpointStyle ?? "");
    setImportedApiVersion(fields.apiVersion ?? "");
    setImportedEndpointBaseUrl(fields.baseUrl?.trim() ?? "");
  }

  function applyUploadedVoiceEndpoint(fields: GatewayConfigUploadFields): void {
    if (fields.voiceBaseUrl === undefined) return;
    // The uploaded protocol lands in the VISIBLE fields, where the operator can see and change
    // it; the endpoint-identity reset then clears it if the URL is retyped (#3042).
    setVoiceEndpointStyle(fields.voiceEndpointStyle ?? "");
    setVoiceApiVersion(fields.voiceApiVersion ?? "");
    // The auth mode is a visible field now, so it hydrates with its siblings: leaving it in the
    // imported payload alone kept it on raw URL equality while the other two moved to the
    // canonical binding, and an equivalent edit dropped it by itself (review finding on #3048).
    setVoiceRealtimeAuthMode(fields.voiceRealtimeAuthMode ?? "");
    // Committing the identity is what makes that true. The upload sets the URL programmatically,
    // so in a FRESH dialog the ref stayed undefined, transitionProviderIdentity never fired, and
    // a move left the protocol standing in the visible fields while the payload silently dropped
    // it — a save that looked Azure and persisted the OpenAI-compatible shape (review finding on
    // #3048).
    endpointIdentityRef.current = endpointIdentity(
      fields.voiceBaseUrl,
      preserveExisting,
      storedVoiceProviderExists,
    );
    setVoiceProtocolBoundBaseUrl(fields.voiceBaseUrl.trim());
    setImportedVoiceEndpointStyle(fields.voiceEndpointStyle ?? "");
    setImportedVoiceApiVersion(fields.voiceApiVersion ?? "");
    setImportedVoiceRealtimeAuthMode(fields.voiceRealtimeAuthMode ?? "");
    // The protocol is BOUND to the uploaded endpoint URL: the payload submits it only while the
    // form still points at exactly that endpoint, so a manually retyped URL can never inherit
    // the file's deployment-path shape (#3037). Trimmed with the same trim the submit-time
    // comparison applies — an untrimmed stored URL would silently drop the protocol.
    setImportedVoiceEndpointBaseUrl(fields.voiceBaseUrl.trim());
  }

  function dismissSetup(): void {
    if (embeddingChange === undefined) {
      onCancel?.();
      return;
    }
    const selection: GatewaySetupEmbeddingChangeAction = {
      action: "cancel",
      revision: embeddingChange.revision,
    };
    restoreDraftFocus.current = true;
    setEmbeddingChange(undefined);
    setError(undefined);
    setErrorCode(undefined);
    void bffFetchJson("/api/gateway/setup", {
      method: "POST",
      body: JSON.stringify({ embeddingSelection: selection }),
    }).catch((error_) => {
      const details = errorDetails(error_);
      setError(details.message);
      setErrorCode(details.code);
    });
  }

  // A confirmed certificate stays with its address, also across an embedding confirmation.
  const certificateRef = useRef<{ readonly baseUrl: string; readonly id: string } | undefined>(
    undefined,
  );

  function connectWithCertificate(id: string | undefined): void {
    certificateRef.current = id === undefined ? undefined : { baseUrl, id };
    void submit();
  }

  async function submit(): Promise<void> {
    if (connectionCheck !== "ready" || busy || (embeddingChange === undefined && !canSubmit))
      return;
    if (embeddingChange === undefined) {
      const active = document.activeElement;
      draftTriggerRef.current =
        active instanceof HTMLElement && dialogRef.current?.contains(active) === true
          ? active
          : null;
    }
    setBusy(true);
    setError(undefined);
    setErrorCode(undefined);
    setSuccess(undefined);
    setOnContinue(undefined);
    // All controls (incl. the focused submit) become disabled while testing,
    // which would drop focus to <body> and break the Tab trap — park focus on
    // the dialog container instead (audit C186).
    dialogRef.current?.focus();
    try {
      const outcome = await performGatewaySubmission(
        {
          baseUrl,
          apiKey,
          apiKeyHeaderName,
          timeoutMs,
          deploymentNames,
          imageInputModelIds,
          imageInputModelIdsConfigured,
          importedEmbeddingModelIds,
          workflowEligibleModelIds,
          workflowEligibleModelIdsConfigured,
          voiceBaseUrl,
          voiceApiKey,
          voiceApiKeyHeaderName,
          voiceModelId,
          voiceRealtimeModelId,
          voiceRealtimeTranscriptionModelId,
          voiceSupportsSemanticTurnDetection,
          voiceSemanticTurnDetectionConfigured,
          voiceSupportsSpeechSynthesisInstructions,
          voiceSpeechSynthesisInstructionsConfigured,
          importedVoiceEndpointStyle,
          importedVoiceApiVersion,
          voiceEndpointStyle,
          voiceRealtimeAuthMode,
          voiceApiVersion,
          voiceProtocolBoundBaseUrl,
          importedVoiceRealtimeAuthMode,
          importedVoiceEndpointBaseUrl,
          importedEndpointStyle,
          importedApiVersion,
          importedEndpointBaseUrl,
          voiceSpeechOutputModelId,
          voiceOutputVoiceId,
          voiceOutputVoiceIdConfigured,
          voiceProviderLocality,
          voiceProviderLocalityConfigured,
          voiceTimeoutMs,
          figmaAccessToken,
          preserveExisting,
          hasStoredVoiceProvider: storedVoiceModels(storedModels).length > 0,
          storedRealtimeModelId: storedRealtimeModelId(storedModels),
        },
        t,
        embeddingChange?.revision,
        certificateRef.current?.baseUrl === baseUrl ? certificateRef.current.id : undefined,
      );
      if (outcome.kind === "validation-error") {
        setError(outcome.message);
        setBusy(false);
        return;
      }
      setBusy(false);
      if (outcome.kind === "embedding-preview") {
        setEmbeddingChange(outcome.preview);
        return;
      }
      setApiKey("");
      setRerankerId(outcome.rerankerId);
      setSuccess(outcome.message);
      setEmbeddingChange(undefined);
      // Said before the announcement: the catalog refresh it starts may unmount this dialog.
      if (outcome.waitForContinue) onAwaitingContinue?.();
      // Invalidate the previous gateway's readiness verdicts even while the result stays open.
      notifyGatewayConfigUpdated();
      reloadTimerRef.current = advanceGatewaySetup(
        outcome.waitForContinue,
        owedMigration(embeddingChange, onCancel),
        (next) => setOnContinue(() => next),
      );
    } catch (error_) {
      const details = errorDetails(error_);
      if (details.code === "RETRIEVAL_SELECTION_STALE") setEmbeddingChange(undefined);
      setError(details.message);
      setErrorCode(details.code);
      setBusy(false);
    }
  }

  // Issue #422: when this dialog is opened from the Settings panel, its
  // ancestors include `.ws-scene`, which applies CSS `zoom` and a translated
  // scene layer. Those can establish a containing block for `position: fixed`
  // descendants in Chromium, so the backdrop can end up sized to the zoomed
  // scene (which has zero intrinsic width/height) instead of the viewport.
  // Portalling to `document.body` makes the backdrop fixed to the viewport
  // regardless of where the dialog is mounted in the React tree.
  const parsedDeploymentNames = deploymentNamesFromInput(deploymentNames);
  const parsedImageInputModelIds = deploymentNamesFromInput(imageInputModelIds);
  const parsedWorkflowEligibleModelIds = deploymentNamesFromInput(workflowEligibleModelIds);
  const voiceCredentialInput = hasVoiceCredentialInput({
    voiceBaseUrl,
    voiceEndpointStyle,
    voiceApiVersion,
    voiceRealtimeAuthMode,
    voiceApiKey,
    voiceApiKeyHeaderName,
    voiceModelId,
    voiceRealtimeModelId,
    voiceRealtimeTranscriptionModelId,
    voiceSpeechOutputModelId,
    voiceTimeoutMs,
    voiceSemanticTurnDetectionConfigured,
    voiceSpeechSynthesisInstructionsConfigured,
    voiceOutputVoiceIdConfigured,
    voiceProviderLocalityConfigured,
  });
  const requiresGatewayCredentials = !preserveExisting;
  const hasGatewayCredentialInput = hasAnyGatewayCredentialInput({
    baseUrl,
    apiKey,
    apiKeyHeaderName,
    timeoutMs,
    parsedDeploymentNames,
    parsedImageInputModelIds,
    parsedWorkflowEligibleModelIds,
    workflowEligibleModelIdsConfigured,
    voiceCredentialInput,
  });
  const hasFigmaCredentialInput = figmaAccessToken.trim() !== "";
  const connectionCheck = useConnectionCheck(preserveExisting);
  const canSubmit = computeCanSubmit({
    busy: busy || uploadReadPending || connectionCheck !== "ready",
    success,
    requiresGatewayCredentials,
    baseUrl,
    apiKey,
    hasGatewayCredentialInput,
    hasFigmaCredentialInput,
  });
  const dialogCopy = computeDialogCopy(preserveExisting, connectionCheck, t);
  const modelNames = storedModels.map((model) => model.id);
  const visibleModelNames = modelNames.slice(0, 6);
  const hiddenModelCount = Math.max(0, modelNames.length - visibleModelNames.length);
  const voiceModelNames = storedVoiceModels(storedModels);
  const gatewayFields = (
    <GatewayFieldsSection
      t={t}
      secretsNoteId={secretsNoteId}
      preserveExisting={preserveExisting}
      busy={busy}
      success={success}
      baseUrl={baseUrl}
      setBaseUrl={setBaseUrl}
      baseUrlRef={baseUrlRef}
      apiKey={apiKey}
      setApiKey={setApiKey}
      apiKeyHeaderName={apiKeyHeaderName}
      setApiKeyHeaderName={setApiKeyHeaderName}
      endpointStyleLabelId={endpointStyleLabelId}
      endpointStyle={importedEndpointStyle}
      setEndpointStyle={setChatEndpointStyle}
      apiVersion={importedApiVersion}
      setApiVersion={setChatApiVersion}
      timeoutMs={timeoutMs}
      setTimeoutMs={setTimeoutMs}
      deploymentNames={deploymentNames}
      setDeploymentNames={setDeploymentNames}
      imageInputModelIds={imageInputModelIds}
      setImageInputModelIds={(value): void => {
        setImageInputModelIdsConfigured(true);
        setImageInputModelIds(value);
      }}
      workflowEligibleModelIds={workflowEligibleModelIds}
      setWorkflowEligibleModelIds={(value): void => {
        setWorkflowEligibleModelIdsConfigured(true);
        setWorkflowEligibleModelIds(value);
      }}
    />
  );

  const voiceFields = (
    <VoiceFieldsSection
      t={t}
      busy={busy}
      success={success}
      preserveExisting={preserveExisting}
      storedModels={storedModels}
      voiceModelId={voiceModelId}
      setVoiceModelId={setVoiceModelId}
      voiceRealtimeModelId={voiceRealtimeModelId}
      setVoiceRealtimeModelId={updateVoiceRealtimeModelId}
      commitVoiceRealtimeModelId={commitVoiceRealtimeModelId}
      voiceRealtimeTranscriptionModelId={voiceRealtimeTranscriptionModelId}
      setVoiceRealtimeTranscriptionModelId={setVoiceRealtimeTranscriptionModelId}
      voiceSupportsSemanticTurnDetection={voiceSupportsSemanticTurnDetection}
      setVoiceSupportsSemanticTurnDetection={updateVoiceSemanticTurnDetection}
      voiceSpeechOutputModelId={voiceSpeechOutputModelId}
      setVoiceSpeechOutputModelId={updateVoiceSpeechOutputModelId}
      commitVoiceSpeechOutputModelId={commitVoiceSpeechOutputModelId}
      voiceOutputVoiceId={voiceOutputVoiceId}
      setVoiceOutputVoiceId={updateVoiceOutputVoiceId}
      voiceProviderLocalityLabelId={voiceProviderLocalityLabelId}
      voiceEndpointStyleLabelId={voiceEndpointStyleLabelId}
      voiceRealtimeAuthModeLabelId={voiceRealtimeAuthModeLabelId}
      voiceRealtimeAuthMode={voiceRealtimeAuthMode}
      setVoiceRealtimeAuthMode={stateVoiceRealtimeAuthMode}
      voiceEndpointStyle={voiceEndpointStyle}
      setVoiceEndpointStyle={stateVoiceEndpointStyle}
      voiceApiVersion={voiceApiVersion}
      setVoiceApiVersion={stateVoiceApiVersion}
      voiceProviderLocality={voiceProviderLocality}
      setVoiceProviderLocality={updateVoiceProviderLocality}
      voiceBaseUrl={voiceBaseUrl}
      setVoiceBaseUrl={updateVoiceBaseUrl}
      commitVoiceBaseUrl={commitVoiceBaseUrl}
      voiceApiKey={voiceApiKey}
      setVoiceApiKey={setVoiceApiKey}
      voiceApiKeyHeaderName={voiceApiKeyHeaderName}
      setVoiceApiKeyHeaderName={setVoiceApiKeyHeaderName}
      voiceTimeoutMs={voiceTimeoutMs}
      setVoiceTimeoutMs={setVoiceTimeoutMs}
    />
  );

  const dialogTree = (
    <div className="gw-setup-backdrop">
      <dialog
        ref={dialogRef}
        className="gw-setup"
        aria-modal="true"
        aria-labelledby="gw-setup-title"
        aria-describedby="gw-setup-desc"
        onCancel={(event) => {
          event.preventDefault();
          if (!busy && success === undefined) dismissSetup();
        }}
        // tabIndex -1: keeps focus (and thus the Escape/Tab-trap keydown
        // listener on this element) inside the dialog when a non-focusable
        // area is clicked or all controls are disabled (audit C007/C186).
        tabIndex={-1}
      >
        {embeddingChange === undefined ? null : (
          <GatewaySetupEmbeddingConfirmation
            preview={embeddingChange}
            busy={busy}
            error={error}
            errorCode={errorCode}
            onCancel={dismissSetup}
            onConfirm={() => void submit()}
          />
        )}
        {/* Gateway credentials are saved by the explicit action, without a browser login form. */}
        <div
          className={embeddingChange === undefined ? "gw-form" : undefined}
          hidden={embeddingChange !== undefined}
        >
          <div className="gw-head">
            <div className={styles["cmp-head-controls"]}>
              <div className="gw-setup-badge">
                <CubeIcon size={18} />
                {preserveExisting ? t("gatewaySetup.badge.update") : t("gatewaySetup.badge.setup")}
              </div>
              <button
                type="button"
                className={styles["cmp-theme-toggle"]}
                aria-label={theme === "light" ? t("rail.darkMode") : t("rail.lightMode")}
                onClick={toggleTheme}
              >
                {theme === "light" ? <MoonIcon size={16} /> : <SunIcon size={16} />}
                <span>{theme === "light" ? t("rail.darkMode") : t("rail.lightMode")}</span>
              </button>
            </div>
            <h1 id={embeddingChange === undefined ? "gw-setup-title" : undefined}>
              {dialogCopy.title}
            </h1>
            <p aria-live="polite" id={embeddingChange === undefined ? "gw-setup-desc" : undefined}>
              {dialogCopy.description}
            </p>
          </div>

          <GatewayConfigUpload
            disabled={busy || success !== undefined}
            onApply={applyUploadedConfig}
            onReadPendingChange={setUploadReadPending}
          />

          <GatewayModelSection
            preserveExisting={preserveExisting}
            storedApiKeyHeaderName={storedApiKeyHeaderName}
            visibleModelNames={visibleModelNames}
            hiddenModelCount={hiddenModelCount}
            fields={gatewayFields}
          />

          <VoiceModelSection
            t={t}
            preserveExisting={preserveExisting}
            voiceModelNames={voiceModelNames}
            storedModels={storedModels}
            fields={voiceFields}
          />

          {/* The token serves only Figma Snapshot, which this release does not offer (#4846). */}
          {isFigmaSetupOffered() ? (
            <FigmaSection
              preserveExisting={preserveExisting}
              busy={busy}
              success={success}
              figmaAccessToken={figmaAccessToken}
              setFigmaAccessToken={setFigmaAccessToken}
              figmaAccessTokenRef={figmaAccessTokenRef}
            />
          ) : null}

          <div className="gw-note" id={secretsNoteId}>
            {t("gatewaySetup.ui.secretsNote")}
          </div>
          {/* role=alert/status: the test result arrives after a long async wait
              while all controls are disabled — without a live region screen
              readers never hear it (audit C084). */}
          {preserveExisting ? <GatewayCertificateInUse disabled={busy} /> : null}
          <GatewayCertificateStatus
            untrusted={errorCode === "GATEWAY_CERTIFICATE_UNTRUSTED" && error !== undefined}
            baseUrl={baseUrl}
            disabled={busy}
            onConnect={connectWithCertificate}
            status={
              <GatewaySetupStatus error={error} errorCode={errorCode} success={success} busy={busy}>
                {!preserveExisting && <SetupRoles rerankerId={rerankerId} />}
              </GatewaySetupStatus>
            }
          />
          {/* FE-03: visually-hidden description tells AT users what is required
              when the submit button cannot be activated (WCAG 3.3.4). */}
          <span id="gw-submit-requirements" className="visually-hidden">
            {dialogCopy.submitRequirements}
          </span>
          <GatewaySetupActions
            onCancel={onCancel}
            onSubmit={() => void submit()}
            busy={busy}
            success={success}
            canSubmit={canSubmit}
            onContinue={onContinue}
          />
        </div>
      </dialog>
    </div>
  );

  if (typeof document === "undefined") return dialogTree;
  return createPortal(dialogTree, document.body);
}
