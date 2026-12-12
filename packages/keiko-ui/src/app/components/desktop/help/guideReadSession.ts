import {
  CLIENT_STAGE_DURATION_MS_MAX,
  type ClientWindowHelpReadingEvidence,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { HelpTopic } from "./helpTopics";

const MESSAGE = "Window help stage.";

/**
 * Records that Keiko started to read a guide and returns the function that records the end. The pair
 * carries the topic, the mode, the step count and, at the end, the steps reached and the duration:
 * never a text of the guide or a question.
 */
export function startGuideReadSession(
  topic: HelpTopic,
  reading: Pick<ClientWindowHelpReadingEvidence, "mode" | "stepCount">,
): (stepsReached: number) => void {
  const correlationId = newClientCorrelationId();
  const startedAt = performance.now();
  const stage = { stage: "window help", ordinal: 1 } as const;
  reportClientDiagnostic(MESSAGE, {
    correlationId,
    stageReport: { ...stage, phase: "started", windowHelp: { action: "read", topic, reading } },
  });
  return (stepsReached) => {
    const elapsed = Math.round(performance.now() - startedAt);
    reportClientDiagnostic(MESSAGE, {
      correlationId,
      stageReport: {
        ...stage,
        phase: "settled",
        durationMs: Math.min(elapsed, CLIENT_STAGE_DURATION_MS_MAX),
        windowHelp: { action: "read", topic, reading: { ...reading, stepsReached } },
      },
    });
  };
}
