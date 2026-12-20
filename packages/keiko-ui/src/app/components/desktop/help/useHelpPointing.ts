import { useCallback, useEffect, useState } from "react";
import type {
  ClientWindowHelpEvidence,
  ClientWindowHelpPointOutcome,
  ClientWindowHelpPointingEvidence,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { GuideMark } from "./guideReading";
import {
  markHelpPointing,
  resolveHelpPointing,
  revealHelpTarget,
  type PointingRequest,
  type PointingResult,
} from "./helpPointing";
import { helpStepTargets } from "./helpStepControls";
import type { HelpTopic } from "./helpTopics";
import type { WindowType } from "../windows/WindowsRegistry";

const MESSAGE = "Window help stage.";

/** The guide step whose controls are marked, and why. */
export type PointedStep = Pick<ClientWindowHelpPointingEvidence, "mode" | "step">;

const STAGE = { stage: "window help", ordinal: 1 } as const;

/**
 * How long the workspace gets to settle before the outcome is recorded. A tooltip that fades or a
 * window that is still opening lies over a control for a moment; that is not what the person sees.
 */
export const HELP_POINTING_SETTLE_MS = 400;

/**
 * Records that a guide points at a step's controls: the started line of one pair, with the topic,
 * the step's number and the mode, never a control's name. Returns the pair's correlation id.
 */
function reportPointingStarted(topic: HelpTopic, pointed: PointedStep): string {
  const correlationId = newClientCorrelationId();
  const windowHelp: ClientWindowHelpEvidence = { action: "point", topic, pointing: pointed };
  reportClientDiagnostic(MESSAGE, {
    correlationId,
    stageReport: { ...STAGE, phase: "started", windowHelp },
  });
  return correlationId;
}

interface PointingSettlement {
  readonly correlationId: string;
  readonly topic: HelpTopic;
  readonly pointed: PointedStep;
  readonly outcome: ClientWindowHelpPointOutcome;
  readonly durationMs: number;
}

/** The settled line of the pair: what became of pointing once the workspace had settled. */
function reportPointingSettled(settlement: PointingSettlement): void {
  const { correlationId, topic, pointed, outcome, durationMs } = settlement;
  reportClientDiagnostic(MESSAGE, {
    correlationId,
    stageReport: {
      ...STAGE,
      phase: "settled",
      durationMs: Math.max(0, Math.round(durationMs)),
      windowHelp: { action: "point", topic, pointing: { ...pointed, outcome } },
    },
  });
}

/**
 * Looks again whenever the page may show the controls differently: a window, tab or menu appeared
 * or went, a fade or a movement ended, or the person did something. Several changes in one frame
 * are one look.
 */
function watchWorkspace(look: () => void): () => void {
  let frame: number | null = null;
  const schedule = (): void => {
    frame ??= requestAnimationFrame(() => {
      frame = null;
      look();
    });
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden"],
  });
  const events = ["pointerup", "keyup", "focusin", "transitionend", "animationend"] as const;
  for (const event of events) document.addEventListener(event, schedule, true);
  return () => {
    observer.disconnect();
    for (const event of events) document.removeEventListener(event, schedule, true);
    if (frame !== null) cancelAnimationFrame(frame);
  };
}

interface Pointing {
  /** The request the outcome belongs to, so a new step never shows the step before's outcome. */
  readonly request: PointingRequest;
  readonly outcome: ClientWindowHelpPointOutcome;
}

interface PointingRun {
  readonly topic: HelpTopic;
  readonly pointed: PointedStep;
  readonly request: PointingRequest;
  /** Called with the outcome of every look. */
  readonly publish: (outcome: ClientWindowHelpPointOutcome) => void;
}

/**
 * One pointing: marks the controls now, looks again as the workspace changes and records the
 * outcome once it has settled, or when pointing ends before that. Returns how to end it.
 */
function startPointing({ topic, pointed, request, publish }: PointingRun): () => void {
  const correlationId = reportPointingStarted(topic, pointed);
  const startedAt = performance.now();
  let outcome: ClientWindowHelpPointOutcome = "no-window";
  let settled = false;
  const look = (): PointingResult => {
    const result = resolveHelpPointing(document, request);
    markHelpPointing(document, result.elements);
    outcome = result.outcome;
    publish(outcome);
    return result;
  };
  const settle = (): void => {
    if (settled) return;
    settled = true;
    const durationMs = performance.now() - startedAt;
    reportPointingSettled({ correlationId, topic, pointed, outcome, durationMs });
  };
  const control = look().elements[0];
  if (control !== undefined) revealHelpTarget(control);
  const stopWatching = watchWorkspace(look);
  const timer = setTimeout(() => {
    look();
    settle();
  }, HELP_POINTING_SETTLE_MS);
  return (): void => {
    clearTimeout(timer);
    stopWatching();
    settle();
    markHelpPointing(document, []);
  };
}

