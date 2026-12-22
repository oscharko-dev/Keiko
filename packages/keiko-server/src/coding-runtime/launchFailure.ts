import { isSessionReadFailureCode } from "./opencodeReadinessFailure.js";

// Typed launch rejections for the coding-runtime start path (KEIKO-0150, issue #2901).
//
// `CodingRuntimeLaunchResolver.resolve` returns launch material and has no failure arm, so a
// backend that refuses a request can only signal it by throwing. Before this module every such
// refusal was a bare `Error` carrying a hand-written message — `"opencode-backend-profile-mismatch"`,
// `"runtime-start-unconfirmed"`, a mint reason string — and the orchestrator caught all of them in
// one `catch {}` and reported the single generic `authority-resolution-failed`. A request rejected
// because its runtime profile does not match the adapter was therefore indistinguishable from one
// rejected because approval was missing, and the failure code the runtime manager already defines
// for that case (`adapter-profile-mismatch`) never reached the caller.
//
// This carries the structured code along with the throw so the classifier below can map it to the
// wire-facing failure code instead of collapsing it. Failures stay observable; nothing is swallowed.

import type {
  CodingWorkbenchAgent,
  CodingWorkbenchModelRefusalReason,
  CodingWorkbenchRuntimeFailureCode,
  CodingWorkbenchRuntimeStartFailureCode,
} from "@oscharko-dev/keiko-contracts";
import type { CodingJiraPodRefusal } from "./codingJiraPodBinding.js";
import type { CodingRuntimeFailureCode } from "./codingRuntimeManager.js";
import { isSupervisorRefusalFailureCode } from "./supervisorRefusal.js";
import { isNativeRuntimeResourceLimitReason } from "./runtimeProcessSupervisor.js";

/** A launch refused by a runtime backend, carrying the manager's structured failure code. */
export class CodingRuntimeLaunchRejectedError extends Error {
  public readonly failureCode: CodingRuntimeFailureCode;
  public readonly retryable: boolean;
  /**
   * #3565: the closed sub-reason behind the code (a sidecar unavailable reason, a preparation
   * state), so the diagnostic names WHICH check refused the start. A machine token only; anything
   * else is dropped rather than carried into an operator-visible string.
   */
  public readonly reason: string | undefined;

  public constructor(failureCode: CodingRuntimeFailureCode, retryable = false, reason?: string) {
    const closedReason =
      reason !== undefined && LAUNCH_REASON_TOKEN.test(reason) ? reason : undefined;
    // The message is the code (and the closed reason) itself: this class is diagnosed by
    // `failureCode`, and a free-text message would be one more place a runtime detail could leak
    // into an operator-visible string.
    super(closedReason === undefined ? failureCode : `${failureCode}:${closedReason}`);
    this.name = "CodingRuntimeLaunchRejectedError";
    this.failureCode = failureCode;
    this.retryable = retryable;
    this.reason = closedReason;
  }
}

const LAUNCH_REASON_TOKEN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export type CodingRuntimeLaunchResolutionFailureReason =
  | "codex-model-and-reasoning-unsupported"
  | "codex-model-selection-unsupported"
  | "codex-reasoning-effort-unsupported"
  | "managed-model-and-reasoning-unqualified"
  | "managed-model-unqualified"
  | "managed-reasoning-effort-unqualified";

/** A model/runtime selection rejected before runtime launch, carrying only a closed reason. */
export class CodingRuntimeLaunchResolutionError extends Error {
  public readonly reason: CodingRuntimeLaunchResolutionFailureReason;

  public constructor(reason: CodingRuntimeLaunchResolutionFailureReason) {
    super(reason);
    this.name = "CodingRuntimeLaunchResolutionError";
    this.reason = reason;
  }
}

/**
 * A start that names a primary agent the selected runtime cannot honour (#3897): `plan` is
 * OpenCode's own read-only agent and exists only on the native service, never on the governed
 * mapped profiles or the Codex adapter. Refusing is the only truthful answer: running the request
 * as `build` would hand a read-only request an agent that can edit. Carries the closed agent id
 * and nothing else.
 */
export class CodingRuntimeAgentUnsupportedError extends Error {
  public readonly agent: CodingWorkbenchAgent;

  public constructor(agent: CodingWorkbenchAgent) {
    super("agent-unsupported");
    this.name = "CodingRuntimeAgentUnsupportedError";
    this.agent = agent;
  }
}

/**
 * A start whose first prompt carries inputs the selected runtime cannot take (ADR-0137 D10): files
 * referenced with `@`, or a slash command, exist on the native service only. The mapped profiles
 * and the Codex adapter have neither, and starting the run without them would answer another
 * request than the one the operator wrote. Carries no name, path or text.
 */
export class CodingRuntimeInputsUnsupportedError extends Error {
  public constructor() {
    super("inputs-unsupported");
    this.name = "CodingRuntimeInputsUnsupportedError";
  }
}

