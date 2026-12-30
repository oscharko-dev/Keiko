// Long parser work in steps (FU-1223-01.2).
//
// Parsers run on the server's event loop. One that reads a large document in one synchronous piece
// holds every other request until it is done, and neither its timeout nor the caller's abort can
// arrive meanwhile. Such work is written once, as a generator that yields the size of each small step
// it did, and is run in one of two ways: over many turns of the event loop, or in one piece for a
// caller that is synchronous.
//
// The size of a step is roughly the characters it read or wrote, not time: a parser has no clock but
// the injected one, and the turns stay the same on every machine and in every test.

import { setImmediate } from "node:timers";

/** Work in small steps; each yielded number is the size of the step, roughly in characters. */
export type SteppedWork<T> = Generator<number, T, void>;

/**
 * The work done in one turn of the event loop. Reading worksheet XML takes about 0.1 microseconds
 * per character, so a turn is a few milliseconds here and tens of milliseconds on a slow machine.
 */
export const WORK_PER_TURN = 128 * 1024;

function runWorkTurn<T>(work: SteppedWork<T>): IteratorResult<number, T> {
  let done = 0;
  for (;;) {
    const step = work.next();
    if (step.done === true) return step;
    done += step.value;
    if (done < WORK_PER_TURN) continue;
    return step;
  }
}

/** Runs the work over many turns of the event loop, so timers and other requests run in between. */
export function runOverTurns<T>(work: SteppedWork<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const advance = (): void => {
      try {
        const step = runWorkTurn(work);
        if (step.done === true) resolve(step.value);
        else setImmediate(advance);
      } catch (error) {
        reject(
          error instanceof Error ? error : new Error("A parser step failed", { cause: error }),
        );
      }
    };
    advance();
  });
}

/** Runs the work in one piece, for a synchronous caller whose input is small or bounded. */
export function runAtOnce<T>(work: SteppedWork<T>): T {
  for (;;) {
    const step = work.next();
    if (step.done === true) return step.value;
  }
}
