import { createPatchCleanupStore } from "./patchCleanup.js";
import { assertQuickCheckOk } from "@oscharko-dev/keiko-security/data-upgrade-notice";
import { ASK_HUMAN_PRODUCT_ENABLED } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { createUiAskHumanStore } from "../ask-human/store.js";
import { chatToolTranscriptSize, updateChatToolTranscript } from "./chatToolTranscript.js";
import { resumeChatTextScrub, eraseChats } from "./chatErasure.js";
import { readTurnImages, recordTurnImages, type ChatTurnImage } from "./chatTurnImages.js";
import { readContinuityCheckpoint, writeContinuityCheckpoint } from "./chatContinuity.js";
import { createChatToolMutationStore } from "./chatToolMutations.js";
import { afterCommit, withImmediateTransaction } from "./transaction.js";
import { replayChatCreationIntent, withChatCreationIntent } from "./chatCreationIntents.js";
import {
  deleteOrphanedTaskDrafts,
  readChatDraft,
  preservePendingDraft,
  reconcileChatDraft,
  restoreDisplacedChatDraft,
  readGitCommitDraft,
  updateGitCommitDraft,
  readCodingWorkbenchDraft,
  updateChatDraft,
  updateCodingWorkbenchDraft,
} from "./chatDrafts.js";
import { createMarkdownSkillStore } from "./markdownSkills.js";
import { createBrowserApprovalStore } from "./browserApprovals.js";
import { createJiraReportExportStore } from "./jiraReportExports.js";
import { bindMarkdownSkillTurn } from "./markdownSkillSelections.js";
import { isolateCodingHistory } from "./codingHistoryIsolation.js";
// ADR-0013 D3/D8/D9 — DB lifecycle, factories, and the public UiStore wiring. The synchronous
// `node:sqlite` DatabaseSync drives both factories; the node adapter adds directory creation,
// 0o700/0o600 permission hardening (Unix), and reopen-safe migrations.

import { DatabaseSync } from "node:sqlite";
import { createCodingHistoryStore } from "./codingHistory.js";
import {
  detachWorkspaceSelectionsForRepository,
  publishWorkspacePointerChanges,
} from "../task-workspace/active-store.js";
import { statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS,
  canonicalDesktopChatTurnReferenceSeed,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ChatGitChangeScope } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
// Reused directly rather than re-declared: `store/db.ts` lives inside `keiko-server` itself, the
// same package that owns `ServerLogSink`/`ServerLogEvent`, so — unlike `KnowledgeLogSink`
// (`keiko-local-knowledge`) or `SecurityLogSink` (`keiko-security`), which each declare their own
// structural mirror because importing this package from BELOW it would invert ADR-0019's
// dependency direction — there is no boundary here to protect, and a third near-duplicate
// interface in the same package would be pure duplication (AGENTS.md §5).
import type { ServerLogEvent, ServerLogSink } from "../observability/index.js";
import { putDatabaseAside } from "@oscharko-dev/keiko-security/fs-atomic-rename";
// Shared fs-hardening owner [GEN-MAINT-COUPLING-005]: the single 0o700/0o600 hardening pair.
import {
  assertSqliteStatePath,
  chmodIfPresent,
  ensureDirHardened,
  FILE_MODE,
} from "@oscharko-dev/keiko-security/fs-hardening";
// Shared SQLite corruption classifier [GEN-DUP-SEMANTIC-019]: the pure classification vocabulary.
import {
  errorRecord,
  isSqliteCorruptionError,
} from "@oscharko-dev/keiko-security/sqlite-corruption";
import { createChatReadGrantStore } from "./chatToolReadGrants.js";
import { createChatMemoryLearningStore } from "./chatMemoryLearning.js";
import type {
  Chat,
  ChatMessage,
  ChatTurnAdmission,
  ChatTurnCompletion,
  ChatTurnInspection,
  InterruptedChatAnswer,
  StoreCreateChatOptions,
  NewChatMessage,
  Project,
  StoredPdfCitationPreviewCitation,
  UiStore,
  UiStoreFactoryOptions,
  UpdateChatOptions,
  UpdateChatMessagePatch,
  UpdateChatPatch,
  UpdateProjectPatch,
  ProjectRemovalCleanup,
  WorkspaceManifestMutationInput,
  WorkspaceManifestRecordRow,
  WorkspaceTrustRecordRow,
  WorkspaceTrustRecordRowInput,
  ChatMessagePage,
  CutQuestion,
} from "./types.js";
import { newReferenceId } from "../reference-id.js";
import { runMigrations, SCHEMA_VERSION } from "./schema.js";
import {
  deleteProject as sqlDeleteProject,
  getProject as sqlGetProject,
  listProjects as sqlListProjects,
  updateProject as sqlUpdateProject,
  upsertProject as sqlUpsertProject,
} from "./projects.js";
import {
  deleteChat as sqlDeleteChat,
  findChatById as sqlFindChatById,
  insertChat as sqlInsertChat,
  listChats as sqlListChats,
  listChatHistory as sqlListChatHistory,
  listChatsLimited as sqlListChatsLimited,
  touchChat as sqlTouchChat,
  mutateGitChangeScopes as sqlMutateGitChangeScopes,
  updateChat as sqlUpdateChat,
  invalidateJiraPod as sqlInvalidateJiraPod,
  invalidateGitHubPod as sqlInvalidateGitHubPod,
} from "./chats.js";
import { messageWordCounts, searchGatewayMessageUnits } from "./chatHistorySearch.js";
import {
  type ClientTurnRecord,
  countMessages as sqlCountMessages,
  findClientTurn as sqlFindClientTurn,
  findClientTurnOwner as sqlFindClientTurnOwner,
  checkpointedAnswer,
  INTERRUPTED_ID_PREFIX,
  findMessageById as sqlFindMessageById,
  precedingUserForChatResponse,
  attachGroundedAnswer as sqlAttachGroundedAnswer,
  findGroundedPreviewCitations as sqlFindGroundedPreviewCitations,
  discardLegacyTurnUserMessage as sqlDiscardLegacyTurnUserMessage,
  insertMessage as sqlInsertMessage,
  messageInserter as sqlMessageInserter,
  isLatestChatMessage as sqlIsLatestChatMessage,
  listMessages as sqlListMessages,
  listGatewayMessagesLimited as sqlListGatewayMessagesLimited,
  visitGatewayMessageUnits as sqlVisitGatewayMessageUnits,
  chatHistoryRevision as sqlChatHistoryRevision,
  listMessagePage as sqlListMessagePage,
  listCutQuestions as sqlListCutQuestions,
  listMessagesLimited as sqlListMessagesLimited,
  listMessagesPrefixLimited as sqlListMessagesPrefixLimited,
  linkAssistantToClientTurn as sqlLinkAssistantToClientTurn,
  markClientTurnState as sqlMarkClientTurnState,
  recoverInterruptedClientTurns as sqlRecoverInterruptedClientTurns,
  createAssistantResponseVersion as sqlCreateAssistantResponseVersion,
  updateMessage as sqlUpdateMessage,
  validateMessage as sqlValidateMessage,
} from "./messages.js";
import {
  pruneWorkspaceTrustRecords as sqlPruneWorkspaceTrustRecords,
  readWorkspaceTrustRecord as sqlReadWorkspaceTrustRecord,
  writeWorkspaceTrustRecord as sqlWriteWorkspaceTrustRecord,
} from "./workspaceTrust.js";
import {
  deleteSingletonWorkspaceManifestForProject,
  ensureProjectWorkspaceManifest,
  findWorkspaceManifestRecordByProject as sqlFindWorkspaceManifestRecordByProject,
  findWorkspaceManifestRecordByRoot as sqlFindWorkspaceManifestRecordByRoot,
  listWorkspaceManifestRecords as sqlListWorkspaceManifestRecords,
  readWorkspaceManifestRecord as sqlReadWorkspaceManifestRecord,
  reconnectProjectWorkspaceManifest,
  takeReleasedObjectIdentityRoots,
  replaceWorkspaceManifest as sqlReplaceWorkspaceManifest,
  workspaceManifestRootCountForProject,
} from "./workspaceManifests.js";
import { canonicalProjectPathKey, validateProjectPath } from "./validation.js";
import { resolveRegisteredWorkspaceProjectPath } from "../workspace-root-identity.js";
import { recordWorkspaceRootDenied } from "../workspace-root-denial-log.js";
import {
  readMemoryAutonomyPolicy as sqlReadMemoryAutonomyPolicy,
  updateMemoryAutonomyPolicy as sqlUpdateMemoryAutonomyPolicy,
} from "./memory-autonomy-policy.js";
import { readMemoryPersonSetting, writeMemoryPersonSetting } from "./memory-person-setting.js";
import {
  readGitHubIssueReaderAuthorization as sqlReadGitHubIssueReaderAuthorization,
  revokeGitHubIssueReaderAuthorizationInTransaction,
  updateGitHubIssueReaderAuthorization as sqlUpdateGitHubIssueReaderAuthorization,
} from "./github-issue-reader-authorization.js";
import { deriveRepositoryId } from "../task-workspace/naming.js";
import { invalidRequest, projectInMultiRootWorkspace, UiStoreError } from "./errors.js";
import { createChatTurnSettlements } from "./chatTurnSettlement.js";
import { processServerLogSink } from "../process-log-sink.js";
import { logTaskWorkspaceRootIdentityReleased } from "../deps-activity.js";

