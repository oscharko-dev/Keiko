import type { GuideReadingState, GuideSegment } from "./guideReading";
import type { GuideExchange } from "./useGuideQuestion";

/** One thing Keiko says. Its id changes whenever it has to be said again from its first word. */
export interface GuideUtterance {
  readonly id: string;
  readonly kind: "greeting" | "segment" | "answer";
  readonly text: string;
}

/** A segment as it is spoken: the steps and the note name themselves, the introduction just starts. */
export function spokenSegment(segments: readonly GuideSegment[], index: number): string {
  const segment = segments[index];
  if (segment === undefined) return "";
  if (index === 0) return segment.text;
  const title = segment.title === undefined ? "" : `${segment.title}. `;
  return `${segment.label}: ${title}${segment.text}`;
}

interface Conversation {
  readonly segments: readonly GuideSegment[];
  readonly reading: GuideReadingState;
  readonly exchange: GuideExchange | null;
  readonly answerText: string | null;
  /** How many questions were asked: a question interrupts the segment, which then starts again. */
  readonly asked: number;
  readonly greeting: string;
  readonly greeted: boolean;
}

/** What Keiko has to say now: the answer to a question first, else the place in the reading. */
export function guideUtterance({
  segments,
  reading,
  exchange,
  answerText,
  asked,
  greeting,
  greeted,
}: Conversation): GuideUtterance | null {
  if (exchange !== null) {
    return exchange.status === "answered" && answerText !== null
      ? { id: answerId(exchange), kind: "answer", text: answerText }
      : null;
  }
  if (reading.status === "idle") return null;
  // He introduces himself once, before the first reading, and never in the middle of a guide.
  if (!greeted && reading.visit === 1) return { id: "greeting", kind: "greeting", text: greeting };
  return {
    id: `segment-${String(reading.visit)}-${String(asked)}`,
    kind: "segment",
    text: spokenSegment(segments, reading.segment),
  };
}

export function answerId({ id }: Pick<GuideExchange, "id">): string {
  return `answer-${String(id)}`;
}
