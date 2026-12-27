import { CODING_WORKBENCH_TOOL_CALL_ID_PATTERN } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { parseDraftToolRequest } from "./codingRuntimeDeliveryIpc.js";
import type { CodingToolReplacementChangeset } from "./codingToolReplacementEdits.js";
import type { VerifiedCommitBlockingPaths } from "../gitDelivery/verifiedCommitTypes.js";
import type { CodingRuntimeDeliveryResult } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-delivery";
import type { CodingRuntimeCiResult } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-ci";
import {
  isRuntimeGitBranchName,
  isRuntimeGitSyncOperation,
  parseRuntimeGitRequest,
  type RuntimeGitRequest,
  type RuntimeGitSyncOperation,
} from "./codingRuntimeGitIpc.js";
import { gitOperationRequirement } from "./gitOperationRequirements.js";
import {
  captureCodingRepositoryRequest,
  isValidCodingRepositoryGlob,
  type CodingRepositoryRequest,
  type CodingRepositoryResult,
} from "@oscharko-dev/keiko-contracts/runtime/coding-repository-search";
import { isUtf8 } from "node:buffer";
import { isValidScopePath } from "@oscharko-dev/keiko-contracts/connected-context";
import {
  WORKSPACE_PATH_DISCOVERY_LIMITS,
  WORKSPACE_PATH_DISCOVERY_MODES,
} from "@oscharko-dev/keiko-contracts/runtime/workspace";

