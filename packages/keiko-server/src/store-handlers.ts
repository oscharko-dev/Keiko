import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { memoryLearningRuntime } from "./memory-learning.js";
import { browserChatMessages, type ChatLifecycleRefresh } from "./chat-message-projection.js";

import { cancelScheduledChatSummary } from "./chat-compaction-model-call.js";
import {
  revokeChangedJiraChatAuthority,
  revokeJiraChatAccess,
} from "./atlassian/jiraPodLifecycle.js";
import { readChatContextStatus, compactChatContext } from "./chat-context-status.js";
import { logChatContextManagement } from "./chat-context-log.js";
import {
  contextWindowProbeInFlight,
  discoverAssumedContextWindow,
  noteWithheldContextWindowProbe,
} from "./gateway-context-window.js";
// ADR-0013 D7 — Route handlers for UI-local store routes. All inputs are validated;
// every error path uses the redacted `{ error: { code, message } }` envelope; SECURITY_HEADERS are
// applied uniformly by the server layer. JSON body reading is bounded by MAX_STORE_BODY_BYTES.

import type { IncomingMessage } from "node:http";
import { readBoundedRequestBody, RequestBodyTooLargeError } from "./bounded-request-body.js";
import { resolveEffectiveCodingWorkbenchMode } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  chatConnectedScopeIdentity,
  type ChatContextStatusWire,
  type MessagesResponse,
  type ProjectWithAvailability,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { RouteContext, RouteResult } from "./routes.js";
import { errorBody } from "./routes.js";
import {
  deriveChatGroundingScopeIdentity,
  parseExpectedGroundingScopeIdentity,
} from "./store/chat-grounding-scope-identity.js";
import { logChatHistoryRead } from "./chat-history-log.js";
import { logChatScopeUpdate } from "./chat-scope-update-log.js";
import { refuseUnavailableKnowledgeScopes } from "./chat-knowledge-scope-availability.js";
import { jiraChatPatchFields, jiraChatUpdateOptions } from "./atlassian/jiraChatBindingPatch.js";
import {
  githubChatPatchFields,
  githubChatUpdateOptions,
  recordChangedGitHubChatBinding,
} from "./github/chatBindingPatch.js";
import { containsPath } from "@oscharko-dev/keiko-git";
import type { UiHandlerDeps } from "./deps.js";
import type { RepositoryRemovalOutcome } from "./coding-runtime/codingRuntimeOrchestrator.js";
import {
  currentConversationReadinessObservation,
  currentGatewayConfig,
  currentGroundingLimits,
  modelUsedByPerson,
} from "./deps.js";
import { withCutQuestions } from "./chat-cut-page.js";
import type { ChatMessagePage } from "./store/types.js";
import { findCapability, findConfiguredCapability } from "@oscharko-dev/keiko-model-gateway";
import {
  UiStoreError,
  uiDbOverlapsProject,
  canonicalProjectPathKey,
  validateProjectPath,
  type Chat,
  type ChatMessage,
  type ChatConnectedScope,
  type ChatGitChangeScope,
  type ChatLocalKnowledgeScope,
  type ChatRole,
  type Project,
  type UpdateChatMessagePatch,
  type UpdateChatPatch,
  type UpdateProjectPatch,
  type WorkflowStatus,
} from "./store/index.js";
import {
  MAX_CHAT_LIST_LIMIT,
  MAX_GIT_CHANGE_SCOPES,
  parseChatGitChangeScope,
  previewChatScopeUpdate,
} from "./store/chats.js";
import { gitChangeObjectId } from "./gitChangeRoutes.js";
import type { StoredRelationship } from "./store/relationships.js";
import {
  assertChatPathAllowed,
  projectsWithWorkspaceAvailability,
  projectWithWorkspaceAvailability,
  userFacingProjects,
} from "./workspace-root-membership.js";
import { openKnowledgeStore, resolveKnowledgeStorePath } from "@oscharko-dev/keiko-local-knowledge";
import { localKnowledgeProtectionOptions } from "./localKnowledgeKeyProvider.js";
import { processServerLogSink } from "./process-log-sink.js";
import {
  currentCapsuleStampLookup,
  type CapsuleStampSource,
} from "./local-knowledge-capsule-stamps.js";
import { refreshGroundedAnswerIndexLifecycle } from "./local-knowledge-index-lifecycle.js";
import { pathDeniedAsyncRecorded, pathIsDenied } from "./files-deny.js";
import {
  clearGroundedContextIndexesForConversation,
  clearGroundedContextIndexesForWorkspace,
} from "./grounded-context-index.js";
import {
  clearGroundedTurnsForConversation,
  clearGroundedTurnsForWorkspace,
} from "./grounded-turn-registry.js";
import { isLegacyEmptyAssistantPlaceholder } from "./assistant-response.js";
import {
  CHAT_TURN_WAIT_CANCELLED,
  interruptChangedChatGenerations,
  interruptChatGenerations,
  hasChatGenerations,
  runSerializedChatTurn,
} from "./chat-turn-serializer.js";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import {
  activeWorkspaceBelongsTo,
  pruneOpenReverts,
  pruneRetainedSessions,
  registeredProjectPathFor,
  removedRepository,
  removeManagedWorkspaces,
  workspacesOfRepository,
  type RemovalCleanupReporter,
  type RemovedRepository,
  type RemovalCleanupSource,
} from "./project-removal-cleanup.js";
import { createRequestCancellation } from "./request-cancellation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { rememberChatModelChoice } from "./model-choice-handlers.js";
// Issue #184 — workspace-relative path gate. isValidScopePath is the canonical validator from
// @oscharko-dev/keiko-contracts/connected-context (issue #178). Reusing it here keeps the BFF
// boundary aligned with the rest of the connected-repo surface and avoids regex drift.
import {
  SELECTED_SCOPE_KINDS,
  isValidScopePath,
  type SelectedScopeKind,
} from "@oscharko-dev/keiko-contracts/connected-context";

const MAX_STORE_BODY_BYTES = 256_000;
const SELECTED_SCOPE_KIND_SET: ReadonlySet<SelectedScopeKind> = new Set(SELECTED_SCOPE_KINDS);
export const DEFAULT_CHAT_LIST_LIMIT = 100;
const DEFAULT_MESSAGE_LIST_LIMIT = 200;
const MAX_MESSAGE_LIST_LIMIT = 500;

// What every project operation shares: it ends one request, under that request's correlation.
const PROJECT_OUTCOME_REGISTRATION = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "setup",
  owner: "keiko-server",
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  releaseImpact: "patch",
} as const;

const PROJECT_OUTCOME_COMPLETENESS_FIELDS = {
  completeness: { type: "string", dataClass: "completeness-state", required: true },
  loss: { type: "string", dataClass: "loss-state", required: true },
} as const;

const PROJECT_WORKSPACE_RECONNECT_OPERATION = defineActivityLogOperation({
  ...PROJECT_OUTCOME_REGISTRATION,
  op: "project.workspace.reconnect",
  emitter: "store-handlers.reconnectExistingProject",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["available", "unavailable"],
    },
    ...PROJECT_OUTCOME_COMPLETENESS_FIELDS,
  },
  failureClasses: ["workspace-reconnect"],
  proofIds: ["project.workspace.reconnect.outcome"],
});

/**
 * The outcome of removing a repository from Keiko, one line per request: removed (with how many
 * chats, whether its Coding History and its GitHub reading went with it, and which Keiko-owned
 * workspaces were removed or kept), refused with a closed reason (Coding tasks the person did not
 * confirm, a Coding run that still holds the runtime slot, no paired app session for a removal that
 * destroys Coding History), or failed with the envelope's closed `errorKind` (#4666).
 */
const PROJECT_REMOVAL_OPERATION = defineActivityLogOperation({
  ...PROJECT_OUTCOME_REGISTRATION,
  op: "project.removal",
  emitter: "store-handlers.recordProjectRemoval",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "removed",
        "refused-coding-tasks",
        "refused-run-active",
        "refused-not-paired",
        "refused-multi-root",
        "failed",
      ],
    },
    chatCount: { type: "integer", dataClass: "count", required: true },
    codingHistoryRemoved: { type: "boolean", dataClass: "closed-enum", required: true },
    githubAccessRevoked: { type: "boolean", dataClass: "closed-enum", required: true },
    workspacesRemoved: { type: "integer", dataClass: "count", required: true },
    workspacesKept: { type: "integer", dataClass: "count", required: true },
    // Kept worktrees whose governed removal was attempted and refused or failed (#4667).
    workspacesRefused: { type: "integer", dataClass: "count", required: true },
    // Retained runtime sessions a process still holds open; the next pruning removes them (#4667).
    sessionsBlocked: { type: "integer", dataClass: "count", required: true },
    // Image records of the vault that could not be read: never deleted, never blocking (#4667).
    attachmentsUnreadable: { type: "integer", dataClass: "count", required: true },
    // The removed repository's run still holds the runtime slot: its stop and reap failed (#4667).
    runtimeKept: { type: "boolean", dataClass: "closed-enum", required: true },
    // The id the `task-workspace.repository.*` lines name, once the registration was resolved.
    repositoryId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    ...PROJECT_OUTCOME_COMPLETENESS_FIELDS,
  },
  failureClasses: ["project-removal"],
  proofIds: ["project.removal.outcome"],
});

/**
 * The outcome of deleting one chat for good: how many image records of the vault could not be read
 * and stayed on disk. Such a record names no chat it can be proven to belong to, so it is neither
 * deleted nor allowed to block the deletion (#4667).
 */
const CHAT_DELETION_OPERATION = defineActivityLogOperation({
  ...PROJECT_OUTCOME_REGISTRATION,
  op: "chat.deletion",
  emitter: "store-handlers.recordChatDeletion",
  fields: {
    attachmentsUnreadable: { type: "integer", dataClass: "count", required: true },
    ...PROJECT_OUTCOME_COMPLETENESS_FIELDS,
  },
  failureClasses: ["chat-deletion"],
  proofIds: ["chat.deletion.outcome"],
});

