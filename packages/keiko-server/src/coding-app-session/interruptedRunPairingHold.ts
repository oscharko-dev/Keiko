// ADR-0141 D2: programs of an interrupted run without a sandbox can outlive a restart. While Keiko
// looks for them at startup, pairing stays held. The person may have no paired browser left after a
// restart, so every one of these holds ends with its look or with the bound, whichever comes first.
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { reportServerLogFailure, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { PairingHold } from "./pairingHold.js";

const PAIRING_HOLD_RELEASED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.pairing-hold.released",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-app-session.interruptedRunPairingHold.finish",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["proven-ended", "not-proven", "bound-passed", "shutdown"],
    },
    heldMs: { type: "integer", dataClass: "duration", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-startup-recovery"],
  proofIds: ["coding-app-session.pairing-hold.released.emitted-line"],
  releaseImpact: "patch",
});

/** `not-proven`: the look is over and could not show that the run has ended. */
export type InterruptedRunLookResult = "proven-ended" | "not-proven";

export interface InterruptedRunPairingHold {
  /** Holds pairing for one interrupted run from now on, for at most the bound. */
  readonly begin: (runId: string, correlationId: string) => void;
  /** Ends the run's hold; without one, for example because the bound passed, nothing changes. */
  readonly end: (runId: string, result: InterruptedRunLookResult) => void;
  /** Ends every hold and its timer, because the server goes away. */
  readonly close: () => void;
}

export interface InterruptedRunPairingHoldDeps {
  readonly pairingHold: Pick<PairingHold, "hold" | "release"> | undefined;
  readonly activityLog: ServerLogSink | undefined;
  readonly boundMs: number;
}

interface OpenHold {
  readonly correlationId: string;
  readonly sinceMs: number;
  readonly bound: ReturnType<typeof setTimeout>;
}

export function createInterruptedRunPairingHold(
  deps: InterruptedRunPairingHoldDeps,
): InterruptedRunPairingHold {
  const { pairingHold } = deps;
  const open = new Map<string, OpenHold>();
  // The hold's own key: what is held or released under the bare run id never touches it.
  const keyOf = (runId: string): string => `interrupted:${runId}`;
  const finish = (
    runId: string,
    reason: InterruptedRunLookResult | "bound-passed" | "shutdown",
  ): void => {
    const held = open.get(runId);
    if (held === undefined) return;
    open.delete(runId);
    clearTimeout(held.bound);
    // Released before it is logged, so a failing log cannot keep pairing held.
    pairingHold?.release(keyOf(runId));
    const heldMs = Math.max(0, Math.round(Date.now() - held.sinceMs));
    try {
      deps.activityLog?.write(
        activityLogEvent(
          PAIRING_HOLD_RELEASED_OPERATION,
          { correlationId: held.correlationId },
          { runId, reason, heldMs },
        ),
      );
    } catch (error) {
      reportServerLogFailure(error, {
        op: PAIRING_HOLD_RELEASED_OPERATION.op,
        correlationId: held.correlationId,
        loss: "event-dropped",
      });
    }
  };
  return {
    begin: (runId, correlationId): void => {
      if (pairingHold === undefined || open.has(runId)) return;
      const bound = setTimeout(() => {
        finish(runId, "bound-passed");
      }, deps.boundMs);
      bound.unref();
      open.set(runId, { correlationId, sinceMs: Date.now(), bound });
      pairingHold.hold(keyOf(runId));
    },
    end: finish,
    close: (): void => {
      // Capture the active holds before calling the release and log ports.
      const activeRuns = [...open.keys()];
      for (const runId of activeRuns) finish(runId, "shutdown");
    },
  };
}
