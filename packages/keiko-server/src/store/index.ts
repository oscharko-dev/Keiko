// ADR-0013 — UI-local SQLite persistence layer. Barrel re-exporting the public seams.

export type {
  Chat,
  ChatConnectedScope,
  ChatLocalKnowledgeScope,
  ChatMessage,
  ChatRole,
  ChatTurnAdmission,
  ChatTurnCompletion,
  ChatTurnInspection,
  CreateChatOptions,
  GroundedAnswer,
  GitHubIssueReaderAuthorizationRecord,
  ProjectRemovalCleanup,
  MemoryAutonomyPolicyRecord,
  NewChatMessage,
  Project,
  UiStore,
  UiStoreFactoryOptions,
  UpdateChatOptions,
  UpdateChatMessagePatch,
  UpdateChatPatch,
  UpdateProjectPatch,
  WorkflowStatus,
  WorkspaceManifestMutationInput,
  WorkspaceManifestRecordRow,
  WorkspaceManifestRootProject,
  WorkspaceTrustRecordRow,
  WorkspaceTrustRecordRowInput,
  ChatGitChangeScope,
  ChatGitChangeDescriptionStatus,
} from "./types.js";
export {
  UiStoreError,
  type UiStoreErrorCode,
  invalidPath,
  invalidRequest,
  jiraPodRefusal,
  notFound,
  pathNotDirectory,
  pathNotFound,
  projectExists,
} from "./errors.js";
export {
  canonicalProjectPathKey,
  classifyPathShape,
  validateProjectPath,
  type PathShape,
  type ValidateProjectPathOptions,
} from "./validation.js";
export {
  assertUiDbOutsideProject,
  uiDbOverlapsProject,
  resolveUiDbPath,
  UI_DB_FILENAME,
  UI_DB_DIRNAME,
} from "./paths.js";
export { runMigrations, SCHEMA_VERSION, UiStoreSchemaVersionError } from "./schema.js";
export {
  buildUiStoreOverDatabase,
  createInMemoryUiStore,
  createNodeUiStore,
  isProjectAvailable,
  openNodeUiDatabase,
  UI_DB_BUSY_TIMEOUT_MS,
} from "./db.js";
export {
  DATA_FOLDER_HOLD_SUFFIX,
  DATA_FOLDER_HOLD_WAIT_MS,
  holdDataFolder,
  type DataFolderHold,
} from "./data-folder-hold.js";
