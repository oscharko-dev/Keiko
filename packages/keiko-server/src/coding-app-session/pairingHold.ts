// ADR-0141 D2: how a pairing proof reaches the browser relies on the confinement of the runs. A run
// with a shell and no sandbox, and a project check on the Windows host, have none, so while one goes
// on no new browser is paired, and a proof minted before it was over is never redeemed. Browsers
// that are paired already keep their sessions.

import { randomUUID } from "node:crypto";

export interface PairingHold {
  readonly hold: (runId: string) => void;
  /** Releasing a run that was never held changes nothing. */
  readonly release: (runId: string) => void;
  readonly held: () => boolean;
  /** When the present hold began, while one goes on. */
  readonly heldSinceMs: () => number | undefined;
  /** The signed request identifier for a new browser handoff, if pairing is available. */
  readonly issueBrowserRequestId: () => string | undefined;
  /** Whether this request belongs to a time before pairing was last restored. */
  readonly refuses: (requestId: string) => boolean;
}

export function createPairingHold(now: () => number = Date.now): PairingHold {
  const runs = new Set<string>();
  let browserRequestPrefix: string | undefined;
  let sinceMs: number | undefined;
  return {
    hold: (runId): void => {
      sinceMs ??= now();
      runs.add(runId);
    },
    release: (runId): void => {
      if (!runs.delete(runId)) return;
      if (runs.size !== 0) return;
      sinceMs = undefined;
      // Only a handoff issued by this server after release can belong to the new generation.
      // Its request ID is already covered by the launcher's pairing attestation.
      browserRequestPrefix = `req_open-${randomUUID()}.`;
    },
    held: (): boolean => runs.size > 0,
    heldSinceMs: (): number | undefined => sinceMs,
    issueBrowserRequestId: (): string | undefined =>
      runs.size > 0 ? undefined : `${browserRequestPrefix ?? "req_open-"}${randomUUID()}`,
    refuses: (requestId): boolean =>
      runs.size > 0 ||
      (browserRequestPrefix !== undefined && !requestId.startsWith(browserRequestPrefix)),
  };
}
