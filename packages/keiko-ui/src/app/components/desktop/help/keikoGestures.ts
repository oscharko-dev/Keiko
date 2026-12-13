import type { KeikoAvatarFrame, KeikoRig } from "./keikoAvatarModule";
import type { KeikoOrbState } from "./KeikoOrb";
import { levelAt, type SpeechBeat, type SpeechShape } from "./speechShape";

/** The clip Keiko speaks. `shape` is null when the browser could not decode it. */
export interface KeikoVoiceClip {
  readonly audio: HTMLMediaElement;
  readonly shape: SpeechShape | null;
  readonly introduction: boolean;
}

export interface KeikoPresence {
  readonly state: KeikoOrbState;
  /** Null while Keiko shows a text instead of speaking it: his mouth then stays closed. */
  readonly clip: KeikoVoiceClip | null;
}

/** How far each fin opens to its side or points to the front. */
interface FinPose {
  readonly rightOut: number;
  readonly rightFront: number;
  readonly leftOut: number;
  readonly leftFront: number;
}

const REST: FinPose = { rightOut: 0, rightFront: 0, leftOut: 0, leftFront: 0 };

/** The order keeps both fins busy, so Keiko explains like a teacher and not like a pendulum. */
const GESTURES: readonly FinPose[] = [
  { ...REST, rightOut: 1 },
  { ...REST, leftFront: 1 },
  { ...REST, rightOut: 0.85, leftOut: 0.85 },
  { ...REST, rightFront: 1 },
  { ...REST, leftOut: 1 },
  { ...REST, rightFront: 0.8, leftFront: 0.8 },
];

const STEADY_FIRST = 0.9;
const STEADY_GAP = 1.7;
/** Fallback length of the waving when the clip could not be decoded. */
const INTRODUCTION_SECONDS = 2.6;

function ease(progress: number): number {
  const x = Math.min(1, Math.max(0, progress));
  return x * x * (3 - 2 * x);
}

function scaled(pose: FinPose, by: number): FinPose {
  return {
    rightOut: pose.rightOut * by,
    rightFront: pose.rightFront * by,
    leftOut: pose.leftOut * by,
    leftFront: pose.leftFront * by,
  };
}

function combined(a: FinPose, b: FinPose, pick: (a: number, b: number) => number): FinPose {
  return {
    rightOut: pick(a.rightOut, b.rightOut),
    rightFront: pick(a.rightFront, b.rightFront),
    leftOut: pick(a.leftOut, b.leftOut),
    leftFront: pick(a.leftFront, b.leftFront),
  };
}

function beatPose({ at, size }: SpeechBeat, number: number, seconds: number): FinPose {
  const weight = size * ease((seconds - at + 0.5) / 0.5) * ease((at + 1.05 - seconds) / 0.7);
  return scaled(GESTURES[number % GESTURES.length] ?? REST, weight);
}

/** The fins `seconds` into a clip with these emphasised moments. */
export function gestureAt(beats: readonly SpeechBeat[], seconds: number): FinPose {
  return beats.reduce(
    (pose, beat, number) => combined(pose, beatPose(beat, number, seconds), Math.max),
    REST,
  );
}

/** Without a decoded voice the gestures keep a steady rhythm. */
function steadyGestureAt(seconds: number): FinPose {
  const nearest = Math.max(0, Math.round((seconds - STEADY_FIRST) / STEADY_GAP));
  // A gesture fades out while the next one already starts, so the one before counts as well.
  return [nearest, Math.max(0, nearest - 1)].reduce((pose, number) => {
    const beat = { at: STEADY_FIRST + number * STEADY_GAP, size: 0.95 };
    return combined(pose, beatPose(beat, number, seconds), Math.max);
  }, REST);
}

function turnFin(
  { group, fin }: KeikoRig["right"],
  side: 1 | -1,
  out: number,
  front: number,
  lilt: number,
): void {
  group.rotation.x -= 0.3 * out + 0.85 * front;
  group.rotation.z += side * (out * (0.85 + 0.07 * lilt) - front * (0.3 + 0.05 * lilt));
  fin.morphTargetInfluences[0] = (fin.morphTargetInfluences[0] ?? 0) + 0.35 * out + 0.2 * front;
}

/** Adds the gesture to the pose the model already has from breathing and looking around. */
function applyGesture(rig: KeikoRig, pose: FinPose, seconds: number): void {
  const { rightOut, rightFront, leftOut, leftFront } = pose;
  const lilt = Math.sin(seconds * 10.5);
  turnFin(rig.right, -1, rightOut, rightFront, lilt);
  turnFin(rig.left, 1, leftOut, leftFront, lilt);
  rig.head.rotation.z += 0.035 * (rightOut + rightFront - leftOut - leftFront);
  rig.head.rotation.x += 0.03 * Math.max(rightFront, leftFront);
}

function isPlaying({ audio }: KeikoVoiceClip): boolean {
  return !audio.paused && !audio.ended;
}

function isWaving(clip: KeikoVoiceClip): boolean {
  const seconds = clip.shape?.introSeconds ?? INTRODUCTION_SECONDS;
  return clip.introduction && clip.audio.currentTime < seconds;
}

function explains(state: KeikoOrbState): state is "reading" | "speaking" {
  return state === "reading" || state === "speaking";
}

function targetPose({ state, clip }: KeikoPresence, seconds: number): FinPose {
  if (!explains(state)) return REST;
  if (clip === null) return steadyGestureAt(seconds);
  if (!isPlaying(clip) || isWaving(clip)) return REST;
  return clip.shape === null
    ? steadyGestureAt(clip.audio.currentTime)
    : gestureAt(clip.shape.beats, clip.audio.currentTime);
}

function voiceFrame(
  clip: KeikoVoiceClip,
): Pick<KeikoAvatarFrame, "introduction" | "introSeconds" | "audio" | "getLevel"> {
  const { audio, shape } = clip;
  return {
    audio,
    introduction: isWaving(clip),
    introSeconds: shape?.introSeconds ?? INTRODUCTION_SECONDS,
    ...(shape === null ? {} : { getLevel: () => levelAt(shape, audio.currentTime) }),
  };
}

/**
 * Turns what Keiko is doing into the frames of his model. The mouth follows only the clip he is
 * speaking, never the microphone; the fins ease back to rest whenever the voice stops.
 */
export function keikoFrames(
  presence: () => KeikoPresence,
  now: () => number = () => performance.now(),
): () => KeikoAvatarFrame {
  const startedAt = now();
  let pose = REST;
  let posedAt = startedAt;
  const adjust = (rig: KeikoRig): void => {
    const time = now();
    const target = targetPose(presence(), (time - startedAt) / 1000);
    const step = 1 - Math.exp(-Math.min(0.1, (time - posedAt) / 1000) * 12);
    posedAt = time;
    pose = combined(pose, target, (from, to) => from + (to - from) * step);
    applyGesture(rig, pose, time / 1000);
  };
  return () => {
    const { state, clip } = presence();
    if (!explains(state)) return { state, sessionId: 1, adjust };
    if (clip === null) return { state: "idle", sessionId: 1, adjust };
    return { state: "speaking", sessionId: 1, adjust, ...voiceFrame(clip) };
  };
}