/**
 * A start that names a Jira Pod the run cannot use (owner decision 2026-10-30): the Pod is not the
 * caller's own, is not ready, changed since the human chose it, or this runtime cannot offer Jira
 * tools. Refused before the confirmation is consumed, so the human's confirmation stays valid for
 * the corrected request. Carries the closed reason and nothing else: no Pod id, name or URL.
 */
export class CodingRuntimeJiraPodRefusedError extends Error {
  public readonly reason: CodingJiraPodRefusal;

  public constructor(reason: CodingJiraPodRefusal) {
    super(`jira-pod:${reason}`);
    this.name = "CodingRuntimeJiraPodRefusedError";
    this.reason = reason;
  }
}

export class CodingRuntimeKnowledgePodRefusedError extends Error {
  public constructor(readonly reason: "unavailable" | "unsupported-runtime") {
    super(`knowledge-pod:${reason}`);
    this.name = "CodingRuntimeKnowledgePodRefusedError";
  }
}

/**
 * A configured MCP server the run selected has the name of a server Keiko adds itself (a Pod or
 * memory recall). Both cannot be one name in the runtime's tool namespace, and the person's server
 * must never disappear behind Keiko's: the start is refused with this closed cause.
 */
export class CodingRuntimeMcpServerNameReservedError extends Error {
  public constructor() {
    super("mcp-server-name-reserved");
    this.name = "CodingRuntimeMcpServerNameReservedError";
  }
}

/**
 * A configured MCP server selected by name cannot be admitted. The qualified runtime either has
 * no configured MCP surface or cannot serve that particular server.
 */
export class CodingRuntimeMcpServerUnavailableError extends Error {
  public constructor(
    readonly reason:
      "mcp-server-unavailable" | "mcp-runtime-unsupported" = "mcp-server-unavailable",
  ) {
    super(reason);
    this.name = "CodingRuntimeMcpServerUnavailableError";
  }
}

/**
 * A Retry whose interrupted run cannot be continued with what it was admitted with, and which no
 * restore can mend (#4698 review): its Jira Pod credential identity or a configured MCP server's
 * definition changed since, or the run recorded no identity to compare. A Retry states no
 * selection, so only a new task, whose ordinary start asks for fresh consent, helps.
 */
export class CodingRuntimeRetryBindingChangedError extends Error {
  public constructor() {
    super("retry-binding-changed");
    this.name = "CodingRuntimeRetryBindingChangedError";
  }
}

export class CodingRuntimeGitHubPodRefusedError extends Error {
  public constructor(readonly reason: "unavailable" | "unsupported-runtime") {
    super(`github-pod:${reason}`);
    this.name = "CodingRuntimeGitHubPodRefusedError";
  }
}

/**
 * The closed diagnostic reason of a launch rejection: the structured code, suffixed with its closed
 * sub-reason when the rejection carries one, or the model-selection reason. Never free text.
 */
export function launchRejectionDiagnosticReason(error: unknown): string | undefined {
  if (error instanceof CodingRuntimeLaunchRejectedError) {
    return error.reason === undefined ? error.failureCode : `${error.failureCode}:${error.reason}`;
  }
  if (error instanceof CodingRuntimeLaunchResolutionError) return error.reason;
  if (error instanceof CodingRuntimeJiraPodRefusedError) return `jira-pod:${error.reason}`;
  if (error instanceof CodingRuntimeGitHubPodRefusedError) return `github-pod:${error.reason}`;
  if (error instanceof CodingRuntimeKnowledgePodRefusedError)
    return `knowledge-pod:${error.reason}`;
  if (error instanceof CodingRuntimeMcpServerUnavailableError) return error.reason;
  return CLOSED_LAUNCH_REJECTIONS.find(([kind]) => error instanceof kind)?.[1];
}

// Launch rejections whose closed diagnostic reason is fixed by their kind alone.
const CLOSED_LAUNCH_REJECTIONS: readonly (readonly [
  abstract new (...args: never[]) => Error,
  string,
])[] = [
  [CodingRuntimeAgentUnsupportedError, "agent-unsupported"],
  [CodingRuntimeInputsUnsupportedError, "inputs-unsupported"],
  [CodingRuntimeMcpServerNameReservedError, "mcp-server-name-reserved"],
  [CodingRuntimeRetryBindingChangedError, "retry-binding-changed"],
];

// A backend rejects on runtimeSource/modelSource, which is precisely what `source-drift` already
// names everywhere else in this contract (see agentAuthorityRegistry's drift classification) — so
// the mismatch reuses that code rather than widening the wire union.
//
// #3565 Observation 17: the launch path threw bare Errors for a model the gateway does not admit,
// a repository path that is not canonical, a repository whose identity could not be read, and a
// missing runtime host — every one reached the customer as `authority-resolution-failed` (403)
// with no cause in the log. Each now carries its own code and maps to a wire code the Workbench
// can explain.
const LAUNCH_FAILURE_CODES: ReadonlyMap<
  CodingRuntimeFailureCode,
  CodingWorkbenchRuntimeStartFailureCode
