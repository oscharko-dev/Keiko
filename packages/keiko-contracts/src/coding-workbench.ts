import { deepFreeze } from "./deep-freeze.js";
import type { VerificationKind } from "./verification.js";
import type { GatewayVerificationState } from "./gateway-verification.js";
import type { ModelReasoningEffort } from "./gateway.js";

export const CODING_WORKBENCH_SCHEMA_VERSION = "1" as const;

export type CodingWorkbenchMode = "governed-assist" | "supervised-coding" | "autonomous-delivery";

export const CODING_WORKBENCH_MODES: readonly CodingWorkbenchMode[] = Object.freeze([
  "governed-assist",
  "supervised-coding",
  "autonomous-delivery",
] as const satisfies readonly CodingWorkbenchMode[]);

/**
 * The tool mode of an ordinary Chat that has no selection of its own (owner decision 2026-11-02):
 * Full access. A Chat reads and acts through its connected MCP servers and Jira Pod without asking
 * per call; a narrower selection or deployment ceiling still applies.
 */
export const CHAT_TOOL_DEFAULT_MODE: CodingWorkbenchMode = "autonomous-delivery";

export type CodingWorkbenchRuntimeSource =
  "keiko-sidecar" | "codex-cli-adapter" | "delivery-runner";

export const CODING_WORKBENCH_RUNTIME_SOURCES: readonly CodingWorkbenchRuntimeSource[] =
  Object.freeze([
    "keiko-sidecar",
    "codex-cli-adapter",
    "delivery-runner",
  ] as const satisfies readonly CodingWorkbenchRuntimeSource[]);

export type CodingWorkbenchModelSource =
  "keiko-model-gateway" | "openai-api-key-through-gateway" | "chatgpt-codex-subscription-profile";

export const CODING_WORKBENCH_MODEL_SOURCES: readonly CodingWorkbenchModelSource[] = Object.freeze([
  "keiko-model-gateway",
  "openai-api-key-through-gateway",
  "chatgpt-codex-subscription-profile",
] as const satisfies readonly CodingWorkbenchModelSource[]);

export type CodingWorkbenchActionClass =
  | "workspace-read"
  | "workspace-write"
  | "command-execution"
  | "verification"
  | "connector-access"
  | "network-egress"
  | "delivery-substrate";

export const CODING_WORKBENCH_ACTION_CLASSES: readonly CodingWorkbenchActionClass[] = Object.freeze(
  [
    "workspace-read",
    "workspace-write",
    "command-execution",
    "verification",
    "connector-access",
    "network-egress",
    "delivery-substrate",
  ] as const satisfies readonly CodingWorkbenchActionClass[],
);

// `knowledge-base.*` is the wiki/knowledge-base scope pair decided by ADR-0128 D4 for the
// Atlassian Confluence connector lane (Epic #2238). It is provider-neutral by design so a future
// wiki-like connector reuses the same pair instead of inventing its own.
export type CodingWorkbenchConnectorScope =
  | "source-control.read"
  | "source-control.write"
  | "issue-tracker.read"
  | "issue-tracker.write"
  | "issue-tracker.admin"
  | "knowledge-base.read"
  | "knowledge-base.write";

export const CODING_WORKBENCH_CONNECTOR_SCOPES: readonly CodingWorkbenchConnectorScope[] =
  Object.freeze([
    "source-control.read",
    "source-control.write",
    "issue-tracker.read",
    "issue-tracker.write",
    "issue-tracker.admin",
    "knowledge-base.read",
    "knowledge-base.write",
  ] as const satisfies readonly CodingWorkbenchConnectorScope[]);

/** Closed capability classification; administration never follows from ordinary write authority. */
export function isWriteCapableCodingConnectorScope(
  value: unknown,
): value is CodingWorkbenchConnectorScope {
  return (
    typeof value === "string" &&
    (CODING_WORKBENCH_CONNECTOR_SCOPES as readonly string[]).includes(value) &&
    (value.endsWith(".write") || value === "issue-tracker.admin")
  );
}

export type CodingWorkbenchNetworkMode = "deny-all" | "governed-egress" | "connector-scoped-egress";

export const CODING_WORKBENCH_NETWORK_MODES: readonly CodingWorkbenchNetworkMode[] = Object.freeze([
  "deny-all",
  "governed-egress",
  "connector-scoped-egress",
] as const satisfies readonly CodingWorkbenchNetworkMode[]);

export type CodingWorkbenchGate =
  | "human-approval"
  | "branch-allowlist"
  | "verification-green"
  | "policy-review"
  | "artifact-review";

export const CODING_WORKBENCH_GATES: readonly CodingWorkbenchGate[] = Object.freeze([
  "human-approval",
  "branch-allowlist",
  "verification-green",
  "policy-review",
  "artifact-review",
] as const satisfies readonly CodingWorkbenchGate[]);

export type CodingWorkbenchCommandPolicyMode = "deny" | "allowlisted" | "governed";

export const CODING_WORKBENCH_COMMAND_POLICY_MODES: readonly CodingWorkbenchCommandPolicyMode[] =
  Object.freeze([
    "deny",
    "allowlisted",
    "governed",
  ] as const satisfies readonly CodingWorkbenchCommandPolicyMode[]);

export type CodingWorkbenchRuntimeHealth = "ready" | "busy" | "degraded" | "stopped";

export const CODING_WORKBENCH_RUNTIME_HEALTH_STATES: readonly CodingWorkbenchRuntimeHealth[] =
  Object.freeze([
    "ready",
    "busy",
    "degraded",
    "stopped",
  ] as const satisfies readonly CodingWorkbenchRuntimeHealth[]);

export type CodingWorkbenchObservationChannel =
  "status" | "tool" | "verification" | "permission" | "question";

export const CODING_WORKBENCH_OBSERVATION_CHANNELS: readonly CodingWorkbenchObservationChannel[] =
  Object.freeze([
    "status",
    "tool",
    "verification",
    "permission",
    "question",
  ] as const satisfies readonly CodingWorkbenchObservationChannel[]);