const STORE_OPENED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "store.opened",
  category: "setup",
  owner: "keiko-server",
  emitter: "store.db.buildUiStoreOpenedEvent",
  fields: {
    encryptionMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["plaintext"],
    },
    recoveredAnswerCount: { type: "integer", dataClass: "count", required: false },
    migrationsAppliedCount: { type: "integer", dataClass: "count", required: true },
    quickCheckOk: { type: "boolean", dataClass: "closed-enum", required: true },
    store: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ui"],
    },
    storeSchemaVersion: { type: "integer", dataClass: "safe-version", required: true },
  },
  causal: "none",
  lifecycle: "end",
  analyzerProjection: "capability",
  failureClasses: ["ui-store-open"],
  proofIds: ["store.opened.identity"],
  releaseImpact: "patch",
});

// A damaged database is put aside and a new, empty one takes its place. The person reads it in the
// app (damaged-data.ts); this line lets a report say when it happened and why.
const STORE_QUARANTINED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "store.quarantined",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "store.db.emitUiStoreQuarantined",
  fields: {
    store: { type: "string", dataClass: "closed-enum", required: true, values: ["ui"] },
    sidecars: { type: "integer", dataClass: "count", required: true },
    reopened: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["ui-store-corruption"],
  proofIds: ["store.quarantined.recovery"],
  releaseImpact: "patch",
});

const DEFAULT_REDACT = (s: string): string => s;

// Returns whether a project's directory currently exists and is a directory. Derived availability
// (ADR-0013 D5): the store never deletes a row because the path went missing; the UI surfaces this.
export function isProjectAvailable(project: { readonly path: string }): boolean {
  try {
    return statSync(project.path).isDirectory();
  } catch {
    return false;
  }
}

interface ResolvedFactoryOptions {
  readonly now: () => number;
  readonly newId: () => string;
  // A chat id is persisted by the browser as a window reference (#3557 review).
  readonly newChatId: (correlationId: string | undefined) => string;
  readonly redactString: (s: string) => string;
  readonly redactContentString: (s: string) => string;
}

// An injected id source (tests) keeps its ids; otherwise a chat id is a reference id.
function chatIdFactory(
  injected: (() => string) | undefined,
): (correlationId: string | undefined) => string {
  if (injected !== undefined) return (): string => injected();
  return (correlationId): string => newReferenceId({ kind: "chat", correlationId });
}

function resolveOptions(opts: UiStoreFactoryOptions = {}): ResolvedFactoryOptions {
  const redactString = opts.redactString ?? DEFAULT_REDACT;
  return {
    now: opts.now ?? ((): number => Date.now()),
    newId: opts.newId ?? randomUUID,
    newChatId: chatIdFactory(opts.newId),
    redactString,
    // #4098: a store keeps private Chat content only when its composer hands it the deployment's
    // preserving redactor; every other store projects that content like everything else.
    redactContentString: opts.redactContentString ?? redactString,
  };
}

function deriveProjectName(explicit: string | undefined, path: string): string {
  if (explicit === undefined) return basename(path);
  if (explicit.length === 0) throw invalidRequest("Name must not be empty.");
  return explicit;
}

function assertChatProjectAvailable(db: DatabaseSync, projectPath: string): void {
  const project = sqlGetProject(db, projectPath);
  if (project !== undefined && !isProjectAvailable(project)) {
    throw invalidRequest("Project path is unavailable.");
  }
}

function createChatRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  projectPath: string,
  title: string,
  selectedModel: string,
  opts: StoreCreateChatOptions | undefined,
): Chat {
  assertChatProjectAvailable(db, projectPath);
  const create = (): Chat =>
    sqlInsertChat(db, {
      id: options.newChatId(opts?.correlationId),
      projectPath,
      title,
      selectedModel,
      opts,
      now: options.now(),
    });
  return opts?.creationRequestId === undefined
    ? create()
    : withChatCreationIntent(
        db,
        {
          requestId: opts.creationRequestId,
          projectPath,
          title,
          requestedModelId: opts.automaticModelSelection === true ? undefined : selectedModel,
          branchLabel: opts.branchLabel,
          correlationId: opts.correlationId,
        },
        create,
      );
}

// Live admissions share the transcript's indexed (timestamp, rowid) order. During a clock
// rollback the last stored time stays put and SQLite breaks the tie. Explicit historical
// imports keep their recorded timestamps. Read the floor inside the writer transaction.
function liveTurnMessage(db: DatabaseSync, message: NewChatMessage): NewChatMessage {
  const latest = db
    .prepare(
      "SELECT timestamp FROM chat_messages WHERE chat_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT 1",
    )
    .get(message.chatId);
  if (typeof latest?.timestamp !== "number" || latest.timestamp <= message.timestamp)
    return message;
  // Preserve the backdated-insert trigger's checkpoint invalidation even though the
  // timestamp we persist now ties with the previous row.
  db.prepare("UPDATE chats SET history_revision = history_revision + 1 WHERE id = ?").run(
    message.chatId,
  );
  return { ...message, timestamp: latest.timestamp };
}

type LiveTurnWrite =
  | { readonly kind: "legacy" }
  | { readonly kind: "admit"; readonly clientTurnId: string; readonly contentDigest: string }
  | { readonly kind: "complete"; readonly messageId: string }
  | {
      readonly kind: "interrupt";
      readonly messageId: string;
      readonly clientTurnId: string | undefined;
      readonly state: InterruptedChatAnswer["state"];
    };

function createMessageRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  msg: NewChatMessage,
  turn?: LiveTurnWrite,
): ChatMessage {
  const messageId =
    turn?.kind === "complete" || turn?.kind === "interrupt" ? turn.messageId : options.newId();
  const admission = turn?.kind === "admit" ? turn : undefined;
  const interruption = turn?.kind === "interrupt" ? turn : undefined;
  return withImmediateTransaction(db, () => {
    const library = createMarkdownSkillStore(db, options.now);
    const selected = msg.role === "user" ? library.selection(msg.chatId).skill : null;
    if (selected !== null) library.resolve(selected);
    const message = sqlInsertMessage(
      db,
      messageId,
      turn === undefined ? msg : liveTurnMessage(db, msg),
      options,
      admission?.clientTurnId ?? interruption?.clientTurnId,
      admission === undefined ? interruption?.state : "pending",
      admission?.contentDigest,
    );
    bindMarkdownSkillTurn(db, message.id, selected);
    return message;
  });
}

interface StagedTurnAssistant {
  readonly clientTurnId: string;
  readonly userMessageId: string;
  readonly message: ChatMessage;
  readonly draft: NewChatMessage;
  readonly previewCitations?: readonly StoredPdfCitationPreviewCitation[] | undefined;
}

type StagedTurnAssistants = Map<string, StagedTurnAssistant>;

function stagedMessage(id: string, draft: NewChatMessage): ChatMessage {
  return {
    id,
    chatId: draft.chatId,
    role: draft.role,
    content: draft.content,
    timestamp: draft.timestamp,
    runId: draft.runId,
    workflowId: draft.workflowId,
    workflowStatus: draft.workflowStatus,
    shortResult: draft.shortResult,
    taskType: draft.taskType,
    ...(draft.groundedAnswer === undefined ? {} : { groundedAnswer: draft.groundedAnswer }),
  };
}

function createTurnAssistantRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  staged: StagedTurnAssistants,
  userMessageId: string,
  draft: NewChatMessage,
): ChatMessage {
  sqlValidateMessage(draft);
  if (draft.role !== "assistant") {
    throw invalidRequest("Canonical chat turn completion requires assistant role.");
  }
  const owner = sqlFindClientTurnOwner(db, userMessageId);
  if (owner === undefined) return createMessageRecord(db, options, draft, { kind: "legacy" });
  if (owner.state !== "pending" || owner.userMessage.chatId !== draft.chatId) {
    throw invalidRequest("Canonical assistant does not match the admitted chat turn.");
  }
  const id = options.newId();
  const message = stagedMessage(id, draft);
  staged.set(id, {
    clientTurnId: owner.clientTurnId,
    userMessageId,
    message,
    draft,
  });
  return message;
}

// The repository id the sibling `task-workspace.repository.*` lines carry: `deriveRepositoryId` of
// the released root's canonical root, read from its row while the stale registration still holds
// it. A rootRef names no repository anywhere else, so it must never be logged as one.
function releasedRepositoryId(db: DatabaseSync, rootRef: string): string | undefined {
  const row = db
    .prepare("SELECT canonical_root FROM workspace_manifest_roots WHERE root_ref = ?")
    .get(rootRef) as { readonly canonical_root?: unknown } | undefined;
  return typeof row?.canonical_root === "string"
    ? deriveRepositoryId(row.canonical_root)
    : undefined;
}

function releasedRepositoryIds(db: DatabaseSync, rootRefs: readonly string[]): readonly string[] {
  return rootRefs
    .map((rootRef) => releasedRepositoryId(db, rootRef))
    .filter((repositoryId): repositoryId is string => repositoryId !== undefined);
}

function logReleasedObjectIdentities(
  repositoryIds: readonly string[],
  correlationId: string | undefined,
): void {
  for (const repositoryId of repositoryIds)
    logTaskWorkspaceRootIdentityReleased(processServerLogSink(), correlationId, repositoryId);
}

// The identity denial and the unreadable earlier location are the refusals a registration records;
// the second keeps the closed cause the answer names.
function recordProjectRegistrationRefusal(error: unknown, correlationId: string | undefined): void {
  if (!(error instanceof UiStoreError)) return;
  if (error.code !== "PROJECT_IDENTITY_CHANGED" && error.code !== "PROJECT_LOCATION_UNREADABLE")
    return;
  const unreadable = error.code === "PROJECT_LOCATION_UNREADABLE";
  recordWorkspaceRootDenied(
    {
      reason: "ordinary-root-identity",
      failureKind: error.code,
      errorKind:
        unreadable && error.refusal?.reason === "read-failed" ? "read-failed" : "permission-denied",
    },
    { correlationId },
  );
}

function createProjectRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  path: string,
  name?: string,
  correlationId?: string,
): Project {
  const normalized = validateProjectPath(path, { mustExist: true });
  const now = options.now();
  takeReleasedObjectIdentityRoots();
  try {
    const created = withImmediateTransaction(db, () => {
      const registeredPath = resolveRegisteredWorkspaceProjectPath(
        {
          listProjects: () => sqlListProjects(db),
          findWorkspaceManifestRecordByRoot: (rootRef) =>
            sqlFindWorkspaceManifestRecordByRoot(db, rootRef),
          findWorkspaceManifestRecordByProject: (projectPath) =>
            sqlFindWorkspaceManifestRecordByProject(db, projectPath),
        },
        normalized,
      );
      const resolvedName = deriveProjectName(name, registeredPath);
      const project = sqlUpsertProject(db, registeredPath, resolvedName, name !== undefined, now);
      ensureProjectWorkspaceManifest(db, project.path, project.name, now);
      return project;
    });
    // Inside a caller's transaction the release is only real once that caller commits.
    const released = releasedRepositoryIds(db, takeReleasedObjectIdentityRoots());
    afterCommit(db, () => {
      logReleasedObjectIdentities(released, correlationId);
    });
    return created;
  } catch (error) {
    takeReleasedObjectIdentityRoots();
    recordProjectRegistrationRefusal(error, correlationId);
    throw error;
  }
}

function reconnectProjectRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  path: string,
  correlationId?: string,
): Project {
  const normalized = validateProjectPath(path, { mustExist: false });
  const now = options.now();
  takeReleasedObjectIdentityRoots();
  db.exec("BEGIN IMMEDIATE");
  try {
    const project = sqlUpdateProject(db, normalized, {}, now);
    validateProjectPath(project.path, { mustExist: true });
    reconnectProjectWorkspaceManifest(db, project.path, project.name, now);
    db.exec("COMMIT");
    logReleasedObjectIdentities(
      releasedRepositoryIds(db, takeReleasedObjectIdentityRoots()),
      correlationId,
    );
    return project;
  } catch (error) {
    db.exec("ROLLBACK");
    takeReleasedObjectIdentityRoots();
    throw error;
  }
}

function updateProjectRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  path: string,
  patch: UpdateProjectPatch,
): Project {
  const normalized = validateProjectPath(path, { mustExist: false });
  return sqlUpdateProject(db, normalized, patch, options.now());
}

function replaceWorkspaceManifestRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  input: WorkspaceManifestMutationInput,
  correlationId?: string,
): boolean {
  takeReleasedObjectIdentityRoots();
  try {
    const replaced = sqlReplaceWorkspaceManifest(db, input, options.now());
    // A root that takes over a moved folder's identity releases its stale holder in this write; it
    // is logged only once the write is durable, and forgotten when it was not.
    const released = takeReleasedObjectIdentityRoots();
    if (replaced) logReleasedObjectIdentities(releasedRepositoryIds(db, released), correlationId);
    return replaced;
  } catch (error) {
    takeReleasedObjectIdentityRoots();
    throw error;
  }
}

function deleteProjectAssociations(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  cleanup: ProjectRemovalCleanup | undefined,
): void {
  if (cleanup?.ownsTaskWorkspaceRepositoryRoot !== undefined) {
    detachWorkspaceSelectionsForRepository(db, cleanup.ownsTaskWorkspaceRepositoryRoot);
  }
  // Withdraw the grant in the same write. A new folder at this path must not inherit it.
  const revokedAt = new Date(options.now()).toISOString();
  const repositoryIds = cleanup?.decisionRepositoryIds ?? [];
  for (const repositoryId of repositoryIds) {
    revokeGitHubIssueReaderAuthorizationInTransaction(db, repositoryId, revokedAt);
  }
}

function projectChatIds(db: DatabaseSync, projectPath: string): readonly string[] {
  return db
    .prepare("SELECT id FROM chats WHERE project_path = ?")
    .all(projectPath)
    .map((row) => String(row.id));
}

function deleteProjectRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  path: string,
  beforeDelete?: () => (() => void) | undefined,
  cleanup?: ProjectRemovalCleanup,
  correlationId?: string,
): void {
  const normalized = validateProjectPath(path, { mustExist: false });
  const rootCount = workspaceManifestRootCountForProject(db, normalized);
  if (rootCount !== undefined && rootCount > 1) {
    throw projectInMultiRootWorkspace();
  }
  const afterDelete = beforeDelete?.();
  // The project takes its chats and Coding tasks with it.
  eraseChats(
    db,
    projectChatIds(db, normalized),
    () => {
      deleteSingletonWorkspaceManifestForProject(db, normalized);
      sqlDeleteProject(db, normalized);
      deleteOrphanedTaskDrafts(db);
      deleteProjectAssociations(db, options, cleanup);
    },
    correlationId,
  );
  if (cleanup?.ownsTaskWorkspaceRepositoryRoot !== undefined) publishWorkspacePointerChanges(db);
  afterDelete?.();
}

function validateClientTurnId(clientTurnId: string): void {
  // Keep the opaque retry identity byte-exact; trimming is validation-only and never changes the
  // persisted hash input or aliases two caller-provided identifiers.
  if (
    clientTurnId.length > MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS ||
    clientTurnId.trim().length === 0
  ) {
    throw invalidRequest("Invalid clientTurnId.");
  }
}

