import { hasControlCharacter, isLocalAbsolutePath } from "./text-safety.js";
import type { GitHubReviewPublicationChoice } from "./github-connectors.js";
import type { JiraHumanInputView } from "./jira-human-input.js";
import type { ModelCapability, NormalizedToolCall } from "./gateway.js";
import type { ToolResultEnvelope } from "./governed-tool-catalog.js";
import type { ChatToolReadGrantView, ChatToolWriteApprovalView } from "./chat-tool-authority.js";
import type { ConnectorMutationOutcome } from "./jira-tool-execution.js";
import type { CodingWorkbenchRuntimeFailureCode } from "./coding-workbench-runtime-constants.js";
export type { ConnectorMutationOutcome } from "./jira-tool-execution.js";
// Wire-safe entity types for the BFF (Back-For-Frontend) layer (ADR-0013 D4). These types
// travel over the HTTP wire between the BFF and the React UI. The DI port interfaces
// (UiStore, UiStoreFactoryOptions) remain in src/ui/store/types.ts to avoid a contracts→ui
// circular dependency.

// Reused on RunReport.verificationSummary — verification-summary.ts is the canonical home for
// the post-#7 audit projection used by both the audit ledger and this wire shape.
import type { VerificationAuditSummary } from "./verification-summary.js";
// Editor-session correlation metadata (Issue #1197). Carried additively on the editable file
// content surface so diagnostics/completion can reference an exact, content-free document version.
import type { EditorDocumentSession, EditorDocumentVersion } from "./editor-session.js";
// ModelCapability is the credential-free capability registry shape; SafeGatewayConfig surfaces
// the optional capabilities table to the UI without crossing into the credential-bearing
// GatewayConfig in gateway.ts.
// GroundedAnswerContextPackSummary projects the connected-context pack into a counts-only,
// browser-safe shape (Issue #187 / ADR-0022). The connected-context module is a pure-data
// peer; importing it does not pull in any IO or redaction code.
import {
  CANDIDATE_OMISSION_REASONS,
  connectedContextOmittedCount,
  connectedContextOmittedCounts,
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  type CandidateOmissionReason,
  type ConnectedContextPack,
  type ContextCoverageDiagnostics,
  type ContextSelectionConfidence,
  type ContextSemanticProviderDisposition,
  type ContextScopeState,
  type ExplorationBudget,
  type ExplorationUsage,
  type RetrievalQueryKind,
  type SelectedScopeKind,
} from "./connected-context.js";
import type {
  CapsuleSetId,
  ChunkId,
  DocumentId,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "./local-knowledge.js";
import type { HtmlManualSourceKind } from "./html-manual-source.js";
import type { KnowledgePodRetrievalActivity } from "./local-knowledge-retrieval-activity.js";
import type { MemorySensitivity, MemorySourceKind, MemoryStatus } from "./memory-contracts.js";
import type {
  MemoryForget,
  MemoryProposal,
  MemorySupersession,
  MemoryUpdate,
} from "./memory-operations.js";
import type { DiscussionMode } from "./discussion-intelligence.js";
import { isCodingWorkbenchMode, type CodingWorkbenchMode } from "./coding-workbench.js";
// The Chat git-change description-status vocabulary is the SAME frozen outcome vocabulary
// #3399 owns (epic #3384 correction 3, one outcome-vocabulary table) — imported so the array
// below is checked at compile time rather than independently restated (see F29 in the epic
// #3384 final audit: this was previously a bare literal array with no compile-time link).
import type { PrDescriptionApplicationState } from "./pr-description-application.js";
// Path-free aggregate of the deterministic context-assembly pass (ADR-0052 / ADR-0057 D1).
// ContextLaneId is a fixed 8-member string literal union, never a path; ContextBudgetPressure
// is a 4-value enum. Importing these is intra-package (contracts → contracts), not a sibling edge.
import {
  CONTEXT_LANE_IDS,
  type ContextAssemblyDiagnostics,
  type ContextBudgetPressure,
  type ContextLaneId,
} from "./context-engineering.js";

export {
  isMarkdownSkillRefusalReason,
  MARKDOWN_SKILL_LIMITS,
  MARKDOWN_SKILL_REFUSAL_REASONS,
} from "./markdown-skills.js";
export type {
  JiraTemplateBound,
  JiraTemplateFieldOption,
  JiraTemplateNamedOption,
  JiraTemplateOptions,
  JiraTemplateOptionsRequest,
  MarkdownSkillReference,
  MarkdownSkillSelection,
  MarkdownSkillSelectionView,
  MarkdownSkillMetadata,
  MarkdownSkillDocument,
  MarkdownSkillUpload,
  MarkdownSkillRefusalReason,
} from "./markdown-skills.js";

export interface Project {
  readonly path: string;
  readonly name: string;
  readonly favorite: boolean;
  readonly createdAt: number;
  readonly lastOpenedAt: number;
}

// Issue #184 — the workspace-relative scope binding a Files window selection to a chat. `kind`
// mirrors SelectedScope so the binding can represent the repository root, one folder, or one or
// more file paths. The patch shape distinguishes "no change" (field absent) from "clear" (field
// set to null) using the standard JSON-patch convention; the stored entity surface carries
// `undefined` when no scope is bound. Path validation happens at the BFF boundary via
// isValidScopePath from @oscharko-dev/keiko-contracts/connected-context; this shape carries
// already-validated paths.
export interface ChatConnectedScope {
  readonly kind: SelectedScopeKind;
  readonly relativePaths: readonly string[];
  readonly connectedAtMs: number;
  // Epic #177/#532 — absolute root of the connected folder. Keiko is a workspace for everyone, not
  // only developers: a user keeps a single Keiko project but connects folders from ANYWHERE on the
  // machine (outside that project root) to the chat. When present, the grounded path resolves
  // `relativePaths` against THIS root instead of the chat's projectPath. Absent (legacy chats) →
  // the chat's projectPath is used. Always an already-validated, deny-list-cleared absolute path.
  readonly root?: string;
}

function normalizedConnectedRoot(root: string): string {
  const forward = root.replaceAll("\\", "/");
  if (/^[A-Za-z]:\/?$/u.test(forward)) return forward;
  let end = forward.length;
  while (end > 0 && forward.charAt(end - 1) === "/") end -= 1;
  return forward.slice(0, end);
}

function normalizedConnectedRelativePath(path: string): string {
  const forward = path.replaceAll("\\", "/");
  let start = 0;
  let end = forward.length;
  while (start < end && forward.charAt(start) === "/") start += 1;
  while (end > start && forward.charAt(end - 1) === "/") end -= 1;
  return forward.slice(start, end);
}

/** Comparison identity only; it never authorizes a workspace read. */
export function chatConnectedScopeIdentity(scope: ChatConnectedScope | null): string | null {
  if (scope?.root === undefined) return null;
  return JSON.stringify([
    normalizedConnectedRoot(scope.root),
    scope.kind,
    scope.relativePaths.map(normalizedConnectedRelativePath),
  ]);
}

/** Shared input for existing SHA-256 adapters; excludes timestamps and display labels. */
export function chatConnectedScopeFingerprintInput(scope: ChatConnectedScope): string | undefined {
  const identity = chatConnectedScopeIdentity(scope);
  return identity === null ? undefined : `keiko-files-scope-reference-v1\u0000${identity}`;
}

// ─── Stored passage size ─────────────────────────────────────────────────────────
// Indexing cuts a long text into passages of at most 2,048 characters (512 tokens at four
// characters each). A unit that already fits the token budget stays one passage, and padded text
// holds up to 24 characters per token in the default estimator. So with that estimator no stored
// passage is longer than this: whoever is handed a passage up to this length is handed all of it.
export const KNOWLEDGE_PASSAGE_MAX_CHARS = 12_288;

// ─── Grounding limits (operator-configurable fan-out caps) ───────────────────────
// Shape for all grounded Q&A fan-out limits. An operator may tune these via the gateway config
// `grounding` block; absent → DEFAULT_GROUNDING_LIMITS are used (behaviour identical to before).
// Every value must be a positive integer; over-ceiling values are clamped by resolveGroundingLimits.

export interface GroundingLimits {
  readonly maxConnectedSources: number; // folder sources per chat (was MAX_CONNECTED_SOURCES)
  readonly maxLocalKnowledgeSources: number; // connector sources per chat (was MAX_LOCAL_KNOWLEDGE_SOURCES)
  readonly maxPromptReferences: number; // connector refs retrieved/surfaced per connector (was MAX_PROMPT_REFERENCES)
  readonly maxExcerptChars: number; // per connector excerpt cap (was MAX_EXCERPT_CHARS)
  readonly referenceBudget: number; // connector reference budget (was DEFAULT_REFERENCE_BUDGET)
  readonly hybridMaxCandidates: number; // NEW: shared global top-K for the hybrid rerank
  readonly hybridMaxExcerptBytes: number; // NEW: shared excerpt-byte budget for the hybrid rerank
  // Knowledge Pod passages a configured reranker may judge before the answer keeps
  // maxPromptReferences of them (#4821). Wider than maxPromptReferences so the reranker can bring a
  // passage that fusion ranked lower into the answer; never below maxPromptReferences in use.
  readonly maxRerankCandidates: number;
}

// Frozen at runtime: `as const` is compile-time only, and these are shared singletons a consumer
// could otherwise mutate in place for the rest of the process.
export const DEFAULT_GROUNDING_LIMITS: GroundingLimits = Object.freeze({
  maxConnectedSources: 16,
  maxLocalKnowledgeSources: 16,
  maxPromptReferences: 16,
  maxExcerptChars: KNOWLEDGE_PASSAGE_MAX_CHARS,
  referenceBudget: 10,
  hybridMaxCandidates: 100,
  hybridMaxExcerptBytes: 524_288,
  maxRerankCandidates: 64,
});

// Hard safety ceilings: an operator config may TUNE a limit but never raise it past these
// (preserves the original DoS-bounding intent of the fan-out caps).
export const GROUNDING_LIMIT_CEILINGS: GroundingLimits = Object.freeze({
  maxConnectedSources: 64,
  maxLocalKnowledgeSources: 64,
  maxPromptReferences: 64,
  maxExcerptChars: 20_000,
  referenceBudget: 256,
  hybridMaxCandidates: 256,
  hybridMaxExcerptBytes: 524_288,
  maxRerankCandidates: 100,
});

// Pure resolver: fill each field from `partial` when it is a positive integer, else the default;
// then clamp to the ceiling. Invalid (non-positive / non-integer) present fields fall back to the
// default here (the gateway parse layer is responsible for REJECTING malformed config explicitly).
export function resolveGroundingLimits(partial?: Partial<GroundingLimits>): GroundingLimits {
  const pick = (key: keyof GroundingLimits): number => {
    const supplied = partial?.[key];
    const resolved =
      supplied !== undefined && Number.isInteger(supplied) && supplied >= 1
        ? supplied
        : DEFAULT_GROUNDING_LIMITS[key];
    return Math.min(resolved, GROUNDING_LIMIT_CEILINGS[key]);
  };
  return {
    maxConnectedSources: pick("maxConnectedSources"),
    maxLocalKnowledgeSources: pick("maxLocalKnowledgeSources"),
    maxPromptReferences: pick("maxPromptReferences"),
    maxExcerptChars: pick("maxExcerptChars"),
    referenceBudget: pick("referenceBudget"),
    hybridMaxCandidates: pick("hybridMaxCandidates"),
    hybridMaxExcerptBytes: pick("hybridMaxExcerptBytes"),
    maxRerankCandidates: pick("maxRerankCandidates"),
  };
}

// Epic #532 — a sane cap on the number of folders/files one chat may connect at once. The BFF
// rejects PATCHes whose connectedScopes list exceeds this; the store enforces the same as a
// defense-in-depth subset. Bounds retrieval fan-out cost (each source runs an independent,
// budget-split retrieval pass), so total work stays bounded regardless of N.
// Kept for back-compat; new code should read from a resolved GroundingLimits instance instead.
export const MAX_CONNECTED_SOURCES = DEFAULT_GROUNDING_LIMITS.maxConnectedSources;

// Epic #189 — sibling of MAX_CONNECTED_SOURCES for the local-knowledge (connector) source list. A
// chat may bind multiple capsules/capsule-sets at once; the BFF rejects PATCHes whose
// localKnowledgeScopes list exceeds this, and the store enforces the same as a defense-in-depth
// subset. Bounds the connector fan-out cost in the hybrid grounded path (Slice 2).
// Kept for back-compat; new code should read from a resolved GroundingLimits instance instead.
export const MAX_LOCAL_KNOWLEDGE_SOURCES = DEFAULT_GROUNDING_LIMITS.maxLocalKnowledgeSources;

export type ChatLocalKnowledgeScope =
  | {
      readonly kind: "capsule";
      readonly capsuleId: KnowledgeCapsuleId;
      readonly connectedAtMs: number;
    }
  | {
      readonly kind: "capsule-set";
      readonly capsuleSetId: CapsuleSetId;
      readonly connectedAtMs: number;
    };

/** A workspace connector selection is a request, never persisted Chat authority. */
export type ChatConnectorSelection =
  | ChatLocalKnowledgeScope
  | {
      readonly kind: "jira-live";
      readonly podId: string;
      readonly connectedAtMs: number;
    }
  | {
      readonly kind: "github-live";
      readonly podId: string;
      readonly connectedAtMs: number;
    };

// Issue #3400 (epic #3384) — the FROZEN description-status vocabulary (contract correction 3).
// `current`: the artifact is complete/partial/fallback AND the snapshot re-check found no drift.
// `stale`: the re-check found the repository has moved (a different base, head, merge base or
// snapshot digest) or the snapshot expired — regardless of the underlying artifact outcome.
// `partial`/`fallback`/`failed`: the artifact outcome itself, on an otherwise-current snapshot.
// `blocked`: a prerequisite is missing (no resolved PR, no admissible description authority, an
// unmet approval) — never a `GitChangeSnapshotOutcome` and never persisted on the snapshot itself.
export const CHAT_GIT_CHANGE_DESCRIPTION_STATUSES = [
  "current",
  "stale",
  "partial",
  "fallback",
  "blocked",
  "failed",
] as const satisfies readonly PrDescriptionApplicationState[];
export type ChatGitChangeDescriptionStatus = (typeof CHAT_GIT_CHANGE_DESCRIPTION_STATUSES)[number];

// Issue #3400 (epic #3384) — the closed set of reasons a connect/refresh request may block on,
// per the issue's Baseline Delta. Never a raw git error string. ONE owner: the browser
// (`api.ts`) and the server (`gitChangeRoutes.ts`) both import this constant rather than each
// hand-restating the same set (F30 in the epic #3384 final audit).
export const GIT_CHANGE_BLOCKED_REASONS = [
  "detached-head",
  "unborn-head",
  "missing-ref",
  "identical-refs",
  "no-pull-request",
  "ambiguous-pull-request",
  "reader-unauthorized",
  "remote-unresolved",
  "repository-unavailable",
  "snapshot-unavailable",
  "snapshot-failed",
  "chat-project-unavailable",
] as const;
export type GitChangeBlockedReason = (typeof GIT_CHANGE_BLOCKED_REASONS)[number];

// Issue #3400 (epic #3384, contract corrections 2 and 6) — a THIRD Chat scope list, sibling to
// `connectedScopes`/`localKnowledgeScopes`, never overloading either. Every field is a
// server-issued, content-free fact: no raw diff, no filesystem path, no provider payload, no
// browser-authored repository identity. `remoteDigest` (not `repositoryId`) is the "same
// repository" key (correction 6). `relationshipId` names the immutable, archive-only
// `reads-context` edge (relationships.ts) this scope entry projects; a refresh archives it and
// creates a new one (correction 4) rather than mutating this record in place.
export interface ChatGitChangeScope {
  readonly kind: "git-change";
  readonly relationshipId: string;
  readonly remoteDigest: string;
  /** Server-rendered, safe label for display only — e.g. a branch comparison or "PR #123". */
  readonly comparisonLabel: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string;
  readonly snapshotDigest: string;
  readonly pullRequestNumber?: number;
  readonly fileCount: number;
  readonly totalFiles: number;
  readonly omittedFiles: number;
  readonly truncatedFiles: number;
  readonly descriptionStatus: ChatGitChangeDescriptionStatus;
  /** Server-held exact description proposal selected by the latest successful Chat turn. */
  readonly descriptionProposalId?: string;
  readonly connectedAtMs: number;
}

/** Opaque Pod identity only; credential references and endpoints stay in private custody. */
export interface ChatJiraPodBinding {
  readonly podId: string;
  readonly bindingGeneration: number;
  readonly authenticationGeneration: number;
  readonly connectedAtMs: number;
}

export function isChatJiraPodId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
  );
}

/** Chat selection and generation; repository scope and credentials are owned by the Pod. */
export interface ChatGitHubPodBinding {
  readonly podId: string;
  readonly bindingGeneration: number;
  readonly connectedAtMs: number;
}

