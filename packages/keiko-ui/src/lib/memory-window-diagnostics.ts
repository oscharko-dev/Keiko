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
  | "enabled by person"
  | "disabled by person"
  | "clear cancelled";

/** Records the completed interaction. The event has no memory or chat identifier or text. */
export function reportMemoryWindowAction(action: MemoryWindowAction): void {
  const stage = `memory ${action}` as const;
  const correlationId = newClientCorrelationId();
  reportClientDiagnostic("Memory window interaction started.", {
    correlationId,
    stageReport: { stage, phase: "started", ordinal: 1 },
  });
  reportClientDiagnostic("Memory window interaction settled.", {
    correlationId,
    stageReport: { stage, phase: "settled", ordinal: 1, durationMs: 0 },
  });
}
