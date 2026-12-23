// ADR-0141 D2: how a pairing proof reaches the browser relies on the confinement of the runs. A run
// with a shell and no sandbox, and a project check on the Windows host, have none, so while one goes
// on no new browser is paired, and a proof minted before it was over is never redeemed. Browsers
// that are paired already keep their sessions.

export interface PairingHold {
  readonly hold: (runId: string) => void;
  /** Releasing a run that was never held changes nothing. */
  readonly release: (runId: string) => void;
  readonly held: () => boolean;
  /** When the present hold began, while one goes on. */
  readonly heldSinceMs: () => number | undefined;
  /** Whether a pairing proof minted at `issuedAtMs` must not be redeemed. */
  readonly refuses: (issuedAtMs: number) => boolean;
}

export function createPairingHold(now: () => number = Date.now): PairingHold {
  const runs = new Set<string>();
  let lastReleasedMs = Number.NEGATIVE_INFINITY;
  let sinceMs: number | undefined;
  return {
    hold: (runId): void => {
      sinceMs ??= now();
      runs.add(runId);
    },
    release: (runId): void => {
      if (!runs.delete(runId)) return;
      lastReleasedMs = now();
      if (runs.size === 0) sinceMs = undefined;
    },
    held: (): boolean => runs.size > 0,
    heldSinceMs: (): number | undefined => sinceMs,
    refuses: (issuedAtMs): boolean => runs.size > 0 || issuedAtMs <= lastReleasedMs,
  };
}