import type {
  AuxiliaryCapabilityOutcomeV1,
  CodingWorkbenchRuntimeAuthorityEnvelope,
  EditorAgentChangeset,
  VerificationDependencyState,
  VerificationDependencySummary,
  VerificationFailureLocation,
  VerificationKind,
  VerifiedCommitResult,
  CodingRuntimeGitResult,
  SkillDiscoveryResultV1,
  WorkspacePathDiscoveryMode,
  WorkspacePathDiscoveryResult,
  WorkspacePathDiscoveryEntry,
} from "@oscharko-dev/keiko-contracts";
import { isCodeTaskSkillId } from "@oscharko-dev/keiko-contracts/runtime/code-task-auxiliary";
import {
  isContainedAgentPath,
  isEditorAgentChangeset,
} from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import { CHANGESET_EDIT_ARGUMENT_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { isDenied } from "@oscharko-dev/keiko-workspace";

/**
 * The bound of a tool RESPONSE. The runtime's model-visible `tool_output` cap is a different limit
 * (`OPENCODE_TOOL_OUTPUT_MAX_BYTES`): the two must not be conflated.
 */
export const CODING_TOOL_MAX_BODY_BYTES = 262_144;
/**
 * The bound of a tool REQUEST. The largest request is a governed changeset edit, so this is that
 * tool's argument ceiling (owner decision, 2026-10-28: file content is not refused at 64 KiB);
 * every other action's parser is exact-key and path-bounded, so the larger body admits nothing
 * more than the single edit shape.
 */
export const CODING_TOOL_MAX_REQUEST_BODY_BYTES = CHANGESET_EDIT_ARGUMENT_LIMITS.maxArgumentBytes;
export const CODING_TOOL_MAX_IN_FLIGHT = 8;
export const CODING_TOOL_MAX_READ_BYTES = 65_536;
/** Highest 1-based line a read window may start at; bounds the model-visible schema too. */
export const CODING_TOOL_READ_MAX_START_LINE = 1_000_000;
/** Largest read-window height; bounds the model-visible schema too. */
export const CODING_TOOL_READ_MAX_WINDOW_LINES = 5_000;
/** Largest model-visible repository-path discovery result. */
export const CODING_TOOL_DISCOVER_MAX_RESULTS = WORKSPACE_PATH_DISCOVERY_LIMITS.maxResults;
export const CODING_TOOL_VERIFICATION_FAILURE_MAX_LOCATIONS = 8;
export const CODING_TOOL_VERIFICATION_SUMMARY_MAX_CHARS = 1_024;
/**
 * The governed-delegate marker of a server-raised ask (a Git stage, commit, push or pull-request
 * proposal) the operator declined; the facade answers it as the human's decision (ADR-0124 D6).
 */
export const GOVERNED_ASK_DECLINED_REASON_CODE = "approval-denied";
/** The marker of a server-raised ask nobody decided in time; answered as the expired decision. */
export const GOVERNED_ASK_EXPIRED_REASON_CODE = "approval-expired";

export type CodingToolAction =
  | "read"
  | "discover"
  | "search"
  | "edit"
  | "command"
  | "verification"
  | "git"
  | "delivery"
  | "connector"
  | "egress"
  | "skill"
  | "skill-discover"
  | "child-agent";

// Every wire action, so a request the facade cannot parse can still be counted under the action it
// names (#3873). Checked for completeness by `satisfies`; read only as a Set, never as an object
// lookup, because the name arrives in untrusted runtime JSON (see `requestFromRecord`).
const CODING_TOOL_ACTION_NAMES = {
  read: true,
  discover: true,
  search: true,
  edit: true,
  command: true,
  verification: true,
  git: true,
  delivery: true,
  connector: true,
  egress: true,
  skill: true,
  "skill-discover": true,
  "child-agent": true,
} as const satisfies Readonly<Record<CodingToolAction, true>>;
const CODING_TOOL_ACTIONS: ReadonlySet<string> = new Set(Object.keys(CODING_TOOL_ACTION_NAMES));

export interface CodingToolRequestIdentity {
  readonly actionId: string;
  readonly idempotencyKey: string;
}

/**
 * The model's tool call id inside a request's `actionId` (`<sessionID>:<callID>`), the id of that
 * call's row in the safe activity feed; undefined when the action id names no well-formed call.
 */
// A tool without a call id carries its message id there instead, which matches no feed row: the id
// never names a wrong row, it names none.
export function codingToolCallIdFromActionId(actionId: string): string | undefined {
  const separator = actionId.indexOf(":");
  const callId = separator >= 0 ? actionId.slice(separator + 1) : "";
  return CODING_WORKBENCH_TOOL_CALL_ID_PATTERN.test(callId) ? callId : undefined;
}

export interface CodingToolApprovalProof {
  readonly approvalId: string;
  readonly approvalDigest: string;
}

/** Executed checks and optional commit eligibility are independent outcomes. */
export interface CodingToolVerificationResult {
  readonly status: "passed";
  readonly completed: readonly VerificationKind[];
  readonly commit?: CodingToolCommitProofResult;
}

/**
 * Why the raw worktree read behind a commit proof failed (#4491): closed, body-free, and shared by
 * the model answer and the activity log. The permanent causes cannot be cured by reading again.
 */
export const COMMIT_PROOF_UNAVAILABLE_CAUSES = [
  "unborn-head",
  "path-denied",
  "link-denied",
  "entry-unreadable",
  "snapshot-incomplete",
  "snapshot-drift",
  "read-cancelled",
  "read-timeout",
  "read-failed",
] as const;
export type CommitProofUnavailableCause = (typeof COMMIT_PROOF_UNAVAILABLE_CAUSES)[number];
export const COMMIT_PROOF_PERMANENT_CAUSES: readonly CommitProofUnavailableCause[] = [
  "unborn-head",
  "path-denied",
  "link-denied",
  "entry-unreadable",
  "snapshot-incomplete",
];

export type CodingToolCommitProofResult =
  | { readonly commitProof: "recorded" }
  /**
   * Full access only (#3907): the staged candidate may be committed while the untracked paths under
   * `blocking` stay outside it; the verification ran beside them and is recorded as not proving it.
   */
  | { readonly commitProof: "admitted"; readonly blocking: VerifiedCommitBlockingPaths }
  | {
      readonly commitProof: "unavailable";
      /** `buffers-dirty`: nothing is unstaged, but unsaved editor buffers keep the candidate from
       * equalling the working tree; staging cannot resolve that (#3612). */
      readonly reasonCode:
        | "candidate-not-staged"
        | "buffers-dirty"
        | "candidate-drift"
        | "proof-unavailable"
        /** Another check is still red on this state of the files; this pass does not answer it. */
        | "earlier-check-failed";
      readonly nextAction:
        | "stage-then-verify"
        | "save-then-verify"
        | "verify-again"
        | "resolve-then-verify"
        | "repair-then-verify";
      /**
       * For `proof-unavailable` after a failed worktree read: the closed cause. A permanent cause
       * answers `resolve-then-verify` (change the repository first), a transient one `verify-again`.
       */
      readonly cause?: CommitProofUnavailableCause | undefined;
      /**
       * For `candidate-not-staged`: the unstaged and untracked workspace-relative paths that keep
       * the proof from forming, bounded, with exact counts — what `stage-then-verify` has to stage
       * (Coding Workbench run 16, 2026-09-10). Model-facing only.
       */
      readonly blocking?: VerifiedCommitBlockingPaths | undefined;
    };

/** Bounded, model-only diagnostics for a verifier that executed and failed. */
export interface CodingToolVerificationFailure {
  readonly summary: string;
  readonly locations: readonly VerificationFailureLocation[];
  readonly truncated: boolean;
  /**
   * The redacted, bounded tail of the failed step's output (ADR-0126 D3): what the model needs to
   * repair a failure the location parser cannot read — a missing binary, a bundler error, npm's own
   * diagnostics. Model-facing only; the persisted report and the activity log never carry it.
   */
  readonly excerpt?: string | undefined;
  /** The dependency bootstrap's body-free summary when it, not a step, failed the run. */
  readonly dependencies?: VerificationDependencySummary | undefined;
}

/** Why a verification step did not run (F74): a closed reason the model can act on. */
export type VerificationNotRunReason =
  | "script-missing"
  | "dependencies-unavailable"
  | "native-shell-required"
  | "isolation-unavailable"
  | "denied"
  | "cancelled"
  | "skipped";

/**
 * The limit a verification step reached, in closed words (never a number or a path): the output
 * runaway ceiling, the memory ceiling or the wall-time limit. Forwarded to the model with the
 * resource-exceeded and timed-out outcomes so it never reads an opaque failure.
 */
export const VERIFICATION_RESOURCE_LIMIT_WORDS = [
  "output-limit",
  "memory-limit",
  "time-limit",
] as const;
export type VerificationResourceLimitWord = (typeof VERIFICATION_RESOURCE_LIMIT_WORDS)[number];

/** One step of a verification that never executed, and why (F74). Model-facing and body-free. */
export interface VerificationNotRunStep {
  readonly kind: VerificationKind;
  readonly reason: VerificationNotRunReason;
  /** A closed Windows preparation or supervisor explanation, checked again at projection. */
  readonly windowsIssue?: string;
}

/**
 * The one summary a failed dependency bootstrap carries: its closed state, never its free-text
 * detail, which rides in `dependencies.detail` under the contract's own bound. The producer and the
 * facade's admission both read it from here, so the two cannot drift apart again (#3452).
 */
export function dependencyBootstrapFailureSummary(state: VerificationDependencyState): string {
  return `dependency installation ${state}; no verification step ran`;
}

export type CodingToolActionRequest =
  | (CodingToolRequestIdentity & {
      readonly action: "read";
      readonly relativePath: string;
      /** Optional 1-based first line of the returned window (#2473 large-file reads). */
      readonly startLine?: number;
      /** Optional maximum number of lines in the returned window. */
      readonly maxLines?: number;
    })
  | (CodingToolRequestIdentity & {
      readonly action: "discover";
      readonly query: string;
      readonly maxResults: number;
      readonly mode?: WorkspacePathDiscoveryMode;
      readonly directory?: string;
    })
  | (CodingToolRequestIdentity & {
      readonly action: "search";
      readonly repositoryRequest: CodingRepositoryRequest;
    })
  | (CodingToolRequestIdentity & {
      readonly action: "edit";
      readonly changeset: EditorAgentChangeset | CodingToolReplacementChangeset;
    })
  | (CodingToolRequestIdentity & {
      readonly action: "command";
      readonly commandId: string;
      readonly approvalProof?: CodingToolApprovalProof | undefined;
    })
  | (CodingToolRequestIdentity & {
      readonly action: "verification";
      readonly verifierId: string;
      /** Required only for targeted-test; always a bounded workspace-relative path. */
      readonly targetPath?: string | undefined;
      /** Workspace-relative folder of the nested package to verify; absent for the root package. */
      readonly packageDir?: string | undefined;
      readonly approvalProof?: CodingToolApprovalProof | undefined;
    })
  | (CodingToolRequestIdentity & { readonly action: "git"; readonly operation: "read" })
  | (CodingToolRequestIdentity & { readonly action: "git"; readonly operation: "write" })
  | (CodingToolRequestIdentity & {
      readonly action: "git";
      readonly operation: "ci";
      /** #3388: bypasses the cached readiness snapshot for one fresh provider read. */
      readonly forceFresh?: boolean;
      /** 3941816393: redeems a Workbench-issued approval for a governed CI observation. */
      readonly approvalProof?: CodingToolApprovalProof | undefined;
    })
  | RuntimeGitRequest
  | (CodingToolRequestIdentity & {
      readonly action: "delivery";
      readonly intent: "commit" | "push" | "pull-request" | "merge";
      readonly phase?: "propose" | "execute" | "reconcile";
      readonly title?: string;
      readonly message?: string;
      readonly proposalId?: string;
      readonly approvalProof?: CodingToolApprovalProof | undefined;
    })
  | (CodingToolRequestIdentity & {
      readonly action: "connector";
      readonly scope: string;
      /** 3941816393: redeems a Workbench-issued approval for a governed connector read. */
      readonly approvalProof?: CodingToolApprovalProof | undefined;
    })
  | (CodingToolRequestIdentity & { readonly action: "egress"; readonly target: string })
  | (CodingToolRequestIdentity & { readonly action: "skill"; readonly skillId: string })
  | (CodingToolRequestIdentity & { readonly action: "skill-discover" })
  | (CodingToolRequestIdentity & {
      readonly action: "child-agent";
      readonly objective: string;
      readonly maxToolCalls: number;
    });

type RuntimeActionClass =
  CodingWorkbenchRuntimeAuthorityEnvelope["authority"]["actionClasses"][number];

const STATIC_REQUIRED_CLASSES: Readonly<
  Record<Exclude<CodingToolActionRequest["action"], "git">, readonly RuntimeActionClass[]>
> = {
  read: ["workspace-read"],
  discover: ["workspace-read"],
  search: ["workspace-read"],
  edit: ["workspace-write"],
  command: ["command-execution"],
  verification: ["verification"],
  delivery: ["delivery-substrate"],
  connector: ["connector-access", "network-egress"],
  egress: ["network-egress"],
  skill: ["workspace-read"],
  "skill-discover": ["workspace-read"],
  "child-agent": ["workspace-read"],
};

/** Exact authority effects required by one parsed coding-tool action. */
export function codingToolRequiredActionClasses(
  request: CodingToolActionRequest,
): readonly RuntimeActionClass[] {
  if (request.action !== "git") return Object.freeze([...STATIC_REQUIRED_CLASSES[request.action]]);
  if (request.operation === "ci")
    return Object.freeze(["workspace-read", "connector-access", "network-egress"]);
  // #3902 AC2: the Git sync owner's own requirement for the operation (gitOperationRequirements.ts).
  if (isRuntimeGitSyncOperation(request.operation))
    return Object.freeze([...gitOperationRequirement(request.operation).actionClasses]);
  // #3907: a task branch is the Git kernel's own branch-create (and its switch), a local ref write.
  if (request.operation === "branch")
    return Object.freeze([...gitOperationRequirement("branch-create").actionClasses]);
  const effect =
    request.operation === "write" ||
    request.operation === "stage" ||
    request.operation === "unstage"
      ? "workspace-write"
      : "workspace-read";
  return Object.freeze([effect]);
}

export type CodingToolResult =
  | {
      readonly status: "completed";
      readonly evidence: readonly CodingToolEvidence[];
      readonly verification: CodingToolVerificationResult;
      readonly windowsNotice?: string;
    }
  | {
      readonly status: "completed";
      readonly evidence: readonly CodingToolEvidence[];
      readonly ci: CodingRuntimeCiResult;
    }
  | {
      readonly status: "completed";
      readonly evidence: readonly CodingToolEvidence[];
      readonly draftDelivery: CodingRuntimeDeliveryResult;
      /** Fresh bound approval-store disposition; the recorded delivery receipt remains immutable. */
      readonly approvalDisposition?: "ready" | undefined;
    }
  | {
      readonly status: "completed";
      readonly evidence: readonly CodingToolEvidence[];
      readonly git: CodingRuntimeGitResult;
      /** The fixed recovery instruction for a stage proposal blocked at admission; absent otherwise. */
      readonly guidance?: string | undefined;
    }
  | {
      readonly status: "completed";
      readonly evidence: readonly CodingToolEvidence[];
      readonly verifiedCommit: VerifiedCommitResult;
      /** Fresh bound approval-store disposition; the recorded commit receipt remains immutable. */
      readonly approvalDisposition?: "ready" | undefined;
      /** The fixed recovery instruction for a commit blocked on a protected branch; absent otherwise. */
      readonly guidance?: string | undefined;
    }
  | {
      readonly status: "completed";
      readonly evidence: readonly CodingToolEvidence[];
      readonly search: CodingRepositoryResult;
    }
  | {
      readonly status: "completed";
      readonly evidence: readonly CodingToolEvidence[];
      /** #3417: the approved skills the model may invoke now, closed and body-free. */
      readonly skills: SkillDiscoveryResultV1;
    }
  | {
      readonly status: "completed";
      readonly evidence: readonly CodingToolEvidence[];
      readonly read: CodingToolReadResult | CodingToolEgressReadResult;
    }
  | { readonly status: "completed"; readonly evidence: readonly CodingToolEvidence[] }
  | {
      readonly status: "failed";
      readonly evidence: readonly CodingToolEvidence[];
      readonly reasonCode?: string | undefined;
      /** A refused edit's structural reason from the editor route (paths and line numbers, never
       * content), so the model can repair the patch instead of resending it. */
      readonly detail?: string | undefined;
      /** The fixed recovery instruction for a refused edit's reason code. */
      readonly guidance?: string | undefined;
      readonly verificationFailure?: CodingToolVerificationFailure | undefined;
      readonly windowsNotice?: string;
    }
  | {
      readonly status: "completed";
      readonly evidence: readonly CodingToolEvidence[];
      readonly auxiliary: AuxiliaryCapabilityOutcomeV1;
    }
  | {
      readonly status: "denied" | "invalid" | "cancelled" | "timeout" | "busy" | "observed";
      readonly evidence: readonly [];
      /** A governed ask the human declined, or nobody decided in time (ADR-0124 D6): the fixed
       * guidance tells the model how to go on without the step. */
      readonly guidance?: string | undefined;
    };

/** A research page read (#2387): digest and byte count cover exactly the returned bytes. */
export interface CodingToolEgressReadResult {
  readonly text: string;
  readonly byteCount: number;
  readonly digest: string;
}

/**
 * A repository read: `text` is the returned window — the whole file unless the request narrowed
 * it — while `digest` covers the WHOLE file so edit optimistic concurrency stays anchored (#2473).
 */
export interface CodingToolReadResult extends CodingToolEgressReadResult {
  /** Total number of lines in the whole file. */
  readonly totalLines: number;
  /** Discovery only: the actual selected item count, independent of serialized text lines. */
  readonly returnedPathCount?: number;
  /** Discovery-only canonical entries and coverage; model-facing, never Activity Log data. */
  readonly discovery?: CodingToolDiscoveryResult;
  /** 1-based first line after the window; absent when the window reached the end of the file. */
  readonly nextStartLine?: number;
}

export type CodingToolDiscoveryResult = Pick<
  WorkspacePathDiscoveryResult,
  "entries" | "matchedCount" | "coverageIncomplete" | "truncationReasons"
>;

/** One legacy discovery text projection; canonical entries disambiguate embedded newlines. */
export function codingToolDiscoveryText(entries: readonly WorkspacePathDiscoveryEntry[]): string {
  const paths = entries.map((entry) => entry.relativePath);
  return paths.length === 0 ? "" : `${paths.join("\n")}\n`;
}

export interface CodingToolEvidence {
  readonly kind: string;
  readonly code: string;
}

export function parseCodingToolRequest(
  body: string | Buffer,
  maxBodyBytes: number,
): CodingToolActionRequest | undefined {
  const decoded = decodeBody(body, maxBodyBytes);
  if (decoded === undefined) return undefined;
  const value = parseJson(decoded);
  return isRecord(value) ? requestFromRecord(value) : undefined;
}

/**
 * The closed action a request names even when it fails `parseCodingToolRequest`, so a refused call
 * is still counted under its action (#3873 run effort roll-up). Reads the `action` field alone and
 * never returns anything from the body but that closed name; `undefined` when it names none.
 */
export function declaredCodingToolAction(
  body: string | Buffer,
  maxBodyBytes: number,
): CodingToolAction | undefined {
  const decoded = decodeBody(body, maxBodyBytes);
  if (decoded === undefined) return undefined;
  const value = parseJson(decoded);
  if (!isRecord(value) || typeof value.action !== "string") return undefined;
  return isCodingToolAction(value.action) ? value.action : undefined;
}

/**
 * The call a request names even when it fails `parseCodingToolRequest`, so a refused call's row is
 * still settled. Held to the same bound as a parsed id.
 */
export function declaredCodingToolActionId(
  body: string | Buffer,
  maxBodyBytes: number,
): string | undefined {
  const decoded = decodeBody(body, maxBodyBytes);
  if (decoded === undefined) return undefined;
  const value = parseJson(decoded);
  return isRecord(value) && nonEmpty(value.actionId) ? value.actionId : undefined;
}

function isCodingToolAction(value: string): value is CodingToolAction {
  return CODING_TOOL_ACTIONS.has(value);
}

export function isPermissionObservation(body: string | Buffer, maxBodyBytes: number): boolean {
  const decoded = decodeBody(body, maxBodyBytes);
  if (decoded === undefined) return false;
  const value = parseJson(decoded);
  return (
    isRecord(value) &&
    hasExactKeys(value, ["action", "requestId"]) &&
    value.action === "permission-event" &&
    nonEmpty(value.requestId)
  );
}

function decodeBody(body: string | Buffer, maxBodyBytes: number): string | undefined {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  if (
    bytes.length > maxBodyBytes ||
    !isUtf8(bytes) ||
    (typeof body === "string" && bytes.toString("utf8") !== body)
  ) {
    return undefined;
  }
  return bytes.toString("utf8");
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

// Static dispatch on purpose. The `action` discriminator arrives in untrusted runtime JSON, so no
// form of table lookup is used to reach a callable: a plain object would resolve inherited keys
// such as "constructor" to a Function, and even a prototype-safe Map still calls a function chosen
// by attacker-controlled input. A switch names every reachable parser at compile time, and the
// `default` fails closed for anything else.
// One exhaustive case per wire action: the switch IS the parser table.
// eslint-disable-next-line complexity -- exhaustive static wire dispatch, see above
function requestFromRecord(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  switch (value.action) {
    case "read":
      return readRequest(value);
    case "discover":
      return discoverRequest(value);
    case "search":
      return searchRequest(value);
    case "edit":
      return editRequest(value);
    case "command":
      return approvableNamedRequest(value, "commandId", "command");
    case "verification":
      return verificationRequest(value);
    case "git":
      return gitRequest(value);
    case "delivery":
      return deliveryRequest(value);
    case "connector":
      return simpleNamedRequest(value, "scope", "connector");
    case "egress":
      return simpleNamedRequest(value, "target", "egress");
    case "skill":
      return skillRequest(value);
    case "skill-discover":
      return skillDiscoverRequest(value);
    case "child-agent":
      return childAgentRequest(value);
    default:
      return undefined;
  }
}

function discoverRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  const scope = optionalDiscoverScope(value);
  return identity !== undefined &&
    scope !== undefined &&
    hasAllowedKeys(value, [
      "action",
      "actionId",
      "idempotencyKey",
      "query",
      "maxResults",
      "mode",
      "directory",
    ]) &&
    validDiscoverQuery(value.query, scope.mode) &&
    positiveBoundedInteger(value.maxResults, CODING_TOOL_DISCOVER_MAX_RESULTS)
    ? {
        ...identity,
        action: "discover",
        query: value.query,
        maxResults: value.maxResults,
        ...scope,
      }
    : undefined;
}

function optionalDiscoverScope(
  value: Record<string, unknown>,
): { readonly mode?: WorkspacePathDiscoveryMode; readonly directory?: string } | undefined {
  const mode = WORKSPACE_PATH_DISCOVERY_MODES.find(
    (candidate) => candidate === (value.mode ?? "keywords"),
  );
  if (mode === undefined || (Object.hasOwn(value, "mode") && value.mode === null)) return undefined;
  const directory = value.directory;
  if (
    Object.hasOwn(value, "directory") &&
    !(directory === "" || isValidScopePath(directory, { mustBeRelative: true }))
  )
    return undefined;
  return {
    ...(Object.hasOwn(value, "mode") ? { mode } : {}),
    ...(typeof directory === "string" ? { directory } : {}),
  };
}

function validDiscoverQuery(
  query: unknown,
  mode: WorkspacePathDiscoveryMode | undefined,
): query is string {
  if (!boundedString(query, WORKSPACE_PATH_DISCOVERY_LIMITS.queryChars)) return false;
  if (mode === "directory") return query === "*";
  if (mode === "glob") return isValidCodingRepositoryGlob(query);
  return query.trim().length > 0;
}

// Every field-shape and numeric limit lives in the contract's own `captureCodingRepositoryRequest`
// (packages/keiko-contracts/src/coding-repository-search.ts) and is never restated here: this
// parser only carries the envelope identity and hands the untrusted payload straight to it.
function searchRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  if (
    identity === undefined ||
    !hasExactKeys(value, ["action", "actionId", "idempotencyKey", "repositoryRequest"])
  ) {
    return undefined;
  }
  const repositoryRequest = captureCodingRepositoryRequest(value.repositoryRequest);
  return repositoryRequest === undefined
    ? undefined
    : { ...identity, action: "search", repositoryRequest };
}

function skillRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  return identity !== undefined &&
    hasExactKeys(value, ["action", "actionId", "idempotencyKey", "skillId"]) &&
    isCodeTaskSkillId(value.skillId)
    ? { ...identity, action: "skill", skillId: value.skillId }
    : undefined;
}

// #3417: discovery carries nothing but its identity; any argument is refused.
function skillDiscoverRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  return identity !== undefined && hasExactKeys(value, ["action", "actionId", "idempotencyKey"])
    ? { ...identity, action: "skill-discover" }
    : undefined;
}

function childAgentRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  return identity !== undefined &&
    hasExactKeys(value, ["action", "actionId", "idempotencyKey", "objective", "maxToolCalls"]) &&
    nonEmpty(value.objective) &&
    positiveBoundedInteger(value.maxToolCalls, 32)
    ? {
        ...identity,
        action: "child-agent",
        objective: value.objective,
        maxToolCalls: value.maxToolCalls,
      }
    : undefined;
}

function readRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  const startLine = readWindowParameter(value, "startLine", CODING_TOOL_READ_MAX_START_LINE);
  const maxLines = readWindowParameter(value, "maxLines", CODING_TOOL_READ_MAX_WINDOW_LINES);
  return identity !== undefined &&
    hasAllowedKeys(value, [
      "action",
      "actionId",
      "idempotencyKey",
      "relativePath",
      "startLine",
      "maxLines",
    ]) &&
    isGovernedReadPath(value.relativePath) &&
    startLine !== "invalid" &&
    maxLines !== "invalid"
    ? {
        ...identity,
        action: "read",
        relativePath: value.relativePath,
        ...(startLine === undefined ? {} : { startLine }),
        ...(maxLines === undefined ? {} : { maxLines }),
      }
    : undefined;
}