export interface Chat {
  readonly id: string;
  readonly projectPath: string;
  readonly title: string;
  readonly selectedModel: string;
  readonly branchLabel: string | undefined;
  readonly status: "open" | "closed" | undefined;
  // Epic #532 — `connectedScopes` is the canonical list of connected sources (a chat may ground
  // against multiple folders/files at once). `connectedScope` is retained for backward-compat
  // (legacy single-source readers and rows). `connectedScopes` SUPERSEDES `connectedScope`:
  // readers should derive the effective list as
  //   `chat.connectedScopes ?? (chat.connectedScope ? [chat.connectedScope] : [])`.
  // When both are present, `connectedScope` equals `connectedScopes[0]`.
  readonly connectedScopes?: readonly ChatConnectedScope[];
  readonly connectedScope: ChatConnectedScope | undefined;
  // Epic #189 — `localKnowledgeScopes` is the canonical list of connector sources (a chat may
  // ground against multiple capsules/capsule-sets at once). `localKnowledgeScope` is retained for
  // backward-compat (legacy single-source readers and rows). `localKnowledgeScopes` SUPERSEDES
  // `localKnowledgeScope`: readers should derive the effective list as
  //   `chat.localKnowledgeScopes ?? (chat.localKnowledgeScope ? [chat.localKnowledgeScope] : [])`.
  // When both are present, `localKnowledgeScope` equals `localKnowledgeScopes[0]`.
  readonly localKnowledgeScopes?: readonly ChatLocalKnowledgeScope[];
  readonly localKnowledgeScope: ChatLocalKnowledgeScope | undefined;
  // Issue #3400 (epic #3384) — a THIRD, sibling scope list carrying only server-issued Git-change
  // facts (contract correction 2). Unlike `connectedScopes`/`localKnowledgeScopes` there is no
  // single-source legacy field: this scope kind was never overloaded onto an earlier shape.
  readonly gitChangeScopes?: readonly ChatGitChangeScope[];
  readonly jiraPodBinding?: ChatJiraPodBinding | undefined;
  readonly githubPodBinding?: ChatGitHubPodBinding | undefined;
  readonly githubBindingGeneration?: number | undefined;
  /** Explicit administration selection for this Pod binding; absent means false. */
  readonly jiraAdministrationEnabled?: boolean;
  /** Retained after disconnect so a later connection cannot reuse an earlier generation. */
  readonly jiraBindingGeneration?: number;
  /** Absent selections mean `CHAT_TOOL_DEFAULT_MODE` (Full access). */
  readonly toolMode?: CodingWorkbenchMode;
  /**
   * Names of the centrally configured MCP servers this Chat offers its model. Absent: every enabled
   * server; empty: none.
   */
  readonly mcpServers?: readonly string[];
  /** Server projection of the current deployment ceiling; never persisted as a selection. */
  readonly toolModeCeiling?: CodingWorkbenchMode;
  /** Current selected mode clamped by the server deployment ceiling. */
  readonly effectiveToolMode?: CodingWorkbenchMode;
  // Path-free server-issued concurrency token for the canonical retrieval-semantic grounding
  // scope. Voice queues echo it back so a final captured under one source set cannot later
  // retrieve under another; lifecycle metadata does not alter the token.
  readonly groundingScopeIdentity?: string | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Current producers return the committed chat; older servers may require a canonical read. */
export type GitChangeConnectResponse =
  | { readonly status: "connected"; readonly scope: ChatGitChangeScope; readonly chat?: Chat }
  | { readonly status: "blocked"; readonly reason: GitChangeBlockedReason };

/** A returned chat carries the store-owned grounding identity, never a client projection. */
export type GitChangeRefreshResponse =
  | { readonly status: "current"; readonly scope: ChatGitChangeScope; readonly chat?: Chat }
  | { readonly status: "stale"; readonly scope: ChatGitChangeScope; readonly chat?: Chat }
  | { readonly status: "blocked"; readonly reason: GitChangeBlockedReason };

export type ChatRole = "user" | "assistant" | "system";

/** A durable coding conversation; workspace references never confer execution authority. */
export interface CodingHistoryTask {
  readonly id: string;
  readonly title: string;
  readonly projectPath: string;
  readonly modelId: string;
  readonly branch: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly status: "active" | "completed";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly latestRunId?: string | undefined;
  /** Only the latest run's own restoration receipt, never imported transcript content. */
  readonly rollbackIncomplete?: true | undefined;
  /** The task's newest runs that left a note nobody has closed yet, newest first. */
  readonly runNotes?: readonly CodingHistoryRunNote[] | undefined;
  /**
   * `imported` marks a task created from a saved file (#3904 AC4). It has no run of its own, so the
   * next message continues it as a new task (a fork) that carries its conversation as context.
   */
  readonly origin?: "imported" | undefined;
}

/**
 * What an ended run leaves to say: it was interrupted, or its programs were not proven to be gone.
 * It informs only; no run, window or task waits for it.
 */
export interface CodingHistoryRunNote {
  readonly runId: string;
  readonly interrupted?: true | undefined;
  /** What ended an interrupted run first, when that is known. */
  readonly cause?: CodingWorkbenchRuntimeFailureCode | undefined;
  readonly processEnd?: "unconfirmed" | undefined;
}

export interface CodingHistoryDetail {
  readonly task: CodingHistoryTask;
  readonly messages: readonly ChatMessage[];
  readonly truncated: boolean;
  /** Opaque message id for the next earlier page, scoped to this task. */
  readonly before?: string;
}

/**
 * The user-controlled local export of one Coding History task (#3904, parity S05). The server
 * returns the file's exact text; the browser saves it through its own download path. Nothing is
 * uploaded, and an exported file confers no authority when it is read back.
 */
export const CODING_TASK_EXPORT_FORMATS = ["json", "markdown"] as const;
export type CodingTaskExportFormat = (typeof CODING_TASK_EXPORT_FORMATS)[number];

export function isCodingTaskExportFormat(value: unknown): value is CodingTaskExportFormat {
  return (CODING_TASK_EXPORT_FORMATS as readonly unknown[]).includes(value);
}

export const CODING_TASK_EXPORT_SCHEMA = "keiko-coding-task-export";
export const CODING_TASK_EXPORT_SCHEMA_VERSION = 2;
/** Hard ceiling of one exported file; older messages are omitted, explicitly, to stay below it. */
export const CODING_TASK_EXPORT_MAX_BYTES = 8 * 1024 * 1024;

/** A historical prompt written by Keiko or issued by a scheduled continuation. */
export type CodingTaskAutomaticMessageType = "keiko-continuation" | "scheduled-continuation";

export function isCodingTaskAutomaticMessageType(
  value: unknown,
): value is CodingTaskAutomaticMessageType {
  return value === "keiko-continuation" || value === "scheduled-continuation";
}

export interface CodingTaskExportMessage {
  /**
   * 1-based position in the task's listed conversation. Older messages left out for size leave the
   * first exported index above 1.
   */
  readonly index: number;
  readonly role: ChatRole;
  readonly taskType?: CodingTaskAutomaticMessageType;
  /** Redacted again at the export boundary; absolute host paths are workspace-relative or masked. */
  readonly text: string;
  /** ISO-8601 instant the message was stored. */
  readonly timestamp?: string | undefined;
  readonly runId?: string | undefined;
}

export interface CodingTaskExportDocument {
  readonly schema: typeof CODING_TASK_EXPORT_SCHEMA;
  readonly schemaVersion: typeof CODING_TASK_EXPORT_SCHEMA_VERSION;
  readonly generator: {
    readonly keikoVersion: string;
    /**
     * The OpenCode runtime version this Keiko build pins and stages. It is a fact about the build,
     * not an observation of a running runtime.
     */
    readonly opencodeRuntimePinnedVersion: string;
  };
  readonly exportedAt: string;
  /** Read back, the transcript is data: it grants no permission and no authority. */
  readonly handling: "untrusted-historical-data";
  readonly task: {
    readonly id: string;
    readonly title: string;
    readonly status: "active" | "completed";
    /** The repository folder's name only, never its location. */
    readonly repository: string;
    readonly branch: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly latestRunId?: string | undefined;
    /** Distinct runs the exported messages belong to, in message order. */
    readonly runIds: readonly string[];
  };
  readonly messageCount: number;
  /** Older messages left out to keep the file within `CODING_TASK_EXPORT_MAX_BYTES`. */
  readonly omittedMessageCount: number;
  /** True when Coding History lists fewer messages than are stored, or messages were omitted. */
  readonly truncated: boolean;
  readonly messages: readonly CodingTaskExportMessage[];
}

export interface CodingTaskExportResponse {
  readonly format: CodingTaskExportFormat;
  readonly fileName: string;
  readonly mediaType: "application/json" | "text/markdown";
  /** The file's exact text: serialized `CodingTaskExportDocument` JSON, or the Markdown rendering. */
  readonly content: string;
  readonly messageCount: number;
  readonly byteCount: number;
  readonly truncated: boolean;
}

/**
 * The user-controlled import of a saved coding task (#3904 AC4): a Keiko task export
 * (`keiko-coding-task-export` v1 or v2, JSON) or a session transcript saved by the original OpenCode
 * (`opencode export`). The file becomes a new Coding History task of the active workspace. Read
 * back, it is untrusted historical data: it grants no permission and no authority.
 */
export const CODING_TASK_IMPORT_MAX_BYTES = 16 * 1024 * 1024;
/**
 * The most messages one imported file may hold. Every message is stored as a row of its own, so the
 * size of the file alone does not bound the work. A message of Keiko's own export takes more than
 * 64 bytes, so no file within `CODING_TASK_EXPORT_MAX_BYTES` can hold more: what Keiko exported can
 * always be imported again.
 */
export const CODING_TASK_IMPORT_MAX_MESSAGES = CODING_TASK_EXPORT_MAX_BYTES / 64;
export const CODING_TASK_IMPORT_SOURCES = ["keiko-task-export", "opencode-session"] as const;
export type CodingTaskImportSource = (typeof CODING_TASK_IMPORT_SOURCES)[number];

export interface CodingTaskImportResponse {
  readonly task: CodingHistoryTask;
  readonly source: CodingTaskImportSource;
  /** Messages the new task holds. */
  readonly messageCount: number;
  /** Older messages omitted by the source export before the file was saved. */
  readonly omittedMessageCount: number;
  /** Entries that carried no conversation text: system messages, tool-only or empty turns. */
  readonly skippedMessageCount: number;
}
export type WorkflowStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type ChatTurnState = "pending" | "completed" | "failed" | "cancelled";

export interface ChatAssistantResponseVersion {
  readonly version: number;
  readonly content: string;
  readonly timestamp: number;
  readonly supersedesVersion?: number | undefined;
}

/** A call/result pair stays attached to its canonical human turn during history selection. */
export interface ChatToolExchange {
  readonly call: Pick<NormalizedToolCall, "id" | "name" | "arguments"> & {
    /** Legacy transcript metadata may be read; current writers and public projections omit it. */
    readonly origin?: "runtime" | undefined;
  };
  readonly result?: ToolResultEnvelope | undefined;
  /** Bound server-owned draft receipts retained beside a cancelled result, never inside it. */
  readonly draftProgress?: Readonly<Record<string, unknown>> | undefined;
  /** Public request metadata only; values stay in the private credential vault. */
  readonly humanInput?: JiraHumanInputView | undefined;
  /** Counted progress of a running Keiko-driven draft batch (#4173); counts only, never text. */
  readonly batchProgress?: ChatToolBatchProgress | undefined;
  readonly approval?: ChatToolWriteApprovalView | undefined;
  /** Durable remote-effect knowledge is independent from transport cancellation or denial. */
  readonly mutationOutcome?: ConnectorMutationOutcome | undefined;
}
/** The phases of a Keiko-driven draft batch: grouping requirements, then drafting them in pages. */
export const CHAT_TOOL_BATCH_PHASES = ["outlining", "drafting", "complete"] as const;
export type ChatToolBatchPhase = (typeof CHAT_TOOL_BATCH_PHASES)[number];
/** The largest count a batch reports; a requirements inventory holds at most 5000 units. */
export const CHAT_TOOL_BATCH_COUNT_MAX = 5000;
/**
 * How far a draft batch has come: drafted issues of the planned issues and the requirements they
 * cover. Only the tool that runs a batch carries it, and only while or after it ran.
 */
export interface ChatToolBatchProgress {
  readonly phase: ChatToolBatchPhase;
  readonly draftedCount: number;
  readonly plannedCount: number;
  readonly coveredRequirementCount: number;
  readonly requirementCount: number;
  readonly failedCount: number;
}
/** The model-facing name of the tool that runs a draft batch. */
export const CHAT_TOOL_BATCH_TOOL_NAME = "jira_draft_batch";

function isBatchCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= CHAT_TOOL_BATCH_COUNT_MAX
  );
}

const BATCH_PROGRESS_KEYS = [
  "phase",
  "draftedCount",
  "plannedCount",
  "coveredRequirementCount",
  "requirementCount",
  "failedCount",
] as const;

function hasBatchProgressShape(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === BATCH_PROGRESS_KEYS.length &&
    BATCH_PROGRESS_KEYS.every((key) => keys.includes(key))
  );
}

/** A closed, self-consistent batch progress record. */
export function isChatToolBatchProgress(value: unknown): value is ChatToolBatchProgress {
  if (!hasBatchProgressShape(value)) return false;
  if (!(CHAT_TOOL_BATCH_PHASES as readonly unknown[]).includes(value.phase)) return false;
  const counts = BATCH_PROGRESS_KEYS.slice(1).map((key) => value[key]);
  if (!counts.every(isBatchCount)) return false;
  const progress = value as unknown as ChatToolBatchProgress;
  return (
    progress.draftedCount + progress.failedCount <= progress.plannedCount &&
    progress.coveredRequirementCount <= progress.requirementCount
  );
}

/**
 * A fact Keiko states about the answer a turn published (#4355): the answer claimed an effect its
 * own turn does not bear out and the correction could not remove the claim. The server states the
 * closed marker; the Chat words it from its message catalog, so no language is guessed here.
 */
export const CHAT_CLAIM_NOTICES = [
  "no-jira-create",
  "tool-call-not-executed",
  "no-jira-approval",
  "jira-report-not-generated",
] as const;
export type ChatClaimNotice = (typeof CHAT_CLAIM_NOTICES)[number];
export function isChatClaimNotice(value: unknown): value is ChatClaimNotice {
  return (CHAT_CLAIM_NOTICES as readonly unknown[]).includes(value);
}

/**
 * How many older tool results a turn's model continuation carried only as a compact summary, so the
 * conversation stays within the model's context window. Owner decision 2026-11-24: the person sees
 * it instead of the model silently losing detail; the full results stay in the transcript.
 */
export interface ChatToolContextElision {
  readonly elidedResultCount: number;
}
export function isChatToolContextElision(value: unknown): value is ChatToolContextElision {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (Object.keys(value).length !== 1 || !("elidedResultCount" in value)) return false;
  const count = value.elidedResultCount;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0;
}

/**
 * Why a Chat tool turn ended before the model gave its own answer (#4175, #4355). One closed
 * vocabulary: the server's ending function writes it to the `chat.tool-turn.ended` log line and to
 * the transcript from the same value, and the Chat words each member from its message catalog.
 */
export const CHAT_TOOL_TURN_END_REASONS = [
  "budget-exhausted",
  "deadline",
  "authority-invalid",
  "authentication-failed",
  "tool-failure",
  "output-exhausted",
  "context-overflow",
  "tool-not-offered",
  "model-failure",
] as const;
export type ChatToolTurnEndReason = (typeof CHAT_TOOL_TURN_END_REASONS)[number];
export function isChatToolTurnEndReason(value: unknown): value is ChatToolTurnEndReason {
  return (CHAT_TOOL_TURN_END_REASONS as readonly unknown[]).includes(value);
}

/** The state a backlog-draft item carried when its turn ended. */
export const CHAT_TURN_END_ITEM_STATES = [
  "created",
  "existing",
  "failed",
  "uncertain",
  "skipped",
  "excluded",
  "pending",
] as const;
export type ChatTurnEndItemState = (typeof CHAT_TURN_END_ITEM_STATES)[number];

/**
 * One receipt of an ended turn: the tool, the issue key (or key range) Jira acknowledged, and for a
 * backlog-draft item its position and state. Facts only, no text, so any language can word it.
 */
export interface ChatTurnEndReceipt {
  readonly tool: string;
  readonly key?: string | undefined;
  /** 1-based position of a draft item that has no key. */
  readonly item?: number | undefined;
  readonly state?: ChatTurnEndItemState | undefined;
}
export const CHAT_TURN_END_RECEIPTS_MAX = 1000;
const CHAT_TURN_END_TEXT_MAX = 600;
const CHAT_TURN_END_KEYS = [
  "reason",
  "answer",
  "completed",
  "unconfirmed",
  "unsettled",
  "notDone",
  "moreCount",
  "readCount",
  "refusedCount",
] as const;
const CHAT_TURN_END_RECEIPT_KEYS: ReadonlySet<string> = new Set(["tool", "key", "item", "state"]);

/**
 * How a turn ended early, as closed facts (#4355): the reason and the receipts its deterministic
 * answer lists. The stored English answer stays the fallback for exports and older clients.
 */
export interface ChatToolTurnEnd {
  readonly reason: ChatToolTurnEndReason;
  /**
   * Fingerprint of the stored English ending this record was built with. The Chat words the ending
   * only for an answer whose stored text still matches it, so a record that outlived its answer
   * (a failed clearing write) can never replace a real model answer.
   */
  readonly answer: string;
  /** Writes Jira acknowledged. */
  readonly completed: readonly ChatTurnEndReceipt[];
  /** Writes sent whose outcome is not confirmed. */
  readonly unconfirmed: readonly ChatTurnEndReceipt[];
  /** Calls started but never settled. */
  readonly unsettled: readonly ChatTurnEndReceipt[];
  /** Draft items refused, blocked or not started. */
  readonly notDone: readonly ChatTurnEndReceipt[];
  /** Receipts beyond the per-list bound, over all four lists. */
  readonly moreCount: number;
  readonly readCount: number;
  readonly refusedCount: number;
}

/**
 * A short fingerprint of an answer's text: its length and a 32-bit FNV-1a over the code point at each UTF-16 index.
 * It binds a stored ending record to the exact text it describes; it is not a security digest and
 * never leaves the machine. One definition, used by the server that writes it and the Chat that
 * compares it.
 */
export function chatTurnEndAnswerFingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ (text.codePointAt(index) ?? 0), 0x01000193) >>> 0;
  }
  return `${String(text.length)}:${hash.toString(16).padStart(8, "0")}`;
}
const CHAT_TURN_END_ANSWER_PATTERN = /^\d{1,9}:[0-9a-f]{8}$/u;

function isTurnEndText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= CHAT_TURN_END_TEXT_MAX;
}
function isTurnEndCount(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}
function isTurnEndReceiptDetail(entry: Record<string, unknown>): boolean {
  return (
    (entry.key === undefined || isTurnEndText(entry.key)) &&
    (entry.item === undefined || (isTurnEndCount(entry.item, 1_000_000) && entry.item > 0)) &&
    (entry.state === undefined ||
      (CHAT_TURN_END_ITEM_STATES as readonly unknown[]).includes(entry.state))
  );
}
function isTurnEndReceipt(value: unknown): value is ChatTurnEndReceipt {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    Object.keys(entry).every((key) => CHAT_TURN_END_RECEIPT_KEYS.has(key)) &&
    isTurnEndText(entry.tool) &&
    isTurnEndReceiptDetail(entry)
  );
}
function isTurnEndReceiptList(value: unknown): value is readonly ChatTurnEndReceipt[] {
  return (
    Array.isArray(value) &&
    value.length <= CHAT_TURN_END_RECEIPTS_MAX &&
    value.every(isTurnEndReceipt)
  );
}
const CHAT_TURN_END_LISTS = ["completed", "unconfirmed", "unsettled", "notDone"] as const;
const CHAT_TURN_END_COUNTS = ["moreCount", "readCount", "refusedCount"] as const;
function hasTurnEndShape(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === CHAT_TURN_END_KEYS.length &&
    CHAT_TURN_END_KEYS.every((key) => keys.includes(key))
  );
}
/** A closed, bounded ending record; anything else is not one (exact keys, closed reason). */
export function isChatToolTurnEnd(value: unknown): value is ChatToolTurnEnd {
  return (
    hasTurnEndShape(value) &&
    isChatToolTurnEndReason(value.reason) &&
    typeof value.answer === "string" &&
    CHAT_TURN_END_ANSWER_PATTERN.test(value.answer) &&
    CHAT_TURN_END_LISTS.every((key) => isTurnEndReceiptList(value[key])) &&
    CHAT_TURN_END_COUNTS.every((key) => isTurnEndCount(value[key], 1_000_000_000))
  );
}

/** Why an answer that was kept is not a finished one. */
export const CHAT_CUT_ANSWER_REASONS = ["length"] as const;
export type ChatCutAnswerReason = (typeof CHAT_CUT_ANSWER_REASONS)[number];
/** At most one record per response version of one turn. */
export const CHAT_CUT_ANSWERS_MAX = 50;
/**
 * One answer of this turn that the model did not finish, bound to its exact text by
 * {@link chatTurnEndAnswerFingerprint}. The text itself is kept; whoever hands it on reads this
 * record: the Chat, the coding handoff, the model history, summaries and recalled excerpts, the
 * Git change description and memory learning. Grounded answers do not carry it.
 */
export interface ChatCutAnswer {
  readonly reason: ChatCutAnswerReason;
  readonly answer: string;
}

export function isChatCutAnswer(value: unknown): value is ChatCutAnswer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    Object.keys(entry).length === 2 &&
    (CHAT_CUT_ANSWER_REASONS as readonly unknown[]).includes(entry.reason) &&
    typeof entry.answer === "string" &&
    CHAT_TURN_END_ANSWER_PATTERN.test(entry.answer)
  );
}

