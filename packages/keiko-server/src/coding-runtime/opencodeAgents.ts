import {
  CODING_WORKBENCH_AGENTS,
  DEFAULT_CODING_WORKBENCH_AGENT,
  isCodingWorkbenchAgent,
  isCodingWorkbenchBuiltInAgent,
  type CodingWorkbenchAgent,
  type CodingWorkbenchBuiltInAgent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import type { CodingWorkbenchRuntimeSource } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";

import type { UpdatePortableTarget } from "@oscharko-dev/keiko-contracts";
import type { CodingToolActionRequest } from "./codingToolIpc.js";
import type { OpenCodeToolProfile } from "./opencodeToolSchemas.js";

/** A server-verified target and the mapped direct profile. No helper state changes this selection. */
export function isWindowsMappedWorkbench(
  profile: OpenCodeToolProfile,
  target: UpdatePortableTarget | undefined,
): boolean {
  return profile === "direct" && target === "windows-x64";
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
 * Whether a run's runtime serves Jira, GitHub and Knowledge Pods (#4698 review): only Keiko's
 * sidecar running OpenCode's own tools carries the Pod MCP relays. The single rule; the launch
 * resolver binds Pods by it and readiness reports it as `podTools`, so the Workbench never offers
 * a Pod the start would refuse.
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