/** Absent stays absent; anything present must be a bounded positive integer or the request dies. */
function readWindowParameter(
  value: Record<string, unknown>,
  key: "startLine" | "maxLines",
  maximum: number,
): number | undefined | "invalid" {
  if (!Object.hasOwn(value, key)) return undefined;
  const candidate = value[key];
  return positiveBoundedInteger(candidate, maximum) ? candidate : "invalid";
}

function editRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  if (
    identity === undefined ||
    !hasExactKeys(value, ["action", "actionId", "idempotencyKey", "changeset"])
  )
    return undefined;
  const changeset = value.changeset;
  return isExactEditorAgentChangeset(changeset) || isExactReplacementChangeset(changeset)
    ? { ...identity, action: "edit", changeset }
    : undefined;
}

const REPLACEMENT_EDIT_MAX_COUNT = 50;
const CONTENT_HASH = /^[a-f0-9]{64}$/u;

/** The exact-text replacement form of a governed edit (#3873); see codingToolReplacementEdits.ts. */
export function isExactReplacementChangeset(
  value: unknown,
): value is CodingToolReplacementChangeset {
  return (
    isRecord(value) &&
    hasAllowedKeys(value, ["edits", "deletions", "renames", "files", "selectedFiles"]) &&
    exactReplacementOperations(value) &&
    boundedArray(value.files, REPLACEMENT_EDIT_MAX_COUNT) &&
    value.files.every(exactReplacementFile) &&
    (value.selectedFiles === undefined ||
      (boundedArray(value.selectedFiles, REPLACEMENT_EDIT_MAX_COUNT) &&
        value.selectedFiles.every((file) => typeof file === "string" && isGovernedReadPath(file))))
  );
}