/**
 * The fingerprint of an answer as the store keeps it: a lone surrogate, as a cut can leave one, is
 * stored as U+FFFD, so both sides of the comparison read it that way.
 */
export function chatCutAnswerFingerprint(text: string): string {
  return chatTurnEndAnswerFingerprint(text.replace(/\p{Cs}/gu, "\uFFFD"));
}

/** The reason `text` was cut, when the turn's records say this exact text was. */
export function chatCutAnswerReason(
  cutAnswers: readonly ChatCutAnswer[] | undefined,
  text: string,
): ChatCutAnswerReason | undefined {
  if (cutAnswers === undefined) return undefined;
  const fingerprint = chatCutAnswerFingerprint(text);
  return cutAnswers.find((entry) => entry.answer === fingerprint)?.reason;
}

export interface ChatToolTranscript {
  readonly schemaVersion: 1;
  readonly exchanges: readonly ChatToolExchange[];
  /** Absent unless the published answer carries a claim the turn does not bear out. */
  readonly claimNotice?: ChatClaimNotice | undefined;
  /** Absent unless the turn ended early; the stored answer is then its English rendering. */
  readonly turnEnd?: ChatToolTurnEnd | undefined;
  /** Absent unless an answer of this turn is stored unfinished. */
  readonly cutAnswers?: readonly ChatCutAnswer[] | undefined;
  /** Absent unless older tool results reached the model only as a summary. */
  readonly contextElision?: ChatToolContextElision | undefined;
  /** Latest update retained for older clients and the existing consent event. */
  readonly readGrant?: ChatToolReadGrantView | undefined;
  /** At most one current disclosure per source kind; older transcripts contain only readGrant. */
  readonly readGrants?: readonly ChatToolReadGrantView[] | undefined;
}

/** One file the person sent with a question, as the conversation shows it: never its bytes. */
export interface ChatMessageAttachmentWire {
  readonly id: string;
  readonly kind: "image" | "document";
  /** Absent for an image sent before names were kept. */
  readonly name?: string | undefined;
  readonly sizeBytes: number;
  /** The document's text was cut when it was read. */
  readonly truncated?: true | undefined;
}

export interface ChatMessage {
  /** What the person sent with this question, in the order pictures, documents. */
  readonly attachments?: readonly ChatMessageAttachmentWire[] | undefined;
  /** Private stored prompt metadata. Browser response projections omit it; content is the draft. */
  readonly documentContext?: readonly ConversationDocumentContextWire[] | undefined;
  readonly toolTranscript?: ChatToolTranscript | undefined;
  readonly id: string;
  readonly chatId: string;
  readonly role: ChatRole;
  readonly content: string;
  readonly timestamp: number;
  // Path/body-free scoped digest of a canonical client turn. It lets the browser reconcile one
  // exact durable user row after a failed request without exposing the caller's raw turn identity.
  readonly canonicalTurnRef?: string | undefined;
  // State-only lifecycle projection for a canonical user turn or an interrupted assistant
  // answer. Provider details and transcript bodies never ride this field.
  readonly turnState?: ChatTurnState | undefined;
  // Regeneration preserves every assistant body under the same stable message identity. The
  // monotonic version relationship is explicit; diagnostics and evidence consume only these
  // numeric/opaque coordinates, never the version bodies.
  readonly responseVersion?: number | undefined;
  readonly supersedesResponseVersion?: number | undefined;
  readonly responseVersions?: readonly ChatAssistantResponseVersion[] | undefined;
  readonly runId: string | undefined;
  readonly workflowId: string | undefined;
  readonly workflowStatus: WorkflowStatus | undefined;
  readonly shortResult: string | undefined;
  readonly taskType: string | undefined;
  readonly groundedAnswer?: GroundedAnswer | undefined;
}

export interface CreateChatOptions {
  readonly branchLabel?: string;
}

/** An opaque creation intent coalesces retries; it never grants chat or source authority. */
export function isDesktopChatCreationRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u.test(value);
}

export interface DesktopChatCreateRequestWire {
  readonly projectPath?: string | undefined;
  readonly title?: string | undefined;
  readonly modelId?: string | undefined;
  /** `modelId` is the model of the Chat that was open, not a model the person picked for this one. */
  readonly modelCarriedOver?: true | undefined;
  readonly creationRequestId?: string | undefined;
}

export interface UpdateProjectPatch {
  readonly name?: string;
  readonly favorite?: boolean;
}

// Issue #184 — `connectedScope: null` explicitly clears the binding; `undefined` (field absent)
// leaves it untouched. The BFF PATCH handler is responsible for validating each scopePath via
// isValidScopePath; this shape carries the post-validation values across the wire.
export interface UpdateChatPatch {
  /** Selection intent only; the server resolves and validates the current Pod generation. */
  readonly jiraPodId?: string | null;
  readonly githubPodId?: string | null;
  /** Explicit opt-in; requires the current ready Pod and scope identity. */
  readonly jiraAdministrationEnabled?: boolean;
  readonly toolMode?: CodingWorkbenchMode;
  /** Selection intent: server names, or null to offer every enabled server again. */
  readonly mcpServers?: readonly string[] | null;
  /**
   * When supplied, reject any patch if its scope identity is stale, including title-only,
   * status-only and precondition-only updates. This precondition never grants source access.
   */
  readonly expectedGroundingScopeIdentity?: string;
  readonly title?: string;
  readonly selectedModel?: string;
  readonly branchLabel?: string;
  readonly status?: "open" | "closed";
  // Epic #532 — set `connectedScopes` to bind a list of sources (null clears ALL). Back-compat:
  // `connectedScope` is still accepted and is treated as a 1-element list. When a caller supplies
  // both, `connectedScopes` wins. As with the single field, `undefined` (absent) leaves the
  // binding untouched while `null` explicitly clears it.
  readonly connectedScopes?: readonly ChatConnectedScope[] | null;
  readonly connectedScope?: ChatConnectedScope | null;
  // Epic #189 — set `localKnowledgeScopes` to bind a list of connector sources (null clears ALL).
  // Back-compat: `localKnowledgeScope` is still accepted and is treated as a 1-element list. When a
  // caller supplies both, `localKnowledgeScopes` wins. As with the single field, `undefined`
  // (absent) leaves the binding untouched while `null` explicitly clears it.
  readonly localKnowledgeScopes?: readonly ChatLocalKnowledgeScope[] | null;
  readonly localKnowledgeScope?: ChatLocalKnowledgeScope | null;
  // Issue #3400 — set `gitChangeScopes` to bind a list of Git-change scope entries (null clears
  // ALL). No legacy single-source field exists for this scope kind. `undefined` (absent) leaves
  // the binding untouched; every entry is server-issued (git-change route handlers only — never
  // accepted verbatim from an arbitrary PATCH caller without server-side re-validation).
  readonly gitChangeScopes?: readonly ChatGitChangeScope[] | null;
}

export interface NewChatMessage {
  readonly documentContext?: readonly ConversationDocumentContextWire[] | undefined;
  readonly chatId: string;
  readonly role: ChatRole;
  readonly content: string;
  readonly timestamp: number;
  readonly runId: string | undefined;
  readonly workflowId: string | undefined;
  readonly workflowStatus: WorkflowStatus | undefined;
  readonly shortResult: string | undefined;
  readonly taskType: string | undefined;
  readonly groundedAnswer?: GroundedAnswer | undefined;
}

// Issue #66 — partial PATCH for a run-summary system message. Every field is independently
// optional; an empty patch is an error (the route returns INVALID_REQUEST). The store re-runs
// the same redact-then-truncate pipeline as createMessage when shortResult is present.
export interface UpdateChatMessagePatch {
  readonly workflowStatus?: WorkflowStatus;
  readonly shortResult?: string;
  readonly taskType?: string;
}

// ─── Project availability projection (BFF /api/projects) ──────────────────────────
// availability is DERIVED at read time by the server (issue #62 ADR-0013); the wire
// shape carries it as a plain boolean.

/**
 * Why the read surface refuses a project folder, as a closed value that names no path: the deny list
 * (a tool's own state area), Keiko's program folder or any installation's payload (ADR-0121 D9), or
 * a name the operating system could not give (a parent that became inaccessible).
 */
export type ProjectReadDenial =
  | "deny-list"
  | "program-folder"
  | "installation-payload"
  | "keiko-data-folder"
  | "unresolvable-name";

export interface ProjectWithAvailability extends Project {
  readonly available: boolean;
  // A project row is not sufficient authority for workspace capabilities. Governed consumers
  // admit only explicit `true`; `false` or an absent field fails closed and requires reconnection.
  readonly workspaceAvailable?: boolean;
  /** Canonical execution root verified against this registration’s current workspace membership. */
  readonly workspaceRoot?: string;
  // `false` when the Files and Git routes refuse this folder (a tool's own state area): the project
  // stays listed and can be chosen, but the shell never offers it as the starting project (#4371).
  // Absent reads as readable.
  readonly readable?: boolean;
  // Why `readable` is false; absent when the folder is readable. Only `unresolvable-name` may be a
  // person's own repository, so repository lists keep that row listed and removable (#4667).
  readonly readDenial?: ProjectReadDenial;
}

// ─── Chat status (BFF wire — mirror of UiStore Chat["status"]) ───────────────────

export type ChatStatus = "open" | "closed";

// PATCH body for /api/chats/messages?id=... (issue #66)
export interface PatchChatMessageBody {
  readonly workflowStatus?: WorkflowStatus;
  readonly shortResult?: string;
  readonly taskType?: string;
}

export interface PatchMessageResponse {
  readonly message: ChatMessage;
}

export interface ProjectsResponse {
  readonly projects: readonly ProjectWithAvailability[];
}

export interface ProjectResponseWarning {
  readonly code: "PROJECT_TRUST_GRANT_FAILED";
  readonly message: string;
  readonly correlationId: string;
}

export interface ProjectResponse {
  readonly project: ProjectWithAvailability;
  readonly warning?: ProjectResponseWarning | undefined;
  /**
   * A clone through a Pod connection skipped configured checkout filters (Git LFS), so large files
   * may be pointer files until the person fetches them.
   */
  readonly notice?: "filters-skipped" | undefined;
}

export interface ChatsResponse {
  readonly chats: readonly Chat[];
}

/** Body-free projection of the selected model's usable conversation window. */
/**
 * One share of the model's context window, in stacking order. The set is closed per contract
 * version and grows additively (MCP tools and other tool catalogs are planned as new ids):
 *   system            — Keiko's system instructions for the chat's mode
 *   summary           — compacted earlier conversation (a checkpoint or the pending compaction)
 *   messages          — the conversation messages the next request carries verbatim
 *   knowledge         — retrieved Knowledge Pod / folder excerpts (never compacted; trimmed by rank)
 *   free              — room left before automatic compaction starts
 *   compaction-buffer — remaining conversation capacity above its automatic-compaction threshold
 *   source-capacity   — additional usable input reserved for freshly retrieved grounded sources
 *   input-capacity-unavailable — window capacity excluded by the independent input ceiling
 *   output-reserve    — tokens reserved for the answer
 *   safety-margin     — estimation headroom that is never planned for input
 */
export type ChatContextSegmentId =
  | "skill"
  | "tools"
  | "system"
  | "summary"
  | "messages"
  | "knowledge"
  | "free"
  | "compaction-buffer"
  | "source-capacity"
  | "input-capacity-unavailable"
  | "output-reserve"
  | "safety-margin";

export interface ChatContextSegmentWire {
  readonly id: ChatContextSegmentId;
  readonly tokens: number;
  /** Items behind the share: messages, compacted messages, or references sent. */
  readonly count?: number | undefined;
}

/**
 * One connector a Chat offers its model: a configured MCP server or the bound Jira Pod. `toolCount`
 * and `tokens` are the tool definitions it adds to every tool-capable request; both are absent while
 * its tools are not known yet (an MCP server that is not connected contributes nothing until a
 * turn or Settings connects it). `name` is the server name, or the Pod's display name when the
 * server can resolve it.
 */
export interface ChatContextConnectorWire {
  readonly kind: "mcp" | "jira" | "github" | "knowledge";
  readonly name?: string | undefined;
  readonly toolCount?: number | undefined;
  readonly tokens?: number | undefined;
}

export interface ChatContextStatusWire {
  /** The Chat's active connectors; absent when it has none. */
  readonly connectors?: readonly ChatContextConnectorWire[] | undefined;
  readonly protectedSkill?:
    | {
        readonly reference: import("./markdown-skills.js").MarkdownSkillReference;
        readonly selectionRevision: number;
        readonly estimatedTokens: number;
      }
    | undefined;
  readonly modelId: string;
  readonly contextWindowTokens: number;
  /** Optional independently declared input ceiling of the selected model. */
  readonly inputLimitTokens?: number | undefined;
  /**
   * The gateway declared no window for this model and Keiko has not measured it yet, so the window
   * above is the planning assumption, replaced automatically once the provider states its window.
   */
  readonly contextWindowAssumed?: boolean | undefined;
  readonly inputBudgetTokens: number;
  readonly reservedOutputTokens: number;
  readonly safetyMarginTokens: number;
  readonly estimatedInputTokens: number;
  readonly canCompact: boolean;
  readonly compaction?:
    | {
        readonly tokensBefore: number;
        readonly tokensAfter: number;
        readonly tokensSaved: number;
        readonly messagesCompacted: number;
      }
    | undefined;
  /**
   * The stored history has reached the automatic-compaction threshold: the next request compacts it
   * to `tokensAfter` before sending. `estimatedInputTokens` already reports that projection, so the
   * meter shows what the next request carries, never the raw stored history.
   */
  readonly pendingCompaction?:
    | {
        readonly tokensBefore: number;
        readonly tokensAfter: number;
        readonly messagesCompacted: number;
      }
    | undefined;
  /**
   * The retrieved-source share of the chat's latest grounded request. While the chat is grounded,
   * `estimatedInputTokens` includes `tokens` as the expected share of the next question (the
   * request itself trims sources to fit, so the estimate is capped at the input budget).
   */
  readonly knowledgeSources?:
    | {
        readonly tokens: number;
        readonly sentReferenceCount: number;
        readonly availableReferenceCount: number;
      }
    | undefined;
  /**
   * The complete size of the chat's latest grounded request, provider-measured when reported.
   * `estimatedTokens` is Keiko's own admission estimate of that request — the unit every share in
   * `segments` uses — present beside a measurement so the meter can state both.
   */
  readonly lastRequest?:
    | {
        readonly promptTokens: number;
        readonly measured: boolean;
        readonly estimatedTokens?: number | undefined;
      }
    | undefined;
  /**
   * The whole window broken down into its shares; the tokens sum to `contextWindowTokens`.
   * Absent from servers that predate the breakdown.
   */
  readonly segments?: readonly ChatContextSegmentWire[] | undefined;
  /** The bounded conversation lane in a grounded chat; sources use the remaining usable input. */
  readonly conversationInputBudgetTokens?: number | undefined;
  /** Input tokens at which Keiko compacts its conversation lane before the next request (90 %). */
  readonly autoCompactionAtTokens?: number | undefined;
  /**
   * True while the probe that asks the deployment for its undeclared window is still running: the
   * meter reads the status again until the answer is in, instead of keeping the assumption.
   */
  readonly contextWindowProbePending?: boolean | undefined;
}

export interface ChatResponse {
  readonly chat: Chat;
}

export interface PurgeChatRequest {
  readonly projectPath: string;
  readonly confirmation: {
    readonly chatId: string;
    readonly irreversible: true;
  };
}

export interface MessagesResponse {
  readonly messages: readonly ChatMessage[];
  /** Present while the conversation has rows before this page; read them with `before`. */
  readonly earlierCursor?: string;
  readonly handoffTurn?: Pick<ChatToolTranscript, "claimNotice" | "turnEnd" | "cutAnswers">;
}

export interface MessageResponse {
  readonly message: ChatMessage;
}

// ─── Desktop chat bootstrap (BFF /api/desktop/chat/bootstrap) ─────────────────────

export interface DesktopChatBootstrapResponse {
  readonly project: ProjectWithAvailability;
  readonly chat: Chat;
  readonly messages: readonly ChatMessage[];
  readonly projects: readonly ProjectWithAvailability[];
  readonly chats: readonly Chat[];
}

// Usage metadata sent on the desktop chat send response (mirror of gateway UsageMetadata's
// stable subset — the BFF projection only keeps fields the UI consumes; kept inline here so
// callers don't need to cross into gateway.ts which carries the credential-bearing types).
export interface DesktopChatSendUsage {
  readonly requestId: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly latencyMs: number;
}

export interface ConversationMemoryScopeContextWire {
  readonly userId: string;
  readonly workspaceId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly conversationId?: string | undefined;
}

// The product surface a canonical turn originated on, so a capture made during a spoken turn can be
// attributed to Voice in the Memory Journal (Issue #2550). Realtime Voice deliberately never routes
// its transcript through the control socket — every settled spoken final is answered by the same
// canonical chat pipeline as a typed turn (voice-realtime.ts) — so the origin cannot be inferred
// server-side and must be declared here. Absent means the historical desktop-chat origin, keeping an
// un-migrated caller byte-identical.
export const CONVERSATION_MEMORY_CAPTURE_SURFACES = ["desktop", "voice"] as const;

export type ConversationMemoryCaptureSurfaceWire =
  (typeof CONVERSATION_MEMORY_CAPTURE_SURFACES)[number];

export function isConversationMemoryCaptureSurfaceWire(
  value: unknown,
): value is ConversationMemoryCaptureSurfaceWire {
  return (
    typeof value === "string" &&
    (CONVERSATION_MEMORY_CAPTURE_SURFACES as readonly string[]).includes(value)
  );
}

export interface ConversationMemoryRequestWire {
  readonly enabled?: boolean | undefined;
  readonly budgetTokens?: number | undefined;
  readonly mode?: CodingWorkbenchMode | undefined;
  readonly surface?: ConversationMemoryCaptureSurfaceWire | undefined;
  readonly context: ConversationMemoryScopeContextWire;
}

export interface MemoryAutonomyPolicyWire {
  readonly requestedMode: CodingWorkbenchMode;
  readonly effectiveMode: CodingWorkbenchMode;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly revision: number;
}

export interface UpdateMemoryAutonomyPolicyWire {
  readonly requestedMode: CodingWorkbenchMode;
  readonly expectedRevision: number;
}

export function parseUpdateMemoryAutonomyPolicyWire(
  value: unknown,
): UpdateMemoryAutonomyPolicyWire | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  return isCodingWorkbenchMode(candidate.requestedMode) &&
    Number.isSafeInteger(candidate.expectedRevision) &&
    Number(candidate.expectedRevision) >= 0
    ? {
        requestedMode: candidate.requestedMode,
        expectedRevision: Number(candidate.expectedRevision),
      }
    : undefined;
}

/**
 * Whether this release offers MemoriaViva (owner decision 2026-12-18, #4846). While it is not
 * offered, the interface hides every way in and the server's operator switch is off unless the
 * operator sets `KEIKO_MEMORY=on`, so no path recalls or learns memory, whatever a person chose
 * earlier. Stored memory stays untouched. This is the one place that decides it.
 */
export function isMemoriaVivaOffered(): boolean {
  return false;
}

export type MemoryOperatorSwitchState = "on" | "off" | "invalid";
export type MemorySwitchDecider = "operator" | "person" | "chat" | "none";

