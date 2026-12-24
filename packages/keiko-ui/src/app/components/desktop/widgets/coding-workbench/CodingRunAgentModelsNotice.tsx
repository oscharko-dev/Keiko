"use client";
import type { ReactNode } from "react";
import type { CodingWorkbenchReplacedAgentModel } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { CodingRunAgentNotice } from "./CodingRunAgentNotice";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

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
      used: used ?? t("codingWorkbench.agentModels.unusualModel"),
    }),
  );
  return t("codingWorkbench.agentModels.replaced", { agents: list.join("; ") });
}

/** One calm notice for the displayed run: the agents work, only not on the model they ask for. */
export function CodingRunAgentModelsNotice(props: {
  readonly runId: string | undefined;
  readonly events: readonly CodingWorkbenchRuntimeSseEvent[];
}): ReactNode {
  return (
    <CodingRunAgentNotice
      {...props}
      eventKind="native-agent-models-refused"
      textOf={(fact, t) => replacedAgentModelsText(fact.replacedAgentModels ?? [], t)}
    />
  );
}
