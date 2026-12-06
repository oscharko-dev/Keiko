import { CLIENT_STAGE_DURATION_MS_MAX } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "./bff-correlation";
import { reportClientDiagnostic } from "./client-diagnostics";

type MemoryWindowAction =
  | "window opened"
  | "search changed"
  | "entry corrected"
  | "entry deleted"
  | "entries cleared"
  | "evidence shown"
  | "entry pinned"
  | "entry unpinned"
  | "earlier entries opened"
  | "page extended"
  | "journal opened"
  | "entry opened"
  | "clear requested"
  | "clear cancelled";

/** Records the completed interaction. The event has no memory or chat identifier or text. */
function beginMemoryWindowAction(action: MemoryWindowAction): (failed?: boolean) => void {
  const stage = `memory ${action}` as const;
  const correlationId = newClientCorrelationId();
  const start = performance.now();
  reportClientDiagnostic("Memory window interaction started.", {
    correlationId,
    stageReport: { stage, phase: "started", ordinal: 1 },
  });
  return (failed = false): void => {
    const durationMs = Math.min(
      CLIENT_STAGE_DURATION_MS_MAX,
      Math.max(0, Math.round(performance.now() - start)),
    );
    if (failed) {
      reportClientDiagnostic("Memory window interaction failed.", {
        correlationId,
        kind: "other",
        failureStage: stage,
      });
    }
    reportClientDiagnostic("Memory window interaction settled.", {
      correlationId,
      stageReport: { stage, phase: "settled", ordinal: 1, durationMs },
    });
  };
}

export function reportMemoryWindowAction(action: MemoryWindowAction): void {
  const settle = beginMemoryWindowAction(action);
  settle();
}

export async function measureMemoryWindowAction<T>(
  action: MemoryWindowAction,
  operation: () => Promise<T>,
): Promise<T> {
  const settle = beginMemoryWindowAction(action);
  try {
    const result = await operation();
    settle();
    return result;
  } catch (error) {
    settle(true);
    throw error;
  }
}
