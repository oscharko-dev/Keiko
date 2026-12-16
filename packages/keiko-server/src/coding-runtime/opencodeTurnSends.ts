/**
 * The ONE record of the sends that can start a native turn (#4698 lab audit): a turn prompt, a
 * slash command and an in-turn delivery. A Stop waits for every one still in flight, within its own
 * bound, before it interrupts the session tree, so none can start a turn after the interrupt.
 */
export interface TurnSendRun {
  /** The turn-starting sends in flight, each settled either way. */
  turnSendsInFlight?: Set<Promise<void>> | undefined;
}

/** How long a Stop waits for turn-starting sends in flight; the interrupt keeps its own time. */
export const OPENCODE_STOP_SEND_SETTLE_MS = 1_000;

/** Sends `send` as a turn-starting send of `run`, recorded until it settled. */
export async function turnStartingSend<T>(run: TurnSendRun, sending: Promise<T>): Promise<T> {
  const settled = sending.then(
    () => undefined,
    () => undefined,
  );
  const inFlight = (run.turnSendsInFlight ??= new Set());
  inFlight.add(settled);
  try {
    return await sending;
  } finally {
    inFlight.delete(settled);
  }
}

/**
 * Resolves once every turn-starting send in flight settled, or after `OPENCODE_STOP_SEND_SETTLE_MS`
 * (or `settleMs`), whichever comes first. Never rejects.
 */
export function turnSendsSettled(
  run: TurnSendRun,
  settleMs = OPENCODE_STOP_SEND_SETTLE_MS,
): Promise<void> {
  const sends = [...(run.turnSendsInFlight ?? [])];
  if (sends.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, settleMs);
    timer.unref();
    void Promise.all(sends).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
