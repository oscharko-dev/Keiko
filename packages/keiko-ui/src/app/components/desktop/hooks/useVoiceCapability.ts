// Issue #495, Epic #491 — non-blocking voice-capability probe for the chat composer.
//
// The composer must consult the local voice-capability resolution (Issue #493) BEFORE rendering any
// dictation affordance, but that probe must NEVER block composer rendering: in a no-voice deployment
// the composer stays clean, stable, and fully text-capable. This hook fires the probe lazily on first
// mount and returns `undefined` until it resolves; the composer renders fully meanwhile and only adds
// the microphone affordance once the resolution reports speech-to-text capability.

import { useEffect, useState } from "react";
import {
  clearVoiceCapabilityCacheForTests as clearApiVoiceCapabilityCacheForTests,
  fetchVoiceCapability,
  subscribeVoiceCapabilityInvalidation,
} from "@/lib/api";
import type { VoiceCapabilityResolution } from "@/lib/types";
import { useAskAgainOnSessionReturn } from "./useAskAgainOnSessionReturn";

// The API layer owns the shared single-flight cache so successful gateway setup can invalidate it
// without coupling the setup surface back to this React hook.
export function clearVoiceCapabilityCacheForTests(): void {
  clearApiVoiceCapabilityCacheForTests();
}

// Returns the resolved voice capability, or `undefined` while the probe is in flight or after it
// failed. A probe Keiko did not answer (not connected, restarting) is asked again once the window
// has a session. Callers MUST treat `undefined` and an unavailable resolution identically — render no voice
// affordance — so a slow or failed probe can never leave a broken control in the composer (AC1).
export function useVoiceCapability(): VoiceCapabilityResolution | undefined {
  const [resolution, setResolution] = useState<VoiceCapabilityResolution | undefined>(undefined);
  const [askedAgain, setAskedAgain] = useState(0);
  const noteFailure = useAskAgainOnSessionReturn(() => setAskedAgain((count) => count + 1));

  useEffect(() => {
    let cancelled = false;
    let generation = 0;
    const resolveCapability = (): void => {
      const currentGeneration = generation + 1;
      generation = currentGeneration;
      setResolution(undefined);
      void fetchVoiceCapability().then(
        ({ voice }) => {
          if (!cancelled && generation === currentGeneration) setResolution(voice);
        },
        (error: unknown) => {
          // Fail safe: a failed probe leaves the resolution undefined, so the mic stays hidden and
          // the composer remains fully usable. Never logs errors that may carry transport detail.
          if (!cancelled && generation === currentGeneration) noteFailure(error);
        },
      );
    };
    resolveCapability();
    const unsubscribe = subscribeVoiceCapabilityInvalidation(resolveCapability);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [askedAgain, noteFailure]);

  return resolution;
}

// True only when the resolved capability advertises controlled speech-to-text dictation. STT-only is
// the single profile Issue #495 surfaces; speech output and full-realtime conversation are deliberately
// NOT actioned here (a transcription endpoint can never imply full Voice Digital Twin conversation —
// AC5). `undefined` (unresolved/failed) and any unavailable resolution both return false.
export function supportsDictation(resolution: VoiceCapabilityResolution | undefined): boolean {
  return resolution !== undefined && resolution.available && resolution.capabilities.speechToText;
}

// True only when the resolved capability is the full-realtime profile — the single profile that may
// open the WebSocket control plane and the browser WebRTC media plane (Issue #497, AC1/AC3). Reuses
// the same module-cached probe (no second fetch). STT-only and speech-output deployments return false,
// so they expose dictation but never the realtime transport. `undefined` (unresolved/failed) and any
// unavailable resolution both return false, so a slow or failed probe never lights up the realtime UI.
export function supportsRealtimeVoice(resolution: VoiceCapabilityResolution | undefined): boolean {
  return (
    resolution !== undefined &&
    resolution.available &&
    resolution.profile === "full-realtime" &&
    resolution.capabilities.realtimeVoice &&
    resolution.transport.webrtcMedia
  );
}

// True only when the resolved capability advertises independent text-to-speech output. Realtime is
// input/VAD/transcription-only and never supplies assistant speech. This is the Issue #501 gate: it is
// satisfied by the `speech-output` profile and by an aggregate `full-realtime` resolution only when a
// separate TTS capability is reachable, but NEVER by speech-to-text or Realtime alone.
// Reuses the same module-cached probe (no second fetch). `undefined` (unresolved/failed) and any
// unavailable resolution both return false, so a slow or failed probe never lights up the playback UI
// and Keiko answers in text with no broken playback affordance (AC1).
export function supportsSpeechOutput(resolution: VoiceCapabilityResolution | undefined): boolean {
  return (
    resolution !== undefined &&
    resolution.available &&
    resolution.capabilities.speechOutput &&
    (resolution.profile === "speech-output" || resolution.profile === "full-realtime")
  );
}