> = new Map([
  ["adapter-profile-mismatch", "source-drift"],
  ["host-unavailable", "runtime-unavailable"],
  ["model-unavailable", "model-unavailable"],
  ["repository-unavailable", "workspace-unqualified"],
  ["workspace-unqualified", "workspace-unqualified"],
  ["workspace-location-unsupported", "workspace-location-unsupported"],
  ["workspace-volume-unsupported", "workspace-volume-unsupported"],
]);

/**
 * The two model refusals the Workbench names with a sentence of their own (#3603): the chosen
 * model's window cannot hold a coding run's prompt, or the verification that could raise the
 * window is still running. Every other model refusal keeps the generic model-unavailable sentence.
 */
export function launchModelRefusalReason(
  error: unknown,
): CodingWorkbenchModelRefusalReason | undefined {
  if (!(error instanceof CodingRuntimeLaunchRejectedError)) return undefined;
  if (error.failureCode !== "model-unavailable") return undefined;
  return error.reason === "model-context-window-insufficient" ||
    error.reason === "model-verification-pending"
    ? error.reason
    : undefined;
}

/**
 * Maps a thrown launch rejection to the wire-facing failure code. Anything this module does not
 * recognize keeps the historical `authority-resolution-failed`: an unrecognized throw must not be
 * reported as a specific, wrong cause, and must never be reported as success.
 */
export function classifyLaunchRejection(error: unknown): CodingWorkbenchRuntimeStartFailureCode {
  // A request the runtime cannot honour is an invalid intent, not a missing authority.
  if (error instanceof CodingRuntimeAgentUnsupportedError) return "invalid-intent";
  if (error instanceof CodingRuntimeInputsUnsupportedError) return "invalid-intent";
  const pod = podRefusalCode(error);
  if (pod !== undefined) return pod;
  if (error instanceof CodingRuntimeMcpServerNameReservedError) return "mcp-server-name-reserved";
  if (error instanceof CodingRuntimeMcpServerUnavailableError) return error.reason;
  if (error instanceof CodingRuntimeRetryBindingChangedError) return "retry-binding-changed";
  if (!(error instanceof CodingRuntimeLaunchRejectedError)) return "authority-resolution-failed";
  return LAUNCH_FAILURE_CODES.get(error.failureCode) ?? "authority-resolution-failed";
}

/**
 * A selected Pod that blocked the start names its own cause, so the Workbench points at the Pod
 * (#4698): a Workbench keeps a chosen Pod chosen while its list cannot say otherwise. A runtime that
 * cannot serve Pods at all says so in one closed reason for every Pod kind; readiness (`podTools`)
 * keeps the Workbench from offering them there (#4698 review).
 */
function podRefusalCode(error: unknown): CodingWorkbenchRuntimeStartFailureCode | undefined {
  if (
    error instanceof CodingRuntimeJiraPodRefusedError ||
    error instanceof CodingRuntimeGitHubPodRefusedError ||
    error instanceof CodingRuntimeKnowledgePodRefusedError
  ) {
    if (error.reason === "unsupported-runtime") return "pod-runtime-unsupported";
  }
  if (error instanceof CodingRuntimeJiraPodRefusedError) return "jira-pod-unavailable";
  if (error instanceof CodingRuntimeGitHubPodRefusedError) return "github-pod-unavailable";
  if (error instanceof CodingRuntimeKnowledgePodRefusedError) return "knowledge-pod-unavailable";
  return undefined;
}

/**
 * The settled failure code of a run whose managed runtime refused to start. A workspace the person
 * can replace (it contains Keiko's own runtime) keeps its name so the Workbench can say what to
 * change (#4335); every other refusal stays the internal `runtime-failed`.
 */
export function classifyManagerStartFailure(
  failureCode: CodingRuntimeFailureCode,
): CodingWorkbenchRuntimeFailureCode {
  if (failureCode === "workspace-unqualified" || isSessionReadFailureCode(failureCode))
    return failureCode;
  if (isNativeRuntimeResourceLimitReason(failureCode)) return failureCode;
  // #4774: Windows refused the confined runtime's first path lookup.
  if (failureCode === "runtime-path-lookup-denied") return failureCode;
  // #4068: a launch the Windows supervisor refused keeps the refusing step's name.
  return isSupervisorRefusalFailureCode(failureCode) ? failureCode : "runtime-failed";
}

/** The refused start a thrown launch rejection becomes: its wire code and any named model reason. */
export function refusedLaunch(error: unknown): {
  readonly ok: false;
  readonly failureCode: CodingWorkbenchRuntimeStartFailureCode;
  readonly modelRefusalReason?: CodingWorkbenchModelRefusalReason;
} {
  const modelRefusalReason = launchModelRefusalReason(error);
  return {
    ok: false,
    failureCode: classifyLaunchRejection(error),
    ...(modelRefusalReason === undefined ? {} : { modelRefusalReason }),
  };
}
