"use client";

// The readiness state of each model in Settings → Models and the pure rules that read it. The panel
// owns the state (SettingsPanel.tsx); the view (ModelSettingsView.tsx) only reads it through these.

import type {
  GatewayReadinessProbeResult,
  GatewayReadinessReport,
  ModelCapability,
} from "@/lib/types";
import { isConversationEligibleModel } from "@/lib/types";
import { isCompleteRealtimeVoiceCapability } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { isInconclusiveReadinessProbe } from "@oscharko-dev/keiko-contracts/bff-wire";
import { translate, type I18nTranslate as GlobalI18nTranslate } from "@/lib/i18n";
import type { I18nTranslate, SettingsMessageKey } from "./settings-i18n";

export function voiceSetupIssue(model: ModelCapability): SettingsMessageKey | undefined {
  if (model.supportsSpeechOutput === true && (model.supportedVoicePersonas?.length ?? 0) === 0) {
    return "settings.models.voiceNeedsOutputVoice";
  }
  if (model.supportsRealtimeVoice === true && !isCompleteRealtimeVoiceCapability(model)) {
    return "settings.models.voiceNeedsRealtimeTranscription";
  }
  return undefined;
}

export type ReadinessRunState =
  | { readonly status: "idle" }
  | {
      readonly status: "running";
      readonly deep: boolean;
      readonly previous?: ReadinessResultState | undefined;
    }
  | { readonly status: "done"; readonly report: GatewayReadinessReport }
  | {
      readonly status: "error";
      readonly message: string;
      /** The server deactivated the model but could not update its record: Deactivate retries it. */
      readonly deactivationPending?: true;
    };

export type ReadinessResultState = Extract<
  ReadinessRunState,
  { readonly status: "done" | "error" }
>;

export function readinessResult(
  readiness: ReadinessRunState | undefined,
): ReadinessResultState | undefined {
  if (readiness?.status === "running") return readiness.previous;
  return readiness?.status === "done" || readiness?.status === "error" ? readiness : undefined;
}

export function serverReadinessFallback(
  readiness: ReadinessRunState | undefined,
  conversationReady: boolean | undefined,
): boolean | undefined {
  return readinessResult(readiness) === undefined ? conversationReady : undefined;
}

export function chatReadinessPassed(
  readiness: ReadinessRunState | undefined,
  conversationReady?: boolean,
): boolean {
  const result = readinessResult(readiness);
  if (result?.status === "done") {
    return result.report.probes.some((probe) => probe.name === "chat" && probe.status === "passed");
  }
  return serverReadinessFallback(readiness, conversationReady) === true;
}

export function chatReadinessFailed(
  readiness: ReadinessRunState | undefined,
  conversationReady?: boolean,
): boolean {
  const result = readinessResult(readiness);
  if (result?.status === "error") return true;
  if (result?.status === "done") {
    return !result.report.probes.some(
      (probe) => probe.name === "chat" && probe.status === "passed",
    );
  }
  return serverReadinessFallback(readiness, conversationReady) === false;
}

/**
 * True when the last chat check could not be answered (it timed out, the gateway was busy or
 * unreachable): that says nothing about the model, so it is no failure (messages.html#mapping).
 */
export function chatReadinessInconclusive(readiness: ReadinessRunState | undefined): boolean {
  const result = readinessResult(readiness);
  if (result?.status !== "done") return false;
  const chat = result.report.probes.find((probe) => probe.name === "chat");
  return chat !== undefined && isInconclusiveReadinessProbe(chat);
}

export function isDeactivationPending(readiness: ReadinessRunState | undefined): boolean {
  return readiness?.status === "error" && readiness.deactivationPending === true;
}

export function readinessErrorMessage(error: unknown, t: I18nTranslate): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return t("settings.models.readinessError");
}

