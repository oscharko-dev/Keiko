import type { OpenCodeMcpAuthorizationRunPort } from "./opencodeNativeMcpAuthorization.js";
import type { CodingWorkbenchAgent } from "@oscharko-dev/keiko-contracts";
import type {
  CodingWorkbenchCommand,
  CodingWorkbenchCommandRequest,
  CodingWorkbenchPromptMentions,
  CodingWorkbenchPromptDelivery,
  CodingWorkbenchPromptReference,
  CodingWorkbenchRuntimeInboxAction,
  CodingWorkbenchRuntimeRevertAction,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import type { CodingRuntimeHost } from "./codingRuntimeControlPlane.js";
import type { CodingRuntimeMentionables } from "./opencodeCommands.js";
import type { RetainedSchedule } from "./opencodeRetainedSchedules.js";
import type { CodingRuntimeInboxItems, CodingRuntimeInboxResult } from "./codingRuntimeInbox.js";
import type {
  CodingRuntimeRevertResult,
  CodingRuntimeRevertState,
  CodingRuntimeStagedRevertOutcome,
  CodingRuntimeTurnOrigin,
} from "./codingRuntimeRevert.js";

export type CodingRuntimeTaskOutcome = "cancelled" | "failed" | "succeeded";

export type CodingRuntimeTaskDispatchResult =
  | { readonly ok: true; readonly completion: Promise<CodingRuntimeTaskOutcome> }
  | {
      readonly ok: false;
      /**
       * The closed cause when the refusal is the request's own and not a transport or authority
       * failure: the run's runtime cannot honour the requested primary agent (#3897), or the prompt
       * carries inputs it cannot take (a delivery its profile does not offer or no turn is running
       * for, a reference that is not a contained text file). Absent for every other refusal, which
       * keeps its existing answer.
       */
      readonly reason?: "agent-unsupported" | "inputs-refused" | "revert-unsettled" | undefined;
    };

/** The answer to a message delivered into the turn in flight: it starts no turn, so no completion. */
export type CodingRuntimeTaskDeliveryResult =
  { readonly ok: true } | { readonly ok: false; readonly reason?: "inputs-refused" | undefined };

export interface CodingRuntimeRunOperation {
  readonly runId: string;
  readonly requestId: string;
  readonly expectedRevision: number;
}

/**
 * A context composed at the native send boundary, with the receipt its adapter commits once the
 * runtime accepted the prompt that carried it (#4698 review): building the text is not delivering
 * it, and a deferred first turn builds it only after the dispatch was accepted.
 */
export interface CodingRuntimePresentedContext {
  readonly resolve: () => string | undefined;
  readonly presented: () => void;
  /**
   * The prompt built from `context` last may have been accepted, but no acknowledgement says so:
   * its receipt stays possible, never certain and never dropped (#4698 review).
   */
  readonly uncertain?: (() => void) | undefined;
}

/** Composed at the native send boundary when the context depends on a live setting. */
export type CodingRuntimeInitialContext =
  string | (() => string | undefined) | CodingRuntimePresentedContext;

export function resolveCodingRuntimeInitialContext(
  context: CodingRuntimeInitialContext | undefined,
): string | undefined {
  if (typeof context === "function") return context();
  return typeof context === "object" ? context.resolve() : context;
}

/** The runtime may hold the prompt built from `context` last; no acknowledgement says it does. */
export function uncertainCodingRuntimeInitialContext(
  context: CodingRuntimeInitialContext | undefined,
): void {
  if (typeof context === "object") context.uncertain?.();
}

/** The runtime accepted the prompt built from `context` last: its receipt, if any, commits. */
export function presentCodingRuntimeInitialContext(
  context: CodingRuntimeInitialContext | undefined,
): void {
  if (typeof context === "object") context.presented();
}

export interface CodingRuntimeTaskDispatchRequest extends CodingRuntimeRunOperation {
  readonly taskIntent: string;
  /** Request-scoped diagnostic join; never persisted or forwarded to the model. */
  readonly correlationId?: string | undefined;
  /** Transient server-owned context; never user intent, persistence or skill authorization. */
  readonly initialContext?: CodingRuntimeInitialContext | undefined;
  /**
   * The primary agent the turn runs under. Absent keeps the run's current agent (the default
   * `build` for a run that never named one), exactly as before.
   */
  readonly agent?: CodingWorkbenchAgent | undefined;
  /**
   * Set only on a replacement of a paused task (#4698 review): called once the predecessor's turn
   * is terminal and before the successor is submitted, so every call that entered the run's pause
   * gate until then is the predecessor's and is ended there.
   */
  readonly predecessorSettled?: (() => void) | undefined;
  /**
   * Set only on a delivery (`CodingRuntimeTaskDispatcher.deliver`): the message joins the turn in
   * flight as `steer` or `queue` and starts none, so a dispatch or replacement never carries it.
   */
  readonly delivery?: CodingWorkbenchPromptDelivery | undefined;
  /** Workspace files the prompt references, relative to the run's workspace root (ADR-0137 D10). */
  readonly references?: readonly CodingWorkbenchPromptReference[] | undefined;
  /**
   * Runs the turn as one of the runtime's slash commands, `taskIntent` being the text after it.
   * Only a dispatch or a replacement carries it; the dispatcher confirms the run's runtime lists
   * the name before anything is reserved.
   */
  readonly command?: CodingWorkbenchCommandRequest | undefined;
  /**
   * The runtime's subagents and skills the prompt mentions (S15, #3906). The dispatcher confirms the
   * run's runtime lists every one before anything is reserved.
   */
  readonly mentions?: CodingWorkbenchPromptMentions | undefined;
  /**
   * Set only by the orchestrator's automatic verification continuation: Keiko starts the turn to
   * continue the human's accepted request, so an undo of the newest turn reaches back to that
   * request instead of stopping at the continuation (#3904 AC3). Absent is an operator's turn.
   */
  readonly origin?: CodingRuntimeTurnOrigin | undefined;
}

/** One undo or restore of the run's newest turn, admitted like any other operator operation. */
export interface CodingRuntimeRevertRequest extends CodingRuntimeRunOperation {
  readonly action: CodingWorkbenchRuntimeRevertAction;
  readonly includePaths?: readonly string[] | undefined;
  /** Request-scoped diagnostic join; never persisted or forwarded to the model. */
  readonly correlationId?: string | undefined;
}

/** One withdrawal or promotion of a pending message, admitted like any other operator operation. */
export interface CodingRuntimeInboxActionRequest extends CodingRuntimeRunOperation {
  readonly action: CodingWorkbenchRuntimeInboxAction;
  /** The runtime's id of the pending message; the run port proves it is the operator's own. */
  readonly itemId: string;
  /** Request-scoped diagnostic join; never persisted or forwarded to the model. */
  readonly correlationId?: string | undefined;
}

export interface CodingRuntimeTaskDispatcher {
  readonly dispatch: (
    request: CodingRuntimeTaskDispatchRequest,
  ) => Promise<CodingRuntimeTaskDispatchResult>;
  /** Replaces one operator-paused turn after interrupting it at the native adapter boundary. */
  readonly replace?:
    | ((request: CodingRuntimeTaskDispatchRequest) => Promise<CodingRuntimeTaskDispatchResult>)
    | undefined;
  readonly abort: (request: CodingRuntimeRunOperation) => Promise<boolean>;
  /**
   * Delivers a `steer` or `queue` message into the turn that is running. It is admitted like any
   * other delegation (live authority, one revision, a single-use request id) but starts, replaces
   * and settles no turn. Absent for a runtime that cannot take one, which then refuses it as the
   * request's own fault. Never rejects.
   */
  readonly deliver?:
    | ((request: CodingRuntimeTaskDispatchRequest) => Promise<CodingRuntimeTaskDeliveryResult>)
    | undefined;
  /**
   * The slash commands the run's runtime lists right now, or `undefined` when the run offers none.
   * Never rejects; the run port records one body-free line for each listing.
   */
  readonly commands?:
    | ((
        runId: string,
        correlationId?: string,
      ) => Promise<readonly CodingWorkbenchCommand[] | undefined>)
    | undefined;
  /**
   * The subagents and skills the run's runtime lists right now (S15, #3906), or `undefined` when the
   * run offers none. Never rejects; the run port records one body-free line for each listing.
   */
  readonly mentions?:
    | ((runId: string, correlationId?: string) => Promise<CodingRuntimeMentionables | undefined>)
    | undefined;
  /**
   * A live run's admitted MCP status and native OAuth authorization (#3903 AC3). Each call names
   * its run; a run without the capability answers `undefined` or `unavailable`. Never rejects.
   */
  readonly mcpAuthorization?: OpenCodeMcpAuthorizationRunPort | undefined;
  /**
   * Undoes the run's newest turn or restores an undo (B3, S04). Absent for a runtime without
   * snapshots, which then refuses the operation as the request's own fault. Never rejects.
   */
  readonly revert?:
    ((request: CodingRuntimeRevertRequest) => Promise<CodingRuntimeRevertResult>) | undefined;
  /**
   * The counts the Workbench shows beside the undo control; absent when no undo is available.
   * `ended` says whether the run is ending or gone: a read that fails then was overtaken by that end
   * and is no failure.
   */
  readonly revertState?:
    | ((runId: string, ended?: () => boolean) => Promise<CodingRuntimeRevertState | undefined>)
    | undefined;
  /**
   * Commits an undo left staged in a held run when its post-completion undo window closes (#3904
   * AC3); `none` when nothing is staged. Never rejects.
   */
  readonly commitRevert?:
    ((runId: string) => Promise<CodingRuntimeStagedRevertOutcome>) | undefined;
  /**
   * The schedules in the run's live database while the run holds its task's session, running or
   * held for undo; `undefined` when the run offers none or is gone. Throws when the database
   * cannot be read.
   */
  readonly schedules?: ((runId: string) => readonly RetainedSchedule[] | undefined) | undefined;
  /**
   * The messages the operator sent into the running turn that the runtime has not handed to the
   * model yet, or `undefined` when the run offers none (S07). Never rejects; the run port records
   * one body-free line for each listing.
   */
  readonly inbox?:
    | ((runId: string, correlationId?: string) => Promise<CodingRuntimeInboxItems | undefined>)
    | undefined;
  /**
   * Withdraws or promotes one pending message. Admitted like a revert: the live authority is
   * revalidated, the revision is consumed once and the request id is single-use. Absent for a
   * runtime that takes no delivery, which then refuses it as the request's own fault. Never rejects.
   */
  readonly inboxAction?:
    ((request: CodingRuntimeInboxActionRequest) => Promise<CodingRuntimeInboxResult>) | undefined;
}

export interface QualifiedProductionCodingRuntime extends Omit<
  CodingRuntimeHost,
  "launchResolver"
> {
  readonly mintLaunch: CodingRuntimeHost["launchResolver"];
  readonly taskDispatcher: CodingRuntimeTaskDispatcher;
}

export interface ProductionCodingRuntimeResolver {
  /** Returns a qualified server-owned runtime composition or no capability. */
  readonly resolve: () => QualifiedProductionCodingRuntime | undefined;
}

export interface ProductionCodingRuntimeHost extends CodingRuntimeHost {
  readonly taskDispatcher: CodingRuntimeTaskDispatcher;
}

/** A missing, throwing, or unqualified production resolver never creates a runtime host. */
export function createProductionCodingRuntimeHost(
  resolver?: ProductionCodingRuntimeResolver,
): ProductionCodingRuntimeHost | undefined {
  if (resolver === undefined) return undefined;
  let runtime: QualifiedProductionCodingRuntime | undefined;
  try {
    runtime = resolver.resolve();
  } catch {
    return undefined;
  }
  if (runtime === undefined) return undefined;
  return {
    createManager: runtime.createManager,
    launchResolver: runtime.mintLaunch,
    approvalAuthority: runtime.approvalAuthority,
    taskDispatcher: runtime.taskDispatcher,
    cancellationRegistry: runtime.cancellationRegistry,
    ...runtimeInteractionPorts(runtime),
    ...optionalRuntimeCapabilities(runtime),
  };
}

function runtimeInteractionPorts(
  runtime: QualifiedProductionCodingRuntime,
): Pick<ProductionCodingRuntimeHost, "permissionPort" | "questionPort"> {
  return {
    ...(runtime.questionPort ? { questionPort: runtime.questionPort } : {}),
    ...(runtime.permissionPort ? { permissionPort: runtime.permissionPort } : {}),
  };
}

// Every one of these is an OPTIONAL pass-through: present on `QualifiedProductionCodingRuntime`
// only when the resolver supplied it, forwarded onto `ProductionCodingRuntimeHost` unchanged. A
// per-field ternary here would grow `createProductionCodingRuntimeHost`'s cyclomatic complexity by
// one per capability (AGENTS.md §6's complexity <=10 ceiling), so the ONE decision — "was it
// supplied?" — is a single loop over the closed key list instead of N branches.
const OPTIONAL_RUNTIME_CAPABILITY_KEYS = [
  "safeActivityProjection",
  "scopeSafeActivityProjection",
  "researchGrants",
  "approvedSkills",
  "pendingResearchApprovals",
  "runtimeCapabilityAuthenticator",
  "gitDeliveryAuthority",
  "gitDeliveryDescriptionAuthority",
  "mintDescriptionAuthority",
  "attachVerifiedHeadNotifier",
  "attachEditOutcomeObserver",
  "attachRepositorySemanticSearch",
  "openCodeGatewayReadinessRegistry",
  "toolFacadeBridge",
  "contextUsage",
  "secureWorkspaceTextRead",
  "runEffort",
  "envelopeDurationExhausted",
  "taskHasShellTool",
  "runShellWithheld",
  "toolBudgetExhausted",
  "sweepOrphanedRunState",
  "confirmRunProtection",
] as const;

type OptionalRuntimeCapabilities = Pick<
  ProductionCodingRuntimeHost,
  (typeof OPTIONAL_RUNTIME_CAPABILITY_KEYS)[number]
>;

function optionalRuntimeCapabilities(
  runtime: QualifiedProductionCodingRuntime,
): OptionalRuntimeCapabilities {
  const capabilities: Partial<OptionalRuntimeCapabilities> = {};
  for (const key of OPTIONAL_RUNTIME_CAPABILITY_KEYS) {
    const value = runtime[key];
    if (value !== undefined) Object.assign(capabilities, { [key]: value });
  }
  return capabilities;
}