export interface MemoryEnablementWire {
  readonly operator: MemoryOperatorSwitchState;
  readonly person: boolean;
  /** An unreadable preference fails closed. */
  readonly personUnreadable?: true;
  /** Present when the caller supplied the Chat's own opt-in. */
  readonly chat?: boolean;
  readonly effective: boolean;
  readonly decidedBy: MemorySwitchDecider;
}

export interface UpdateMemoryEnablementWire {
  readonly enabled: boolean;
}

export function parseUpdateMemoryEnablementWire(
  value: unknown,
): UpdateMemoryEnablementWire | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).length !== 1) return undefined;
  return typeof candidate.enabled === "boolean" ? { enabled: candidate.enabled } : undefined;
}

/**
 * The GitHub issue reader's authorization for the currently selected repository (#3385).
 *
 * `repositoryId` is the content-free identity the task workspace derives; no path, remote or
 * credential crosses this boundary. `revision` is the server-owned counter a client echoes back so a
 * stale grant cannot overwrite a newer revocation.
 */
export interface GitHubIssueReaderAuthorizationWire {
  readonly repositoryId: string;
  readonly authorized: boolean;
  readonly revision: number;
}

export interface UpdateGitHubIssueReaderAuthorizationWire {
  /**
   * Which repository the grant applies to, as its registered project path.
   *
   * The caller names it because the server has no reliable notion of "the current repository": the
   * launch path is a start-up snapshot that opening another repository never updates, so resolving
   * from it stored a grant against the wrong repository. It is intent, not authority — the server
   * accepts the value only if it is already a registered project, and derives the content-free
   * repository identity itself, so a request can neither invent a path nor reach a repository the
   * user has not opened.
   */
  readonly repositoryPath: string;
  readonly authorized: boolean;
  readonly expectedRevision: number;
}

/**
 * How the runs of one project work on Windows: inside Keiko's sandbox without a shell, or under the
 * same conditions as OpenCode alone, with a shell.
 */
export const WINDOWS_RUN_CHOICES = ["sandbox", "standalone"] as const;
export type WindowsRunChoice = (typeof WINDOWS_RUN_CHOICES)[number];

/** `offered: false` means this installation has one way only, so there is nothing to choose or show. */
export type WindowsRunChoiceWire =
  | { readonly offered: false }
  | {
      readonly offered: true;
      readonly repositoryId: string;
      readonly choice: WindowsRunChoice;
      readonly revision: number;
      /** Names the folder that is at the project's place now, when Keiko can tell. */
      readonly folder?: string;
    };

export interface UpdateWindowsRunChoiceWire {
  /** The registered project path; intent only, exactly as for the GitHub grant above. */
  readonly repositoryPath: string;
  readonly choice: WindowsRunChoice;
  readonly expectedRevision: number;
  /** The `folder` the person was shown. "standalone" is refused for any other. */
  readonly folder?: string;
}

const WINDOWS_RUN_CHOICE_UPDATE_KEYS: ReadonlySet<string> = new Set([
  "repositoryPath",
  "choice",
  "expectedRevision",
  "folder",
]);

const MAX_WINDOWS_RUN_CHOICE_FOLDER_CHARS = 128;

function isShownFolder(value: unknown): value is string | undefined {
  return (
    value === undefined ||
    (typeof value === "string" &&
      value.length > 0 &&
      value.length <= MAX_WINDOWS_RUN_CHOICE_FOLDER_CHARS)
  );
}

const AUTHORIZATION_UPDATE_KEYS: ReadonlySet<string> = new Set([
  "repositoryPath",
  "authorized",
  "expectedRevision",
]);

// Transport bound only: a non-empty, NUL-free string of at most this many UTF-16 code units.
// Whether the value is an absolute, registered project path is deliberately not judged here — the
// server's registration check owns path semantics (#3385).
export const MAX_GITHUB_ISSUE_READER_REPOSITORY_PATH_CHARS = 4096;

function isBoundedRepositoryPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_GITHUB_ISSUE_READER_REPOSITORY_PATH_CHARS &&
    !value.includes("\0")
  );
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isWindowsRunChoice(value: unknown): value is WindowsRunChoice {
  const choices: readonly unknown[] = WINDOWS_RUN_CHOICES;
  return choices.includes(value);
}

export function parseUpdateWindowsRunChoiceWire(
  value: unknown,
): UpdateWindowsRunChoiceWire | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { repositoryPath, choice, expectedRevision, folder } = value as Record<string, unknown>;
  if (Object.keys(value).some((key) => !WINDOWS_RUN_CHOICE_UPDATE_KEYS.has(key))) return undefined;
  if (!isShownFolder(folder)) return undefined;
  return isBoundedRepositoryPath(repositoryPath) &&
    isWindowsRunChoice(choice) &&
    isRevision(expectedRevision)
    ? { repositoryPath, choice, expectedRevision, ...(folder === undefined ? {} : { folder }) }
    : undefined;
}

export function parseUpdateGitHubIssueReaderAuthorizationWire(
  value: unknown,
): UpdateGitHubIssueReaderAuthorizationWire | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const extra = Object.keys(candidate).filter((key) => !AUTHORIZATION_UPDATE_KEYS.has(key));
  if (extra.length > 0 || !isBoundedRepositoryPath(candidate.repositoryPath)) return undefined;
  return typeof candidate.authorized === "boolean" &&
    Number.isSafeInteger(candidate.expectedRevision) &&
    Number(candidate.expectedRevision) >= 0
    ? {
        repositoryPath: candidate.repositoryPath,
        authorized: candidate.authorized,
        expectedRevision: Number(candidate.expectedRevision),
      }
    : undefined;
}

export interface ConversationMemoryContextEntryWire {
  readonly memoryId: string;
  readonly bodyExcerpt: string;
  readonly inclusionReason: string;
  readonly sourceKind: MemorySourceKind;
  readonly captureRationale?: string | undefined;
  readonly sensitivity: MemorySensitivity;
  readonly confidence: number;
  readonly status: MemoryStatus;
  readonly capturedAt: number;
  /**
   * Excerpts of the superseded values this memory replaced, nearest first (#4223), sent to the model
   * under the memory for a question about what held before. The answer marker shows `bodyExcerpt`.
   */
  readonly earlierValues?: readonly string[] | undefined;
}

/** One fact of the standing profile (#4228): supplied with every answer, not marked per answer. */
export interface ConversationStandingProfileEntryWire {
  readonly memoryId: string;
  readonly text: string;
}

/** An entry as shown by the personal memory window before question-specific recall. */
export interface PersonalMemoryProfileEntryWire extends ConversationStandingProfileEntryWire {
  readonly pinned: boolean;
}

/** A memory in the personal window, enriched with its source chat's current display title. */
export type MemoryWindowRecord = import("./memory-records.js").MemoryRecord & {
  readonly sourceChatTitle?: string;
};

export interface MemoryWindowClearPreviewWire {
  readonly count: number;
  readonly revision: string;
}

export type MemoryJournalForgetterSurfaceWire = "memory-center" | "chat-statement";

export interface ConversationStandingProfileWire {
  readonly entries: readonly ConversationStandingProfileEntryWire[];
  readonly tokens: number;
  /** Eligible facts the profile's entry or token cap left out. */
  readonly droppedCount?: number;
}

export interface ConversationMemoryContextWire {
  readonly enabled: boolean;
  readonly text: string;
  /** Memories retrieved for this question; the answer marker shows exactly these. */
  readonly memories: readonly ConversationMemoryContextEntryWire[];
  readonly budget: {
    readonly tokens: number;
    readonly used: number;
  };
  /** The person's standing profile, supplied with the system prompt of every answer. */
  readonly profile?: ConversationStandingProfileWire;
  /** How many candidate memories the relevance floor held back for this question. */
  readonly belowFloorCount?: number;
  /** The semantic floor this question's recall was judged against; absent without semantic scores. */
  readonly semanticFloor?: number;
  /** Standing profile facts this question is about: sent once, with the retrieved memories. */
  readonly profileRetrievedCount?: number;
}

/**
 * Whether a Coding run that is still live holds a forgotten memory's text: `certain` when its
 * provenance names the memory, `possible` when that provenance cannot name all its memory text.
 */
export type LiveCodingSessionMemoryHold = "certain" | "possible";

export type ConversationMemoryActionWire =
  | {
      readonly kind: "candidate";
      readonly proposalId: string;
      readonly body: string;
      readonly scopeLabel: string;
      readonly requiresApproval: boolean;
      // Fresh capture returns accepted. A persisted older turn can still contain a proposed action.
      readonly status: Extract<MemoryStatus, "proposed" | "accepted">;
      // True for a person's own clear statement, which the chat answers. Anything learned stays
      // invisible, even when its status is the same.
      readonly explicitStatement?: true;
    }
  | {
      readonly kind: "update";
      readonly memoryId: string;
      readonly bodyPatch?: string | undefined;
    }
  | {
      readonly kind: "forget";
      readonly memoryId: string;
      readonly requiresConfirmation: boolean;
      // True when the server has already forgotten the memory, so nothing is left to confirm.
      readonly forgotten?: boolean;
      // Set when a Coding run that is still live holds, or may hold, the memory: its running session
      // keeps that text until it ends, and the task's next continuation starts fresh (#4698 review).
      readonly liveCodingSessionKeeps?: LiveCodingSessionMemoryHold;
    }
  | {
      readonly kind: "rejected";
      readonly reason: string;
      // True when a person's own clear statement was refused, so the chat answers it.
      readonly explicitStatement?: true;
    };

export type ConversationMemoryCaptureOutcomeWire =
  | {
      readonly kind: "candidate";
      readonly proposal: MemoryProposal;
      readonly requiresApproval: boolean;
      // The proposal envelope is immutable and therefore retains initialStatus="proposed". This
      // server-owned field is the authoritative persisted state after the capture policy ran.
      readonly status: Extract<MemoryStatus, "proposed" | "accepted">;
    }
  | { readonly kind: "update"; readonly operation: MemoryUpdate }
  | {
      readonly kind: "forget";
      readonly operation: MemoryForget;
      readonly requiresConfirmation: boolean;
    }
  | { readonly kind: "supersession"; readonly operation: MemorySupersession }
  | { readonly kind: "rejected"; readonly reason: string };

export interface ConversationMemoryCaptureResponseWire {
  readonly outcomes: readonly ConversationMemoryCaptureOutcomeWire[];
}

export interface ConversationMemoryResultWire {
  readonly context: ConversationMemoryContextWire;
  readonly actions: readonly ConversationMemoryActionWire[];
}

export interface DesktopChatSendResponse {
  readonly chat: Chat;
  readonly messages: readonly ChatMessage[];
  readonly usage?: DesktopChatSendUsage;
  readonly memory?: ConversationMemoryResultWire;
  readonly attachmentDeliveries?: readonly ConversationImageDeliveryWire[];
  /**
   * What the prompt the model answered really carried of this turn's documents, in request order.
   * Absent when the turn had none, or when the server no longer knows (a replayed turn).
   */
  readonly documentDeliveries?: readonly ConversationDocumentDeliveryWire[];
}

/** The turn routes a page can carry; each may stay open for as long as its model works. */
export const CHAT_TURN_CARRIED_PATHS = [
  "/api/chats/messages/grounded",
  "/api/desktop/chat",
  "/api/desktop/chat/regenerate",
  "/api/desktop/chat/stream",
] as const;

export const DESKTOP_CHAT_STREAM_EVENT_TYPES = [
  "token",
  "done",
  "error",
  "cancelled",
  "tool-read-consent",
  "tool-write-approval",
  "tool-exchange",
  "model-status",
  "model-progress",
] as const;
export type DesktopChatStreamEventType = (typeof DESKTOP_CHAT_STREAM_EVENT_TYPES)[number];

export const DESKTOP_CHAT_STREAM_TERMINAL_EVENT_TYPES = ["done", "error", "cancelled"] as const;
export type DesktopChatStreamTerminalEventType =
  (typeof DESKTOP_CHAT_STREAM_TERMINAL_EVENT_TYPES)[number];

export interface DesktopChatStreamTokenEvent {
  readonly event: "token";
  readonly data: {
    readonly text: string;
  };
}

export interface DesktopChatStreamDoneEvent {
  readonly event: "done";
  readonly data: DesktopChatSendResponse;
}

export interface DesktopChatStreamErrorEvent {
  readonly event: "error";
  readonly data: {
    readonly code: string;
    readonly message: string;
    // RB-6 (GEN-OBS-CORRELATION-402): the request correlation id, so a failed streamed turn is
    // traceable to exactly one server-side diagnostic record. Optional and additive — the type guard
    // and existing frames that omit it are unaffected.
    readonly correlationId?: string;
  };
}

/**
 * What the gateway is doing for a turn that has not answered yet (owner decision 2026-12-12): the
 * model's gateway is overloaded or unavailable and Keiko keeps retrying (`retrying`), or the
 * gateway answered again after such a phase (`recovered`). A closed word only, never a provider
 * status or message, so the Chat can say calmly that Keiko waits instead of looking stuck.
 */
export const DESKTOP_CHAT_MODEL_STATUS_STATES = ["retrying", "recovered"] as const;
export type DesktopChatModelStatusState = (typeof DESKTOP_CHAT_MODEL_STATUS_STATES)[number];

/**
 * What a buffered Chat send or regeneration is doing while its request is open (Codex review
 * 2026-12-12): `retrying` while the gateway is overloaded or unavailable and Keiko keeps retrying,
 * `waiting` otherwise. The streamed turn hears the same through its `model-status` frames.
 */
export interface DesktopChatModelStatusView {
  readonly state: "retrying" | "waiting";
  /** What the sources of a grounded request delivered so far; absent while nothing did. */
  readonly deliveries?: readonly DesktopChatSourceDelivery[];
}

/**
 * One delivery from a connected source into an open buffered Chat request: the search of that
 * source returned `passages`. A file source is named by its connected root and paths, a knowledge
 * source by its pod or pod set. The window animates the connection it belongs to.
 */
export type DesktopChatSourceRef =
  | {
      readonly kind: "folder";
      readonly root: string;
      readonly relativePaths: readonly string[];
    }
  | { readonly kind: "capsule" | "capsule-set"; readonly id: string };

export interface DesktopChatSourceDelivery {
  /** Counts up per request, so a reader takes every delivery once. */
  readonly sequence: number;
  readonly source: DesktopChatSourceRef;
  readonly passages: number;
}

export interface DesktopChatStreamModelStatusEvent {
  readonly event: "model-status";
  readonly data: { readonly state: DesktopChatModelStatusState };
}

/** The largest model step number and character count a `model-progress` frame carries. */
export const DESKTOP_CHAT_MODEL_PROGRESS_MAX = 1_000_000_000;

/**
 * How far the model has got in the turn's current step (Codex review 2026-12-12): `step` counts the
 * turn's model calls from 1 (each tool round is one), `chars` the characters the model produced in
 * that step so far, answer and reasoning alike. Counts only, never text, sent at most twice a
 * second, so the Chat's speed indicator measures the model and not the redaction's paragraph
 * buffering or a tool round that publishes its answer only at its end.
 */
export interface DesktopChatStreamModelProgressEvent {
  readonly event: "model-progress";
  readonly data: { readonly step: number; readonly chars: number };
}

export interface DesktopChatStreamCancelledEvent {
  readonly event: "cancelled";
  readonly data: Readonly<Record<string, never>>;
}

export interface DesktopChatStreamReadConsentEvent {
  readonly event: "tool-read-consent";
  readonly data: { readonly messageId: string; readonly grant: ChatToolReadGrantView };
}

export interface DesktopChatStreamWriteApprovalEvent {
  readonly event: "tool-write-approval";
  readonly data: {
    readonly messageId: string;
    readonly call: ChatToolExchange["call"];
    readonly approval: ChatToolWriteApprovalView;
  };
}

/** A tool call as it starts and settles, so the human sees the turn's work while it happens. */
export interface DesktopChatStreamToolExchangeEvent {
  readonly event: "tool-exchange";
  readonly data: {
    readonly messageId: string;
    readonly exchange: Omit<ChatToolExchange, "approval">;
  };
}

export type DesktopChatStreamEvent =
  | DesktopChatStreamTokenEvent
  | DesktopChatStreamDoneEvent
  | DesktopChatStreamErrorEvent
  | DesktopChatStreamCancelledEvent
  | DesktopChatStreamReadConsentEvent
  | DesktopChatStreamWriteApprovalEvent
  | DesktopChatStreamToolExchangeEvent
  | DesktopChatStreamModelStatusEvent
  | DesktopChatStreamModelProgressEvent;

export type DesktopChatStreamTerminalEvent = Extract<
  DesktopChatStreamEvent,
  { readonly event: DesktopChatStreamTerminalEventType }
>;

export interface DesktopChatSendAbortContract {
  readonly buffered: "client-disconnect-aborts-model-call";
  readonly streaming: "client-disconnect-aborts-model-call";
  readonly streamingTerminalEvent: "cancelled";
}

export const DESKTOP_CHAT_SEND_ABORT_CONTRACT: DesktopChatSendAbortContract = {
  buffered: "client-disconnect-aborts-model-call",
  streaming: "client-disconnect-aborts-model-call",
  streamingTerminalEvent: "cancelled",
} as const;

export function isDesktopChatStreamTerminalEvent(
  value: DesktopChatStreamEvent,
): value is DesktopChatStreamTerminalEvent {
  return eventIsDesktopChatStreamTerminal(value.event);
}

export function eventIsDesktopChatStreamTerminal(
  event: DesktopChatStreamEventType,
): event is DesktopChatStreamTerminalEventType {
  return DESKTOP_CHAT_STREAM_TERMINAL_EVENT_TYPES.includes(
    event as DesktopChatStreamTerminalEventType,
  );
}

// Issue #148 — Safe document context extraction for conversation inputs.
// One wire entry per attached document the UI has extracted text from. The server passes the
// `text` field through into a structured prompt block — it does NOT re-extract from disk
// (the server-side modality guard is owned by issue #149). `displayName` is the file basename
// only; absolute filesystem paths NEVER cross this wire (AC #4 of issue #147).
export interface ConversationDocumentContextWire {
  readonly id: string;
  readonly displayName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly extractedBytes: number;
  readonly truncated: boolean;
  readonly truncationMarker?: string | undefined;
  readonly text: string;
}

// Issue #149 — descriptor for a single image/document attachment carried on the conversation
// send path. Only kind/mime/size metadata travels here; bytes are not on this wire. The server
// validator enforces modality + mime allowlist + per-attachment size cap before any model is
// invoked.
export interface ConversationAttachmentDescriptorWire {
  readonly id: string;
  readonly kind: "image" | "document";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  /** Opaque server-issued reference. It is never a filesystem path or bearer credential. */
  readonly attachmentRef?: string | undefined;
  readonly sha256?: string | undefined;
}

export const CONVERSATION_IMAGE_DELIVERY_INTENT = "deliver-images-to-selected-model" as const;
export type ConversationImageDeliveryIntent = typeof CONVERSATION_IMAGE_DELIVERY_INTENT;

export interface ConversationAttachmentUploadRequestWire {
  readonly projectPath: string;
  readonly chatId: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly contentBase64: string;
}

export interface ConversationAttachmentUploadResponseWire {
  readonly attachmentRef: string;
  readonly expiresAt: number;
}

export interface ConversationImageDeliveryWire {
  readonly id: string;
  readonly status: "delivered";
}