export function capabilityLine(report: GatewayReadinessReport): string {
  const capabilities = report.verifiedCapabilities;
  const values = [
    ["streaming", capabilities.streaming],
    ["toolCalling", capabilities.toolCalling],
    ["structuredOutput", capabilities.structuredOutput],
    ["reasoningOutput", capabilities.reasoningOutput],
    ["imageInput", capabilities.imageInput],
    ["documentInput", capabilities.documentInput],
  ] as const;
  const rendered = values.map(([name, enabled]) => `${name}=${enabled === true ? "yes" : "no"}`);
  if (capabilities.testedContextTokens !== undefined) {
    rendered.push(`testedContextTokens=${capabilities.testedContextTokens.toString()}`);
  }
  return rendered.join(", ");
}

export function probeLine(probe: GatewayReadinessProbeResult): string {
  const warning = probe.warning === undefined ? "" : ` Warning: ${probe.warning}`;
  const model = probe.modelId === undefined ? "" : ` Probe model: ${probe.modelId}.`;
  return `- ${probe.name}: ${probe.status} (${probe.latencyMs.toString()} ms) ${probe.evidence}${model}${warning}`;
}

export function retrievalEmbeddingLines(
  report: GatewayReadinessReport,
  t: GlobalI18nTranslate,
): readonly string[] {
  const capabilities = report.verifiedCapabilities;
  if (capabilities.embedding !== true) return [];
  if (capabilities.embeddingModelId === undefined) {
    return [t("settings.models.retrievalEmbeddingUnavailable")];
  }
  const dimensions = capabilities.embeddingDimensions;
  const shape =
    dimensions === undefined
      ? ""
      : t("settings.models.retrievalEmbeddingDimensions", { dimensions });
  return [
    t("settings.models.retrievalEmbeddingIdentity", {
      modelId: capabilities.embeddingModelId,
      shape,
    }),
  ];
}

export const englishReadinessTranslate: GlobalI18nTranslate = (key, values): string =>
  translate("en", key, values);

export function formatGatewayReadinessReport(
  report: GatewayReadinessReport,
  t: GlobalI18nTranslate = englishReadinessTranslate,
): string {
  return [
    "Keiko Gateway Readiness Report",
    `Model: ${report.modelId}`,
    `Checked at: ${report.checkedAt}`,
    `Overall status: ${report.overallStatus}`,
    `Verified capabilities: ${capabilityLine(report)}`,
    ...retrievalEmbeddingLines(report, t),
    "",
    "Probes:",
    ...report.probes.map(probeLine),
    "",
    "Raw JSON:",
    JSON.stringify(report, null, 2),
  ].join("\n");
}

export function probePassed(report: GatewayReadinessReport, name: string): boolean {
  return report.probes.some((probe) => probe.name === name && probe.status === "passed");
}

// The tool-calling check ends in one closed outcome (#4351); each has one plain sentence in the
// person's language that says what it was and what to do next. The key is derived from the closed
// value, so an outcome without a sentence does not compile and fails the catalog test.
export function toolCallingOutcomeOf(
  report: GatewayReadinessReport,
): GatewayReadinessProbeResult["toolCallingOutcome"] {
  return report.probes.find((probe) => probe.name === "tool_calling")?.toolCallingOutcome;
}

export function toolCallingNote(
  report: GatewayReadinessReport,
  t: I18nTranslate,
): string | undefined {
  const outcome = toolCallingOutcomeOf(report);
  return outcome === undefined ? undefined : t(`settings.models.toolOutcome.${outcome}`);
}

export function firstActionableProbeMessage(report: GatewayReadinessReport): string | undefined {
  // The tool-calling probe with a closed outcome is worded by `toolCallingNote`, in the person's
  // language, not by the server's English evidence.
  const issue = report.probes.find(
    (probe) =>
      probe.status !== "passed" &&
      probe.status !== "skipped" &&
      !(probe.name === "tool_calling" && probe.toolCallingOutcome !== undefined),
  );
  return issue?.warning ?? issue?.evidence;
}

export function inactiveChatModelIds(
  models: readonly ModelCapability[],
  readiness: Record<string, ReadinessRunState>,
): readonly string[] {
  return models
    .filter(
      (model) =>
        isConversationEligibleModel(model) &&
        readiness[model.id]?.status !== "running" &&
        !chatReadinessPassed(readiness[model.id], model.conversationReady),
    )
    .map((model) => model.id);
}