export type CodingWorkbenchPermissionRequestKind =
  | "workspace-write"
  | "command-execution"
  | "network-egress"
  | "connector-access"
  | "delivery-substrate";

export const CODING_WORKBENCH_PERMISSION_REQUEST_KINDS: readonly CodingWorkbenchPermissionRequestKind[] =
  Object.freeze([
    "workspace-write",
    "command-execution",
    "network-egress",
    "connector-access",
    "delivery-substrate",
  ] as const satisfies readonly CodingWorkbenchPermissionRequestKind[]);

export type CodingWorkbenchSupervisedActionKind =
  | "file-edit"
  | "git-stage"
  | "git-unstage"
  | "git-fetch"
  | "git-pull"
  | "git-branch"
  | "verification-command"
  | "ci-observe"
  | "connector-read"
  | "research"
  | "commit"
  | "push"
  | "pull-request"
  | "merge"
  | "connector-write"
  | "external-write"
  | "system-mutation";

export const CODING_WORKBENCH_SUPERVISED_ACTION_KINDS: readonly CodingWorkbenchSupervisedActionKind[] =
  Object.freeze([
    "file-edit",
    "git-stage",
    "git-unstage",
    "git-fetch",
    "git-pull",
    "git-branch",
    "verification-command",
    "ci-observe",
    "connector-read",
    "research",
    "commit",
    "push",
    "pull-request",
    "merge",
    "connector-write",
    "external-write",
    "system-mutation",
  ] as const satisfies readonly CodingWorkbenchSupervisedActionKind[]);

export type CodingWorkbenchApprovalRisk = "low" | "medium" | "high" | "critical";

export const CODING_WORKBENCH_APPROVAL_RISKS: readonly CodingWorkbenchApprovalRisk[] =
  Object.freeze(["low", "medium", "high", "critical"] as const);

export type CodingWorkbenchPolicyEffect = "allowed" | "approval-required" | "denied";

export const CODING_WORKBENCH_POLICY_EFFECTS: readonly CodingWorkbenchPolicyEffect[] =
  Object.freeze(["allowed", "approval-required", "denied"] as const);

export type CodingWorkbenchPolicyResourceScope =
  "workspace-contained" | "external-file" | "internet" | "delivery";

export const CODING_WORKBENCH_POLICY_RESOURCE_SCOPES: readonly CodingWorkbenchPolicyResourceScope[] =
  Object.freeze(["workspace-contained", "external-file", "internet", "delivery"] as const);

export interface CodingWorkbenchModeDisplay {
  readonly label: "Ask for approval" | "Supervised workspace" | "Full access";
  readonly description: string;
}

export type CodingWorkbenchModeEffectMatrix = Readonly<
  Record<
    CodingWorkbenchPolicyResourceScope,
    Readonly<Record<CodingWorkbenchApprovalRisk, CodingWorkbenchPolicyEffect>>
  >
>;

export type CodingWorkbenchSupervisedPolicyReason =
  | "scoped-file-edit"
  | "out-of-scope-file-edit"
  | "allowlisted-verification-command"
  | "unknown-command-denied"
  | "mutating-command-denied"
  | "approval-required"
  | "approval-proof-missing"
  | "approval-proof-stale"
  | "approval-proof-accepted"
  | "operator-denied"
  | "operator-stopped"
  | "redacted-failure";

export const CODING_WORKBENCH_SUPERVISED_POLICY_REASONS: readonly CodingWorkbenchSupervisedPolicyReason[] =
  Object.freeze([
    "scoped-file-edit",
    "out-of-scope-file-edit",
    "allowlisted-verification-command",
    "unknown-command-denied",
    "mutating-command-denied",
    "approval-required",
    "approval-proof-missing",
    "approval-proof-stale",
    "approval-proof-accepted",
    "operator-denied",
    "operator-stopped",
    "redacted-failure",
  ] as const satisfies readonly CodingWorkbenchSupervisedPolicyReason[]);

/** Why a run does not offer an agent the project defines: a closed cause, never file text. */
export const CODING_WORKBENCH_PROJECT_AGENT_REFUSALS = [
  "restriction",
  "reserved-name",
  "invalid-name",
  "limit",
  "unreadable",
  "unsupported",
] as const;
export type CodingWorkbenchProjectAgentRefusal =
  (typeof CODING_WORKBENCH_PROJECT_AGENT_REFUSALS)[number];
/** The agents one notice names at most, as many commands and skills beside them, and the characters of each name. */
export const CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS = 32;
export const CODING_WORKBENCH_PROJECT_AGENT_NAME_MAX_CHARS = 80;

/** What else of the project a run can leave out; only with the cause `unsupported`. */
export const CODING_WORKBENCH_PROJECT_ITEM_KINDS = ["command", "skill"] as const;

export interface CodingWorkbenchRefusedProjectAgent {
  /** A validated mention name: the only text of the project file this carries. */
  readonly name: string;
  /** Absent for an agent. */
  readonly kind?: (typeof CODING_WORKBENCH_PROJECT_ITEM_KINDS)[number] | undefined;
  readonly reason: CodingWorkbenchProjectAgentRefusal;
}

function isProjectAgentName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= CODING_WORKBENCH_PROJECT_AGENT_NAME_MAX_CHARS &&
    /^[A-Za-z0-9][A-Za-z0-9._/:-]*$/u.test(value)
  );
}

function isProjectItemKind(kind: unknown, reason: unknown): boolean {
  if (kind === undefined) return true;
  return (
    reason === "unsupported" &&
    (CODING_WORKBENCH_PROJECT_ITEM_KINDS as readonly unknown[]).includes(kind)
  );
}

export function isCodingWorkbenchRefusedProjectAgents(
  value: unknown,
): value is readonly CodingWorkbenchRefusedProjectAgent[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const perKind = new Map<unknown, number>();
  return value.every((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return false;
    const { name, reason, kind, ...rest } = entry as Record<string, unknown>;
    const count = (perKind.get(kind) ?? 0) + 1;
    perKind.set(kind, count);
    return (
      Object.keys(rest).length === 0 &&
      count <= CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS &&
      isProjectItemKind(kind, reason) &&
      isProjectAgentName(name) &&
      (CODING_WORKBENCH_PROJECT_AGENT_REFUSALS as readonly unknown[]).includes(reason)
    );
  });
}

