import type { ApplyDeps } from "@oscharko-dev/keiko-tools";
import type { ChatToolTranscriptUpdate } from "./chatToolTranscript.js";
import type { ChatToolMutationStore } from "./chatToolMutationTypes.js";
import type { ChatReadGrantStore } from "../atlassian/chatReadGrantState.js";
import type { JiraReportExportStore } from "./jiraReportExports.js";
// ADR-0013 D4 — UiStore port and entity types. The port is the seam for testing; the concrete
// `createNodeUiStore` adapter and the `createInMemoryUiStore` test adapter both implement it.
//
// Re-export shim: wire-safe entity types live in @oscharko-dev/keiko-contracts (issue #158).
// WorkflowStatus and ChatMessage are imported from the bff-wire subpath because those names
// collide with unit-test-events.ts and gateway.ts in the main contracts index.
// verbatimModuleSyntax is on: type-only names use `export type`.

// import+export split so UiStore interface can reference these types in its own field signatures.
// Drop .js extension: the package.json exports key is ./bff-wire (no extension), NodeNext matches
// the literal specifier so the extension must match exactly.
import type { ChatTurnImage } from "./chatTurnImages.js";
import type { CodingHistoryStore } from "./codingHistory.js";
import type { MarkdownSkillStore } from "./markdownSkills.js";
import type { BrowserApprovalStore } from "./browserApprovals.js";
import type { ChatMemoryLearningStore } from "./chatMemoryLearning.js";
import type {
  Project,
  Chat,
  ChatsResponse,
  ChatDraft,
  ChatDraftSubmission,
  ChatDraftUpdate,
  CodingWorkbenchDraftUpdate,
  ChatCutAnswer,
  ChatMessage,
  ChatTurnState,
  CreateChatOptions,
  GroundedAnswer,
  UpdateProjectPatch,
  UpdateChatPatch,
  NewChatMessage,
  UpdateChatMessagePatch,
  ChatGitChangeScope,
  WindowsRunChoice,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  ContextCompactionRecord,
  CodingWorkbenchMode,
  StoredPdfCitationPreviewCitation,
  WorkspaceManifest,
} from "@oscharko-dev/keiko-contracts";

// The store's own chat creation options: the wire options plus the creating operation's correlation
// id, which the evidence of the chat's reference id joins (#3557 review). Never on the wire.
export interface StoreCreateChatOptions extends CreateChatOptions {
  readonly correlationId?: string | undefined;
  readonly creationRequestId?: string | undefined;
  readonly automaticModelSelection?: boolean | undefined;
}

export interface ChatCreationIntent {
  readonly requestId: string;
  readonly projectPath: string;
  readonly title: string;
  readonly requestedModelId: string | undefined;
  readonly branchLabel: string | undefined;
  readonly correlationId: string | undefined;
}
export type {
  Project,
  Chat,
  ChatMessage,
  ChatTurnState,
  CreateChatOptions,
  GroundedAnswer,
  UpdateProjectPatch,
  UpdateChatPatch,
  NewChatMessage,
  UpdateChatMessagePatch,
  StoredPdfCitationPreviewCitation,
};
export type { ChatAssistantResponseVersion } from "@oscharko-dev/keiko-contracts/bff-wire";
export type {
  ChatConnectedScope,
  ChatLocalKnowledgeScope,
  ChatRole,
  WorkflowStatus,
} from "@oscharko-dev/keiko-contracts/bff-wire";
// Issue #3400 (epic #3384) — the third, sibling Git-change Chat scope list.
export type {
  ChatGitChangeScope,
  ChatGitChangeDescriptionStatus,
} from "@oscharko-dev/keiko-contracts/bff-wire";
export { CHAT_GIT_CHANGE_DESCRIPTION_STATUSES } from "@oscharko-dev/keiko-contracts/bff-wire";

export interface MemoryAutonomyPolicyRecord {
  readonly requestedMode: CodingWorkbenchMode;
  readonly revision: number;
}

export interface MemoryPersonSettingRecord {
  readonly enabled: boolean;
  readonly invalid?: true;
}

/**
 * Issue #3385: whether the GitHub issue reader is authorized for ONE repository, identified by the
 * content-free id the task workspace derives. No credential, path, remote URL or owner/name pair is
 * stored — `gh` remains the only credential boundary.
 */
export interface GitHubIssueReaderAuthorizationRecord {
  readonly repositoryId: string;
  readonly authorized: boolean;
  readonly revision: number;
}

