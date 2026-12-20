import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { GuideOrbPanel } from "./GuideOrbPanel";
import { KeikoOrb } from "./KeikoOrb";
import { flyOrb, placeDock } from "./orbMotion";
import { useGuideSession, type GuideSessionOptions } from "./useGuideSession";
import styles from "./GuideOrb.module.css";

/** The elements the orb moves between: its button's mini orb, the guide's window, the workspace. */
export interface OrbStage {
  readonly workspace: HTMLElement;
  readonly guideWindow: Element;
  readonly origin: Element;
}

interface GuideOrbProps extends GuideSessionOptions {
  readonly stage: OrbStage;
  /** Set while the guide's button asks the orb to come back. */
  readonly leaving: boolean;
  readonly onClose: () => void;
  readonly onClosed: () => void;
  readonly onOpenModelSettings: () => void;
}

/** Keiko in the middle of the workspace, standing on his panel and reading one guide. */
export function GuideOrb(props: GuideOrbProps): ReactNode {
  const { stage, segments, takenOver, leaving, onClose, onClosed } = props;
  const dockRef = useRef<HTMLDivElement>(null);
  const orbRef = useRef<HTMLDivElement>(null);
  const playRef = useRef<HTMLButtonElement>(null);
  const session = useGuideSession(props);
  const { dispatch, end } = session;
  const segment = segments[session.reading.segment];

  useDockPlacement(dockRef, stage);
  const landed = useOrbFlight(orbRef, stage, { takenOver, leaving, onClosed });
  useEscapeToClose(dockRef, stage, onClose);
  useEffect(() => {
    if (!landed) return;
    playRef.current?.focus({ preventScroll: true });
    dispatch("start");
  }, [landed, dispatch]);
  useEffect(() => {
    if (leaving) end();
  }, [leaving, end]);

  if (segment === undefined) return null;
  return createPortal(
    <div
      ref={dockRef}
      className={styles.cmpDock}
      data-panel={landed && !leaving ? "open" : "closed"}
    >
      <KeikoOrb presence={session.presence} orbRef={orbRef} />
      <GuideOrbPanel
        t={props.t}
        guideTitle={props.guide.title}
        session={session}
        segment={segment}
        segments={segments}
        onOpenModelSettings={props.onOpenModelSettings}
        onClose={onClose}
        playRef={playRef}
      />
    </div>,
    stage.workspace,
  );
}

function useDockPlacement(
  dockRef: RefObject<HTMLDivElement | null>,
  { workspace, guideWindow }: OrbStage,
): void {
  useLayoutEffect(() => {
    const place = (): void => {
      if (dockRef.current !== null) placeDock(dockRef.current, workspace, guideWindow);
    };
    place();
    window.addEventListener("resize", place);
    return (): void => {
      window.removeEventListener("resize", place);
    };
  }, [dockRef, workspace, guideWindow]);
}

/** Flies the orb out on mount and home when `leaving`; returns whether it has landed. */
function useOrbFlight(
  orbRef: RefObject<HTMLDivElement | null>,
  { origin, guideWindow }: OrbStage,
  trip: {
    readonly takenOver: boolean;
    readonly leaving: boolean;
    readonly onClosed: () => void;
  },
): boolean {
  const { takenOver, leaving, onClosed } = trip;
  const [landed, setLanded] = useState(false);
  useLayoutEffect(() => {
    const orb = orbRef.current;
    if (orb === null) return;
    return flyOrb(orb, takenOver ? null : origin, guideWindow, "out", () => {
      setLanded(true);
    });
  }, [orbRef, origin, guideWindow, takenOver]);
  useLayoutEffect(() => {
    const orb = orbRef.current;
    if (orb === null || !leaving) return;
    return flyOrb(orb, origin, guideWindow, "home", onClosed);
  }, [orbRef, origin, guideWindow, leaving, onClosed]);
  return landed;
}

// Escape closes the orb from its panel, from the guide it reads and when nothing is focused. In any
// other window the key belongs to that window.
function useEscapeToClose(
  dockRef: RefObject<HTMLDivElement | null>,
  { workspace, guideWindow }: OrbStage,
  onClose: () => void,
): void {
  useEffect(() => {
    const belongsToOrb = (target: EventTarget | null): boolean =>
      target === document.body ||
      target === workspace ||
      (target instanceof Node &&
        (dockRef.current?.contains(target) === true || guideWindow.contains(target)));
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing || !belongsToOrb(event.target)) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [dockRef, workspace, guideWindow, onClose]);
}