/** The characters of a model name an agent asks for or runs on; a longer or odd one is not told. */
export const CODING_WORKBENCH_AGENT_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+#-]{0,127}$/u;

/** An agent of the run that asks for a model Keiko does not have, and the one it runs on instead. */
export interface CodingWorkbenchReplacedAgentModel {
  /** A validated mention name. */
  readonly agent: string;
  /** The model the agent asks for; absent when its setting is no usable model name. */
  readonly wanted?: string | undefined;
  /** The model it runs on; absent when Keiko knows that model under an unusual name. */
  readonly used?: string | undefined;
}

function isOptionalModelName(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "string" && CODING_WORKBENCH_AGENT_MODEL_NAME.test(value))
  );
}

export function isCodingWorkbenchReplacedAgentModels(
  value: unknown,
): value is readonly CodingWorkbenchReplacedAgentModel[] {
  if (!Array.isArray(value) || value.length > CODING_WORKBENCH_MAX_REFUSED_PROJECT_AGENTS)
    return false;
  return value.every((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return false;
    const { agent, wanted, used, ...rest } = entry as Record<string, unknown>;
    return (
      Object.keys(rest).length === 0 &&
      isProjectAgentName(agent) &&
      isOptionalModelName(wanted) &&
      isOptionalModelName(used)
    );
  });
}

export type CodingWorkbenchRuntimeEventKind =
  | "runtime-started"
  | "runtime-stopped"
  | "runtime-health"
  | "task-submitted"
  | "observation-streamed"
  | "native-retry-changed"
  | "native-subagents-changed"
  | "native-mcp-starting-changed"
  | "native-agent-models-refused"
  | "native-project-agents-refused"
  | "permission-requested"
  | "diff-summarized"
  | "verification-summarized"
  | "artifact-produced"
  | "research-performed"
  | "skill-invoked"
  | "child-run-started"
  | "child-run-completed"
  | "operator-decision"
  | "failure-redacted";

export const CODING_WORKBENCH_RUNTIME_EVENT_KINDS: readonly CodingWorkbenchRuntimeEventKind[] =
  Object.freeze([
    "runtime-started",
    "runtime-stopped",
    "runtime-health",
    "task-submitted",
    "observation-streamed",
    "native-retry-changed",
    "native-subagents-changed",
    "native-mcp-starting-changed",
    "native-agent-models-refused",
    "native-project-agents-refused",
    "permission-requested",
    "diff-summarized",
    "verification-summarized",
    "artifact-produced",
    "research-performed",
    "skill-invoked",
    "child-run-started",
    "child-run-completed",
    "operator-decision",
    "failure-redacted",
  ] as const satisfies readonly CodingWorkbenchRuntimeEventKind[]);

// The normalized outcome vocabulary shared by the #2387 auxiliary-capability events. `accepted` is
// the positive path; `denied`, `unavailable`, `limit-reached`, and `stopped` are governance
// outcomes distinct from a redacted hard failure (which still uses failureCode/failureSummary).
export type CodingWorkbenchAuxiliaryStatus =
  "accepted" | "denied" | "unavailable" | "limit-reached" | "stopped";

export const CODING_WORKBENCH_AUXILIARY_STATUSES: readonly CodingWorkbenchAuxiliaryStatus[] =
  Object.freeze([
    "accepted",
    "denied",
    "unavailable",
    "limit-reached",
    "stopped",
  ] as const satisfies readonly CodingWorkbenchAuxiliaryStatus[]);

// A decision only a local human can make, which is NOT an Authority Envelope approval. A governed
// tool that meets one of these stops in place and the run reports itself `paused` naming this
// value, so the operator sees a run waiting on them rather than a run that quietly gave up.
//
// `workspace-script-trust` is the ADR-0147 package-script grant. It is deliberately outside the
// approval plane: trust is a hard, mode-independent boundary (an untrusted script may not run in
// `autonomous-delivery` either), and a trust grant is a durable workspace record, not a one-use
// action authority. Modelling it as a `command-execution` permission would both mint the wrong
// artifact and collapse `governed-assist`'s separate per-command approval into it.
export type CodingWorkbenchOperatorDecision = "workspace-script-trust";

export const CODING_WORKBENCH_OPERATOR_DECISIONS: readonly CodingWorkbenchOperatorDecision[] =
  Object.freeze([
    "workspace-script-trust",
  ] as const satisfies readonly CodingWorkbenchOperatorDecision[]);

/**
 * What an `operator-decision` event may ask. `run-without-sandbox` never pauses the run and never
 * becomes its `pauseReason`: the snapshot's `unprotectedCheck` carries the open question, and the
 * answer lives in the server process only, until Keiko is started again (ADR-0043 D21).
 */
export type CodingWorkbenchEventDecision = CodingWorkbenchOperatorDecision | "run-without-sandbox";

export const CODING_WORKBENCH_EVENT_DECISIONS: readonly CodingWorkbenchEventDecision[] =
  Object.freeze([
    ...CODING_WORKBENCH_OPERATOR_DECISIONS,
    "run-without-sandbox",
  ] as const satisfies readonly CodingWorkbenchEventDecision[]);

// #2637: the trust classification of tool-result content handed to a Code task's model. Web page
// text fetched by governed research egress is `untrusted` — third-party data that carries no
// authority. The union is deliberately single-valued: there is no "trusted" web page, so there is
// no value a research read could be relabelled with. Widening it is an ADR-level decision.
export type CodingWorkbenchContentTrust = "untrusted";

export const CODING_WORKBENCH_CONTENT_TRUST_VALUES: readonly CodingWorkbenchContentTrust[] =
  Object.freeze(["untrusted"] as const satisfies readonly CodingWorkbenchContentTrust[]);

