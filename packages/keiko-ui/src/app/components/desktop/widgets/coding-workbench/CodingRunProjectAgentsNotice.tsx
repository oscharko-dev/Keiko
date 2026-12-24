"use client";
import type { ReactNode } from "react";
import type { CodingWorkbenchRefusedProjectAgent } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { CodingRunAgentNotice } from "./CodingRunAgentNotice";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

const REASONS = ["restriction", "reserved-name", "invalid-name", "limit", "unreadable"] as const;

/** Names the project's agents the run does not offer, grouped by cause, each with its next step. */
export function refusedProjectAgentsText(
  agents: readonly CodingWorkbenchRefusedProjectAgent[],
  t: CodingWorkbenchTranslate,
): string {
  return REASONS.map((reason) => {
    const names = agents.filter((agent) => agent.reason === reason).map((agent) => agent.name);
    if (names.length === 0) return "";
    return t(`codingWorkbench.projectAgents.${reason}`, { names: names.join(", ") });
  })
    .filter((sentence) => sentence.length > 0)
    .join(" ");
}

/** The one calm notice for the displayed run: nothing failed, the run goes on without them. */
export function CodingRunProjectAgentsNotice(props: {
  readonly runId: string | undefined;
  readonly events: readonly CodingWorkbenchRuntimeSseEvent[];
}): ReactNode {
  return (
    <CodingRunAgentNotice
      {...props}
      eventKind="native-project-agents-refused"
      textOf={(fact, t) => refusedProjectAgentsText(fact.refusedProjectAgents ?? [], t)}
    />
  );
}
