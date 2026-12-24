import { jiraToolLogFields } from "../atlassian/jiraOperationLogFields.js";
import { recordJiraOperationActivity } from "../atlassian/jiraOperationActivity.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import type { CodingWorkbenchRuntimeReadiness } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  CodingRuntimeMcpServerUnavailableError,
  CodingRuntimeRetryBindingChangedError,
} from "./launchFailure.js";
import {
  JIRA_MANAGED_READ_TOOLS,
  JIRA_MUTATION_OPERATIONS,
  jiraOperationInReleaseScope,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type {
  McpServerDefinition,
  McpToolRisk,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import {
  findOwnedJiraPod,
  isReadyJiraPod,
  type JiraLivePodCredential,
  type JiraPodAccessDeps,
} from "../atlassian/jiraPodAccess.js";
import {
  activityActionFields,
  activityStateLevel,
  type ActivityActionLine,
  type ActivityCountFields,
} from "../activity-line-fields.js";

/**
 * The Jira Pod a Coding run was started with (owner decision 2026-10-30). The human's explicit
 * choice of a Pod in the composer is the run's Jira read grant; this module owns what that choice
 * means on the server: which Pods can be chosen, the identity a run is bound to, and the one MCP
 * server definition that identity becomes. It reuses the Pod custody Chat already uses and adds no
 * second connector, host or policy layer.
 */

/** The server name the run's Jira tools reach the native policy under: `jira_<tool>`. */
export const CODING_JIRA_SERVER_NAME = "jira";

/**
 * A draft batch reads the Chat's Knowledge Pods and runs on the Chat turn's model, neither of which
 * a Coding run has; its staged drafts are a Chat surface (#4173). Staging goes with them: a run has
 * no `jira.draft`, so nothing could create what was staged.
 */
export const CODING_JIRA_READS = JIRA_MANAGED_READ_TOOLS.filter(
  (
    tool,
  ): tool is Exclude<
    (typeof JIRA_MANAGED_READ_TOOLS)[number],
    "jira.draft-batch" | "jira.draft-stage"
  > => tool !== "jira.draft-batch" && tool !== "jira.draft-stage",
);

export type CodingJiraTool =
  (typeof CODING_JIRA_READS)[number] | (typeof JIRA_MUTATION_OPERATIONS)[number];
/**
 * A backlog draft (#4178) is reviewed as a tree in Chat; Coding runs create issues one by one. An
 * attachment (#4176) reads a file the Chat's connected folders govern; a Coding run's files are
 * governed by its own workspace authority, which that source does not (yet) consult.
 */
const CODING_JIRA_MUTATIONS = JIRA_MUTATION_OPERATIONS.filter(
  (operation) =>
    operation !== "jira.draft" &&
    operation !== "jira.attach" &&
    jiraOperationInReleaseScope(operation),
);

/** Reads are the human's grant; writes keep following the run's autonomy mode. */
export const CODING_JIRA_TOOL_RISKS: Readonly<Record<string, McpToolRisk>> = Object.freeze(
  Object.fromEntries([
    ["jira.discover", "read"] as const,
    ["jira.describe", "read"] as const,
    ...CODING_JIRA_READS.map((tool): [string, McpToolRisk] => [tool, "read"]),
    ...CODING_JIRA_MUTATIONS.map((tool): [string, McpToolRisk] => [tool, "write"]),
  ]),
);

/** Identity of the Pod credential the human chose; any change of it revokes the run's binding. */
export interface CodingJiraPodBinding {
  readonly podId: string;
  readonly authenticationGeneration: number;
  readonly verificationRevision: number;
}

export type CodingJiraPodRefusal =
  "unavailable" | "pod-not-found" | "pod-not-ready" | "pod-changed" | "unsupported-runtime";

export type CodingJiraPodResolution =
  | { readonly ok: true; readonly binding: CodingJiraPodBinding }
  | { readonly ok: false; readonly reason: CodingJiraPodRefusal };

export function sameCodingJiraPodBinding(
  left: CodingJiraPodBinding,
  right: CodingJiraPodBinding,
): boolean {
  return (
    left.podId === right.podId &&
    left.authenticationGeneration === right.authenticationGeneration &&
    left.verificationRevision === right.verificationRevision
  );
}

export function bindingOfCredential(credential: JiraLivePodCredential): CodingJiraPodBinding {
  return {
    podId: credential.livePod.podId,
    authenticationGeneration: credential.generation,
    verificationRevision: credential.livePod.verificationRevision,
  };
}

/** The caller's own, ready Pod, or why there is none. Ownership comes from the server principal. */
export function currentCodingJiraPod(
  deps: JiraPodAccessDeps,
  podId: string,
): { readonly ok: true; readonly credential: JiraLivePodCredential } | CodingJiraPodResolutionFail {
  const credential = findOwnedJiraPod(deps, podId);
  if (credential === undefined) return { ok: false, reason: "pod-not-found" };
  return isReadyJiraPod(credential)
    ? { ok: true, credential }
    : { ok: false, reason: "pod-not-ready" };
}
type CodingJiraPodResolutionFail = Extract<CodingJiraPodResolution, { readonly ok: false }>;

/**
 * Whether the Pod is still exactly the one the run was bound to. A replaced token, a re-verification
 * or a deleted Pod changes the identity and ends the binding; nothing re-binds silently.
 */
export function currentBoundCodingJiraPod(
  deps: JiraPodAccessDeps,
  binding: CodingJiraPodBinding,
): { readonly ok: true; readonly credential: JiraLivePodCredential } | CodingJiraPodResolutionFail {
  const current = currentCodingJiraPod(deps, binding.podId);
  if (!current.ok) return current;
  return sameCodingJiraPodBinding(bindingOfCredential(current.credential), binding)
    ? current
    : { ok: false, reason: "pod-changed" };
}

/**
 * The synthetic registry entry the relay and the native policy see for a bound run. It is never
 * written to the operator's registry and never reachable: the placeholder URL only gives the
 * definition a stable identity (its digest names the Pod and its credential generation), while the
 * relay serves the tools from Keiko's managed Jira provider.
 */
export function codingJiraServerDefinition(binding: CodingJiraPodBinding): McpServerDefinition {
  return {
    name: CODING_JIRA_SERVER_NAME,
    description: undefined,
    enabled: true,
    credentialGeneration: `${String(binding.authenticationGeneration)}.${String(binding.verificationRevision)}`,
    transport: { kind: "remote", url: `https://jira-pod.invalid/pods/${binding.podId}` },
    tools: CODING_JIRA_TOOL_RISKS,
  };
}

/** The registry servers a bound run admits: the Pod's tools replace any server of the same name. */
export function withCodingJiraServer(
  servers: readonly McpServerDefinition[],
  binding: CodingJiraPodBinding | undefined,
): readonly McpServerDefinition[] {
  if (binding === undefined) return servers;
  return [
    ...servers.filter((server) => server.name !== CODING_JIRA_SERVER_NAME),
    codingJiraServerDefinition(binding),
  ];
}

type McpServerRegistry = (correlationId: string) => readonly McpServerDefinition[];

/**
 * The operator's registry narrowed to the servers the human selected for the run (owner decision
 * 2026-11-02). Without a selection the registry stays as it is; a selection never adds a server.
 */
export function selectedRunMcpServers(
  registry: McpServerRegistry | undefined,
  selection: readonly string[] | undefined,
): McpServerRegistry | undefined {
  if (registry === undefined) return undefined;
  return (correlationId) => admittedRunMcpServers(registry(correlationId), selection);
}

/**
 * The ONE rule for which configured servers a run admits (#4698 review): enabled, and selected when
 * the human selected. A disabled server is never bound, so it owns no name for a run either.
 */
export function admittedRunMcpServers(
  definitions: readonly McpServerDefinition[],
  selection: readonly string[] | undefined,
): readonly McpServerDefinition[] {
  const chosen = selection === undefined ? undefined : new Set(selection);
  return definitions.filter(
    (server) => server.enabled && (chosen === undefined || chosen.has(server.name)),
  );
}

/**
 * The content-free identity of one configured server's definition as a run admitted it (#4698
 * review): a digest of the whole definition, so a server changed under the same name (endpoint,
 * command, headers, tool scope) no longer counts as the one admitted.
 */
export function mcpServerDefinitionSha256(definition: McpServerDefinition): string {
  return sha256Hex(canonicalise({ schema: "coding-runtime-mcp-server-v1", server: definition }));
}

/**
 * What a run was admitted with beyond its selection's names, content-free (#4698 review): each
 * configured MCP server's definition digest and, for a bound Jira Pod, its credential identity
 * digest. A Retry checks the predecessor's against the current ones, so it never binds a server or
 * an account the predecessor's consent did not cover.
 */
export interface CodingRunAdmittedIdentities {
  readonly mcpServers: Readonly<Record<string, string>>;
  readonly jiraPod?: string | undefined;
}

/**
 * What a Retry knows of its predecessor's admission (#4698 review): the recorded identities, or
 * `"unrecorded"` for a predecessor whose row holds none (written before schema V100, or gone). An
 * unrecorded predecessor proves nothing, so its Retry inherits no grant and no server identity:
 * a Jira administration grant is refused and every configured MCP server it would admit is refused.
 * A Retry states no selection, so the only way forward is a new task, whose ordinary start asks
 * for fresh consent. A new start has no predecessor at all.
 */
export type CodingRunRetryPredecessor = CodingRunAdmittedIdentities | "unrecorded";

/** The content-free identity of a bound Jira Pod credential (Pod, generation, verification). */
export function codingJiraPodBindingSha256(binding: CodingJiraPodBinding): string {
  return sha256Hex(
    canonicalise({
      schema: "coding-runtime-jira-pod-v1",
      podId: binding.podId,
      authenticationGeneration: binding.authenticationGeneration,
      verificationRevision: binding.verificationRevision,
    }),
  );
}

/**
 * A Retry may inherit a Jira administration grant only for the very credential identity its
 * predecessor was admitted with (#4698 review): a Pod whose token was replaced or re-verified for
 * another account needs a fresh selection. A predecessor that recorded no identity proves none.
 */
export function retryKeepsJiraAdministration(
  predecessor: CodingRunRetryPredecessor,
  binding: CodingJiraPodBinding,
): boolean {
  if (predecessor === "unrecorded") return false;
  return predecessor.jiraPod === codingJiraPodBindingSha256(binding);
}

/** Each admitted configured server's identity by name: what a run records and a Retry checks. */
export function admittedRunMcpServerIdentities(
  admitted: readonly McpServerDefinition[],
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    admitted.map((server) => [server.name, mcpServerDefinitionSha256(server)] as const),
  );
}

/**
 * Why a start cannot keep its configured MCP servers: `missing` names servers chosen by name that
 * are absent or disabled now (restoring them mends it); `changed` names servers a Retry cannot prove
 * unchanged since its predecessor admitted them (only a new task mends it). Both sorted.
 */
export interface UnavailableRunMcpServers {
  readonly missing: readonly string[];
  readonly changed: readonly string[];
}

/**
 * The ONE refusal rule for a start's configured MCP servers (#4698 review). A server chosen by
 * name must be admitted as chosen: present and enabled now and, when the start retries a run,
 * unchanged since that run admitted it. A Retry of a predecessor that recorded nothing
 * (`"unrecorded"`) can prove no server, so every server it would admit, by name or as every enabled
 * one, is `changed`. `selection` absent offers every enabled server, so nothing was chosen by name;
 * `[]` chooses none. `predecessor` absent is a new start. Both lists empty, the start keeps them.
 */
export function unavailableRunMcpServers(
  definitions: readonly McpServerDefinition[],
  selection: readonly string[] | undefined,
  predecessor: Readonly<Record<string, string>> | "unrecorded" | undefined,
): UnavailableRunMcpServers {
  if (predecessor === "unrecorded") {
    const wanted =
      selection ?? admittedRunMcpServers(definitions, undefined).map(({ name }) => name);
    return { missing: [], changed: sortedNames(wanted) };
  }
  if (selection === undefined) return { missing: [], changed: [] };
  const admitted = new Map(
    admittedRunMcpServers(definitions, selection).map((server) => [server.name, server] as const),
  );
  const missing = selection.filter((name) => !admitted.has(name));
  const changed = selection.filter((name) => {
    const server = admitted.get(name);
    if (server === undefined || predecessor === undefined) return false;
    return predecessor[name] !== mcpServerDefinitionSha256(server);
  });
  return { missing: sortedNames(missing), changed: sortedNames(changed) };
}

/** Refuses a named selection the launch cannot keep; an absent snapshot represents no servers. */
export function requireRunMcpServers(
  definitions: readonly McpServerDefinition[] | undefined,
  selection: readonly string[] | undefined,
  predecessor: CodingRunRetryPredecessor | undefined,
  policy: CodingWorkbenchRuntimeReadiness["configuredMcpSelection"],
): void {
  const identities = predecessor === "unrecorded" ? predecessor : predecessor?.mcpServers;
  const { missing, changed } = unavailableRunMcpServers(definitions ?? [], selection, identities);
  if (changed.length > 0) throw new CodingRuntimeRetryBindingChangedError();
  if (policy === "unavailable" && (selection?.length ?? 0) > 0)
    throw new CodingRuntimeMcpServerUnavailableError("mcp-runtime-unsupported");
  if (missing.length > 0) throw new CodingRuntimeMcpServerUnavailableError();
}

function sortedNames(names: readonly string[]): readonly string[] {
  return [...new Set(names)].sort(compareStrings);
}

/**
 * A run's MCP servers: the operator's registry narrowed to the human's selection, and for a run
 * bound to a Pod the Pod's tools, whose reads the human's choice grants. A bound Pod is never
 * dropped, not even when the operator has no registry: the run then has exactly the Pod's server.
 */
export function codingRunMcpServers(
  registry: McpServerRegistry | undefined,
  binding: CodingJiraPodBinding | undefined,
  selection?: readonly string[],
): {
  readonly mcpServers?: McpServerRegistry;
  readonly mcpGrantedServers?: ReadonlySet<string>;
} {
  const selected = selectedRunMcpServers(registry, selection);
  if (binding === undefined) return selected === undefined ? {} : { mcpServers: selected };
  return {
    mcpServers: (correlationId) => withCodingJiraServer(selected?.(correlationId) ?? [], binding),
    mcpGrantedServers: new Set([CODING_JIRA_SERVER_NAME]),
  };
}

// ─── Activity Log ───────────────────────────────────────────────────────────────────────────────

const JIRA_POD_ACTIONS = ["bind", "call", "discover", "describe", "serialize-description"] as const;
const JIRA_POD_OUTCOMES = ["bound", "refused", "completed", "failed"] as const;
const JIRA_POD_REASONS = [
  "unavailable",
  "pod-not-found",
  "pod-not-ready",
  "pod-changed",
  "unsupported-runtime",
  "tool-failed",
  "scope-missing",
  // A refused describe (#4359): the closed fault of the Coding catalog's own checks.
  "invalid-arguments",
  "effect-denied",
  "handler-unavailable",
  "budget-exhausted",
  "input-bound",
  "internal",
] as const;
/** Which check of a describe refused: the discriminator that a generic tool error hid. */
const JIRA_POD_SELECTION_STAGES = [
  "current",
  "busy",
  "identity",
  "scope",
  "admit",
  "size",
  "fits",
] as const;
/** What the context budget of a describe stood on when it could not be established. */
const JIRA_POD_FIT_BASES = ["provider-sample", "no-sample", "geometry-mismatch"] as const;
export type CodingJiraSelectionStage = (typeof JIRA_POD_SELECTION_STAGES)[number];
export type CodingJiraFitBasis = (typeof JIRA_POD_FIT_BASES)[number];

const CODING_JIRA_POD_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.jira-pod",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.codingJiraPodBinding.recordCodingJiraPod",
  fields: {
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...JIRA_POD_ACTIONS],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...JIRA_POD_OUTCOMES],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...JIRA_POD_REASONS],
    },
    // A closed class and exact name digest identify the tool without logging its arguments.
    toolClass: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["jira-read", "jira-write", "jira-discovery"],
    },
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...JIRA_POD_SELECTION_STAGES],
    },
    fitBasis: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...JIRA_POD_FIT_BASES],
    },
    toolDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    risk: { type: "string", dataClass: "closed-enum", required: false, values: ["read", "write"] },
    toolCount: { type: "integer", dataClass: "count", required: false },
    // Issue links a Jira write asked for (#4176): counts of requested, present and missing links.
    linkRequestedCount: { type: "integer", dataClass: "count", required: false },
    linkCreatedCount: { type: "integer", dataClass: "count", required: false },
    linkFailedCount: { type: "integer", dataClass: "count", required: false },
    descriptionConvertedHeadingCount: { type: "integer", dataClass: "count", required: false },
    descriptionProjection: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["supported-markdown"],
    },
    durationMs: { type: "integer", dataClass: "duration", required: false },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  diagnosticWhen: [
    { field: "outcome", values: ["refused", "failed"] },
    { field: "linkFailedCount", positive: true },
  ],
  failureClasses: ["coding-runtime-jira-pod"],
  proofIds: ["coding-runtime.jira-pod.emitted-line"],
  releaseImpact: "minor",
});

