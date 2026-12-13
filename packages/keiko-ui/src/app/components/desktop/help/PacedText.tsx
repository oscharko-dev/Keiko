import { useEffect, useMemo, useState, type ReactNode } from "react";
import styles from "./GuideOrb.module.css";

/** A calm silent-reading pace, about 200 words a minute. */
export const WORD_MS = 300;
/** The breath after a text, before the next one. */
export const REST_MS = 900;

export function wordsOf(text: string): readonly string[] {
  return text.split(/\s+/u).filter((word) => word.length > 0);
}

interface PacedTextProps {
  readonly text: string;
  /** Words shown before this text, such as its title, that the pace leaves time to read. */
  readonly leadIn: string;
  readonly running: boolean;
  readonly onRead: () => void;
}

/**
 * Shows `text` with the word the pace has reached marked, and calls `onRead` once it came to the
 * end. Holds its place while `running` is false; mount it anew to start again.
 */
export function PacedText({ text, leadIn, running, onRead }: PacedTextProps): ReactNode {
  const words = useMemo(() => wordsOf(text), [text]);
  const leadInMs = wordsOf(leadIn).length * WORD_MS;
  const [position, setPosition] = useState(0);
  // A language switch can shorten the text under a running reading.
  const ended = position >= words.length;
  useEffect(() => {
    if (!running) return;
    const wordMs = position === 0 ? WORD_MS + leadInMs : WORD_MS;
    const delay = ended ? REST_MS : wordMs;
    const timer = window.setTimeout(() => {
      if (ended) onRead();
      else setPosition((current) => current + 1);
    }, delay);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [running, ended, position, leadInMs, onRead]);
  return <MarkedWords words={words} position={position} />;
}

function MarkedWords({
  words,
  position,
}: {
  readonly words: readonly string[];
  readonly position: number;
}): ReactNode {
  return (
    <p className={styles.cmpText}>
      <span className={styles.cmpRead}>{words.slice(0, position).join(" ")}</span>{" "}
      <span className={styles.cmpCurrent}>{words[position] ?? ""}</span>{" "}
      {words.slice(position + 1).join(" ")}
    </p>
  );
}

/**
 * Shows `text` with the word the voice has come to, at `progress` (0 to 1) of everything it says.
 * That is `text` at the end of `spoken`, which also names the step before it.
 */
export function SpokenText({
  text,
  spoken,
  progress,
}: {
  readonly text: string;
  readonly spoken: string;
  readonly progress: number;
}): ReactNode {
  const words = wordsOf(text);
  const total = wordsOf(spoken).length;
  const position = Math.floor(progress * total) - (total - words.length);
  return <MarkedWords words={words} position={Math.max(0, position)} />;
}