export interface CodingWorkbenchModePolicy {
  // Capability admission is not pre-approval. Resource scope, risk, authority, and hard-deny gates
  // still determine the tri-state effect for each concrete action.
  readonly allowedActionClasses: readonly CodingWorkbenchActionClass[];
  // KEIKO-0831: the previous boolean triple (allowsWorkspaceWrites / allowsCommandExecution /
  // allowsDeliverySubstrate) was dead policy — every consumer already routes through the
  // `effects` tri-state matrix below, which carries the same information at a finer grain.
  // Removed from the interface and from every entry so drift between the coarse booleans and the
  // matrix cannot arise.
  readonly display: CodingWorkbenchModeDisplay;
  readonly effects: CodingWorkbenchModeEffectMatrix;
}

export type CodingWorkbenchPolicyDenialReason =
  | "workspace-read-denied"
  | "workspace-write-denied"
  | "command-execution-denied"
  | "verification-denied"
  | "connector-access-denied"
  | "connector-write-denied"
  | "network-denied"
  | "delivery-denied";

export const CODING_WORKBENCH_POLICY_DENIAL_REASONS: readonly CodingWorkbenchPolicyDenialReason[] =
  Object.freeze([
    "workspace-read-denied",
    "workspace-write-denied",
    "command-execution-denied",
    "verification-denied",
    "connector-access-denied",
    "connector-write-denied",
    "network-denied",
    "delivery-denied",
  ] as const satisfies readonly CodingWorkbenchPolicyDenialReason[]);

export type CodingWorkbenchActionPolicyDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reasonCode: CodingWorkbenchPolicyDenialReason;
    };

// Every mode deliberately carries the complete action-class set: mode chooses approval posture,
// while the validated Authority Envelope and deployment ceiling narrow actual admission.
// deepFreeze, not Object.freeze: this is the authority matrix every tri-state effect in the product
// is read from, and a shallow freeze left each per-mode policy and its nested `effects` matrix
// writable at runtime.
export const CODING_WORKBENCH_MODE_POLICIES: Readonly<
  Record<CodingWorkbenchMode, CodingWorkbenchModePolicy>
> = deepFreeze({
  "governed-assist": {
    allowedActionClasses: CODING_WORKBENCH_ACTION_CLASSES,
    display: {
      label: "Ask for approval",
      description:
        "Reads and planning proceed; workspace edits, commands, external files, and internet use require approval. Delivery remains separately human-approved.",
    },
    effects: {
      "workspace-contained": {
        low: "approval-required",
        medium: "approval-required",
        high: "approval-required",
        critical: "approval-required",
      },
      "external-file": {
        low: "approval-required",
        medium: "approval-required",
        high: "approval-required",
        critical: "approval-required",
      },
      internet: {
        low: "approval-required",
        medium: "approval-required",
        high: "approval-required",
        critical: "approval-required",
      },
      delivery: {
        low: "approval-required",
        medium: "approval-required",
        high: "approval-required",
        critical: "approval-required",
      },
    },
  },
  "supervised-coding": {
    allowedActionClasses: CODING_WORKBENCH_ACTION_CLASSES,
    display: {
      label: "Supervised workspace",
      description:
        "Routine low- and medium-risk workspace-contained edits, vetted commands, and verification proceed; risky, external-file, and internet actions require approval. Delivery remains separately human-approved.",
    },
    effects: {
      "workspace-contained": {
        low: "allowed",
        medium: "allowed",
        high: "approval-required",
        critical: "approval-required",
      },
      "external-file": {
        low: "approval-required",
        medium: "approval-required",
        high: "approval-required",
        critical: "approval-required",
      },
      internet: {
        low: "approval-required",
        medium: "approval-required",
        high: "approval-required",
        critical: "approval-required",
      },
      delivery: {
        low: "approval-required",
        medium: "approval-required",
        high: "approval-required",
        critical: "approval-required",
      },
    },
  },
  "autonomous-delivery": {
    allowedActionClasses: CODING_WORKBENCH_ACTION_CLASSES,
    display: {
      label: "Full access",
      description:
        "File, internet, and accepted Code-task commit, push, and draft pull request operations within the validated Authority Envelope proceed without per-action approval. Merge remains separately approval-gated.",
    },
    effects: {
      "workspace-contained": {
        low: "allowed",
        medium: "allowed",
        high: "allowed",
        critical: "allowed",
      },
      "external-file": {
        low: "allowed",
        medium: "allowed",
        high: "allowed",
        critical: "allowed",
      },
      internet: {
        low: "allowed",
        medium: "allowed",
        high: "allowed",
        critical: "allowed",
      },
      delivery: {
        low: "approval-required",
        medium: "approval-required",
        high: "approval-required",
        critical: "approval-required",
      },
    },
  },
} as const satisfies Readonly<Record<CodingWorkbenchMode, CodingWorkbenchModePolicy>>);

const CODING_WORKBENCH_POLICY_EFFECT_ORDER: Readonly<Record<CodingWorkbenchPolicyEffect, number>> =
  Object.freeze({
    allowed: 0,
    "approval-required": 1,
    denied: 2,
  } as const satisfies Readonly<Record<CodingWorkbenchPolicyEffect, number>>);

const CODING_WORKBENCH_MODE_ORDER: Readonly<Record<CodingWorkbenchMode, number>> = Object.freeze({
  "governed-assist": 0,
  "supervised-coding": 1,
  "autonomous-delivery": 2,
} as const satisfies Readonly<Record<CodingWorkbenchMode, number>>);

const CODING_WORKBENCH_ACTION_DENIAL_REASONS: Readonly<
  Record<CodingWorkbenchActionClass, CodingWorkbenchPolicyDenialReason>
> = Object.freeze({
  "workspace-read": "workspace-read-denied",
  "workspace-write": "workspace-write-denied",
  "command-execution": "command-execution-denied",
  verification: "verification-denied",
  "connector-access": "connector-access-denied",
  "network-egress": "network-denied",
  "delivery-substrate": "delivery-denied",
} as const satisfies Readonly<
  Record<CodingWorkbenchActionClass, CodingWorkbenchPolicyDenialReason>
>);

