import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import dynamic from "next/dynamic";
import { clientOnlyComponent } from "@/lib/client-only-component";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { disposeEditorModelRegistryRoot } from "@oscharko-dev/keiko-editor";
import type { WorkspaceManifest } from "@oscharko-dev/keiko-contracts";
import type { ClientBindingReferenceShape } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import { updateChat } from "@/lib/api";
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import { correlationIdOf } from "@/lib/client-error-summary";
import { newClientCorrelationId } from "@/lib/http";
import { startFilesNavigationEvidence } from "@/lib/files-navigation-evidence";
import { clientErrorEvidence } from "@/lib/client-error-evidence";

import { CodingTaskHandoffProvider, type StartCodingTask } from "../codingTaskHandoff";
import { reportClientDiagnostic, reportFilesScopeDecision } from "@/lib/client-diagnostics";
import type { Chat, ChatMessage, ProjectWithAvailability } from "@/lib/types";
import {
  chatCreationModelChoiceOf,
  type ChatCreationModelChoice,
} from "../hooks/chatCreationModelChoice";

import { ChatSessionProvider } from "../context/ChatSessionContext";
import { ErrorNoticeFromError } from "../ErrorNotice";
import { Icons } from "../Icons";
import {
  usePublishChatWindowRuntime,
  type ChatWindowRuntimeTarget,
} from "../windows/chatWindowActivity";
import {
  chatListCorrelationId,
  sharedFetchChatsWithEvidence,
  useChatSession,
  type ChatListLoad,
  type ChatSessionApi,
} from "../hooks/useChatSession";
import { useWorkspaceManifest } from "../hooks/useWorkspaceManifest";
import { codingTaskHandoffCfg } from "../hooks/codingWorkbenchSlots";
import {
  CHAT_ID_FINGERPRINT_CFG_KEY,
  persistedReferenceEvidence,
} from "../hooks/workspace-persistence";
import {
  type ChatChoiceDecision,
  type ChatReferenceMissing,
  type ChatReferenceRestoration,
  type RedactedChatChoice,
  chatReferenceFingerprint,
  useChatChoiceDecision,
  useChatReferenceFingerprint,
  useChatReferenceRebind,
  useRedactedChatChoice,
} from "./chatReferenceFingerprint";
import styles from "./ChatChoiceNotice.module.css";
import { NATIVE_FIELDSET_RESET_STYLE } from "../native-element-styles";
import type { WindowRenderContext } from "../windows/WindowsRegistry";
import { effectiveScopes } from "../hooks/workspaceActions";
import { isManagedTaskWorktreePath } from "../windows/managedTaskWorktreePath";
import { CHAT_TITLE_IS_DEFAULT_CFG_KEY } from "../windows/connectionUtils";
import type { EditorWidgetProps, EditorWidgetWorkspacePatch } from "./cards/EditorWidget";
import { ManagedTaskWorkspaceUnavailable } from "./cards/ManagedTaskWorkspaceUnavailable";
import { MultiRootFilesWidget } from "./cards/MultiRootFilesWidget";
import { normalizeEditorFile } from "./cards/editorPaneGeometry";
import { gitObjectId } from "./gitObjectId";
import { isManagedTaskWorkspaceRoot, managedTaskWorkspaceAccess } from "./ManagedTaskWorkspaceGate";
import { MultiRootEditorHost } from "./MultiRootEditorHost";
import { useEditorAgentTranslate, type EditorAgentMessageKey } from "./cards/editor-agent-i18n";
import { createWindowChunkFallback } from "./WindowChunkFallback";
import { Button } from "./shared/Button";
import { InlineMessage } from "./shared/InlineMessage";
import { StagePlaceholder } from "./StagePlaceholder";

const ErrorIcon = Icons.error;

// Named for the same reason as the outer window chunk: `ChatWindow` is its own lazy chunk behind
// the session bind, and an anonymous "Loading…" here would let a journey read "both named
// placeholders are gone" as "the composer has mounted" while this chunk is still in flight — the
// original flake, one hop later. Each lazy chunk names its own stage on the diagnostic sink.
// Exported so the wiring itself is pinned: the test renders exactly the fallback each lazy chunk is
// given here and asserts the stage it reports.
export const HOST_CHUNK_FALLBACKS = {
  chatWindow: createWindowChunkFallback("chat window chunk"), // i18n-exempt: diagnostic stage id, never rendered
  editorWidget: createWindowChunkFallback("editor widget chunk"), // i18n-exempt: diagnostic stage id, never rendered
  filesWidget: createWindowChunkFallback("files widget chunk"), // i18n-exempt: diagnostic stage id, never rendered
} as const;
const ChatWindow = dynamic(() => import("../ChatWindow").then((mod) => mod.ChatWindow), {
  ssr: false,
  loading: HOST_CHUNK_FALLBACKS.chatWindow,
});
// Without Suspense, like every chunk on the editor open path (D12 B4, #4673).
const EditorWidget = clientOnlyComponent<EditorWidgetProps>(
  () => import("./cards/EditorWidget").then((mod) => mod.EditorWidget),
  { loading: HOST_CHUNK_FALLBACKS.editorWidget },
);
const FilesWidget = dynamic(() => import("./cards/FilesWidget").then((mod) => mod.FilesWidget), {
  ssr: false,
  loading: HOST_CHUNK_FALLBACKS.filesWidget,
});
function str(cfg: Record<string, unknown>, key: string): string | undefined {
  const value = cfg[key];
  return typeof value === "string" ? value : undefined;
}

function bool(cfg: Record<string, unknown>, key: string): boolean | undefined {
  const value = cfg[key];
  return typeof value === "boolean" ? value : undefined;
}