// #3873 follow-up: `edits` may be empty when a call only renames or deletes; `deletions` and
// `renames` may be omitted (the provider descriptor requires them, this wire boundary accepts their
// omission like `selectedFiles`). Every path is held to the governed read-path rule, so a denied
// segment or a workspace escape never reaches the materializer.
function exactReplacementOperations(value: Record<string, unknown>): boolean {
  return (
    boundedList(value.edits, REPLACEMENT_EDIT_MAX_COUNT, exactReplacementEdit) &&
    (value.deletions === undefined ||
      boundedList(value.deletions, REPLACEMENT_EDIT_MAX_COUNT, isGovernedReadPath)) &&
    (value.renames === undefined ||
      boundedList(value.renames, REPLACEMENT_EDIT_MAX_COUNT, exactReplacementRename))
  );
}

function exactReplacementRename(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["from", "to"]) &&
    isGovernedReadPath(value.from) &&
    isGovernedReadPath(value.to)
  );
}

function boundedArray(value: unknown, maximum: number): value is readonly unknown[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= maximum;
}

function boundedList(
  value: unknown,
  maximum: number,
  entry: (candidate: unknown) => boolean,
): boolean {
  return Array.isArray(value) && value.length <= maximum && value.every(entry);
}

function exactReplacementEdit(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasAllowedKeys(value, ["file", "oldString", "newString", "replaceAll"]) &&
    typeof value.file === "string" &&
    isGovernedReadPath(value.file) &&
    boundedText(value.oldString) &&
    boundedText(value.newString) &&
    (value.replaceAll === undefined || typeof value.replaceAll === "boolean")
  );
}

