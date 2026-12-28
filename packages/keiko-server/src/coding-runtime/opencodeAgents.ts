import {
  CODING_WORKBENCH_AGENTS,
  DEFAULT_CODING_WORKBENCH_AGENT,
  isCodingWorkbenchAgent,
  isCodingWorkbenchBuiltInAgent,
  type CodingWorkbenchRuntimeReadiness,
  type CodingWorkbenchAgent,
  type CodingWorkbenchBuiltInAgent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import type { CodingWorkbenchRuntimeSource } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";

import type { UpdatePortableTarget } from "@oscharko-dev/keiko-contracts";
import type { CodingToolActionRequest } from "./codingToolIpc.js";
import type { OpenCodeToolProfile } from "./opencodeToolSchemas.js";

/** LEGACY-WINDOWS-TOOLS: identifies the mapped Windows profile from the verified target. */
export function isWindowsMappedWorkbench(
  profile: OpenCodeToolProfile,
  target: UpdatePortableTarget | undefined,
): boolean {
  return profile === "direct" && target === "windows-x64";
}

// On Windows, 1.8.0 limits project commands to governed checks. The mode and supervisor
// cannot enable general commands. Keep the binding code for separate qualification.
// LEGACY-WINDOWS-TOOLS: the mapped profile's Windows shell binding.
export function windowsWorkbenchShellEnabled(): boolean {
  return false;
}

/** Native Plan uses OpenCode's policy. Windows Plan also gates Keiko's mapped tools on the server. */
export function openCodeSelectableAgents(
  profile: OpenCodeToolProfile,
  target?: UpdatePortableTarget,
): readonly CodingWorkbenchBuiltInAgent[] {
  return profile === "native" || isWindowsMappedWorkbench(profile, target)
    ? CODING_WORKBENCH_AGENTS
    : [DEFAULT_CODING_WORKBENCH_AGENT];
}

/** Plan can inspect the project. Every effect, including a new tool, requires Build. */
export function mappedPlanAllows(request: CodingToolActionRequest | undefined): boolean {
  if (request === undefined) return false;
  if (request.action === "git")
    return request.operation === "status" || request.operation === "diff";
  return request.action === "read" || request.action === "discover" || request.action === "search";
}

/**
 * The full set of Pod tools, including Jira and GitHub, stays native.
 */
export function runtimeServesPods(
  runtimeSource: CodingWorkbenchRuntimeSource,
  profile: OpenCodeToolProfile,
): boolean {
  return runtimeSource === "keiko-sidecar" && profile === "native";
}

/**
 * Whether a turn may ask for `agent` on a run that offers `selectable`. The default agent is every
 * run's baseline and needs no capability; any other built-in must be offered. A custom primary
 * agent (#3903 AC1) exists only where OpenCode runs its own repository agents. On that profile
 * it is admitted by its well-formed name and confirmed against the run's live listing
 * before the switch. An absent request is always admitted: it keeps the run's current agent.
 */
export function isAgentAdmitted(
  selectable: readonly CodingWorkbenchBuiltInAgent[] | undefined,
  agent: CodingWorkbenchAgent | undefined,
  customAgents = true,
): boolean {
  if (agent === undefined || agent === DEFAULT_CODING_WORKBENCH_AGENT) return true;
  if (isCodingWorkbenchBuiltInAgent(agent)) return selectable?.includes(agent) === true;
  return customAgents && isCodingWorkbenchAgent(agent) && selectable?.includes("plan") === true;
}

/** LEGACY-WINDOWS-TOOLS: the mapped sidecar can relay a selected Knowledge Pod's read-only tools. */
export function runtimeServesMappedKnowledge(
  runtimeSource: CodingWorkbenchRuntimeSource,
  profile: OpenCodeToolProfile,
  target: UpdatePortableTarget | undefined,
  selection: CodingWorkbenchRuntimeReadiness["configuredMcpSelection"],
): boolean {
  return (
    runtimeSource === "keiko-sidecar" &&
    isWindowsMappedWorkbench(profile, target) &&
    selection === "explicit"
  );
}
