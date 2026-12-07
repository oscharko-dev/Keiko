import type { ClientWindowHelpEvidence } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { WorkspaceApi } from "../hooks/useWorkspace.types";
import type { AppWindow } from "../windows/types";
import { isHelpTopic, type HelpTopic } from "./helpTopics";

const STAGE = "window help";

/** How an open was asked for: the help button, F1 inside the window, or a link in another guide. */
export type WindowHelpTrigger = NonNullable<ClientWindowHelpEvidence["trigger"]>;

/**
 * Opens the Help window on the guide for `topic`, or focuses (and restores) the one already open for
 * it: there is one Help window per topic.
 *
 * Records a body-free started/settled stage pair with the closed topic and trigger, never a text.
 */
export function openWindowHelp(
  api: Pick<WorkspaceApi, "add">,
  topic: HelpTopic,
  trigger: WindowHelpTrigger,
): string | null {
  const correlationId = newClientCorrelationId();
  const windowHelp: ClientWindowHelpEvidence = { action: "open", topic, trigger };
  // i18n-exempt: body-free Activity Log evidence, never rendered.
  reportClientDiagnostic("Window help requested.", {
    correlationId,
    stageReport: { stage: STAGE, phase: "started", ordinal: 1, windowHelp },
  });
  const id = api.add("help", { topic });
  // i18n-exempt: body-free Activity Log evidence, never rendered.
  reportClientDiagnostic(id === null ? "Window help unavailable." : "Window help opened.", {
    correlationId,
    stageReport: {
      stage: STAGE,
      phase: "settled",
      ordinal: 1,
      durationMs: 0,
      navigationOutcome: id === null ? "unavailable" : "applied",
      windowHelp,
    },
  });
  return id;
}

/** The guide topic of each Help window among `ids`, read before they close. */
export function helpTopicsByWindowId(
  ids: readonly string[],
  windowsById: ReadonlyMap<string, Pick<AppWindow, "type" | "cfg">>,
): ReadonlyMap<string, HelpTopic> {
  const topics = new Map<string, HelpTopic>();
  for (const id of ids) {
    const win = windowsById.get(id);
    const topic = win?.type === "help" ? win.cfg["topic"] : undefined;
    if (isHelpTopic(topic)) topics.set(id, topic);
  }
  return topics;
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
    // i18n-exempt: body-free Activity Log evidence, never rendered.
    reportClientDiagnostic("Window help closing.", {
      correlationId,
      stageReport: { stage: STAGE, phase: "started", ordinal: 1, windowHelp },
    });
    // i18n-exempt: body-free Activity Log evidence, never rendered.
    reportClientDiagnostic("Window help closed.", {
      correlationId,
      stageReport: {
        stage: STAGE,
        phase: "settled",
        ordinal: 1,
        durationMs: 0,
        navigationOutcome: "applied",
        windowHelp,
      },
    });
  }
}
