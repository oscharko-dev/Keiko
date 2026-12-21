import { useEffect } from "react";
import {
  CLIENT_STAGE_DURATION_MS_MAX,
  type ClientWindowHelpVoiceState,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { fetchVoiceCapability, subscribeVoiceCapabilityInvalidation } from "@/lib/api";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { VoiceCapabilityResolution } from "@/lib/types";
import { dictationCaptureSupported } from "../hooks/dictation-recorder";
import { supportsDictation } from "../hooks/useVoiceCapability";
import type { HelpTopic } from "./helpTopics";
import { canSpeak } from "./useGuideVoice";

const MESSAGE = "Window help stage.";
const STAGE = { stage: "window help", ordinal: 1 } as const;

/** What the orb can do with this gateway in this browser. */
function voiceStateOf(voice: VoiceCapabilityResolution): ClientWindowHelpVoiceState {
  const listens = supportsDictation(voice) && dictationCaptureSupported();
  if (canSpeak(voice)) return listens ? "both" : "speech-output";
  return listens ? "speech-to-text" : "none";
}

async function reportVoiceState(topic: HelpTopic): Promise<void> {
  const correlationId = newClientCorrelationId();
  const startedAt = performance.now();
  reportClientDiagnostic(MESSAGE, {
    correlationId,
    stageReport: { ...STAGE, phase: "started", windowHelp: { action: "voice", topic, voice: {} } },
  });
  // The request is the one the orb itself waits for; a failed one leaves him in text.
  const state = await fetchVoiceCapability().then(
    ({ voice }) => voiceStateOf(voice),
    () => "unknown" as const,
  );
  const elapsed = Math.round(performance.now() - startedAt);
  reportClientDiagnostic(MESSAGE, {
    correlationId,
    stageReport: {
      ...STAGE,
      phase: "settled",
      durationMs: Math.min(elapsed, CLIENT_STAGE_DURATION_MS_MAX),
      windowHelp: { action: "voice", topic, voice: { state } },
    },
  });
}

/**
 * Records what an orb can do by voice when it starts, and again when the gateway setup changes:
 * a closed value, never a model or a provider.
 */
export function useVoiceStateReport(topic: HelpTopic): void {
  useEffect(() => {
    const report = (): void => {
      void reportVoiceState(topic);
    };
    report();
    return subscribeVoiceCapabilityInvalidation(report);
  }, [topic]);
}