function exactReplacementFile(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["file", "expectedContentHash"]) &&
    typeof value.file === "string" &&
    isGovernedReadPath(value.file) &&
    typeof value.expectedContentHash === "string" &&
    CONTENT_HASH.test(value.expectedContentHash)
  );
}

// One replacement string carries up to the changeset cap in UTF-8 bytes. A string longer than the
// cap in characters is longer in bytes too, so the length check is an exact, cheap first cut.
function boundedText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= CHANGESET_EDIT_ARGUMENT_LIMITS.maxStringBytes &&
    Buffer.byteLength(value, "utf8") <= CHANGESET_EDIT_ARGUMENT_LIMITS.maxStringBytes
  );
}

export function isExactEditorAgentChangeset(value: unknown): value is EditorAgentChangeset {
  if (!isEditorAgentChangeset(value) || !isRecord(value)) return false;
  if (!hasAllowedKeys(value, ["patch", "files", "selectedFiles", "prepared"])) return false;
  return value.files.every(exactChangesetFile) && exactPreparedChangeset(value.prepared);
}

function exactChangesetFile(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !hasAllowedKeys(value, ["file", "expectedDocumentVersion", "expectedContentHash"])
  )
    return false;
  return (
    value.expectedDocumentVersion === undefined ||
    exactDocumentVersion(value.expectedDocumentVersion)
  );
}

function exactDocumentVersion(value: unknown): boolean {
  return isRecord(value) && hasExactKeys(value, ["sizeBytes", "modifiedAt", "contentHash"]);
}

function exactPreparedChangeset(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    isRecord(value) &&
    hasExactKeys(value, ["files"]) &&
    Array.isArray(value.files) &&
    value.files.every(exactPreparedFile)
  );
}

function exactPreparedFile(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["file", "kind", "textEdits"]) &&
    Array.isArray(value.textEdits) &&
    value.textEdits.every(exactTextEdit)
  );
}

function exactTextEdit(value: unknown): boolean {
  return isRecord(value) && hasExactKeys(value, ["range", "newText"]) && exactRange(value.range);
}

function exactRange(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["start", "end"]) &&
    exactPosition(value.start) &&
    exactPosition(value.end)
  );
}