function num(cfg: Record<string, unknown>, key: string): number | undefined {
  const value = cfg[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArray(cfg: Record<string, unknown>, key: string): readonly string[] | undefined {
  const raw = cfg[key];
  if (!Array.isArray(raw)) return undefined;
  const values = raw
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim());
  return values.length > 0 ? values : undefined;
}

type ChatCreationNoticeKey = Extract<
  EditorAgentMessageKey,
  "chat.creation.openFailed" | "chat.creation.titleSaveFailed"
>;

interface ChatCreationOwner {
  readonly kind: "window";
  readonly id: string;
  readonly requestId?: string | undefined;
  readonly modelChoice?: ChatCreationModelChoice | undefined;
}

interface ChatCreationCoordinator {
  readonly release: (owner: ChatCreationOwner) => void;
  readonly request: (
    owner: ChatCreationOwner,
    project?: ProjectWithAvailability,
    title?: string,
    isOwnerCurrent?: () => boolean,
  ) => Promise<ChatCreationResult>;
}

interface ChatCreationResult {
  readonly chat: Chat | undefined;
  readonly titleSaveFailed: boolean;
}

interface ActiveChatCreation {
  readonly correlationId: string;
  desiredTitle: string | undefined;
  isOwnerCurrent: () => boolean;
  readonly projectPath: string | null;
  readonly promise: Promise<Chat | undefined>;
  reconciliation: Promise<ChatCreationResult> | null;
  titleRevision: number;
}

function chatCreationOwnerKey(owner: ChatCreationOwner): string {
  return `${owner.kind}\u0000${owner.id}`;
}

const CHAT_CREATION_REQUEST_DIAGNOSTIC = "Chat creation request failed.";
const CHAT_TITLE_UPDATE_DIAGNOSTIC = "Chat title update failed.";
const CHAT_PROJECT_LOOKUP_DIAGNOSTIC = "Chat project lookup failed.";
const CHAT_TARGET_MISSING_DIAGNOSTIC = "[keiko] chat window restore target not found";
const CHAT_BINDING_RESOLVED_DIAGNOSTIC = "[keiko] chat window binding resolved";
const CHAT_PROJECT_OPEN_EXHAUSTED_DIAGNOSTIC = "[keiko] chat window project open exhausted";

class ChatCreationRequestFailure extends Error {
  public constructor(readonly correlationId: string) {
    super(CHAT_CREATION_REQUEST_DIAGNOSTIC);
  }
}

function correlatedDiagnostic(message: string, correlationId: string): Error {
  return new Error(`${message} Correlation ID: ${correlationId}`);
}

export function normalizedChatTitle(title: string | undefined): string | undefined {
  const normalized = title?.trim();
  return normalized === undefined || normalized.length === 0 ? undefined : normalized;
}

type ChatCreationReconciliationStep =
  | { readonly kind: "retry"; readonly chat: Chat }
  | { readonly kind: "settled"; readonly result: ChatCreationResult };

async function reconcileChatTitleRevision(
  active: ActiveChatCreation,
  chat: Chat,
  replaceChat: ChatSessionApi["replaceChat"],
  isCurrent: () => boolean,
): Promise<ChatCreationReconciliationStep> {
  const revision = active.titleRevision;
  const title = active.desiredTitle;
  if (title === undefined || chat.title === title) {
    return { kind: "settled", result: { chat, titleSaveFailed: false } };
  }
  try {
    const response = await updateChat(chat.id, { title });
    if (!isCurrent()) {
      return { kind: "settled", result: { chat: undefined, titleSaveFailed: false } };
    }
    if (revision !== active.titleRevision) return { kind: "retry", chat: response.chat };
    replaceChat(response.chat);
    return { kind: "settled", result: { chat: response.chat, titleSaveFailed: false } };
  } catch {
    window.reportError(correlatedDiagnostic(CHAT_TITLE_UPDATE_DIAGNOSTIC, active.correlationId));
    if (revision !== active.titleRevision) return { kind: "retry", chat };
    const result = isCurrent()
      ? { chat, titleSaveFailed: true }
      : { chat: undefined, titleSaveFailed: false };
    return { kind: "settled", result };
  }
}

async function reconcileActiveChatCreation(
  active: ActiveChatCreation,
  replaceChat: ChatSessionApi["replaceChat"],
  isCurrent: () => boolean,
): Promise<ChatCreationResult> {
  let chat: Chat | undefined;
  try {
    chat = await active.promise;
  } catch {
    throw new ChatCreationRequestFailure(active.correlationId);
  }
  if (chat === undefined || !isCurrent()) return { chat: undefined, titleSaveFailed: false };
  while (isCurrent()) {
    const step = await reconcileChatTitleRevision(active, chat, replaceChat, isCurrent);
    if (step.kind === "settled") return step.result;
    chat = step.chat;
  }
  return { chat: undefined, titleSaveFailed: false };
}

function activeCreationResult(
  active: ActiveChatCreation,
  replaceChat: ChatSessionApi["replaceChat"],
): Promise<ChatCreationResult> {
  if (active.reconciliation !== null) return active.reconciliation;
  const reconciliation = reconcileActiveChatCreation(active, replaceChat, (): boolean =>
    active.isOwnerCurrent(),
  );
  const tracked = reconciliation.finally((): void => {
    if (active.reconciliation === tracked) active.reconciliation = null;
  });
  active.reconciliation = tracked;
  return tracked;
}

function releaseSettledCreation(
  activeByOwner: Map<string, ActiveChatCreation>,
  ownerKey: string,
  created: ActiveChatCreation,
  result: Promise<ChatCreationResult>,
): void {
  const releaseIfCurrent = (): void => {
    if (activeByOwner.get(ownerKey) === created) activeByOwner.delete(ownerKey);
  };
  void result.then(releaseIfCurrent, releaseIfCurrent);
}

function requestOwnedChatCreation(
  openNewChat: ChatSessionApi["openNewChat"],
  owner: ChatCreationOwner,
  project: ProjectWithAvailability | undefined,
  title: string | undefined,
): Promise<Chat | undefined> {
  if (owner.modelChoice !== undefined) {
    return openNewChat(project, title, owner.requestId, owner.modelChoice);
  }
  return owner.requestId === undefined
    ? openNewChat(project, title)
    : openNewChat(project, title, owner.requestId);
}

export function useChatCreationCoordinator(
  openNewChat: ChatSessionApi["openNewChat"],
  replaceChat: ChatSessionApi["replaceChat"],
): ChatCreationCoordinator {
  const activeByOwnerRef = useRef(new Map<string, ActiveChatCreation>());
  const request = useCallback<ChatCreationCoordinator["request"]>(
    (owner, project, title, isOwnerCurrent = (): boolean => true): Promise<ChatCreationResult> => {
      const projectPath = project?.path ?? null;
      const ownerKey = chatCreationOwnerKey(owner);
      let active = activeByOwnerRef.current.get(ownerKey);
      if (active === undefined) {
        const promise = requestOwnedChatCreation(openNewChat, owner, project, title);
        const created: ActiveChatCreation = {
          correlationId: newClientCorrelationId(),
          desiredTitle: normalizedChatTitle(title),
          isOwnerCurrent,
          projectPath,
          promise,
          reconciliation: null,
          titleRevision: 0,
        };
        activeByOwnerRef.current.set(ownerKey, created);
        const result = activeCreationResult(created, replaceChat);
        releaseSettledCreation(activeByOwnerRef.current, ownerKey, created, result);
        return result;
      } else {
        active.isOwnerCurrent = isOwnerCurrent;
        active.desiredTitle = normalizedChatTitle(title);
        active.titleRevision += 1;
      }
      return activeCreationResult(active, replaceChat);
    },
    [openNewChat, replaceChat],
  );
  const release = useCallback<ChatCreationCoordinator["release"]>((owner): void => {
    const ownerKey = chatCreationOwnerKey(owner);
    activeByOwnerRef.current.delete(ownerKey);
  }, []);
  return useMemo((): ChatCreationCoordinator => ({ release, request }), [release, request]);
}

interface ChatCreationControlArgs {
  readonly activeProject: ProjectWithAvailability | undefined;
  readonly chatId: string | undefined;
  readonly coordinator: ChatCreationCoordinator;
  readonly loading: boolean;
  readonly newChatRequestId: string | undefined;
  readonly creationRequestId: string;
  readonly modelChoice: ChatCreationModelChoice | undefined;
  readonly retryRevision: number;
  readonly title: string | undefined;
  readonly updateCfg: WindowRenderContext["updateCfg"];
}

interface ChatCreationControl {
  readonly errorKey: ChatCreationNoticeKey | null;
  readonly pending: boolean;
}

function chatCreationFailed(creating: ChatCreationControl): boolean {
  return creating.pending && creating.errorKey === "chat.creation.openFailed";
}

interface ChatCreationError {
  readonly chatId: string | undefined;
  readonly messageKey: ChatCreationNoticeKey;
  readonly requestId: string;
}

interface ChatCreationRequestExecution {
  readonly activeProject: ProjectWithAvailability | undefined;
  readonly coordinator: ChatCreationCoordinator;
  readonly isCurrent: () => boolean;
  readonly owner: ChatCreationOwner;
  readonly requestKey: string;
  readonly setError: (error: ChatCreationError | null) => void;
  readonly title: string | undefined;
  readonly updateCfg: WindowRenderContext["updateCfg"];
}

interface ChatCreationAttemptState {
  active: {
    readonly coordinator: ChatCreationCoordinator;
    readonly owner: ChatCreationOwner;
  } | null;
  attemptedRequestKey: string | undefined;
  latestAttempt: number;
  sequence: number;
}

function initialChatCreationAttemptState(): ChatCreationAttemptState {
  return { active: null, attemptedRequestKey: undefined, latestAttempt: 0, sequence: 0 };
}

interface ChatCreationAttemptExecution extends Omit<
  ChatCreationRequestExecution,
  "isCurrent" | "owner" | "requestKey"
> {
  readonly creationRequestId: string;
  readonly modelChoice: ChatCreationModelChoice | undefined;
  readonly isCurrent: (attempt: number) => boolean;
  readonly loading: boolean;
  readonly requestKey: string | undefined;
  readonly retryRevision: number;
  readonly state: ChatCreationAttemptState;
}

function invalidateChatCreationAttempt(state: ChatCreationAttemptState): void {
  state.sequence += 1;
  state.latestAttempt = state.sequence;
  state.attemptedRequestKey = undefined;
  state.active?.coordinator.release(state.active.owner);
  state.active = null;
}

function executeChatCreationAttempt(execution: ChatCreationAttemptExecution): void {
  const { requestKey, state } = execution;
  if (requestKey === undefined) {
    invalidateChatCreationAttempt(state);
    return;
  }
  const attemptKey = `${requestKey}\u0000${String(execution.retryRevision)}`;
  if (execution.loading || state.attemptedRequestKey === attemptKey) return;
  const attempt = state.sequence + 1;
  // Request identity and project own the operation; the attempt guards its render generation.
  const owner = {
    kind: "window",
    id: requestKey,
    requestId: execution.creationRequestId,
    modelChoice: execution.modelChoice,
  } as const;
  state.sequence = attempt;
  state.latestAttempt = attempt;
  state.attemptedRequestKey = attemptKey;
  state.active = { coordinator: execution.coordinator, owner };
  execution.setError(null);
  void executeChatCreationRequest({
    activeProject: execution.activeProject,
    coordinator: execution.coordinator,
    isCurrent: (): boolean => execution.isCurrent(attempt),
    owner,
    requestKey,
    setError: execution.setError,
    title: execution.title,
    updateCfg: execution.updateCfg,
  });
}

function useChatCreationLifetime(stateRef: { readonly current: ChatCreationAttemptState }): {
  readonly current: boolean;
} {
  const mountedRef = useRef(true);
  const disposalRef = useRef<number | null>(null);
  useEffect((): (() => void) => {
    const state = stateRef.current;
    mountedRef.current = true;
    if (disposalRef.current !== null) window.clearTimeout(disposalRef.current);
    disposalRef.current = null;
    return (): void => {
      mountedRef.current = false;
      disposalRef.current = window.setTimeout((): void => {
        invalidateChatCreationAttempt(state);
        disposalRef.current = null;
      }, 0);
    };
  }, [stateRef]);
  return mountedRef;
}

function useIdentityRevision(identity: object, retryFailedCreation: boolean): number {
  const stateRef = useRef({ identity, revision: 0 });
  if (stateRef.current.identity !== identity) {
    // Catalog refreshes replace callbacks while a slow creation is still pending. Only a
    // settled failure may start a new attempt; callback identity is not a new user request.
    const revision = stateRef.current.revision + (retryFailedCreation ? 1 : 0);
    stateRef.current = { identity, revision };
  }
  return stateRef.current.revision;
}

function applyChatCreationResult(
  execution: ChatCreationRequestExecution,
  result: ChatCreationResult,
): void {
  if (result.chat === undefined) {
    execution.setError({
      chatId: undefined,
      messageKey: "chat.creation.openFailed",
      requestId: execution.requestKey,
    });
    return;
  }
  if (result.titleSaveFailed) {
    execution.setError({
      chatId: result.chat.id,
      messageKey: "chat.creation.titleSaveFailed",
      requestId: execution.requestKey,
    });
  }
  execution.updateCfg({
    chatId: result.chat.id,
    projectPath: result.chat.projectPath,
    title: result.chat.title,
    newChatRequestId: undefined,
    ...(execution.owner.modelChoice === undefined
      ? {}
      : { newChatModelSelection: undefined, newChatModelId: undefined }),
  });
}

export function executeChatCreationRequest(execution: ChatCreationRequestExecution): Promise<void> {
  return execution.coordinator
    .request(execution.owner, execution.activeProject, execution.title, execution.isCurrent)
    .then(
      (result): void => {
        if (execution.isCurrent()) applyChatCreationResult(execution, result);
      },
      (error_): void => {
        const correlationId =
          error_ instanceof ChatCreationRequestFailure
            ? error_.correlationId
            : newClientCorrelationId();
        window.reportError(correlatedDiagnostic(CHAT_CREATION_REQUEST_DIAGNOSTIC, correlationId));
        if (!execution.isCurrent()) return;
        execution.setError({
          chatId: undefined,
          messageKey: "chat.creation.openFailed",
          requestId: execution.requestKey,
        });
      },
    );
}

function visibleChatCreationError(
  error: ChatCreationError | null,
  chatId: string | undefined,
  requestKey: string | undefined,
): ChatCreationNoticeKey | null {
  if (error === null || error.chatId !== chatId) return null;
  if (chatId === undefined && error.requestId !== requestKey) return null;
  return error.messageKey;
}

function useChatCreationControl(args: ChatCreationControlArgs): ChatCreationControl {
  const { activeProject, chatId, coordinator, loading, newChatRequestId, title, updateCfg } = args;
  const { creationRequestId, modelChoice, retryRevision } = args;
  const [error, setError] = useState<ChatCreationError | null>(null);
  const pending = chatId === undefined;
  const retryFailedCreation = error?.messageKey === "chat.creation.openFailed";
  const coordinatorRevision = useIdentityRevision(coordinator, retryFailedCreation);
  const requestId = pending
    ? (newChatRequestId ?? `initial-unbound-chat-${String(coordinatorRevision)}`)
    : undefined;
  const projectPath = activeProject?.path ?? null;
  const requestKey = requestId === undefined ? undefined : `${requestId}\u0000${projectPath ?? ""}`;
  const attemptStateRef = useRef(initialChatCreationAttemptState());
  const currentRequestKeyRef = useRef(requestKey);
  currentRequestKeyRef.current = requestKey;
  const mountedRef = useChatCreationLifetime(attemptStateRef);

  useEffect((): void => {
    executeChatCreationAttempt({
      activeProject,
      coordinator,
      creationRequestId,
      modelChoice,
      isCurrent: (attempt): boolean =>
        mountedRef.current &&
        currentRequestKeyRef.current === requestKey &&
        attemptStateRef.current.latestAttempt === attempt,
      loading,
      requestKey,
      retryRevision,
      setError,
      state: attemptStateRef.current,
      title,
      updateCfg,
    });
  }, [
    activeProject,
    coordinator,
    creationRequestId,
    modelChoice,
    loading,
    mountedRef,
    requestKey,
    retryRevision,
    title,
    updateCfg,
  ]);
  return { errorKey: visibleChatCreationError(error, chatId, requestKey), pending };
}

interface BoundChatRouting {
  readonly activeTarget: Chat | undefined;
  readonly lookupFailed: boolean;
  readonly resolvingLegacyProject: boolean;
  readonly switchingProject: boolean;
  readonly targetMissing: boolean;
  // The chat list loads a legacy binding's scan read before it judged the chat missing.
  readonly legacyScanCorrelationIds: readonly string[] | undefined;
  // How many times the window opened the chat's project; more than one when an attempt was
  // overtaken and repeated (#4123).
  readonly projectOpenAttemptCount: number;
  // Every bounded attempt was overtaken: the window stopped waiting for its project (#4126 review).
  readonly projectOpenExhausted: boolean;
}

// A missing verdict keeps the correlation id of every list the scan read: each of those answers
// decided it (#3557 review).
type ChatProjectLookup =
  | { readonly kind: "found"; readonly path: string }
  | { readonly kind: "missing"; readonly scanCorrelationIds: readonly string[] }
  | { readonly kind: "failed" };

// A list that cannot be read is reported under the id its load was sent with, so the failure joins
// that load's own timeline (#3557 review).
async function readProjectChats(
  project: ProjectWithAvailability,
): Promise<ChatListLoad | undefined> {
  try {
    return await sharedFetchChatsWithEvidence(project.path);
  } catch (error) {
    window.reportError(
      correlatedDiagnostic(
        CHAT_PROJECT_LOOKUP_DIAGNOSTIC,
        correlationIdOf(error) ?? newClientCorrelationId(),
      ),
    );
    return undefined;
  }
}

async function findChatProjectPath(
  chatId: string,
  projects: readonly ProjectWithAvailability[],
): Promise<ChatProjectLookup> {
  const loads = await Promise.all(projects.map(readProjectChats));
  const answered = loads.filter((load): load is ChatListLoad => load !== undefined);
  const found = answered
    .flatMap((load): readonly Chat[] => load.chats)
    .find((chat): boolean => chat.id === chatId && chat.status !== "closed");
  if (found !== undefined) return { kind: "found", path: found.projectPath };
  if (answered.length < loads.length) return { kind: "failed" };
  return { kind: "missing", scanCorrelationIds: answered.map((load) => load.correlationId) };
}

interface LegacyChatProjectPathArgs {
  readonly chatId: string | undefined;
  readonly chats: readonly Chat[];
  readonly configuredProjectPath: string | undefined;
  readonly error: string | undefined;
  readonly loading: boolean;
  readonly persistProjectPath: boolean;
  readonly projects: readonly ProjectWithAvailability[];
  readonly updateCfg: WindowRenderContext["updateCfg"];
}

interface LegacyChatLookupEffectArgs {
  readonly chatId: string | undefined;
  readonly configuredProjectPath: string | undefined;
  readonly error: string | undefined;
  readonly loading: boolean;
  readonly local: Chat | undefined;
  readonly lookup: ChatProjectLookup | undefined;
  readonly persistProjectPath: boolean;
  readonly projects: readonly ProjectWithAvailability[];
  readonly setLookup: (chatId: string, result: ChatProjectLookup) => void;
  readonly updateCfg: WindowRenderContext["updateCfg"];
}

function synchronizeLocalChatProjectLookup(args: LegacyChatLookupEffectArgs): boolean {
  if (args.local === undefined || args.chatId === undefined) return false;
  if (args.lookup?.kind === "found" && args.lookup.path === args.local.projectPath) return true;
  args.setLookup(args.chatId, { kind: "found", path: args.local.projectPath });
  if (args.persistProjectPath) args.updateCfg({ projectPath: args.local.projectPath });
  return true;
}

function startRemoteChatProjectLookup(
  args: LegacyChatLookupEffectArgs & { readonly chatId: string },
): (() => void) | undefined {
  if (args.lookup !== undefined) return undefined;
  if (args.projects.length === 0) {
    args.setLookup(
      args.chatId,
      args.error === undefined ? { kind: "missing", scanCorrelationIds: [] } : { kind: "failed" },
    );
    return undefined;
  }
  let active = true;
  void findChatProjectPath(args.chatId, args.projects).then((result): void => {
    if (!active) return;
    args.setLookup(args.chatId, result);
    if (result.kind === "found" && args.persistProjectPath) {
      args.updateCfg({ projectPath: result.path });
    }
  });
  return (): void => {
    active = false;
  };
}

function startLegacyChatProjectLookup(args: LegacyChatLookupEffectArgs): (() => void) | undefined {
  if (args.chatId === undefined || args.configuredProjectPath !== undefined || args.loading) return;
  if (synchronizeLocalChatProjectLookup(args)) return undefined;
  return startRemoteChatProjectLookup({ ...args, chatId: args.chatId });
}

interface LegacyChatProjectPath {
  readonly failed: boolean;
  readonly path: string | undefined;
  readonly pending: boolean;
  readonly scanCorrelationIds: readonly string[] | undefined;
}

const LEGACY_SCAN_MAX_RETRY_DELAY_MS = 30_000;

// A scan that could not read every project decides nothing, so it runs again after a bounded
// backoff instead of leaving the window failed until it is remounted (#3557 review).
function useRetryFailedChatProjectLookup(
  chatId: string | undefined,
  lookup: ChatProjectLookup | undefined,
  forget: (chatId: string) => void,
): void {
  const [attempt, setAttempt] = useState(0);
  const failed = lookup?.kind === "failed";
  useEffect((): (() => void) | undefined => {
    if (chatId === undefined || !failed) return undefined;
    const delayMs = Math.min(LEGACY_SCAN_MAX_RETRY_DELAY_MS, 1_000 * 2 ** attempt);
    const timer = setTimeout((): void => {
      setAttempt((previous) => previous + 1);
      forget(chatId);
    }, delayMs);
    return (): void => {
      clearTimeout(timer);
    };
  }, [attempt, chatId, failed, forget]);
}

function useChatProjectLookups(): {
  readonly lookups: ReadonlyMap<string, ChatProjectLookup>;
  readonly setLookup: (id: string, result: ChatProjectLookup) => void;
  readonly forgetLookup: (id: string) => void;
} {
  const [lookups, setLookups] = useState<ReadonlyMap<string, ChatProjectLookup>>(() => new Map());
  const setLookup = useCallback((id: string, result: ChatProjectLookup): void => {
    setLookups((current) => new Map(current).set(id, result));
  }, []);
  const forgetLookup = useCallback((id: string): void => {
    setLookups((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }, []);
  return { lookups, setLookup, forgetLookup };
}

function useLegacyChatProjectPath(args: LegacyChatProjectPathArgs): LegacyChatProjectPath {
  const { chatId, chats, configuredProjectPath, loading, persistProjectPath, projects, updateCfg } =
    args;
  const { lookups, setLookup, forgetLookup } = useChatProjectLookups();
  const local = chats.find((chat): boolean => chat.id === chatId && chat.status !== "closed");
  const lookup = chatId === undefined ? undefined : lookups.get(chatId);
  useRetryFailedChatProjectLookup(chatId, lookup, forgetLookup);
  useEffect(
    (): (() => void) | undefined =>
      startLegacyChatProjectLookup({
        chatId,
        configuredProjectPath,
        error: args.error,
        loading,
        local,
        lookup,
        persistProjectPath,
        projects,
        setLookup,
        updateCfg,
      }),
    [
      chatId,
      configuredProjectPath,
      args.error,
      loading,
      local,
      lookup,
      persistProjectPath,
      projects,
      setLookup,
      updateCfg,
    ],
  );
  const path =
    configuredProjectPath ??
    local?.projectPath ??
    (lookup?.kind === "found" ? lookup.path : undefined);
  return {
    failed: lookup?.kind === "failed",
    path,
    pending: chatId !== undefined && path === undefined && lookup === undefined,
    scanCorrelationIds: legacyScanCorrelationIds(configuredProjectPath, lookup),
  };
}

// Only a binding without a persisted project is judged by the scan; a configured project's own
// list decides every other binding.
function legacyScanCorrelationIds(
  configuredProjectPath: string | undefined,
  lookup: ChatProjectLookup | undefined,
): readonly string[] | undefined {
  if (configuredProjectPath !== undefined || lookup?.kind !== "missing") return undefined;
  return lookup.scanCorrelationIds;
}

function activeChatTarget(session: ChatSessionApi): Chat | undefined {
  return session.activeChat?.status === "closed" ? undefined : session.activeChat;
}

function boundChatTargetMissing(args: {
  readonly activeTargetId: string | undefined;
  readonly chatId: string | undefined;
  readonly legacyProjectPending: boolean;
  readonly lookupFailed: boolean;
  readonly liveTargetPresent: boolean;
  readonly loading: boolean;
  readonly switchingProject: boolean;
}): boolean {
  return (
    args.chatId !== undefined &&
    !args.loading &&
    !args.legacyProjectPending &&
    !args.lookupFailed &&
    args.activeTargetId !== args.chatId &&
    !args.switchingProject &&
    !args.liveTargetPresent
  );
}

function projectToOpen(
  projectPath: string | undefined,
  session: ChatSessionApi,
): ProjectWithAvailability | undefined {
  if (projectPath === undefined || session.activeProject?.path === projectPath) return undefined;
  return session.projects.find((project): boolean => project.path === projectPath);
}

// #4123: `openProject` gives way silently when another update makes a different project active
// while it loads. The window then still needs its project, so an attempt that settled without
// activating it is repeated, a bounded number of times, instead of waiting for it forever.
const PROJECT_OPEN_ATTEMPTS_MAX = 3;

interface ProjectRouting {
  readonly switching: boolean;
  readonly attemptCount: number;
  readonly exhausted: boolean;
}

interface ProjectOpenAttempts {
  path: string | undefined;
  count: number;
}

function countProjectOpenAttempt(attempts: ProjectOpenAttempts, path: string): number {
  if (attempts.path !== path) {
    attempts.path = path;
    attempts.count = 0;
  }
  attempts.count += 1;
  return attempts.count;
}

// Repeats an open that settled while the window's project is still not the active one, and gives
// up once the bounded attempts are spent; returns the epoch the open effect keys on.
function useOvertakenOpenRetry(args: {
  readonly settledPath: string | undefined;
  readonly clearSettled: () => void;
  readonly pendingPath: string | undefined;
  readonly targetPath: string | undefined;
  readonly failed: boolean;
  readonly attempts: { readonly current: ProjectOpenAttempts };
  readonly attemptedPath: { current: string | undefined };
  readonly exhaust: (path: string) => void;
}): number {
  const [retryEpoch, setRetryEpoch] = useState(0);
  const { settledPath, clearSettled, pendingPath, targetPath, failed, attempts } = args;
  const { attemptedPath, exhaust } = args;
  useEffect((): void => {
    if (settledPath === undefined || pendingPath !== undefined) return;
    clearSettled();
    if (targetPath !== settledPath || failed) return;
    if (attempts.current.count >= PROJECT_OPEN_ATTEMPTS_MAX) {
      exhaust(settledPath);
      return;
    }
    attemptedPath.current = undefined;
    setRetryEpoch((epoch) => epoch + 1);
  }, [
    attemptedPath,
    attempts,
    clearSettled,
    exhaust,
    failed,
    pendingPath,
    settledPath,
    targetPath,
  ]);
  return retryEpoch;
}

// The routing episode ends when the window no longer needs a project or its open failed: the next
// one starts with a fresh attempt budget, while retries of a live episode keep counting (#4126
// review).
function useRoutingEpisodeEnd(args: {
  readonly ended: boolean;
  readonly attempts: { current: ProjectOpenAttempts };
  readonly attemptedPath: { current: string | undefined };
  readonly clearExhausted: (path: undefined) => void;
}): void {
  const { ended, attempts, attemptedPath, clearExhausted } = args;
  useEffect((): void => {
    if (!ended) return;
    attemptedPath.current = undefined;
    attempts.current = { path: undefined, count: 0 };
    clearExhausted(undefined);
  }, [attemptedPath, attempts, clearExhausted, ended]);
}

// Opens the window's project once per attempt; a settle that a newer attempt or an unmount
// superseded changes nothing.
function useProjectOpen(args: {
  readonly targetProject: ProjectWithAvailability | undefined;
  readonly session: ChatSessionApi;
  readonly retryEpoch: number;
  readonly attempts: { readonly current: ProjectOpenAttempts };
  readonly attemptedPath: { current: string | undefined };
  readonly setAttemptCount: (count: number) => void;
  readonly setPendingPath: (path: string | undefined) => void;
  readonly setSettledPath: (path: string | undefined) => void;
}): void {
  const { targetProject, session, retryEpoch, attempts, attemptedPath } = args;
  const { setAttemptCount, setPendingPath, setSettledPath } = args;
  const attemptGeneration = useRef(0);
  useEffect(
    () => (): void => {
      attemptGeneration.current += 1;
    },
    [],
  );
  useEffect((): void => {
    if (session.loading || session.error !== undefined || targetProject === undefined) return;
    if (attemptedPath.current === targetProject.path) return;
    const path = targetProject.path;
    attemptedPath.current = path;
    setAttemptCount(countProjectOpenAttempt(attempts.current, path));
    const generation = ++attemptGeneration.current;
    setPendingPath(path);
    const settle = (): void => {
      if (attemptGeneration.current !== generation) return;
      setPendingPath(undefined);
      setSettledPath(path);
    };
    void session.openProject(targetProject).then(settle, settle);
  }, [
    attemptedPath,
    attempts,
    retryEpoch,
    session,
    setAttemptCount,
    setPendingPath,
    setSettledPath,
    targetProject,
  ]);
}

function useProjectRouting(
  targetProject: ProjectWithAvailability | undefined,
  session: ChatSessionApi,
): ProjectRouting {
  const attemptedPath = useRef<string | undefined>(undefined);
  const attempts = useRef<ProjectOpenAttempts>({ path: undefined, count: 0 });
  const [pendingPath, setPendingPath] = useState<string | undefined>();
  const [settledPath, setSettledPath] = useState<string | undefined>();
  const [attemptCount, setAttemptCount] = useState(0);
  const [exhaustedPath, setExhaustedPath] = useState<string | undefined>();
  const clearSettled = useCallback((): void => setSettledPath(undefined), []);
  const retryEpoch = useOvertakenOpenRetry({
    settledPath,
    clearSettled,
    pendingPath,
    targetPath: targetProject?.path,
    failed: session.error !== undefined,
    attempts,
    attemptedPath,
    exhaust: setExhaustedPath,
  });
  useProjectOpen({
    targetProject,
    session,
    retryEpoch,
    attempts,
    attemptedPath,
    setAttemptCount,
    setPendingPath,
    setSettledPath,
  });
  useRoutingEpisodeEnd({
    ended:
      pendingPath === undefined && (targetProject === undefined || session.error !== undefined),
    attempts,
    attemptedPath,
    clearExhausted: setExhaustedPath,
  });
  return projectRoutingState({
    targetPath: targetProject?.path,
    failed: session.error !== undefined,
    pendingPath,
    exhaustedPath,
    attemptCount,
  });
}

// An exhausted window no longer switches: it waits for nothing and reports the closed outcome.
function projectRoutingState(args: {
  readonly targetPath: string | undefined;
  readonly failed: boolean;
  readonly pendingPath: string | undefined;
  readonly exhaustedPath: string | undefined;
  readonly attemptCount: number;
}): ProjectRouting {
  const { targetPath, failed, pendingPath, exhaustedPath, attemptCount } = args;
  const exhausted =
    pendingPath === undefined && exhaustedPath !== undefined && exhaustedPath === targetPath;
  const switching =
    !exhausted && ((targetPath !== undefined && !failed) || pendingPath !== undefined);
  return { switching, attemptCount, exhausted };
}

function projectRestoreFailed(
  session: ChatSessionApi,
  projectRouting: ProjectRouting,
  liveTargetPresent: boolean,
): boolean {
  const failed = session.error !== undefined || projectRouting.exhausted;
  return !projectRouting.switching && failed && !liveTargetPresent;
}

function routingResult(
  activeTarget: Chat | undefined,
  legacyProject: ReturnType<typeof useLegacyChatProjectPath>,
  lookupFailed: boolean,
  projectRouting: ProjectRouting,
  targetMissing: boolean,
): BoundChatRouting {
  return {
    activeTarget,
    lookupFailed,
    resolvingLegacyProject: legacyProject.pending,
    switchingProject: projectRouting.switching,
    targetMissing,
    legacyScanCorrelationIds: legacyProject.scanCorrelationIds,
    projectOpenAttemptCount: projectRouting.attemptCount,
    projectOpenExhausted: projectRouting.exhausted && lookupFailed,
  };
}

function useBoundChatRouting(args: {
  readonly chatId: string | undefined;
  readonly configuredProjectPath: string | undefined;
  readonly projectPathPrivacy: "omit" | undefined;
  readonly session: ChatSessionApi;
  readonly updateCfg: WindowRenderContext["updateCfg"];
}): BoundChatRouting {
  const { chatId, session } = args;
  const activeTarget = activeChatTarget(session);
  const legacyProject = useLegacyChatProjectPath({
    chatId,
    chats: session.chats,
    configuredProjectPath: args.configuredProjectPath,
    error: session.error,
    loading: session.loading,
    persistProjectPath: args.projectPathPrivacy !== "omit",
    projects: session.projects,
    updateCfg: args.updateCfg,
  });
  const targetProject = projectToOpen(legacyProject.path, session);
  const projectRouting = useProjectRouting(targetProject, session);
  const switchingProject = projectRouting.switching;
  const liveTargetPresent = session.chats.some(
    (chat): boolean => chat.id === chatId && chat.status !== "closed",
  );
  const lookupFailed =
    legacyProject.failed || projectRestoreFailed(session, projectRouting, liveTargetPresent);
  const { chats, loading, openChat } = session;
  useEffect((): void => {
    if (loading || chatId === undefined) return;
    if (activeTarget?.id === chatId) return;
    const target = chats.find((chat): boolean => chat.id === chatId && chat.status !== "closed");
    if (target !== undefined) void openChat(target);
  }, [activeTarget?.id, chatId, chats, loading, openChat]);
  const targetMissing = boundChatTargetMissing({
    activeTargetId: activeTarget?.id,
    chatId,
    legacyProjectPending: legacyProject.pending,
    lookupFailed,
    liveTargetPresent,
    loading: session.loading,
    switchingProject,
  });
  return routingResult(activeTarget, legacyProject, lookupFailed, projectRouting, targetMissing);
}

interface MemoryPreference {
  readonly chatId: string | undefined;
  readonly configured: boolean | undefined;
  readonly value: boolean | undefined;
}

function configuredMemoryPreference(
  chatId: string | undefined,
  configured: boolean | undefined,
): MemoryPreference {
  return { chatId, configured, value: configured };
}

function useBoundMemorySession(args: {
  readonly activeTarget: Chat | undefined;
  readonly chatId: string | undefined;
  readonly configuredMemoryEnabled: boolean | undefined;
  readonly session: ChatSessionApi;
  readonly updateCfg: WindowRenderContext["updateCfg"];
}): { readonly hydrating: boolean; readonly session: ChatSessionApi } {
  const { activeTarget, chatId, configuredMemoryEnabled, session, updateCfg } = args;
  const preferenceRef = useRef(configuredMemoryPreference(chatId, configuredMemoryEnabled));
  if (
    preferenceRef.current.chatId !== chatId ||
    preferenceRef.current.configured !== configuredMemoryEnabled
  ) {
    preferenceRef.current = configuredMemoryPreference(chatId, configuredMemoryEnabled);
  }
  const setMemoryEnabled = useCallback(
    (next: boolean): void => {
      preferenceRef.current = {
        chatId,
        configured: preferenceRef.current.configured,
        value: next,
      };
      session.setMemoryEnabled(next);
      updateCfg({ memoryEnabled: next });
    },
    [chatId, session, updateCfg],
  );
  const scopedSession = useMemo<ChatSessionApi>(
    () => ({ ...session, setMemoryEnabled }),
    [session, setMemoryEnabled],
  );
  const preference = preferenceRef.current.value;
  const hydrating =
    chatId !== undefined &&
    activeTarget?.id === chatId &&
    preference !== undefined &&
    session.memoryEnabled !== preference;
  useEffect((): void => {
    if (!hydrating || preference === undefined) return;
    session.setMemoryEnabled(preference);
  }, [hydrating, preference, session]);
  return { hydrating, session: scopedSession };
}

function useBoundChatTitle(args: {
  readonly activeTarget: Chat | undefined;
  readonly chatId: string | undefined;
  readonly loading: boolean;
  readonly title: string | undefined;
  readonly updateCfg: WindowRenderContext["updateCfg"];
}): void {
  useEffect((): void => {
    const { activeTarget, chatId, loading, title, updateCfg } = args;
    if (loading || chatId === undefined || activeTarget?.id !== chatId) return;
    if (activeTarget.title === title) return;
    const materializesInitialTitle = normalizedChatTitle(title) === undefined;
    updateCfg(
      materializesInitialTitle
        ? { title: activeTarget.title }
        : { title: activeTarget.title, [CHAT_TITLE_IS_DEFAULT_CFG_KEY]: false },
    );
  }, [args]);
}

type ChatBindingOutcome = "resolved" | "target-missing" | "project-open-exhausted";

function chatBindingOutcome(
  routing: BoundChatRouting,
  chatId: string | undefined,
): ChatBindingOutcome | undefined {
  if (chatId === undefined) return undefined;
  if (routing.targetMissing) return "target-missing";
  if (routing.projectOpenExhausted) return "project-open-exhausted";
  return routing.activeTarget?.id === chatId ? "resolved" : undefined;
}

// The persisted reference's closed shape. A binding found again after redaction says how and names
// its chat by fingerprint; a fingerprint that no listed chat has any more says so and names the
// chat it no longer finds, so it never reads like a marker that named nothing (#3557 review).
type ChatBindingReferenceEvidence = Omit<
  ReturnType<typeof persistedReferenceEvidence>,
  "referenceShape"
> & { readonly referenceShape: ClientBindingReferenceShape; readonly targetFingerprint?: string };

function chatBindingReferenceEvidence(
  outcome: ChatBindingOutcome,
  chatId: string,
  { restoration, missing }: ChatRebindEvidence,
): ChatBindingReferenceEvidence {
  if (outcome === "target-missing" && missing !== undefined) {
    // Only an id the heuristic flags is ever persisted as a fingerprint.
    return {
      referenceShape: "fingerprint",
      heuristicFlagged: true,
      targetFingerprint: missing.fingerprint,
    };
  }
  const evidence = persistedReferenceEvidence(chatId);
  if (restoration === undefined) return evidence;
  return {
    ...evidence,
    referenceShape: restoration.shape,
    targetFingerprint: chatReferenceFingerprint(chatId),
  };
}

const CHAT_BINDING_DIAGNOSTICS: Readonly<Record<ChatBindingOutcome, string>> = {
  resolved: CHAT_BINDING_RESOLVED_DIAGNOSTIC,
  "target-missing": CHAT_TARGET_MISSING_DIAGNOSTIC,
  "project-open-exhausted": CHAT_PROJECT_OPEN_EXHAUSTED_DIAGNOSTIC,
};

function chatBindingMessage(
  outcome: ChatBindingOutcome,
  evidence: ChatBindingReferenceEvidence,
): string {
  const head = CHAT_BINDING_DIAGNOSTICS[outcome];
  const flagged = evidence.heuristicFlagged ? ", heuristic-flagged" : "";
  return `${head} (reference=${evidence.referenceShape}${flagged})`;
}

// How a redacted window's lookup ended: the chat it found again, or the fingerprint it found gone.
interface ChatRebindEvidence {
  readonly restoration?: ChatReferenceRestoration | undefined;
  readonly missing?: ChatReferenceMissing | undefined;
}

function useBoundChatBindingEvidence(
  configuration: BoundChatConfig,
  ctx: WindowRenderContext,
  routing: BoundChatRouting,
  session: ChatSessionApi,
  rebound: ChatRebindEvidence,
): void {
  const outcome = chatBindingOutcome(routing, configuration.chatId);
  useChatBindingEvidence({
    routing,
    chatId: configuration.chatId,
    windowId: ctx.windowId,
    loads: chatBindingDecidingLoads(outcome, routing, session, rebound),
    rebound,
  });
}

// The chat list loads a binding verdict depended on (#3557 review).
interface ChatBindingDecidingLoads {
  // The loads whose correlation id is known.
  readonly correlationIds: readonly string[];
  // Every load that decided the verdict, known or not.
  readonly count: number;
}

// A legacy binding without a persisted project is judged missing only after its scan read every
// project's list and none held the chat: every one of those loads decided it, and the scan kept
// their ids. A binding found again after redaction was decided by the lookup's own loads, whose ids
// it kept, never by whichever load the active project ran since, and so was a fingerprint that the
// lookup found naming no listed chat (#3557 review). Any other verdict was decided by the active
// project's list. A failed lookup reports no binding outcome: it records its own correlated
// diagnostic when a list cannot be read.
function chatBindingDecidingLoads(
  outcome: ChatBindingOutcome | undefined,
  routing: BoundChatRouting,
  session: ChatSessionApi,
  { restoration, missing }: ChatRebindEvidence,
): ChatBindingDecidingLoads {
  // No list load decided an exhausted project open: the attempts did.
  if (outcome === "project-open-exhausted") return { correlationIds: [], count: 0 };
  if (outcome === "resolved" && restoration !== undefined) {
    return { correlationIds: [restoration.correlationId], count: 1 };
  }
  if (outcome === "target-missing" && missing !== undefined) {
    return { correlationIds: missing.correlationIds, count: missing.correlationIds.length };
  }
  const scanned = routing.legacyScanCorrelationIds;
  if (outcome === "target-missing" && scanned !== undefined) {
    return { correlationIds: scanned, count: scanned.length };
  }
  if (session.activeProject === undefined) return { correlationIds: [], count: 0 };
  const id = chatListCorrelationId(session.activeProject.path);
  return { correlationIds: id === undefined ? [] : [id], count: 1 };
}

interface ChatBindingEvidenceArgs {
  readonly routing: BoundChatRouting;
  readonly chatId: string | undefined;
  readonly windowId: string;
  readonly loads: ChatBindingDecidingLoads;
  readonly rebound: ChatRebindEvidence;
}

// A restored chat window whose conversation cannot be resolved renders "Chat not found". Without
// evidence, a lost binding (a persisted id that no longer names the chat) looked exactly like a
// deleted conversation, and a binding that resolved only through the reference-field exemption
// looked like no restore at all (#3557 review). Report each outcome once per bound id as a typed,
// body-free binding report: the closed shape of the persisted reference and whether the card-number
// heuristic flags it, never the id; the window's own id (the server logs only its digest), so two
// windows restored from one list answer stay apart; the correlation ids of the chat list loads whose
// answer decided it, and how many loads that was, so the server records any it cannot name as loss.
// A binding found again after redaction also names the chat it bound to, by the fingerprint the
// window persists and never by its id, so two choices from one list answer stay apart.
function useChatBindingEvidence({
  routing,
  chatId,
  windowId,
  loads,
  rebound,
}: ChatBindingEvidenceArgs): void {
  const reportedRef = useRef<ReportedBindings>({ keys: new Set(), restorations: new WeakSet() });
  const outcome = chatBindingOutcome(routing, chatId);
  const idsKey = loads.correlationIds.join("\u0000");
  const { count } = loads;
  const { restoration, missing } = rebound;
  const openAttempts = routing.projectOpenAttemptCount;
  useEffect((): void => {
    if (outcome === undefined || chatId === undefined) return;
    if (!claimBindingReport(reportedRef.current, outcome, chatId, restoration)) return;
    const evidence = chatBindingReferenceEvidence(outcome, chatId, { restoration, missing });
    const [correlationId, ...related] = idsKey === "" ? [] : idsKey.split("\u0000");
    reportClientDiagnostic(chatBindingMessage(outcome, evidence), {
      correlationId,
      bindingReport: {
        surface: "chat-window",
        outcome,
        ...evidence,
        windowRef: windowId,
        ...(related.length === 0 ? {} : { relatedCorrelationIds: related }),
        ...(count === 0 ? {} : { decidingLoadCount: count }),
        ...(openAttempts > 1 ? { projectOpenAttemptCount: openAttempts } : {}),
      },
    });
  }, [chatId, count, idsKey, missing, openAttempts, outcome, restoration, windowId]);
}

interface ReportedBindings {
  readonly keys: Set<string>;
  readonly restorations: WeakSet<ChatReferenceRestoration>;
}

// Each binding outcome is reported once per bound id. A binding found again after redaction is
// reported once per restoration instead, so a chat the person chooses again after withdrawing it is
// a new binding on the log (#3557 review).
function claimBindingReport(
  reported: ReportedBindings,
  outcome: ChatBindingOutcome,
  chatId: string,
  restoration: ChatReferenceRestoration | undefined,
): boolean {
  if (outcome === "resolved" && restoration !== undefined) {
    if (reported.restorations.has(restoration)) return false;
    reported.restorations.add(restoration);
    return true;
  }
  const key = `${outcome}\u0000${chatId}`;
  if (reported.keys.has(key)) return false;
  reported.keys.add(key);
  return true;
}

// A window whose redacted chat id carries no fingerprint offers the chats it may have shown; only
// the person's choice binds it (#3557 review). The offers are labelled where they are reported, so
// each reads as the evidence says: when its chat was last active, to the second, and a fingerprint
// reference where two would still read alike.
function ChatChoice({ choice }: { readonly choice: RedactedChatChoice }): ReactNode {
  const agentT = useEditorAgentTranslate();
  return (
    <fieldset
      aria-label={agentT("chat.restoration.chooseLabel")}
      style={NATIVE_FIELDSET_RESET_STYLE}
    >
      <p className="lk-empty-body">{agentT("chat.restoration.chooseBody")}</p>
      {choice.offers.map(({ chat, label }): ReactNode => (
        <button
          key={chat.id}
          type="button"
          className="lk-btn lk-btn-ghost"
          onClick={(): void => {
            choice.choose(chat);
          }}
        >
          {label}
        </button>
      ))}
    </fieldset>
  );
}

// The chat a person chose for a redacted snapshot stays a choice until they keep it: they can check
// the conversation the window now shows, and withdraw it to choose again (#3557 review).
// Whether the chosen chat is on screen: only then can the person inspect it, and only then keep it.
type ChatChoiceNoticeState = "shown" | "pending" | "missing";

function chatChoiceNoticeState(target: {
  readonly routing: BoundChatRouting;
  readonly targetLookupFailed: boolean;
  readonly waitingForTarget: boolean;
}): ChatChoiceNoticeState {
  if (target.routing.targetMissing) return "missing";
  return target.targetLookupFailed || target.waitingForTarget ? "pending" : "shown";
}

const CHOICE_NOTICE_TEXT: Readonly<Record<ChatChoiceNoticeState, EditorAgentMessageKey>> = {
  shown: "chat.restoration.choiceNotice",
  pending: "chat.restoration.choicePendingNotice",
  missing: "chat.restoration.choiceMissingNotice",
};

// Keep needs the chosen chat on screen (#3557 review): while it opens, while its lookup failed, and
// once it is missing, only withdrawal is offered, so no one keeps a conversation they cannot inspect.
function ChatChoiceNotice({
  decision,
  state,
}: {
  readonly decision: ChatChoiceDecision | undefined;
  readonly state: ChatChoiceNoticeState;
}): ReactNode {
  const agentT = useEditorAgentTranslate();
  if (decision === undefined) return null;
  const keep = state === "shown" ? decision.keep : undefined;
  return (
    <output className={styles.cmpNotice}>
      <p className={styles.cmpNoticeText}>{agentT(CHOICE_NOTICE_TEXT[state])}</p>
      <div className={styles.cmpNoticeActions}>
        {keep === undefined ? null : (
          <button type="button" className="lk-btn lk-btn-ghost" onClick={keep}>
            {agentT("chat.restoration.choiceKeep")}
          </button>
        )}
        <button type="button" className="lk-btn lk-btn-ghost" onClick={decision.chooseAnother}>
          {agentT("chat.restoration.choiceAnother")}
        </button>
      </div>
    </output>
  );
}

function ChatNotFound({ choice }: { readonly choice: RedactedChatChoice | undefined }): ReactNode {
  const agentT = useEditorAgentTranslate();
  return (
    <div className="lk-empty">
      <p className="lk-empty-title">{agentT("chat.restoration.notFoundTitle")}</p>
      <p className="lk-empty-body">{agentT("chat.restoration.notFoundBody")}</p>
      {choice === undefined ? null : <ChatChoice choice={choice} />}
    </div>
  );
}

// The chat bind is asynchronous: a lazy chunk, then a sequential session bootstrap. Named so an
// operator, a screen reader and a journey can each tell "still binding" from "bound with an empty
// transcript" — the two render identically otherwise, which is what made a stalled bind surface as a
// composer that was simply never found.
function ChatBindPending(): ReactNode {
  const agentT = useEditorAgentTranslate();
  return (
    <StagePlaceholder
      stage="chat bind" /* i18n-exempt: diagnostic stage id, never rendered */
      marker={{ "data-chat-bind": "opening" }} /* i18n-exempt: DOM state marker, never rendered */
    >
      {agentT("chat.restoration.opening")}
    </StagePlaceholder>
  );
}

interface BoundChatBodyProps {
  readonly activeProjectPath: string | undefined;
  readonly choice: RedactedChatChoice | undefined;
  readonly ctx: WindowRenderContext;
  readonly targetLookupFailed: boolean;
  readonly targetMissing: boolean;
  readonly waiting: boolean;
}

function BoundChatBody({
  activeProjectPath,
  choice,
  ctx,
  targetLookupFailed,
  targetMissing,
  waiting,
}: BoundChatBodyProps): ReactNode {
  const openRunResult = useCallback(
    (message: ChatMessage): void => {
      if (message.runId === undefined) return;
      const runCfg: Record<string, string | number | boolean> = { runId: message.runId };
      const workflow = message.workflowId ?? message.taskType;
      if (workflow !== undefined) runCfg.workflow = workflow;
      const runRoot = ctx.activeRoot ?? activeProjectPath;
      if (runRoot !== undefined) runCfg.workspaceRoot = runRoot;
      ctx.openWindow("agents", runCfg);
    },
    [activeProjectPath, ctx],
  );
  if (targetLookupFailed) return null;
  if (targetMissing) return <ChatNotFound choice={choice} />;
  if (waiting) return <ChatBindPending />;
  return (
    <ChatWindow
      windowId={ctx.windowId}
      suspended={ctx.suspended === true}
      mini={ctx.mini === true}
      minimalChat={ctx.minimalChat === true}
      compact={ctx.compact === true}
      controlsNarrow={ctx.controlsNarrow === true}
      workflowCompact={ctx.workflowCompact === true}
      linkedRoot={ctx.activeRoot ?? ctx.linkedRoot}
      linkedRoots={ctx.linkedRoots}
      linkedGitChangeComparisons={ctx.linkedGitChangeComparisons}
      openEditorFile={ctx.openEditorFile}
      previewWindows={{ add: ctx.openWindow, focus: ctx.focusWindow, update: ctx.updateWindow }}
      onOpenRunResult={openRunResult}
      onOpenModelSettings={(): void => {
        ctx.openWindow("settings", { initialTab: "models" });
      }}
    />
  );
}

interface BoundChatConfig {
  readonly chatId: string | undefined;
  readonly chatIdFingerprint: string | undefined;
  readonly memoryEnabled: boolean | undefined;
  readonly newChatRequestId: string | undefined;
  readonly modelChoice: ChatCreationModelChoice | undefined;
  readonly projectPath: string | undefined;
  readonly projectPathPrivacy: "omit" | undefined;
  readonly title: string | undefined;
}

function boundChatConfig(cfg: Record<string, unknown>): BoundChatConfig {
  const projectPathPrivacy = cfg["projectPathPrivacy"] === "omit" ? "omit" : undefined;
  return {
    chatId: str(cfg, "chatId"),
    chatIdFingerprint: str(cfg, CHAT_ID_FINGERPRINT_CFG_KEY),
    memoryEnabled: bool(cfg, "memoryEnabled"),
    newChatRequestId: str(cfg, "newChatRequestId"),
    modelChoice: chatCreationModelChoiceOf(cfg) ?? undefined,
    projectPath: str(cfg, "projectPath"),
    projectPathPrivacy,
    title: str(cfg, "title"),
  };
}

function ChatHostAlert({
  messageKey,
}: {
  readonly messageKey: ChatCreationNoticeKey | null;
}): ReactNode {
  const agentT = useEditorAgentTranslate();
  return messageKey === null ? null : (
    <InlineMessage
      compact
      announce="now"
      tone="danger"
      icon={<ErrorIcon size={16} />}
      title={agentT(messageKey)}
    />
  );
}

function useBoundChatControls(
  configuration: BoundChatConfig,
  ctx: WindowRenderContext,
  session: ChatSessionApi,
): {
  readonly configuredProjectMissing: boolean;
  readonly creating: ChatCreationControl;
  readonly firstLoadRefused: boolean;
  readonly retryCreation: () => void;
} {
  // Nothing was read yet for want of a browser session, and the first load repeats itself once it
  // is back (useChatSession). Creating a chat now could only be refused.
  const firstLoadRefused =
    session.modelCatalogRead === undefined && isBrowserSessionWait(session.error);
  const coordinator = useChatCreationCoordinator(session.openNewChat, session.replaceChat);
  const [retryRevision, setRetryRevision] = useState(0);
  const configuredProject =
    configuration.projectPath === undefined
      ? session.activeProject
      : session.projects.find((project): boolean => project.path === configuration.projectPath);
  const configuredProjectMissing =
    !session.loading && configuration.projectPath !== undefined && configuredProject === undefined;
  const creating = useChatCreationControl({
    activeProject: configuredProject,
    chatId: configuration.chatId,
    coordinator,
    loading: session.loading || configuredProjectMissing || firstLoadRefused,
    newChatRequestId: configuration.newChatRequestId,
    creationRequestId: configuration.newChatRequestId ?? `window:${ctx.windowId}`,
    modelChoice: configuration.modelChoice,
    retryRevision,
    title: configuration.title,
    updateCfg: ctx.updateCfg,
  });
  const retryCreation = (): void => {
    if (!chatCreationFailed(creating)) return;
    session.clearError?.();
    // Retry delivery of the same accepted creation; a new intent could duplicate a lost response.
    setRetryRevision((revision) => revision + 1);
  };
  return { configuredProjectMissing, creating, firstLoadRefused, retryCreation };
}

function boundChatWaiting(args: {
  readonly chatId: string | undefined;
  readonly controls: ReturnType<typeof useBoundChatControls>;
  readonly memoryHydrating: boolean;
  readonly routing: BoundChatRouting;
  readonly sessionLoading: boolean;
}): boolean {
  return (
    args.sessionLoading ||
    (!args.controls.configuredProjectMissing && args.controls.creating.pending) ||
    args.routing.switchingProject ||
    args.routing.resolvingLegacyProject ||
    args.memoryHydrating ||
    (args.chatId !== undefined && args.routing.activeTarget?.id !== args.chatId)
  );
}

function useChatCreationModelValidation(cfg: Record<string, unknown>): boolean {
  const invalid = chatCreationModelChoiceOf(cfg) === null;
  useEffect((): void => {
    if (invalid) {
      const error = new TypeError("Chat creation model selection failed.");
      reportClientDiagnostic(error.message, {
        correlationId: newClientCorrelationId(),
        kind: "other",
        errorKind: "unavailable",
        errorEvidence: clientErrorEvidence(error),
      });
    }
  }, [invalid]);
  return !invalid;
}

export function ChatWindowSessionHost({
  cfg,
  ctx,
}: {
  readonly cfg: Record<string, unknown>;
  readonly ctx: WindowRenderContext;
}): ReactNode {
  const session = useChatSession({ autoCreate: false });
  const validModelChoice = useChatCreationModelValidation(cfg);
  const configuration = boundChatConfig(cfg);
  // A chat id the heuristic flags records its fingerprint in the commit that shows it, so
  // persistence never stores the redacted id alone.
  useChatReferenceFingerprint(configuration.chatId, configuration.chatIdFingerprint, ctx.updateCfg);
  // A chat id persistence redacted is found again before the window binds: through its
  // fingerprint, or, without one, only through the person's choice.
  const rebind = useChatReferenceRebind(cfg, session, ctx.updateCfg);
  const redacted = useRedactedChatChoice(cfg, session, ctx);
  const restoration = rebind.restored ?? redacted.restored;
  const decision = useChatChoiceDecision(cfg, { restoration, missing: rebind.missing }, ctx);
  const startCodingTask = useStartCodingTask(ctx);
  if (!validModelChoice) return <ChatHostAlert messageKey="chat.creation.openFailed" />;
  if (rebind.pending) return <ChatBindPending />;
  return (
    <CodingTaskHandoffProvider value={startCodingTask}>
      <BoundChatWindowSessionHost
        cfg={cfg}
        choice={redacted.choice}
        ctx={ctx}
        decision={decision}
        restoration={restoration}
        missing={rebind.missing}
        session={session}
      />
    </CodingTaskHandoffProvider>
  );
}

/**
 * Opens a further Coding Workbench with a chat answer as the draft of a new task (never starts it),
 * so the answer never lands in the composer of a Workbench that is busy with another run.
 */
function useStartCodingTask(ctx: WindowRenderContext): StartCodingTask {
  const { openWindow } = ctx;
  return useCallback(
    (text, source): void => {
      openWindow("coding", codingTaskHandoffCfg(text, newClientCorrelationId(), source));
    },
    [openWindow],
  );
}

interface BoundChatWindowSessionHostProps {
  readonly cfg: Record<string, unknown>;
  readonly choice?: RedactedChatChoice | undefined;
  readonly ctx: WindowRenderContext;
  readonly decision?: ChatChoiceDecision | undefined;
  readonly restoration?: ChatReferenceRestoration | undefined;
  readonly missing?: ChatReferenceMissing | undefined;
  readonly session: ChatSessionApi;
}

function BoundChatAlerts({
  controls,
  lookupFailed,
  sessionError,
}: {
  readonly controls: ReturnType<typeof useBoundChatControls>;
  readonly lookupFailed: boolean;
  readonly sessionError: string | undefined;
}): ReactNode {
  const agentT = useEditorAgentTranslate();
  const detailedFailure = lookupFailed && sessionError !== undefined;
  const lookupMessage =
    !detailedFailure && controls.creating.errorKey === null && lookupFailed
      ? "chat.creation.openFailed"
      : null;
  if (detailedFailure) {
    return (
      <ErrorNoticeFromError
        error={sessionError}
        fallback={agentT("chat.creation.openFailed")}
        dismissible={false}
      />
    );
  }
  if (controls.creating.errorKey !== null) {
    return <ChatHostAlert messageKey={controls.creating.errorKey} />;
  }
  return <ChatHostAlert messageKey={lookupMessage} />;
}

function ChatCreationRetry({
  controls,
}: {
  readonly controls: ReturnType<typeof useBoundChatControls>;
}): ReactNode {
  const t = useTranslate();
  if (!chatCreationFailed(controls.creating)) return null;
  return <Button onClick={controls.retryCreation}>{t("common.retry")}</Button>;
}

function useBoundChatWindowRuntime(
  configuration: BoundChatConfig,
  ctx: WindowRenderContext,
  routing: BoundChatRouting,
  session: ChatSessionApi,
): void {
  const { windowId } = ctx;
  const { chatId, newChatRequestId, projectPath } = configuration;
  const runtimeTarget = useMemo<ChatWindowRuntimeTarget | undefined>(() => {
    if (newChatRequestId !== undefined || routing.lookupFailed || routing.targetMissing) {
      return undefined;
    }
    const activeTarget = routing.activeTarget;
    if (activeTarget !== undefined && activeTarget.id === chatId) {
      return {
        conversationId: activeTarget.id,
        projectPath: activeTarget.projectPath,
        connectedScopes: effectiveScopes(activeTarget),
      };
    }
    return chatId === undefined || projectPath === undefined
      ? undefined
      : { conversationId: chatId, projectPath };
  }, [
    chatId,
    newChatRequestId,
    projectPath,
    routing.activeTarget,
    routing.lookupFailed,
    routing.targetMissing,
  ]);
  usePublishChatWindowRuntime(
    windowId,
    runtimeTarget,
    session.draftPersistence?.prepareClose,
    session.draftPersistence?.isCloseReady,
  );
}

function useBoundChatTitleSync(
  configuration: BoundChatConfig,
  routing: BoundChatRouting,
  session: ChatSessionApi,
  ctx: WindowRenderContext,
): void {
  useBoundChatTitle({
    activeTarget: routing.activeTarget,
    chatId: configuration.chatId,
    loading: session.loading,
    title: configuration.title,
    updateCfg: ctx.updateCfg,
  });
}

// Removing a repository deletes its chats with it (#4667): a bound chat that its project's removal
// took is missing, as a chat deleted in Chat History is, and never a failure to open it. An
// unregistered project stays a failure for a window whose chat is not known to be gone.
function boundChatLookupFailed(
  routing: BoundChatRouting,
  controls: ReturnType<typeof useBoundChatControls>,
): boolean {
  return (
    routing.lookupFailed ||
    controls.firstLoadRefused ||
    (controls.configuredProjectMissing && !routing.targetMissing)
  );
}

function BoundChatWindowSessionHost(props: BoundChatWindowSessionHostProps): ReactNode {
  const { cfg, ctx, session } = props;
  const configuration = boundChatConfig(cfg);
  const routing = useBoundChatRouting({
    chatId: configuration.chatId,
    configuredProjectPath: configuration.projectPath,
    projectPathPrivacy: configuration.projectPathPrivacy,
    session,
    updateCfg: ctx.updateCfg,
  });
  useBoundChatBindingEvidence(configuration, ctx, routing, session, props);
  useBoundChatWindowRuntime(configuration, ctx, routing, session);
  const memory = useBoundMemorySession({
    activeTarget: routing.activeTarget,
    chatId: configuration.chatId,
    configuredMemoryEnabled: configuration.memoryEnabled,
    session,
    updateCfg: ctx.updateCfg,
  });
  const controls = useBoundChatControls(configuration, ctx, session);
  const targetLookupFailed = boundChatLookupFailed(routing, controls);
  useBoundChatTitleSync(configuration, routing, session, ctx);
  const waitingForTarget = boundChatWaiting({
    chatId: configuration.chatId,
    controls,
    memoryHydrating: memory.hydrating,
    routing,
    sessionLoading: session.loading,
  });
  const noticeState = chatChoiceNoticeState({ routing, targetLookupFailed, waitingForTarget });
  return (
    <ChatSessionProvider value={memory.session}>
      <BoundChatAlerts
        controls={controls}
        lookupFailed={targetLookupFailed}
        sessionError={session.error}
      />
      <ChatCreationRetry controls={controls} />
      <ChatChoiceNotice decision={props.decision} state={noticeState} />
      <BoundChatBody
        activeProjectPath={session.activeProject?.path}
        choice={props.choice}
        ctx={ctx}
        targetLookupFailed={targetLookupFailed || chatCreationFailed(controls.creating)}
        targetMissing={routing.targetMissing}
        waiting={waitingForTarget}
      />
    </ChatSessionProvider>
  );
}

// Issue #2621 — a root that leaves the workspace must hand back the Monaco models it retained, and
// among the components that render an editor this host is the one that observes every transition
// where that happens (a workspace whose editor window is closed still disposes nothing, unchanged
// from before). Watching the manifest inside `MultiRootEditorHost` misses the two-root case: it
// renders only while more than one root exists, so dropping to a single root
// re-renders this host into its V1 branch, so the multi-root host unmounts on the very transition
// that had to fire the disposal and never sees the manifest the removed root is missing from. Here
// the observation straddles both branches, so 2 -> 1 is diffed exactly like N -> N-1.
function useRemovedRootDisposal(manifest: WorkspaceManifest | null): void {
  const observed = useRef<WorkspaceManifest | null>(manifest);
  useEffect(() => {
    // A missing manifest is absence of evidence (loading, a failed load, a V1 root), never proof
    // that a root was removed, and a different workspace is a navigation rather than a removal.
    // Forced disposal destroys dirty buffers in every window sharing the root, so both stay closed
    // and the last workspace actually observed remains the baseline to diff against.
    if (manifest === null) return;
    const before = observed.current;
    observed.current = manifest;
    if (before?.workspaceId !== manifest.workspaceId) return;
    const remaining = new Set(manifest.roots.map((entry) => entry.rootRef));
    for (const removed of before.roots) {
      if (remaining.has(removed.rootRef)) continue;
      disposeEditorModelRegistryRoot(removed.canonicalRoot, true);
    }
  }, [manifest]);
}

// Issue #2747 — a window must not keep operating against a root that left the workspace. The rule
// already exists one surface over: `resolveExplicitWindowRoot` (#2619, ADR-0147 D1) falls back to
// the focused root when the configured one is not a manifest member. It engages only from two roots
// up and the editor host resolves its own root, so the same rule is applied here — and it has to be,
// because #2621's removed-root disposal force-disposes that root's models underneath this editor,
// which would otherwise stay bound to a disposed Monaco model. An active task-workspace binding
// overrides cfg (ADR-0090 D4); cfg is dormant then and is left untouched.
function useDepartedRootRetarget(args: {
  readonly configuredRoot: string | undefined;
  readonly effectiveRoot: string | undefined;
  readonly manifest: WorkspaceManifest | null;
  readonly updateCfg: WindowRenderContext["updateCfg"];
}): void {
  const { configuredRoot, effectiveRoot, manifest } = args;
  const updateCfgRef = useRef(args.updateCfg);
  updateCfgRef.current = args.updateCfg;
  useEffect(() => {
    if (manifest === null || configuredRoot === undefined) return;
    if (effectiveRoot !== configuredRoot) return;
    if (manifest.roots.some((entry) => entry.canonicalRoot === configuredRoot)) return;
    const focused =
      manifest.roots.find((entry) => entry.rootRef === manifest.focusedRootRef) ??
      manifest.roots[0];
    if (focused === undefined) return;
    updateCfgRef.current({
      root: focused.canonicalRoot,
      // Every one of these described the departed root: its open files, its layout, and a reveal
      // whose addressee no longer exists.
      file: undefined,
      openFiles: undefined,
      layoutJson: undefined,
      revealContentHash: undefined,
      revealLineStart: undefined,
      revealLineEnd: undefined,
      revealRequestId: undefined,
    });
  }, [configuredRoot, effectiveRoot, manifest]);
}

export function EditorWindowSessionHost({
  cfg,
  ctx,
  root,
}: {
  readonly cfg: Record<string, unknown>;
  readonly ctx: WindowRenderContext;
  readonly root: string | undefined;
}): ReactNode {
  const configuredRoot = str(cfg, "root");
  const workspace = useWorkspaceManifest(root ?? configuredRoot);
  const file = str(cfg, "file");
  const openFiles = stringArray(cfg, "openFiles");
  const layoutJson = str(cfg, "layoutJson");
  useRemovedRootDisposal(workspace.manifest);
  useDepartedRootRetarget({
    configuredRoot,
    effectiveRoot: root,
    manifest: workspace.manifest,
    updateCfg: ctx.updateCfg,
  });
  const effectiveRoot = root ?? configuredRoot;
  const managedAccess = managedTaskWorkspaceAccess(ctx, effectiveRoot, workspace);
  const buildBaseProps = useCallback(
    (targetRoot: string): EditorSessionBaseProps => ({
      ...editorSessionBaseProps(targetRoot, cfg, ctx),
      ...addressedRevealProps(cfg, targetRoot),
    }),
    [cfg, ctx],
  );
  if (managedAccess !== null) {
    return (
      <ManagedTaskWorkspaceUnavailable
        access={managedAccess}
        onRetry={() => void workspace.refresh()}
      />
    );
  }
  if (workspace.manifest !== null && workspace.manifest.roots.length > 1) {
    return (
      <MultiRootEditorHost
        manifest={workspace.manifest}
        workspace={workspace}
        configuredRoot={configuredRoot}
        cfg={cfg}
        buildBaseProps={buildBaseProps}
        updateCfg={ctx.updateCfg}
      />
    );
  }
  const props: EditorWidgetProps = {
    ...editorSessionBaseProps(root, cfg, ctx),
    ...addressedRevealProps(cfg, root),
    ...(root === undefined ? {} : { root }),
    ...(file === undefined ? {} : { file }),
    ...(openFiles === undefined ? {} : { openFiles }),
    ...(layoutJson === undefined ? {} : { layoutJson }),
    onWorkspaceChange: (patch) => updateEditorCfg(ctx, configuredRoot, file, patch),
  };

  // V1/unbound roots keep the ADR-0090 remount guarantee. V2 manifests instead keep one keyed
  // EditorWidget state container per root inside MultiRootEditorHost.
  return <EditorWidget key={root ?? "unbound"} {...props} />;
}

type EditorSessionBaseProps = Omit<
  EditorWidgetProps,
  "file" | "layoutJson" | "onWorkspaceChange" | "openFiles" | "root" | "sessionActive"
>;

function updateEditorCfg(
  ctx: WindowRenderContext,
  configuredRoot: string | undefined,
  configuredFile: string | undefined,
  patch: EditorWidgetWorkspacePatch,
): void {
  const rootChanged = patch.root !== undefined && patch.root !== configuredRoot;
  const fileChanged =
    patch.file !== undefined &&
    configuredFile !== undefined &&
    normalizeEditorFile(patch.root ?? configuredRoot ?? "", patch.file) !==
      normalizeEditorFile(configuredRoot ?? "", configuredFile);
  ctx.updateCfg({
    root: patch.root,
    ...(patch.rootBinding === undefined ? {} : { rootBinding: patch.rootBinding }),
    file: patch.file,
    openFiles: patch.openFiles,
    layoutJson: patch.layoutJson,
    // A reveal belongs to the root and file selected when it was issued. Preserve layout-only
    // commits, but never persist the old request onto a newly selected document.
    ...(rootChanged || fileChanged
      ? {
          revealLineStart: undefined,
          revealLineEnd: undefined,
          revealRequestId: undefined,
          revealContentHash: undefined,
        }
      : {}),
  });
}

type EditorRevealSessionProps = Pick<
  EditorWidgetProps,
  "revealLineEnd" | "revealLineStart" | "revealRequestId" | "revealContentHash"
>;

// Issue #2621 — a reveal names its addressee in the same cfg patch that carries the line range, so
// exactly one editor may act on it: the one whose EFFECTIVE root is that addressee. One rule for
// both branches, because both can misdeliver and they used to do it differently. The multi-root host
// mounts every root, so an ungated request reached all of them at once. The single-root branch shows
// whichever root ADR-0090 binding resolves, which need not be the addressee — and since that editor
// is keyed by the effective root, a task-workspace switch remounts it and the mount wiring replays
// the request in the wrong worktree's file. An addressee that matches no editor reaches nobody.
function addressedRevealProps(
  cfg: Record<string, unknown>,
  effectiveRoot: string | undefined,
): EditorRevealSessionProps {
  return str(cfg, "root") === effectiveRoot ? revealSessionProps(cfg) : {};
}

function revealSessionProps(cfg: Record<string, unknown>): EditorRevealSessionProps {
  return {
    ...(str(cfg, "revealContentHash") === undefined
      ? {}
      : { revealContentHash: str(cfg, "revealContentHash") }),
    ...(num(cfg, "revealLineStart") === undefined
      ? {}
      : { revealLineStart: num(cfg, "revealLineStart") }),
    ...(num(cfg, "revealLineEnd") === undefined
      ? {}
      : { revealLineEnd: num(cfg, "revealLineEnd") }),
    ...(str(cfg, "revealRequestId") === undefined
      ? {}
      : { revealRequestId: str(cfg, "revealRequestId") }),
  };
}

function editorWorkspaceNoticeProps(
  targetRoot: string | undefined,
  cfg: Record<string, unknown>,
  ctx: WindowRenderContext,
): Pick<EditorWidgetProps, "initialWorkspaceNotice" | "onWorkspaceNoticeConsumed"> {
  if (str(cfg, "root") !== targetRoot || cfg["workspaceNoticeCode"] !== "trust-grant-failed")
    return {};
  return {
    initialWorkspaceNotice: {
      code: "trust-grant-failed",
      correlationId: str(cfg, "workspaceNoticeCorrelationId"),
    },
    onWorkspaceNoticeConsumed: (): void =>
      ctx.updateCfg({ workspaceNoticeCode: undefined, workspaceNoticeCorrelationId: undefined }),
  };
}

function editorSessionBaseProps(
  targetRoot: string | undefined,
  cfg: Record<string, unknown>,
  ctx: WindowRenderContext,
): EditorSessionBaseProps {
  const file = str(cfg, "file");
  return {
    ...editorWorkspaceNoticeProps(targetRoot, cfg, ctx),
    linkedRoot: ctx.linkedRoot,
    linkedFilePath: ctx.linkedFilePath,
    linkedCapsuleIds: ctx.linkedCapsuleIds,
    linkedCapsuleSetIds: ctx.linkedCapsuleSetIds,
    workspaceTrustUiAvailable: !isManagedTaskWorkspaceRoot(ctx, targetRoot),
    windowId: ctx.windowId,
    openEditorFile: ctx.openEditorFile,
    onOpenGitCommit: (projectPath, commit) => {
      const target = gitObjectId(commit);
      if (target !== undefined) ctx.openWindow("governedGit", { projectPath, commit: target });
    },
    onOpenGitDiff: (projectPath, path) => {
      ctx.openWindow("governedGit", { projectPath, path });
    },
    onOpenProblems: (projectPath) => {
      ctx.openWindow("problems", { projectPath });
    },
    onOpenDebugPanel: () => {
      if (targetRoot !== undefined) {
        ctx.openWindow("debug", {
          projectPath: targetRoot,
          ...(file === undefined ? {} : { activeFile: file }),
        });
      }
    },
  };
}

// A paired-session recheck can unmount FilesWidget, so its live navigation history cannot
// detect every worktree switch. Restore the relative selection and its owner as one unit.
// The server may answer with another spelling of the same folder (/var is /private/var on macOS), so
// the window also stores the root it asked for: the selection belongs to that request, whatever its
// canonical spelling. Windows saved without it fall back to comparing the spellings.
function ownsFilesSelection(cfg: Record<string, unknown>, root: string): boolean {
  const resolvedRoot = str(cfg, "resolvedRoot");
  const configuredRoot = str(cfg, "root");
  const storedRoot = resolvedRoot ?? configuredRoot;
  const selectionRoot = str(cfg, "selectionRoot");
  // A window that stored no folder at all has nothing to compare the bound one with.
  if (storedRoot === undefined && selectionRoot === undefined) return true;
  if (storedRoot === root || selectionRoot === root) return true;
  return (
    str(cfg, "rootBinding") === "coding-repository" &&
    root === configuredRoot &&
    !isManagedTaskWorktreePath(resolvedRoot)
  );
}

interface ReplacedSelection {
  readonly root: string | undefined;
  readonly settled: boolean;
}

// One replacement stays noted until it is settled and the discarded selection is gone.
function noteReplacedSelection(
  noted: ReplacedSelection | null,
  root: string | undefined,
  discarded: boolean,
): ReplacedSelection | null {
  const kept = noted?.root === root ? noted : null;
  if (discarded) return kept ?? { root, settled: false };
  return kept?.settled === true ? null : kept;
}

// The Files widget clears a selection it was not given as soon as it mounts, often before the project
// manifest has loaded. The replacement is therefore noted when it is seen and reported once it is
// known that the project has one root: in a project with several, a selection in another root of the
// same project was not replaced.
function useReplacedSelectionReport(
  root: string | undefined,
  discarded: boolean,
  accessible: boolean,
  {
    loading,
    manifest,
    pathReadAuthority,
  }: Pick<ReturnType<typeof useWorkspaceManifest>, "loading" | "manifest" | "pathReadAuthority">,
): void {
  const noted = useRef<ReplacedSelection | null>(null);
  // A manifest that could not be read says nothing about the number of roots.
  const settled = accessible && !loading && pathReadAuthority === "available";
  const hasOneRoot = manifest === null || manifest.roots.length <= 1;
  useEffect(() => {
    const current = noteReplacedSelection(noted.current, root, discarded);
    noted.current = current;
    if (current === null || current.settled || !settled) return;
    noted.current = { root, settled };
    if (hasOneRoot)
      reportFilesScopeDecision(newClientCorrelationId(), { decision: "root-replaced" });
  }, [discarded, hasOneRoot, root, settled]);
}

function useFilesSelection(
  cfg: Record<string, unknown>,
  root: string | undefined,
  accessible: boolean,
  workspace: ReturnType<typeof useWorkspaceManifest>,
): {
  readonly resolvedRoot?: string | undefined;
  readonly activeFilePath?: string | undefined;
  readonly initialDirectoryPath?: string | undefined;
} {
  const resolvedRoot = str(cfg, "resolvedRoot");
  const replaced = root !== undefined && !ownsFilesSelection(cfg, root);
  const activeFilePath = str(cfg, "activeFilePath");
  const initialDirectoryPath = str(cfg, "activeDirectoryPath");
  const discarded =
    replaced && (activeFilePath !== undefined || initialDirectoryPath !== undefined);
  useReplacedSelectionReport(root, discarded, accessible, workspace);
  return replaced ? {} : { resolvedRoot, activeFilePath, initialDirectoryPath };
}

export function FilesWindowSessionHost({
  cfg,
  ctx,
  root,
}: {
  readonly cfg: Record<string, unknown>;
  readonly ctx: WindowRenderContext;
  readonly root: string | undefined;
}): ReactNode {
  const t = useTranslate();
  const workspace = useWorkspaceManifest(root);
  // Release-audit F-08: the bound managed task-workspace root is readable only through a
  // launcher-paired app session (ADR-0141). Without this gate — the same one the editor host
  // applies — an unpaired window rendered the raw denials ("Git unavailable", "The requested path
  // is excluded from the read surface.") instead of naming the real, actionable condition. The
  // deny list and the server's content-free deny reason stay untouched; this only presents them.
  const managedAccess = managedTaskWorkspaceAccess(ctx, root, workspace);
  const manifest = workspace.manifest;
  const hasMultipleRoots = manifest !== null && manifest.roots.length > 1;
  const selection = useFilesSelection(cfg, root, managedAccess === null, workspace);
  if (managedAccess !== null) {
    return (
      <ManagedTaskWorkspaceUnavailable
        access={managedAccess}
        onRetry={() => void workspace.refresh()}
      />
    );
  }
  const onActiveFileChange = (
    path: string | null,
    resolvedRoot: string | null,
    activeDirectoryPath?: string | null,
  ): void => {
    ctx.updateCfg({
      activeFilePath: path ?? undefined,
      resolvedRoot: resolvedRoot ?? undefined,
      // In a project with several roots the selection belongs to the root the person opened, which
      // `resolvedRoot` names; the window's own root does not own it.
      selectionRoot: resolvedRoot === null || hasMultipleRoots ? undefined : root,
      ...(activeDirectoryPath === undefined
        ? {}
        : { activeDirectoryPath: activeDirectoryPath ?? undefined }),
    });
  };
  const pinsRepository = hasMultipleRoots || str(cfg, "rootBinding") === "coding-repository";
  const onOpenFile = (
    fileRoot: string,
    path: string,
  ): ReturnType<WindowRenderContext["openEditorFile"]> => {
    const settle = startFilesNavigationEvidence("editor project selection");
    const result = ctx.openEditorFile({
      root: fileRoot,
      path,
      rootBinding: pinsRepository ? "coding-repository" : null,
    });
    settle(undefined, result.ok ? "applied" : "unavailable");
    return result;
  };
  const onOpenGitDelivery = (projectRoot: string): void => {
    // An explicit hand-off: the Git window connects this folder if it was never connected (#4103).
    ctx.openWindow("governedGit", { projectPath: projectRoot, connectRepository: true });
  };
  if (hasMultipleRoots) {
    return (
      <MultiRootFilesWidget
        manifest={manifest}
        workspace={workspace}
        onActiveFileChange={onActiveFileChange}
        onOpenFile={onOpenFile}
        onOpenGitDelivery={onOpenGitDelivery}
      />
    );
  }
  // The Explorer root bar is navigation: "go up" and the path input both route here. Turning it
  // into workspace.addRoot made ordinary upward navigation fail, because a parent directory
  // overlaps the current root and manifest validation rejects overlapping roots. Adding a root
  // stays an explicit, separate action through AddRootToolbar in the multi-root Explorer.
  const onRootChange = (nextRoot: string): void => {
    ctx.updateCfg({
      root: nextRoot,
      rootBinding: "coding-repository",
      activeFilePath: undefined,
      activeDirectoryPath: undefined,
      resolvedRoot: undefined,
      selectionRoot: undefined,
    });
  };
  return (
    <>
      {workspace.issue === "mutation" ? (
        <p className="files-error" role="alert">
          {t("filesWidget.multiRoot.error")}
        </p>
      ) : null}
      <FilesWidget
        {...(root === undefined ? {} : { root })}
        {...selection}
        onActiveFileChange={onActiveFileChange}
        {...(root === undefined || str(cfg, "rootBinding") === "coding-repository"
          ? { onRootChange }
          : {})}
        onOpenFile={onOpenFile}
        onOpenGitDelivery={onOpenGitDelivery}
      />
    </>
  );
}
