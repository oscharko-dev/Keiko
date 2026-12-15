import {
  CODING_WORKBENCH_AGENTS,
  DEFAULT_CODING_WORKBENCH_AGENT,
  isCodingWorkbenchAgent,
  isCodingWorkbenchBuiltInAgent,
  type CodingWorkbenchAgent,
  type CodingWorkbenchBuiltInAgent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import type { CodingWorkbenchRuntimeSource } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";

import type { OpenCodeToolProfile } from "./opencodeToolSchemas.js";

/**
 * The primary agents an operator may select for a run on the given OpenCode tool profile (#3897).
 *
 * `plan` is OpenCode's own shipped read-only agent: it denies edits except its own plan file, and
 * it can only do so where OpenCode runs its own tools, the native profile. The mapped profiles
 * (`direct`, `code-mode`) route every tool through Keiko's governed facade, which does not apply
 * OpenCode's agent policy, so a `plan` request there would run as an editing agent under a
 * read-only name. They offer the default agent only and refuse the rest. This is the single rule;
 * the launch resolver, the run's turn port and the composition's run port all read it.
 */
export function openCodeSelectableAgents(
  profile: OpenCodeToolProfile,
): readonly CodingWorkbenchBuiltInAgent[] {
  return profile === "native" ? CODING_WORKBENCH_AGENTS : [DEFAULT_CODING_WORKBENCH_AGENT];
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
 * agent (#3903 AC1) exists only where OpenCode runs its own agents, the profile that offers `plan`;
 * there it is admitted here by its well-formed name and confirmed against the run's live listing
 * before the switch. An absent request is always admitted: it keeps the run's current agent.
 */
export function isAgentAdmitted(
  selectable: readonly CodingWorkbenchBuiltInAgent[] | undefined,
  agent: CodingWorkbenchAgent | undefined,
): boolean {
  if (agent === undefined || agent === DEFAULT_CODING_WORKBENCH_AGENT) return true;
  if (isCodingWorkbenchBuiltInAgent(agent)) return selectable?.includes(agent) === true;
  return isCodingWorkbenchAgent(agent) && selectable?.includes("plan") === true;
}
