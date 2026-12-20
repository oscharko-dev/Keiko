import type { ClientWindowHelpEvidence } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { WorkspaceApi } from "../hooks/useWorkspace.types";
import type { HelpTopic } from "./helpTopics";
import { besideWindow } from "./helpWindowPlacement";

const STAGE = "window help";

/** How an open was asked for: the help button, F1 inside the window, or a link in another guide. */
export type WindowHelpTrigger = NonNullable<ClientWindowHelpEvidence["trigger"]>;

// One body-free started/settled stage pair: the closed action, topic and trigger, never a text.
function reportHelpStage(
  correlationId: string,
  windowHelp: ClientWindowHelpEvidence,
  navigationOutcome?: "applied" | "unavailable",
): void {
  const stage = { stage: STAGE, ordinal: 1, windowHelp } as const;
  reportClientDiagnostic("Window help stage.", {
    correlationId,
    stageReport:
      navigationOutcome === undefined
        ? { ...stage, phase: "started" }
        : { ...stage, phase: "settled", durationMs: 0, navigationOutcome },
  });
}

/**
 * Opens the Help window on the guide for `topic`, or focuses (and restores) the one already open for
 * it: there is one Help window per topic. `sourceWindowId` names the window the person asked from,
 * so the guide points at the controls of that window and opens beside it (#4710); a guide opened
 * again from another window of its kind follows to that one.
 *
 * Records a body-free started/settled stage pair with the closed topic and trigger, never a text.
 */
export function openWindowHelp(
  api: Pick<WorkspaceApi, "add">,
  topic: HelpTopic,
  trigger: WindowHelpTrigger,
  sourceWindowId?: string,
): string | null {
  const correlationId = newClientCorrelationId();
  const windowHelp: ClientWindowHelpEvidence = { action: "open", topic, trigger };
  reportHelpStage(correlationId, windowHelp);
  const id =
    sourceWindowId === undefined
      ? api.add("help", { topic })
      : api.add("help", { topic, sourceWindowId }, besideWindow(sourceWindowId));
  reportHelpStage(correlationId, windowHelp, id === null ? "unavailable" : "applied");
  return id;
}

/** Records that the Help windows among `closedIds` left the workspace. */
export function reportHelpWindowsClosed(
  closedIds: readonly string[],
  topics: ReadonlyMap<string, HelpTopic>,
): void {
  for (const id of closedIds) {
    const topic = topics.get(id);
    if (topic === undefined) continue;
    const correlationId = newClientCorrelationId();
    const windowHelp: ClientWindowHelpEvidence = { action: "close", topic };
    reportHelpStage(correlationId, windowHelp);
    reportHelpStage(correlationId, windowHelp, "applied");
  }
}