export interface CodingWorkbenchWorkspaceIdentity {
  readonly workspaceId: string;
  readonly rootLabel: string;
  readonly rootDigest: string;
}

export interface CodingWorkbenchBranchConstraints {
  readonly baseRef: string;
  readonly headRef: string;
  readonly allowDetachedHead: boolean;
  readonly allowedPrefixes: readonly string[];
}

export interface CodingWorkbenchModelProfile {
  readonly profileId: string;
  readonly source: CodingWorkbenchModelSource;
  readonly supportsStreaming: boolean;
  readonly supportsToolCalling: boolean;
  readonly reasoningEffort?: ModelReasoningEffort | undefined;
}

export type CodingWorkbenchSidecarGatewayStatus = "available" | "unavailable";

export type CodingWorkbenchSidecarGatewayUnavailableReason =
  | "missing-config"
  | "missing-provider"
  | "missing-credentials"
  | "non-chat"
  | "no-tool-calling"
  | "non-workflow-eligible"
  | "non-coding-capable"
  | "deployment-policy-disabled"
  | "subscription-source"
  // Appended (epic #3384, #3390 closeout): the profile is otherwise configured and probed, but
  // `runMetadata.maxPromptTokens` sits below `CODING_WORKBENCH_MINIMUM_CODING_CONTEXT_PROMPT_TOKENS`
  // — a run minted against it would fail its very first gateway call.
  | "model-context-window-insufficient"
  // Appended (PR #3452, F73): the coding model qualifies in every other respect, but its forced
  // tool-call proof is missing or older than 24 h. The remedy is a new probe, not another model.
  | "tool-calling-unverified"
  // Appended (#3591, 1.1.7): the automatic verification of this model (basic chat, context window or tool
  // calling) is running against a slow gateway right now. Transient: the Workbench re-reads its
  // profile until the probe settles, and no operator action is required.
  | "model-verification-pending"
  // An actual current-generation basic-chat check failed. Nothing retries it in the background;
  // opening the Workbench or choosing the model checks it again (customer 1.3.4).
  | "conversation-not-ready";

/**
 * The floor `runMetadata.maxPromptTokens` must clear before a coding run is allowed to look
 * "ready": the fixed OpenCode system prompt plus all 18 governed tool schemas the sidecar gateway
 * advertises (~8 KB of JSON, roughly 2,000 tokens) plus a usable slice of actual issue/task
 * context and conversation. A capability configured under this — the #3390 incident shipped a
 * setup placeholder of `contextWindow: 4096, maxOutputTokens: 0` — reports itself "available" and
 * then dies on the first real request with "estimated prompt tokens exceed profile
 * maxPromptTokens". Demoting readiness here catches that before a run ever starts.
 */
export const CODING_WORKBENCH_MINIMUM_CODING_CONTEXT_PROMPT_TOKENS = 32_000;

export interface CodingWorkbenchSidecarGatewayRunMetadata {
  readonly reasoningContinuation?: "required-with-tools" | undefined;
  /** Server-derived digest of native aliases and their underlying model routes; no endpoints. */
  readonly continuationRouteDigest?: string | undefined;
  readonly maxPromptTokens: number;
  /** Independent provider-declared input ceiling; the prompt window remains separate. */
  readonly inputTokenLimit?: number | undefined;
  readonly maxOutputTokens: number;
  readonly maxInputMessages: number;
  readonly maxRequestBytes: number;
  /**
   * The admitted model's declared image input (`ModelCapability.supportsImageInput`), carried from
   * the same projection to both the native runtime's provider binding and the sidecar gateway's
   * content-part admission so they cannot disagree (#3897 S14). Absent means text only.
   */
  readonly supportsImageInput?: boolean | undefined;
  /**
   * The admitted model's PDF document input (`ModelCapability.supportsDocumentInput`, the
   * capability the `document_input` readiness probe verifies), carried the same way to the native
   * provider binding and to the gateway's document-part admission (#3906). Absent means no PDFs.
   */
  readonly supportsDocumentInput?: boolean | undefined;
}

export interface CodingWorkbenchSidecarGatewayProjection {
  readonly status: "available";
  readonly profileId: string;
  readonly modelAlias: string;
  readonly localEndpointPath: string;
  readonly supportsStreaming: boolean;
  readonly supportsToolCalling: boolean;
  readonly runMetadata: CodingWorkbenchSidecarGatewayRunMetadata;
  /**
   * F-01: `status: "available"` is a statement about the stored configuration — a coding-safe model
   * is configured with credentials. It is NOT a statement that the gateway answers. This field
   * carries the last live-probe outcome so the Workbench can say "configured, not verified" instead
   * of projecting a healthy source, and can demote readiness when a probe actually failed.
   */
  readonly verification: GatewayVerificationState;
}

export interface CodingWorkbenchSidecarGatewayUnavailable {
  readonly status: "unavailable";
  readonly reason: CodingWorkbenchSidecarGatewayUnavailableReason;
  /** Remaining quiet time for this deployment after an inconclusive tool check. */
  readonly retryAfterMs?: number;
}

export type CodingWorkbenchSidecarGatewayResult =
  CodingWorkbenchSidecarGatewayProjection | CodingWorkbenchSidecarGatewayUnavailable;

export interface CodingWorkbenchCommandPolicy {
  readonly mode: CodingWorkbenchCommandPolicyMode;
  readonly allow: readonly string[];
  readonly deny: readonly string[];
  readonly maxCommandTimeoutMs: number;
  readonly requirePerCommandApproval: boolean;
}

export interface CodingWorkbenchNetworkPolicy {
  readonly mode: CodingWorkbenchNetworkMode;
  readonly allowLoopback: boolean;
  readonly connectorScopes: readonly CodingWorkbenchConnectorScope[];
}

export interface CodingWorkbenchBudget {
  readonly maxRuntimeMs: number;
  readonly maxToolCalls: number;
  readonly maxPatchBytes: number;
}

