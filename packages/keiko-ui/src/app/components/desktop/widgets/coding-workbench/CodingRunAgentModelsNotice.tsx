"use client";
import type { ReactNode } from "react";
import type { CodingWorkbenchReplacedAgentModel } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";

const InfoIcon = Icons.info;

/** Names each agent that runs on another model than it asks for, both models and the next step. */
export function replacedAgentModelsText(
  agents: readonly CodingWorkbenchReplacedAgentModel[],
  t: CodingWorkbenchTranslate,
): string {
  if (agents.length === 0) return "";
  const list = agents.map(({ agent, wanted, used }) =>
    t("codingWorkbench.agentModels.item", {
      agent,
      wanted: wanted ?? t("codingWorkbench.agentModels.unreadableModel"),
      used: used ?? t("codingWorkbench.agentModels.runModel"),
    }),
  );
  return t("codingWorkbench.agentModels.replaced", { agents: list.join("; ") });
}

/** One calm notice for the displayed run: the agents work, only not on the model they ask for. */
export function CodingRunAgentModelsNotice({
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
      event.eventKind === "native-agent-models-refused",
  );
  const agents = fact?.kind === "runtime-event" ? (fact.replacedAgentModels ?? []) : [];
  const text = replacedAgentModelsText(agents, t);
  return text.length === 0 ? null : (
    <InlineMessage
      tone="info"
      compact
      announce
      icon={<InfoIcon size={18} />}
      title={t("codingWorkbench.event.native-agent-models-refused")}
      body={text}
    />
  );
}