function storedClientTurnId(chatId: string, clientTurnId: string): string {
  return createHash("sha256")
    .update(canonicalDesktopChatTurnReferenceSeed(chatId, clientTurnId), "utf8")
    .digest("hex");
}

function storedClientTurnContentDigest(
  chatId: string,
  clientTurnId: string,
  content: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([chatId, clientTurnId, content]), "utf8")
    .digest("hex");
}

function clientTurnContentMatches(
  turn: ClientTurnRecord,
  expectedDigest: string,
  legacyContent: string,
): boolean {
  return turn.contentDigest === undefined
    ? turn.userMessage?.content === legacyContent
    : turn.contentDigest === expectedDigest;
}

function isUnfinishedTerminalState(
  state: ClientTurnRecord["state"],
): state is InterruptedChatAnswer["state"] {
  return state === "failed" || state === "cancelled";
}

function existingTurnAdmission(
  db: DatabaseSync,
  chatId: string,
  clientTurnId: string,
  userContent: string,
  contentDigest: string,
): ChatTurnAdmission | undefined {
  const turn = sqlFindClientTurn(db, chatId, clientTurnId);
  const user = turn.userMessage;
  if (user === undefined) return undefined;
  if (!clientTurnContentMatches(turn, contentDigest, userContent) || turn.state === undefined) {
    return { kind: "conflict" };
  }
  if (turn.state === "completed" && turn.assistantMessage !== undefined) {
    return { kind: "replay", userMessage: user, assistantMessage: turn.assistantMessage };
  }
  if (isUnfinishedTerminalState(turn.state)) {
    if (turn.assistantMessage !== undefined) return { kind: "interrupted" };
    if (!sqlIsLatestChatMessage(db, chatId, user.id)) return { kind: "conflict" };
    if (!sqlMarkClientTurnState(db, chatId, clientTurnId, turn.state, "pending")) {
      return { kind: "in-progress", userMessage: user };
    }
    return { kind: "admitted", userMessage: user };
  }
  return { kind: "in-progress", userMessage: user };
}

function inspectChatTurnRecord(
  db: DatabaseSync,
  chatId: string,
  clientTurnId: string,
  userContent: string,
): ChatTurnInspection {
  validateClientTurnId(clientTurnId);
  const storedTurnId = storedClientTurnId(chatId, clientTurnId);
  const turn = sqlFindClientTurn(db, chatId, storedTurnId);
  const user = turn.userMessage;
  if (user === undefined) return { kind: "missing" };
  const contentDigest = storedClientTurnContentDigest(chatId, clientTurnId, userContent);
  if (!clientTurnContentMatches(turn, contentDigest, userContent) || turn.state === undefined) {
    return { kind: "conflict" };
  }
  if (turn.state === "completed") {
    return turn.assistantMessage === undefined
      ? { kind: "conflict" }
      : { kind: "replay", userMessage: user, assistantMessage: turn.assistantMessage };
  }
  if (isUnfinishedTerminalState(turn.state)) {
    if (turn.assistantMessage !== undefined) return { kind: "interrupted" };
    return sqlIsLatestChatMessage(db, chatId, user.id)
      ? { kind: "retryable", userMessage: user }
      : { kind: "conflict" };
  }
  return { kind: "in-progress", userMessage: user };
}

function admitChatTurnRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  clientTurnId: string,
  userMessage: NewChatMessage,
  admissionOptions?: Parameters<UiStore["admitChatTurn"]>[2],
): ChatTurnAdmission {
  validateClientTurnId(clientTurnId);
  if (userMessage.role !== "user") throw invalidRequest("Chat turn admission requires user role.");
  const storedTurnId = storedClientTurnId(userMessage.chatId, clientTurnId);
  const identityContent = admissionOptions?.identityContent ?? userMessage.content;
  const contentDigest = storedClientTurnContentDigest(
    userMessage.chatId,
    clientTurnId,
    identityContent,
  );
  return withImmediateTransaction(db, () => {
    const existing = existingTurnAdmission(
      db,
      userMessage.chatId,
      storedTurnId,
      identityContent,
      contentDigest,
    );
    if (existing !== undefined) return existing;
    const admitted = createMessageRecord(db, options, userMessage, {
      kind: "admit",
      clientTurnId: storedTurnId,
      contentDigest,
    });
    const submission = admissionOptions?.draftSubmission;
    if (submission !== undefined) {
      if (submission.revision !== undefined)
        preservePendingDraft(db, userMessage.chatId, submission.revision, submission.writeId);
      db.prepare(
        `UPDATE chat_messages SET composer_write_id = ?, composer_revision = (
          SELECT revision FROM chat_drafts WHERE chat_id = ? AND revision = ?
        ) WHERE id = ?`,
      ).run(
        submission.writeId ?? null,
        userMessage.chatId,
        submission.revision ?? null,
        admitted.id,
      );
    }
    sqlTouchChat(db, userMessage.chatId, options.now());
    return { kind: "admitted", userMessage: admitted };
  });
}

interface ChatTurnCommitPlan {
  readonly kind: "commit";
  readonly userMessage: ChatMessage;
  readonly pendingAssistant: StagedTurnAssistant;
}

function stagedAssistantMatchesTurn(
  pending: StagedTurnAssistant | undefined,
  storedTurnId: string,
  userMessageId: string,
  chatId: string,
): pending is StagedTurnAssistant {
  return (
    pending?.clientTurnId === storedTurnId &&
    pending.userMessageId === userMessageId &&
    pending.draft.chatId === chatId
  );
}

function planChatTurnCompletion(
  turn: ClientTurnRecord,
  staged: StagedTurnAssistants,
  storedTurnId: string,
  chatId: string,
  userContent: string,
  contentDigest: string,
  assistantMessageId: string,
): ChatTurnCompletion | ChatTurnCommitPlan {
  const user = turn.userMessage;
  if (user === undefined) return { kind: "conflict" };
  if (!clientTurnContentMatches(turn, contentDigest, userContent)) return { kind: "conflict" };
  if (turn.assistantMessage !== undefined) {
    return turn.state === "completed" && turn.assistantMessage.id === assistantMessageId
      ? { kind: "completed", userMessage: user, assistantMessage: turn.assistantMessage }
      : { kind: "conflict" };
  }
  const pending = staged.get(assistantMessageId);
  return turn.state === "pending" &&
    stagedAssistantMatchesTurn(pending, storedTurnId, user.id, chatId)
    ? { kind: "commit", userMessage: user, pendingAssistant: pending }
    : { kind: "conflict" };
}

function persistStagedAssistant(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  assistantMessageId: string,
  pending: StagedTurnAssistant,
): ChatMessage {
  const assistant = createMessageRecord(db, options, pending.draft, {
    kind: "complete",
    messageId: assistantMessageId,
  });
  return pending.previewCitations !== undefined && pending.draft.groundedAnswer !== undefined
    ? sqlAttachGroundedAnswer(
        db,
        assistantMessageId,
        pending.draft.groundedAnswer,
        pending.previewCitations,
        options.redactContentString,
      )
    : assistant;
}

function completeChatTurnRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  staged: StagedTurnAssistants,
  chatId: string,
  clientTurnId: string,
  userContent: string,
  assistantMessageId: string,
): ChatTurnCompletion {
  validateClientTurnId(clientTurnId);
  const storedTurnId = storedClientTurnId(chatId, clientTurnId);
  const contentDigest = storedClientTurnContentDigest(chatId, clientTurnId, userContent);
  const result = withImmediateTransaction<ChatTurnCompletion>(db, () => {
    const turn = sqlFindClientTurn(db, chatId, storedTurnId);
    const plan = planChatTurnCompletion(
      turn,
      staged,
      storedTurnId,
      chatId,
      userContent,
      contentDigest,
      assistantMessageId,
    );
    if (plan.kind !== "commit") return plan;
    persistStagedAssistant(db, options, assistantMessageId, plan.pendingAssistant);
    sqlLinkAssistantToClientTurn(db, chatId, assistantMessageId, storedTurnId);
    const committed = sqlFindClientTurn(db, chatId, storedTurnId);
    if (
      committed.state !== "completed" ||
      committed.userMessage === undefined ||
      committed.assistantMessage === undefined
    )
      throw new UiStoreError("INTERNAL", "Canonical turn completion was not observable.", 500);
    db.prepare("DELETE FROM chat_draft_fallbacks WHERE chat_id = ? AND message_id = ?").run(
      chatId,
      committed.userMessage.id,
    );
    reconcileChatDraft(db, chatId, "write");
    restoreDisplacedChatDraft(db, chatId);
    return {
      kind: "completed",
      userMessage: committed.userMessage,
      assistantMessage: committed.assistantMessage,
    };
  });
  if (result.kind === "completed") staged.delete(assistantMessageId);
  return result;
}

