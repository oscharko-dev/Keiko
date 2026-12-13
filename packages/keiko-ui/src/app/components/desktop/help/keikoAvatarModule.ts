/** One fin of the model: its pose and how far it is curled. */
interface KeikoFin {
  readonly group: { readonly rotation: { x: number; y: number; z: number } };
  readonly fin: { readonly morphTargetInfluences: number[] };
}

/** The parts of the model a gesture moves, after the module has posed them for the frame. */
export interface KeikoRig {
  readonly right: KeikoFin;
  readonly left: KeikoFin;
  readonly head: { readonly rotation: { x: number; y: number; z: number } };
}

/** What the module asks for on every frame. It owns neither the sound nor the microphone. */
export interface KeikoAvatarFrame {
  readonly state: "idle" | "listening" | "thinking" | "speaking";
  readonly sessionId: number;
  /** True while Keiko introduces himself: he waves once in a session. */
  readonly introduction?: boolean;
  readonly introSeconds?: number;
  /** The clip being played; its clock drives the mouth, so a pause closes it at once. */
  readonly audio?: HTMLMediaElement;
  /** The loudness of the clip right now, from 0 to 1. */
  readonly getLevel?: () => number;
  readonly adjust: (rig: KeikoRig) => void;
}

export interface KeikoAvatarModule {
  readonly mountKeiko: (
    canvas: HTMLCanvasElement,
    readFrame: () => KeikoAvatarFrame,
    greeted: { current: number | null },
  ) => () => void;
}

const MODULE_URL = "/keiko-avatar/keiko-avatar.min.js";

/** Loads the model with its renderer (about half a megabyte) the first time Keiko comes out. */
export async function loadKeikoAvatar(): Promise<KeikoAvatarModule> {
  // A prebuilt browser asset: the bundler neither resolves nor rewrites it.
  return (await import(
    /* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ MODULE_URL
  )) as KeikoAvatarModule;
}
