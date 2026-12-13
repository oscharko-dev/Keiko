import type { ReactNode, Ref } from "react";
import { KeikoAvatar } from "./KeikoAvatar";
import type { KeikoPresence } from "./keikoGestures";
import styles from "./KeikoOrb.module.css";

/** What Keiko is doing; he moves to fit it, and the panel names it in words. */
export type KeikoOrbState = "idle" | "reading" | "listening" | "thinking" | "speaking";

function OrbSphere(): ReactNode {
  return (
    <span className={styles.cmpSphere}>
      {/* eslint-disable-next-line @next/next/no-img-element -- the shipped vector logo needs no image pipeline in the static export */}
      <img src="/keiko-logo.svg" alt="" decoding="async" />
    </span>
  );
}

/** Keiko himself, standing on his panel. Decorative: the panel carries the state as text. */
export function KeikoOrb({
  presence,
  orbRef,
}: {
  readonly presence: KeikoPresence;
  readonly orbRef: Ref<HTMLDivElement>;
}): ReactNode {
  return (
    <div ref={orbRef} className={styles.cmpOrb} data-orb-state={presence.state} aria-hidden="true">
      <KeikoAvatar presence={presence} />
    </div>
  );
}

/** The small orb inside the button; its place stays empty while Keiko is out in the workspace. */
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