function failChatTurnRecord(
  db: DatabaseSync,
  chatId: string,
  clientTurnId: string,
  terminalState: "failed" | "cancelled",
): void {
  validateClientTurnId(clientTurnId);
  const storedTurnId = storedClientTurnId(chatId, clientTurnId);
  withImmediateTransaction(db, () => {
    if (terminalState === "failed") reconcileChatDraft(db, chatId, { recover: storedTurnId });
    const changed = sqlMarkClientTurnState(db, chatId, storedTurnId, "pending", terminalState);
    if (!changed) return;
    if (terminalState === "cancelled") reconcileChatDraft(db, chatId, "write");
    db.prepare(
      `DELETE FROM chat_draft_fallbacks WHERE chat_id = ? AND message_id IN (
      SELECT turn.id FROM chat_messages AS turn WHERE turn.chat_id = ? AND turn.role = 'user'
        AND turn.client_turn_id = ? AND (turn.client_turn_state = 'cancelled' OR EXISTS (
          SELECT 1 FROM chat_drafts AS draft WHERE draft.chat_id = turn.chat_id
            AND draft.composer_write_id = turn.composer_write_id
        ))
    )`,
    ).run(chatId, chatId, storedTurnId);
    restoreDisplacedChatDraft(db, chatId);
  });
}

function interruptionOwnsUser(
  user: ChatMessage | undefined,
  answer: InterruptedChatAnswer,
  storedTurnId: string | undefined,
): user is ChatMessage {
  if (user?.role !== "user" || user.chatId !== answer.chatId) return false;
  return (
    user.canonicalTurnRef === storedTurnId &&
    (storedTurnId === undefined || user.turnState === "pending")
  );
}

function insertInterruptedAnswer(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  user: ChatMessage,
  content: string,
  endedAt: number,
  state: InterruptedChatAnswer["state"],
  keepChunks = false,
): ChatMessage | undefined {
  const { id: userMessageId, chatId, canonicalTurnRef: storedTurnId } = user;
  // The admitted user row supplies a stable identity even for callers without a client turn id.
  const messageId = `${INTERRUPTED_ID_PREFIX}${userMessageId}`;
  if (sqlFindMessageById(db, messageId) !== undefined) return undefined;
  // The text and its two FTS indexes can cost more pages than the chunks. When
  // space runs out, leave the chunks in place under the admitted user id.
  if (keepChunks)
    db.prepare("DELETE FROM chat_answer_reserve WHERE user_id = ?").run(userMessageId);
  else db.prepare("DELETE FROM chat_answer_chunks WHERE user_id = ?").run(userMessageId);
  const saved = createMessageRecord(
    db,
    options,
    {
      chatId,
      role: "assistant",
      content: keepChunks ? "…" : content,
      timestamp: endedAt,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    },
    { kind: "interrupt", messageId, clientTurnId: storedTurnId, state },
  );
  return keepChunks ? { ...saved, content } : saved;
}

function retainInterruptedChatAnswerRecord(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  staged: StagedTurnAssistants,
  answer: InterruptedChatAnswer,
  endedAt: number,
  keepChunks = false,
): ChatMessage | undefined {
  const { chatId, userMessageId, clientTurnId, state, content } = answer;
  if (content === "") return undefined;
  const storedTurnId =
    clientTurnId === undefined ? undefined : storedClientTurnId(chatId, clientTurnId);
  const retained = withImmediateTransaction(db, () => {
    const user = sqlFindMessageById(db, userMessageId);
    if (!interruptionOwnsUser(user, answer, storedTurnId)) return undefined;
    if (
      storedTurnId === undefined &&
      !sqlIsLatestChatMessage(db, chatId, userMessageId, "dialogue")
    )
      return undefined;
    const message = insertInterruptedAnswer(db, options, user, content, endedAt, state, keepChunks);
    if (message === undefined) return undefined;
    if (clientTurnId !== undefined) failChatTurnRecord(db, chatId, clientTurnId, state);
    return message;
  });
  if (retained !== undefined && storedTurnId !== undefined) {
    dropStagedChatTurn(staged, storedTurnId);
  }
  return retained;
}

function dropStagedChatTurn(staged: StagedTurnAssistants, storedTurnId: string): void {
  for (const [id, pending] of staged) {
    if (pending.clientTurnId === storedTurnId) staged.delete(id);
  }
}

function attachGroundedAnswerRecord(
  db: DatabaseSync,
  staged: StagedTurnAssistants,
  id: string,
  answer: Parameters<UiStore["attachGroundedAnswer"]>[1],
  previewCitations: readonly StoredPdfCitationPreviewCitation[] | undefined,
  redactString: (input: string) => string,
): ChatMessage {
  const pending = staged.get(id);
  if (pending === undefined) {
    return sqlAttachGroundedAnswer(db, id, answer, previewCitations, redactString);
  }
  const draft: NewChatMessage = { ...pending.draft, groundedAnswer: answer };
  const message = stagedMessage(id, draft);
  staged.set(id, {
    ...pending,
    message,
    draft,
    ...(previewCitations === undefined ? {} : { previewCitations }),
  });
  return message;
}

function createMessageBatch(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
  messages: readonly NewChatMessage[],
): readonly ChatMessage[] {
  if (messages.length === 0) {
    throw invalidRequest("At least one message is required.");
  }
  return withImmediateTransaction(db, () => {
    const created = messages.map(messageBatchWriter(db, options));
    for (const chatId of new Set(messages.map((msg) => msg.chatId))) {
      sqlTouchChat(db, chatId, options.now());
    }
    return created;
  });
}

/**
 * Writes the messages of one transaction like `createMessageRecord`, with the statements and each
 * chat's skill selection read once: a long batch costs its rows, not a set-up per row.
 */
function messageBatchWriter(
  db: DatabaseSync,
  options: ResolvedFactoryOptions,
): (msg: NewChatMessage) => ChatMessage {
  const library = createMarkdownSkillStore(db, options.now);
  const insert = sqlMessageInserter(db, options);
  const skills = new Map<string, ReturnType<typeof library.selection>["skill"]>();
  const skillOf = (chatId: string): ReturnType<typeof library.selection>["skill"] => {
    const known = skills.get(chatId);
    if (known !== undefined) return known;
    const { skill } = library.selection(chatId);
    if (skill !== null) library.resolve(skill);
    skills.set(chatId, skill);
    return skill;
  };
  return (msg) => {
    const selected = msg.role === "user" ? skillOf(msg.chatId) : null;
    const message = insert(options.newId(), msg);
    bindMarkdownSkillTurn(db, message.id, selected);
    return message;
  };
}

