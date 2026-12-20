import { useEffect, useRef, type ReactNode } from "react";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { loadKeikoAvatar, type KeikoAvatarModule } from "./keikoAvatarModule";
import { keikoFrames, type KeikoPresence } from "./keikoGestures";
import styles from "./KeikoOrb.module.css";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function reportUnavailable(error: unknown): void {
  reportClientDiagnostic("Keiko's 3D model is unavailable; the still picture stands in.", {
    errorEvidence: clientErrorEvidence(error),
  });
}

/** Draws Keiko into `holder` and returns the function that takes him away again. */
function drawKeiko(
  { mountKeiko }: KeikoAvatarModule,
  holder: HTMLElement,
  presence: () => KeikoPresence,
): () => void {
  // A fresh canvas each time: a disposed renderer leaves its old context in an undefined state.
  const canvas = document.createElement("canvas");
  holder.append(canvas);
  let dispose: (() => void) | null = null;
  const remove = (): void => {
    canvas.removeEventListener("webglcontextlost", remove);
    dispose?.();
    dispose = null;
    // A page has few drawing contexts; this gives the mascot's back at once.
    canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
    canvas.remove();
    delete holder.dataset["live"];
  };
  canvas.addEventListener("webglcontextlost", remove);
  try {
    dispose = mountKeiko(canvas, keikoFrames(presence), { current: null });
    holder.dataset["live"] = "true";
  } catch (error) {
    reportUnavailable(error);
    remove();
  }
  return remove;
}

/**
 * The Keiko mascot, full of life. With reduced motion, or where WebGL does not start, his still
 * picture stands in. Decorative: the panel says in words what he is doing.
 */
export function KeikoAvatar({ presence }: { readonly presence: KeikoPresence }): ReactNode {
  const holderRef = useRef<HTMLSpanElement>(null);
  const latest = useRef(presence);
  useEffect(() => {
    latest.current = presence;
  }, [presence]);
  useEffect(() => {
    const holder = holderRef.current;
    if (holder === null) return;
    const reduced = window.matchMedia(REDUCED_MOTION);
    let version = 0;
    let remove: (() => void) | null = null;
    const clear = (): void => {
      version += 1;
      remove?.();
      remove = null;
    };
    const refresh = (): void => {
      clear();
      if (reduced.matches) return;
      const wanted = version;
      loadKeikoAvatar().then((module) => {
        if (wanted === version) remove = drawKeiko(module, holder, () => latest.current);
      }, reportUnavailable);
    };
    refresh();
    reduced.addEventListener("change", refresh);
    return (): void => {
      reduced.removeEventListener("change", refresh);
      clear();
    };
  }, []);
  return <span ref={holderRef} className={styles.cmpAvatar} />;
}