export interface CodingWorkbenchAuthorityEnvelope {
  readonly schemaVersion: typeof CODING_WORKBENCH_SCHEMA_VERSION;
  readonly runId: string;
  readonly localUser: string;
  readonly taskRefs: readonly string[];
  readonly workspace: CodingWorkbenchWorkspaceIdentity;
  readonly branch: CodingWorkbenchBranchConstraints;
  readonly requestedMode: CodingWorkbenchMode;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly effectiveMode: CodingWorkbenchMode;
  readonly runtimeSource: CodingWorkbenchRuntimeSource;
  readonly actionClasses: readonly CodingWorkbenchActionClass[];
  readonly connectorScopes: readonly CodingWorkbenchConnectorScope[];
  readonly modelProfile: CodingWorkbenchModelProfile;
  readonly commandPolicy: CodingWorkbenchCommandPolicy;
  readonly networkPolicy: CodingWorkbenchNetworkPolicy;
  readonly gates: readonly CodingWorkbenchGate[];
  readonly budget: CodingWorkbenchBudget;
  readonly expiresAt: string;
  readonly approvalProofDigest: string;
}

/**
 * The shape of the opaque id of one model tool call: a bounded token that carries no content. The
 * permission request's `callId`, the native policy's call id and the governed ask's bound action
 * id all share it.
 */
export const CODING_WORKBENCH_TOOL_CALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export interface CodingWorkbenchPermissionRequest {
  readonly requestId: string;
  readonly kind: CodingWorkbenchPermissionRequestKind;
  readonly actionClass: CodingWorkbenchActionClass;
  readonly reasonCode: string;
  readonly actionKind?: CodingWorkbenchSupervisedActionKind | undefined;
  readonly scopeLabel?: string | undefined;
  readonly risk?: CodingWorkbenchApprovalRisk | undefined;
  readonly policyReason?: CodingWorkbenchSupervisedPolicyReason | undefined;
  readonly connectorScopes?: readonly CodingWorkbenchConnectorScope[] | undefined;
  readonly commandLabel?: string | undefined;
  /**
   * The OpenCode permission a native policy ask waits on (`edit`, `shell`, `webfetch`, …): the
   * explicit discriminator of a native ask, present for every native action, not only commands.
   */
  readonly nativePermission?: string | undefined;
  /**
   * The opaque id of the model's tool call this ask holds back, the `callId` of that call's row in
   * the safe activity feed. It lets the Workbench show exactly that row as waiting for the
   * person's decision instead of running. Absent when the ask belongs to no tool call.
   */
  readonly callId?: string | undefined;
  readonly expiresAt: string;
}

/**
 * A native OpenCode policy ask (#3897) is the one permission request that names no supervised
 * action kind: the runtime's own action is evaluated by the server-owned native policy, and the
 * ask carries that action's OpenCode permission name. Commands additionally carry the closed
 * `native-*` command label. The orchestrator pauses the run for it and settles it through the
 * permission port alone; no Keiko authority is minted for it, and the Workbench enables Approve
 * only once the authenticated review channel shows the action's own resources.
 */
export const CODING_WORKBENCH_NATIVE_ACTION_LABEL_PREFIX = "native-";

export function isNativeActionPermissionRequest(
  request:
    | Pick<CodingWorkbenchPermissionRequest, "actionKind" | "nativePermission" | "commandLabel">
    | undefined,
): boolean {
  return (
    request?.actionKind === undefined &&
    typeof request?.nativePermission === "string" &&
    request.nativePermission.length > 0
  );
}

/** Body-free verifier step outcomes, never test or assertion counts. */
export interface CodingWorkbenchVerificationSummary {
  readonly verifierId: VerificationKind;
  readonly status: "passed" | "failed" | "partial";
  readonly passedCount: number;
  /** Canonical non-passing steps: failed, denied, timed out, cancelled, or resource-exceeded. */
  readonly failedCount: number;
  /** Denied steps included in failedCount; absent on historical summaries. Never grants a pass. */
  readonly deniedCount?: number;
  /**
   * Steps that never ran to a verdict (denied, cancelled or resource-exceeded), included in
   * failedCount; absent on historical summaries. Only failed and timed-out steps are a check that
   * ran and did not pass (#4491).
   */
  readonly notRunCount?: number;
  readonly skippedCount: number;
  /** Actual VerificationReport duration, in milliseconds. */
  readonly durationMs: number;
  /**
   * A package script definition associated with the check differed at settlement from the run's
   * initial definition. Absent when the comparison found no change or was inconclusive.
   */
  readonly scriptChanged?: true;
}

/** Native OpenCode physical attempt (initial attempt is 1), never the gateway retry counter. */
export interface CodingWorkbenchNativeRetry {
  readonly attempt: number;
  /** Canonical UTC millisecond instant copied from the native retry schedule. */
  readonly scheduledAt: string;
}

/** Closed, body-free native retry facts shared by history, runtime events and SSE. */
export function isCodingWorkbenchNativeRetry(value: unknown): value is CodingWorkbenchNativeRetry {
  if (!nativeRetryDataRecord(value)) return false;
  const facts = value;
  if (!Number.isSafeInteger(facts.attempt) || Number(facts.attempt) < 1) return false;
  const at = facts.scheduledAt;
  if (typeof at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(at))
    return false;
  const millis = Date.parse(at);
  return Number.isFinite(millis) && new Date(millis).toISOString() === at;
}

// The existing ownDataRecord convention: inspect descriptors before reading untrusted fields.
function nativeRetryDataRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return false;
  const fields = Object.getOwnPropertyDescriptors(value);
  return (
    Reflect.ownKeys(fields).length === 2 &&
    Object.hasOwn(fields, "attempt") &&
    Object.hasOwn(fields, "scheduledAt") &&
    Object.values(fields).every((field) => "value" in field && field.enumerable === true)
  );
}