// Flat UiStore factory: one thin arrow per store method delegating to a sql* helper. No
// branching/logic to extract; splitting the literal would only obscure the 1:1 method→helper mapping.
// eslint-disable-next-line max-lines-per-function
function buildStore(db: DatabaseSync, options: ResolvedFactoryOptions): UiStore {
  const stagedTurnAssistants: StagedTurnAssistants = new Map();
  const settlements = createChatTurnSettlements(db);
  const endTurn = (chatId: string, clientTurnId: string, state: "failed" | "cancelled"): void => {
    failChatTurnRecord(db, chatId, clientTurnId, state);
    dropStagedChatTurn(stagedTurnAssistants, storedClientTurnId(chatId, clientTurnId));
  };
  const store: UiStore = {
    ...(ASK_HUMAN_PRODUCT_ENABLED ? { askHuman: createUiAskHumanStore(db) } : {}),
    patchCleanup: createPatchCleanupStore(db),
    chatToolReadGrants: createChatReadGrantStore(db),
    memoryLearning: createChatMemoryLearningStore(db),
    chatToolMutations: createChatToolMutationStore(db, options.now),
    markdownSkills: createMarkdownSkillStore(db, options.now),
    browserApprovals: createBrowserApprovalStore(db),
    jiraReportExports: createJiraReportExportStore(db, options),
    listProjects: () => sqlListProjects(db),
    createProject: (path: string, name?: string, correlationId?: string): Project =>
      createProjectRecord(db, options, path, name, correlationId),
    reconnectProject: (path: string, correlationId?: string): Project =>
      reconnectProjectRecord(db, options, path, correlationId),
    updateProject: (path: string, patch: UpdateProjectPatch): Project =>
      updateProjectRecord(db, options, path, patch),
    deleteProject: (
      path: string,
      beforeDelete?: () => (() => void) | undefined,
      cleanup?: ProjectRemovalCleanup,
      correlationId?: string,
    ): void => {
      deleteProjectRecord(db, options, path, beforeDelete, cleanup, correlationId);
      settlements.forgetMissing((chatId) => sqlFindChatById(db, chatId) !== undefined);
    },
    listChats: (projectPath: string, limit?: number, ...extra: unknown[]) => {
      if (extra.length > 0) throw invalidRequest("Use listChatHistory for pagination.");
      const path = canonicalProjectPathKey(projectPath);
      return limit === undefined ? sqlListChats(db, path) : sqlListChatsLimited(db, path, limit);
    },
    listChatHistory: (projectPath, limit, cursor, visibleProjects) =>
      sqlListChatHistory(
        db,
        projectPath === undefined ? undefined : canonicalProjectPathKey(projectPath),
        limit,
        cursor,
        visibleProjects,
      ),
    findChatById: (id: string): Chat | undefined => sqlFindChatById(db, id),
    replayChatCreation: (intent): Chat | undefined => {
      const canonical = { ...intent, projectPath: canonicalProjectPathKey(intent.projectPath) };
      assertChatProjectAvailable(db, canonical.projectPath);
      return replayChatCreationIntent(db, canonical);
    },
    readChatDraft: (id) => {
      // A failed question gives its text back to the draft, so its ending comes first.
      settlements.recover(id);
      return readChatDraft(db, id);
    },
    updateChatDraft: (id, update) => updateChatDraft(db, id, update),
    readGitCommitDraft: (owner) => readGitCommitDraft(db, owner),
    updateGitCommitDraft: (owner, update) => updateGitCommitDraft(db, owner, update),
    readCodingWorkbenchDraft: (windowId) => readCodingWorkbenchDraft(db, windowId),
    updateCodingWorkbenchDraft: (windowId, update) =>
      updateCodingWorkbenchDraft(db, windowId, update),
    createChat: (
      projectPath: string,
      title: string,
      selectedModel: string,
      opts?: StoreCreateChatOptions,
    ): Chat =>
      createChatRecord(
        db,
        options,
        canonicalProjectPathKey(projectPath),
        title,
        selectedModel,
        opts,
      ),
    updateChat: (id: string, patch: UpdateChatPatch, updateOptions?: UpdateChatOptions): Chat =>
      sqlUpdateChat(db, id, patch, options.now(), updateOptions),
    invalidateJiraPod: (podId, generation, correlationId) =>
      sqlInvalidateJiraPod(db, podId, generation, options.now(), correlationId),
    invalidateGitHubPod: (podId, correlationId) =>
      sqlInvalidateGitHubPod(db, podId, options.now(), correlationId),
    mutateGitChangeScopes: (
      id: string,
      mutate: (current: readonly ChatGitChangeScope[]) => readonly ChatGitChangeScope[],
    ): Chat => sqlMutateGitChangeScopes(db, id, mutate, options.now()),
    deleteChat: (id: string, correlationId?: string): void => {
      sqlDeleteChat(db, id, correlationId);
      settlements.forgetMissing((chatId) => sqlFindChatById(db, chatId) !== undefined);
    },
    listMessages: (chatId: string, limit?: number): readonly ChatMessage[] => {
      settlements.recover(chatId);
      return limit === undefined
        ? sqlListMessages(db, chatId)
        : sqlListMessagesLimited(db, chatId, limit);
    },
    listMessagePage: (
      chatId: string,
      limit: number,
      beforeId?: string,
    ): ChatMessagePage | undefined => {
      settlements.recover(chatId);
      return sqlListMessagePage(db, chatId, limit, beforeId);
    },
    listCutQuestions: (chatId: string, beforeId: string): readonly CutQuestion[] =>
      sqlListCutQuestions(db, chatId, beforeId),
    listMessagesPrefix: (chatId: string, limit: number): readonly ChatMessage[] =>
      sqlListMessagesPrefixLimited(db, chatId, limit),
    listGatewayMessages: (
      chatId: string,
      currentUserMessageId: string,
      limit: number,
    ): readonly ChatMessage[] =>
      sqlListGatewayMessagesLimited(db, chatId, currentUserMessageId, limit),
    visitGatewayMessageUnits: (chatId, currentUserMessageId, visit): void => {
      sqlVisitGatewayMessageUnits(db, chatId, currentUserMessageId, visit);
    },
    searchGatewayMessageUnits: (chatId, terms, visit) =>
      searchGatewayMessageUnits(db, chatId, terms, visit),
    messageWordCounts: () => messageWordCounts(db),
    chatHistoryRevision: (chatId): number => sqlChatHistoryRevision(db, chatId),
    readChatContinuityCheckpoint: (chatId) =>
      readContinuityCheckpoint(db, chatId, options.redactContentString),
    writeChatContinuityCheckpoint: (chatId, record, expectedGeneration): boolean =>
      writeContinuityCheckpoint(
        db,
        chatId,
        record,
        expectedGeneration,
        options.redactContentString,
      ),
    countMessages: (chatId: string): number => sqlCountMessages(db, chatId),
    findMessageById: (id: string): ChatMessage | undefined => sqlFindMessageById(db, id),
    precedingUserForChatResponse: (chatId, assistantId, timestamp) =>
      precedingUserForChatResponse(db, chatId, assistantId, timestamp),
    updateChatToolTranscript: (id, update, correlationId): void => {
      updateChatToolTranscript(db, id, update, options.redactContentString, correlationId);
    },
    chatToolTranscriptSize: (id) => chatToolTranscriptSize(db, id),
    createMessage: (msg, source): ChatMessage => {
      const message = createMessageRecord(
        db,
        options,
        msg,
        source === "live-turn" ? { kind: "legacy" } : undefined,
      );
      sqlTouchChat(db, msg.chatId, options.now());
      return message;
    },
    createMessages: (messages: readonly NewChatMessage[]): readonly ChatMessage[] =>
      createMessageBatch(db, options, messages),
    createTurnAssistant: (userMessageId: string, assistantMessage: NewChatMessage): ChatMessage =>
      createTurnAssistantRecord(db, options, stagedTurnAssistants, userMessageId, assistantMessage),
    inspectChatTurn: (
      chatId: string,
      clientTurnId: string,
      userContent: string,
    ): ChatTurnInspection => {
      settlements.recoverBeforeSend(chatId);
      return inspectChatTurnRecord(db, chatId, clientTurnId, userContent);
    },
    admitChatTurn: (
      clientTurnId: string,
      userMessage: NewChatMessage,
      admissionOptions?: Parameters<UiStore["admitChatTurn"]>[2],
    ): ChatTurnAdmission => {
      settlements.recoverBeforeSend(userMessage.chatId);
      const admission = admitChatTurnRecord(
        db,
        options,
        clientTurnId,
        userMessage,
        admissionOptions,
      );
      if (admission.kind === "admitted") {
        settlements.began(
          storedClientTurnId(userMessage.chatId, clientTurnId),
          admissionOptions?.correlationId,
        );
      }
      return admission;
    },
    completeChatTurn: (
      chatId: string,
      clientTurnId: string,
      userContent: string,
      assistantMessageId: string,
    ): ChatTurnCompletion => {
      const completion = completeChatTurnRecord(
        db,
        options,
        stagedTurnAssistants,
        chatId,
        clientTurnId,
        userContent,
        assistantMessageId,
      );
      if (completion.kind === "completed") {
        settlements.completed(storedClientTurnId(chatId, clientTurnId));
      }
      return completion;
    },
    checkpointChatAnswer: (userMessageId, sequence, token): void => {
      db.prepare(
        `INSERT INTO chat_answer_chunks(user_id, sequence, content)
        SELECT id, ?, ? FROM chat_messages
        WHERE id = ? AND role = 'user' AND client_turn_state = 'pending'
          AND client_turn_id IS NOT NULL`,
      ).run(sequence, token, userMessageId);
    },
    retainInterruptedChatAnswer: (answer): ChatMessage | undefined => {
      const { chatId, clientTurnId, state } = answer;
      const endedAt = options.now();
      const write = (): ChatMessage | undefined =>
        retainInterruptedChatAnswerRecord(db, options, stagedTurnAssistants, answer, endedAt);
      // Only a turn with an id is stored as running, so only that one can stay open.
      if (clientTurnId === undefined) return write();
      return settlements.settle({
        chatId,
        storedTurnId: storedClientTurnId(chatId, clientTurnId),
        state,
        write,
        fallback: () => {
          const prefix = checkpointedAnswer(db, answer.userMessageId);
          if (prefix !== "" && answer.content.startsWith(prefix))
            return retainInterruptedChatAnswerRecord(
              db,
              options,
              stagedTurnAssistants,
              { ...answer, content: prefix },
              endedAt,
              true,
            );
          endTurn(chatId, clientTurnId, state);
          return undefined;
        },
      });
    },
    failChatTurn: (chatId: string, clientTurnId: string, state = "failed"): void => {
      settlements.settle({
        chatId,
        storedTurnId: storedClientTurnId(chatId, clientTurnId),
        state,
        write: () => {
          endTurn(chatId, clientTurnId, state);
          return undefined;
        },
      });
    },
    recordTurnImages: (
      messageId: string,
      images: readonly ChatTurnImage[],
      correlationId?: string,
    ): void => {
      recordTurnImages(db, messageId, images, options.redactContentString, correlationId);
    },
    readTurnImages: (messageId: string): readonly ChatTurnImage[] => readTurnImages(db, messageId),
    discardLegacyTurnUserMessage: (
      chatId: string,
      id: string,
      restoreUpdatedAtMs: number,
      expectedTouchedUpdatedAtMs: number | undefined,
    ): void => {
      sqlDiscardLegacyTurnUserMessage(
        db,
        chatId,
        id,
        restoreUpdatedAtMs,
        expectedTouchedUpdatedAtMs,
      );
    },
    updateMessage: (id: string, patch: UpdateChatMessagePatch): ChatMessage =>
      sqlUpdateMessage(db, id, patch, options.redactString),
    attachGroundedAnswer: (id: string, answer, previewCitations): ChatMessage =>
      attachGroundedAnswerRecord(
        db,
        stagedTurnAssistants,
        id,
        answer,
        previewCitations,
        options.redactContentString,
      ),
    findGroundedPreviewCitations: (id: string) => sqlFindGroundedPreviewCitations(db, id),
    createAssistantResponseVersion: (id: string, content: string, timestamp: number): ChatMessage =>
      withImmediateTransaction(db, () => {
        const original = db.prepare("SELECT timestamp FROM chat_messages WHERE id = ?").get(id);
        const recorded = typeof original?.timestamp === "number" ? original.timestamp : timestamp;
        return sqlCreateAssistantResponseVersion(db, id, content, Math.max(recorded, timestamp));
      }),
    readMemoryAutonomyPolicy: () => sqlReadMemoryAutonomyPolicy(db),
    readMemoryPersonSetting: () => readMemoryPersonSetting(db),
    writeMemoryPersonSetting: (enabled) => {
      writeMemoryPersonSetting(db, enabled);
    },
    updateMemoryAutonomyPolicy: (mode, expectedRevision) =>
      sqlUpdateMemoryAutonomyPolicy(db, mode, expectedRevision),
    readGitHubIssueReaderAuthorization: (repositoryId) =>
      sqlReadGitHubIssueReaderAuthorization(db, repositoryId),
    updateGitHubIssueReaderAuthorization: (repositoryId, authorized, expectedRevision) =>
      sqlUpdateGitHubIssueReaderAuthorization(
        db,
        repositoryId,
        authorized,
        expectedRevision,
        new Date(options.now()).toISOString(),
      ),
    readWorkspaceTrustRecord: (rootRef: string): WorkspaceTrustRecordRow | undefined =>
      sqlReadWorkspaceTrustRecord(db, rootRef),
    writeWorkspaceTrustRecord: (row: WorkspaceTrustRecordRowInput): void => {
      sqlWriteWorkspaceTrustRecord(db, row, options.now());
    },
    pruneWorkspaceTrustRecords: (max: number): void => {
      sqlPruneWorkspaceTrustRecords(db, max);
    },
    listWorkspaceManifestRecords: (): readonly WorkspaceManifestRecordRow[] =>
      sqlListWorkspaceManifestRecords(db),
    readWorkspaceManifestRecord: (workspaceId: string): WorkspaceManifestRecordRow | undefined =>
      sqlReadWorkspaceManifestRecord(db, workspaceId),
    findWorkspaceManifestRecordByRoot: (rootRef: string): WorkspaceManifestRecordRow | undefined =>
      sqlFindWorkspaceManifestRecordByRoot(db, rootRef),
    findWorkspaceManifestRecordByProject: (
      projectPath: string,
    ): WorkspaceManifestRecordRow | undefined =>
      sqlFindWorkspaceManifestRecordByProject(db, projectPath),
    replaceWorkspaceManifest: (
      input: WorkspaceManifestMutationInput,
      correlationId?: string,
    ): boolean => replaceWorkspaceManifestRecord(db, options, input, correlationId),
    close: (): void => {
      db.close();
    },
  };
  return isolateCodingHistory(store, createCodingHistoryStore(db, store, options.now));
}