function exactPosition(value: unknown): boolean {
  return isRecord(value) && hasExactKeys(value, ["line", "character"]);
}

function approvableNamedRequest(
  value: Record<string, unknown>,
  key: "commandId" | "verifierId",
  action: "command" | "verification",
): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  const approvalProof = optionalApprovalProof(value);
  if (
    identity === undefined ||
    !hasAllowedKeys(value, [
      "action",
      "actionId",
      "idempotencyKey",
      key,
      "approvalProof",
      ...(action === "verification" ? ["targetPath", "packageDir"] : []),
    ]) ||
    !nonEmpty(value[key]) ||
    approvalProof.kind === "invalid"
  )
    return undefined;
  if (action === "command")
    return {
      ...identity,
      action,
      commandId: value[key],
      ...(approvalProof.kind === "present" ? { approvalProof: approvalProof.proof } : {}),
    };
  return {
    ...identity,
    action,
    verifierId: value[key],
    ...(approvalProof.kind === "present" ? { approvalProof: approvalProof.proof } : {}),
  };
}

function validVerificationTarget(targeted: boolean, targetPath: unknown): boolean {
  if (!targeted) return targetPath === undefined || targetPath === "";
  return (
    typeof targetPath === "string" &&
    targetPath.length > 0 &&
    isContainedAgentPath(targetPath) &&
    !isDenied(targetPath)
  );
}

// The package folder is optional on every verifier; the empty string is the model-facing "none"
// sentinel (every declared tool argument is required on the wire) and reads as absent.
function validPackageDir(packageDir: unknown): boolean {
  return (
    packageDir === undefined ||
    packageDir === "" ||
    (typeof packageDir === "string" && isContainedAgentPath(packageDir) && !isDenied(packageDir))
  );
}

function verificationRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const base = approvableNamedRequest(value, "verifierId", "verification");
  if (base?.action !== "verification") return undefined;
  const targeted = base.verifierId === "targeted-test";
  const targetPath = value.targetPath;
  const packageDir = value.packageDir;
  if (
    !hasAllowedKeys(value, [
      "action",
      "actionId",
      "idempotencyKey",
      "verifierId",
      "targetPath",
      "packageDir",
      "approvalProof",
    ]) ||
    !validVerificationTarget(targeted, targetPath) ||
    !validPackageDir(packageDir)
  ) {
    return undefined;
  }
  const scoped =
    typeof packageDir === "string" && packageDir !== "" ? { ...base, packageDir } : base;
  return targeted ? { ...scoped, targetPath: targetPath as string } : scoped;
}

/** A single explicit result shape: `optionalApprovalProof` always returns an object literal
 * discriminated on `kind`, instead of mixing an object payload with the `"invalid"` string
 * sentinel and a bare `undefined` "not supplied" signal. */
type ApprovalProofOutcome =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "present"; readonly proof: CodingToolApprovalProof };

function optionalApprovalProof(value: Record<string, unknown>): ApprovalProofOutcome {
  if (!Object.hasOwn(value, "approvalProof")) return { kind: "absent" };
  const proof = value.approvalProof;
  if (
    !isRecord(proof) ||
    !hasExactKeys(proof, ["approvalId", "approvalDigest"]) ||
    !nonEmpty(proof.approvalId) ||
    typeof proof.approvalDigest !== "string" ||
    !/^[0-9a-f]{64}$/u.test(proof.approvalDigest)
  ) {
    return { kind: "invalid" };
  }
  return {
    kind: "present",
    proof: { approvalId: proof.approvalId, approvalDigest: proof.approvalDigest },
  };
}

function simpleNamedRequest(
  value: Record<string, unknown>,
  key: "scope" | "target",
  action: "connector" | "egress",
): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  if (identity === undefined) return undefined;
  if (action === "egress") {
    return hasExactKeys(value, ["action", "actionId", "idempotencyKey", key]) &&
      nonEmpty(value[key])
      ? { ...identity, action, target: value[key] }
      : undefined;
  }
  // 3941816393: `connector`, unlike `egress`, can redeem a Workbench-issued approval proof.
  const approvalProof = optionalApprovalProof(value);
  if (
    !hasAllowedKeys(value, ["action", "actionId", "idempotencyKey", key, "approvalProof"]) ||
    !nonEmpty(value[key]) ||
    approvalProof.kind === "invalid"
  ) {
    return undefined;
  }
  return {
    ...identity,
    action,
    scope: value[key],
    ...(approvalProof.kind === "present" ? { approvalProof: approvalProof.proof } : {}),
  };
}

function gitRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  if (identity === undefined) return undefined;
  if (value.operation === "ci") return ciRequest(value, identity);
  if (isRuntimeGitSyncOperation(value.operation))
    return syncRequest(value, identity, value.operation);
  if (value.operation === "branch") return branchRequest(value, identity);
  const operation = value.operation;
  const simple = operation === "read" || operation === "write";
  if (!simple) return parseRuntimeGitRequest(value, identity);
  return hasExactKeys(value, ["action", "actionId", "idempotencyKey", "operation"])
    ? { ...identity, action: "git", operation }
    : undefined;
}

// #3902 AC2: a fetch or fast-forward pull carries no argument of its own; like a CI observation it
// may redeem the operator's approval of this exact call.
function syncRequest(
  value: Record<string, unknown>,
  identity: CodingToolRequestIdentity,
  operation: RuntimeGitSyncOperation,
): CodingToolActionRequest | undefined {
  const approvalProof = optionalApprovalProof(value);
  if (
    approvalProof.kind === "invalid" ||
    !hasAllowedKeys(value, ["action", "actionId", "idempotencyKey", "operation", "approvalProof"])
  )
    return undefined;
  return {
    ...identity,
    action: "git",
    operation,
    ...(approvalProof.kind === "present" ? { approvalProof: approvalProof.proof } : {}),
  };
}

