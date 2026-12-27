// Issue #1559 — mutation-robust coverage of the useVoiceDialogMode hook.
// Tests drive through all four capability profiles, the empty-personas edge case, localStorage
// persistence / stale-validation, SSR safety, and the enter / leave / selectPersona behaviours.
// No real React rendering is needed (all hook-only via renderHook).

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetVoiceDialogueOwnerForTests,
  useVoiceDialogMode,
  writeVoicePersonaPreference,
} from "./useVoiceDialogMode";
import type { VoiceCapabilityResolution } from "@/lib/types";
import type { VoicePersona } from "@oscharko-dev/keiko-contracts";

// ─── Capability fixtures ────────────────────────────────────────────────────────
const PERSONAS: readonly VoicePersona[] = ["male", "female", "neutral"];

const NONE: VoiceCapabilityResolution = {
  available: false,
  profile: "none",
  capabilities: { speechToText: false, speechOutput: false, realtimeVoice: false },
  transport: { websocketControl: false, webrtcMedia: false },
  availableVoicePersonas: [],
  reason: "no-voice-provider",
};

const STT: VoiceCapabilityResolution = {
  available: true,
  profile: "speech-to-text",
  capabilities: { speechToText: true, speechOutput: false, realtimeVoice: false },
  transport: { websocketControl: true, webrtcMedia: false },
  availableVoicePersonas: [],
};

const SPEECH_OUTPUT: VoiceCapabilityResolution = {
  available: true,
  profile: "speech-output",
  capabilities: { speechToText: false, speechOutput: true, realtimeVoice: false },
  transport: { websocketControl: true, webrtcMedia: false },
  availableVoicePersonas: PERSONAS,
};

const FULL_REALTIME_EMPTY_PERSONAS: VoiceCapabilityResolution = {
  available: true,
  profile: "full-realtime",
  capabilities: { speechToText: true, speechOutput: true, realtimeVoice: true },
  transport: { websocketControl: true, webrtcMedia: true },
  availableVoicePersonas: [],
};

const FULL_REALTIME: VoiceCapabilityResolution = {
  available: true,
  profile: "full-realtime",
  capabilities: { speechToText: true, speechOutput: true, realtimeVoice: true },
  transport: { websocketControl: true, webrtcMedia: true },
  availableVoicePersonas: PERSONAS,
};

const FULL_REALTIME_NO_WEBRTC: VoiceCapabilityResolution = {
  ...FULL_REALTIME,
  transport: { websocketControl: true, webrtcMedia: false },
};

const STORAGE_KEY = "keiko.voice.dialog.persona";

class StubMediaRecorder {
  static isTypeSupported = (): boolean => true;
}

class StubRTCPeerConnection {
  addTransceiver(): never {
    throw new Error("availability tests do not create a peer connection");
  }
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("MediaRecorder", StubMediaRecorder);
  vi.stubGlobal("RTCPeerConnection", StubRTCPeerConnection);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  resetVoiceDialogueOwnerForTests();
  localStorage.clear();
  vi.unstubAllGlobals();
});

// ─── Availability gating ────────────────────────────────────────────────────────

