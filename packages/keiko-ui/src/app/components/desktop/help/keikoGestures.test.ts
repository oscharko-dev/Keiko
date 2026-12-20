import { describe, expect, it } from "vitest";
import type { KeikoRig } from "./keikoAvatarModule";
import { gestureAt, keikoFrames, type KeikoPresence, type KeikoVoiceClip } from "./keikoGestures";
import type { SpeechShape } from "./speechShape";

const SHAPE: SpeechShape = {
  levels: Array.from({ length: 1_000 }, () => 0.7),
  beats: [
    { at: 4, size: 1 },
    { at: 6, size: 1 },
  ],
  introSeconds: 2.5,
};

interface Player {
  paused: boolean;
  ended: boolean;
  currentTime: number;
}

function clipOf(
  player: Player,
  { shape = SHAPE, introduction = false }: Partial<Omit<KeikoVoiceClip, "audio">> = {},
): KeikoVoiceClip {
  return { audio: player as HTMLMediaElement, shape, introduction };
}

function restingRig(): KeikoRig {
  const fin = (): KeikoRig["right"] => ({
    group: { rotation: { x: 0, y: 0, z: 0 } },
    fin: { morphTargetInfluences: [0] },
  });
  return { right: fin(), left: fin(), head: { rotation: { x: 0, y: 0, z: 0 } } };
}

/** How far both fins are from rest after Keiko held this presence for two seconds. */
function finsAfter(presence: KeikoPresence): number {
  let now = 0;
  const frames = keikoFrames(
    () => presence,
    () => now,
  );
  let rig = restingRig();
  for (; now < 2_000; now += 16) {
    rig = restingRig();
    frames().adjust(rig);
  }
  return [rig.right, rig.left].reduce(
    (sum, { group }) => sum + Math.abs(group.rotation.x) + Math.abs(group.rotation.z),
    0,
  );
}

const playing = (currentTime: number): Player => ({ paused: false, ended: false, currentTime });

describe("Keiko's gestures", () => {
  it("rise to an emphasised moment, change with the next one and rest in between", () => {
    expect(gestureAt(SHAPE.beats, 4).rightOut).toBeCloseTo(1);
    expect(gestureAt(SHAPE.beats, 6).leftFront).toBeCloseTo(1);
    expect(gestureAt(SHAPE.beats, 6).rightOut).toBeCloseTo(0);
    expect(Object.values(gestureAt(SHAPE.beats, 1)).every((share) => share === 0)).toBe(true);
    expect(Object.values(gestureAt([], 4)).every((share) => share === 0)).toBe(true);
  });

  it("accompany the voice and rest while it is held", () => {
    const player = playing(4);
    expect(finsAfter({ state: "reading", clip: clipOf(player) })).toBeGreaterThan(0.5);
    player.paused = true;
    expect(finsAfter({ state: "reading", clip: clipOf(player) })).toBe(0);
  });

  it("leave the fins to the waving while Keiko introduces himself", () => {
    const early = clipOf(playing(2), { introduction: true });
    expect(finsAfter({ state: "reading", clip: early })).toBe(0);
    const later = clipOf(playing(4), { introduction: true });
    expect(finsAfter({ state: "reading", clip: later })).toBeGreaterThan(0.5);
  });

  it("keep a steady rhythm for a text and for a voice that could not be analysed", () => {
    expect(finsAfter({ state: "reading", clip: null })).toBeGreaterThan(0);
    const unknown = clipOf(playing(0.9), { shape: null });
    expect(finsAfter({ state: "speaking", clip: unknown })).toBeGreaterThan(0.5);
  });

  it.each(["idle", "listening", "thinking"] as const)("rest while Keiko is %s", (state) => {
    expect(finsAfter({ state, clip: clipOf(playing(4)) })).toBe(0);
  });
});

describe("the frames of the model", () => {
  it("follow the spoken clip: its clock, its loudness and the waving", () => {
    const player = playing(1);
    const frames = keikoFrames(() => ({
      state: "reading",
      clip: clipOf(player, { introduction: true }),
    }));
    expect(frames()).toMatchObject({ state: "speaking", introduction: true, introSeconds: 2.5 });
    expect(frames().audio).toBe(player);
    expect(frames().getLevel?.()).toBe(0.7);
    player.currentTime = 3;
    expect(frames().introduction).toBe(false);
  });

  it("let the model estimate the mouth when the clip could not be analysed", () => {
    const clip = clipOf(playing(1), { shape: null, introduction: true });
    const frame = keikoFrames(() => ({ state: "speaking", clip }))();
    expect(frame.getLevel).toBeUndefined();
    expect(frame.introduction).toBe(true);
  });

  it("keep the mouth closed while Keiko shows a text or the person talks", () => {
    const frameOf = (presence: KeikoPresence): string => keikoFrames(() => presence)().state;
    expect(frameOf({ state: "reading", clip: null })).toBe("idle");
    const clip = clipOf(playing(1));
    expect(frameOf({ state: "listening", clip })).toBe("listening");
    expect(frameOf({ state: "thinking", clip })).toBe("thinking");
  });
});