/**
 * Marks the real controls of `pointed` in the window the guide explains while the step is pointed
 * at, and returns what became of it: null while nothing is pointed at or the step names no control
 * Keiko can point at. It marks only: nothing is opened, clicked, focused or raised.
 */
export function useHelpPointing(
  topic: HelpTopic,
  pointed: PointedStep | null,
  sourceWindowId: string | null,
): ClientWindowHelpPointOutcome | null {
  const step = pointed?.step ?? null;
  const mode = pointed?.mode ?? null;
  const [pointing, setPointing] = useState<Pointing | null>(null);
  useEffect(() => {
    if (step === null || mode === null) return undefined;
    const targets = helpStepTargets(topic, step);
    if (targets.length === 0) return undefined;
    const request: PointingRequest = { topic, targets, sourceWindowId };
    const publish = (outcome: ClientWindowHelpPointOutcome): void => {
      setPointing((current) =>
        current?.request === request && current.outcome === outcome
          ? current
          : { request, outcome },
      );
    };
    const stop = startPointing({ topic, pointed: { mode, step }, request, publish });
    return (): void => {
      stop();
      setPointing((current) => (current?.request === request ? null : current));
    };
  }, [topic, step, mode, sourceWindowId]);
  return pointing?.outcome ?? null;
}

export interface GuidePointing {
  /** The step the person asked to be shown, or null. */
  readonly selected: number | null;
  /** The step whose controls are marked now: the one Keiko reads, else the selected one. */
  readonly pointedStep: number | null;
  readonly outcome: ClientWindowHelpPointOutcome | null;
  /** The window to open first when none that carries the step's controls is open, else null. */
  readonly missingWindow: WindowType | null;
  readonly canPoint: (step: number) => boolean;
  /** Shows the step's controls, or stops showing them when it is the selected step. */
  readonly toggle: (step: number) => void;
  /** The guide's own element: Escape pressed inside it stops showing the selected step. */
  readonly guideRef: (guide: HTMLElement | null) => void;
}

function pointedOf(
  mark: GuideMark,
  selected: number | null,
  stepCount: number,
): PointedStep | null {
  if (typeof mark === "number" && mark >= 1 && mark <= stepCount)
    return { mode: "reading", step: mark };
  return selected === null ? null : { mode: "selected", step: selected };
}

/** The window a step's controls live in: the first one the step names, else the guide's own. */
function windowOf(topic: HelpTopic, step: number): WindowType {
  for (const { home } of helpStepTargets(topic, step)) if (home !== "shell") return home;
  return topic;
}

// Escape stops showing a step from the guide itself and when nothing is focused. In any other
// window the key belongs to that window.
function useEscapeToStop(guide: HTMLElement | null, showing: boolean, stop: () => void): void {
  useEffect(() => {
    if (guide === null || !showing) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      const { target } = event;
      const own = target === document.body || (target instanceof Node && guide.contains(target));
      if (event.key === "Escape" && !event.isComposing && own) stop();
    };
    document.addEventListener("keydown", onKeyDown);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [guide, showing, stop]);
}

/**
 * What a guide points at. While Keiko reads or answers from a step, that step's controls are
 * marked; otherwise the step the person chose with its "show in the window" button.
 */
export function useGuidePointing(
  topic: HelpTopic,
  mark: GuideMark,
  stepCount: number,
  sourceWindowId: string | null,
): GuidePointing {
  const [selected, setSelected] = useState<number | null>(null);
  const pointed = pointedOf(mark, selected, stepCount);
  const outcome = useHelpPointing(topic, pointed, sourceWindowId);
  const canPoint = useCallback(
    (step: number): boolean => helpStepTargets(topic, step).length > 0,
    [topic],
  );
  const toggle = useCallback((step: number): void => {
    setSelected((current) => (current === step ? null : step));
  }, []);
  const [guide, setGuide] = useState<HTMLElement | null>(null);
  const clear = useCallback((): void => {
    setSelected(null);
  }, []);
  useEscapeToStop(guide, selected !== null, clear);
  const missingWindow =
    pointed !== null && outcome === "no-window" ? windowOf(topic, pointed.step) : null;
  return {
    selected,
    pointedStep: pointed?.step ?? null,
    outcome,
    missingWindow,
    canPoint,
    toggle,
    guideRef: setGuide,
  };
}
