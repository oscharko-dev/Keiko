// Issue #1556 — VAD decision logic. The pure `VoiceActivityState` is exhaustively unit-tested here;
// the WebAudio glue (createBrowserVoiceActivityDetector) is verified only to be inert without WebAudio
// (jsdom), since its analyser sampling cannot be driven without a real AudioContext.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBrowserVoiceActivityDetector,
  VoiceActivityState,
  type VoiceActivityThresholds,
} from "./voice-activity-detector";

const T: VoiceActivityThresholds = { rmsThreshold: 0.1, onsetMs: 100, trailingSilenceMs: 300 };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("VoiceActivityState", () => {
  it("fires speech-onset only after sustained above-threshold energy", () => {
    const s = new VoiceActivityState(T);
    expect(s.feed(0.5, 50)).toBeUndefined(); // 50ms < onsetMs
    expect(s.feed(0.5, 50)).toBe("speech-onset"); // 100ms reached
    expect(s.feed(0.5, 50)).toBeUndefined(); // already past onset
  });

  it("does not fire onset for a sub-threshold blip (debounce resets on a quiet sample)", () => {
    const s = new VoiceActivityState(T);
    expect(s.feed(0.5, 50)).toBeUndefined();
    expect(s.feed(0.0, 50)).toBeUndefined(); // resets the above-threshold accumulator
    expect(s.feed(0.5, 50)).toBeUndefined(); // only 50ms again
  });

  it("fires end-of-turn after a trailing silence that follows speech", () => {
    const s = new VoiceActivityState(T);
    expect(s.feed(0.5, 100)).toBe("speech-onset");
    expect(s.feed(0.0, 100)).toBeUndefined(); // 100ms silence
    expect(s.feed(0.0, 100)).toBeUndefined(); // 200ms
    expect(s.feed(0.0, 100)).toBe("end-of-turn"); // 300ms >= trailingSilenceMs
  });

  it("never fires end-of-turn without prior speech (initial silence is not a turn)", () => {
    const s = new VoiceActivityState(T);
    for (let i = 0; i < 20; i += 1) {
      expect(s.feed(0.0, 100)).toBeUndefined();
    }
  });

  it("resets after end-of-turn so a later utterance is detected afresh", () => {
    const s = new VoiceActivityState(T);
    s.feed(0.5, 100); // onset
    s.feed(0.0, 100);
    s.feed(0.0, 100);
    expect(s.feed(0.0, 100)).toBe("end-of-turn");
    expect(s.feed(0.5, 100)).toBe("speech-onset"); // new utterance
  });

  it("keeps the turn open across a brief mid-speech pause shorter than the silence window", () => {
    const s = new VoiceActivityState(T);
    s.feed(0.5, 100); // onset
    expect(s.feed(0.0, 100)).toBeUndefined(); // 100ms pause
    expect(s.feed(0.5, 100)).toBeUndefined(); // speech resumes → silence accumulator resets
    expect(s.feed(0.0, 100)).toBeUndefined();
    expect(s.feed(0.0, 100)).toBeUndefined();
    expect(s.feed(0.0, 100)).toBe("end-of-turn"); // a full 300ms pause finally ends it
  });

  it("uses adaptive noise floor to reject stationary room noise above the static gate", () => {
    const s = new VoiceActivityState({
      rmsThreshold: 0.014,
      onsetMs: 100,
      trailingSilenceMs: 300,
      adaptiveNoiseFloor: true,
      noiseFloorMultiplier: 2.2,
      noiseFloorMinRms: 0.004,
      noiseFloorMaxRms: 0.05,
    });
    for (let i = 0; i < 10; i += 1) {
      expect(s.feed(0.02, 50)).toBeUndefined();
    }
    expect(s.feed(0.08, 50)).toBeUndefined();
    expect(s.feed(0.08, 50)).toBe("speech-onset");
  });
});

