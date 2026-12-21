import {
  CLIENT_STAGE_DURATION_MS_MAX,
  type ClientWindowHelpBargeIn,
  type ClientWindowHelpPause,
  type ClientWindowHelpTurnDurations,
  type ClientWindowHelpTurnOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { HelpTopic } from "./helpTopics";

const MESSAGE = "Window help stage.";
const STAGE = { stage: "window help", ordinal: 1 } as const;

type GuideTurnPart = keyof ClientWindowHelpTurnDurations;

/** One spoken question, from its first word to the end of its answer. */
interface GuideTurn {
  /** Joins the turn's own lines with its transcription, its question and its dialogue. */
  readonly correlationId: string;
  readonly part: GuideTurnPart;
  readonly reach: (part: GuideTurnPart) => void;
  /** The first ending counts. */
  readonly end: (outcome: ClientWindowHelpTurnOutcome) => void;
}

const elapsed = (since: number): number =>
  Math.min(Math.round(performance.now() - since), CLIENT_STAGE_DURATION_MS_MAX);

/**
 * Records that the person started to speak, and with `end` how the turn went: closed values and the
 * duration of each part it reached, never audio, a transcript or an answer.
 */
function startGuideTurn(
  topic: HelpTopic,
  pause: ClientWindowHelpPause,
  bargeIn: () => ClientWindowHelpBargeIn,
): GuideTurn {
  const correlationId = newClientCorrelationId();
  const startedAt = performance.now();
  const durations: { -readonly [part in GuideTurnPart]?: number } = {};
  let part: GuideTurnPart = "listenMs";
  let since = startedAt;
  let ended = false;
  const reach = (next: GuideTurnPart): void => {
    if (ended) return;
    durations[part] = elapsed(since);
    since = performance.now();
    part = next;
  };
  reportClientDiagnostic(MESSAGE, {
    correlationId,
    stageReport: {
      ...STAGE,
      phase: "started",
      windowHelp: { action: "turn", topic, turn: { pause } },
    },
  });
  return {
    correlationId,
    get part(): GuideTurnPart {
      return part;
    },
    reach,
    end: (outcome): void => {
      if (ended) return;
      reach(part);
      ended = true;
      const turn = { pause, bargeIn: bargeIn(), outcome, ...durations };
      reportClientDiagnostic(MESSAGE, {
        correlationId,
        stageReport: {
          ...STAGE,
          phase: "settled",
          durationMs: elapsed(startedAt),
          windowHelp: { action: "turn", topic, turn },
        },
      });
    },
  };
}

export interface GuideTurns {
  /** The person started to speak. Over an answer, that ends the answer's turn. */
  readonly heard: () => void;
  /** The person's voice held the reading; it belongs to the turn that is open or comes next. */
  readonly overReading: () => void;
  /** The open turn. A recording that ended without a heard start still is one. */
  readonly open: () => GuideTurn;
  readonly correlationId: () => string | undefined;
  /** Ends the open turn, if there is one; with `part`, only while it is at that part. */
  readonly end: (outcome: ClientWindowHelpTurnOutcome, part?: GuideTurnPart) => void;
}

/** The spoken turns of one orb, one after the other. */
export function createGuideTurns(topic: HelpTopic, pause: () => ClientWindowHelpPause): GuideTurns {
  let turn: GuideTurn | null = null;
  let over: ClientWindowHelpBargeIn = "none";
  const open = (): GuideTurn => {
    turn ??= startGuideTurn(topic, pause(), () => over);
    return turn;
  };
  const end: GuideTurns["end"] = (outcome, part) => {
    if (turn === null || (part !== undefined && turn.part !== part)) return;
    turn.end(outcome);
    turn = null;
    over = "none";
  };
  return {
    heard: (): void => {
      if (turn?.part === "speakMs") {
        end("interrupted");
        over = "answer";
      }
      open();
    },
    overReading: (): void => {
      over = "reading";
    },
    open,
    correlationId: () => turn?.correlationId,
    end,
  };
}