describe("useVoiceDialogMode — availability gating", () => {
  it("is unavailable when capability is undefined (unresolved / failed probe)", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: undefined }));
    expect(result.current.available).toBe(false);
    expect(result.current.active).toBe(false);
  });

  it("is unavailable for the 'none' profile", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: NONE }));
    expect(result.current.available).toBe(false);
  });

  it("is unavailable for the 'speech-to-text' (STT-only) profile", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: STT }));
    expect(result.current.available).toBe(false);
  });

  it("is unavailable for a 'speech-output' deployment (no user speech capture)", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: SPEECH_OUTPUT }));
    expect(result.current.available).toBe(false);
  });

  it("is unavailable when full-realtime has NO advertised personas", () => {
    const { result } = renderHook(() =>
      useVoiceDialogMode({ capability: FULL_REALTIME_EMPTY_PERSONAS }),
    );
    expect(result.current.available).toBe(false);
    expect(result.current.availablePersonas).toHaveLength(0);
  });

  it("is available when full-realtime has at least one persona and browser WebRTC", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    expect(result.current.available).toBe(true);
    expect(result.current.availablePersonas).toEqual(PERSONAS);
  });

  it("allows only one mounted chat to own realtime voice at a time", () => {
    const first = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    const second = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));

    act(() => first.result.current.enter());
    expect(first.result.current.active).toBe(true);
    expect(second.result.current.available).toBe(false);

    act(() => second.result.current.enter());
    expect(second.result.current.active).toBe(false);

    act(() => first.result.current.leave());
    expect(second.result.current.available).toBe(true);
  });

  it("blocks a second capture lease even when both modes belong to one chat", () => {
    const first = renderHook(() =>
      useVoiceDialogMode({ capability: FULL_REALTIME, captureOwner: "chat-a" }),
    );
    const second = renderHook(() =>
      useVoiceDialogMode({ capability: FULL_REALTIME, captureOwner: "chat-a" }),
    );

    let firstClaimed = false;
    act(() => {
      firstClaimed = first.result.current.enter();
    });
    expect(firstClaimed).toBe(true);
    expect(second.result.current.available).toBe(false);

    let secondClaimed = true;
    act(() => {
      secondClaimed = second.result.current.enter();
    });
    expect(secondClaimed).toBe(false);
    expect(second.result.current.active).toBe(false);
  });

  it("deactivates and releases capture when the owner identity changes", () => {
    const first = renderHook(
      ({ owner }: { readonly owner: string }) =>
        useVoiceDialogMode({ capability: FULL_REALTIME, captureOwner: owner }),
      { initialProps: { owner: "chat-a" } },
    );
    const second = renderHook(() =>
      useVoiceDialogMode({ capability: FULL_REALTIME, captureOwner: "chat-b" }),
    );

    act(() => first.result.current.enter());
    expect(first.result.current.active).toBe(true);
    expect(second.result.current.available).toBe(false);

    first.rerender({ owner: "chat-a-replacement" });

    expect(first.result.current.active).toBe(false);
    expect(second.result.current.available).toBe(true);
  });

  it("offers batch capture when native WebRTC media is unavailable", () => {
    const { result } = renderHook(() =>
      useVoiceDialogMode({ capability: FULL_REALTIME_NO_WEBRTC }),
    );
    expect(result.current.available).toBe(true);
    expect(result.current.capture).toBe("batch");
  });

  it("is unavailable when the browser cannot capture realtime audio, even for full-realtime", () => {
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    expect(result.current.available).toBe(false);
  });

  it("uses batch capture when RTCPeerConnection is absent", () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("MediaRecorder", StubMediaRecorder);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    expect(result.current.available).toBe(true);
    expect(result.current.capture).toBe("batch");
  });

  it("uses batch capture when WebRTC cannot enforce a send-only microphone transceiver", () => {
    vi.stubGlobal("RTCPeerConnection", class {});
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    expect(result.current.available).toBe(true);
    expect(result.current.capture).toBe("batch");
  });
});

// ─── Persona defaults ────────────────────────────────────────────────────────────

describe("useVoiceDialogMode — persona default and persistence", () => {
  it("defaults to the first offered persona when no stored preference exists", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    expect(result.current.persona).toBe("male");
  });

  it("restores the saved voice when the initial capability probe completes after mount", () => {
    localStorage.setItem(STORAGE_KEY, "neutral");
    const { result, rerender } = renderHook(
      (capability: VoiceCapabilityResolution | undefined) => useVoiceDialogMode({ capability }),
      { initialProps: undefined as VoiceCapabilityResolution | undefined },
    );
    expect(result.current.available).toBe(false);
    rerender(FULL_REALTIME);
    expect(result.current.persona).toBe("neutral");
    act(() => result.current.enter());
    expect(result.current.active).toBe(true);
    expect(result.current.persona).toBe("neutral");
  });

  it("keeps a session-only voice across an empty capability probe", () => {
    const { result, rerender } = renderHook(
      (options: { capability: VoiceCapabilityResolution | undefined }) =>
        useVoiceDialogMode(options),
      { initialProps: { capability: FULL_REALTIME as VoiceCapabilityResolution | undefined } },
    );
    const setItem = vi.fn(() => {
      throw new DOMException("Storage unavailable", "QuotaExceededError");
    });
    vi.stubGlobal("localStorage", { setItem, getItem: () => null });
    try {
      act(() => result.current.selectPersona("neutral"));
      expect(setItem).toHaveBeenCalledWith(STORAGE_KEY, "neutral");
      expect(result.current.persona).toBe("neutral");
      rerender({ capability: undefined });
      expect(result.current.available).toBe(false);
      rerender({ capability: FULL_REALTIME });
      expect(result.current.persona).toBe("neutral");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])(
    "speaks with the voice chosen in Settings during an empty capability probe (storage: %s)",
    (storage) => {
      const { result, rerender } = renderHook(
        (options: { capability: VoiceCapabilityResolution | undefined }) =>
          useVoiceDialogMode(options),
        { initialProps: { capability: FULL_REALTIME as VoiceCapabilityResolution | undefined } },
      );
      act(() => result.current.selectPersona("male"));
      rerender({ capability: undefined });
      if (!storage) {
        vi.stubGlobal("localStorage", {
          setItem: () => {
            throw new DOMException("Storage unavailable", "QuotaExceededError");
          },
          getItem: () => null,
        });
      }
      try {
        act(() => writeVoicePersonaPreference("neutral"));
        rerender({ capability: FULL_REALTIME });
        expect(result.current.persona).toBe("neutral");
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("follows a change another tab stored during an empty probe, and ignores a malformed one", () => {
    const { result, rerender } = renderHook(
      (options: { capability: VoiceCapabilityResolution | undefined }) =>
        useVoiceDialogMode(options),
      { initialProps: { capability: FULL_REALTIME as VoiceCapabilityResolution | undefined } },
    );
    rerender({ capability: undefined });
    localStorage.setItem(STORAGE_KEY, "female");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, newValue: "female" }));
    });
    rerender({ capability: FULL_REALTIME });
    expect(result.current.persona).toBe("female");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, newValue: "robot" }));
    });
    expect(result.current.persona).toBe("female");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "another", newValue: "neutral" }));
    });
    expect(result.current.persona).toBe("female");
  });

  it("restores a valid stored persona on mount", () => {
    localStorage.setItem(STORAGE_KEY, "neutral");
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    expect(result.current.persona).toBe("neutral");
  });

  it("selectPersona updates the selection and writes to localStorage", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    act(() => result.current.selectPersona("female"));
    expect(result.current.persona).toBe("female");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("female");
  });

  it("selectPersona is a no-op for a persona not in the offered list", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    act(() => result.current.selectPersona("female"));
    act(() => result.current.selectPersona("not-a-persona" as VoicePersona));
    expect(result.current.persona).toBe("female");
  });
});