/** How the runs of ONE repository work on Windows, as a person chose it. */
export interface WindowsRunChoiceRecord {
  readonly repositoryId: string;
  readonly choice: WindowsRunChoice;
  readonly revision: number;
  /** The object identity of the folder it was made for, the only one it counts for. */
  readonly folderIdentity: string | undefined;
}

/** A person's choice, with the registered project it is made for and ends with. */
export interface WindowsRunChoiceUpdate {
  readonly repositoryId: string;
  readonly projectPath: string;
  /** Undefined when the file system names no lasting identity; then only the sandbox is stored. */
  readonly folderIdentity: string | undefined;
  readonly choice: WindowsRunChoice;
  readonly expectedRevision: number;
}

/** What a repository's removal ends in the same write as its rows. */
export interface ProjectRemovalCleanup {
  /**
   * The repositories whose GitHub grant and Windows run choice end: `deriveRepositoryId` of each
   * spelling of the registration's own root they can be stored under. A Windows run choice made for
   * the registration ends without being named here.
   */
  readonly decisionRepositoryIds?: readonly string[] | undefined;
  /** Matches workspace selection roots held by this registration. */
  readonly ownsTaskWorkspaceRepositoryRoot?: ((repositoryRoot: string) => boolean) | undefined;
}

export type ChatTurnAdmission =
  | { readonly kind: "admitted"; readonly userMessage: ChatMessage }
  | {
      readonly kind: "replay";
      readonly userMessage: ChatMessage;
      readonly assistantMessage: ChatMessage;
    }
  | { readonly kind: "in-progress"; readonly userMessage: ChatMessage }
  | { readonly kind: "interrupted" }
  | { readonly kind: "conflict" };

export type ChatTurnInspection =
  | { readonly kind: "missing" }
  | { readonly kind: "retryable"; readonly userMessage: ChatMessage }
  | {
      readonly kind: "replay";
      readonly userMessage: ChatMessage;
      readonly assistantMessage: ChatMessage;
    }
  | { readonly kind: "in-progress"; readonly userMessage: ChatMessage }
  | { readonly kind: "interrupted" }
  | { readonly kind: "conflict" };

export type ChatTurnCompletion =
  | {
      readonly kind: "completed";
      readonly userMessage: ChatMessage;
      readonly assistantMessage: ChatMessage;
    }
  | { readonly kind: "conflict" };

export interface ChatContinuityCheckpoint {
  readonly generation: number;
  /** Undefined means a damaged payload; its generation still permits an explicit rebuild. */
  readonly record: ContextCompactionRecord | undefined;
}

export interface GatewayHistoryOrder {
  readonly timestamp: number;
  readonly rowid: number;
}

export interface GatewayHistorySearchTerm {
  readonly value: string;
  readonly kind: "word-prefix" | "identifier";
}

export interface GatewayHistorySearchResult {
  readonly candidateRows: number;
  readonly eligibleUnits: number;
  readonly indexLimitReached: boolean;
  readonly visitStopped: boolean;
}

export type GatewayHistoryVisitor = (
  messages: readonly ChatMessage[],
  order?: GatewayHistoryOrder,
) => boolean | undefined;

/** How often the person's messages state a word: counts only, read from the local word index. */
export interface MessageWordCounts {
  readonly documentCount: number;
  readonly documentsStating: (word: string) => number;
}

export interface ChatHistoryPage extends ChatsResponse {
  readonly nextCursor?: string;
}

/** A question and the records saying that answers of it are unfinished, without its content. */
export interface CutQuestion {
  readonly id: string;
  readonly cutAnswers: readonly ChatCutAnswer[];
}

/** One page of a conversation, oldest row first. */
export interface ChatMessagePage {
  readonly messages: readonly ChatMessage[];
  /** The oldest row of this page, present while the conversation goes back further. */
  readonly earlierCursor?: string;
}

export interface InterruptedChatAnswer {
  readonly chatId: string;
  readonly userMessageId: string;
  readonly clientTurnId?: string | undefined;
  readonly state: Extract<ChatTurnState, "failed" | "cancelled">;
  readonly content: string;
}

