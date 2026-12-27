// Issue #1559, Epic #1556 — the UI state hook behind the chat dialog-mode switch and voice-profile
// selection. It owns NO active transport and NO orchestration: it gates availability off the existing
// capability probe, persists a content-free persona preference, and exposes the active flag plus
// enter / leave intents. The actual spoken-dialogue controller is `useRealtimeVoice` in
// ChatWindow; this hook only records the user's intent so the two stay decoupled (a no-op enter on an
// unavailable deployment can never start a session).
//
// Fail-closed everywhere: an undefined / unavailable capability, an empty persona list, a stale or
// corrupt localStorage value, or a missing `window` (SSR) all resolve to "no dialogue offered" or the
// first available persona. The persisted value is the persona ENUM only ("male" | "female" | "neutral")
// — never a voice id — so nothing content-bearing is written to disk.

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { VoicePersona } from "@oscharko-dev/keiko-contracts";
import { VOICE_PERSONAS } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import type { VoiceCapabilityResolution } from "@/lib/types";
import { realtimeVoiceTransportSupported } from "./voice-rtc-transport";
import {
  voiceDialogueModeForResolution,
  type VoiceDialogueCapture,
} from "./voice-dialogue-session";
import { dictationCaptureSupported } from "./dictation-recorder";
import {
  claimVoiceCapture,
  releaseVoiceCapture,
  resetVoiceCaptureOwnerForTests,
  subscribeVoiceCaptureOwner,
  voiceCaptureLeaseAvailable,
} from "./voice-capture-owner";

export const VOICE_PERSONA_STORAGE_KEY = "keiko.voice.dialog.persona";
export const VOICE_PERSONA_CHANGED_EVENT = "keiko:voice-dialog-persona";

const VALID_PERSONAS: ReadonlySet<string> = new Set(VOICE_PERSONAS);

export function resetVoiceDialogueOwnerForTests(): void {
  resetVoiceCaptureOwnerForTests();
}

export interface UseVoiceDialogModeOptions {
  readonly capability: VoiceCapabilityResolution | undefined;
  readonly captureOwner?: string | undefined;
}

export interface VoiceDialogMode {
  // True only when the deployment can capture speech, speak answers, and offers at least one persona.
  readonly available: boolean;
  readonly capture: VoiceDialogueCapture;
  readonly captureLease: symbol;
  // The personas the deployment offers, in canonical VOICE_PERSONAS order. Empty when unavailable.
  readonly availablePersonas: readonly VoicePersona[];
  // The selected persona (always one of availablePersonas while available; the first otherwise).
  readonly persona: VoicePersona;
  readonly selectPersona: (persona: VoicePersona) => void;
  // Whether the user has entered spoken dialogue. Always false while unavailable.
  readonly active: boolean;
  readonly enter: () => boolean;
  readonly leave: () => void;
}

// Read the persisted persona, re-validated against the personas this deployment currently offers. A
// value that is absent, malformed, or no longer offered (deployment changed) falls back to the first
// available persona, so the selection is never stale or invalid (fail-closed). Never throws: a missing
// or sandboxed localStorage (SSR, privacy mode) is caught and treated as "no stored preference".
export function readVoicePersonaPreference(
  available: readonly VoicePersona[],
): VoicePersona | undefined {
  if (available.length === 0) {
    return undefined;
  }
  let stored: string | null = null;
  try {
    stored =
      typeof window === "undefined" ? null : window.localStorage.getItem(VOICE_PERSONA_STORAGE_KEY);
  } catch {
    stored = null;
  }
  if (stored !== null && VALID_PERSONAS.has(stored) && available.includes(stored as VoicePersona)) {
    return stored as VoicePersona;
  }
  return available[0];
}

// Persist the persona enum. Swallows storage failures (quota, privacy mode, SSR) so a chat that cannot
// persist a preference still works for the current session.
export function writeVoicePersonaPreference(persona: VoicePersona): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(VOICE_PERSONA_STORAGE_KEY, persona);
    }
  } catch {
    // best-effort: a non-persisted preference is acceptable; the in-memory selection still applies.
  }
  // Announced also when storage refused the write: an open Chat must follow the change either way.
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(VOICE_PERSONA_CHANGED_EVENT, { detail: persona }));
  }
}

function personaOrUndefined(value: unknown): VoicePersona | undefined {
  return typeof value === "string" && VALID_PERSONAS.has(value)
    ? (value as VoicePersona)
    : undefined;
}