function recordChatDeletion(ctx: RouteContext, attachmentsUnreadable: number): void {
  processServerLogSink().write(
    activityLogEvent(
      CHAT_DELETION_OPERATION,
      { correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID, status: 204 },
      { attachmentsUnreadable, completeness: "complete", loss: "none" },
    ),
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Body parsing helpers
// ──────────────────────────────────────────────────────────────────────────

// The route's correlation id travels to the bounded reader, so an oversized body's rejection line
// joins the timeline of the request that answered 413 (#4667).
async function readJsonObject(
  req: IncomingMessage,
  correlationId: string | undefined,
): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readBoundedRequestBody(req, MAX_STORE_BODY_BYTES, undefined, correlationId);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) throw error;
    throw new InvalidRequest("Failed to read request body.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidRequest("Request body is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InvalidRequest("Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

class InvalidRequest extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "InvalidRequest";
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Error mapping
// ──────────────────────────────────────────────────────────────────────────

function uiStoreErrorResult(error: UiStoreError): RouteResult {
  return { status: error.status, body: errorBody(error.code, error.message) };
}

function badRequest(code: string, message: string): RouteResult {
  return { status: 400, body: errorBody(code, message) };
}

function notFoundResult(message: string): RouteResult {
  return { status: 404, body: errorBody("NOT_FOUND", message) };
}

function forbiddenResult(code: string, message: string): RouteResult {
  return { status: 403, body: errorBody(code, message) };
}

function payloadTooLarge(): RouteResult {
  return {
    status: 413,
    body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
  };
}

async function runHandler(worker: () => Promise<RouteResult> | RouteResult): Promise<RouteResult> {
  try {
    return await worker();
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return payloadTooLarge();
    if (error instanceof InvalidRequest) return badRequest("INVALID_REQUEST", error.message);
    if (error instanceof UiStoreError) return uiStoreErrorResult(error);
    throw error;
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Field validators (typed narrowing from JSON)
// ──────────────────────────────────────────────────────────────────────────

function requireString(body: Record<string, unknown>, name: string): string {
  const v = body[name];
  if (typeof v !== "string" || v.length === 0) {
    throw new InvalidRequest(`Field "${name}" is required.`);
  }
  return v;
}

function optionalString(body: Record<string, unknown>, name: string): string | undefined {
  const v = body[name];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new InvalidRequest(`Field "${name}" must be a string.`);
  return v;
}

function assertChatModelId(deps: UiHandlerDeps, modelId: string): void {
  const config = currentGatewayConfig(deps);
  const capability =
    config === undefined ? findCapability(modelId) : findConfiguredCapability(config, modelId);
  if (capability?.kind !== "chat") {
    throw new InvalidRequest('Field "selectedModel" must be a configured chat model id.');
  }
}

function requireChatModelId(
  deps: UiHandlerDeps,
  body: Record<string, unknown>,
  name: string,
): string {
  const modelId = requireString(body, name);
  assertChatModelId(deps, modelId);
  return modelId;
}

function optionalChatModelId(
  deps: UiHandlerDeps,
  body: Record<string, unknown>,
  name: string,
): string | undefined {
  const modelId = optionalString(body, name);
  if (modelId !== undefined) assertChatModelId(deps, modelId);
  return modelId;
}

function optionalBoolean(body: Record<string, unknown>, name: string): boolean | undefined {
  const v = body[name];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new InvalidRequest(`Field "${name}" must be a boolean.`);
  return v;
}

function requireNumber(body: Record<string, unknown>, name: string): number {
  const v = body[name];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new InvalidRequest(`Field "${name}" must be a finite number.`);
  }
  return v;
}

const ROLES: ReadonlySet<string> = new Set(["user", "assistant", "system"]);
const WORKFLOW_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

// Issue #66 — taskType labels non-workflow harness runs (verify, explain-plan) so the chat can
// render a non-ambiguous label. Constrained to a-z/0-9/`-` so the value stays URL-safe and
// matches the BFF descriptor taskType identifiers (verify, explain-plan).
const MAX_TASK_TYPE = 64;
const TASK_TYPE_RE = /^[a-z][a-z0-9-]*$/;

function optionalTaskType(body: Record<string, unknown>): string | undefined {
  const v = body.taskType;
  if (v === undefined) return undefined;
  if (
    typeof v !== "string" ||
    v.length === 0 ||
    v.length > MAX_TASK_TYPE ||
    !TASK_TYPE_RE.test(v)
  ) {
    throw new InvalidRequest('Field "taskType" must match [a-z][a-z0-9-]* (≤ 64 chars).');
  }
  return v;
}

function requireRole(body: Record<string, unknown>): ChatRole {
  const v = body.role;
  if (typeof v !== "string" || !ROLES.has(v)) {
    throw new InvalidRequest('Field "role" must be one of user, assistant, system.');
  }
  return v as ChatRole;
}

function optionalWorkflowStatus(body: Record<string, unknown>): WorkflowStatus | undefined {
  const v = body.workflowStatus;
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !WORKFLOW_STATUSES.has(v)) {
    throw new InvalidRequest('Field "workflowStatus" is not a recognized value.');
  }
  return v as WorkflowStatus;
}

function requireQuery(ctx: RouteContext, name: string): string {
  const v = ctx.url.searchParams.get(name);
  if (v === null || v.length === 0) throw new InvalidRequest(`Query "${name}" is required.`);
  return v;
}

// Issue #4459 — a project path that identifies an already registered project takes the stored
// separator form, so a Windows caller may send either separator.
function requireProjectPathQuery(ctx: RouteContext): string {
  return canonicalProjectPathKey(requireQuery(ctx, "projectPath"));
}

function requireProjectPathField(body: Record<string, unknown>): string {
  return canonicalProjectPathKey(requireString(body, "projectPath"));
}

function optionalBoundedQueryInteger(
  ctx: RouteContext,
  name: string,
  fallback: number,
  max: number,
): number {
  const raw = ctx.url.searchParams.get(name);
  if (raw === null || raw.length === 0) return fallback;
  return boundedQueryInteger(raw, name, max);
}

function boundedQueryInteger(raw: string, name: string, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new InvalidRequest(`Query "${name}" must be a positive integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new InvalidRequest(`Query "${name}" must be between 1 and ${String(max)}.`);
  }
  return value;
}

// ──────────────────────────────────────────────────────────────────────────
// Response projections
// ──────────────────────────────────────────────────────────────────────────

function putPreferredProjectFirst(
  projects: readonly ProjectWithAvailability[],
  preferredProjectPath: string | undefined,
): readonly ProjectWithAvailability[] {
  if (preferredProjectPath === undefined) return projects;
  const preferred = projects.find((project) => project.path === preferredProjectPath);
  if (preferred === undefined) return projects;
  return [preferred, ...projects.filter((project) => project.path !== preferredProjectPath)];
}

function chatBelongsToProject(deps: UiHandlerDeps, projectPath: string, chatId: string): boolean {
  return deps.store.findChatById(chatId)?.projectPath === projectPath;
}

// Epic #177 audit: the chat PATCH path scanned every project's chat list per request
// (O(projects × chats)). The chat id is unique across projects, so `UiStore.findChatById` is a
// single-row SELECT. Helper preserved so callers stay decoupled from the store interface.
function findChatById(deps: UiHandlerDeps, chatId: string): Chat | undefined {
  return deps.store.findChatById(chatId);
}

function messageBelongsToChat(deps: UiHandlerDeps, chatId: string, messageId: string): boolean {
  return deps.store.findMessageById(messageId)?.chatId === chatId;
}

// ──────────────────────────────────────────────────────────────────────────
// Route 13 — GET /api/projects
// ──────────────────────────────────────────────────────────────────────────

export async function handleListProjects(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  // Managed worktrees are registered so server-owned trust, manifests, and verification resolve
  // their exact root identity. They are implementation details, not folders the human selected.
  // Filter before availability projection so an unpaired catalog read never exposes their paths.
  const visibleProjects = userFacingProjects(
    deps.store.listProjects(),
    deps.managedTaskWorkspaceRoot,
  );
  const projects = putPreferredProjectFirst(
    await projectsWithWorkspaceAvailability(deps.store, visibleProjects, ctx),
    deps.preferredProjectPath,
  );
  return { status: 200, body: { projects } };
}

function reportProjectTrustGrantFailure(
  deps: UiHandlerDeps,
  correlationId: string,
  error: unknown,
): string {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: "project.create.trust.grant",
      source: "store-handlers",
      error,
      summary: "server-operation-failed",
      redact: (message): string => {
        const redacted = deps.redactor(message);
        return typeof redacted === "string" ? redacted : "[REDACTED]";
      },
    }),
  );
  return correlationId;
}

function projectTrustRemainsRestricted(deps: UiHandlerDeps, projectPath: string): boolean {
  const status = deps.workspaceScriptTrust?.status;
  if (status === undefined) return true;
  try {
    return status(projectPath).trust !== "trusted";
  } catch {
    return true;
  }
}

function isExplicitProjectSelection(body: Record<string, unknown>): boolean {
  const intent = body.selectionIntent;
  if (
    intent !== undefined &&
    intent !== "explicit-folder-selection" &&
    intent !== "file-navigation"
  )
    throw new InvalidRequest('Field "selectionIntent" must name a recognized selection intent.');
  return intent === "explicit-folder-selection";
}

// ──────────────────────────────────────────────────────────────────────────
// Route 14 — POST /api/projects
// ──────────────────────────────────────────────────────────────────────────

// The project projection with its readability refusal recorded under the request's correlation id.
function withAvailability(
  deps: UiHandlerDeps,
  ctx: RouteContext,
  project: Project,
): Promise<ProjectWithAvailability> {
  return projectWithWorkspaceAvailability(deps.store, project, ctx);
}

// A folder Keiko may not read, or one in or around Keiko's own data, is a folder the person
// replaces ("Keiko may not use this folder"), never a malformed request.
async function refusedProjectFolder(
  deps: UiHandlerDeps,
  normalizedPath: string,
  correlationId: string | undefined,
): Promise<RouteResult | undefined> {
  if (await pathDeniedAsyncRecorded(normalizedPath, correlationId))
    return forbiddenResult(
      "DENIED",
      "The project path is excluded from Keiko's safe read surface.",
    );
  if (uiDbOverlapsProject(deps.uiDbPath, normalizedPath))
    return forbiddenResult("DENIED", "The project path overlaps Keiko's own data.");
  return undefined;
}

export async function handleCreateProject(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const body = await readJsonObject(ctx.req, ctx.correlationId);
    const path = requireString(body, "path");
    const name = optionalString(body, "name");
    const explicitSelection = isExplicitProjectSelection(body);
    const normalizedPath = validateProjectPath(path, { mustExist: true });
    const refused = await refusedProjectFolder(deps, normalizedPath, ctx.correlationId);
    if (refused !== undefined) return refused;
    // The store owner writes the project row and its single-root workspace manifest in one
    // transaction (`createProjectRecord`). A successful response therefore exposes a current
    // membership projection; consumers never synthesize or assume membership client-side.
    const registeredPaths = new Set(deps.store.listProjects().map((project) => project.path));
    const project = deps.store.createProject(normalizedPath, name, ctx.correlationId);
    // The first explicit folder selection grants trust; reopening an existing canonical project
    // preserves its trust decision, including revocation and invalidation. The store resolves aliases
    // to that same registered path. The trust service resolves
    // every authoritative dimension itself (manifest/root/object identity and package.json basis);
    // the browser supplies only the path it already selected. When the service is unavailable the
    // project remains registered but restricted, preserving the legacy injectable test seam without
    // inventing browser-side authority.
    try {
      if (explicitSelection && !registeredPaths.has(project.path))
        deps.workspaceScriptTrust?.grant(project.path, ctx.correlationId);
    } catch (error) {
      const correlationId = reportProjectTrustGrantFailure(
        deps,
        ctx.correlationId ?? randomUUID(),
        error,
      );
      const projectWithAvailability = await withAvailability(deps, ctx, project);
      // The trust write and its bounded-history prune are separate store operations. If the write
      // committed before pruning failed, re-read the governed state instead of falsely telling the
      // operator that authority stayed restricted.
      if (!projectTrustRemainsRestricted(deps, project.path)) {
        return { status: 201, body: { project: projectWithAvailability } };
      }
      return {
        status: 201,
        body: {
          project: projectWithAvailability,
          warning: {
            code: "PROJECT_TRUST_GRANT_FAILED",
            message: "The project was registered but remains restricted.",
            correlationId,
          },
        },
      };
    }
    return {
      status: 201,
      body: { project: await withAvailability(deps, ctx, project) },
    };
  });
}

// ──────────────────────────────────────────────────────────────────────────
// Route 15 — PATCH /api/projects?path=...
// ──────────────────────────────────────────────────────────────────────────

function buildProjectPatch(body: Record<string, unknown>): UpdateProjectPatch {
  const name = optionalString(body, "name");
  const favorite = optionalBoolean(body, "favorite");
  return {
    ...(name !== undefined ? { name } : {}),
    ...(favorite !== undefined ? { favorite } : {}),
  };
}

async function reconnectExistingProject(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  targetPath: string,
): Promise<ProjectWithAvailability> {
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  try {
    const project = await projectWithWorkspaceAvailability(
      deps.store,
      deps.store.reconnectProject(targetPath, ctx.correlationId),
      ctx,
    );
    processServerLogSink().write(
      activityLogEvent(
        PROJECT_WORKSPACE_RECONNECT_OPERATION,
        { correlationId, status: 200 },
        {
          outcome: project.workspaceAvailable ? "available" : "unavailable",
          completeness: "complete",
          loss: "none",
        },
      ),
    );
    return project;
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "project.workspace.reconnect",
        source: "store-handlers",
        error,
        summary: "server-operation-failed",
        // Reconnect failures can contain an absolute local path. Diagnostics need the structured
        // class and frames, never an error string that depends on a caller-provided redactor.
        redact: (): string => "server-operation-failed",
      }),
    );
    throw error;
  }
}

export async function handleUpdateProject(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const targetPath = requireQuery(ctx, "path");
    const body = await readJsonObject(ctx.req, ctx.correlationId);
    const patch = buildProjectPatch(body);
    // An empty PATCH is the existing-project reconnect operation. Re-entering the store's
    // existing-only paired-write owner repairs a missing single-root manifest atomically without
    // admitting an unregistered path; ordinary metadata patches stay on updateProject.
    if (Object.keys(patch).length === 0) {
      return {
        status: 200,
        body: { project: await reconnectExistingProject(ctx, deps, targetPath) },
      };
    }
    const project = deps.store.updateProject(targetPath, patch);
    return {
      status: 200,
      body: { project: await withAvailability(deps, ctx, project) },
    };
  });
}

// ──────────────────────────────────────────────────────────────────────────
// Route 16 — DELETE /api/projects?path=...
// ──────────────────────────────────────────────────────────────────────────

function requestedCodingHistoryRemoval(ctx: RouteContext): boolean {
  const flag = ctx.url.searchParams.get("removeCodingHistory");
  if (flag === null) return false;
  if (flag !== "true") throw new InvalidRequest('Query "removeCodingHistory" must be "true".');
  return true;
}

type ProjectRemovalRefusal =
  "refused-coding-tasks" | "refused-run-active" | "refused-not-paired" | "refused-multi-root";

const PROJECT_REMOVAL_REFUSALS: Readonly<
  Record<
    ProjectRemovalRefusal,
    { readonly status: number; readonly code: string; readonly message: string }
  >
> = {
  "refused-coding-tasks": {
    status: 409,
    code: "PROJECT_HAS_CODING_TASKS",
    message: "This repository still has Coding tasks. Confirm to remove it together with them.",
  },
  "refused-run-active": {
    status: 409,
    code: "ACTIVE_RUN_CONFLICT",
    message: "Stop the active run or confirm its recovery before removing this repository.",
  },
  // The refusal an unpaired Coding History read gets, so the caller learns nothing about whether
  // the repository holds tasks (ADR-0141 D6): destroying history needs the pairing reading it needs.
  "refused-not-paired": {
    status: 404,
    code: "CODING_HISTORY_UNAVAILABLE",
    message: "Coding task not available.",
  },
  // A folder of a workspace with several folders leaves that workspace in the workspace editor
  // first. Its own code, so a client never reads another invalid request as this one (#4667).
  "refused-multi-root": {
    status: 409,
    code: "PROJECT_IN_MULTI_ROOT_WORKSPACE",
    message: "Remove this folder from its workspace with several folders first.",
  },
};

interface ProjectRemovalRecord {
  readonly outcome: ProjectRemovalRefusal | "removed" | "failed";
  readonly status: number;
  readonly chatCount?: number;
  readonly codingHistoryRemoved?: boolean;
  readonly githubAccessRevoked?: boolean;
  readonly workspacesRemoved?: number;
  readonly workspacesKept?: number;
  readonly workspacesRefused?: number;
  readonly sessionsBlocked?: number;
  readonly attachmentsUnreadable?: number;
  readonly runtimeKept?: boolean;
  readonly repositoryId?: string;
  /** Something the removal set out to end stayed: the removal stands, the line says partial. */
  readonly partial?: boolean;
  readonly errorKind?: "invalid-request" | "validation-failed" | "internal";
}

// What a removal record states when it does not say otherwise: nothing removed, nothing kept.
const NO_REMOVAL_EFFECTS = {
  chatCount: 0,
  codingHistoryRemoved: false,
  githubAccessRevoked: false,
  workspacesRemoved: 0,
  workspacesKept: 0,
  workspacesRefused: 0,
  sessionsBlocked: 0,
  attachmentsUnreadable: 0,
  runtimeKept: false,
} as const;

function recordProjectRemoval(ctx: RouteContext, record: ProjectRemovalRecord): void {
  const effects = { ...NO_REMOVAL_EFFECTS, ...record };
  processServerLogSink().write(
    activityLogEvent(
      PROJECT_REMOVAL_OPERATION,
      {
        correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
        status: record.status,
        ...(record.errorKind === undefined ? {} : { level: "warn", errorKind: record.errorKind }),
      },
      {
        outcome: record.outcome,
        chatCount: effects.chatCount,
        codingHistoryRemoved: effects.codingHistoryRemoved,
        githubAccessRevoked: effects.githubAccessRevoked,
        workspacesRemoved: effects.workspacesRemoved,
        workspacesKept: effects.workspacesKept,
        workspacesRefused: effects.workspacesRefused,
        sessionsBlocked: effects.sessionsBlocked,
        attachmentsUnreadable: effects.attachmentsUnreadable,
        runtimeKept: effects.runtimeKept,
        ...(record.repositoryId === undefined ? {} : { repositoryId: record.repositoryId }),
        completeness: record.partial === true ? "partial" : "complete",
        loss: "none",
      },
    ),
  );
}

function refuseProjectRemoval(
  ctx: RouteContext,
  refusal: ProjectRemovalRefusal,
  repositoryId?: string,
): RouteResult {
  const { status, code, message } = PROJECT_REMOVAL_REFUSALS[refusal];
  recordProjectRemoval(ctx, {
    outcome: refusal,
    status,
    ...(repositoryId === undefined ? {} : { repositoryId }),
  });
  return { status, body: errorBody(code, message, ctx.correlationId) };
}

type ProjectRemovalErrorKind = NonNullable<ProjectRemovalRecord["errorKind"]>;

function projectRemovalFailureStatus(error: unknown): number {
  if (error instanceof UiStoreError) return error.status;
  return error instanceof InvalidRequest ? 400 : 500;
}

function projectRemovalErrorKind(error: unknown): ProjectRemovalErrorKind {
  if (error instanceof InvalidRequest) return "invalid-request";
  return error instanceof UiStoreError ? "validation-failed" : "internal";
}

function recordProjectRemovalFailure(ctx: RouteContext, error: unknown): void {
  recordProjectRemoval(ctx, {
    outcome: "failed",
    status: projectRemovalFailureStatus(error),
    errorKind: projectRemovalErrorKind(error),
  });
}

// The rows are gone when this runs, so a failure cannot fail the removal; it is named once, body-free,
// so an operator sees what was left behind (an unreachable image keeps its time to live; an active
// binding keeps pointing at a repository that is no longer registered).
function reportRemovalCleanupFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  error: unknown,
  source: RemovalCleanupSource,
): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
      operation: "DELETE /api/projects",
      source: `store-handlers.${source}`,
      error,
      summary: "server-operation-failed",
      redact: (): string => "server-operation-failed",
    }),
  );
}

function detachActiveManagedBinding(
  reportFailure: RemovalCleanupReporter,
  deps: UiHandlerDeps,
): void {
  try {
    deps.workspaceLifecycle?.clearActive();
  } catch (error) {
    reportFailure(error, "binding-detach");
  }
}

type RemovalOutcome = RepositoryRemovalOutcome<CommittedRemoval>;

// Check the process-wide repository reservation before waiting on any related actor and again in
// the same synchronous operation as the write. A retained undo window ends only after commit.
// A write that returns `undefined` withdrew: it found Coding tasks it may not remove.
async function removeThroughRuntime(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  repository: RemovedRepository,
  write: () => CommittedRemoval | undefined,
): Promise<RemovalOutcome> {
  const occupied = (): boolean =>
    (deps.codingRepositoryInUse?.(repository.owns, ctx.correlationId) ??
      deps.workbenchWorkspaceInUse?.((instance) => repository.owns(instance.repositoryRoot))) ===
    true;
  if (occupied()) return { admitted: false, withdrawn: false };
  const guard = { busy: false };
  const guardedWrite = (): CommittedRemoval | undefined => {
    guard.busy = occupied();
    return guard.busy ? undefined : write();
  };
  const pending =
    deps.removeCodingRepository?.(repository.owns, guardedWrite, ctx.correlationId) ??
    deps.codingRuntimeOrchestrator?.removeRepository(
      repository.owns,
      guardedWrite,
      ctx.correlationId,
    );
  if (pending !== undefined) {
    const outcome = await pending;
    return guard.busy ? { admitted: false, withdrawn: false } : outcome;
  }
  // Without a runtime there is no lane to wait for; the write runs now, and a throw still reaches
  // the caller's await.
  const committed = guardedWrite();
  return committed === undefined
    ? { admitted: false, withdrawn: !guard.busy }
    : { admitted: true, committed, runtimeKept: false };
}

// The registration a removal ends is a single-root one; a multi-root workspace is dissolved in the
// workspace editor, and is refused before anything the removal would end is touched.
function boundToMultiRootWorkspace(deps: UiHandlerDeps, projectPath: string): boolean {
  const record = deps.store.findWorkspaceManifestRecordByProject(projectPath);
  return record !== undefined && record.rootProjects.length > 1;
}

interface RemovedRepositoryScope {
  readonly projectPath: string;
  readonly workspaces: ReturnType<typeof workspacesOfRepository>;
  readonly activeWorkspaceBound: boolean;
  readonly ownsWorkspaceRepository: RemovedRepository["owns"];
  readonly decisionRepositoryIds: readonly string[];
  readonly githubAccessGranted: boolean;
}

// What the removal must end besides the rows, read while the repository is still registered
// (reading the active binding repairs a missing registration, so it must not wait until after).
function removedRepositoryScope(
  deps: UiHandlerDeps,
  repository: RemovedRepository,
  reportFailure: RemovalCleanupReporter,
): RemovedRepositoryScope {
  const decisionRepositoryIds = repository.grantRepositoryIds;
  return {
    projectPath: repository.projectPath,
    workspaces: workspacesOfRepository(deps, repository, reportFailure),
    activeWorkspaceBound: activeWorkspaceBelongsTo(deps, repository, reportFailure),
    ownsWorkspaceRepository: repository.owns,
    decisionRepositoryIds,
    githubAccessGranted: decisionRepositoryIds.some(
      (id) => deps.store.readGitHubIssueReaderAuthorization(id)?.authorized === true,
    ),
  };
}

// One write ends the registration, the selections and GitHub reading together.
// The removed chats' answers still being generated end only once the rows are committed away, so a
// write that fails leaves both the chats and their answers; their images go right after.
function commitProjectRemoval(
  deps: UiHandlerDeps,
  scope: RemovedRepositoryScope,
  deletedChatIds: readonly string[],
  purge: (() => void) | undefined,
  reportFailure: RemovalCleanupReporter,
  correlationId: string | undefined,
): void {
  deps.store.deleteProject(
    scope.projectPath,
    () => (): void => {
      // The database already ended its selections. An injected lifecycle can keep its own pointer.
      // End that one only after commit, before any other cleanup can change it.
      if (scope.activeWorkspaceBound) detachActiveManagedBinding(reportFailure, deps);
      for (const chatId of deletedChatIds) {
        interruptChatGenerations(deps, chatId);
        cancelScheduledChatSummary(chatId);
      }
      try {
        purge?.();
      } catch (error) {
        reportFailure(error, "attachment-purge");
      }
    },
    {
      decisionRepositoryIds: scope.decisionRepositoryIds,
      ownsTaskWorkspaceRepositoryRoot: scope.ownsWorkspaceRepository,
    },
    correlationId,
  );
}

interface CommittedRemoval {
  readonly scope: RemovedRepositoryScope;
  /** The repository's ordinary chats and its Coding task chats. */
  readonly deletedChatIds: readonly string[];
  readonly codingHistoryRemoved: boolean;
  readonly attachmentsUnreadable: number;
}

// The removal's one synchronous turn: the chats are listed, their images staged and the rows
// deleted with nothing in between, so no chat or image created meanwhile escapes the purge. Fail
// closed like a single chat's delete without losing images to a removal that then does not happen:
// the vault is enumerated before any row goes (a listing fault leaves the repository in place for a
// retry) and the images are deleted only after the rows are committed.
function writeProjectRemoval(
  deps: UiHandlerDeps,
  repository: RemovedRepository,
  removeCodingHistory: boolean,
  reportFailure: RemovalCleanupReporter,
  correlationId: string | undefined,
): CommittedRemoval | undefined {
  const { projectPath } = repository;
  // Read again on the lane: a first run of this repository may have recorded its task since the
  // request was read. Without consent to remove Coding History the removal withdraws (#4667).
  const taskChatIds = codingTaskChatIds(deps, projectPath);
  if (taskChatIds.length > 0 && !removeCodingHistory) return undefined;
  const deletedChatIds = [
    ...deps.store.listChats(projectPath).map((chat) => chat.id),
    ...taskChatIds,
  ];
  let attachmentsUnreadable = 0;
  const purge = deps.conversationAttachmentStore?.stageDeleteForChats(
    projectPath,
    deletedChatIds,
    (count) => {
      attachmentsUnreadable = count;
    },
  );
  const scope = removedRepositoryScope(deps, repository, reportFailure);
  commitProjectRemoval(deps, scope, deletedChatIds, purge, reportFailure, correlationId);
  const codingHistoryRemoved = taskChatIds.length > 0;
  return { scope, deletedChatIds, codingHistoryRemoved, attachmentsUnreadable };
}

function codingTaskChatIds(deps: UiHandlerDeps, projectPath: string): readonly string[] {
  return deps.store.codingHistory?.taskChatIdsForProject(projectPath) ?? [];
}

async function removeProject(ctx: RouteContext, deps: UiHandlerDeps): Promise<RouteResult> {
  const requestedPath = validateProjectPath(requireQuery(ctx, "path"), { mustExist: false });
  const removeCodingHistory = requestedCodingHistoryRemoval(ctx);
  // Reading Coding History needs the paired app session; destroying it needs nothing less.
  if (removeCodingHistory && resolveAppSessionReadAuthority(deps, ctx.req) === undefined) {
    return refuseProjectRemoval(ctx, "refused-not-paired");
  }
  const projectPath = registeredProjectPathFor(deps, requestedPath);
  if (codingTaskChatIds(deps, projectPath).length > 0 && !removeCodingHistory) {
    return refuseProjectRemoval(ctx, "refused-coding-tasks");
  }
  if (boundToMultiRootWorkspace(deps, projectPath)) {
    return refuseProjectRemoval(ctx, "refused-multi-root");
  }
  const leftovers = { count: 0 };
  const reportFailure: RemovalCleanupReporter = (error, source): void => {
    leftovers.count += 1;
    reportRemovalCleanupFailure(ctx, deps, error, source);
  };
  const repository = removedRepository(deps, projectPath);
  const outcome = await removeThroughRuntime(ctx, deps, repository, () =>
    writeProjectRemoval(deps, repository, removeCodingHistory, reportFailure, ctx.correlationId),
  );
  if (!outcome.admitted) {
    const refusal = outcome.withdrawn ? "refused-coding-tasks" : "refused-run-active";
    return refuseProjectRemoval(ctx, refusal, repository.repositoryId);
  }
  const left = await cleanUpRemovedRepository(ctx, deps, outcome.committed, reportFailure);
  recordRemoved(ctx, repository, outcome, {
    ...left,
    failedSteps: leftovers.count,
  });
  return { status: 204, body: null };
}

// The line of a removal that happened: what went, and whether anything it set out to end stayed.
function recordRemoved(
  ctx: RouteContext,
  repository: RemovedRepository,
  { committed, runtimeKept }: Extract<RemovalOutcome, { readonly admitted: true }>,
  left: RemovalLeftovers & { readonly failedSteps: number },
): void {
  recordProjectRemoval(ctx, {
    outcome: "removed",
    status: 204,
    repositoryId: repository.repositoryId,
    chatCount: committed.deletedChatIds.length,
    codingHistoryRemoved: committed.codingHistoryRemoved,
    githubAccessRevoked: committed.scope.githubAccessGranted,
    workspacesRemoved: left.workspaces.removed,
    workspacesKept: left.workspaces.kept,
    workspacesRefused: left.workspaces.refused,
    sessionsBlocked: left.sessionsBlocked,
    attachmentsUnreadable: committed.attachmentsUnreadable,
    runtimeKept,
    partial:
      left.failedSteps > 0 ||
      left.workspaces.refused > 0 ||
      left.sessionsBlocked > 0 ||
      runtimeKept,
  });
}

interface RemovalLeftovers {
  readonly workspaces: Awaited<ReturnType<typeof removeManagedWorkspaces>>;
  readonly sessionsBlocked: number;
}

// Everything the removal ends once the registration is gone (the active pointer already went with
// the write), in the order that keeps a failure from stranding the next step: the settled
// worktrees, then the retained sessions and cut-off undos of the deleted tasks, then each removed chat's in-memory
// grants and indexes.
async function cleanUpRemovedRepository(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  { scope, deletedChatIds }: CommittedRemoval,
  reportFailure: RemovalCleanupReporter,
): Promise<RemovalLeftovers> {
  const workspaces = await removeManagedWorkspaces(
    deps,
    scope.workspaces,
    ctx.correlationId,
    reportFailure,
  );
  const sessionsBlocked = pruneRetainedSessions(deps, reportFailure);
  pruneOpenReverts(deps, reportFailure);
  for (const chatId of deletedChatIds) {
    revokeJiraChatAccess(deps, chatId, ctx.correlationId);
    clearGroundedContextIndexesForConversation(chatId);
    clearGroundedTurnsForConversation(chatId);
  }
  clearGroundedContextIndexesForWorkspace(scope.projectPath);
  clearGroundedTurnsForWorkspace(scope.projectPath);
  return { workspaces, sessionsBlocked };
}

export function handleDeleteProject(ctx: RouteContext, deps: UiHandlerDeps): Promise<RouteResult> {
  return runHandler(async () => {
    try {
      return await removeProject(ctx, deps);
    } catch (error) {
      // A folder that joined the project's workspace after the check above is the same refusal.
      if (error instanceof UiStoreError && error.code === "PROJECT_IN_MULTI_ROOT_WORKSPACE") {
        return refuseProjectRemoval(ctx, "refused-multi-root");
      }
      recordProjectRemovalFailure(ctx, error);
      throw error;
    }
  });
}

function runHandlerSync(worker: () => RouteResult): RouteResult {
  try {
    return worker();
  } catch (error) {
    if (error instanceof InvalidRequest) return badRequest("INVALID_REQUEST", error.message);
    if (error instanceof UiStoreError) return uiStoreErrorResult(error);
    throw error;
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Route 17 — GET /api/chats?projectPath=..., or ?history=1 for the chats of every folder
// ──────────────────────────────────────────────────────────────────────────

function validateChatPagination(params: URLSearchParams): void {
  for (const key of ["history", "cursor", "id", "limit"]) {
    if (params.getAll(key).length > 1 || params.get(key) === "")
      throw new InvalidRequest(`Query "${key}" requires a single value.`);
  }
  if (params.has("before") || params.has("beforeUpdatedAt"))
    throw new InvalidRequest("Use history and cursor for chat pagination.");
  if (params.has("history")) {
    if (params.get("history") !== "1" || params.has("id"))
      throw new InvalidRequest("Choose a chat or history.");
  } else if (params.has("cursor")) {
    throw new InvalidRequest("A cursor requires history.");
  }
}

function historyCursor(ctx: RouteContext): number | undefined {
  return ctx.url.searchParams.has("cursor")
    ? boundedQueryInteger(requireQuery(ctx, "cursor"), "cursor", Number.MAX_SAFE_INTEGER)
    : undefined;
}

// Chat History belongs to the person, not to the folder opened last: a chat of any other folder
// would be out of reach. A managed worktree is no folder the person chose, so its chats stay out.
function readWholeChatHistory(ctx: RouteContext, deps: UiHandlerDeps, limit: number): RouteResult {
  const folders = userFacingProjects(deps.store.listProjects(), deps.managedTaskWorkspaceRoot).map(
    (project) => project.path,
  );
  const { withheldChatCount, ...page } = deps.store.listChatHistory(
    undefined,
    limit,
    historyCursor(ctx),
    folders,
  );
  const { chats } = page;
  logChatHistoryRead(
    {
      chatCount: chats.length,
      folderCount: new Set(chats.map((chat) => chat.projectPath)).size,
      withheldChatCount: withheldChatCount ?? 0,
      morePages: page.nextCursor !== undefined,
    },
    ctx.correlationId,
  );
  return {
    status: 200,
    body: { ...page, chats: chats.map((chat) => chatWithToolModePolicy(chat, deps)) },
  };
}

export function handleListChats(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  return runHandlerSync(() => {
    const params = ctx.url.searchParams;
    validateChatPagination(params);
    const limit = optionalBoundedQueryInteger(
      ctx,
      "limit",
      DEFAULT_CHAT_LIST_LIMIT,
      MAX_CHAT_LIST_LIMIT,
    );
    if (params.has("history") && !params.has("projectPath")) {
      return readWholeChatHistory(ctx, deps, limit);
    }
    const projectPath = requireProjectPathQuery(ctx);
    if (params.has("id")) {
      const selected = findChatById(deps, requireQuery(ctx, "id"));
      const chats =
        selected?.projectPath === projectPath ? [chatWithToolModePolicy(selected, deps)] : [];
      return { status: 200, body: { chats } };
    }
    const page = params.has("history")
      ? deps.store.listChatHistory(projectPath, limit, historyCursor(ctx))
      : { chats: deps.store.listChats(projectPath, limit) };
    const chats = page.chats.map((chat) => chatWithToolModePolicy(chat, deps));
    return { status: 200, body: { ...page, chats } };
  });
}

function chatWithToolModePolicy(chat: Chat, deps: UiHandlerDeps): Chat {
  const toolModeCeiling = resolveEffectiveCodingWorkbenchMode(
    "autonomous-delivery",
    deps.autonomousDeliveryDeploymentCeiling,
  );
  return {
    ...chat,
    toolModeCeiling,
    effectiveToolMode: resolveEffectiveCodingWorkbenchMode(chat.toolMode, toolModeCeiling),
  };
}

// ──────────────────────────────────────────────────────────────────────────
// Route 18 — POST /api/chats
// ──────────────────────────────────────────────────────────────────────────

export async function handleCreateChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const body = await readJsonObject(ctx.req, ctx.correlationId);
    const projectPath = requireProjectPathField(body);
    const title = requireString(body, "title");
    const selectedModel = requireChatModelId(deps, body, "selectedModel");
    const branchLabel = optionalString(body, "branchLabel");
    await assertChatPathAllowed(projectPath, deps, ctx);
    const chat = deps.store.createChat(projectPath, title, selectedModel, {
      ...(branchLabel === undefined ? {} : { branchLabel }),
      correlationId: ctx.correlationId,
    });
    return { status: 201, body: { chat: chatWithToolModePolicy(chat, deps) } };
  });
}

// ──────────────────────────────────────────────────────────────────────────
// Route 19 — PATCH /api/chats?id=...
// ──────────────────────────────────────────────────────────────────────────

// Issue #184 — bound the number of paths the BFF will accept on one binding. Higher than the
// realistic ad-hoc selection size (Files window selection caps at a handful) but low enough to
// prevent JSON-blob inflation in connected_scope_paths. The store enforces the same cap as a
// defense-in-depth subset of this gate.
const MAX_CONNECTED_SCOPE_PATHS = 50;

function isSelectedScopeKind(value: unknown): value is SelectedScopeKind {
  return typeof value === "string" && SELECTED_SCOPE_KIND_SET.has(value as SelectedScopeKind);
}

function validateScopeKind(value: unknown): SelectedScopeKind {
  if (!isSelectedScopeKind(value)) {
    throw new InvalidRequest('Field "connectedScope.kind" must be a recognized scope kind.');
  }
  return value;
}

function assertScopePathCount(kind: SelectedScopeKind, count: number): void {
  if (kind === "workspace-root") {
    if (count !== 0) {
      throw new InvalidRequest(
        'Field "connectedScope.relativePaths" must be empty for repository scope.',
      );
    }
    return;
  }
  if (kind === "directory") {
    if (count !== 1) {
      throw new InvalidRequest(
        'Field "connectedScope.relativePaths" must contain exactly one folder path.',
      );
    }
    return;
  }
  if (count === 0) {
    throw new InvalidRequest('Field "connectedScope.relativePaths" must not be empty.');
  }
  if (count > MAX_CONNECTED_SCOPE_PATHS) {
    throw new InvalidRequest(
      `Field "connectedScope.relativePaths" must have at most ${String(
        MAX_CONNECTED_SCOPE_PATHS,
      )} entries.`,
    );
  }
}

// Issue #184 — validates the relativePaths sub-array. Pulled out of optionalConnectedScope so
// the outer function's cyclomatic complexity stays within the project's ≤10 bound.
function validateScopeRelativePaths(kind: SelectedScopeKind, paths: unknown): readonly string[] {
  if (!Array.isArray(paths)) {
    throw new InvalidRequest('Field "connectedScope.relativePaths" must be an array.');
  }
  assertScopePathCount(kind, paths.length);
  const validated: string[] = [];
  for (const entry of paths) {
    if (typeof entry !== "string") {
      throw new InvalidRequest('Field "connectedScope.relativePaths" entries must be strings.');
    }
    if (!isValidScopePath(entry, { mustBeRelative: true })) {
      throw new InvalidRequest(
        'Field "connectedScope.relativePaths" entry is not a valid workspace-relative path.',
      );
    }
    validated.push(entry);
  }
  return validated;
}

// Platform-correct path identity (case/NFC on darwin+win32) lives in the shared git core.
const isContainedPath = containsPath;

function scopeTargetPath(realProjectRoot: string, relativePath: string): string {
  if (relativePath.length === 0) return realProjectRoot;
  return resolve(realProjectRoot, ...relativePath.split("/").filter((part) => part.length > 0));
}

function scopeRelativePath(realProjectRoot: string, absolutePath: string): string {
  return relative(realProjectRoot, absolutePath).replaceAll("\\", "/");
}

function assertScopePathMetadataSafe(deps: UiHandlerDeps, relativePath: string): void {
  if (pathIsDenied(relativePath)) {
    throw new InvalidRequest("Connected scope is excluded from Keiko's safe read surface.");
  }
  const redacted = deps.redactor(relativePath);
  if (typeof redacted === "string" && redacted !== relativePath) {
    throw new InvalidRequest("Connected scope path contains credential-shaped metadata.");
  }
}

function validateScopePathAccess(
  deps: UiHandlerDeps,
  realProjectRoot: string,
  kind: SelectedScopeKind,
  entry: string,
): void {
  assertScopePathMetadataSafe(deps, entry);
  const candidate = scopeTargetPath(realProjectRoot, entry);
  let targetReal: string;
  try {
    targetReal = realpathSync(candidate);
  } catch {
    throw new InvalidRequest("Connected scope path is not accessible from the selected project.");
  }
  if (!isContainedPath(realProjectRoot, targetReal)) {
    throw new InvalidRequest("Connected scope path must stay inside the selected project.");
  }
  if (pathIsDenied(scopeRelativePath(realProjectRoot, targetReal))) {
    throw new InvalidRequest("Connected scope is excluded from Keiko's safe read surface.");
  }
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(targetReal);
  } catch {
    throw new InvalidRequest("Connected scope path is not accessible from the selected project.");
  }
  if (kind === "directory" && !info.isDirectory()) {
    throw new InvalidRequest("Connected folder scope must reference a folder.");
  }
  if (!info.isDirectory() && !info.isFile()) {
    throw new InvalidRequest("Connected scope path must reference a file or folder.");
  }
}

function resolveRealRoot(
  rootInput: string,
  notAccessibleMessage: string,
): { readonly root: string; readonly realRoot: string } {
  const root = validateProjectPath(rootInput, { mustExist: true });
  try {
    return { root, realRoot: realpathSync(root) };
  } catch {
    throw new InvalidRequest(notAccessibleMessage);
  }
}

// Epic #532 — a connected scope may carry its OWN absolute root pointing anywhere on the machine
// (a folder outside the chat's project, so non-developers can connect any folder). Validate it like
// a project root, then refuse credential/secret locations (deny-list) and credential-shaped path
// metadata so home-directory browsing can never bind a secret folder as a grounded scope.
function validateAccessibleRoot(
  deps: UiHandlerDeps,
  rootInput: string,
  notAccessibleMessage: string,
  deniedMessage: string,
): string {
  const { root, realRoot } = resolveRealRoot(rootInput, notAccessibleMessage);
  if (pathIsDenied(root) || pathIsDenied(realRoot)) {
    throw new InvalidRequest(deniedMessage);
  }
  const redacted = deps.redactor(realRoot);
  if (typeof redacted === "string" && redacted !== realRoot) {
    throw new InvalidRequest("Connected scope root contains credential-shaped metadata.");
  }
  return realRoot;
}

function validateConnectedScopeRoot(deps: UiHandlerDeps, rootInput: string): string {
  return validateAccessibleRoot(
    deps,
    rootInput,
    "Connected scope root is not accessible.",
    "Connected scope root is excluded from Keiko's safe read surface.",
  );
}

function validateFallbackProjectRoot(deps: UiHandlerDeps, projectPath: string): string {
  return validateAccessibleRoot(
    deps,
    projectPath,
    "Selected project is not accessible.",
    "Selected project is excluded from Keiko's safe read surface.",
  );
}

function validateConnectedScopeAccess(
  deps: UiHandlerDeps,
  chat: Chat,
  scope: ChatConnectedScope,
): ChatConnectedScope {
  const realRoot =
    scope.root !== undefined
      ? validateConnectedScopeRoot(deps, scope.root)
      : validateFallbackProjectRoot(deps, chat.projectPath);
  if (scope.kind === "workspace-root") {
    return scope.root === undefined ? scope : { ...scope, root: realRoot };
  }
  for (const entry of scope.relativePaths) {
    validateScopePathAccess(deps, realRoot, scope.kind, entry);
  }
  return scope.root === undefined ? scope : { ...scope, root: realRoot };
}

// #3400-AC3 — the browser sends only a server-issued scope reference; it must never be able to
// author a `gitChangeScopes` entry's repository identity (relationshipId/snapshotDigest/refs/sha)
// itself. store/chats.ts's `validatePatchGitChangeScopes` is shape-only defense-in-depth (its own
// comment says so); the actual binding check — that this exact chat holds an ACTIVE `reads-context`
// relationship whose target is this exact snapshot — lives here, at the same layer that already
// live-checks `connectedScope` (`validateConnectedScopeAccess` above), mirroring the relationship
// shape gitChangeRoutes.ts itself creates (`gitChangeObjectId`/`createGitChangeRelationship`).
function gitChangeRelationshipMatches(
  stored: StoredRelationship | undefined,
  chat: Chat,
  scope: ChatGitChangeScope,
): boolean {
  return (
    stored?.lifecycleState === "active" &&
    stored.type === "reads-context" &&
    stored.source.kind === "chat" &&
    stored.source.id === chat.id &&
    stored.target.kind === "git-change" &&
    stored.target.id === gitChangeObjectId(scope.snapshotDigest)
  );
}

// Reviewer 3941860533 [P2] — the relationship check above binds only `relationshipId` and
// `snapshotDigest`; every other identity field (pullRequestNumber, refs/SHAs, remoteDigest, the
// held proposal metadata) must never be taken from the browser's PATCH body, because
// `holdChatDescriptionProposal`/`resolveGitChangeApplyTarget` (chat-handlers.ts) trust this
// persisted scope to resolve the PR they act on. The legitimate browser flow (GitChangeScopePill's
// detach, api.ts's `updateChatGitChangeScopes`) only ever echoes back entries this chat's OWN
// `gitChangeScopes` already holds (minted server-side by connect/refresh) — so the canonical
// record lives on `chat`, never on the request body. Look it up by `relationshipId` and return
// THAT, ignoring every other field the browser sent; an entry with no matching canonical record is
// an identity mismatch and is rejected exactly like an unbound relationship.
function canonicalGitChangeScope(
  chat: Chat,
  relationshipId: string,
): ChatGitChangeScope | undefined {
  return (chat.gitChangeScopes ?? []).find((entry) => entry.relationshipId === relationshipId);
}

function validateGitChangeScopeAccess(
  deps: UiHandlerDeps,
  chat: Chat,
  req: IncomingMessage,
  scope: ChatGitChangeScope,
): ChatGitChangeScope {
  const relationship = deps.relationship;
  const workspaceId = relationship?.scopeResolver(req)?.workspaceId;
  if (relationship === undefined || workspaceId === undefined) {
    throw new InvalidRequest(
      'Field "gitChangeScopes" could not be verified: the relationship engine is not available.',
    );
  }
  const stored = relationship.store.getRelationship(workspaceId, scope.relationshipId);
  if (!gitChangeRelationshipMatches(stored, chat, scope)) {
    throw new InvalidRequest(
      'Field "gitChangeScopes" contains an entry that is not an active, server-issued git-change relationship for this chat.',
    );
  }
  const canonical = canonicalGitChangeScope(chat, scope.relationshipId);
  if (canonical === undefined) {
    throw new InvalidRequest(
      'Field "gitChangeScopes" contains an entry this chat does not currently hold.',
    );
  }
  return canonical;
}

function validateScopeConnectedAtMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new InvalidRequest(
      'Field "connectedScope.connectedAtMs" must be a finite non-negative integer.',
    );
  }
  return value;
}

// Epic #532 — shape check for the optional connected-scope root. Deep validation (existence,
// deny-list, realpath containment) runs in validateConnectedScopeAccess against the live filesystem.
function validateOptionalScopeRoot(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidRequest(
      'Field "connectedScope.root" must be a non-empty string when provided.',
    );
  }
  return value.trim();
}

function parseCapsuleLocalKnowledgeScope(
  scope: Record<string, unknown>,
  connectedAtMs: number,
): Extract<ChatLocalKnowledgeScope, { readonly kind: "capsule" }> {
  if (typeof scope.capsuleId !== "string" || scope.capsuleId.trim().length === 0) {
    throw new InvalidRequest('Field "localKnowledgeScope.capsuleId" must be a non-empty string.');
  }
  return {
    kind: "capsule",
    capsuleId: scope.capsuleId.trim() as Extract<
      ChatLocalKnowledgeScope,
      { readonly kind: "capsule" }
    >["capsuleId"],
    connectedAtMs,
  };
}

function parseCapsuleSetLocalKnowledgeScope(
  scope: Record<string, unknown>,
  connectedAtMs: number,
): Extract<ChatLocalKnowledgeScope, { readonly kind: "capsule-set" }> {
  if (typeof scope.capsuleSetId !== "string" || scope.capsuleSetId.trim().length === 0) {
    throw new InvalidRequest(
      'Field "localKnowledgeScope.capsuleSetId" must be a non-empty string.',
    );
  }
  return {
    kind: "capsule-set",
    capsuleSetId: scope.capsuleSetId.trim() as Extract<
      ChatLocalKnowledgeScope,
      { readonly kind: "capsule-set" }
    >["capsuleSetId"],
    connectedAtMs,
  };
}

// Shared per-connector shape validator. Used by both the single localKnowledgeScope field and each
// entry of the Epic #189 localKnowledgeScopes list, so the two surfaces never drift.
function parseLocalKnowledgeScopeObject(raw: unknown): ChatLocalKnowledgeScope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new InvalidRequest('Field "localKnowledgeScope" must be an object or null.');
  }
  const scope = raw as Record<string, unknown>;
  const connectedAtMs = validateScopeConnectedAtMs(scope.connectedAtMs);
  if (scope.kind === "capsule") {
    return parseCapsuleLocalKnowledgeScope(scope, connectedAtMs);
  }
  if (scope.kind === "capsule-set") {
    return parseCapsuleSetLocalKnowledgeScope(scope, connectedAtMs);
  }
  throw new InvalidRequest('Field "localKnowledgeScope.kind" must be "capsule" or "capsule-set".');
}

function optionalLocalKnowledgeScope(
  body: Record<string, unknown>,
): ChatLocalKnowledgeScope | null | undefined {
  if (!("localKnowledgeScope" in body)) return undefined;
  const raw = body.localKnowledgeScope;
  if (raw === null) return null;
  return parseLocalKnowledgeScopeObject(raw);
}

// Epic #189 — parse the multi-source connector list (capsules/capsule-sets). undefined → absent;
// null → clear all; array → fully validated list bounded by the runtime maxLocalKnowledgeSources
// cap. Each entry runs the same shape validator as the single field. Capsule existence is checked
// in the grounded path, not here (shape-only, like optionalConnectedScopes).
function optionalLocalKnowledgeScopes(
  body: Record<string, unknown>,
  maxSources: number,
): readonly ChatLocalKnowledgeScope[] | null | undefined {
  if (!("localKnowledgeScopes" in body)) return undefined;
  const raw = body.localKnowledgeScopes;
  if (raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new InvalidRequest('Field "localKnowledgeScopes" must be an array or null.');
  }
  if (raw.length > maxSources) {
    throw new InvalidRequest(
      `Field "localKnowledgeScopes" must contain at most ${String(maxSources)} sources.`,
    );
  }
  return raw.map((entry) => parseLocalKnowledgeScopeObject(entry));
}

// Issue #184 — three return states: undefined → field absent (leave unchanged); null →
// explicit clear (forward through to the store); ChatConnectedScope → fully validated value.
// All input has crossed the wire and is `unknown` until proven otherwise.
// Shared per-scope shape validator. Used by both the single connectedScope field and each entry
// of the Epic #532 connectedScopes list, so the two surfaces never drift.
function parseConnectedScopeObject(raw: unknown): ChatConnectedScope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new InvalidRequest('Field "connectedScope" must be an object or null.');
  }
  const scope = raw as Record<string, unknown>;
  const kind = validateScopeKind(scope.kind);
  const relativePaths = validateScopeRelativePaths(kind, scope.relativePaths);
  const connectedAtMs = validateScopeConnectedAtMs(scope.connectedAtMs);
  const root = validateOptionalScopeRoot(scope.root);
  return { kind, relativePaths, connectedAtMs, ...(root !== undefined ? { root } : {}) };
}

function optionalConnectedScope(
  body: Record<string, unknown>,
): ChatConnectedScope | null | undefined {
  if (!("connectedScope" in body)) return undefined;
  const raw = body.connectedScope;
  if (raw === null) return null;
  return parseConnectedScopeObject(raw);
}

// Epic #532 — parse the multi-source connectedScopes list. undefined → field absent; null →
// clear all; array → fully validated list. Each entry runs the same shape validators (incl. the
// optional root) as the single field; the list is bounded by the runtime maxConnectedSources cap.
// Live-filesystem access (realpath + deny-list + redaction) for each scope runs later in
// handleUpdateChat.
function optionalConnectedScopes(
  body: Record<string, unknown>,
  maxSources: number,
): readonly ChatConnectedScope[] | null | undefined {
  if (!("connectedScopes" in body)) return undefined;
  const raw = body.connectedScopes;
  if (raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new InvalidRequest('Field "connectedScopes" must be an array or null.');
  }
  if (raw.length > maxSources) {
    throw new InvalidRequest(
      `Field "connectedScopes" must contain at most ${String(maxSources)} sources.`,
    );
  }
  return raw.map((entry) => parseConnectedScopeObject(entry));
}

function optionalGitChangeScopes(
  body: Record<string, unknown>,
): readonly ChatGitChangeScope[] | null | undefined {
  if (!("gitChangeScopes" in body)) return undefined;
  const raw = body.gitChangeScopes;
  if (raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new InvalidRequest('Field "gitChangeScopes" must be an array or null.');
  }
  if (raw.length > MAX_GIT_CHANGE_SCOPES) {
    throw new InvalidRequest(
      `Field "gitChangeScopes" must contain at most ${String(MAX_GIT_CHANGE_SCOPES)} entries.`,
    );
  }
  return raw.map((entry) => {
    const scope = parseChatGitChangeScope(entry);
    if (scope === undefined) {
      throw new InvalidRequest('Field "gitChangeScopes" contains an invalid entry.');
    }
    return scope;
  });
}

// Epic #189/#532/#3400 — the grounding-source and Git-change scope patch fields. Extracted so
// buildChatPatch stays under the complexity gate.
// Receives deps so runtime-resolved grounding limits are used for the source-count caps.
function groundingScopePatchFields(
  body: Record<string, unknown>,
  deps: UiHandlerDeps,
): Partial<UpdateChatPatch> {
  const limits = currentGroundingLimits(deps);
  const connectedScope = optionalConnectedScope(body);
  const connectedScopes = optionalConnectedScopes(body, limits.maxConnectedSources);
  const localKnowledgeScope = optionalLocalKnowledgeScope(body);
  const localKnowledgeScopes = optionalLocalKnowledgeScopes(body, limits.maxLocalKnowledgeSources);
  const gitChangeScopes = optionalGitChangeScopes(body);
  return {
    ...(connectedScope !== undefined ? { connectedScope } : {}),
    ...(connectedScopes !== undefined ? { connectedScopes } : {}),
    ...(localKnowledgeScope !== undefined ? { localKnowledgeScope } : {}),
    ...(localKnowledgeScopes !== undefined ? { localKnowledgeScopes } : {}),
    ...(gitChangeScopes !== undefined ? { gitChangeScopes } : {}),
  };
}

function buildChatPatch(
  deps: UiHandlerDeps,
  body: Record<string, unknown>,
  expectedGroundingScopeIdentity: string | undefined,
  onJiraDenied: () => void,
): UpdateChatPatch {
  const title = optionalString(body, "title");
  const selectedModel = optionalChatModelId(deps, body, "selectedModel");
  const branchLabel = optionalString(body, "branchLabel");
  const statusRaw = body.status;
  const patch: UpdateChatPatch = {
    ...(title !== undefined ? { title } : {}),
    ...(selectedModel !== undefined ? { selectedModel } : {}),
    ...(branchLabel !== undefined ? { branchLabel } : {}),
    ...groundingScopePatchFields(body, deps),
    ...jiraChatPatchFields(body, expectedGroundingScopeIdentity, onJiraDenied),
    ...githubChatPatchFields(body, expectedGroundingScopeIdentity),
    ...(expectedGroundingScopeIdentity === undefined ? {} : { expectedGroundingScopeIdentity }),
  };
  if (statusRaw === undefined) return patch;
  if (statusRaw !== "open" && statusRaw !== "closed") {
    throw new InvalidRequest('Field "status" must be "open" or "closed".');
  }
  return { ...patch, status: statusRaw };
}

// Epic #532 — the connectedScopes list SUPERSEDES the single connectedScope. The effective set of
// sources to access-validate is the list when present (non-null), else the single field. Returns
// an empty list when the patch only clears or omits the binding (no filesystem checks needed).
function scopesRequiringAccessValidation(patch: UpdateChatPatch): readonly ChatConnectedScope[] {
  if (patch.connectedScopes !== undefined) {
    return patch.connectedScopes ?? [];
  }
  if (patch.connectedScope !== undefined && patch.connectedScope !== null) {
    return [patch.connectedScope];
  }
  return [];
}

// A patch that only removes entries may keep the others without validating them as new ones: that
// would refuse the removal while another one is gone. Anything but such a removal returns undefined
// and is validated in full. The caller says what may stay: a folder is checked again by every read,
// a git change is not, so only one whose relationship is still active stays.
function remainingAfterRemoval<T>(
  held: readonly T[],
  requested: readonly T[],
  same: (held: T, requested: T) => boolean,
): readonly T[] | undefined {
  if (requested.length >= held.length) return undefined;
  let from = 0;
  const kept: T[] = [];
  for (const wanted of requested) {
    const at = held.findIndex((entry, index) => index >= from && same(entry, wanted));
    const entry = held[at];
    if (entry === undefined) return undefined;
    kept.push(entry);
    from = at + 1;
  }
  return kept;
}

function sameStoredScope(held: ChatConnectedScope, requested: ChatConnectedScope): boolean {
  return (
    held.kind === requested.kind &&
    held.root === requested.root &&
    held.connectedAtMs === requested.connectedAtMs &&
    held.relativePaths.length === requested.relativePaths.length &&
    held.relativePaths.every((path, index) => path === requested.relativePaths[index])
  );
}

function canonicalConnectedScopes(
  deps: UiHandlerDeps,
  chat: Chat,
  scopes: readonly ChatConnectedScope[],
): readonly ChatConnectedScope[] {
  const remaining = remainingAfterRemoval(chat.connectedScopes ?? [], scopes, sameStoredScope);
  if (remaining !== undefined) return remaining;
  const distinct = new Map<string | symbol, ChatConnectedScope>();
  for (const scope of scopes) {
    const canonical = validateConnectedScopeAccess(deps, chat, scope);
    // Rootless legacy entries have no comparison identity; retain each without inferring a root.
    const identity = chatConnectedScopeIdentity(canonical);
    distinct.set(identity ?? Symbol(), canonical);
  }
  return [...distinct.values()];
}

function canonicalizeConnectedScopePatch(
  deps: UiHandlerDeps,
  chat: Chat,
  patch: UpdateChatPatch,
): UpdateChatPatch {
  if (patch.connectedScopes !== undefined) {
    return {
      ...patch,
      connectedScopes:
        patch.connectedScopes === null
          ? null
          : canonicalConnectedScopes(deps, chat, patch.connectedScopes),
    };
  }
  if (patch.connectedScope !== undefined && patch.connectedScope !== null) {
    return {
      ...patch,
      connectedScope: validateConnectedScopeAccess(deps, chat, patch.connectedScope),
    };
  }
  return patch;
}

// #3400-AC3 — a non-empty `gitChangeScopes` patch must bind every entry to a relationship this
// chat actually holds (see `validateGitChangeScopeAccess`). `null` (clear) and `undefined`
// (absent) need no relationship lookup — there is nothing to bind.
function gitChangeScopePatchNeedsAccessValidation(patch: UpdateChatPatch): boolean {
  return patch.gitChangeScopes !== undefined && patch.gitChangeScopes !== null;
}

// Without the relationship engine nothing can be shown to be active: full validation then refuses.
function activeAfterRemoval(
  deps: UiHandlerDeps,
  chat: Chat,
  req: IncomingMessage,
  requested: readonly ChatGitChangeScope[],
): readonly ChatGitChangeScope[] | undefined {
  const kept = remainingAfterRemoval(
    chat.gitChangeScopes ?? [],
    requested,
    (held, wanted) => held.relationshipId === wanted.relationshipId,
  );
  const relationship = deps.relationship;
  const workspaceId = relationship?.scopeResolver(req)?.workspaceId;
  if (kept === undefined || relationship === undefined || workspaceId === undefined)
    return undefined;
  return kept.filter((scope) =>
    gitChangeRelationshipMatches(
      relationship.store.getRelationship(workspaceId, scope.relationshipId),
      chat,
      scope,
    ),
  );
}

function canonicalizeGitChangeScopePatch(
  deps: UiHandlerDeps,
  chat: Chat,
  req: IncomingMessage,
  patch: UpdateChatPatch,
): UpdateChatPatch {
  if (!gitChangeScopePatchNeedsAccessValidation(patch)) return patch;
  const active = activeAfterRemoval(deps, chat, req, patch.gitChangeScopes ?? []);
  if (active !== undefined) return { ...patch, gitChangeScopes: active };
  return {
    ...patch,
    gitChangeScopes: (patch.gitChangeScopes ?? []).map((scope) =>
      validateGitChangeScopeAccess(deps, chat, req, scope),
    ),
  };
}

// Epic #189 — the grounded index is invalidated when ANY grounding source changes: a connected
// folder scope (#532) OR a local-knowledge connector scope. The hybrid path reads both.
function patchTouchesGroundingScope(patch: UpdateChatPatch): boolean {
  return (
    patch.connectedScopes !== undefined ||
    patch.connectedScope !== undefined ||
    patch.localKnowledgeScopes !== undefined ||
    patch.localKnowledgeScope !== undefined ||
    patch.gitChangeScopes !== undefined ||
    patch.jiraPodId !== undefined ||
    patch.githubPodId !== undefined ||
    patch.jiraAdministrationEnabled !== undefined ||
    patch.toolMode !== undefined ||
    patch.mcpServers !== undefined
  );
}

export async function handleUpdateChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const cancellation = createRequestCancellation(ctx, "chat update request cancelled");
  try {
    return await runHandler(async () => {
      const id = requireQuery(ctx, "id");
      const body = await readJsonObject(ctx.req, ctx.correlationId);
      const expected = parseExpectedGroundingScopeIdentity(body.expectedGroundingScopeIdentity);
      if (expected !== undefined && typeof expected !== "string") return expected;
      const patch = buildChatPatch(deps, body, expected, () => {
        const chat = findChatById(deps, id);
        if (chat !== undefined) logChatScopeUpdate("denied", chat, chat, {}, ctx.correlationId);
      });
      if (cancellation.signal.aborted)
        return { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") };
      const denial = interruptChangedScopeTurn(deps, id, patch, ctx.req, ctx.correlationId);
      if (denial !== undefined) return denial;
      const apply = (): RouteResult => applyChatUpdate(deps, id, patch, ctx.req, ctx.correlationId);
      if (
        !patchTouchesGroundingScope(patch) &&
        patch.status === undefined &&
        patch.expectedGroundingScopeIdentity === undefined
      )
        return apply();
      const result = await runSerializedChatTurn(
        deps,
        id,
        cancellation.signal,
        apply,
        undefined,
        ctx.correlationId,
      );
      return result === CHAT_TURN_WAIT_CANCELLED
        ? { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") }
        : result;
    });
  } finally {
    cancellation.dispose();
  }
}

function interruptChangedScopeTurn(
  deps: UiHandlerDeps,
  id: string,
  patch: UpdateChatPatch,
  req: IncomingMessage,
  correlationId: string | undefined,
): RouteResult | undefined {
  if (!patchTouchesGroundingScope(patch) || !hasChatGenerations(deps, id)) return undefined;
  const existing = findChatById(deps, id);
  if (existing === undefined) return notFoundResult("Chat not found.");
  const conflict = groundingPatchConflict(deps, existing, patch, correlationId);
  if (conflict !== undefined) return conflict;
  const refused = knowledgeScopeRefusal(deps, existing, patch, correlationId);
  if (refused !== undefined) return refused;
  const safePatch = canonicalizeGitChangeScopePatch(
    deps,
    existing,
    req,
    canonicalizeConnectedScopePatch(deps, existing, patch),
  );
  const preview = previewChatScopeUpdate(existing, safePatch, {
    ...currentGroundingLimits(deps),
    ...jiraChatUpdateOptions(deps, safePatch, existing, correlationId),
    ...githubChatUpdateOptions(deps, req, safePatch, correlationId),
  });
  interruptChangedChatGenerations(deps, existing, preview, correlationId, patch);
  return undefined;
}

// A newly added Knowledge Pod that does not exist or is being deleted refuses the whole update before
// any state changes or running turn is interrupted (#4371).
function knowledgeScopeRefusal(
  deps: UiHandlerDeps,
  existing: Chat,
  patch: UpdateChatPatch,
  correlationId: string | undefined,
): RouteResult | undefined {
  const refusal = refuseUnavailableKnowledgeScopes(deps, existing, patch);
  if (refusal === undefined) return undefined;
  logChatScopeUpdate("denied", existing, existing, patch, correlationId, undefined, refusal.reason);
  return { status: refusal.status, body: errorBody(refusal.code, refusal.message, correlationId) };
}

function groundingPatchConflict(
  deps: UiHandlerDeps,
  existing: Chat,
  patch: UpdateChatPatch,
  correlationId: string | undefined,
): RouteResult | undefined {
  if (patch.expectedGroundingScopeIdentity === undefined) return undefined;
  if (patch.expectedGroundingScopeIdentity === deriveChatGroundingScopeIdentity(existing))
    return undefined;
  logChatScopeUpdate("conflict", existing, existing, patch, correlationId);
  const message = "The connected sources changed before this update could run.";
  emitServerDiagnostic(deps.diagnostics, {
    ...serverDiagnosticFromError({
      correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
      operation: "PATCH /api/chats",
      source: "chat.scope-update-conflict",
      error: Object.assign(new Error(message), { code: "GROUNDING_SCOPE_CHANGED" }),
      redact: (value): string => String(deps.redactor(value)),
    }),
    errorClass: "invalid-request",
    httpStatus: 409,
  });
  return { status: 409, body: errorBody("GROUNDING_SCOPE_CHANGED", message, correlationId) };
}

function applyChatUpdate(
  deps: UiHandlerDeps,
  id: string,
  patch: UpdateChatPatch,
  req: IncomingMessage,
  correlationId: string | undefined,
): RouteResult {
  const existing = findChatById(deps, id);
  if (existing === undefined) return notFoundResult("Chat not found.");
  const conflict = groundingPatchConflict(deps, existing, patch, correlationId);
  if (conflict !== undefined) return conflict;
  const refused = knowledgeScopeRefusal(deps, existing, patch, correlationId);
  if (refused !== undefined) return refused;
  const scopesToCheck = scopesRequiringAccessValidation(patch);
  const needsGitChangeCheck = gitChangeScopePatchNeedsAccessValidation(patch);
  let safePatch = patch;
  if (scopesToCheck.length > 0 || needsGitChangeCheck) {
    safePatch = canonicalizeConnectedScopePatch(deps, existing, patch);
    safePatch = canonicalizeGitChangeScopePatch(deps, existing, req, safePatch);
  }
  const limits = currentGroundingLimits(deps);
  const chat = deps.store.updateChat(id, safePatch, {
    maxConnectedSources: limits.maxConnectedSources,
    maxLocalKnowledgeSources: limits.maxLocalKnowledgeSources,
    ...jiraChatUpdateOptions(deps, safePatch, existing, correlationId),
    ...githubChatUpdateOptions(deps, req, safePatch, correlationId),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
  revokeChangedJiraChatAuthority(deps, existing, chat, correlationId);
  recordChangedGitHubChatBinding(deps, existing, chat, correlationId);
  recordAppliedChatUpdate(existing, chat, patch, correlationId);
  rememberPickedModel(deps, patch.selectedModel, correlationId);
  if (patchTouchesGroundingScope(safePatch) || safePatch.status !== undefined) {
    clearGroundedContextIndexesForConversation(id);
    clearGroundedTurnsForConversation(id);
  }
  return { status: 200, body: { chat: chatWithToolModePolicy(chat, deps) } };
}

// Only a person's pick in the Chat's model menu patches the model.
function rememberPickedModel(
  deps: UiHandlerDeps,
  modelId: string | undefined,
  correlationId: string | undefined,
): void {
  if (modelId === undefined) return;
  rememberChatModelChoice(deps, modelId, correlationId ?? UNKNOWN_CORRELATION_ID, "pick");
}

function recordAppliedChatUpdate(
  existing: Chat,
  chat: Chat,
  patch: UpdateChatPatch,
  correlationId: string | undefined,
): void {
  // The store already records Jira generation changes after their transaction commits.
  if (existing.jiraBindingGeneration !== chat.jiraBindingGeneration) return;
  if (patchTouchesGroundingScope(patch) || patch.expectedGroundingScopeIdentity !== undefined)
    logChatScopeUpdate("applied", existing, chat, patch, correlationId);
}

// ──────────────────────────────────────────────────────────────────────────
// Route 20 — DELETE /api/chats?id=...
// ──────────────────────────────────────────────────────────────────────────

function requireChatPurgeConfirmation(body: Record<string, unknown>, chatId: string): string {
  const projectPath = requireProjectPathField(body);
  const confirmation = body.confirmation;
  if (typeof confirmation !== "object" || confirmation === null || Array.isArray(confirmation)) {
    throw new InvalidRequest("Irreversible chat deletion confirmation is required.");
  }
  const record = confirmation as Record<string, unknown>;
  if (record.chatId !== chatId || record.irreversible !== true) {
    throw new InvalidRequest("Irreversible chat deletion confirmation does not match the target.");
  }
  return projectPath;
}

export async function handleDeleteChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const cancellation = createRequestCancellation(ctx, "chat delete request cancelled");
  try {
    return await runHandler(async () => {
      const id = requireQuery(ctx, "id");
      const body = await readJsonObject(ctx.req, ctx.correlationId);
      const projectPath = requireChatPurgeConfirmation(body, id);
      if (!chatBelongsToProject(deps, projectPath, id)) return notFoundResult("Chat not found.");
      const result = await runSerializedChatTurn(
        deps,
        id,
        cancellation.signal,
        (): RouteResult => {
          // Encrypted image custody is purged before the SQLite chat row. A vault that cannot be
          // listed leaves the chat intact, so the UI can retry rather than orphaning content-bearing
          // blobs; a single record that cannot be read names no chat and stays, counted (#4667).
          const purge = deps.conversationAttachmentStore?.deleteForChat(projectPath, id);
          deps.store.deleteChat(id, ctx.correlationId);
          recordChatDeletion(ctx, purge?.unreadable ?? 0);
          cancelScheduledChatSummary(id);
          revokeJiraChatAccess(deps, id, ctx.correlationId);
          clearGroundedContextIndexesForConversation(id);
          clearGroundedTurnsForConversation(id);
          return { status: 204, body: null };
        },
        undefined,
        ctx.correlationId,
      );
      return result === CHAT_TURN_WAIT_CANCELLED
        ? { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") }
        : result;
    });
  } finally {
    cancellation.dispose();
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Route 21 — GET /api/chats/messages?chatId=...
// ──────────────────────────────────────────────────────────────────────────

function hasLocalKnowledgeLifecycle(message: ChatMessage): boolean {
  const answer = message.groundedAnswer;
  if (answer?.groundingKind === "local-knowledge") {
    return answer.contextPack.indexLifecycle !== undefined;
  }
  if (answer?.groundingKind === "hybrid") {
    return answer.contextPack.knowledge.indexLifecycle !== undefined;
  }
  return false;
}

function localKnowledgeProjectionStoreSource(deps: UiHandlerDeps): CapsuleStampSource {
  const root = dirname(deps.uiDbPath ?? resolve(process.cwd(), "keiko-ui.db"));
  const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: root });
  return {
    dbPath,
    open: (): ReturnType<CapsuleStampSource["open"]> => {
      const protection = localKnowledgeProtectionOptions(deps.localKnowledgeKeyProvider);
      // The chat-message projection opens the SAME store file as the capsule handlers, so it can be
      // the call that first meets a corrupt or wrongly-keyed database. It carries the same sink for
      // the same reason: a quarantine that leaves no line is a data-losing decision nobody can trace.
      const logSink = processServerLogSink();
      const store =
        protection === undefined
          ? openKnowledgeStore({ dbPath, logSink })
          : openKnowledgeStore({ dbPath, protection, logSink });
      return {
        store,
        close: (): void => {
          store.close();
        },
      };
    },
  };
}

function lifecycleCapsuleIds(messages: readonly ChatMessage[]): readonly KnowledgeCapsuleId[] {
  const ids = new Set<KnowledgeCapsuleId>();
  for (const message of messages) {
    const answer = message.groundedAnswer;
    let lifecycle;
    if (answer?.groundingKind === "local-knowledge") lifecycle = answer.contextPack.indexLifecycle;
    else if (answer?.groundingKind === "hybrid")
      lifecycle = answer.contextPack.knowledge.indexLifecycle;
    for (const stamp of lifecycle?.capsules ?? []) ids.add(stamp.capsuleId);
  }
  return [...ids];
}

interface LifecycleProjection {
  readonly messages: readonly ChatMessage[];
  readonly refresh?: ChatLifecycleRefresh;
}

function projectMessagesWithCurrentLocalKnowledgeLifecycle(
  deps: UiHandlerDeps,
  messages: readonly ChatMessage[],
): LifecycleProjection {
  if (!messages.some(hasLocalKnowledgeLifecycle)) return { messages };
  const capsuleIds = lifecycleCapsuleIds(messages);
  const { lookup, outcome } = currentCapsuleStampLookup(
    localKnowledgeProjectionStoreSource(deps),
    capsuleIds,
  );
  return {
    messages: messages.map((message) =>
      message.groundedAnswer === undefined
        ? message
        : {
            ...message,
            groundedAnswer: refreshGroundedAnswerIndexLifecycle(lookup, message.groundedAnswer),
          },
    ),
    refresh: { stampMemo: outcome, capsuleCount: capsuleIds.length },
  };
}

function readHandoffTurn(
  deps: UiHandlerDeps,
  message: ChatMessage,
  userMessageId: string,
): NonNullable<MessagesResponse["handoffTurn"]> | undefined {
  const user = deps.store.findMessageById(userMessageId);
  if (user?.role !== "user" || user.chatId !== message.chatId) return undefined;
  if (!matchesHandoffTurn(deps, message, user)) return undefined;
  const { claimNotice, turnEnd, cutAnswers } = user.toolTranscript ?? {};
  return { claimNotice, turnEnd, cutAnswers };
}

function matchesHandoffTurn(deps: UiHandlerDeps, message: ChatMessage, user: ChatMessage): boolean {
  const originalTimestamp = message.responseVersions?.[0]?.timestamp ?? message.timestamp;
  if (user.timestamp > originalTimestamp || user.canonicalTurnRef !== message.canonicalTurnRef)
    return false;
  return (
    message.canonicalTurnRef !== undefined ||
    deps.store.precedingUserForChatResponse(message.chatId, message.id, originalTimestamp) ===
      user.id
  );
}

/** A paired reader may recover one exact assistant, through the same scoped browser projection. */
function readChatHandoffMessage(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  chatId: string,
  projectPath: string,
  messageId: string,
): RouteResult {
  if (
    resolveAppSessionReadAuthority(deps, ctx.req) === undefined ||
    !chatBelongsToProject(deps, projectPath, chatId)
  ) {
    return notFoundResult("Chat message not found.");
  }
  const message = deps.store.findMessageById(messageId);
  if (
    message?.role !== "assistant" ||
    message.chatId !== chatId ||
    isLegacyEmptyAssistantPlaceholder(message)
  ) {
    return notFoundResult("Chat message not found.");
  }
  const userMessageId = ctx.url.searchParams.get("turnUserMessageId");
  let handoffTurn: MessagesResponse["handoffTurn"];
  if (userMessageId !== null) {
    handoffTurn = readHandoffTurn(deps, message, userMessageId);
    if (handoffTurn === undefined) return notFoundResult("Chat message not found.");
  }
  const projection = projectMessagesWithCurrentLocalKnowledgeLifecycle(deps, [message]);
  return {
    status: 200,
    headers: { "Cache-Control": "no-store" },
    body: {
      messages: browserChatMessages(
        projection.messages,
        ctx.correlationId,
        projection.refresh,
        undefined,
        deps.store,
      ),
      ...(handoffTurn === undefined ? {} : { handoffTurn }),
    } satisfies MessagesResponse,
  };
}

// What the log says about one page beyond its size: an earlier page, and a reach-back.
function pageEvidence(
  before: string | undefined,
  page: ChatMessagePage,
  shown: ChatMessagePage,
): { readonly earlierRemaining?: boolean; readonly reachedBackRows?: number } | undefined {
  const reachedBackRows = shown.messages.length - page.messages.length;
  if (before === undefined && reachedBackRows === 0) return undefined;
  return {
    ...(before === undefined ? {} : { earlierRemaining: shown.earlierCursor !== undefined }),
    ...(reachedBackRows === 0 ? {} : { reachedBackRows }),
  };
}

export function handleListMessages(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  return runHandlerSync(() => {
    const chatId = requireQuery(ctx, "chatId");
    const projectPath = requireProjectPathQuery(ctx);
    const messageId = ctx.url.searchParams.get("messageId");
    if (messageId !== null)
      return readChatHandoffMessage(ctx, deps, chatId, projectPath, messageId);
    const limit = optionalBoundedQueryInteger(
      ctx,
      "limit",
      DEFAULT_MESSAGE_LIST_LIMIT,
      MAX_MESSAGE_LIST_LIMIT,
    );
    if (!chatBelongsToProject(deps, projectPath, chatId)) {
      return notFoundResult("Chat not found.");
    }
    // #4213: opening another Chat is a moment to learn what was said in the one before.
    memoryLearningRuntime(deps).noteChatOpened(chatId, ctx.correlationId);
    const before = ctx.url.searchParams.get("before") ?? undefined;
    const page = deps.store.listMessagePage(chatId, limit, before);
    if (page === undefined) return notFoundResult("Chat message not found.");
    const shown = withCutQuestions(deps.store, chatId, page);
    const messages = shown.messages.filter(
      (message) => !isLegacyEmptyAssistantPlaceholder(message),
    );
    const projection = projectMessagesWithCurrentLocalKnowledgeLifecycle(deps, messages);
    return {
      status: 200,
      body: {
        messages: browserChatMessages(
          projection.messages,
          ctx.correlationId,
          projection.refresh,
          pageEvidence(before, page, shown),
          deps.store,
        ),
        ...(shown.earlierCursor === undefined ? {} : { earlierCursor: shown.earlierCursor }),
      } satisfies MessagesResponse,
    };
  });
}

// ──────────────────────────────────────────────────────────────────────────
// Route 22 — POST /api/chats/messages
// ──────────────────────────────────────────────────────────────────────────

export async function handleCreateMessage(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const body = await readJsonObject(ctx.req, ctx.correlationId);
    const chatId = requireString(body, "chatId");
    const projectPath = requireProjectPathField(body);
    if (!chatBelongsToProject(deps, projectPath, chatId)) {
      return notFoundResult("Chat not found.");
    }
    const role = requireRole(body);
    const content = requireString(body, "content");
    const timestamp = requireNumber(body, "timestamp");
    const message = deps.store.createMessage({
      chatId,
      role,
      content,
      timestamp,
      runId: optionalString(body, "runId"),
      workflowId: optionalString(body, "workflowId"),
      workflowStatus: optionalWorkflowStatus(body),
      shortResult: optionalString(body, "shortResult"),
      taskType: optionalTaskType(body),
    });
    return { status: 201, body: { message: browserChatMessages([message], ctx.correlationId)[0] } };
  });
}

// ──────────────────────────────────────────────────────────────────────────
// Route 24 — PATCH /api/chats/messages?id=... (issue #66)
// ──────────────────────────────────────────────────────────────────────────

// Builds a typed UpdateChatMessagePatch from the JSON body. At least one updatable field must
// appear; the store layer also fails-closed on this, but throwing here surfaces the friendlier
// INVALID_REQUEST envelope without spending a SQL prepare.
function buildMessagePatch(body: Record<string, unknown>): UpdateChatMessagePatch {
  const workflowStatus = optionalWorkflowStatus(body);
  const shortResult = optionalString(body, "shortResult");
  const taskType = optionalTaskType(body);
  if (workflowStatus === undefined && shortResult === undefined && taskType === undefined) {
    throw new InvalidRequest("PATCH body must include at least one updatable field.");
  }
  return {
    ...(workflowStatus !== undefined ? { workflowStatus } : {}),
    ...(shortResult !== undefined ? { shortResult } : {}),
    ...(taskType !== undefined ? { taskType } : {}),
  };
}

export async function handleUpdateMessage(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const id = requireQuery(ctx, "id");
    const chatId = requireQuery(ctx, "chatId");
    const projectPath = requireProjectPathQuery(ctx);
    if (
      !chatBelongsToProject(deps, projectPath, chatId) ||
      !messageBelongsToChat(deps, chatId, id)
    ) {
      return notFoundResult("Message not found.");
    }
    const body = await readJsonObject(ctx.req, ctx.correlationId);
    const patch = buildMessagePatch(body);
    const message = deps.store.updateMessage(id, patch);
    return { status: 200, body: { message: browserChatMessages([message], ctx.correlationId)[0] } };
  });
}

// barrel-level NOT_FOUND helper used by future delete-missing paths
export { notFoundResult };

export function handleChatContextStatus(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const chatId = requireQuery(ctx, "chatId");
    const projectPath = requireProjectPathQuery(ctx);
    if (!chatBelongsToProject(deps, projectPath, chatId)) return notFoundResult("Chat not found.");
    const modelId = requireQuery(ctx, "modelId");
    assertChatModelId(deps, modelId);
    const status = await contextStatusWithMeasuredWindow(deps, chatId, modelId, ctx.correlationId);
    logChatContextManagement("inspected", status, 0, ctx.correlationId ?? UNKNOWN_CORRELATION_ID);
    return { status: 200, body: status };
  });
}

// The meter shows this model: ask its deployment once for the window its gateway never declared,
// and wait briefly so the first reading already carries the real window. vLLM answers the probe
// without generating; a slow gateway only delays the reading, never fails it.
const CONTEXT_WINDOW_PROBE_WAIT_MS = 3_000;

// A read never loads a model (#4351): the probe is a streamed completion, so it runs only for a model
// a person has used (an actual call completed in this configuration generation, or an explicit
// Settings verification passed) and that was not since observed failing. A startup observation is not
// use. Any other model reports the window it is planned with and dispatches nothing, which the
// activity log records once per deployment and generation; the first overflow still teaches the
// real window.
function measuredWindowProbe(
  deps: UiHandlerDeps,
  modelId: string,
  correlationId: string,
): Promise<void> {
  if (
    modelUsedByPerson(deps, modelId) &&
    currentConversationReadinessObservation(deps, modelId) !== false
  )
    return discoverAssumedContextWindow(deps, modelId, correlationId);
  noteWithheldContextWindowProbe(deps, modelId, correlationId);
  return Promise.resolve();
}

async function contextStatusWithMeasuredWindow(
  deps: UiHandlerDeps,
  chatId: string,
  modelId: string,
  correlationId: string | undefined,
): Promise<ChatContextStatusWire> {
  const status = readChatContextStatus(deps, chatId, modelId, correlationId);
  const probe = measuredWindowProbe(deps, modelId, correlationId ?? UNKNOWN_CORRELATION_ID);
  // A provider-reported window is re-checked in the background; only an assumed one delays.
  if (status.contextWindowAssumed === true) {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CONTEXT_WINDOW_PROBE_WAIT_MS);
    });
    await Promise.race([probe, deadline]);
    clearTimeout(timer);
  }
  const measured =
    status.contextWindowAssumed === true
      ? readChatContextStatus(deps, chatId, modelId, correlationId)
      : status;
  // A probe still running — a slow one, or the background re-check of a reported window — tells
  // the meter to read again until its answer is in (PR #3678 review).
  return contextWindowProbeInFlight(deps, modelId)
    ? { ...measured, contextWindowProbePending: true }
    : measured;
}

export async function handleCompactChatContext(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const cancellation = createRequestCancellation(ctx, "context compaction cancelled");
  try {
    return await runHandler(async () => {
      const body = await readJsonObject(ctx.req, ctx.correlationId);
      const chatId = requireString(body, "chatId");
      const projectPath = requireProjectPathField(body);
      const modelId = requireString(body, "modelId");
      const result = await runSerializedChatTurn(
        deps,
        chatId,
        cancellation.signal,
        (): RouteResult => {
          if (!chatBelongsToProject(deps, projectPath, chatId))
            return notFoundResult("Chat not found.");
          assertChatModelId(deps, modelId);
          return {
            status: 200,
            body: compactChatContext(
              deps,
              chatId,
              modelId,
              ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
            ),
          };
        },
        undefined,
        ctx.correlationId,
      );
      return result === CHAT_TURN_WAIT_CANCELLED
        ? { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") }
        : result;
    });
  } finally {
    cancellation.dispose();
  }
}
