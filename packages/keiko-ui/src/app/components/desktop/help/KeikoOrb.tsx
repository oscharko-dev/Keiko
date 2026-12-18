import type { ReactNode, Ref } from "react";
import styles from "./KeikoOrb.module.css";

/** What Keiko is doing; every state has its own motion, and the panel names it in words. */
export type KeikoOrbState = "idle" | "reading" | "listening" | "thinking" | "speaking";

function OrbSphere(): ReactNode {
  return (
    <span className={styles.cmpSphere}>
      {/* eslint-disable-next-line @next/next/no-img-element -- the shipped vector logo needs no image pipeline in the static export */}
      <img src="/keiko-logo.svg" alt="" decoding="async" />
    </span>
  );
}

/** The large Keiko orb in the workspace. Decorative: its panel carries the state as text. */
export function KeikoOrb({
  state,
  orbRef,
}: {
  readonly state: KeikoOrbState;
  readonly orbRef: Ref<HTMLDivElement>;
}): ReactNode {
  return (
    <div ref={orbRef} className={styles.cmpOrb} data-orb-state={state} aria-hidden="true">
      <div className={styles.cmpFloat}>
        <span className={styles.cmpRing} />
        <span className={styles.cmpRing} />
        <span className={styles.cmpRing} />
        <OrbSphere />
        <span className={styles.cmpSpark} />
      </div>
    </div>
  );
}

/** The small orb inside the button; its place stays empty while the orb is out in the workspace. */
export function MiniOrb({
  away,
  orbRef,
}: {
  readonly away: boolean;
  readonly orbRef: Ref<HTMLSpanElement>;
}): ReactNode {
  return (
    <span
      ref={orbRef}
      className={styles.cmpMiniOrb}
      data-away={away ? "true" : undefined}
      aria-hidden="true"
    >
      <OrbSphere />
    </span>
  );
}
