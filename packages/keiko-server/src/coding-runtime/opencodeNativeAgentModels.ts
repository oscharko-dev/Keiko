import {
  CODING_WORKBENCH_AGENT_MODEL_NAME,
  CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type { CodingWorkbenchReplacedAgentModel } from "@oscharko-dev/keiko-contracts";
import { isCodingWorkbenchMentionName } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { containsCredentialShape } from "@oscharko-dev/keiko-security";

import {
  OPENCODE_RUNTIME_MODEL_ALIAS,
  OPENCODE_RUNTIME_PROVIDER_ID,
  type OpenCodeContextGeometry,
} from "./opencodeLaunchProfile.js";
import {
  NOTICEABLE_AGENT_NAME,
  type CodingRuntimeRepositoryItemsAdmission,
} from "./codingRuntimeRepositoryItems.js";

/**
 * Per-agent models (#3903 AC1, owner decision 2026-10-25): as in standalone OpenCode, an agent may
 * name its own model -- the run's primary agent keeps the large model the run started with, a
 * subagent may use a smaller one. Every model is still one the Model Gateway serves: the one
 * gateway-bound provider declares the gateway's coding-capable models beside the run's own alias,
 * and an agent's `model` is honoured only when it names one of them. An override for any other
 * provider or model is refused and the agent keeps the run's model, or the served one another
 * setting gives it, so no model traffic leaves the gateway; the person is told by name which agent runs on another model than it asks for. The
 * gateway admits these models for the run's own capability and budgets.
 */
export interface OpenCodeAgentModelBinding {
  /** The further gateway models the provider declares, by gateway model id, with their geometry. */
  readonly models: Readonly<Record<string, OpenCodeContextGeometry>>;
  /** Per-agent overrides from the configuration documents: agent name to `<provider>/<model>`. */
  readonly agents: Readonly<Record<string, { readonly model: string }>>;
  /** Configured overrides honoured, and those refused (another provider, an unknown model). */
  readonly admittedCount: number;
  readonly refusedCount: number;
  /** What the person is told about the refused ones. */
  readonly refused: OpenCodeRefusedAgentModels;
}

export interface OpenCodeRefusedAgentModels {
  /** The run's agents that work on another model than the one they ask for, by name. */
  readonly replaced: readonly CodingWorkbenchReplacedAgentModel[];
  /** Settings for an agent this run does not have and no other notice names. */
  readonly unusedCount: number;
}

export interface OpenCodeAgentModelCatalog {
  /** The run's own gateway model id: an override naming it keeps the run's alias. */
  readonly runModelId: string;
  /** The gateway's coding-capable models other than the run's, each with its geometry. */
  readonly models: Readonly<Record<string, OpenCodeContextGeometry>>;
}

const RUNTIME_MODEL = `${OPENCODE_RUNTIME_PROVIDER_ID}/${OPENCODE_RUNTIME_MODEL_ALIAS}`;
const PROVIDER_PREFIX = `${OPENCODE_RUNTIME_PROVIDER_ID}/`;
const AGENT_SECTIONS = ["agent", "agents"] as const;
/** The agents the runtime brings itself, subagents and hidden ones included. */
const RUNTIME_AGENTS: ReadonlySet<string> = new Set([
  "build",
  "plan",
  "general",
  "explore",
  "compaction",
  "title",
  "summary",
]);

// `keiko-runtime/<id>` names the gateway model directly; a standalone spelling `<provider>/<id>`
// or a bare `<id>` maps when the gateway serves a model of that id.
function candidates(value: string): readonly string[] {
  if (value.startsWith(PROVIDER_PREFIX)) return [value.slice(PROVIDER_PREFIX.length)];
  const slash = value.indexOf("/");
  return slash < 0 ? [value] : [value, value.slice(slash + 1)];
}

/** The gateway-bound `model` an agent's configured `model` names, or `undefined` when it names none. */
export function gatewayAgentModel(
  value: string,
  catalog: OpenCodeAgentModelCatalog,
): string | undefined {
  for (const candidate of candidates(value)) {
    if (candidate === OPENCODE_RUNTIME_MODEL_ALIAS || candidate === catalog.runModelId)
      return RUNTIME_MODEL;
    if (Object.hasOwn(catalog.models, candidate)) return `${PROVIDER_PREFIX}${candidate}`;
  }
  return undefined;
}

function plainRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

interface Tally {
  readonly agents: Record<string, { readonly model: string }>;
  /** The latest setting of an agent that no gateway model serves: the text it names, if any. */
  readonly unserved: Map<string, string | undefined>;
  admitted: number;
  refused: number;
  unused: number;
}

/** The admission's word on the project's agents; one the run knows nothing of has none. */
export type OpenCodeAdmittedAgents = Partial<
  Pick<
    CodingRuntimeRepositoryItemsAdmission,
    "agents" | "withheldAgents" | "refusedAgents" | "agentModels"
  >
>;

// An override alone defines a bare agent in the runtime, so a name may only get one when the agent
// is there anyway: a built-in one, or a project agent this run admitted. A refused agent would
// otherwise come back without its prompt, its mode and its restrictions.
function agentExists(name: string, items: OpenCodeAdmittedAgents): boolean {
  return (
    isCodingWorkbenchMentionName(name) &&
    items.withheldAgents?.has(name) !== true &&
    (RUNTIME_AGENTS.has(name) || items.agents?.has(name) === true)
  );
}

// Told by the project agents notice, or switched off on purpose. The notice names only a noticeable
// name and only its first ones; a withheld agent beyond that would otherwise be told nowhere, so
// its setting is counted, also when an agent of such a name is only switched off.
function toldElsewhere(name: string, items: OpenCodeAdmittedAgents): boolean {
  const refusedAt = (items.refusedAgents ?? []).findIndex((refused) => refused.name === name);
  if (refusedAt >= 0) return refusedAt < CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS;
  return items.withheldAgents?.has(name) === true && NOTICEABLE_AGENT_NAME.test(name);
}

function admitSection(
  section: unknown,
  catalog: OpenCodeAgentModelCatalog,
  items: OpenCodeAdmittedAgents,
  tally: Tally,
): void {
  for (const [name, entry] of Object.entries(plainRecord(section) ?? {})) {
    const model = plainRecord(entry)?.model;
    if (model === undefined || model === null || model === "") continue;
    admitOverride(name, model, catalog, items, tally);
  }
}

function admitOverride(
  name: string,
  model: unknown,
  catalog: OpenCodeAgentModelCatalog,
  items: OpenCodeAdmittedAgents,
  tally: Tally,
): void {
  if (!agentExists(name, items)) {
    tally.refused += 1;
    if (!toldElsewhere(name, items)) tally.unused += 1;
    return;
  }
  const wanted = typeof model === "string" ? model : undefined;
  const routed = wanted === undefined ? undefined : gatewayAgentModel(wanted, catalog);
  if (routed === undefined) {
    tally.refused += 1;
    tally.unserved.set(name, wanted);
    return;
  }
  tally.unserved.delete(name);
  tally.agents[name] = { model: routed };
  tally.admitted += 1;
}

// The wish is repository text: it is told only when it reads as a model name and as no credential.
function tellableModel(value: string | undefined): string | undefined {
  return value !== undefined &&
    CODING_WORKBENCH_AGENT_MODEL_NAME.test(value) &&
    !containsCredentialShape(value)
    ? value
    : undefined;
}

function gatewayModelId(routed: string | undefined, catalog: OpenCodeAgentModelCatalog): string {
  return routed === undefined || routed === RUNTIME_MODEL
    ? catalog.runModelId
    : routed.slice(PROVIDER_PREFIX.length);
}

// An agent's own file counts like a setting, unless a configuration document gives it a model.
function replacedModels(
  catalog: OpenCodeAgentModelCatalog,
  items: OpenCodeAdmittedAgents,
  { agents, unserved }: Tally,
): readonly CodingWorkbenchReplacedAgentModel[] {
  const wishes = new Map(unserved);
  for (const [name, { routed, wanted }] of items.agentModels ?? [])
    if (routed === undefined && !wishes.has(name) && !Object.hasOwn(agents, name))
      wishes.set(name, wanted);
  return [...wishes]
    .slice(0, CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS)
    .map(([agent, wish]): CodingWorkbenchReplacedAgentModel => {
      const wanted = tellableModel(wish);
      const routed = agents[agent]?.model ?? items.agentModels?.get(agent)?.routed;
      const used = tellableModel(gatewayModelId(routed, catalog));
      return {
        agent,
        ...(wanted === undefined ? {} : { wanted }),
        ...(used === undefined ? {} : { used }),
      };
    });
}

/**
 * The provider's further models and the configured per-agent overrides of one native run, from the
 * user's global and the project's configuration documents in merge order (a later document's
 * override replaces an earlier one's for the same agent).
 */
export function openCodeAgentModelBinding(
  documents: readonly Readonly<Record<string, unknown>>[],
  catalog: OpenCodeAgentModelCatalog,
  items: OpenCodeAdmittedAgents = {},
): OpenCodeAgentModelBinding {
  const tally: Tally = { agents: {}, unserved: new Map(), admitted: 0, refused: 0, unused: 0 };
  for (const document of documents)
    for (const section of AGENT_SECTIONS) admitSection(document[section], catalog, items, tally);
  return {
    models: catalog.models,
    agents: tally.agents,
    admittedCount: tally.admitted,
    refusedCount: tally.refused,
    refused: {
      replaced: replacedModels(catalog, items, tally),
      unusedCount: tally.unused,
    },
  };
}
