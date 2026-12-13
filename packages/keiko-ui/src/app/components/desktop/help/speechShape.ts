/** Seconds between two loudness values. */
const HOP_SECONDS = 0.01;
/** Breath and room noise stay below this share of the voice, so the mouth is closed in pauses. */
const QUIET = 0.1;
const BEAT_SEARCH_SECONDS = 0.8;
const BEAT_GAP_SECONDS = 1.25;
const INTRODUCTION_SECONDS = { shortest: 2.3, longest: 3.2, unknown: 2.6 } as const;

/** An emphasised moment of the voice, where Keiko makes a gesture. */
export interface SpeechBeat {
  readonly at: number;
  readonly size: number;
}

/** What Keiko's mouth and fins follow in one spoken clip. */
export interface SpeechShape {
  readonly levels: readonly number[];
  readonly beats: readonly SpeechBeat[];
  /** How long Keiko waves if this clip is his introduction: up to its first real pause. */
  readonly introSeconds: number;
}

/** Decodes one clip in the browser. Nothing is played and nothing is kept but numbers. */
export async function analyseSpeech(audio: ArrayBuffer): Promise<SpeechShape> {
  const context = new OfflineAudioContext(1, 1, 24_000);
  // Decoding takes the buffer away from its owner, so it gets a copy.
  const clip = await context.decodeAudioData(audio.slice(0));
  return speechShape(clip.getChannelData(0), clip.sampleRate);
}

export function speechShape(samples: Float32Array, sampleRate: number): SpeechShape {
  const levels = speechLevels(samples, sampleRate);
  return { levels, beats: speechBeats(levels), introSeconds: introductionSeconds(levels) };
}

/** The loudness at `seconds` into the clip, from 0 to 1. */
export function levelAt(shape: SpeechShape, seconds: number): number {
  return shape.levels[Math.floor(seconds / HOP_SECONDS)] ?? 0;
}

function speechLevels(samples: Float32Array, sampleRate: number): readonly number[] {
  const hop = Math.max(1, Math.round(sampleRate * HOP_SECONDS));
  const loudness: number[] = [];
  for (let start = 0; start < samples.length; start += hop) {
    const part = samples.subarray(start, start + hop * 2);
    const energy = part.reduce((sum, sample) => sum + sample * sample, 0);
    loudness.push(Math.sqrt(energy / part.length));
  }
  const loud = [...loudness].sort((a, b) => a - b)[Math.floor(loudness.length * 0.93)] ?? 0;
  if (loud === 0) return loudness.map(() => 0);
  return loudness.map((value) => clamp((value / loud - QUIET) / (1 - QUIET)) ** 0.85);
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function index(seconds: number): number {
  return Math.round(seconds / HOP_SECONDS);
}

/** The emphasised moments, close enough together to read as explaining. */
function speechBeats(levels: readonly number[]): readonly SpeechBeat[] {
  const beats: SpeechBeat[] = [];
  const last = levels.length - index(0.4);
  let from = index(0.45);
  while (from < last) {
    const beat = loudestMoment(levels, from);
    beats.push({ at: beat.start * HOP_SECONDS, size: 0.8 + 0.45 * Math.min(1, beat.sum / 12) });
    from = beat.start + index(BEAT_GAP_SECONDS);
  }
  return beats;
}

function loudestMoment(
  levels: readonly number[],
  from: number,
): { readonly start: number; readonly sum: number } {
  let loudest = { start: from, sum: -1 };
  const end = Math.min(levels.length, from + index(BEAT_SEARCH_SECONDS));
  for (let start = from; start < end; start += 2) {
    const sum = levels.slice(start, start + 12).reduce((total, level) => total + level, 0);
    if (sum > loudest.sum) loudest = { start, sum };
  }
  return loudest;
}

function introductionSeconds(levels: readonly number[]): number {
  let quiet = 0;
  // The greeting word itself is over after about a second.
  for (let at = index(1.1); at < levels.length; at += 1) {
    quiet = (levels[at] ?? 0) < 0.05 ? quiet + 1 : 0;
    if (quiet >= index(0.14)) {
      const { shortest, longest } = INTRODUCTION_SECONDS;
      return Math.min(longest, Math.max(shortest, at * HOP_SECONDS));
    }
  }
  return INTRODUCTION_SECONDS.unknown;
}