interface CodingWorkbenchProjectAgentFacts {
  /** Required only on native-project-agents-refused: what this run does not offer of the project. */
  readonly refusedProjectAgents?: readonly CodingWorkbenchRefusedProjectAgent[] | undefined;
  /**
   * Required only on native-agent-models-refused: the run's agents that ask for a model the Model
   * Gateway does not serve, each with the model it runs on instead. May be empty.
   */
  readonly replacedAgentModels?: readonly CodingWorkbenchReplacedAgentModel[] | undefined;
}

export interface CodingWorkbenchRuntimeEvent extends CodingWorkbenchProjectAgentFacts {
  readonly schemaVersion: typeof CODING_WORKBENCH_SCHEMA_VERSION;
  readonly eventId: string;
  readonly runId: string;
  readonly occurredAt: string;
  readonly kind: CodingWorkbenchRuntimeEventKind;
  /** Required only on native-retry-changed; null is the native history's explicit clear. */
  readonly nativeRetry?: CodingWorkbenchNativeRetry | null | undefined;
  /**
   * Required only on native-subagents-changed: how many of the run's subagent sessions work while
   * the run's own session is idle (U-52). A count, never a name or text; 0 clears.
   */
  readonly activeSubagentCount?: number | undefined;
  /**
   * Required only on native-mcp-starting-changed: how many of the MCP servers selected for the run
   * are still starting while Keiko holds the run's first prompt for their tools (owner decision
   * 2026-12-12, slow MCP servers). A count, never a server name; 0 clears.
   */
  readonly startingMcpServerCount?: number | undefined;
  /**
   * Required only on native-agent-models-refused (U-53): how many per-agent model settings of the
   * configuration name an agent this run does not have. A count, never a name.
   */
  readonly refusedAgentModelCount?: number | undefined;
  readonly runtimeSource?: CodingWorkbenchRuntimeSource | undefined;
  readonly modelSource?: CodingWorkbenchModelSource | undefined;
  readonly requestedMode?: CodingWorkbenchMode | undefined;
  readonly effectiveMode?: CodingWorkbenchMode | undefined;
  readonly health?: CodingWorkbenchRuntimeHealth | undefined;
  readonly taskRef?: string | undefined;
  readonly channel?: CodingWorkbenchObservationChannel | undefined;
  readonly sequence?: number | undefined;
  readonly byteCount?: number | undefined;
  readonly truncated?: boolean | undefined;
  readonly permissionRequest?: CodingWorkbenchPermissionRequest | undefined;
  readonly fileCount?: number | undefined;
  readonly addedLines?: number | undefined;
  readonly deletedLines?: number | undefined;
  readonly verificationKind?: string | undefined;
  readonly verificationStatus?: "passed" | "failed" | "partial" | undefined;
  readonly passedCount?: number | undefined;
  readonly failedCount?: number | undefined;
  readonly skippedCount?: number | undefined;
  readonly failureLocationCount?: number | undefined;
  readonly failureLocationsTruncated?: boolean | undefined;
  readonly verificationTargetDigest?: string | undefined;
  /** Server-owned edit revision captured at the verifier admission; absent means unavailable. */
  readonly verificationEditRevision?: number | undefined;
  /** Absent on older events; never infer counts or timing from tool text. */
  readonly verificationSummary?: CodingWorkbenchVerificationSummary | undefined;
  readonly artifactKind?: string | undefined;
  readonly artifactLabel?: string | undefined;
  readonly artifactDigest?: string | undefined;
  readonly artifactBytes?: number | undefined;
  // #2387 auxiliary-capability events (research-performed / skill-invoked / child-run-*). Content
  // free: the normalized outcome, the approved skill id and how it was invoked, and the one-layer
  // child run id plus its explicit result count — never queries, pages, skill bodies, or scratch.
  readonly auxiliaryOutcome?: CodingWorkbenchAuxiliaryStatus | undefined;
  // #2637: the trust classification of the page text a completed research fetch handed to the
  // model. `untrusted` is the ONLY admissible value and an accepted `research-performed` event MUST
  // declare it, so a research read can never reach the timeline claiming to be anything else. It is
  // a constant marker, not content: it names the channel, never a byte of the page.
  readonly contentTrust?: CodingWorkbenchContentTrust | undefined;
  readonly skillId?: string | undefined;
  readonly skillInvocation?: "explicit" | "implicit" | undefined;
  readonly childRunId?: string | undefined;
  readonly childResultCount?: number | undefined;
  // `operator-decision` events only. Absent `auxiliaryOutcome` means the decision is OPEN and the
  // tool is waiting in place; a present one means it settled (`accepted` = the human decided in
  // favour, and the waiting tool proceeds).
  readonly operatorDecision?: CodingWorkbenchEventDecision | undefined;
  readonly failureCode?: string | undefined;
  readonly failureSummary?: string | undefined;
  readonly retryable?: boolean | undefined;
}

export interface CodingWorkbenchValidationOk<T> {
  readonly ok: true;
  readonly value: T;
}