export function useVoiceDialogMode(options: UseVoiceDialogModeOptions): VoiceDialogMode {
  const { capability } = options;
  const internalOwner = useId();
  const owner = options.captureOwner ?? internalOwner;
  const leaseRef = useRef(Symbol("voice-dialogue-capture"));
  const captureAvailable = useSyncExternalStore(
    subscribeVoiceCaptureOwner,
    () => voiceCaptureLeaseAvailable(owner, leaseRef.current),
    () => voiceCaptureLeaseAvailable(owner, leaseRef.current),
  );

  // The personas are taken straight from the capability (already sorted canonically by the contract).
  // Joined into a stable string so the memo key does not churn on a new-but-equal array each render.
  const personaKey = (capability?.availableVoicePersonas ?? []).join(",");
  const availablePersonas = useMemo<readonly VoicePersona[]>(
    () => capability?.availableVoicePersonas ?? [],
    // personaKey captures the content; capability identity is intentionally not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [personaKey],
  );

  // The product conversation surface prefers native WebRTC but can run a turn-based spoken session
  // when STT, canonical chat and mapped TTS are available.
  const mode = voiceDialogueModeForResolution(
    capability,
    realtimeVoiceTransportSupported(),
    dictationCaptureSupported(),
  );
  const deploymentAvailable = mode.offered;
  const available = deploymentAvailable && captureAvailable;

  // An empty capability probe has no selection yet. Its placeholder must never override a
  // saved voice when the real list arrives.
  const [choice, setChoice] = useState(() => readVoicePersonaPreference(availablePersonas));
  const persona =
    choice !== undefined && availablePersonas.includes(choice)
      ? choice
      : (readVoicePersonaPreference(availablePersonas) ?? VOICE_PERSONAS[0]!);
  const [active, setActive] = useState(false);

  // Re-validate the selection whenever the offered personas change (deployment switch, late probe). A
  // selection no longer offered is replaced by the current validated preference.
  useEffect(() => {
    if (availablePersonas.length === 0) return;
    setChoice((current) =>
      current !== undefined && availablePersonas.includes(current)
        ? current
        : readVoicePersonaPreference(availablePersonas),
    );
  }, [availablePersonas]);

  // The announced voice is the person's latest choice, so it is kept even while an empty probe
  // offers nothing to validate it against; the effect above and `persona` validate it as soon as
  // the list returns. Without a usable value the stored preference decides again.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const applyAnnounced = (event: Event): void => {
      setChoice(personaOrUndefined((event as CustomEvent<unknown>).detail));
    };
    const applyStored = (event: StorageEvent): void => {
      if (event.key === VOICE_PERSONA_STORAGE_KEY) setChoice(personaOrUndefined(event.newValue));
    };
    window.addEventListener(VOICE_PERSONA_CHANGED_EVENT, applyAnnounced);
    window.addEventListener("storage", applyStored);
    return () => {
      window.removeEventListener(VOICE_PERSONA_CHANGED_EVENT, applyAnnounced);
      window.removeEventListener("storage", applyStored);
    };
  }, []);

  // Leaving is forced the moment the deployment stops offering dialogue, so a capability that flips to
  // unavailable mid-session can never leave the controls stranded in an active state (AC3).
  useEffect(() => {
    if (!deploymentAvailable) {
      setActive(false);
      releaseVoiceCapture(leaseRef.current);
    }
  }, [deploymentAvailable, owner]);

  useEffect((): (() => void) => {
    const lease = leaseRef.current;
    setActive(false);
    return (): void => {
      releaseVoiceCapture(lease);
    };
  }, [owner]);

  const selectPersona = useCallback(
    (next: VoicePersona) => {
      if (!availablePersonas.includes(next)) {
        return;
      }
      setChoice(next);
      writeVoicePersonaPreference(next);
    },
    [availablePersonas],
  );

  const enter = useCallback((): boolean => {
    // Fail-closed: entering is a no-op when no dialogue is offered, so the switch can never start a
    // session the deployment cannot hold.
    if (deploymentAvailable && claimVoiceCapture(owner, leaseRef.current)) {
      setActive(true);
      return true;
    }
    return false;
  }, [deploymentAvailable, owner]);

  const leave = useCallback(() => {
    releaseVoiceCapture(leaseRef.current);
    setActive(false);
  }, []);

  return {
    available,
    capture: available ? mode.capture : "none",
    captureLease: leaseRef.current,
    availablePersonas,
    persona,
    selectPersona,
    active: active && available,
    enter,
    leave,
  };
}