describe("a pause after speech", () => {
  it("runs from the first quiet sample until speech goes on or the turn ends", () => {
    const s = new VoiceActivityState(T);
    s.feed(0.0, 100);
    expect(s.pausing).toBe(false); // silence before any speech is no pause
    s.feed(0.5, 100);
    expect(s.pausing).toBe(false);
    s.feed(0.0, 100);
    expect(s.pausing).toBe(true);
    s.feed(0.5, 100);
    expect(s.pausing).toBe(false);
    s.feed(0.0, 200);
    expect(s.pausing).toBe(true);
    expect(s.feed(0.0, 100)).toBe("end-of-turn");
    expect(s.pausing).toBe(false);
  });

  /** The browser detector over a microphone whose loudness the test sets. */
  function monitored(thresholds: VoiceActivityThresholds): {
    readonly mic: { level: number };
    readonly events: string[];
    readonly stop: () => void;
  } {
    const mic = { level: 0 };
    vi.stubGlobal(
      "AudioContext",
      class {
        readonly state = "running";
        createMediaStreamSource = (): unknown => ({ connect: vi.fn(), disconnect: vi.fn() });
        createAnalyser = (): unknown => ({
          fftSize: 0,
          getFloatTimeDomainData: (buffer: Float32Array): void => {
            buffer.fill(mic.level);
          },
        });
        close = (): Promise<void> => Promise.resolve();
      },
    );
    const events: string[] = [];
    const monitor = createBrowserVoiceActivityDetector(thresholds, (pausing) => {
      events.push(pausing ? "pause" : "no pause");
    }).start({} as MediaStream, (event) => {
      events.push(event);
    });
    return {
      mic,
      events,
      stop: (): void => {
        monitor.stop();
      },
    };
  }

  it("is reported by the browser detector, once per change", () => {
    vi.useFakeTimers();
    const { mic, events } = monitored(T);
    mic.level = 0.5;
    vi.advanceTimersByTime(200);
    mic.level = 0;
    vi.advanceTimersByTime(200);
    expect(events).toEqual(["speech-onset", "pause"]);
    mic.level = 0.5;
    vi.advanceTimersByTime(100);
    mic.level = 0;
    vi.advanceTimersByTime(300);
    expect(events.slice(2)).toEqual(["no pause", "pause", "no pause", "end-of-turn"]);
  });

  it("is over once the monitor stops", () => {
    vi.useFakeTimers();
    const { mic, events, stop } = monitored(T);
    mic.level = 0.5;
    vi.advanceTimersByTime(100);
    mic.level = 0;
    vi.advanceTimersByTime(100);
    stop();
    expect(events).toEqual(["speech-onset", "pause", "no pause"]);
    stop();
    expect(events).toHaveLength(3);
  });

  it("follows a length that changes while the microphone listens", () => {
    vi.useFakeTimers();
    const pause = { ms: 300 };
    const { mic, events } = monitored({
      ...T,
      get trailingSilenceMs(): number {
        return pause.ms;
      },
    });
    mic.level = 0.5;
    vi.advanceTimersByTime(100);
    mic.level = 0;
    pause.ms = 1_000;
    vi.advanceTimersByTime(900);
    expect(events).not.toContain("end-of-turn");
    vi.advanceTimersByTime(100);
    expect(events).toContain("end-of-turn");
  });
});

describe("createBrowserVoiceActivityDetector", () => {
  it("returns an inert monitor when WebAudio is unavailable (jsdom) without throwing", () => {
    const detector = createBrowserVoiceActivityDetector(T);
    const onEvent = vi.fn();
    const monitor = detector.start({} as unknown as MediaStream, onEvent);
    expect(monitor.available).toBe(false);
    expect(onEvent).not.toHaveBeenCalled();
    expect(() => monitor.stop()).not.toThrow();
  });

  it("returns an inert monitor when WebAudio cannot attach the supplied stream", () => {
    const close = vi.fn(async () => {});
    class ThrowingAudioContext {
      readonly close = close;
      createMediaStreamSource(): never {
        throw new Error("invalid stream");
      }
    }
    vi.stubGlobal("AudioContext", ThrowingAudioContext);
    const detector = createBrowserVoiceActivityDetector(T);
    const onEvent = vi.fn();

    const monitor = detector.start({} as unknown as MediaStream, onEvent);

    expect(monitor.available).toBe(false);
    expect(onEvent).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(() => monitor.stop()).not.toThrow();
  });
  it("allows silent renewal only while the analysis context is running", () => {
    let state = "running";
    class TestAudioContext {
      get state(): string {
        return state;
      }
      createMediaStreamSource(): { connect: () => void; disconnect: () => void } {
        return { connect: (): void => {}, disconnect: (): void => {} };
      }
      createAnalyser(): { fftSize: number; getFloatTimeDomainData: () => void } {
        return { fftSize: 0, getFloatTimeDomainData: (): void => {} };
      }
      async close(): Promise<void> {
        state = "closed";
      }
    }
    vi.stubGlobal("AudioContext", TestAudioContext);
    const monitor = createBrowserVoiceActivityDetector(T).start({} as MediaStream, vi.fn());
    expect(monitor.available).toBe(true);
    state = "suspended";
    expect(monitor.available).toBe(false);
    monitor.stop();
    expect(monitor.available).toBe(false);
  });
});