/** Puts the damaged file and what belongs to it aside, and answers how many files belonged to it. */
function quarantineCorruptDb(target: string, cause?: unknown): number {
  const { quarantinedPath, sidecarQuarantinePaths } = putDatabaseAside(target);
  writeFileSync(
    `${quarantinedPath}.diagnostic.json`,
    `${JSON.stringify(
      {
        incidentId: randomUUID(),
        store: "ui-db",
        timestamp: new Date().toISOString(),
        dbPath: target,
        quarantinedPath,
        sidecarQuarantinePaths,
        cause: errorRecord(cause ?? new Error("manual quarantine")),
      },
      null,
      2,
    )}\n`,
    { mode: FILE_MODE },
  );
  return sidecarQuarantinePaths.length;
}

// ─── UI store schema version (Wave 4a, epic #3233 §8) ─────────────────────────────────────────
//
// Read for the `store.opened` activity-log event below, which must never fail the open it reports
// on. An unreadable or corrupted `PRAGMA user_version` therefore degrades to 0 in place instead of
// propagating.
function safeReadSchemaVersion(db: DatabaseSync): number {
  try {
    const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    return typeof row?.user_version === "number" && Number.isInteger(row.user_version)
      ? row.user_version
      : 0;
  } catch {
    return 0;
  }
}

function boundedSchemaVersion(rawSchemaVersion: number): number {
  if (rawSchemaVersion < 0) return 0;
  // Clamped to the binary's own known ceiling: a value above it is unreadable noise from a
  // corrupted header, not a real future schema this binary could ever have produced migrations for.
  return Math.min(rawSchemaVersion, SCHEMA_VERSION);
}

// ─── `store.opened` activity-log event (Wave 4a, epic #3233 §8) ───────────────────────────────
//
// `openNodeUiDatabase` is where every real production caller and every test all necessarily pass
// through, so this is the one place that can honestly say the store just finished opening. A sink
// failure must never surface as a store-open failure — the real `processServerLogSink()` already
// cannot throw here (it degrades and self-reports through the process logger), so the guard below
// protects only a non-conforming sink a future caller or test might supply.
function startUiStoreOpenTimer(): () => number {
  const startedAt = performance.now();
  return (): number => Math.round((performance.now() - startedAt) * 1000) / 1000;
}