export interface UiStore {
  readonly patchCleanup?: ApplyDeps["cleanupStore"];
  readonly jiraReportExports?: JiraReportExportStore;
  readonly chatToolReadGrants?: ChatReadGrantStore;
  /** #4213: whether memory was on for a message, and how far each Chat has been learned. */
  readonly memoryLearning?: ChatMemoryLearningStore;
  readonly chatToolMutations?: ChatToolMutationStore;
  readonly markdownSkills: MarkdownSkillStore;
  readonly browserApprovals?: BrowserApprovalStore | undefined;
  readonly codingHistory?: CodingHistoryStore | undefined;
  readonly listProjects: () => readonly Project[];
  readonly createProject: (path: string, name?: string, correlationId?: string) => Project;
  readonly reconnectProject: (path: string, correlationId?: string) => Project;
  readonly updateProject: (path: string, patch: UpdateProjectPatch) => Project;
  /**
   * Removes a project and everything that cascades from it. `beforeDelete` runs once the project is
   * known to be removable (it is not one root of a multi-root workspace) and before any row goes,
   * so content kept outside SQLite can be staged first and a failure there removes nothing. The
   * function it returns runs only after the rows are committed away: an irreversible deletion never
   * happens for a removal that then fails to commit.
   */
  readonly deleteProject: (
    path: string,
    beforeDelete?: () => (() => void) | undefined,
    cleanup?: ProjectRemovalCleanup,
  ) => void;

  readonly listChats: (projectPath: string, limit?: number) => readonly Chat[];
  /** One page of a project's chats, or of the chats of every project when `projectPath` is absent. */
  readonly listChatHistory: (
    projectPath: string | undefined,
    limit: number,
    cursor?: number,
  ) => ChatHistoryPage;
  readonly findChatById: (id: string) => Chat | undefined;
  readonly replayChatCreation: (intent: ChatCreationIntent) => Chat | undefined;
  readonly readChatDraft: (id: string) => ChatDraft;
  readonly updateChatDraft: (id: string, update: ChatDraftUpdate) => ChatDraft;
  readonly readGitCommitDraft: (owner: string) => ChatDraft;
  readonly updateGitCommitDraft: (owner: string, update: ChatDraftUpdate) => ChatDraft;
  readonly readCodingWorkbenchDraft: (windowId: string) => ChatDraft;
  readonly updateCodingWorkbenchDraft: (
    windowId: string,
    update: CodingWorkbenchDraftUpdate,
  ) => ChatDraft;
  readonly createChat: (
    projectPath: string,
    title: string,
    selectedModel: string,
    opts?: StoreCreateChatOptions,
  ) => Chat;
  readonly updateChat: (id: string, patch: UpdateChatPatch, options?: UpdateChatOptions) => Chat;
  readonly invalidateJiraPod: (
    podId: string,
    authenticationGeneration: number | null,
    correlationId?: string,
  ) => readonly { readonly previous: Chat; readonly current: Chat }[];
  readonly invalidateGitHubPod: (
    podId: string,
    correlationId?: string,
  ) => readonly { readonly previous: Chat; readonly current: Chat }[];
  /**
   * Atomic git-change scope mutation: the callback receives the CURRENT list, read inside the same
   * transaction as the write. The only safe way to append or replace an entry across an await
   * (#3384 review), because the column carries no etag for a compare-and-swap.
   */
  readonly mutateGitChangeScopes: (
    id: string,
    mutate: (current: readonly ChatGitChangeScope[]) => readonly ChatGitChangeScope[],
  ) => Chat;
  readonly deleteChat: (id: string) => void;

