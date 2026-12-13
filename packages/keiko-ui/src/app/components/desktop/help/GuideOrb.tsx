import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { HelpGuideWire } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { useLocale } from "@/lib/i18n";
import type { OptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useOptionalChatSessionCatalog } from "../context/ChatSessionContext";
import { GuideOrbPanel } from "./GuideOrbPanel";
import {
  markOfSource,
  type GuideMark,
  type GuideReadingAction,
  type GuideReadingState,
  type GuideSegment,
} from "./guideReading";
import type { HelpTopic } from "./helpTopics";
import { KeikoOrb, type KeikoOrbState } from "./KeikoOrb";
import { flyOrb, placeDock } from "./orbMotion";
import { useGuideQuestion, type GuideExchange, type GuideQuestion } from "./useGuideQuestion";
import { useGuideReading } from "./useGuideReading";
import styles from "./GuideOrb.module.css";

/** The elements the orb moves between: its button's mini orb, the guide's window, the workspace. */
export interface OrbStage {
  readonly workspace: HTMLElement;
  readonly guideWindow: Element;
  readonly origin: Element;
}

interface GuideOrbProps {
  readonly t: OptionalWidgetTranslate;
  readonly topic: HelpTopic;
  readonly guide: HelpGuideWire;
  readonly segments: readonly GuideSegment[];
  readonly stage: OrbStage;
  /** The orb came from another guide: it is already in place and only changes what it reads. */
  readonly takenOver: boolean;
  /** Set while the guide's button asks the orb to come back. */
  readonly leaving: boolean;
  readonly onClose: () => void;
  readonly onClosed: () => void;
  readonly onMarkChange: (mark: GuideMark) => void;
  readonly onOpenModelSettings: () => void;
}

/** An answer marks its source; until there is one, the guide marks what the reading came to. */
function markOf(
  exchange: GuideExchange | null,
  readingMark: GuideMark,
  stepCount: number,
): GuideMark {
  return exchange?.status === "answered"
    ? markOfSource(exchange.response.source, stepCount)
    : readingMark;
}

function orbStateOf(exchange: GuideExchange | null, reading: boolean): KeikoOrbState {
  if (exchange?.status === "thinking") return "thinking";
  return reading ? "reading" : "idle";
}

/** The Keiko orb in the middle of the workspace, reading one guide, with its panel underneath. */
export function GuideOrb(props: GuideOrbProps): ReactNode {
  const { stage, segments, takenOver, leaving, onClose, onClosed } = props;
  const dockRef = useRef<HTMLDivElement>(null);
  const orbRef = useRef<HTMLDivElement>(null);
  const playRef = useRef<HTMLButtonElement>(null);
  const { reading, dispatch, questions, noModel } = useGuideSession(props);
  const { dismiss } = questions;
  const segment = segments[reading.segment];

  useDockPlacement(dockRef, stage);
  const landed = useOrbFlight(orbRef, stage, { takenOver, leaving, onClosed });
  useEscapeToClose(dockRef, stage, onClose);
  useEffect(() => {
    if (!landed) return;
    playRef.current?.focus({ preventScroll: true });
    dispatch("start");
  }, [landed, dispatch]);
  useEffect(() => {
    if (!leaving) return;
    dismiss();
    dispatch("stop");
  }, [leaving, dismiss, dispatch]);

  if (segment === undefined) return null;
  const orbState = orbStateOf(questions.exchange, reading.status === "reading");
  return createPortal(
    <div
      ref={dockRef}
      className={styles.cmpDock}
      data-panel={landed && !leaving ? "open" : "closed"}
    >
      <KeikoOrb state={orbState} orbRef={orbRef} />
      <GuideOrbPanel
        t={props.t}
        guideTitle={props.guide.title}
        orbState={orbState}
        reading={reading}
        segment={segment}
        segments={segments}
        questions={questions}
        noModel={noModel}
        onOpenModelSettings={props.onOpenModelSettings}
        dispatch={dispatch}
        onClose={onClose}
        playRef={playRef}
      />
    </div>,
    stage.workspace,
  );
}

interface GuideSession {
  readonly reading: GuideReadingState;
  readonly dispatch: Dispatch<GuideReadingAction>;
  readonly questions: GuideQuestion;
  /** Keiko knows that no chat model is active, so a question could not be answered. */
  readonly noModel: boolean;
}

/** What the orb reads and answers about its guide; the guide marks the part it is at. */
function useGuideSession({ topic, guide, segments, onMarkChange }: GuideOrbProps): GuideSession {
  const stepCount = guide.steps.length;
  const [reading, dispatch] = useGuideReading(topic, stepCount, segments.length);
  const catalog = useOptionalChatSessionCatalog();
  const questions = useGuideQuestion({
    topic,
    uiLanguage: useLocale(),
    guide,
    modelId: catalog?.selectedModel,
  });
  const mark = markOf(
    questions.exchange,
    reading.status === "idle" ? null : reading.segment,
    stepCount,
  );
  useEffect(() => {
    onMarkChange(mark);
  }, [mark, onMarkChange]);
  return { reading, dispatch, questions, noModel: catalog?.noEligibleModels === true };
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
