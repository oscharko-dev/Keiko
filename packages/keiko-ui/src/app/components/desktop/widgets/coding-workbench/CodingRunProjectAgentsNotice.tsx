"use client";
import type { ReactNode } from "react";
import type { CodingWorkbenchRefusedProjectAgent } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";

const InfoIcon = Icons.info;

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
export function CodingRunProjectAgentsNotice({
  runId,
  events,
}: {
  readonly runId: string | undefined;
  readonly events: readonly CodingWorkbenchRuntimeSseEvent[];
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const fact = events.findLast(
    (event) =>
      runId !== undefined &&
      event.runId === runId &&
      event.kind === "runtime-event" &&
      event.eventKind === "native-project-agents-refused",
  );
  const agents = fact?.kind === "runtime-event" ? (fact.refusedProjectAgents ?? []) : [];
  const text = refusedProjectAgentsText(agents, t);
  return text.length === 0 ? null : (
    <InlineMessage
      tone="info"
      compact
      announce
      icon={<InfoIcon size={18} />}
      title={t("codingWorkbench.event.native-project-agents-refused")}
      body={text}
    />
  );
}
