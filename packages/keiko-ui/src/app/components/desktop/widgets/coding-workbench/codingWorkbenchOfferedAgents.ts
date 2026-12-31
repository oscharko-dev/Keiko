import type {
  CodingWorkbenchAgent,
  CodingWorkbenchBuiltInAgent,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_AGENTS,
  isCodingWorkbenchBuiltInAgent,
  type CodingWorkbenchMentionableAgent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

const AGENT_LABEL_KEYS = {
  build: "codingWorkbench.composer.agent.build",
  plan: "codingWorkbench.composer.agent.plan",
} as const satisfies Record<CodingWorkbenchBuiltInAgent, string>;

const AGENT_DESCRIPTION_KEYS = {
  build: "codingWorkbench.composer.agent.build.description",
  plan: "codingWorkbench.composer.agent.plan.description",
} as const satisfies Record<CodingWorkbenchBuiltInAgent, string>;

/** One offered agent: a built-in with its translated label, or a custom one with its own name. */
export interface OfferedAgent {
  readonly agent: CodingWorkbenchAgent;
  readonly label: string;
  readonly description: string;
}

/**
 * What the composer offers under "What Keiko does": Build, Plan and, on a paused native run, the
 * custom primary agents its runtime lists (#3897, #3903 AC1). A server that can run Build alone
 * offers no choice at all, rather than one it would refuse.
 */
export function offeredAgents(
  agents: readonly CodingWorkbenchBuiltInAgent[],
  customAgents: readonly CodingWorkbenchMentionableAgent[],
  t: CodingWorkbenchTranslate,
): readonly OfferedAgent[] {
  const builtIns = CODING_WORKBENCH_AGENTS.filter((agent) => agents.includes(agent)).map(
    (agent): OfferedAgent => ({
      agent,
      label: t(AGENT_LABEL_KEYS[agent]),
      description: t(AGENT_DESCRIPTION_KEYS[agent]),
    }),
  );
  // Custom primary agents exist only where the server runs OpenCode's own agents (`plan` offered).
  const customs = agents.includes("plan")
    ? customAgents
        .filter((custom) => !isCodingWorkbenchBuiltInAgent(custom.name))
        .map((custom): OfferedAgent => ({
          agent: custom.name,
          label: custom.name,
          description: custom.description ?? t("codingWorkbench.composer.agent.custom.description"),
        }))
    : [];
  const offered = [...builtIns, ...customs];
  return offered.length < 2 ? [] : offered;
}

/** The run's agent. An own one is listed only while the run is paused and is named all the same. */
export function shownAgent(
  agents: readonly OfferedAgent[],
  agent: CodingWorkbenchAgent,
  t: CodingWorkbenchTranslate,
): OfferedAgent | undefined {
  const listed = agents.find((offered) => offered.agent === agent);
  if (listed !== undefined || agents.length === 0 || isCodingWorkbenchBuiltInAgent(agent)) {
    return listed;
  }
  const description = t("codingWorkbench.composer.agent.custom.description");
  return { agent, label: agent, description };
}