// ─── Stale / invalid stored persona ────────────────────────────────────────────

describe("useVoiceDialogMode — stale / invalid persona validation", () => {
  it("falls back to the first persona when the stored value is not a valid enum member", () => {
    localStorage.setItem(STORAGE_KEY, "INVALID");
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    expect(result.current.persona).toBe("male");
  });

  it("falls back when the stored persona is no longer offered by the deployment", () => {
    // Store "neutral" but offer only male/female.
    localStorage.setItem(STORAGE_KEY, "neutral");
    const SUBSET: VoiceCapabilityResolution = {
      ...FULL_REALTIME,
      availableVoicePersonas: ["male", "female"],
    };
    const { result } = renderHook(() => useVoiceDialogMode({ capability: SUBSET }));
    expect(result.current.persona).toBe("male");
  });

  it("snaps the persona when availablePersonas changes to a list that excludes the current selection", () => {
    localStorage.setItem(STORAGE_KEY, "neutral");
    const { result, rerender } = renderHook(
      ({ cap }: { cap: VoiceCapabilityResolution }) => useVoiceDialogMode({ capability: cap }),
      { initialProps: { cap: FULL_REALTIME } },
    );
    expect(result.current.persona).toBe("neutral");

    const SUBSET: VoiceCapabilityResolution = {
      ...FULL_REALTIME,
      availableVoicePersonas: ["male", "female"],
    };
    rerender({ cap: SUBSET });
    // "neutral" was removed; should snap to first offered.
    expect(result.current.persona).toBe("male");
  });
});

// ─── SSR / no-window safety ────────────────────────────────────────────────────

describe("useVoiceDialogMode — SSR safety", () => {
  it("does not throw when localStorage is absent (SSR simulation)", () => {
    const orig = Object.getOwnPropertyDescriptor(window, "localStorage");
    try {
      // Simulate a sandboxed or server context where localStorage throws.
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        get() {
          throw new Error("localStorage not available");
        },
      });
      expect(() =>
        renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME })),
      ).not.toThrow();
    } finally {
      if (orig) {
        Object.defineProperty(window, "localStorage", orig);
      }
    }
  });
});

// ─── Enter / leave ────────────────────────────────────────────────────────────────

describe("useVoiceDialogMode — enter / leave", () => {
  it("enter sets active to true when available", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    expect(result.current.active).toBe(false);
    act(() => result.current.enter());
    expect(result.current.active).toBe(true);
  });

  it("enter is a no-op when unavailable", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: NONE }));
    act(() => result.current.enter());
    expect(result.current.active).toBe(false);
  });

  it("leave resets active even when available", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: FULL_REALTIME }));
    act(() => result.current.enter());
    act(() => result.current.leave());
    expect(result.current.active).toBe(false);
  });

  it("forces active=false when the deployment becomes unavailable while the session is active", () => {
    const { result, rerender } = renderHook(
      ({ cap }: { cap: VoiceCapabilityResolution }) => useVoiceDialogMode({ capability: cap }),
      { initialProps: { cap: FULL_REALTIME } },
    );
    act(() => result.current.enter());
    expect(result.current.active).toBe(true);

    // Deployment flips to none (e.g., provider deregistered mid-session).
    rerender({ cap: NONE });
    expect(result.current.active).toBe(false);
    expect(result.current.available).toBe(false);
  });

  it("active is always false when available is false", () => {
    const { result } = renderHook(() => useVoiceDialogMode({ capability: STT }));
    // Entering is a no-op; the returned active must be the `active && available` guard.
    act(() => {
      // Force-set internal state directly is not possible; just verify the returned value.
    });
    expect(result.current.active).toBe(false);
  });
});