// The event carries no row counts and runs no second integrity check: a `COUNT(*)` scan over the
// store's tables costs O(rows) (SQLite caches no count), and a second `PRAGMA quick_check` would
// re-scan the whole database, both on every production server start. `openNodeUiDatabase`, this
// function's only caller, already ran `assertQuickCheckOk(db)` earlier in the very same call
// without it throwing (a throw either propagates past this call entirely or is repaired by the
// quarantine-and-reopen branch, which re-asserts before falling through here), so `quickCheckOk` is
// already a known fact and is stated directly. This store's migrations are tracked only by
// `schema.ts`'s numeric `PRAGMA user_version`, one per version, so the applied-migration count is
// the bounded schema version itself.
function buildUiStoreOpenedEvent(
  db: DatabaseSync,
  durationMs: number,
  recoveredAnswerCount: number,
): ServerLogEvent {
  const schemaVersion = boundedSchemaVersion(safeReadSchemaVersion(db));
  return activityLogEvent(
    STORE_OPENED_OPERATION,
    { durationMs },
    {
      store: "ui",
      // Named `storeSchemaVersion`, not `schemaVersion`: the latter is a RESERVED envelope field
      // name on the log line itself (the log schema's own version) and would be silently dropped.
      storeSchemaVersion: schemaVersion,
      migrationsAppliedCount: schemaVersion,
      quickCheckOk: true,
      ...(recoveredAnswerCount === 0 ? {} : { recoveredAnswerCount }),
      encryptionMode: "plaintext",
      // `keySource` is omitted: this store is never encrypted, so no key is ever resolved.
    },
  );
}

function emitUiStoreEvent(sink: ServerLogSink | undefined, event: ServerLogEvent): void {
  if (sink === undefined) return;
  try {
    sink.write(event);
  } catch {
    try {
      process.emitWarning("Keiko UI store activity log write failed.", {
        type: "KeikoActivityLog",
        code: "KEIKO_LOG_SINK_FAILED",
      });
    } catch {
      // The process warning channel is the last one there is; a report beyond it does not exist.
    }
  }
}

// Issue #639 — bound the SQLITE_BUSY window so concurrent UI/BFF writers (chat writes,
// relationship writes, evidence-adjacent updates) wait for the writer lock for a short, bounded
// interval instead of failing immediately. 5_000ms matches the conservative default we want for
// the local single-writer desktop pattern; exported so the regression test can assert the value
// without re-deriving it.
export const UI_DB_BUSY_TIMEOUT_MS = 5_000;

function preparedDatabase(target: string, sink?: ServerLogSink): DatabaseSync {
  if (target !== ":memory:") assertSqliteStatePath(target, { store: "ui", sink });
  const db = new DatabaseSync(target);
  db.exec("PRAGMA foreign_keys = ON");
  // What is deleted is overwritten in the file, not only unlinked.
  db.exec("PRAGMA secure_delete = ON");
  db.exec(`PRAGMA busy_timeout = ${String(UI_DB_BUSY_TIMEOUT_MS)}`);
  return db;
}

// ────────────────────────────────────────────────────────────────────────────
// In-memory factory (tests)
// ────────────────────────────────────────────────────────────────────────────

export function createInMemoryUiStore(opts?: UiStoreFactoryOptions): UiStore {
  const db = preparedDatabase(":memory:");
  runMigrations(db);
  return buildStore(db, resolveOptions(opts));
}

// ────────────────────────────────────────────────────────────────────────────
// Node on-disk factory
// ────────────────────────────────────────────────────────────────────────────

// Group one answer at a time in publication order. The owning question and its
// canonical reference come from the store, never from a browser-supplied id.
function recoverPublishedAnswers(db: DatabaseSync): number {
  const interrupted = db
    .prepare(
      `SELECT DISTINCT user_id FROM chat_answer_chunks
    JOIN chat_messages ON id = user_id WHERE client_turn_state = 'pending'`,
    )
    .all();
  if (interrupted.length === 0) return 0;
  let recovered = 0;
  for (const { user_id } of interrupted) {
    if (typeof user_id !== "string") continue;
    const user = sqlFindMessageById(db, user_id);
    if (user?.turnState !== "pending" || user.canonicalTurnRef === undefined) continue;
    const content = checkpointedAnswer(db, user_id);
    const saved = insertInterruptedAnswer(
      db,
      resolveOptions(),
      user,
      content,
      user.timestamp,
      "failed",
      true,
    );
    if (saved !== undefined) recovered += 1;
  }
  return recovered;
}

// Issue #539: deps.ts needs the raw DatabaseSync to compose the relationship-engine store on
// the same UI database file. The relationship V5 schema lives in this DB (schema.ts §V5);
// keeping a single connection avoids WAL-coordination overhead. `createNodeUiStore` stays a
// one-shot convenience for callers that do not need the underlying handle.
//
// `sink` is optional and `KnowledgeLogSink`-shaped (Wave 4a, epic #3233 §8): when supplied, a
// single `store.opened` event is emitted once the open fully succeeds (recovery included), never
// on a path that still throws. Production wires `processServerLogSink()` in at the composition
// root (`deps.ts`); every other caller, and every existing test, keeps working unchanged with no
// sink at all.
function recoverInterruptedChatDrafts(db: DatabaseSync): number {
  return withImmediateTransaction(db, () => {
    for (const { chat_id } of db
      .prepare(
        `SELECT DISTINCT turn.chat_id
        FROM chat_messages AS turn JOIN chat_drafts AS draft ON turn.chat_id = draft.chat_id
        WHERE turn.role = 'user' AND turn.client_turn_state = 'pending'
          AND (turn.composer_revision = draft.revision
            OR turn.composer_write_id = draft.composer_write_id)`,
      )
      .all()) {
      if (typeof chat_id === "string") reconcileChatDraft(db, chat_id, { recover: null });
    }
    const recovered = recoverPublishedAnswers(db);
    sqlRecoverInterruptedClientTurns(db);
    for (const { chat_id } of db
      .prepare("SELECT DISTINCT chat_id FROM chat_draft_fallbacks")
      .all()) {
      if (typeof chat_id === "string") restoreDisplacedChatDraft(db, chat_id);
    }
    return recovered;
  });
}

interface OpenedDatabase {
  readonly db: DatabaseSync;
  readonly recovered: number;
}

function openSettledDatabase(dbPath: string, sink?: ServerLogSink): OpenedDatabase {
  const db = preparedDatabase(dbPath, sink);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    assertQuickCheckOk(db);
    runMigrations(db, sink);
    return { db, recovered: recoverInterruptedChatDrafts(db) };
  } catch (error) {
    db.close();
    throw error;
  }
}

function emitUiStoreQuarantined(
  sink: ServerLogSink | undefined,
  sidecars: number,
  reopened: boolean,
): void {
  emitUiStoreEvent(
    sink,
    activityLogEvent(
      STORE_QUARANTINED_OPERATION,
      { level: "error", errorKind: "read-failed" },
      { store: "ui", sidecars, reopened },
    ),
  );
}

function reopenedAfterQuarantine(
  dbPath: string,
  cause: unknown,
  sink: ServerLogSink | undefined,
): OpenedDatabase {
  const sidecars = quarantineCorruptDb(dbPath, cause);
  let reopened = false;
  try {
    const db = openSettledDatabase(dbPath, sink);
    reopened = true;
    return db;
  } finally {
    emitUiStoreQuarantined(sink, sidecars, reopened);
  }
}

export function openNodeUiDatabase(dbPath: string, sink?: ServerLogSink): DatabaseSync {
  const elapsed = startUiStoreOpenTimer();
  assertSqliteStatePath(dbPath, { store: "ui", sink });
  ensureDirHardened(dirname(dbPath));
  assertSqliteStatePath(dbPath, { store: "ui", sink });
  let opened: OpenedDatabase;
  try {
    opened = openSettledDatabase(dbPath, sink);
  } catch (error) {
    if (!isSqliteCorruptionError(error)) throw error;
    opened = reopenedAfterQuarantine(dbPath, error, sink);
  }
  const { db, recovered } = opened;
  resumeChatTextScrub(db);
  chmodIfPresent(dbPath, FILE_MODE);
  chmodIfPresent(`${dbPath}-wal`, FILE_MODE);
  chmodIfPresent(`${dbPath}-shm`, FILE_MODE);
  emitUiStoreEvent(sink, buildUiStoreOpenedEvent(db, elapsed(), recovered));
  return db;
}

export function buildUiStoreOverDatabase(db: DatabaseSync, opts?: UiStoreFactoryOptions): UiStore {
  return buildStore(db, resolveOptions(opts));
}

export function createNodeUiStore(dbPath: string, opts?: UiStoreFactoryOptions): UiStore {
  return buildUiStoreOverDatabase(openNodeUiDatabase(dbPath), opts);
}