  readonly listMessages: (chatId: string, limit?: number) => readonly ChatMessage[];
  /** One page, oldest row first; undefined when `beforeId` names no row of this chat. */
  readonly listMessagePage: (
    chatId: string,
    limit: number,
    beforeId?: string,
  ) => ChatMessagePage | undefined;
  /** The questions before a row that record an answer of theirs as cut, oldest first. */
  readonly listCutQuestions: (chatId: string, beforeId: string) => readonly CutQuestion[];
  readonly listMessagesPrefix: (chatId: string, limit: number) => readonly ChatMessage[];
  readonly listGatewayMessages: (
    chatId: string,
    currentUserMessageId: string,
    limit: number,
  ) => readonly ChatMessage[];
  /** Visits eligible whole turns newest first, holding only a database page at a time. */
  readonly visitGatewayMessageUnits: (
    chatId: string,
    currentUserMessageId: string,
    visit: GatewayHistoryVisitor,
  ) => void;
  /** Indexed preselection never admits a turn that the canonical history visitor would exclude. */
  readonly searchGatewayMessageUnits: (
    chatId: string,
    terms: readonly GatewayHistorySearchTerm[],
    visit: GatewayHistoryVisitor,
  ) => GatewayHistorySearchResult;
  /** How often the person's messages state a word, as counts only (memory recall, #4841). */
  readonly messageWordCounts: () => MessageWordCounts;
  readonly chatHistoryRevision: (chatId: string) => number;
  readonly readChatContinuityCheckpoint: (chatId: string) => ChatContinuityCheckpoint | undefined;
  /** Compare and swap inside the private database; undefined expects no existing checkpoint. */
  readonly writeChatContinuityCheckpoint: (
    chatId: string,
    record: ContextCompactionRecord,
    expectedGeneration: number | undefined,
  ) => boolean;
  readonly countMessages: (chatId: string) => number;
  readonly findMessageById: (id: string) => ChatMessage | undefined;
  /** Server-private: the images a user turn gave the model. Never part of a message projection. */
  readonly recordTurnImages: (
    messageId: string,
    images: readonly ChatTurnImage[],
    correlationId?: string,
  ) => void;
  readonly readTurnImages: (messageId: string) => readonly ChatTurnImage[];
  readonly precedingUserForChatResponse: (
    chatId: string,
    assistantId: string,
    originalTimestamp: number,
  ) => string | undefined;
  readonly updateChatToolTranscript: (
    messageId: string,
    update: ChatToolTranscriptUpdate,
    correlationId: string,
  ) => void;
  /** Body-free stored size of a pending turn's tool transcript, for the admission of a call. */
  readonly chatToolTranscriptSize: (messageId: string) => {
    readonly chatId: string;
    readonly bytes: number;
  };
  readonly createMessage: (msg: NewChatMessage, source?: "live-turn") => ChatMessage;
  readonly createMessages: (messages: readonly NewChatMessage[]) => readonly ChatMessage[];
  readonly createTurnAssistant: (
    userMessageId: string,
    assistantMessage: NewChatMessage,
  ) => ChatMessage;
  readonly inspectChatTurn: (
    chatId: string,
    clientTurnId: string,
    userContent: string,
  ) => ChatTurnInspection;
  readonly admitChatTurn: (
    clientTurnId: string,
    userMessage: NewChatMessage,
    options?: {
      readonly identityContent: string;
      readonly draftSubmission?: ChatDraftSubmission | undefined;
    },
  ) => ChatTurnAdmission;
  readonly completeChatTurn: (
    chatId: string,
    clientTurnId: string,
    userContent: string,
    assistantMessageId: string,
  ) => ChatTurnCompletion;
  /** Settles the admitted turn and stores the text the stream published, in one transaction. */
  readonly retainInterruptedChatAnswer: (answer: InterruptedChatAnswer) => ChatMessage | undefined;
  readonly failChatTurn: (
    chatId: string,
    clientTurnId: string,
    terminalState?: Extract<ChatTurnState, "failed" | "cancelled">,
  ) => void;
  readonly discardLegacyTurnUserMessage: (
    chatId: string,
    id: string,
    restoreUpdatedAtMs: number,
    expectedTouchedUpdatedAtMs: number | undefined,
  ) => void;
  readonly updateMessage: (id: string, patch: UpdateChatMessagePatch) => ChatMessage;
  readonly attachGroundedAnswer: (
    id: string,
    answer: GroundedAnswer,
    previewCitations?: readonly StoredPdfCitationPreviewCitation[],
  ) => ChatMessage;
  readonly findGroundedPreviewCitations: (
    id: string,
  ) => readonly StoredPdfCitationPreviewCitation[] | undefined;
  readonly createAssistantResponseVersion: (
    id: string,
    content: string,
    timestamp: number,
  ) => ChatMessage;

  readonly readMemoryAutonomyPolicy: () => MemoryAutonomyPolicyRecord | undefined;
  readonly readMemoryPersonSetting: () => MemoryPersonSettingRecord | undefined;
  readonly writeMemoryPersonSetting: (enabled: boolean) => void;
  readonly updateMemoryAutonomyPolicy: (
    mode: CodingWorkbenchMode,
    expectedRevision: number,
  ) => MemoryAutonomyPolicyRecord | undefined;

  readonly readGitHubIssueReaderAuthorization: (
    repositoryId: string,
  ) => GitHubIssueReaderAuthorizationRecord | undefined;
  readonly updateGitHubIssueReaderAuthorization: (
    repositoryId: string,
    authorized: boolean,
    expectedRevision: number,
  ) => GitHubIssueReaderAuthorizationRecord | undefined;
  readonly readWindowsRunChoice: (repositoryId: string) => WindowsRunChoiceRecord | undefined;
  readonly readWindowsRunChoiceForRegisteredProject: (
    projectPath: string,
    repositoryId?: string,
  ) => WindowsRunChoiceRecord | undefined;
  readonly updateWindowsRunChoice: (
    update: WindowsRunChoiceUpdate,
  ) => WindowsRunChoiceRecord | undefined;

