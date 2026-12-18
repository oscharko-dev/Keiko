import { useCallback, useRef, useState, type RefObject } from "react";
import type { OrbStage } from "./GuideOrb";
import type { GuideMark } from "./guideReading";
import { useHelpOrbOwnership } from "./helpOrbOwner";

export interface GuideOrbControl {
  /** Set while this guide has the orb. */
  readonly stage: OrbStage | null;
  readonly takenOver: boolean;
  readonly leaving: boolean;
  /** The part of the guide Keiko reads or answers from. */
  readonly mark: GuideMark;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly miniOrbRef: RefObject<HTMLSpanElement | null>;
  readonly toggle: () => void;
  readonly close: () => void;
  readonly closed: () => void;
  readonly setMark: (mark: GuideMark) => void;
}

function stageOf(button: HTMLElement, origin: Element): OrbStage {
  return {
    workspace: button.closest("main") ?? document.body,
    guideWindow: button.closest("[data-window-id]") ?? button,
    origin,
  };
}

/** Summons the one Keiko orb to this guide, sends it home again, and follows what it reads. */
export function useGuideOrb(): GuideOrbControl {
  const { owned, takenOver, take, release } = useHelpOrbOwnership();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const miniOrbRef = useRef<HTMLSpanElement>(null);
  const [stage, setStage] = useState<OrbStage | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [mark, setMark] = useState<GuideMark>(null);
  const close = useCallback((): void => {
    setLeaving(true);
    const button = buttonRef.current;
    // Focus follows the orb home, unless the person is already working in the guide.
    const guideWindow = button?.closest("[data-window-id]");
    if (guideWindow?.contains(document.activeElement) !== true)
      button?.focus({ preventScroll: true });
  }, []);
  const toggle = useCallback((): void => {
    if (owned) {
      close();
      return;
    }
    if (buttonRef.current === null || miniOrbRef.current === null) return;
    setStage(stageOf(buttonRef.current, miniOrbRef.current));
    setLeaving(false);
    setMark(null);
    take();
  }, [owned, close, take]);
  return {
    stage: owned ? stage : null,
    takenOver,
    leaving,
    mark: owned ? mark : null,
    buttonRef,
    miniOrbRef,
    toggle,
    close,
    closed: release,
    setMark,
  };
}
