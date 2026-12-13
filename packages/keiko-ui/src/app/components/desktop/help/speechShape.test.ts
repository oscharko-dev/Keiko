import { afterEach, describe, expect, it, vi } from "vitest";
import { analyseSpeech, levelAt, speechShape } from "./speechShape";

const RATE = 8_000;

/** A tone for each [seconds, loudness] part, one after another. */
function voice(...parts: readonly (readonly [seconds: number, loudness: number])[]): Float32Array {
  return Float32Array.from(
    parts.flatMap(([seconds, loudness]) =>
      Array.from({ length: seconds * RATE }, (_, at) => loudness * Math.sin(at)),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the shape of a spoken clip", () => {
  it("opens the mouth with the voice and closes it in pauses", () => {
    const shape = speechShape(voice([1, 0.5], [0.5, 0.01], [1, 0.5]), RATE);
    expect(levelAt(shape, 0.5)).toBeGreaterThan(0.8);
    expect(levelAt(shape, 1.25)).toBe(0);
    expect(levelAt(shape, 2)).toBeGreaterThan(0.8);
    expect(levelAt(shape, 60)).toBe(0);
    expect(shape.levels.every((level) => level >= 0 && level <= 1)).toBe(true);
  });

  it("finds emphasised moments that are far enough apart for a gesture", () => {
    const { beats } = speechShape(voice([6, 0.5]), RATE);
    expect(beats.length).toBeGreaterThan(2);
    const gaps = beats.slice(1).map((beat, index) => beat.at - (beats[index]?.at ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1.24);
    expect(beats.every(({ at }) => at >= 0.45 && at < 6)).toBe(true);
  });

  it("ends the waving at the first real pause, within its limits", () => {
    const pauseAt = (seconds: number): number =>
      speechShape(voice([seconds, 0.5], [0.5, 0], [1, 0.5]), RATE).introSeconds;
    expect(pauseAt(1.5)).toBe(2.3);
    expect(pauseAt(2.6)).toBeCloseTo(2.74, 1);
    expect(pauseAt(5)).toBe(3.2);
    expect(speechShape(voice([4, 0.5]), RATE).introSeconds).toBe(2.6);
  });

  it("has nothing to move for silence or an empty clip", () => {
    expect(speechShape(new Float32Array(), RATE)).toEqual({
      levels: [],
      beats: [],
      introSeconds: 2.6,
    });
    expect(new Set(speechShape(voice([1, 0]), RATE).levels)).toEqual(new Set([0]));
  });

  it("decodes a copy, so that the clip itself can still be played", async () => {
    const audio = new ArrayBuffer(8);
    const decode = vi.fn((_: ArrayBuffer) =>
      Promise.resolve({ sampleRate: RATE, getChannelData: () => voice([1, 0.5]) }),
    );
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        decodeAudioData = decode;
      },
    );
    expect(levelAt(await analyseSpeech(audio), 0.5)).toBeGreaterThan(0.8);
    expect(decode.mock.calls[0]?.[0]).not.toBe(audio);
  });
});