  // Canonical workspace-trust persistence (issue #2521, ADR-0147 D3/D8). The store persists opaque,
  // content-free rows; all trust semantics (derivation, validation, projection) live above the port.
  readonly readWorkspaceTrustRecord: (rootRef: string) => WorkspaceTrustRecordRow | undefined;
  readonly writeWorkspaceTrustRecord: (row: WorkspaceTrustRecordRowInput) => void;
  readonly pruneWorkspaceTrustRecords: (max: number) => void;

  // M11 multi-root workspace manifests (issue #2524, ADR-0147 D1/D8). The projects table remains
  // the root registry; these methods persist ordered membership and atomically invalidate trust.
  readonly listWorkspaceManifestRecords: () => readonly WorkspaceManifestRecordRow[];
  readonly readWorkspaceManifestRecord: (
    workspaceId: string,
  ) => WorkspaceManifestRecordRow | undefined;
  readonly findWorkspaceManifestRecordByRoot: (
    rootRef: string,
  ) => WorkspaceManifestRecordRow | undefined;
  readonly findWorkspaceManifestRecordByProject: (
    projectPath: string,
  ) => WorkspaceManifestRecordRow | undefined;
  readonly replaceWorkspaceManifest: (
    input: WorkspaceManifestMutationInput,
    correlationId?: string,
  ) => boolean;

  readonly close: () => void;
}

// A persisted workspace-trust row. `recordJson` is the authoritative, contract-validated
// WorkspaceTrustRecord payload; `trust`/`revision` are denormalized for monotonic revision reads and
// deterministic bounded pruning. All fields are content-free (opaque reference, closed enum,
// revision, digest-bearing JSON — never paths or manifest bytes).
export interface WorkspaceTrustRecordRow {
  readonly rootRef: string;
  readonly revision: number;
  readonly trust: string;
  readonly recordJson: string;
  readonly updatedAt: number;
}

export interface WorkspaceTrustRecordRowInput {
  readonly rootRef: string;
  readonly revision: number;
  readonly trust: "trusted" | "restricted";
  readonly recordJson: string;
}

export interface WorkspaceManifestRecordRow {
  readonly workspaceId: string;
  readonly schemaVersion: number;
  readonly manifestRef: string;
  readonly revision: number;
  readonly manifestDigest: string;
  readonly recordJson: string;
  readonly updatedAt: number;
  readonly rootProjects: readonly WorkspaceManifestRootProject[];
}

export interface WorkspaceManifestMutationInput {
  readonly manifest: WorkspaceManifest;
  readonly expectedRevision: number;
  readonly absorbedWorkspaceIds: readonly string[];
  readonly rootProjects: readonly WorkspaceManifestRootProject[];
  /**
   * Projects whose root leaves the workspace in this mutation. Each is restored to a standalone
   * single-root workspace inside the same transaction, which is the inverse of
   * `absorbedWorkspaceIds` and what makes membership changes reversible (#2620).
   */
  readonly releasedProjectPaths: readonly string[];
  /**
   * Reports a released project whose standalone workspace could not be re-created. The restore is
   * deliberately best-effort so a root that is already gone stays removable, but the reason must
   * still reach the caller rather than dying inside the transaction (#2620).
   */
  readonly onReleasedRestoreFailure?: ((projectPath: string, error: unknown) => void) | undefined;
}

export interface WorkspaceManifestRootProject {
  readonly rootRef: string;
  readonly projectPath: string;
  /** Server-private, path-free filesystem object identity. Missing/NULL denies durable authority. */
  readonly objectIdentityDigest?: string | null;
}

export interface UpdateChatOptions {
  readonly correlationId?: string | undefined;
  /** Trusted, freshly resolved target; never copied from the PATCH body. */
  readonly verifiedJiraPod?: {
    readonly podId: string;
    readonly authenticationGeneration: number;
  };
  readonly verifiedGitHubPodId?: string;
  readonly maxConnectedSources?: number;
  readonly maxLocalKnowledgeSources?: number;
}

// Factory options shared by the in-memory test factory and the node adapter so timestamps and
// redaction are deterministic in tests.
export interface UiStoreFactoryOptions {
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly redactString?: (input: string) => string;
  readonly redactContentString?: (input: string) => string;
}