export interface CodingJiraPodLine
  extends
    ActivityActionLine<
      (typeof JIRA_POD_ACTIONS)[number],
      (typeof JIRA_POD_OUTCOMES)[number],
      (typeof JIRA_POD_REASONS)[number]
    >,
    ActivityCountFields<
      | "toolCount"
      | "linkRequestedCount"
      | "linkCreatedCount"
      | "linkFailedCount"
      | "descriptionConvertedHeadingCount"
    > {
  readonly tool?:
    (typeof CODING_JIRA_READS)[number] | (typeof CODING_JIRA_MUTATIONS)[number] | undefined;
  readonly risk?: McpToolRisk | undefined;
  readonly descriptionProjection?: "supported-markdown" | undefined;
  readonly stage?: CodingJiraSelectionStage | undefined;
  readonly fitBasis?: CodingJiraFitBasis | undefined;
}

const CODING_JIRA_POD_LINE_FIELDS = [
  "reason",
  "risk",
  "stage",
  "fitBasis",
  "toolCount",
  "linkRequestedCount",
  "linkCreatedCount",
  "linkFailedCount",
  "descriptionConvertedHeadingCount",
  "descriptionProjection",
  "durationMs",
] as const;

/** Closed values and counts only: never a Pod id or name, a URL, an issue key or any text. */
export function recordCodingJiraPod(
  activityLog: ServerLogSink | undefined,
  correlationId: string,
  line: CodingJiraPodLine,
): void {
  activityLog?.write(
    activityLogEvent(
      CODING_JIRA_POD_OPERATION,
      {
        correlationId,
        ...activityStateLevel(line.outcome),
      },
      {
        ...activityActionFields(line, CODING_JIRA_POD_LINE_FIELDS),
        ...(line.tool === undefined ? {} : jiraToolLogFields(line.tool)),
        ...(line.action === "discover" || line.action === "describe"
          ? { toolClass: "jira-discovery" as const }
          : {}),
      },
    ),
  );
  if (line.tool !== undefined) {
    const stage = {
      bind: "coding-binding",
      call: "coding-call",
      discover: "coding-call",
      describe: "coding-call",
      "serialize-description": "description-projection",
    } as const;
    recordJiraOperationActivity(
      activityLog,
      { correlationId, ...activityStateLevel(line.outcome) },
      line.tool,
      {
        stage: stage[line.action],
        outcome: line.outcome,
        reason: operationReason(line.reason),
      },
    );
  }
}

type DescribeOnlyReason =
  | "invalid-arguments"
  | "effect-denied"
  | "handler-unavailable"
  | "budget-exhausted"
  | "input-bound";

/** A tool's own failure vocabulary is older than a describe's; its refusals read as tool failures. */
function operationReason(
  reason: CodingJiraPodLine["reason"],
): Exclude<NonNullable<CodingJiraPodLine["reason"]>, DescribeOnlyReason> | "none" {
  if (reason === undefined) return "none";
  switch (reason) {
    case "invalid-arguments":
    case "effect-denied":
    case "handler-unavailable":
    case "budget-exhausted":
    case "input-bound":
      return "tool-failed";
    default:
      return reason;
  }
}