// #3907: a task branch carries its one name and, below Full access, the operator's approval of
// this exact call. The name is only bounded here; whether Keiko will create it is the Git
// service's closed decision.
function branchRequest(
  value: Record<string, unknown>,
  identity: CodingToolRequestIdentity,
): CodingToolActionRequest | undefined {
  const approvalProof = optionalApprovalProof(value);
  if (
    approvalProof.kind === "invalid" ||
    !isRuntimeGitBranchName(value.branchName) ||
    !hasAllowedKeys(value, [
      "action",
      "actionId",
      "idempotencyKey",
      "operation",
      "branchName",
      "approvalProof",
    ])
  )
    return undefined;
  return {
    ...identity,
    action: "git",
    operation: "branch",
    branchName: value.branchName,
    ...(approvalProof.kind === "present" ? { approvalProof: approvalProof.proof } : {}),
  };
}

// #3388: the CI-observation tool's one optional argument. `forceFresh` stays a plain boolean
// (never a token/identifier) so it cannot smuggle anything the model does not already own.
function ciRequest(
  value: Record<string, unknown>,
  identity: CodingToolRequestIdentity,
): CodingToolActionRequest | undefined {
  // 3941816393: a "git ci" observation can redeem a Workbench-issued approval proof, same as
  // command/verification (see codingToolApprovalBridge.ts's ApprovableCiObservationRequest).
  const approvalProof = optionalApprovalProof(value);
  if (approvalProof.kind === "invalid") return undefined;
  const base = {
    ...identity,
    action: "git" as const,
    operation: "ci" as const,
    ...(approvalProof.kind === "present" ? { approvalProof: approvalProof.proof } : {}),
  };
  if (!Object.hasOwn(value, "forceFresh"))
    return hasAllowedKeys(value, [
      "action",
      "actionId",
      "idempotencyKey",
      "operation",
      "approvalProof",
    ])
      ? base
      : undefined;
  return hasAllowedKeys(value, [
    "action",
    "actionId",
    "idempotencyKey",
    "operation",
    "forceFresh",
    "approvalProof",
  ]) && typeof value.forceFresh === "boolean"
    ? { ...base, forceFresh: value.forceFresh }
    : undefined;
}

function deliveryRequest(value: Record<string, unknown>): CodingToolActionRequest | undefined {
  const identity = requestIdentity(value);
  if (identity === undefined || !deliveryIntent(value.intent)) return undefined;
  if (value.phase === undefined)
    return hasExactKeys(value, ["action", "actionId", "idempotencyKey", "intent"])
      ? { ...identity, action: "delivery", intent: value.intent }
      : undefined;
  if (value.intent !== "commit") return parseDraftToolRequest(value, identity);
  if (value.phase === "propose") return commitProposalRequest(value, identity);
  return commitExecutionRequest(value, identity);
}
function commitExecutionRequest(
  value: Record<string, unknown>,
  identity: CodingToolRequestIdentity,
): CodingToolActionRequest | undefined {
  if (value.phase !== "execute" || !nonEmpty(value.proposalId)) return undefined;
  const approvalProof = optionalApprovalProof(value);
  if (
    approvalProof.kind === "invalid" ||
    !hasAllowedKeys(value, [
      "action",
      "actionId",
      "idempotencyKey",
      "intent",
      "phase",
      "proposalId",
      "approvalProof",
    ])
  )
    return undefined;
  return {
    ...identity,
    action: "delivery",
    intent: "commit",
    phase: "execute",
    proposalId: value.proposalId,
    ...(approvalProof.kind === "present" ? { approvalProof: approvalProof.proof } : {}),
  };
}
function commitProposalRequest(
  value: Record<string, unknown>,
  identity: CodingToolRequestIdentity,
): CodingToolActionRequest | undefined {
  if (
    !hasExactKeys(value, ["action", "actionId", "idempotencyKey", "intent", "phase", "message"]) ||
    !nonEmpty(value.message)
  )
    return undefined;
  if (Buffer.byteLength(value.message, "utf8") > 8192 || value.message.includes("\0"))
    return undefined;
  return {
    ...identity,
    action: "delivery",
    intent: "commit",
    phase: "propose",
    message: value.message,
  };
}

function requestIdentity(value: Record<string, unknown>): CodingToolRequestIdentity | undefined {
  return nonEmpty(value.actionId) && nonEmpty(value.idempotencyKey)
    ? { actionId: value.actionId, idempotencyKey: value.idempotencyKey }
    : undefined;
}

/** A path the governed read admits: workspace-relative and not denied by the sensitive-path policy. */
function isGovernedReadPath(value: unknown): value is string {
  return normalizedRelativePath(value) && !isDenied(value);
}

function normalizedRelativePath(value: unknown): value is string {
  return (
    nonEmpty(value) &&
    !value.includes("\0") &&
    // Colons are rejected wholesale: `C:/…` is drive-absolute under win32 resolution and
    // `file.txt:stream` names an NTFS alternate data stream — neither is workspace-relative.
    !value.includes(":") &&
    !value.startsWith("/") &&
    !value.startsWith("\\") &&
    value
      .split("/")
      .every((part) => part.length > 0 && part !== "." && part !== ".." && !part.includes("\\"))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}
function hasAllowedKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}
function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 512;
}
function boundedString(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= maxBytes
  );
}
function deliveryIntent(value: unknown): value is "commit" | "push" | "pull-request" | "merge" {
  return value === "commit" || value === "push" || value === "pull-request" || value === "merge";
}
function positiveBoundedInteger(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= maximum;
}