export interface CodingWorkbenchValidationFail {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type CodingWorkbenchValidationResult<T> =
  CodingWorkbenchValidationOk<T> | CodingWorkbenchValidationFail;

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

export function isCodingWorkbenchMode(value: unknown): value is CodingWorkbenchMode {
  return isOneOf(value, CODING_WORKBENCH_MODES);
}

export function isCodingWorkbenchRuntimeSource(
  value: unknown,
): value is CodingWorkbenchRuntimeSource {
  return isOneOf(value, CODING_WORKBENCH_RUNTIME_SOURCES);
}

export function isCodingWorkbenchModelSource(value: unknown): value is CodingWorkbenchModelSource {
  return isOneOf(value, CODING_WORKBENCH_MODEL_SOURCES);
}

export function resolveEffectiveCodingWorkbenchMode(
  requestedMode: unknown,
  deploymentCeiling: unknown,
): CodingWorkbenchMode {
  const requested = isCodingWorkbenchMode(requestedMode) ? requestedMode : "governed-assist";
  const ceiling = isCodingWorkbenchMode(deploymentCeiling) ? deploymentCeiling : "governed-assist";
  return CODING_WORKBENCH_MODE_ORDER[requested] <= CODING_WORKBENCH_MODE_ORDER[ceiling]
    ? requested
    : ceiling;
}

/**
 * Total order over the three authority postures: negative when `left` grants strictly less
 * authority than `right`, zero when equal, positive when more. The single source of truth for
 * "widening" decisions on the server so Code cannot fork the ordering locally.
 */
export function compareCodingWorkbenchModeAuthority(
  left: CodingWorkbenchMode,
  right: CodingWorkbenchMode,
): number {
  return CODING_WORKBENCH_MODE_ORDER[left] - CODING_WORKBENCH_MODE_ORDER[right];
}

/** True when moving from `from` to `to` grants strictly more authority (a widening change). */
export function isCodingWorkbenchModeWidening(
  from: CodingWorkbenchMode,
  to: CodingWorkbenchMode,
): boolean {
  return compareCodingWorkbenchModeAuthority(to, from) > 0;
}

export function codingWorkbenchPolicyEffectFor(
  mode: CodingWorkbenchMode,
  resourceScope: CodingWorkbenchPolicyResourceScope,
  risk: CodingWorkbenchApprovalRisk,
): CodingWorkbenchPolicyEffect {
  return CODING_WORKBENCH_MODE_POLICIES[mode].effects[resourceScope][risk];
}

export type CodingWorkbenchCodeTaskDeliveryAction = "commit" | "push" | "pull-request" | "merge";

/**
 * Scoped policy for an accepted Code task's proposal-bound delivery execute. The general
 * `delivery` matrix remains approval-required because it also covers merge and repository facades
 * that do not carry the Code task's live mutation guard.
 */
export function codingWorkbenchCodeTaskDeliveryEffectFor(
  mode: CodingWorkbenchMode,
  action: CodingWorkbenchCodeTaskDeliveryAction,
): CodingWorkbenchPolicyEffect {
  const general = codingWorkbenchPolicyEffectFor(mode, "delivery", "high");
  const scoped = codeTaskDeliveryActionIsScoped(action);
  if (!scoped && action !== "merge") return "denied";
  return mode === "autonomous-delivery" && scoped && general === "approval-required"
    ? "allowed"
    : general;
}

function codeTaskDeliveryActionIsScoped(action: string): boolean {
  return action === "commit" || action === "push" || action === "pull-request";
}

export function strictestCodingWorkbenchPolicyEffect(
  first: CodingWorkbenchPolicyEffect,
  ...rest: readonly CodingWorkbenchPolicyEffect[]
): CodingWorkbenchPolicyEffect {
  return rest.reduce(
    (strictest, candidate) =>
      CODING_WORKBENCH_POLICY_EFFECT_ORDER[candidate] >
      CODING_WORKBENCH_POLICY_EFFECT_ORDER[strictest]
        ? candidate
        : strictest,
    first,
  );
}

export function decideCodingWorkbenchActionForMode(
  mode: CodingWorkbenchMode,
  actionClass: CodingWorkbenchActionClass,
  _connectorScopes: readonly CodingWorkbenchConnectorScope[] = [],
): CodingWorkbenchActionPolicyDecision {
  const policy = CODING_WORKBENCH_MODE_POLICIES[mode];
  if (!policy.allowedActionClasses.includes(actionClass)) {
    return denyCodingWorkbenchAction(actionClass);
  }
  return { allowed: true };
}

export function isCodingWorkbenchActionAllowedForMode(
  mode: CodingWorkbenchMode,
  actionClass: CodingWorkbenchActionClass,
  connectorScopes: readonly CodingWorkbenchConnectorScope[] = [],
): boolean {
  return decideCodingWorkbenchActionForMode(mode, actionClass, connectorScopes).allowed;
}

const COMMAND_EXECUTION_ACTION_KINDS: ReadonlySet<CodingWorkbenchSupervisedActionKind> = new Set([
  "verification-command",
  "ci-observe",
  "connector-read",
  "git-fetch",
  "git-pull",
  "git-branch",
]);

export function permissionKindForSupervisedCodingAction(
  actionKind: CodingWorkbenchSupervisedActionKind,
): CodingWorkbenchPermissionRequestKind {
  if (actionKind === "file-edit" || actionKind === "git-stage" || actionKind === "git-unstage")
    return "workspace-write";
  // ci-observe and connector-read carry the same bounded, non-mutating, single-command risk as
  // verification-command (3941816393) -- unlike research they must NOT map to "network-egress":
  // that kind couples the Workbench prompt to the research destination review channel
  // (CodingWorkbenchWindow's ResearchDestination/evidenceBound gate), which has no reader for
  // these two actions and would leave Approve permanently unbound. They also must never map to
  // "connector-access": that permission kind is hard-denied at every mode by
  // unavailableRuntimeActionEvent (codingRuntimeManager.ts), which would make them unreachable.
  // git-branch (#3907, owner decision 2026-10-31) is one bounded local ref write on the same ask
  // lane, so its approval is not an edit review either.
  // git-fetch and git-pull (#3902 AC2) are the same single, fixed-argv Git command on the same ask
  // lane; their delivery-scope decision is the Git sync owner's (runBoundAuthority.ts), and
  // "delivery-substrate" here would be hard-denied by that same function before anyone could answer.
  if (COMMAND_EXECUTION_ACTION_KINDS.has(actionKind)) return "command-execution";
  if (actionKind === "research") return "network-egress";
  if (actionKind === "connector-write" || actionKind === "external-write") {
    return "connector-access";
  }
  return "delivery-substrate";
}

export function supervisedCodingActionRequiresApproval(
  actionKind: CodingWorkbenchSupervisedActionKind,
): boolean {
  return (
    actionKind !== "file-edit" &&
    actionKind !== "git-stage" &&
    actionKind !== "git-unstage" &&
    actionKind !== "verification-command"
  );
}

function denyCodingWorkbenchAction(
  actionClass: CodingWorkbenchActionClass,
): CodingWorkbenchActionPolicyDecision {
  return { allowed: false, reasonCode: CODING_WORKBENCH_ACTION_DENIAL_REASONS[actionClass] };
}