/** `omitted`: the document did not fit the model's input budget, so the model never saw it. */
export interface ConversationDocumentDeliveryWire {
  readonly id: string;
  /** Names the document also to a page that did not submit it, such as one opened after a reload. */
  readonly displayName: string;
  /** Its text was cut when it was read. */
  readonly truncated: boolean;
  readonly status: "delivered" | "omitted";
}

// The loopback endpoint every Keiko surface binds/dials (ADR-0011): one host and one
// default port shared by the BFF host (keiko-server re-exports these) and the CLI
// lifecycle/ui commands. Living in the contracts leaf lets the CLI resolve them
// without statically loading the full server module graph at process start
// (GEN-PERF-CLI-001 — that eager graph cost ~410ms on every `keiko` invocation).
export const UI_HOST = "127.0.0.1";
export const DEFAULT_UI_PORT = 1983;

// Issue #149 — canonical attachment allowlist + per-attachment ceiling + MIME classifier
// (GEN-DUP-SEMANTIC-013 / GEN-DUP-SEMANTIC-014). Both the keiko-ui composer (useChatSession)
// and the keiko-server conversation validator had re-declared this policy inline and drifted:
// the server accepted a 7-literal document superset the client did not. This adopts the
// SERVER's current superset as canonical so both sides classify identically. Since the owner
// decision of 2026-11-29 every non-image file is a document, delivered to a model as its text only;
// SVG is still denied as an image even though it is `image/*` because it is a script-carrying
// vector; the composers attach an SVG file as its XML text (`text/xml`) instead.
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024; // 8 MiB, per-attachment ceiling
/**
 * The most text one attached file contributes once Keiko has read it (owner decision 2026-11-29:
 * every format is accepted). It equals one Chat document context entry, so a read file is one entry.
 */
export const ATTACHMENT_TEXT_MAX_BYTES = 65_536;

/**
 * The text formats Keiko's attachment reader parses instead of taking them as they are: tables keep
 * whole rows, a page loses its markup. One list for the reader's format table and both composers,
 * so a file the reader parses is never read raw by the browser, whatever type the system names.
 */
export const ATTACHMENT_TEXT_PARSED_FORMATS = Object.freeze({
  csv: Object.freeze({
    extensions: Object.freeze(["csv", "tsv", "tab"] as const),
    mediaTypes: Object.freeze(["text/csv", "text/tab-separated-values"] as const),
  }),
  html: Object.freeze({
    extensions: Object.freeze(["html", "htm"] as const),
    mediaTypes: Object.freeze(["text/html", "application/xhtml+xml"] as const),
  }),
});

/**
 * The answer of `POST /api/desktop/chat/attachments/text`: the text of a file the browser cannot read
 * itself, or the closed reason no text came from it. `truncated` says the text was cut to
 * `ATTACHMENT_TEXT_MAX_BYTES` or the reader stopped early; the composer shows it, never silently.
 */
export interface AttachmentTextResponseWire {
  readonly outcome:
    | "extracted"
    | "oversized"
    | "unsupported-format"
    | "no-text-layer"
    | "malformed"
    | "encrypted"
    | "empty"
    | "timed-out";
  readonly format?: "docx" | "xlsx" | "pptx" | "pdf" | "html" | "csv" | "text" | undefined;
  readonly text?: string | undefined;
  readonly truncated?: boolean | undefined;
}

/** The request of `POST /api/desktop/chat/attachments/text`: one file's name, type and bytes. */
export interface AttachmentTextRequestWire {
  readonly name: string;
  readonly mimeType: string;
  readonly contentBase64: string;
}

// Canonical MIME values are ASCII and travel in bindings plus provider data URLs. 255 bytes is far
// above the registered values Keiko accepts while bounding attacker-controlled metadata everywhere.
export const MAX_ATTACHMENT_MIME_BYTES = 255;
export const ALLOWED_IMAGE_MIME_PREFIXES = ["image/"] as const;
// Keiko intentionally accepts a strict URI-unreserved subset of MIME's wider `token` grammar.
// Structured suffixes and other reserved characters remain unsupported until product policy
// explicitly admits them; broadening syntax here would also broaden the image/* allowlist.
const MIME_COMPONENT_PATTERN = /^[a-z0-9][a-z0-9._~-]*$/u;

/**
 * Returns the lowercase base media type without parameters. Malformed media types are refused so
 * callers can safely use the result in a structured transport such as an image data URL.
 */
export function normalizeAttachmentMime(mimeType: string): string | undefined {
  const [base] = mimeType.split(";", 1);
  if (base === undefined) return undefined;
  const normalized = base.trim().toLowerCase();
  if (normalized.length > MAX_ATTACHMENT_MIME_BYTES) return undefined;
  const parts = normalized.split("/");
  if (parts.length !== 2) return undefined;
  const [type, subtype] = parts;
  if (
    type === undefined ||
    subtype === undefined ||
    !MIME_COMPONENT_PATTERN.test(type) ||
    !MIME_COMPONENT_PATTERN.test(subtype)
  ) {
    return undefined;
  }
  return normalized;
}

export function classifyAttachmentMime(mimeType: string): "image" | "document" | "unsupported" {
  const normalized = normalizeAttachmentMime(mimeType);
  if (normalized === undefined) return "unsupported";
  // SVG is denied (script-carrying vector) even though it is image/*. The structured-suffix form
  // is already refused by the intentionally narrower normalizer above.
  if (normalized === "image/svg") return "unsupported";
  if (normalized.startsWith(ALLOWED_IMAGE_MIME_PREFIXES[0])) return "image";
  // Owner decision 2026-11-29: every other file is a document. A document reaches a model as its
  // text (read in the browser, or by `POST /api/desktop/chat/attachments/text` for any other format), so
  // its type no longer gates it; a file no reader yields text from is refused by that reader.
  return "document";
}

// Issue #148 — wire shape for POST /api/desktop/chat. Authored here (not inside keiko-server)
// so the UI and the server share a single source of truth for the send payload. Existing
// callers that omit `documentContext` or `attachments` keep working — both fields are optional
// and additive. `attachments` was already parsed and validated by the server (PR #367 review);
// this field exposes it on the typed wire so the UI compiles against the same surface.
// One canonical user turn is bounded by UTF-8 bytes, not transport fragments. Realtime Voice may
// produce a long provider-final transcript, and splitting that final into independent chat turns
// would create multiple assistant answers. The matching code-unit ceiling is a cheap first guard;
// the BFF enforces the byte ceiling authoritatively before admission.
export const MAX_DESKTOP_CHAT_INPUT_BYTES = 256_000;
// Keep the independent code-unit and UTF-8 byte ceilings explicit: callers must enforce both.
export const MAX_DESKTOP_CHAT_INPUT_CHARS = 256_000;
/** Scope and response revision for one private Chat handoff, without the response body. */
export interface CodingWorkbenchHandoffSource {
  readonly id: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly projectPath: string;
  readonly version: number;
  readonly turnUserMessageId?: string;
}

const WORKBENCH_HANDOFF_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const MAX_HANDOFF_REFERENCE_JSON_CHARS = 4_096;
const MAX_HANDOFF_PROJECT_PATH_CHARS = 1_024;

function handoffToken(value: unknown): value is string {
  return typeof value === "string" && WORKBENCH_HANDOFF_TOKEN.test(value);
}

function handoffProjectPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_HANDOFF_PROJECT_PATH_CHARS &&
    isLocalAbsolutePath(value) &&
    !hasControlCharacter(value)
  );
}

function handoffVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function handoffScope(
  projectPath: unknown,
  version: unknown,
): Pick<CodingWorkbenchHandoffSource, "projectPath" | "version"> | undefined {
  return handoffProjectPath(projectPath) && handoffVersion(version)
    ? { projectPath, version }
    : undefined;
}

