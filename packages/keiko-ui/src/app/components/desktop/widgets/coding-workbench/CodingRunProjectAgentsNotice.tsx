"use client";
import type { ReactNode } from "react";
import type { CodingWorkbenchRefusedProjectAgent } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { CodingRunAgentNotice } from "./CodingRunAgentNotice";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

const REASONS = ["restriction", "reserved-name", "invalid-name", "limit", "unreadable"] as const;

const UNSUPPORTED_KINDS = ["agent", "command", "skill"] as const;

// Everything a run on this computer leaves out of the project, in one sentence per kind.
function unsupportedText(
  items: readonly CodingWorkbenchRefusedProjectAgent[],
  t: CodingWorkbenchTranslate,
): string {
  const lists = UNSUPPORTED_KINDS.map((kind) => {
    const names = items.filter((item) => (item.kind ?? "agent") === kind).map((item) => item.name);
    if (names.length === 0) return "";
    return t(`codingWorkbench.projectItems.${kind}`, { names: names.join(", ") });
  }).filter((sentence) => sentence.length > 0);
  if (lists.length === 0) return "";
  return t("codingWorkbench.projectItems.unsupported", { items: lists.join(" ") });
}

/** Names what the run does not offer of the project, grouped by cause, each with its next step. */
export function refusedProjectAgentsText(
  agents: readonly CodingWorkbenchRefusedProjectAgent[],
  t: CodingWorkbenchTranslate,
): string {
  const sentences = REASONS.map((reason) => {
    const names = agents.filter((agent) => agent.reason === reason).map((agent) => agent.name);
    if (names.length === 0) return "";
    return t(`codingWorkbench.projectAgents.${reason}`, { names: names.join(", ") });
  });
  const unsupported = agents.filter((agent) => agent.reason === "unsupported");
  return [unsupportedText(unsupported, t), ...sentences]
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