function asHandoffCoordinates(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Canonical coordinates, in the order used to derive the pending review's owner binding. */
export function parseCodingWorkbenchHandoffSource(
  value: unknown,
): CodingWorkbenchHandoffSource | undefined {
  const coordinates = asHandoffCoordinates(value);
  if (coordinates === undefined) return undefined;
  const { id, chatId, messageId, projectPath, version, turnUserMessageId } = coordinates;
  if (!handoffToken(id) || !handoffToken(chatId) || !handoffToken(messageId)) return undefined;
  if (turnUserMessageId !== undefined && !handoffToken(turnUserMessageId)) return undefined;
  const scope = handoffScope(projectPath, version);
  if (scope === undefined) return undefined;
  const source = {
    id,
    chatId,
    messageId,
    ...scope,
    ...(turnUserMessageId === undefined ? {} : { turnUserMessageId }),
  };
  return JSON.stringify(source).length <= MAX_HANDOFF_REFERENCE_JSON_CHARS ? source : undefined;
}

/** The layout and private store accept only bounded JSON containing the closed coordinates. */
export function decodeCodingWorkbenchHandoffSource(
  value: unknown,
): CodingWorkbenchHandoffSource | undefined {
  if (typeof value !== "string" || value.length > MAX_HANDOFF_REFERENCE_JSON_CHARS)
    return undefined;
  try {
    return parseCodingWorkbenchHandoffSource(JSON.parse(value) as unknown);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Private composer/review text; never part of chat listings or model context. */
export interface ChatDraft {
  readonly text: string;
  readonly revision: number;
  /** Present only for a claimed Coding Workbench handoff review. */
  readonly handoffSource?: CodingWorkbenchHandoffSource;
  /** A canonical user turn already owns the submitted part of this private draft. */
  readonly submissionSettled?: true;
}
export interface ChatDraftUpdate {
  readonly text: string;
  readonly expectedRevision: number;
  readonly composerWrite?: ChatDraftComposerWrite;
}

/** An editor mutation and the length of a previously saved draft held before it. */
export interface ChatDraftComposerWrite {
  readonly id: string;
  readonly retainedChars: number;
}

/** Identifies the observed draft and any save of the exact submitted composer edit. */
export interface ChatDraftSubmission {
  readonly revision?: number;
  readonly writeId?: string;
}

export interface CodingWorkbenchHandoffResolution {
  readonly binding: string;
  readonly expectedReviewRevision: number;
  readonly action: "add" | "dismiss";
}

export interface CodingWorkbenchDraftUpdate extends ChatDraftUpdate {
  readonly handoff?: CodingWorkbenchHandoffResolution;
  readonly handoffClaim?: CodingWorkbenchHandoffSource;
  readonly closeHandoff?: true;
}

/** A private per-slot review holds its owner marker and, when edited, the owner's excerpt. */
export function codingWorkbenchHandoffReviewBinding(review: string): string | undefined {
  const match = /^([0-9a-f]{64})(?:\n|$)/u.exec(review);
  return match?.[1];
}

export function codingWorkbenchHandoffReceipt(binding: string): string {
  return `handoff-settled:${binding}`;
}

/** An empty review or canonical settlement marker can advance through the private Close CAS. */
export function codingWorkbenchHandoffReviewAllowsClose(text: string): boolean {
  if (text === "") return true;
  const binding = text.split(":", 2)[1];
  return (
    binding !== undefined &&
    codingWorkbenchHandoffReviewBinding(binding) === binding &&
    text === codingWorkbenchHandoffReceipt(binding)
  );
}

/**
 * The Coding Workbench window id that keys its private composer draft (ADR-0114 D1). The first
 * Workbench's window id is the type itself; each further Workbench (owner decision 2026-12-12) is
 * `coding-slot-<n>` for its slot. The key is a closed token, never a path or free text.
 */
export const CODING_WORKBENCH_DRAFT_WINDOW_ID = "coding";

/** The window id of the Coding Workbench that owns `slot`. */
export function codingWorkbenchWindowId(slot: number): string {
  return slot === 0 ? CODING_WORKBENCH_DRAFT_WINDOW_ID : `coding-slot-${String(slot)}`;
}

const FURTHER_WORKBENCH_WINDOW_ID = /^coding-slot-(?:[1-9]|1[0-5])$/u;

export function isCodingWorkbenchDraftWindowId(value: string): boolean {
  return value === CODING_WORKBENCH_DRAFT_WINDOW_ID || FURTHER_WORKBENCH_WINDOW_ID.test(value);
}

const WORKBENCH_HANDOFF_DRAFT_SLOT = /^coding-handoff-slot-(?:\d|1[0-5])$/u;

export function isCodingWorkbenchHandoffDraftId(value: string): boolean {
  return WORKBENCH_HANDOFF_DRAFT_SLOT.test(value);
}

/** A separate private draft for the pending Chat excerpt in one existing Workbench slot. */
export function codingWorkbenchHandoffDraftId(slot: number): string {
  return `coding-handoff-slot-${String(slot)}`;
}

export function codingWorkbenchHandoffDraftIdForWindow(windowId: string): string | undefined {
  if (!isCodingWorkbenchDraftWindowId(windowId)) return undefined;
  const slot =
    windowId === CODING_WORKBENCH_DRAFT_WINDOW_ID
      ? 0
      : Number(windowId.slice("coding-slot-".length));
  return codingWorkbenchHandoffDraftId(slot);
}

const WORKBENCH_REQUEST_DRAFT = /^coding-request-([0-9a-z][0-9a-z-]{0,35})-[0-9a-f]{12}$/u;

/**
 * The private draft of a request a turn summary offered. It belongs to the saved task and the
 * checkout it was offered for, not to a window, and it leaves with its task.
 */
export function codingWorkbenchRequestDraftId(taskId: string, checkoutDigest: string): string {
  return `coding-request-${taskId}-${checkoutDigest.slice(0, 12)}`;
}

/** The saved task that owns a request draft, or undefined for any other draft. */
export function codingWorkbenchRequestDraftTask(draftId: string): string | undefined {
  return WORKBENCH_REQUEST_DRAFT.exec(draftId)?.[1];
}
export const MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS = 256;
export const GROUNDING_SCOPE_IDENTITY_PATTERN = /^gsi-v1:[0-9a-f]{64}$/u;

/**
 * Serializes the chat and client turn identifiers as one unambiguous, ordered JSON tuple. Both
 * fields remain distinct even when either contains commas, quotes, brackets, or other delimiter
 * characters. Callers hash the returned UTF-8 seed when they need a content-free reference.
 */
export function canonicalDesktopChatTurnReferenceSeed(
  chatId: string,
  clientTurnId: string,
): string {
  return JSON.stringify([chatId, clientTurnId]);
}

export function isGroundingScopeIdentity(value: unknown): value is string {
  return typeof value === "string" && GROUNDING_SCOPE_IDENTITY_PATTERN.test(value);
}

export interface DesktopChatSendRequestWire {
  readonly uiLanguage?: "en" | "de" | undefined;
  readonly githubReviewPublication?: GitHubReviewPublicationChoice | undefined;
  readonly chatId: string;
  readonly projectPath: string;
  readonly content: string;
  readonly modelId?: string | undefined;
  readonly memory?: ConversationMemoryRequestWire | undefined;
  readonly documentContext?: readonly ConversationDocumentContextWire[] | undefined;
  readonly attachments?: readonly ConversationAttachmentDescriptorWire[] | undefined;
  readonly attachmentIntent?: ConversationImageDeliveryIntent | undefined;
  readonly discussionMode?: DiscussionMode | undefined;
  /** Identifies the private composer edit submitted with this turn. */
  readonly draftSubmission?: ChatDraftSubmission | undefined;
  // Optional stable client identity for safe retry of one canonical chat turn. The server scopes it
  // to `chatId` and the normalized semantic turn (effective model, grounding/memory context, and
  // turn-local prompt inputs); buffered and streaming transports share that identity. Typed
  // Composer sends may omit it.
  readonly clientTurnId?: string | undefined;
  readonly expectedGroundingScopeIdentity?: string | undefined;
  /** Observed selection revision; null explicitly requires no active skill. Stale sends are refused. */
  readonly expectedSkillSelectionRevision?: number | null | undefined;
}

// ─── Gateway safe-config projection (BFF /api/gateway/config) ─────────────────────
// Sanitised mirror of GatewayConfig with NO apiKey / NO baseUrl / NO additionalHeaders.
// Authored here (not in gateway.ts) because the credential-bearing GatewayConfig in
// gateway.ts is server-only; this wire projection is what the UI receives.

export interface SafeProviderConfig {
  readonly modelId: string;
  readonly credentialHeaderName: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly retryBaseDelayMs: number;
}

export interface SafeCircuitBreakerConfig {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly halfOpenProbes: number;
}

// #2906 round 3 (KEIKO-0572 follow-up): the single source of VALUES for the gateway's default
// circuit breaker, not just its shape. keiko-model-gateway/src/config.ts's own
// DEFAULT_CIRCUIT_BREAKER_CONFIG derives its three exported numbers from this constant, and
// keiko-ui's gatewayConfigParsing.ts (which cannot import keiko-model-gateway directly -- ADR-0019
// reserves it for provider-SDK isolation) imports this SAME constant for its REBUILT_CIRCUIT_BREAKER
// literal instead of hand-copying the numbers. Previously each package independently restated
// `{ failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 }`, typed against
// SafeCircuitBreakerConfig so the SHAPE stayed compiler-checked while the VALUES could silently
// drift apart with no error anywhere.
export const DEFAULT_SAFE_CIRCUIT_BREAKER_CONFIG: SafeCircuitBreakerConfig = Object.freeze({
  failureThreshold: 5,
  cooldownMs: 30_000,
  halfOpenProbes: 2,
});

/** Wire mirror of the gateway's credential-free reranker projection (model-gateway config.ts). */
export interface SafeRerankerConfig {
  readonly modelId: string;
  readonly credentialHeaderName: string;
  readonly timeoutMs: number;
}

/** Credential-free model metadata and the startup observation already in progress. */
export interface GatewayModelsResponseWire {
  readonly models: ModelCapability[];
  /** The embedding model every Knowledge Pod, repository search and memory binds (#4821). */
  readonly embeddingModelId?: string;
  /** The model a new Chat starts with when none is named (#4842). */
  readonly newChatModelId?: string;
  readonly startupReadinessPending?: true;
}

/**
 * The coding model the person chose last (`GET /api/coding-workbench/model-choice`, #4849).
 * `choiceId` tells one stored choice from another without naming its model.
 */
export type CodingModelChoiceWire = { readonly choiceId?: string | undefined } & (
  | { readonly modelId: string | null; readonly removed?: never }
  /** A choice is stored, but its model is not configured now, so the server cannot name it. */
  | { readonly modelId: null; readonly removed: true }
);

export interface SafeGatewayConfig {
  readonly providers: readonly SafeProviderConfig[];
  readonly circuitBreaker: SafeCircuitBreakerConfig;
  readonly capabilities?: readonly ModelCapability[];
  readonly grounding?: GroundingLimits;
  readonly reranker?: SafeRerankerConfig;
}

// ─── Workflow descriptor wire shapes (BFF /api/workflows) ─────────────────────────
// The canonical WorkflowDescriptor and WorkflowInputSpec live in workflow-descriptor.ts; the BFF
// response envelope wires them up here. WorkflowInputType mirrors WorkflowInputSpec["type"] so the
// compact ExplainPlanInputSpec / VerifyInputSpec projections (which the BFF surfaces separately
// from the full descriptor list) can reuse the same literal union.

export type WorkflowInputType = "string" | "boolean" | "string[]" | "object";

// Backwards-compatible alias surfacing the canonical descriptor's modelSelectionOptions shape on
// its own so consumers can reference it independently. Structurally identical.
export interface WorkflowModelOptions {
  readonly arbitrary: boolean;
  readonly preferredCostClass: "low" | "medium" | "high";
}

export interface ExplainPlanInputSpec {
  readonly inputs: readonly {
    readonly name: string;
    readonly type: WorkflowInputType;
    readonly required: boolean;
  }[];
  readonly defaultLimits: Readonly<Record<string, unknown>>;
}

export interface VerifyInputSpec {
  readonly inputs: readonly {
    readonly name: string;
    readonly type: WorkflowInputType;
    readonly required: boolean;
  }[];
  readonly defaultLimits: Readonly<Record<string, unknown>>;
}

import type { WorkflowDescriptor } from "./workflow-descriptor.js";

export interface WorkflowsResponse {
  readonly descriptors: readonly WorkflowDescriptor[];
  readonly explainPlan: ExplainPlanInputSpec;
  readonly verify: VerifyInputSpec;
}

// ─── Agent input shapes (BFF /api/agents/* POST bodies) ───────────────────────────

export type AgentWorkflowId =
  "verify" | "explain-plan" | "unit-test-generation" | "bug-investigation";

export type UnitTestTargetKind = "file" | "module" | "changedFiles";

export interface AgentVerifyInput {
  readonly targetFiles?: readonly string[];
}

export interface AgentExplainPlanInput {
  readonly filePath: string;
  readonly question?: string;
}

export interface AgentUnitTestInput {
  readonly targetKind: UnitTestTargetKind;
  readonly filePath?: string;
  readonly moduleDir?: string;
  readonly filePaths?: readonly string[];
}

export interface AgentBugInvestigationInput {
  readonly description?: string;
  readonly failingOutput?: string;
  readonly stackTrace?: string;
  readonly targetFiles?: readonly string[];
}

// ─── Grounded Q&A (BFF POST /api/chats/messages/grounded — issue #185) ───────────
// Wire shapes for the grounded repository-aware Q&A pipeline. The server composes the
// connected-context layers (#179 search, #180 structural, #181 planner, #182 ranker,
// #183 assembler) into a single response that carries both the persisted message ids
// and a redacted citation list. The citation list is the UI-safe projection of the
// underlying ConnectedContextPack — never the raw excerpts.

export interface GroundedAskRequest {
  readonly uiLanguage?: "en" | "de" | undefined;
  readonly githubReviewPublication?: GitHubReviewPublicationChoice | undefined;
  readonly chatId: string;
  readonly content: string;
  /** Identifies the private composer edit submitted with this turn. */
  readonly draftSubmission?: ChatDraftSubmission | undefined;
  // Same semantic-turn idempotency contract as DesktopChatSendRequestWire. Reusing an id with a
  // different effective model, grounding scope, or memory request fails closed.
  readonly clientTurnId?: string | undefined;
  readonly expectedGroundingScopeIdentity?: string | undefined;
  /** Observed selection revision; null explicitly requires no active skill. Stale sends are refused. */
  readonly expectedSkillSelectionRevision?: number | null | undefined;
  // The browser sends the selected registry model id so grounded Q&A preserves the Conversation
  // Center model-selection guardrails instead of silently falling back to the chat's stored model.
  readonly modelId?: string | undefined;
  // Grounded repository/Knowledge-Pod turns use the same MemoriaViva request contract as ordinary
  // chat turns. Optional preserves byte-identical behavior for callers that do not enable memory.
  readonly memory?: ConversationMemoryRequestWire | undefined;
}

// Bounded-extraction document formats surfaced to the browser citation layer (Issue #1285).
// A normalized, content-free discriminator (not a file path or extracted text) so the UI can
// label DOCX/XLSX/text-layer-PDF evidence distinctly without re-deriving format from the
// scopePath suffix. Absent for ordinary code/text citations.
export type GroundedCitationDocumentFormat = "docx" | "xlsx" | "pdf";

export interface GroundedEvidenceCitation {
  readonly scopePath: string;
  readonly lineRange: { readonly startLine: number; readonly endLine: number } | undefined;
  readonly score: number;
  readonly stableId: string;
  // Present only when this citation refers to text extracted from a connected small document
  // by Repository Search bounded document extraction (Issue #1285); undefined for code/text
  // evidence. Carries no document content — only the recognized format token.
  readonly documentFormat?: GroundedCitationDocumentFormat;
  // Epic #532 — a short, human-readable label of the connected source this citation came from
  // (the connected root's basename; disambiguated with a short hash when two sources share a
  // basename). Absent for legacy single-source answers, which carry no per-source attribution.
  readonly source?: string;
  // Original positive canonical source ordinal from the actual sent pack array, never UI order.
  readonly sourceId?: string;
  // Navigation attribution only, matched against current connected scopes before opening.
  // Missing or ambiguous identity requires the existing explicit source picker.
  readonly sourceScopeFingerprint?: string | undefined;
  // Global evidence marker in the hybrid reranked prompt ([n]); absent for non-hybrid
  // (folder-only) answers.
  readonly marker?: number;
}

export interface GroundedUncertainty {
  readonly kind: string;
  readonly claim: string;
}

// "not-configured" is intentionally not a member here: a not-configured reranker is a
// fully-supported install state (Gateway Setup wires a discovered reranker only when it passes the
// probe) and always carries status "disabled" with
// failureKind: "not-configured" (see `disabledDiagnostics` in
// keiko-server/src/grounded-rerank-facade.ts, and local-knowledge-grounded-qa.ts). Branch on
// failureKind, not status, to detect it.
export type GroundedRerankerStatus =
  "disabled" | "denied" | "unavailable" | "invalid-response" | "applied";

export type GroundedRerankerMode = "none" | "local-only" | "provider-backed";

export const GROUNDED_RERANKER_FAILURE_KINDS = [
  "not-configured",
  "policy-denied",
  "wrong-header",
  "rate-limited",
  "unsupported-model",
  "timeout",
  "cancelled",
  "transport",
  "proxy-unreachable",
  "proxy-auth-required",
  "proxy-egress-failed",
  "proxy-blocked-by-policy",
  "tls-ca-failure",
  "invalid-response",
] as const;

export type GroundedRerankerFailureKind = (typeof GROUNDED_RERANKER_FAILURE_KINDS)[number];

export function isGroundedRerankerFailureKind(
  value: unknown,
): value is GroundedRerankerFailureKind {
  return (
    typeof value === "string" &&
    (GROUNDED_RERANKER_FAILURE_KINDS as readonly string[]).includes(value)
  );
}

export interface GroundedRerankerDiagnostics {
  readonly status: GroundedRerankerStatus;
  readonly mode?: GroundedRerankerMode | undefined;
  readonly candidateCount: number;
  readonly documentCount: number;
  readonly keptCount: number;
  readonly failureKind?: GroundedRerankerFailureKind | undefined;
  readonly latencyMs?: number | undefined;
}

// Path-free aggregate of the candidate-ranking rationale (enterprise retrieval M2). Carries only
// bucket counts + ecosystem counts — NO scope path, NO score, NO signal-per-file — so it preserves
// the path-free privacy contract below. Full per-file rationale lives only in the regulated audit
// evidence (EvidenceConnectedContextAudit.rankedCandidates), never on the browser surface.
export interface GroundedAnswerRankingSummary {
  readonly bucketCounts: Readonly<Record<string, number>>;
  readonly ecosystems: readonly { readonly id: string; readonly count: number }[];
}

// Path-free aggregate of the deterministic context-assembly pass (ADR-0057 D1). Carries only
// the total estimated token count, the budget-pressure enum, a per-lane count map keyed by the
// fixed ContextLaneId literal union (never a path), and a compaction-active boolean. There is NO
// string-typed field, so by construction it cannot carry a file path, scope id, or excerpt.
export interface GroundedAnswerContextSummary {
  readonly totalEstimatedTokens: number;
  readonly budgetPressure: ContextBudgetPressure;
  readonly laneCounts: Readonly<Record<ContextLaneId, number>>;
  readonly compactionActive: boolean;
}

// Counts-only projection of a ConnectedContextPack used to display "what was inspected" on
// every grounded answer (Issue #187 / ADR-0022). Structurally redaction-free by construction:
// no raw scope id, no scope path, no workspace root, no excerpt content, no query text. The
// optional `rankingSummary` is likewise path-free (bucket/ecosystem aggregate counts only). The
// sentinel `fileCount === -1` distinguishes the workspace-root scope (no enumerable file set)
// from directory/files scopes that always report `relativePaths.length` (>= 1).
export interface GroundedAnswerRetrievalDiagnostics {
  readonly filesInPrompt?: number | undefined;
  readonly reranker?: GroundedRerankerDiagnostics | undefined;
  readonly selectionConfidence?: ContextSelectionConfidence | undefined;
  readonly semanticProviderDisposition?: ContextSemanticProviderDisposition | undefined;
  readonly scopeContextState?: ContextScopeState | undefined;
}

export interface GroundedOmissionGroups {
  readonly ranking: number;
  readonly eligibility: number;
}

const RANKING_OMISSION_REASONS: ReadonlySet<CandidateOmissionReason> = new Set([
  "low-relevance",
  "budget-exhausted",
  "near-duplicate",
]);

export function groupConnectedContextOmissions(
  counts: Readonly<Record<CandidateOmissionReason, number>>,
): GroundedOmissionGroups {
  let ranking = 0;
  let eligibility = 0;
  for (const reason of CANDIDATE_OMISSION_REASONS) {
    if (RANKING_OMISSION_REASONS.has(reason)) ranking += counts[reason];
    else eligibility += counts[reason];
  }
  return { ranking, eligibility };
}

export interface GroundedAnswerContextPackSummary extends GroundedAnswerRetrievalDiagnostics {
  readonly schemaVersion: typeof CONNECTED_CONTEXT_SCHEMA_VERSION;
  // Deterministic display fingerprint, not the raw SelectedScope.scopeId.
  readonly scopeId: string;
  readonly scopeKind: SelectedScopeKind;
  readonly fileCount: number;
  readonly queryKind: RetrievalQueryKind;
  readonly usage: ExplorationUsage;
  readonly budget: ExplorationBudget;
  readonly citationCount: number;
  readonly omittedCount: number;
  readonly omittedCounts: Readonly<Record<CandidateOmissionReason, number>>;
  readonly uncertaintyCount: number;
  readonly elapsedMs: number;
  readonly rankingSummary?: GroundedAnswerRankingSummary | undefined;
  // Path-free coverage/truncation summary. Present only when the source pack carries search coverage
  // diagnostics; contains counts and closed reason enums, never raw paths, query text, or excerpts.
  readonly coverage?: ContextCoverageDiagnostics | undefined;
  // Path-free aggregate of the context-assembly pass (ADR-0057 D1). Absent on legacy / non-profiled
  // turns; present only when assembly diagnostics were supplied to the builder.
  readonly contextSummary?: GroundedAnswerContextSummary | undefined;
}

export interface LocalKnowledgeGroundedAnswerContextSummary {
  readonly kind: "local-knowledge";
  readonly scopeKind: "capsule" | "capsule-set";
  readonly scopeId: string;
  readonly scopeLabel: string;
  readonly capsuleCount: number;
  readonly sourceCount: number;
  readonly citationCount: number;
  readonly referenceBudget: number;
  readonly referencesUsed: number;
  readonly reranker?: GroundedRerankerDiagnostics | undefined;
  readonly indexLifecycle?: LocalKnowledgeIndexLifecycleSummary | undefined;
}

export interface LocalKnowledgeCapsuleIndexLifecycleStamp {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly updatedAt: number;
}

export interface LocalKnowledgeIndexLifecycleSummary {
  readonly schemaVersion: "local-knowledge-index-lifecycle-v1";
  readonly capturedAt: number;
  readonly capsules: readonly LocalKnowledgeCapsuleIndexLifecycleStamp[];
  readonly stale: boolean;
  readonly staleCapsuleIds?: readonly KnowledgeCapsuleId[] | undefined;
}

function hashString32(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    // Stable display ids retain the original UTF-16 code-unit hashing contract.
    const codeUnit = value.slice(index, index + 1);
    hash ^= codeUnit.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function displayScopeId(scopeId: string): string {
  return `scope-${hashString32(scopeId)}`;
}

// Ecosystem ranking order: highest count first, then id ascending to break ties deterministically.
function compareEcosystemCounts(
  a: { readonly id: string; readonly count: number },
  b: { readonly id: string; readonly count: number },
): number {
  if (b.count !== a.count) return b.count - a.count;
  return a.id < b.id ? -1 : 1;
}

// Derives the path-free ranking aggregate from the pack diagnostics. Deterministic: bucket keys in
// first-seen-then-sorted order, ecosystems sorted by count desc then id asc. Returns undefined when
// the pack carries no diagnostics (legacy / non-lexical packs) so the field is simply absent.
function buildRankingSummary(pack: ConnectedContextPack): GroundedAnswerRankingSummary | undefined {
  const ranked = pack.diagnostics?.rankedCandidates;
  if (ranked === undefined || ranked.length === 0) {
    return undefined;
  }
  const bucketCounts: Record<string, number> = {};
  const ecosystemCounts = new Map<string, number>();
  for (const entry of ranked) {
    bucketCounts[entry.bucket] = (bucketCounts[entry.bucket] ?? 0) + 1;
    if (entry.ecosystem !== undefined) {
      ecosystemCounts.set(entry.ecosystem, (ecosystemCounts.get(entry.ecosystem) ?? 0) + 1);
    }
  }
  const ecosystems = [...ecosystemCounts.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort(compareEcosystemCounts);
  return { bucketCounts, ecosystems };
}

// Derives the path-free context aggregate from the assembly diagnostics. laneCounts is built over
// the full CONTEXT_LANE_IDS list so every lane has a count (lanes absent from diagnostics default to
// 0); compactionActive records conversation history compaction only. Source exclusion is not
// conversation compaction. Reads only counts and the
// budget-pressure enum — never a scopePath, scopeId, excerpt, or score.
function buildContextSummary(
  diagnostics: ContextAssemblyDiagnostics,
): GroundedAnswerContextSummary {
  const includedByLane = new Map<ContextLaneId, number>();
  for (const lane of diagnostics.lanes) {
    includedByLane.set(lane.laneId, lane.includedItems);
  }
  const laneCounts = {} as Record<ContextLaneId, number>;
  for (const laneId of CONTEXT_LANE_IDS) {
    laneCounts[laneId] = includedByLane.get(laneId) ?? 0;
  }
  return {
    totalEstimatedTokens: diagnostics.totalEstimatedTokens,
    budgetPressure: diagnostics.budgetPressure,
    laneCounts,
    compactionActive: diagnostics.lanes.some(
      (lane) => lane.laneId === "history-summary" && lane.compactionReason !== undefined,
    ),
  };
}

// Pure builder: derives a GroundedAnswerContextPackSummary from the source pack plus the
// BFF-computed citation count and total elapsed wall time. No IO, no redaction (the only
// scope-derived string carried is a deterministic display fingerprint); allocates one fresh object.
// When assemblyDiagnostics is provided, a path-free contextSummary is conditionally spread on;
// three-argument callers receive a byte-identical result (no contextSummary key).
export function buildGroundedAnswerContextPackSummary(
  pack: ConnectedContextPack,
  citationCount: number,
  elapsedMs: number,
  assemblyDiagnostics?: ContextAssemblyDiagnostics,
  retrievalDiagnostics?: GroundedAnswerRetrievalDiagnostics,
): GroundedAnswerContextPackSummary {
  const rankingSummary = buildRankingSummary(pack);
  const coverage = pack.diagnostics?.coverage;
  const contextSummary =
    assemblyDiagnostics !== undefined ? buildContextSummary(assemblyDiagnostics) : undefined;
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    scopeId: displayScopeId(pack.scope.scopeId),
    scopeKind: pack.scope.kind,
    fileCount: pack.scope.kind === "workspace-root" ? -1 : pack.scope.relativePaths.length,
    queryKind: pack.query.kind,
    usage: pack.usage,
    budget: groundedWireResourceBudget(pack.budget),
    citationCount,
    omittedCount: connectedContextOmittedCount(pack),
    omittedCounts: connectedContextOmittedCounts(pack),
    uncertaintyCount: pack.uncertainty.length,
    elapsedMs,
    ...(rankingSummary !== undefined ? { rankingSummary } : {}),
    ...(coverage !== undefined ? { coverage } : {}),
    ...(contextSummary !== undefined ? { contextSummary } : {}),
    ...retrievalDiagnosticSummary(packRetrievalDiagnostics(pack, retrievalDiagnostics)),
  };
}

function groundedWireResourceBudget(budget: ExplorationBudget): ExplorationBudget {
  return {
    searchCallsMax: budget.searchCallsMax,
    filesReadMax: budget.filesReadMax,
    excerptBytesMax: budget.excerptBytesMax,
    modelInputTokensMax: budget.modelInputTokensMax,
    modelOutputTokensMax: budget.modelOutputTokensMax,
    elapsedMsMax: budget.elapsedMsMax,
    rerankCallsMax: budget.rerankCallsMax,
  };
}

function packRetrievalDiagnostics(
  pack: ConnectedContextPack,
  provided: GroundedAnswerRetrievalDiagnostics | undefined,
): GroundedAnswerRetrievalDiagnostics {
  const observed = pack.diagnostics;
  const selection = observed?.selection;
  return {
    semanticProviderDisposition: observed?.semanticProviderDisposition,
    scopeContextState: observed?.scopeContextState,
    ...(selection === undefined
      ? {}
      : {
          selectionConfidence: selection.selectionConfidence,
          reranker: selection.reranker,
        }),
    ...provided,
  };
}

function retrievalDiagnosticSummary(
  diagnostics: GroundedAnswerRetrievalDiagnostics,
): GroundedAnswerRetrievalDiagnostics {
  return {
    ...(diagnostics.reranker === undefined ? {} : { reranker: diagnostics.reranker }),
    ...(diagnostics.selectionConfidence === undefined
      ? {}
      : { selectionConfidence: diagnostics.selectionConfidence }),
    ...(diagnostics.filesInPrompt === undefined
      ? {}
      : { filesInPrompt: diagnostics.filesInPrompt }),
    ...(diagnostics.semanticProviderDisposition === undefined
      ? {}
      : { semanticProviderDisposition: diagnostics.semanticProviderDisposition }),
    ...(diagnostics.scopeContextState === undefined
      ? {}
      : { scopeContextState: diagnostics.scopeContextState }),
  };
}

export interface GroundedInsufficiencyDeclaration {
  readonly scopePath: string;
  readonly state: "read-in-this-turn" | "unread-in-scope";
}

export type GroundedAnswerKind = "answer" | "refusal" | "clarification" | "insufficiency";
export type GroundedCitationBehaviour = "cites" | "cites-after-repair" | "never";
export type CitationRepairDisposition =
  | "not-needed"
  | "applied"
  | "rejected-content-changed"
  | "rejected-truncated"
  | "rejected-uncited"
  | "failed"
  | "skipped-budget"
  | "skipped-capability"
  | "skipped-tool-action";

export interface GroundedAnswerEvidenceDeclaration {
  readonly answerKind?: GroundedAnswerKind | undefined;
  readonly citationBehaviour?: GroundedCitationBehaviour | undefined;
  readonly insufficiencyDeclarations?: readonly GroundedInsufficiencyDeclaration[] | undefined;
}

export interface ConnectedContextGroundedAnswer extends GroundedAnswerEvidenceDeclaration {
  readonly groundingKind: "connected-context";
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly evidenceRunId?: string | undefined;
  // Multi-source connected-context answers persist one manifest per inspected source. Keep the
  // legacy primary handle above, and expose the full set so reviewers can reach every manifest.
  readonly evidenceRunIds?: readonly string[] | undefined;
  readonly content: string;
  readonly citations: readonly GroundedEvidenceCitation[];
  readonly uncertainty: readonly GroundedUncertainty[];
  readonly omittedCount: number;
  readonly elapsedMs: number;
  // Issue #187 AC1: every grounded answer reports which scope was inspected and how much
  // budget was spent. The summary is REQUIRED so the wire shape pins the privacy contract.
  readonly contextPack: GroundedAnswerContextPackSummary;
}

export interface LocalKnowledgeEvidenceCitation {
  readonly stableId: string;
  readonly marker: string;
  readonly label: string;
  readonly score: number;
  readonly lineage: {
    readonly capsuleId: KnowledgeCapsuleId;
    readonly sourceId: KnowledgeSourceId;
    readonly documentId: DocumentId;
    readonly chunkId: ChunkId;
  };
  // Epic #189 — a short, human-readable label of the connector source this citation came from
  // (the capsule/capsule-set displayName). Absent for legacy single-connector answers, which carry
  // no per-source attribution (mirrors GroundedEvidenceCitation.source for folder evidence).
  readonly source?: string;
  // PR #3678 review: the claim around this citation shares little wording with the cited excerpt
  // (the citation attacher's soft signal). Never a filter — the citation stays linked. While no
  // entailment judge verified the answer, the UI marks the citation as unverified.
  readonly lexicalSupport?: "weak" | undefined;
  readonly htmlManual?: HtmlManualCitationMetadata;
}

export type HtmlManualCitationOpenUnavailableReason =
  | "source-metadata-unavailable"
  | "citation-lineage-mismatch"
  | "target-outside-approved-scope"
  | "target-unsupported"
  | "target-credentialed"
  | "target-unavailable";

export type HtmlManualCitationCheckResult =
  | { readonly state: "verified" }
  | { readonly state: "unavailable"; readonly reason: HtmlManualCitationOpenUnavailableReason };

export type HtmlManualCitationOpenEligibility =
  | { readonly state: "available"; readonly target: string }
  | {
      readonly state: "page-level-only";
      readonly target: string;
      readonly reason: "missing-anchor";
    }
  | {
      readonly state: "unavailable";
      readonly reason: HtmlManualCitationOpenUnavailableReason;
    };

export interface HtmlManualCitationTargetSummary {
  readonly originSummary: string;
  readonly pathSummary: string | null;
}

export interface HtmlManualCitationMetadata {
  readonly sourceKind: HtmlManualSourceKind;
  readonly pageTitle: string;
  readonly safePageId: string;
  readonly sectionPath?: readonly string[];
  readonly anchorId?: string;
  readonly parsedUnitId?: string;
  readonly targetSummary?: HtmlManualCitationTargetSummary;
  readonly open: HtmlManualCitationOpenEligibility;
}

export interface LocalKnowledgeGroundedAnswer {
  readonly groundingKind: "local-knowledge";
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly evidenceRunId?: string | undefined;
  readonly content: string;
  readonly citations: readonly LocalKnowledgeEvidenceCitation[];
  readonly uncertainty: readonly GroundedUncertainty[];
  readonly omittedCount: number;
  readonly elapsedMs: number;
  readonly noEvidence: boolean;
  readonly noEvidenceReason?: string | undefined;
  readonly contextPack: LocalKnowledgeGroundedAnswerContextSummary;
  readonly retrievalActivity?: KnowledgePodRetrievalActivity | undefined;
}

// Epic #189 — the hybrid grounded answer merges folder evidence (#177/#532 lexical) and connector
// evidence (#189 vector) from one chat into a single model call. Defined here in Slice 1 so the
// wire shape and store/BFF layers type-check; Slice 2 populates it, Slice 3 renders it.
export interface HybridGroundedAnswerContextSummary {
  readonly kind: "hybrid";
  readonly folderSourceCount: number;
  readonly connectorSourceCount: number;
  readonly folder: GroundedAnswerContextPackSummary;
  readonly knowledge: LocalKnowledgeGroundedAnswerContextSummary;
  readonly reranker?: GroundedRerankerDiagnostics | undefined;
}

export interface HybridGroundedAnswer extends GroundedAnswerEvidenceDeclaration {
  readonly groundingKind: "hybrid";
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly evidenceRunId?: string | undefined;
  readonly evidenceRunIds?: readonly string[] | undefined;
  readonly content: string;
  // folder evidence (source-tagged, like the multi-source connected answer)
  readonly citations: readonly GroundedEvidenceCitation[];
  // connector evidence (source-tagged)
  readonly knowledgeCitations: readonly LocalKnowledgeEvidenceCitation[];
  readonly uncertainty: readonly GroundedUncertainty[];
  readonly omittedCount: number;
  readonly elapsedMs: number;
  readonly contextPack: HybridGroundedAnswerContextSummary;
  readonly retrievalActivity?: KnowledgePodRetrievalActivity | undefined;
}

/**
 * How much of the model's context the grounded answer's request occupied — counts only, never an
 * excerpt. `promptTokens` is the provider's usage when it reported one, else Keiko's admission
 * estimate; `sourceTokens` is the estimated share of the retrieved excerpts in that prompt.
 * `sentReferenceCount < availableReferenceCount` means references were left out to fit the model's
 * window. The context meter shows this and plans the next grounded question with it.
 */
export interface GroundedPromptContextWire {
  readonly protectedSkill?:
    | {
        readonly reference: import("./markdown-skills.js").MarkdownSkillReference;
        readonly estimatedTokens: number;
      }
    | undefined;
  /** Answering model identity; older persisted answers may not carry it. */
  readonly modelId?: string | undefined;
  readonly promptTokens: number;
  readonly promptTokensMeasured: boolean;
  /** Keiko's admission estimate of the same prompt; absent from answers that predate it. */
  readonly estimatedPromptTokens?: number | undefined;
  /** Estimated tokens of the grounded system instructions of that prompt. */
  readonly instructionTokens: number;
  readonly sourceTokens: number;
  readonly sentReferenceCount: number;
  readonly availableReferenceCount: number;
  /**
   * The model window the request was planned for. A context reading under another window (a model
   * switch, an adopted window) treats the counts as history, not as the current request's shape.
   * Absent from answers that predate it.
   */
  readonly contextWindowTokens?: number | undefined;
  /** Usable input and reserved output at admission; absent from legacy observations. */
  readonly inputBudgetTokens?: number | undefined;
  readonly reservedOutputTokens?: number | undefined;
}

export type GroundedAnswer = (
  ConnectedContextGroundedAnswer | LocalKnowledgeGroundedAnswer | HybridGroundedAnswer
) & {
  readonly memory?: ConversationMemoryResultWire | undefined;
  readonly promptContext?: GroundedPromptContextWire | undefined;
};

// ─── BFF error envelope ───────────────────────────────────────────────────────────

export type BffErrorCode =
  | "BAD_REQUEST"
  | "NOT_FOUND"
  | "NOT_APPLIABLE"
  | "EVIDENCE_SCHEMA"
  | "WORKSPACE_FILE_TOO_LARGE"
  | "WORKSPACE_NOT_FOUND"
  | "WORKSPACE_PATH_DENIED"
  | "WORKSPACE_PATH_ESCAPE"
  | "WORKSPACE_READ_FAILED"
  // Issue #149 (Epic #142) — Conversation Center server-side modality guardrails. The
  // browser surfaces these codes via the existing `gw-error` envelope; messages are static
  // English strings (no echoing of model ids, file names, or byte counts) so they pass
  // through the BFF redactor without leaking any caller-supplied value.
  | "CONVERSATION_UNAVAILABLE_MODEL"
  | "CONVERSATION_MODEL_NOT_READY"
  | "CONVERSATION_UNSUPPORTED_MODALITY"
  | "CONVERSATION_UNSUPPORTED_FILE_TYPE"
  | "CONVERSATION_OVERSIZED_CONTEXT"
  | "CONVERSATION_IMAGE_UNAVAILABLE"
  // A GitHub-issue operation on a repository the workspace has not opened (409): the issue preview
  // and the GitHub issue reader authorization routes answer it, and the Coding Workbench names it.
  | "UNKNOWN_REPOSITORY"
  | "INTERNAL";

// The wire shape carries `code: string` — the BFF can emit codes outside the BffErrorCode union
// (forwarded from underlying packages). Consumers narrow against BffErrorCode when needed.
export interface BffError {
  readonly error: { readonly code: string; readonly message: string };
}

/**
 * Why Keiko could not move a finished clone into the chosen folder: something held the folder
 * (`busy`, a transient lock that outlasted the retries), or the move failed for another reason
 * (a disk error, a name the system refuses).
 */
export type GitCloneKeptReason = "busy" | "other";

/**
 * Where Keiko kept a finished clone it could not move, sent as a field of the
 * `GIT_CLONE_PUBLISH_FAILED` error so the browser never reads it out of the English message (#4659).
 */
export interface GitCloneKept {
  readonly folder: string;
  readonly reason: GitCloneKeptReason;
}

/** The longest kept-clone folder the browser shows; a longer value is not trusted as one. */
export const GIT_CLONE_KEPT_FOLDER_MAX_CHARS = 4096;

// eslint-disable-next-line no-control-regex -- the class IS the control range a folder never holds
const CONTROL_CHARACTER_IN_FOLDER = /[\u0000-\u001F\u007F]/u;

/** Whether a wire value is a kept clone: a bounded folder without control characters, and a reason. */
export function isGitCloneKept(value: unknown): value is GitCloneKept {
  if (typeof value !== "object" || value === null) return false;
  const { folder, reason } = value as { folder?: unknown; reason?: unknown };
  return (
    typeof folder === "string" &&
    folder.length > 0 &&
    folder.length <= GIT_CLONE_KEPT_FOLDER_MAX_CHARS &&
    !CONTROL_CHARACTER_IN_FOLDER.test(folder) &&
    (reason === "busy" || reason === "other")
  );
}

/**
 * Every error code a person can reach on the Chat path (send, stream, approve, regenerate, cancel,
 * bind or unbind a Pod, change the scope; #4355). It is a closed list on purpose: the Chat's code
 * table maps each member to the text a person reads or to an explicit "never shown" reason, and the
 * type of that table fails the build when a member has neither. The gateway members are pinned to
 * the gateway's own `ERROR_CODES` by a server test, so a new gateway code cannot reach a person
 * without text. The server codes are traced from the handlers on the path.
 */
export const CHAT_PATH_ERROR_CODES = [
  // The model gateway (`ERROR_CODES` in keiko-security).
  "GATEWAY_AUTHENTICATION",
  "GATEWAY_TRANSPORT",
  "GATEWAY_MODEL_REFUSAL",
  "GATEWAY_MALFORMED_TOOL_CALL",
  "GATEWAY_CONTEXT_OVERFLOW",
  "GATEWAY_ATTEMPT_ADMISSION_DENIED",
  "GATEWAY_RATE_LIMIT",
  "GATEWAY_TIMEOUT",
  "GATEWAY_CALLER_DEADLINE",
  "GATEWAY_CANCELLED",
  "GATEWAY_CIRCUIT_OPEN",
  "GATEWAY_PROVIDER_ERROR",
  "GATEWAY_CONFIG_INVALID",
  "GATEWAY_UNKNOWN_MODEL",
  "GATEWAY_PROXY_UNREACHABLE",
  "GATEWAY_PROXY_AUTH_REQUIRED",
  "GATEWAY_PROXY_EGRESS_FAILED",
  "GATEWAY_PROXY_BLOCKED_BY_POLICY",
  "GATEWAY_TLS_CA_FAILURE",
  "GATEWAY_OUTPUT_EXHAUSTED",
  // The chat handlers and the stream.
  "PAYLOAD_TOO_LARGE",
  "BAD_REQUEST",
  "INVALID_REQUEST",
  "NOT_FOUND",
  "NOT_APPLIABLE",
  "FORBIDDEN",
  "CONFLICT",
  "INTERNAL",
  "UNAVAILABLE",
  "CANCELLED",
  "REQUEST_CANCELLED",
  "CLARIFICATION_NEEDED",
  "NO_MODEL",
  "INVALID_PATH",
  "PATH_NOT_FOUND",
  "PATH_NOT_DIRECTORY",
  "PROJECT_IDENTITY_CHANGED",
  "CHAT_CLOSED",
  "CHAT_TURN_IN_PROGRESS",
  "CHAT_TURN_IDEMPOTENCY_CONFLICT",
  "SKILL_SELECTION_CHANGED",
  "GATEWAY_CONFIG_CHANGED",
  "GROUNDING_SCOPE_CHANGED",
  "STREAMING_UNSUPPORTED",
  "TOO_MANY_STREAMS",
  "DESKTOP_CHAT_STREAM_STALLED",
  "CHAT_TOOL_TIMEOUT",
  "CHAT_TOOL_UNAVAILABLE",
  "CONVERSATION_UNSUPPORTED_MODALITY",
  "CONVERSATION_UNSUPPORTED_FILE_TYPE",
  "CONVERSATION_OVERSIZED_CONTEXT",
  "CONVERSATION_IMAGE_UNAVAILABLE",
  "CONVERSATION_UNAVAILABLE_MODEL",
  "CONVERSATION_MODEL_NOT_READY",
  // Pods and the Jira connection.
  "JIRA_AUTHENTICATION_FAILED",
  "JIRA_POD_UNAVAILABLE",
  "JIRA_POD_VERIFICATION_REQUIRED",
  "JIRA_POD_CONNECTION_CHANGED",
  "JIRA_POD_UNSUPPORTED_VERSION",
  "KNOWLEDGE_POD_UNAVAILABLE",
  "KNOWLEDGE_STORE_UNAVAILABLE",
  // Approving, rejecting and answering a Jira action.
  "CHAT_WRITE_APPROVAL_UNAVAILABLE",
  "VALIDATION_FAILED",
  "JIRA_DRAFT_UNAVAILABLE",
  "JIRA_HUMAN_INPUT_UNAVAILABLE",
  "APPROVAL_NOT_FOUND",
  "CREDENTIAL_NOT_FOUND",
  "ATLASSIAN_CONNECTORS_UNAVAILABLE",
  // Every route.
  "FORBIDDEN_HOST",
  "FORBIDDEN_CSRF",
  "UNSUPPORTED_MEDIA_TYPE",
  "STARTUP_RECOVERY_PENDING",
  "METHOD_NOT_ALLOWED",
  // The stream's fallback when a failure body carries no code of its own.
  "GATEWAY_ERROR",
  // The Chat's skill selection.
  "SKILL_SURFACE_UNSUPPORTED",
  // The Git-change description and apply routes of a Chat's Git-change scope.
  "GIT_CHANGE_APPLY_READER_UNAUTHORIZED",
  "GIT_CHANGE_APPLY_REMOTE_UNRESOLVED",
  "GIT_CHANGE_APPLY_REPOSITORY_UNAVAILABLE",
  "GIT_CHANGE_APPLY_UNAVAILABLE",
  "GIT_CHANGE_APPLY_UNKNOWN_PROPOSAL",
  "GIT_CHANGE_APPROVE_UNKNOWN_PROPOSAL",
  "GIT_CHANGE_DESCRIPTION_AUTHORITY_DENIED",
  "GIT_CHANGE_DESCRIPTION_UNAVAILABLE",
  "GIT_CHANGE_REVIEW_UNKNOWN_PROPOSAL",
  "GIT_CHANGE_SCOPE_NOT_FOUND",
] as const;
export type ChatPathErrorCode = (typeof CHAT_PATH_ERROR_CODES)[number];

/**
 * The one definition of the `UNKNOWN_REPOSITORY` code for its producers (the issue preview and the
 * GitHub issue reader authorization routes) and its consumers (the Coding Workbench intake and the
 * issue reader authorization hook), so a rename can never map the refusal to a generic failure on
 * one side (PR #3452 review).
 */
export const UNKNOWN_REPOSITORY_ERROR_CODE = "UNKNOWN_REPOSITORY" satisfies BffErrorCode;

// ─── Run report (BFF GET /api/runs/:runId — projection over evidence + state) ─────

export type RunStatus =
  | "running"
  | "completed"
  | "dry-run"
  | "rejected"
  | "cancelled"
  | "failed"
  | "fix-applied"
  | "fix-proposed"
  | "investigation-only";

export interface ChangedFile {
  readonly path: string;
  readonly kind: string;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly elevatedReview: boolean;
}

// Compact verification step projection used by RunReport.results. Detached from the audit
// summary's AuditResultEntry so the wire shape stays small and stable.
export interface RunReportVerificationStep {
  readonly kind: string;
  readonly status: string;
  readonly command: string;
  readonly durationMs?: number;
}

export interface RunReportHypothesis {
  readonly rootCause?: string;
  readonly regressionTestStrategy?: string;
  readonly uncertainty?: string;
  readonly confidence?: string;
}

export interface RunReportUsage {
  readonly requestId: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly latencyMs: number;
}

export interface RunReport {
  readonly status: RunStatus;
  readonly modelId?: string;
  readonly durationMs?: number;
  readonly report?: string;
  readonly overallStatus?: string;
  readonly results?: readonly RunReportVerificationStep[];
  readonly proposedDiff?: string;
  readonly dryRunPreview?: string;
  readonly changedFiles?: readonly ChangedFile[];
  readonly addedTestFiles?: readonly {
    readonly path: string;
    readonly estimatedTestCount?: number;
  }[];
  readonly coveredBehavior?: string;
  readonly knownGaps?: string;
  readonly verificationSkipReason?: string;
  readonly nextActions?: readonly string[];
  readonly failureReason?: string;
  readonly hypothesis?: RunReportHypothesis;
  readonly verificationSummary?: VerificationAuditSummary;
  readonly usage?: RunReportUsage;
  readonly applyReport?: RunReport;
  readonly appliedAt?: number;
}

// ─── Evidence list entry (BFF GET /api/evidence) ──────────────────────────────────
// The full EvidenceManifest lives in evidence.ts; this is the lightweight list-page projection.

export type EvidenceOutcome = "completed" | "cancelled" | "failed" | "limit-exceeded";

export interface EvidenceListEntry {
  readonly runId: string;
  readonly taskType: string;
  readonly outcome: EvidenceOutcome;
  // Epoch-ms timestamps from the audit layer (numbers, not Date objects).
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly modelId: string;
  readonly workspaceRoot?: string;
}

// ─── Terminal contract (ADR-0018) — bounded permitted-command execution ───────────

export interface TerminalPolicySummary {
  readonly commands: readonly string[];
  readonly limits: {
    readonly maxOutputBytes: number;
    readonly defaultTimeoutMs: number;
  };
}

export interface TerminalDirectoryRoot {
  readonly label: string;
  readonly path: string;
}

export interface TerminalDirectoryEntry {
  readonly name: string;
  readonly path: string;
}

export interface TerminalDirectoryListing {
  readonly path: string;
  readonly parent: string | null;
  readonly entries: readonly TerminalDirectoryEntry[];
  readonly roots: readonly TerminalDirectoryRoot[];
}

export interface TerminalExecutionInput {
  readonly projectId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly requestId?: string;
}

export interface TerminalExecutionResult {
  readonly executionId: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

export type TerminalEventKind =
  "execution-started" | "execution-completed" | "execution-failed" | "execution-cancelled";

export interface TerminalEventEnvelope {
  readonly kind: TerminalEventKind;
  readonly executionId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

// ─── Files browser + editor (selected-root filesystem) ────────────────────────────
//
// Root-relative project-tree contract (Issue #1374). Across this section `root` is an ABSOLUTE
// machine path (the selected workspace root) and every `path` field is a ROOT-RELATIVE POSIX file
// identifier interpreted relative to that root — never an absolute path. The BFF emits tree/
// content/preview paths root-relative and HARD-rejects an absolute `path` with 400 BAD_PATH
// ("The path must be relative to the selected root.", keiko-server/src/files.ts). Absolute local
// paths enter the system only through the native OS dialog route (Epic #1941, ADR-0118) or manual
// entry, and are validated server-side before use.

export type FilesEntryKind = "directory" | "file" | "symlink";

// What a symlink entry's target resolved to, carried ONLY on a "symlink" entry (#2906 review,
// comment 3863185718). "unknown" covers a target the walk could not resolve at all (broken link,
// permission error) or one that is neither a regular file nor a directory (socket, FIFO, device).
export type FilesSymlinkTargetKind = "directory" | "file" | "unknown";

// A discriminated union, not one shape with independently-optional fields (KEIKO-0633 follow-up,
// #2906 review): every impossible sizeBytes/modifiedAt combination used to be permitted by the
// type even though only one was ever produced at runtime. A real directory is returned from a
// readdir walk and is deliberately never stat'd per entry (one syscall per directory would
// dominate the walk cost), so it is metadata-free BY CONSTRUCTION; a file or symlink entry is
// always lstat'd and always carries real values.
//
// Three FULL variants, not two (PR #3289 review, comment 3865167775, finishing what the previous
// round started): the earlier two-variant shape still let `kind` and `symlink` disagree —
// `{kind: "directory", symlink: true}`, `{kind: "symlink", symlink: false}` both type-checked —
// and let a "file" entry carry `symlinkTargetKind`, which belongs only to a symlink. `kind` alone
// is now the ENTIRE discriminant: there is no separate `symlink: boolean` field to contradict it,
// and `symlinkTargetKind` exists ONLY on the "symlink" variant. A symlink whose target is a
// directory is `kind: "symlink"`, never `kind: "directory"` — unlike a real directory it DOES
// carry real lstat metadata (of the symlink itself), so collapsing it into "directory" silently
// violated the metadata-free invariant above. Symmetrically, a symlink whose target is a FILE
// stays `kind: "symlink"` too, never collapsed into "file" — the runtime used to do exactly that
// for both cases, contradicting this type. `symlinkTargetKind` carries what the walk resolved the
// target to, for a consumer (e.g. a tree-view icon) that wants to render a symlinked directory
// differently from a symlinked file.
export type FilesTreeEntry =
  | {
      readonly kind: "directory";
      readonly name: string;
      readonly path: string;
      readonly sizeBytes?: undefined;
      readonly modifiedAt?: undefined;
      readonly extension: string | null;
      readonly readable: boolean;
    }
  | {
      readonly kind: "file";
      readonly name: string;
      readonly path: string;
      readonly sizeBytes: number;
      readonly modifiedAt: number;
      readonly extension: string | null;
      readonly readable: boolean;
    }
  | {
      readonly kind: "symlink";
      readonly name: string;
      readonly path: string;
      readonly sizeBytes: number;
      readonly modifiedAt: number;
      readonly extension: string | null;
      readonly readable: boolean;
      readonly symlinkTargetKind: FilesSymlinkTargetKind;
    };

/**
 * Compile-time exhaustiveness pin for {@link FilesTreeEntry}'s discriminant (PR #3289 review,
 * comment 3865167775): a `switch (entry.kind)` that calls this in its `default` case fails to
 * compile the moment a new variant is added to the union without also being handled at that call
 * site, instead of silently falling through. Never called at runtime.
 */
export function assertNeverFilesTreeEntryKind(entry: never): never {
  throw new TypeError(`Unhandled FilesTreeEntry.kind: ${JSON.stringify(entry)}`);
}

// Whether a tree entry should be treated as a navigable/expandable directory: a real directory, or
// a symlink the walk resolved to one (`kind: "symlink"` + `symlinkTargetKind: "directory"`).
// #2906 review (comment 3865167721): FilesWidget used to gate expansion, navigation, context
// menus, and drag/drop on `kind === "directory"` alone, so once a symlink-to-directory stopped
// being reported as `kind: "directory"` (the discriminated-union fix above), it silently stopped
// being navigable in the UI even though the server can still list through it. Both the server and
// the UI consumer import this ONE predicate so "expandable" can never drift between what the walk
// allows and what the tree renders. Narrows on `kind` explicitly rather than reading
// `symlinkTargetKind` off the raw union: only the "symlink" variant declares that property.
export function isExpandableDirectory(entry: FilesTreeEntry): boolean {
  if (entry.kind === "directory") return true;
  return entry.kind === "symlink" && entry.symlinkTargetKind === "directory";
}

export interface FilesTreeResponse {
  /** Guarded canonical root that produced these entries, including for a selected alias. */
  readonly root: string;
  readonly path: string;
  readonly entries: readonly FilesTreeEntry[];
  readonly truncated: boolean;
}

export interface FilesSearchResult {
  readonly root: string;
  readonly path: string;
  readonly name: string;
  readonly directory: string;
  readonly extension: string | null;
  readonly sizeBytes: number;
  readonly modifiedAt: number;
  readonly fileRole?: FilesSearchFileRole | undefined;
  readonly matchQuality?: FilesSearchMatchQuality | undefined;
  readonly rootKind?: FilesSearchRootKind | undefined;
}

export type FilesSearchFileRole =
  "source" | "test" | "config" | "docs" | "generated" | "asset" | "other";

export type FilesSearchMatchQuality = "exact" | "strong" | "path" | "weak";

export type FilesSearchRootKind = "selected-root" | "nested-git-root";

export interface FilesSearchResponse {
  readonly root: string;
  readonly query: string;
  readonly results: readonly FilesSearchResult[];
  readonly truncated: boolean;
  readonly scannedFileCount: number;
  // Locked or protected entries the filename search skipped (#4434); absent when none.
  readonly unavailableEntryCount?: number;
  // Listed entries that no longer existed when inspected (#4435); absent when none.
  readonly vanishedEntryCount?: number;
  // Windows system entries ($Recycle.Bin, desktop.ini, ...) never searched (#4437); absent when none.
  readonly systemEntryPrunedCount?: number;
}

export interface FilesPreviewBase {
  readonly root: string;
  readonly path: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly modifiedAt: number;
  readonly extension: string | null;
  readonly mime: string;
  readonly symlink: boolean;
}

export type FilesPreviewResponse =
  | (FilesPreviewBase & {
      readonly kind: "text";
      readonly content: string;
      /** Raw bytes supplied to the preview decoder, before text redaction; absent on older servers. */
      readonly sourceTextBytesRead?: number;
      readonly truncated: boolean;
      /** Editing remains independently admitted through the UTF-8 editor route. */
      readonly canEdit?: boolean;
      readonly maxBytes: number;
    })
  | (FilesPreviewBase & {
      readonly kind: "image";
      readonly url: string;
      readonly maxBytes: number;
    })
  | (FilesPreviewBase & {
      readonly kind: "binary";
      readonly reason: "unsupported" | "too_large";
      readonly maxBytes?: number;
    });

export interface FilesContentResponse extends FilesPreviewBase {
  readonly content: string;
  readonly maxBytes: number;
  // Issue #1197: content-free editor-session metadata for the returned document revision.
  readonly session: EditorDocumentSession;
  // Issue #2811: a successful write must distinguish a restore-point-protected revision from a
  // successful but unprotected one. The degraded projection is deliberately content-free and
  // carries only an operator correlation id; Local History membership still fails closed.
  readonly localHistoryProtection?:
    | {
        readonly status: "protected";
      }
    | {
        readonly status: "degraded";
        readonly reason:
          "workspace-unavailable" | "filesystem-identity-unsupported" | "history-unavailable";
        readonly correlationId: string;
      }
    // Issue #2898: a capture whose content looks like a secret is never vaulted at all — this is
    // not a failure of the protection mechanism, so it gets its own status rather than routing
    // through the generic "degraded" (unavailable-infrastructure) shape.
    | {
        readonly status: "suppressed";
        readonly reason: "secret-detected";
        readonly correlationId: string;
      };
}

export interface FilesWriteRequest {
  readonly root: string;
  readonly path: string;
  readonly content: string;
  readonly expectedModifiedAt?: number;
  // Issue #1197: version-aware optimistic-concurrency token. When supplied, the BFF rejects the
  // save with STALE_SESSION (409) if the on-disk document no longer matches this revision. This
  // supersedes the coarser mtime-only `expectedModifiedAt` check.
  readonly baseVersion?: EditorDocumentVersion;
}

// File-tree mutation wire types (create / rename / delete). Each mutation is contained inside the
// selected root, deny-checked on every affected path, and non-destructive by default (no overwrite).
export interface FilesCreateRequest {
  readonly root: string;
  // Root-relative POSIX path of the new entry. Its parent must already exist inside the root.
  readonly path: string;
  readonly kind: "file" | "directory";
}

export interface FilesRenameRequest {
  readonly root: string;
  // Root-relative POSIX path of the existing entry to move.
  readonly path: string;
  // Root-relative POSIX destination path; its parent must exist and it must not already exist.
  readonly newPath: string;
  // Issue 2.6: optional version-aware precondition for a FILE move — the BFF rejects with
  // STALE_SESSION (409) if the on-disk file changed since this revision. Only a caller holding an open
  // buffer (editor/agent) has it; the metadata-only tree omits it.
  readonly baseVersion?: EditorDocumentVersion;
}

export interface FilesDeleteRequest {
  readonly root: string;
  // Root-relative POSIX path of the entry to delete. A directory is removed recursively.
  readonly path: string;
  // Issue 2.6: optional version-aware precondition for a FILE delete (see FilesRenameRequest).
  readonly baseVersion?: EditorDocumentVersion;
}

export interface FilesCopyRequest {
  readonly root: string;
  // Root-relative POSIX path of the existing entry to copy (a directory is copied recursively).
  readonly sourcePath: string;
  // Root-relative POSIX destination path; its parent must exist and it must not already exist.
  readonly destPath: string;
}

// Shared response for create / rename / delete: the affected entry's canonical root-relative path
// (the NEW path for create and rename), the prior path on a rename, and the entry kind.
export interface FilesMutationResponse {
  readonly root: string;
  readonly path: string;
  readonly previousPath?: string;
  readonly kind: FilesEntryKind;
}

// Re-export the editor-session shapes that the file content/write wire types reference, so wire
// consumers reach them on the same subpath (Issue #1197).
export type {
  EditorDocumentSession,
  EditorDocumentVersion,
  EditorSessionAiProvenance,
  EditorSessionErrorCode,
} from "./editor-session.js";

// ─── Browser tool (ADR-0017) wire types ───────────────────────────────────────────

export interface BrowserViewportPx {
  readonly width: number;
  readonly height: number;
}

export interface CdpReachability {
  readonly reachable: boolean;
  readonly userAgent: string | null;
  readonly browserVersion: string | null;
  readonly webSocketDebuggerUrl: string | null;
}

export interface BrowserSessionMeta {
  readonly sessionId: string;
  readonly cdpPort: number;
  readonly targetId: string;
  readonly status: "open" | "closed";
  readonly createdAt: number;
}

export interface BrowserNavigateResult {
  readonly originOnly: string;
  readonly httpStatus: number | null;
}

export type BrowserScreenshotResult =
  | {
      readonly seq: number;
      readonly viewportPx: BrowserViewportPx;
      readonly dataBase64: string;
      readonly persisted: false;
    }
  | {
      readonly seq: number;
      readonly viewportPx: BrowserViewportPx;
      readonly persisted: true;
      readonly path: string;
      readonly sha256: string;
      readonly bytes: number;
    };

export interface BrowserContentResult {
  readonly seq: number;
  readonly byteLength: number;
  readonly redactedHtml: string;
}

export type BrowserEventKind =
  | "session-opened"
  | "navigated"
  | "screenshot-captured"
  | "page-content-captured"
  | "session-closed"
  | "trust-warning"
  | "error";

export interface BrowserEventEnvelope {
  readonly schemaVersion?: "1";
  readonly type?: string;
  readonly runId?: string;
  readonly fingerprint?: string;
  readonly seq?: number;
  readonly ts?: number;
  readonly kind: BrowserEventKind;
  readonly sessionId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

// ─── Gateway readiness checks (non-mutating model capability probes) ─────────────

export type GatewayReadinessProbeName =
  | "chat"
  | "streaming"
  | "tool_calling"
  | "json_schema"
  | "embedding"
  | "reranker"
  | "reasoning"
  | "image_input"
  | "document_input"
  | "long_context";

export type GatewayReadinessProbeStatus = "passed" | "failed" | "unsupported" | "skipped";

// A probe the gateway could not answer (it timed out, was overloaded or could not be reached) says
// nothing about the model: it is reported as `failed` with one of these closed warnings, and no
// surface may read it as a refusal. The server writes them; the server's re-probe policy and the
// browser's activation read them back through `isInconclusiveReadinessProbe`, so neither can drift.
export const PROBE_TIMED_OUT_WARNING = "The probe timed out before the provider answered.";
export const PROBE_UNREACHABLE_WARNING = "The provider could not be reached for this probe.";
// Keiko itself ended the check (a person left, a live run took over, its own time limit ran out).
export const PROBE_STOPPED_WARNING = "The check was stopped before the provider answered.";
// 408 and every other 5xx but 501 (not implemented) count the same way (#3591 review).
export const PROBE_GATEWAY_BUSY_WARNING =
  "The gateway answered with a transient overload or timeout status.";

const INCONCLUSIVE_PROBE_WARNINGS: ReadonlySet<string> = new Set([
  PROBE_TIMED_OUT_WARNING,
  PROBE_UNREACHABLE_WARNING,
  PROBE_STOPPED_WARNING,
  PROBE_GATEWAY_BUSY_WARNING,
]);

/** Whether a failed probe only could not be answered, which is no verdict on the model. */
export function isInconclusiveReadinessProbe(
  probe: Pick<GatewayReadinessProbeResult, "status" | "warning">,
): boolean {
  return (
    probe.status === "failed" &&
    probe.warning !== undefined &&
    INCONCLUSIVE_PROBE_WARNINGS.has(probe.warning)
  );
}

/**
 * How a tool-calling check ended (#4351). The check first offers the tool the way production does, with
 * no forced `tool_choice`; only a model that called none gets a second attempt with the forced named call.
 * `forced-refused` and `inconclusive` are never a verdict that the model cannot call tools.
 */
export const GATEWAY_TOOL_CALLING_OUTCOMES = [
  "called-unforced",
  "called-only-forced",
  "forced-refused",
  "no-call",
  "tools-refused",
  "inconclusive",
] as const;
export type GatewayToolCallingOutcome = (typeof GATEWAY_TOOL_CALLING_OUTCOMES)[number];

export type GatewayReadinessOverallStatus = "ready" | "partial" | "failed";

export interface GatewayReadinessProbeResult {
  readonly name: GatewayReadinessProbeName;
  /** An independent retrieval probe names its own route, not the report's chat model. */
  readonly modelId?: string | undefined;
  readonly status: GatewayReadinessProbeStatus;
  readonly latencyMs: number;
  readonly evidence: string;
  readonly warning?: string | undefined;
  /** Only on the tool-calling probe: which closed outcome the two-step check reached. */
  readonly toolCallingOutcome?: GatewayToolCallingOutcome | undefined;
  // Present only when transport-level evidence conclusively proves a capability value. A semantic
  // sentinel mismatch remains unsupported in the report but must not rewrite durable capability
  // configuration as false.
  readonly capabilityObservation?: boolean | undefined;
}

export interface GatewayReadinessVerifiedCapabilities {
  readonly streaming?: boolean | undefined;
  readonly toolCalling?: boolean | undefined;
  readonly structuredOutput?: boolean | undefined;
  readonly reasoningOutput?: boolean | undefined;
  readonly imageInput?: boolean | undefined;
  readonly documentInput?: boolean | undefined;
  readonly embedding?: boolean | undefined;
  /** The configured retrieval model actually probed; embedding fields describe this route. */
  readonly embeddingModelId?: string | undefined;
  readonly embeddingDimensions?: number | undefined;
  /** Norm after the production embedding adapter's normalization, not the provider's raw norm. */
  readonly embeddingNorm?: number | undefined;
  readonly reranker?: boolean | undefined;
  readonly testedContextTokens?: number | undefined;
}

export interface GatewayReadinessOptions {
  readonly probes?: readonly GatewayReadinessProbeName[] | undefined;
  readonly includeDeepProbes?: boolean | undefined;
  readonly maxContextTokens?: number | undefined;
  /**
   * Machine-readable origin of an automatic run: the bounded Coding Workbench verification flow,
   * or the on-demand chat probe a conversation guard starts for a model without a current
   * observation (#3591: both run with the probe floors, never with a bare setup timeout). Only the
   * Workbench origin is accepted from the wire; the on-demand origin is set by the server itself.
   */
  readonly purpose?: "coding-workbench-auto" | "on-demand" | undefined;
  /**
   * The surface a person started this explicit activation from, so the Activity Log shows where it
   * came from (U-12, #4491). Informational only: it never changes what is probed. Absent means the
   * Settings > Models list; only the closed values below are accepted from the wire.
   */
  readonly surface?: GatewayReadinessSurface | undefined;
}

/** The person-facing surfaces that can start an explicit model activation (ADR-0171 D2). */
export type GatewayReadinessSurface = "coding-workbench" | "chat";

export interface GatewayReadinessRequest {
  readonly modelId?: string | undefined;
  readonly options?: GatewayReadinessOptions | undefined;
}

export interface GatewayReadinessReport {
  readonly modelId: string;
  readonly checkedAt: string;
  readonly overallStatus: GatewayReadinessOverallStatus;
  readonly probes: readonly GatewayReadinessProbeResult[];
  readonly verifiedCapabilities: GatewayReadinessVerifiedCapabilities;
}

// ─── Prompt Enhancer BFF wire surface (Epic #1307 / Issue #1314) ───────────────────
// Re-exported here so UI surfaces import the prompt-enhancement request/response envelope from the
// canonical `@oscharko-dev/keiko-contracts/bff-wire` subpath alongside the other BFF wire entities.
// The shapes and the pure request validator live in `prompt-enhancer-bff.ts`.
export type {
  PromptEnhancementWireRequest,
  PromptEnhancementModelAvailability,
  PromptEnhancementModelRoutingReason,
  PromptEnhancementExecutionStatus,
  PromptEnhancementModelFallbackReason,
  PromptEnhancementModelRouting,
  PromptEnhancementCandidateComparison,
  PromptEnhancementGroundingReadiness,
  PromptEnhancementGroundingReadinessStatus,
  PromptEnhancementGroundingReadinessReason,
  PromptEnhancementEvidenceReference,
  PromptEnhancementWireResponse,
} from "./prompt-enhancer-bff.js";
export {
  PROMPT_ENHANCEMENT_LOCALE_MAX_CHARS,
  PROMPT_ENHANCEMENT_MODEL_ID_MAX_CHARS,
  PROMPT_ENHANCEMENT_DEFAULT_CANDIDATE_COUNT,
  PROMPT_ENHANCEMENT_MAX_CANDIDATE_COUNT,
  PROMPT_ENHANCEMENT_MODEL_AVAILABILITIES,
  validatePromptEnhancementWireRequest,
} from "./prompt-enhancer-bff.js";
