"use client";

import { isLiveConnectorKind, type LiveConnectorKind } from "@/app/local-knowledge/connector-drag";
import { decideGitReopen, startingProjectRoot } from "./windows/startingProjectRoot";
import { useRememberedGitRoot } from "./windows/useRememberedGitRoot";
import { chatConnectedScopeIdentity } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  adoptableGitChat,
  committedGitChat,
  withGroundingScopeRefresh,
  updateGroundingScopes,
} from "@/lib/chat-grounding-mutation";
import {
  DEFAULT_PARALLEL_SESSION_LIMIT,
  isParallelSessionLimit,
  type ClientFilesScopeDecision,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import dynamic, { type DynamicOptionsLoadingProps } from "next/dynamic";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
  type SyntheticEvent,
} from "react";
// Installs the browser transport for reportClientDiagnostic at module scope, so a diagnostic
// raised during hydration or an early boot crash is delivered rather than only buffered.
import "@/lib/install-client-diagnostics";
import { useBackendHealth, type BackendHealth } from "./hooks/useBackendHealth";
import { useWindowTypeLimitNotice, type WindowTypeLimitNoticeState } from "./WindowTypeLimitNotice";
import type { ConnectionNotice } from "./SourceConnectionNotice";
import {
  ModelSpeedThresholdsContext,
  modelSpeedThresholdsOf,
} from "./model-speed/ModelSpeedThresholdsContext";
import { AppShellBoundary } from "./AppShellBoundary";
import { AppBootPlaceholder } from "./AppBootPlaceholder";
import { ChatSessionProvider } from "./context/ChatSessionContext";
import { ActiveWorkspaceProvider } from "./context/ActiveWorkspaceContext";
import { AnnouncerProvider } from "./context/AnnouncerContext";
import { useActiveWorkspaceState } from "./hooks/useActiveWorkspaceState";
import { useWorkbenchAttentionRegistry, WsContext, type WsContextValue } from "./context/WsContext";
import { Header, type HeaderStatusTone, type HeaderWorkspaceZoom } from "./Header";
import { RightRail } from "./RightRail";
import { Workspace } from "./Workspace";
import { useLinkRevision } from "./hooks/useLinkRevision";
import {
  readWorkspaceCameraSmoothness,
  WORKSPACE_CAMERA_SMOOTHNESS_EVENT,
} from "./workspace-appearance";
import { FirstRunGatewaySetup } from "./modals/FirstRunGatewaySetup";
import type { Cfg } from "./modals/PermControl";
import { useChatSession } from "./hooks/useChatSession";
import { useTheme } from "./hooks/useTheme";
import { useWorkspace } from "./hooks/useWorkspace";
import { NEW_WORKBENCH_CFG_KEY } from "./hooks/codingWorkbenchSlots";
import type { RailOpenCount } from "./LeftRail";
import {
  appendConnectorScope,
  appendConnectedScope,
  effectiveLocalKnowledgeScopes,
  effectiveScopes,
  isConnectorScopeConnected,
  isScopeConnected,
  removeConnectorScope,
  removeConnectedScope,
  boundScopeOf,
  filesChatBindScope,
  hasOtherFilesScopeOwner,
  restoredConnectionScope,
  totalSourceCap,
  type GitChangeBindSelection,
} from "./hooks/workspaceActions";
import {
  connectedScopeFingerprint,
  isConnectedScopeFingerprint,
} from "./hooks/workspaceScopeIdentity";
import {
  ApiError,
  connectGitChangeToChat,
  fetchChats,
  fetchConfig,
  updateChatConnectedScopes,
  updateChatGitChangeScopes,
  updateChatLocalKnowledgeScopes,
} from "@/lib/api";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffRequestErrorKind } from "@/lib/http";
import {
  reportClientDiagnostic,
  reportFilesScopeDecision,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { secureRandomId } from "@/lib/secure-random";
import { isSecretShapedString } from "./hooks/isSecretShapedString";
import {
  chatCreationModelConfig,
  isPersistableChatCreationModelId,
  type ChatCreationModelChoice,
} from "./hooks/chatCreationModelChoice";
import { I18nProvider, useTranslate } from "@/lib/i18n";
import { DEFAULT_GROUNDING_LIMITS } from "@/lib/types";
import type {
  Chat,
  ChatConnectedScope,
  ChatGitChangeScope,
  ChatLocalKnowledgeScope,
  ChatConnectorSelection,
  GroundingLimits,
} from "@/lib/types";
import { recordReadsContextRelationship } from "../../relationships/connector-relationship";
import type {
  ChatBindingTarget,
  ChatUnbindTarget,
  ToolToggleOutcome,
  WorkspaceApi,
} from "./hooks/useWorkspace.types";
import { useUndoStack } from "./hooks/useUndoStack";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import { useModalInteractionLockState } from "./hooks/useModalInteractionLock";
import type { WorkspaceUiAction, WorkspaceUndoStackApi } from "@oscharko-dev/keiko-contracts";
import { resolveWorkspaceFileIdentifier } from "@oscharko-dev/keiko-contracts/runtime/editor-workspace-path";
import { applyShellUndoAction, shellPanelIsOpen } from "./shell-undo-bindings";
import type { ShellShortcutState } from "./shellShortcutState";
import { requestWorkspaceSearchFocus } from "./widgets/panels/searchPanelEvents";
import { EditorPaletteHostRegistryProvider } from "./EditorPaletteHostRegistryContext";
import { EditorShellActionsProvider } from "./EditorShellActionsContext";
import { WorkspaceReplaceBufferProvider } from "./WorkspaceReplaceBufferContext";
import type { EditorPaletteHost } from "./widgets/cards/editorCommands";
import {
  OPEN_MODEL_SETTINGS_EVENT,
  openEditorSettingsPanel,
} from "./widgets/panels/settingsPanelEvents";
import { loadMissingNotice, loadMissingSetup, useMissingPartAtHand } from "./MissingPartFallback";
import { askedPart, leaveOutPart } from "./optionalPart";
import { OPEN_MODEL_MIGRATION_EVENT } from "./widgets/panels/model-retrieval-navigation";
import { POD_LIST_VIEW, useWorkspaceConnectorWindows } from "./connector-windows-context";
import { WIN_TYPES, type WindowType } from "./windows/WindowsRegistry";
import type { AppWindow, Connection } from "./windows/types";
import { CHAT_TITLE_IS_DEFAULT_CFG_KEY } from "./windows/connectionUtils";
import {
  beginChatScopeTransition,
  chatScopeSourceTransition,
  chatWindowRuntimeTarget,
  releaseFailedChatScopeTransition,
  heldChatScopeRemoval,
  releaseObsoleteFailedChatScopeTransitions,
  releaseDetachedFailedChatScopeTransitions,
} from "./windows/chatWindowActivity";
import { workspaceInteractionLocked } from "./interactionGuards";
import styles from "./AppShell.module.css";

const APP_BOOT_RECOVERY_RELOAD_KEY = "keiko.app-boot-recovery-reload-count";
const EMPTY_SHELL_SHORTCUT_STATE: ShellShortcutState = { labels: new Map(), bindings: [] };

function livePodPatch(
  kind: LiveConnectorKind,
  podId: string | null,
): {
  readonly jiraPodId?: string | null;
  readonly githubPodId?: string | null;
} {
  return kind === "jira-live" ? { jiraPodId: podId } : { githubPodId: podId };
}

function boundLivePodId(chat: Chat, kind: LiveConnectorKind): string | undefined {
  return kind === "jira-live" ? chat.jiraPodBinding?.podId : chat.githubPodBinding?.podId;
}

function validProjectPath(value: Cfg[string]): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().length > 0 ? value : undefined;
}

function cloneCfg(cfg: Cfg): Cfg {
  const cloned: Cfg = {};
  for (const [key, value] of Object.entries(cfg)) {
    cloned[key] = Array.isArray(value) ? [...value] : value;
  }
  return cloned;
}

function normalizedNewChatCfg(cfg: Cfg, activeProjectPath: string | undefined): Cfg {
  const next = cloneCfg(cfg);
  delete next["projectPath"];
  delete next["selectionHandoffId"];
  delete next["newChatModelSelection"];
  delete next["newChatModelId"];
  const configuredProjectPath = validProjectPath(cfg["projectPath"]);
  const selectedProjectPath = validProjectPath(activeProjectPath);
  const projectPath = configuredProjectPath ?? selectedProjectPath;
  return projectPath === undefined ? next : { ...next, projectPath };
}

function newChatCreationRequestId(): string {
  for (let draw = 0; draw < 32; draw += 1) {
    const id = secureRandomId("chat");
    if (!isSecretShapedString(id)) return id;
  }
  return refuseChatCreation("Chat creation identity allocation failed.");
}

function refuseChatCreation(
  message: string,
  errorKind: "internal" | "unavailable" = "internal",
): never {
  const error = new TypeError(message);
  reportClientDiagnostic(error.message, {
    correlationId: newClientCorrelationId(),
    kind: "other",
    errorKind,
    errorEvidence: clientErrorEvidence(error),
  });
  throw error;
}

export function prepareNewWindowCfg(
  type: WindowType,
  cfg: Cfg,
  newChatRequestId?: string,
  activeProjectPath?: string,
  creationModelChoice?: ChatCreationModelChoice,
): Cfg {
  if (type !== "chat") return cfg;
  if (
    creationModelChoice?.kind === "explicit" &&
    !isPersistableChatCreationModelId(creationModelChoice.modelId)
  ) {
    refuseChatCreation("Chat creation model selection cannot be persisted.", "unavailable");
  }
  return {
    ...normalizedNewChatCfg(cfg, activeProjectPath),
    chatId: undefined,
    newChatRequestId: newChatRequestId ?? newChatCreationRequestId(),
    ...chatCreationModelConfig(creationModelChoice),
  };
}

function preventGatewaySetupDismissal(event: SyntheticEvent<HTMLDialogElement>): void {
  event.preventDefault();
}

export function GatewaySetupLoading({
  error,
  retry,
}: Readonly<DynamicOptionsLoadingProps>): ReactNode {
  const t = useTranslate();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const failed = error !== null && error !== undefined;
  useEffect((): (() => void) | undefined => {
    const dialog = dialogRef.current;
    if (dialog === null) return;

    if (!dialog.open) dialog.showModal();
    dialog.focus();

    return (): void => {
      if (dialog.open) dialog.close();
    };
  }, []);

  const recover = (): void => {
    if (retry !== undefined) {
      retry();
      return;
    }
    window.location.reload();
  };

  return (
    <div className="gw-setup-backdrop">
      <dialog
        ref={dialogRef}
        className={`gw-setup ${styles.gatewaySetupDialog}`}
        aria-modal="true"
        aria-labelledby="gw-setup-loading-title"
        aria-describedby="gw-setup-loading-description"
        aria-busy={!failed}
        tabIndex={-1}
        onCancel={preventGatewaySetupDismissal}
      >
        <div className="gw-form">
          <div className="gw-head">
            <h1 id="gw-setup-loading-title">{t("gatewaySetup.loading.title")}</h1>
            <p id="gw-setup-loading-description">{t("gatewaySetup.loading.description")}</p>
          </div>
          {failed ? (
            <div className="gw-error" role="alert">
              {t("gatewaySetup.loading.error")}
            </div>
          ) : (
            <div className="gw-pending" role="status" aria-live="polite">
              {t("common.loading")}
            </div>
          )}
          {failed ? (
            <div className="gw-actions">
              <button className="gw-submit" type="button" onClick={recover}>
                {t("common.retry")}
              </button>
            </div>
          ) : null}
        </div>
      </dialog>
    </div>
  );
}

export const GatewaySetupDialog = dynamic(
  () =>
    import("./modals/GatewaySetupDialog")
      .then((mod) => mod.GatewaySetupDialog)
      .catch(loadMissingSetup),
  { ssr: false, loading: GatewaySetupLoading },
);

export const CommandPalette = dynamic(
  () =>
    askedPart(
      import("./AppShellCommandPalette").then((mod) => mod.AppShellCommandPalette),
      (props) => {
        props.onClose();
      },
    ),
  { ssr: false, loading: () => null },
);

function FooterLoading(): ReactNode {
  return <div className="footer mono" aria-hidden="true" />;
}

// The status footer is not required to make the initial workspace interactive. Keep its stable
// layout slot in the shell while loading its health probe and window-palette implementation in a
// separate chunk, just like the other non-critical desktop controls below.
export const Footer = dynamic(() => askedPart(import("./Footer").then((mod) => mod.Footer)), {
  ssr: false,
  loading: FooterLoading,
});

export function LeftRailLoading({ error }: Readonly<DynamicOptionsLoadingProps>): ReactNode {
  if (error !== null && error !== undefined) throw error;
  return <div className="rail rail-left" aria-hidden="true" />;
}

// Owner decision 2026-12-12: the type-limit notice is reached only once a limit refused a window,
// so it stays out of the first-load chunk like the dialogs above (Issue #1207 initial-page budget).
export const WindowTypeLimitNotice = dynamic(
  () =>
    askedPart(
      import("./WindowTypeLimitNoticeView").then((mod) => mod.WindowTypeLimitNotice),
      (props) => {
        props.state.dismiss();
      },
    ),
  { ssr: false },
);

// Preserve the navigation's layout slot while the client shell loads its existing controls.
export const LeftRail = dynamic(() => askedPart(import("./LeftRail").then((mod) => mod.LeftRail)), {
  ssr: false,
  loading: LeftRailLoading,
});

// Issue #1207 (ADR-0042 D3.6) — the new-window dialog is reached only by an explicit gesture
// (`pending !== null`), exactly like the command palette and the gateway setup dialog above, so
// it must not sit in the first-load chunk. Its subtree includes the native file-dialog client. Loading it behind the same
// `next/dynamic(..., { ssr: false })` boundary keeps the initial
// desktop paint under the committed initialPageChunkGzipBytesCeiling.
export const NewWindowDialog = dynamic(
  () =>
    askedPart(
      import("./modals/NewWindowDialog").then((mod) => mod.NewWindowDialog),
      (props) => {
        props.onClose();
      },
    ),
  { ssr: false, loading: () => null },
);

const waiting = (title: string): ConnectionNotice => ({ tone: "warn", title });
// A step that succeeds answers the notice that was shown when it began, also when it found the
// source already connected (messages.html#hints). A notice the step raised itself stays.
// A Git comparison needs none of this: every accepted one sets the notice itself.
function answering<A extends unknown[], R>(
  shown: ConnectionNotice | null,
  setNotice: Dispatch<SetStateAction<ConnectionNotice | null>>,
  step: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    const result = await step(...args);
    if (result !== false) setNotice((notice) => (notice === shown ? null : notice));
    return result;
  };
}
export const SourceConnectionNotice = dynamic(
  () =>
    askedPart(
      import("./SourceConnectionNotice").then((mod) => mod.SourceConnectionNotice),
      (props) => {
        props.onDismiss();
      },
    ),
  { ssr: false },
);

// The readiness notice and the global failure's report action speak only once something failed, so
// they and their Support report code load after the first page (Issue #1207 initial-page budget).
// Keep the shared reload notice available even if the rest of the notice row went with the update.
export const ShellFailureNotices = dynamic(
  () =>
    import("./ShellFailureNotices").then((mod) => mod.ShellFailureNotices).catch(loadMissingNotice),
  { ssr: false },
);

// Optional startup notices retain their diagnostic without removing an already mounted desktop.
export const BrowserApprovalNotice = dynamic(
  () =>
    import("./browser/BrowserApprovalNotice")
      .then((module) => module.BrowserApprovalNotice)
      .catch((error: unknown) => leaveOutPart(error, "browser-approval")),
  { ssr: false, loading: () => null },
);
const BROWSER_APPROVAL_NOTICE = <BrowserApprovalNotice compact />;

// Issue #1207 (ADR-0042 D3.6) — the startup update notice renders nothing until its own preflight
// resolves, and it is gated on a workspace that has already loaded, so neither it nor the release
// copy catalog it carries belongs in the initial desktop paint.
export const UpdateStartupNotice = dynamic(
  () =>
    import("./update/UpdateStartupNotice")
      .then((mod) => mod.UpdateStartupNotice)
      .catch((error: unknown) => leaveOutPart(error, "update-startup")),
  { ssr: false, loading: () => null },
);

export function clearAppBootRecoveryReloadMarker(): void {
  try {
    const retries = window.sessionStorage.getItem(APP_BOOT_RECOVERY_RELOAD_KEY);
    if (retries === "1" || retries === "2") {
      reportClientDiagnostic(`[keiko] App boot recovered after ${retries} automatic reloads.`);
    }
    window.sessionStorage.removeItem(APP_BOOT_RECOVERY_RELOAD_KEY);
  } catch {
    // Session storage can be blocked; successful mount should still proceed.
  }
}

function topWindow(wins: readonly AppWindow[] | null): AppWindow | null {
  if (wins === null || wins.length === 0) return null;
  let best: AppWindow | null = null;
  for (const next of wins) {
    if (next.minimized === true) continue;
    if (best === null) {
      best = next;
      continue;
    }
    if (next.z > best.z) best = next;
  }
  return best;
}

function deriveOpenTools(wins: readonly AppWindow[] | null): ReadonlySet<string> {
  if (wins === null) return new Set<string>();
  const out = new Set<string>();
  for (const w of wins) {
    if (WIN_TYPES[w.type].tool === true) out.add(w.type);
  }
  return out;
}

/** How many Chat and Coding Workbench windows are open, for the Left Rail's launcher badges. */
function railOpenCounts(
  wins: readonly AppWindow[] | null,
  limit: number,
): { readonly chat: RailOpenCount; readonly coding: RailOpenCount } {
  let chat = 0;
  let coding = 0;
  for (const win of wins ?? []) {
    if (win.type === "chat") chat += 1;
    else if (win.type === "coding") coding += 1;
  }
  return { chat: { open: chat, limit }, coding: { open: coding, limit } };
}

function nonEmptyRoot(value: AppWindow["cfg"][string] | string | null): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function gitWindowRoot(win: AppWindow): string | undefined {
  const projectPath = nonEmptyRoot(win.cfg["projectPath"]);
  const workspaceRoot = nonEmptyRoot(win.cfg["workspaceRoot"]);
  if (projectPath !== undefined && workspaceRoot !== undefined && projectPath !== workspaceRoot) {
    return undefined;
  }
  return projectPath ?? workspaceRoot;
}

export function resolveSearchRoot(
  activeWorkspaceRoot: string | null,
  activeWindow: AppWindow | null,
): string | undefined {
  const workspaceRoot = nonEmptyRoot(activeWorkspaceRoot);
  if (workspaceRoot !== undefined) return workspaceRoot;
  if (activeWindow === null) return undefined;
  if (activeWindow.type === "files") {
    return nonEmptyRoot(activeWindow.cfg["resolvedRoot"]) ?? nonEmptyRoot(activeWindow.cfg["root"]);
  }
  if (activeWindow.type === "editor" || activeWindow.type === "search") {
    return nonEmptyRoot(activeWindow.cfg["root"]);
  }
  return activeWindow.type === "governedGit" ? gitWindowRoot(activeWindow) : undefined;
}

export function frontmostSearchRootOwner(wins: readonly AppWindow[] | null): AppWindow | null {
  if (wins === null) return null;
  let owner: AppWindow | null = null;
  for (const win of wins) {
    if (win.minimized === true || resolveSearchRoot(null, win) === undefined) continue;
    if (owner === null || win.z > owner.z) owner = win;
  }
  return owner;
}

function panelBindingRoot(
  wins: readonly AppWindow[] | null,
  panel: "search" | "governedGit",
): string | undefined {
  const win = wins
    ?.filter((candidate) => candidate.type === panel && candidate.minimized !== true)
    .sort((left, right) => right.z - left.z)[0];
  if (win === undefined) return undefined;
  return panel === "search" ? resolveSearchRoot(null, win) : gitWindowRoot(win);
}

export function openOrFocusSearchWindow(
  api: WorkspaceApi,
  root: string | undefined,
): string | null {
  // WorkspaceApi.add is the singleton-aware open/focus operation. Passing an explicit undefined
  // clears a stale persisted root, so an unowned or ambiguous Search fails visibly before routing.
  // It answers null when the window limit refused the window: nothing opened, nothing to focus.
  const id = api.add("search", { root });
  if (id !== null) requestWorkspaceSearchFocus();
  return id;
}

// Body-free: only the closed reason is reported, never the repository path, and once per
// remembered root rather than on every rail click.
const reportedGitReopenFallbacks = new Set<string>();

function reopenGitRoot(
  remembered: string | undefined,
  projects: Parameters<typeof decideGitReopen>[1],
  fallback: string | undefined,
): string | undefined {
  const decision = decideGitReopen(remembered, projects, fallback);
  if (
    remembered !== undefined &&
    decision.fallbackReason !== undefined &&
    !reportedGitReopenFallbacks.has(remembered)
  ) {
    reportedGitReopenFallbacks.add(remembered);
    reportClientDiagnostic(
      `Git window reopened on the active repository (${decision.fallbackReason}).`,
    );
  }
  return decision.root;
}

function pushPanelToggleUnlessNoop(
  undoStack: WorkspaceUndoStackApi,
  outcome: ToolToggleOutcome,
  action: WorkspaceUiAction,
): void {
  if (outcome !== "raise" && outcome !== "blocked") undoStack.push(action);
}

export function openShellTool(
  api: WorkspaceApi,
  panel: WindowType,
  opensSearch: boolean,
  opensProjectGit: boolean,
  searchRoot: string | undefined,
  projectRoot: string | undefined,
): ToolToggleOutcome {
  if (opensSearch) {
    return openOrFocusSearchWindow(api, searchRoot) === null ? "blocked" : "open";
  }
  if (opensProjectGit) {
    const id = api.add("governedGit", {
      projectPath: projectRoot,
      rootBinding: projectRoot === undefined ? undefined : "coding-repository",
    });
    return id === null ? "blocked" : "open";
  }
  return api.toggleTool(panel);
}

// GEN-PERF-WORKSPACE-008 — cheap signature of exactly the window fields the
// always-mounted chrome renders: LeftRail/RightRail read the tool-membership set
// and Footer reads id/type/minimized/max/z (cfg identity is covered separately by
// useLinkRevision). `ws.wins` gets a fresh array identity on every drag/resize rAF
// frame, so keying the chrome props on it defeated their React.memo for the whole
// gesture; keying on this signature keeps their identities until a field the
// chrome actually shows changes. Exported for tests.
export function chromeWindowsSignatureOf(wins: readonly AppWindow[] | null): string {
  if (wins === null) return "";
  return wins
    .map(
      (w) =>
        `${w.id}:${w.type}:${w.minimized === true ? "1" : "0"}:${w.max ? "1" : "0"}:${String(w.z)}`,
    )
    .join("|");
}

// uiux-fix F008 C043/C118 — derive the header status pill from the real session state instead of
// a hardcoded "connected" literal. Exported for unit tests.
export function headerStatus(args: {
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly hasProject: boolean;
  readonly projectAvailable: boolean;
  readonly noEligibleModels: boolean;
}): { readonly label: string; readonly tone: HeaderStatusTone } {
  if (args.loading) return { label: "Connecting", tone: "warn" };
  if (args.error !== undefined || (args.hasProject && !args.projectAvailable)) {
    return { label: "Disconnected", tone: "danger" };
  }
  if (!args.hasProject || args.noEligibleModels) return { label: "Setup required", tone: "warn" };
  return { label: "Connected", tone: "ok" };
}

// `/\/+$/u`, `/^\/+/u`, `/^\/+|\/+$/gu`, and `/^\/+$/u` (leading/trailing slash-run stripping,
// used throughout this file) each chain a quantified character class directly against an anchor
// with nothing fixed in between — SonarCloud's S8786 flags that shape regardless of the fact that
// `^`/`$` anchoring already keeps real-world matching linear. These scans reproduce the identical
// "strip a run of `/` at the start and/or end, nothing in the middle" behavior with no regex.
function stripLeadingSlashRun(value: string): string {
  let start = 0;
  while (start < value.length && value.charAt(start) === "/") start += 1;
  return value.slice(start);
}

function stripTrailingSlashRun(value: string): string {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === "/") end -= 1;
  return value.slice(0, end);
}

function isOnlySlashes(value: string): boolean {
  return value.length > 0 && stripLeadingSlashRun(value).length === 0;
}

function connectedScopeKey(scope: ChatConnectedScope | null): string | null {
  return chatConnectedScopeIdentity(scope);
}

function missingFilesScopeOwnership(
  connection: Connection | undefined,
  previousScope: ChatConnectedScope | null,
  nextScope: ChatConnectedScope,
  canonicalScopes: readonly ChatConnectedScope[],
): boolean {
  return (
    connection?.boundScopeElided === true &&
    previousScope === null &&
    !filesScopeOwnershipProvenAbsent(connection, canonicalScopes) &&
    canonicalScopes.length > 0 &&
    !isScopeConnected(canonicalScopes, nextScope)
  );
}

function filesScopeOwnershipProvenAbsent(
  connection: Connection | undefined,
  canonicalScopes: readonly ChatConnectedScope[],
): boolean {
  const fingerprint = connection?.boundScopeFingerprint;
  return (
    connection?.boundScopeElided === true &&
    isConnectedScopeFingerprint(fingerprint) &&
    !canonicalScopes.some((scope) => connectedScopeFingerprint(scope) === fingerprint)
  );
}

function filesScopeOwnershipEvidence(
  connection: Connection | undefined,
  scopes: readonly ChatConnectedScope[],
): { sourceCount: number; candidateCount: number; bindingFingerprint?: string } {
  const fingerprint = connection?.boundScopeFingerprint;
  if (!isConnectedScopeFingerprint(fingerprint))
    return { sourceCount: scopes.length, candidateCount: 0 };
  return {
    sourceCount: scopes.length,
    candidateCount: scopes.filter((scope) => connectedScopeFingerprint(scope) === fingerprint)
      .length,
    bindingFingerprint: fingerprint,
  };
}

function reportFilesOwnershipDecision(
  attempt: ChatMutationAttempt,
  connection: Connection | undefined,
  scopes: readonly ChatConnectedScope[],
): void {
  if (connection?.boundScopeElided !== true) return;
  const evidence = filesScopeOwnershipEvidence(connection, scopes);
  if (evidence.bindingFingerprint === undefined) return;
  reportFilesScopeDecision(attempt.correlationId, {
    decision: evidence.candidateCount === 0 ? "fingerprint-absent" : "restored",
    ...evidence,
  });
}

function reportMissingTeardownOwnership(
  attempt: ChatMutationAttempt,
  connection: Connection | undefined,
  scopes: readonly ChatConnectedScope[],
): boolean {
  const released = scopes.length === 0 || filesScopeOwnershipProvenAbsent(connection, scopes);
  reportFilesScopeDecision(attempt.correlationId, {
    decision: released ? "released" : "blocked-ambiguous",
    ...filesScopeOwnershipEvidence(connection, scopes),
  });
  if (!released)
    reportGroundingMutationFailure(
      "Files scope ownership unavailable",
      new Error("Scope ownership is not proven"),
      attempt.correlationId,
    );
  return released;
}

function currentFilesOwnedScope(
  connection: Connection | undefined,
  observedFingerprint: string | undefined,
  previousScope: ChatConnectedScope | null,
  canonicalScopes: readonly ChatConnectedScope[],
): ChatConnectedScope | null {
  const restored = restoredConnectionScope(connection, canonicalScopes);
  return observedFingerprint === connection?.boundScopeFingerprint
    ? (previousScope ?? restored)
    : restored;
}

function filesScopeOwnerKey(
  chatWindowId: string,
  target: ChatBindingTarget | undefined,
  scope: ChatConnectedScope | undefined,
): string | undefined {
  const fingerprint = scope === undefined ? undefined : connectedScopeFingerprint(scope);
  if (target?.sourceWindowId === undefined || fingerprint === undefined) return undefined;
  return `${chatWindowId}:${target.sourceWindowId}:${fingerprint}`;
}

interface FilesPatchAcknowledgement {
  persistenceEntered?: boolean;
  chat?: Chat;
  scope?: ChatConnectedScope;
}

interface ConfirmedGroundingChat {
  readonly chat: Chat;
  readonly correlationId: string | undefined;
}

interface FilesAcknowledgementEvidence {
  readonly confirmed: ConfirmedGroundingChat | undefined;
  readonly fingerprints: Map<string, string | undefined>;
}

function captureCanonicalFilesAcknowledgement(
  acknowledgement: FilesPatchAcknowledgement,
  chat: Chat,
  scopes: readonly ChatConnectedScope[],
  nextScope: ChatConnectedScope,
  correlationId: string,
): ConfirmedGroundingChat {
  acknowledgement.chat = chat;
  const acceptedScope = scopes.find((scope) => isScopeConnected([scope], nextScope));
  if (acceptedScope !== undefined) acknowledgement.scope = acceptedScope;
  return { chat, correlationId: acceptedScope === undefined ? undefined : correlationId };
}

function sameScopeSnapshot(a: ChatConnectedScope, b: ChatConnectedScope): boolean {
  if (a.connectedAtMs !== b.connectedAtMs) return false;
  if (a.root === undefined || b.root === undefined) {
    // Exact unchanged PATCH state only; a rootless snapshot never establishes binding ownership.
    return (
      a.root === b.root &&
      a.kind === b.kind &&
      JSON.stringify(a.relativePaths) === JSON.stringify(b.relativePaths)
    );
  }
  return isScopeConnected([a], b);
}

/** Attribute canonicalization only to this exact PATCH, preserving all other requested scopes. */
function canonicalFilesPatchScope(
  submitted: readonly ChatConnectedScope[],
  requested: ChatConnectedScope,
  response: Chat,
): ChatConnectedScope | undefined {
  const scopes = effectiveScopes(response);
  const candidates = scopes.filter(
    (scope) =>
      scope.root !== undefined &&
      scope.connectedAtMs === requested.connectedAtMs &&
      isScopeConnected([scope], { ...requested, root: scope.root }),
  );
  if (candidates.length !== 1) return undefined;
  const accepted = candidates[0];
  if (accepted === undefined) return undefined;
  if (submitted.filter((scope) => sameScopeSnapshot(scope, requested)).length !== 1)
    return undefined;
  const others = submitted.filter((scope) => !sameScopeSnapshot(scope, requested));
  const responseOthers = scopes.filter((scope) => scope !== accepted);
  if (!responseOthers.every((scope) => others.some((other) => sameScopeSnapshot(scope, other))))
    return undefined;
  if (
    !others.every(
      (scope) =>
        isScopeConnected([accepted], scope) ||
        responseOthers.some((other) => sameScopeSnapshot(scope, other)),
    )
  )
    return undefined;
  return accepted;
}

function captureFilesPatchAcknowledgement(
  acknowledgement: FilesPatchAcknowledgement,
  submitted: readonly ChatConnectedScope[],
  requested: ChatConnectedScope,
  chat: Chat,
): boolean {
  acknowledgement.chat = chat;
  const accepted = canonicalFilesPatchScope(submitted, requested, chat);
  if (accepted === undefined) return false;
  acknowledgement.scope = accepted;
  return true;
}

function acknowledgeFilesScope(input: {
  readonly correlationId: string;
  readonly edgeKey: string;
  readonly connectionId: string | undefined;
  readonly chat: Chat | undefined;
  readonly nextScope: ChatConnectedScope;
  readonly connections: readonly Connection[];
  readonly scopes: Map<string, ChatConnectedScope>;
  readonly fingerprints: Map<string, string | undefined>;
  readonly correlations: Map<string, string>;
}): boolean {
  const canonicalScopes = input.chat === undefined ? [] : effectiveScopes(input.chat);
  const acknowledged = canonicalScopes.find((scope) => isScopeConnected([scope], input.nextScope));
  if (acknowledged === undefined) {
    reportFilesScopeDecision(input.correlationId, { decision: "ack-missing" });
    return false;
  }
  input.scopes.set(input.edgeKey, acknowledged);
  input.correlations.set(input.edgeKey, input.correlationId);
  reportFilesScopeDecision(input.correlationId, {
    decision: "acknowledged",
    sourceCount: canonicalScopes.length,
    candidateCount: 1,
    bindingFingerprint: connectedScopeFingerprint(acknowledged),
  });
  if (input.connectionId !== undefined) {
    input.fingerprints.set(
      input.connectionId,
      input.connections.find((edge) => edge.id === input.connectionId)?.boundScopeFingerprint,
    );
  }
  return true;
}

function applyAcknowledgedFilesConnection(
  accepted: boolean,
  target: ChatBindingTarget,
  connection: Connection,
  requested: ChatConnectedScope,
  acknowledgements: ReadonlyMap<string, ChatConnectedScope>,
  api: WorkspaceApi,
): void {
  const acknowledged = acknowledgements.get(`${connection.id}\u0000${target.conversationId}`);
  if (accepted && target.isCurrent() && acknowledged !== undefined) {
    if (requested.root === acknowledged.root) api.updateConnBoundScope(connection.id, acknowledged);
    else api.updateConnBoundScope(connection.id, acknowledged, requested);
  }
}

function filesScopeAlreadyCanonical(
  canonicalScopes: readonly ChatConnectedScope[],
  nextScope: ChatConnectedScope,
  ownedScope: ChatConnectedScope | null,
): boolean {
  return (
    isScopeConnected(canonicalScopes, nextScope) &&
    (ownedScope === null || isScopeConnected([ownedScope], nextScope))
  );
}

function filesBindingTargetIsCurrent(
  connections: readonly Connection[],
  windows: readonly AppWindow[] | null | undefined,
  connection: Connection,
  chatWindowId: string,
  conversationId: string,
): boolean {
  const edgePresent = connections.some(
    (edge) => edge.id === connection.id && edge.a === connection.a && edge.b === connection.b,
  );
  const currentId = mountedChatConversationId(windows, chatWindowId);
  return edgePresent && currentId === conversationId;
}

function mountedChatConversationId(
  windows: readonly AppWindow[] | null | undefined,
  windowId: string,
): string | undefined {
  const window = windows?.find((candidate) => candidate.id === windowId);
  if (window?.type !== "chat") return undefined;
  return chatIdFromWindow(window) ?? chatWindowRuntimeTarget(windowId)?.conversationId;
}

function pruneReleasedFilesConnections(
  released: Set<string>,
  liveEdges: ReadonlySet<string>,
): void {
  for (const id of released) if (!liveEdges.has(id)) released.delete(id);
}

function filesRequestWasSuperseded(
  input: FilesScopeRequest,
  requests: ReadonlyMap<string, symbol>,
): boolean {
  const superseded =
    input.automatic && input.edgeKey !== undefined && requests.get(input.edgeKey) !== input.request;
  if (superseded)
    reportFilesScopeDecision(input.attempt.correlationId, { decision: "request-superseded" });
  return superseded;
}

function pruneFilesAcknowledgements<T>(
  acknowledgements: Map<string, T>,
  liveEdges: ReadonlySet<string>,
): void {
  for (const key of acknowledgements.keys()) {
    if (!liveEdges.has(key.split("\u0000")[0] ?? "")) acknowledgements.delete(key);
  }
}

function captureFullFilesAcknowledgement(
  connection: Connection,
  conversationId: string,
  bound: ChatConnectedScope,
  acknowledgements: Map<string, ChatConnectedScope>,
  correlations: Map<string, string>,
  evidence: FilesAcknowledgementEvidence | undefined,
): void {
  const edgeKey = `${connection.id}\u0000${conversationId}`;
  if (evidence === undefined || acknowledgements.has(edgeKey)) return;
  const confirmed = evidence.confirmed;
  if (
    confirmed?.correlationId === undefined ||
    confirmed.chat.id !== conversationId ||
    !isConnectedScopeFingerprint(connection.boundScopeFingerprint) ||
    connectedScopeFingerprint(bound) !== connection.boundScopeFingerprint
  )
    return;
  const candidates = effectiveScopes(confirmed.chat).filter(
    (scope) => connectedScopeFingerprint(scope) === connection.boundScopeFingerprint,
  );
  if (candidates.length !== 1) return;
  acknowledgeFilesScope({
    correlationId: confirmed.correlationId,
    edgeKey,
    connectionId: connection.id,
    chat: confirmed.chat,
    nextScope: bound,
    connections: [connection],
    scopes: acknowledgements,
    fingerprints: evidence.fingerprints,
    correlations,
  });
}

function retainUnchangedFilesConnection(
  connection: Connection,
  conversationId: string,
  nextScope: ChatConnectedScope,
  acknowledgements: Map<string, ChatConnectedScope>,
  correlations: Map<string, string>,
  api: WorkspaceApi,
  evidence?: FilesAcknowledgementEvidence,
): boolean {
  if (chatScopeSourceTransition(conversationId, connection.id) === "failed") return false;
  const bound = boundScopeOf(connection);
  if (bound !== null && connectedScopeKey(bound) === connectedScopeKey(nextScope)) {
    captureFullFilesAcknowledgement(
      connection,
      conversationId,
      bound,
      acknowledgements,
      correlations,
      evidence,
    );
    return true;
  }
  const key = `${connection.id}\u0000${conversationId}`;
  const acknowledged = acknowledgements.get(key);
  if (
    connection.boundScopeElided !== true ||
    acknowledged === undefined ||
    !isConnectedScopeFingerprint(connection.boundScopeFingerprint) ||
    connectedScopeFingerprint(acknowledged) !== connection.boundScopeFingerprint ||
    connectedScopeKey(acknowledged) !== connectedScopeKey(nextScope)
  )
    return false;
  reportFilesScopeDecision(
    newClientCorrelationId(),
    { decision: "automatic-suppressed" },
    correlations.get(key),
  );
  api.updateConnBoundScope(connection.id, acknowledged);
  return true;
}

function automaticFilesAmbiguityIdentity(
  connection: Connection,
  chat: Chat,
  nextScope: ChatConnectedScope,
): string {
  return JSON.stringify([
    connection.a,
    connection.b,
    connection.boundChatWindowId,
    connection.boundRoot,
    connection.boundScopeKind,
    connection.boundRelativePath,
    connection.boundScopeElided,
    connection.boundScopeFingerprint,
    chat.id,
    chat.groundingScopeIdentity,
    connectedScopeKey(nextScope),
    effectiveScopes(chat).map((scope) => [scope.kind, scope.root, scope.relativePaths]),
  ]);
}

function rememberAutomaticFilesAmbiguity(
  warnings: Map<string, string>,
  connection: Connection | undefined,
  chat: Chat,
  nextScope: ChatConnectedScope,
  automatic: boolean,
): boolean {
  if (!automatic || connection === undefined) return true;
  const identity = automaticFilesAmbiguityIdentity(connection, chat, nextScope);
  if (warnings.get(connection.id) === identity) return false;
  warnings.set(connection.id, identity);
  return true;
}

function reconcileFilesAcknowledgementFingerprints(
  connections: readonly Connection[],
  acknowledgements: Map<string, ChatConnectedScope>,
  observed: Map<string, string | undefined>,
  correlations: Map<string, string>,
): void {
  for (const connection of connections) {
    const fingerprint = connection.boundScopeFingerprint;
    if (observed.has(connection.id) && observed.get(connection.id) !== fingerprint) {
      invalidateChangedFilesAcknowledgements(connection, acknowledgements, correlations);
    }
    observed.set(connection.id, fingerprint);
  }
  const liveEdges = new Set(connections.map((connection) => connection.id));
  for (const id of observed.keys()) if (!liveEdges.has(id)) observed.delete(id);
}

function invalidateChangedFilesAcknowledgements(
  connection: Connection,
  acknowledgements: Map<string, ChatConnectedScope>,
  correlations: Map<string, string>,
): void {
  for (const [key, scope] of acknowledgements) {
    if (
      !key.startsWith(`${connection.id}\u0000`) ||
      connectedScopeFingerprint(scope) === connection.boundScopeFingerprint
    )
      continue;
    acknowledgements.delete(key);
    const parentCorrelationId = correlations.get(key);
    correlations.delete(key);
    reportFilesScopeDecision(
      newClientCorrelationId(),
      {
        decision: "ack-invalidated",
        candidateCount: 1,
        ...(isConnectedScopeFingerprint(connection.boundScopeFingerprint)
          ? { bindingFingerprint: connection.boundScopeFingerprint }
          : {}),
      },
      parentCorrelationId,
    );
  }
}

function ownedTeardownScope(
  connection: Connection | undefined,
  conversationId: string,
  canonicalScopes: readonly ChatConnectedScope[],
  trigger: ChatConnectedScope,
  acknowledgements: ReadonlyMap<string, ChatConnectedScope>,
): ChatConnectedScope | null {
  if (connection?.boundScopeElided !== true) return trigger;
  const acknowledged = acknowledgements.get(`${connection.id}\u0000${conversationId}`);
  if (
    isConnectedScopeFingerprint(connection.boundScopeFingerprint) &&
    (acknowledged === undefined ||
      connectedScopeFingerprint(acknowledged) !== connection.boundScopeFingerprint)
  ) {
    return restoredConnectionScope(connection, canonicalScopes);
  }
  return acknowledged ?? restoredConnectionScope(connection, canonicalScopes);
}

// S3358 — prefer the bind-time snapshot on the Connection; fall back to whichever
// endpoint is the chat window. Mirrors connectionChatWindowId in useWorkspace.ts.
// GEN-UI-A11Y-003 — applies/removes the background modal lock on `.app`. Exported for the direct
// unit test: the ORDER is load-bearing. Focus must leave the background before aria-hidden lands,
// because Chrome refuses (and logs a violation for) aria-hidden on an ancestor of the focused
// element — exactly the state right after clicking the FAB that opened the dialog. The dialog's
// own mount focus then takes over; blurring here never steals focus from outside the background.
export function applyBackgroundModalLock(background: HTMLElement, locked: boolean): void {
  if (!locked) {
    background.removeAttribute("inert");
    background.removeAttribute("aria-hidden");
    return;
  }
  const active = background.ownerDocument.activeElement;
  if (active instanceof HTMLElement && background.contains(active)) {
    active.blur();
  }
  background.setAttribute("inert", "");
  background.setAttribute("aria-hidden", "true");
}

export function chatWindowIdOf(conn: Connection, a: AppWindow, b: AppWindow): string | null {
  if (conn.boundChatWindowId !== undefined) return conn.boundChatWindowId;
  if (a.type === "chat") return a.id;
  if (b.type === "chat") return b.id;
  return null;
}

function chatIdFromWindow(win: AppWindow | undefined): string | undefined {
  if (win?.type !== "chat") return undefined;
  const value = win.cfg["chatId"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function chatWindowConversationIds(windows: readonly AppWindow[]): Map<string, string | undefined> {
  const conversations = new Map<string, string | undefined>();
  for (const window of windows) {
    if (window.type === "chat") conversations.set(window.id, chatIdFromWindow(window));
  }
  return conversations;
}

export function persistedChatProjectPath(win: AppWindow | undefined): string | undefined {
  if (win?.type !== "chat") return undefined;
  const value = win.cfg["projectPath"];
  if (typeof value !== "string") return undefined;
  return value.trim().length > 0 ? value : undefined;
}

class ChatBindingCompensationFailure extends Error {
  constructor(
    cause?: unknown,
    readonly correlationId?: string,
  ) {
    super("Chat binding compensation failed.", { cause });
  }
}
class ChatMutationFailure extends Error {
  constructor(
    cause: unknown,
    readonly correlationId: string,
  ) {
    super("Chat grounding mutation failed.", { cause });
  }
}

class ChatMutationTimeoutFailure extends Error {
  constructor(readonly correlationId: string) {
    super("Chat grounding mutation timed out.");
  }
}

interface ChatMutationQueue {
  readonly blocked: Map<string, GroundingMutationBlock>;
  readonly tails: Map<string, Promise<void>>;
}

type GroundingMutationSurface = NonNullable<ClientFilesScopeDecision["mutationSurface"]>;
interface GroundingMutationBlock {
  readonly correlationId: string;
  readonly surface: GroundingMutationSurface;
  rejectionCount: number;
}

interface FilesScopeUnbindInput {
  readonly chatWindowId: string;
  readonly scope: ChatConnectedScope;
  readonly target: ChatUnbindTarget | undefined;
  readonly connectionId: string | undefined;
}

interface FilesScopeRequest {
  acknowledgement?: FilesPatchAcknowledgement;
  chatWindowId: string;
  nextScope: ChatConnectedScope;
  previousScope: ChatConnectedScope | null;
  attempt: ChatMutationAttempt;
  target: ChatBindingTarget | undefined;
  connectionId: string | undefined;
  automatic: boolean;
  edgeKey: string | undefined;
  chatKey: string;
  request: symbol;
}

interface ChatMutationAttempt {
  readonly correlationId: string;
  readonly surface: GroundingMutationSurface;
  readonly isCurrent: () => boolean;
  readonly renewBudget: () => void;
}

type ChatLookupTarget = ChatBindingTarget | ChatUnbindTarget;

type FilesScopeIntentInput = Pick<
  FilesScopeRequest,
  "chatWindowId" | "chatKey" | "target" | "connectionId" | "nextScope"
> & { readonly acknowledgement: FilesPatchAcknowledgement };

function latestGroundingChat(
  sessionChat: Chat | undefined,
  confirmed: Chat | undefined,
): Chat | undefined {
  if (confirmed === undefined) return sessionChat;
  return sessionChat === undefined || confirmed.updatedAt >= sessionChat.updatedAt
    ? confirmed
    : sessionChat;
}

function runtimeProjectPathForChat(chatWindowId: string, chatId: string): string | undefined {
  const runtimeTarget = chatWindowRuntimeTarget(chatWindowId);
  return runtimeTarget?.conversationId === chatId ? runtimeTarget.projectPath : undefined;
}

export const CHAT_MUTATION_TIMEOUT_MS = 15_000;

function groundingFailureIdentity(
  error: unknown,
  attemptCorrelationId?: string,
): Pick<ClientDiagnosticMeta, "correlationId" | "parentCorrelationId"> {
  const requestCorrelationId = correlationIdOf(error);
  return {
    correlationId: requestCorrelationId ?? attemptCorrelationId,
    ...(requestCorrelationId !== undefined &&
    attemptCorrelationId !== undefined &&
    requestCorrelationId !== attemptCorrelationId
      ? { parentCorrelationId: attemptCorrelationId }
      : {}),
  };
}

function reportGroundingMutationFailure(
  message: string,
  error: unknown,
  originalCorrelationId?: string,
): void {
  if (error instanceof ChatBindingCompensationFailure && error.cause !== undefined) {
    reportGroundingMutationFailure(
      message,
      error.cause,
      originalCorrelationId ?? error.correlationId,
    );
    return;
  }
  const identity = groundingFailureIdentity(error, originalCorrelationId);
  const summary = `[keiko] ${message}: ${clientErrorSummary(error)}`;
  if (originalCorrelationId === undefined) {
    reportClientDiagnostic(summary, identity.correlationId === undefined ? undefined : identity);
    return;
  }
  reportClientDiagnostic(summary, {
    ...identity,
    kind: "other",
    errorKind: error instanceof ChatMutationTimeoutFailure ? "timeout" : bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

// "gone" is only what the server positively says; "unknown" proves nothing. A closed chat is
// deleted softly and can be restored, so it still exists and its sources are released by a write.
type ChatForWindow = Chat | "gone" | "unknown";

function reportReleaseWithoutChat(correlationId: string): void {
  reportClientDiagnostic("[keiko] Chat source released: the chat no longer exists", {
    correlationId,
    kind: "other",
  });
}

class ChatLookupFailure extends Error {
  readonly correlationId: string | undefined;

  constructor(cause: unknown) {
    super("Chat lookup failed.", { cause });
    this.name = "ChatLookupFailure";
    this.correlationId = correlationIdOf(cause);
  }
}

function reportChatLookupFailure(error: ChatLookupFailure, attemptCorrelationId?: string): void {
  reportClientDiagnostic("[keiko] Chat lookup failed: ChatLookupFailure", {
    kind: "other",
    ...groundingFailureIdentity(
      error,
      attemptCorrelationId ?? error.correlationId ?? newClientCorrelationId(),
    ),
    errorKind: bffRequestErrorKind(error.cause),
    errorEvidence: clientErrorEvidence(error.cause),
  });
}

function chatLookupTargetIsCurrent(target: ChatLookupTarget | undefined): boolean {
  return target === undefined || !("isCurrent" in target) || target.isCurrent();
}

function chatLookupRequiresMountedWindow(target: ChatLookupTarget | undefined): boolean {
  return target !== undefined && "isCurrent" in target;
}

function groundingMutationFailureKey(
  error: unknown,
  mutationFailedKey:
    | "chat.grounding.connectSourceFailed"
    | "chat.grounding.connectKnowledgeFailed"
    | "chat.grounding.connectGitChangeFailed"
    | "scope.disconnect.error",
  attemptCorrelationId?: string,
): "chat.grounding.recoveryRequired" | "chat.grounding.timeoutBlocked" | typeof mutationFailedKey {
  if (error instanceof ChatMutationFailure)
    return groundingMutationFailureKey(error.cause, mutationFailedKey, error.correlationId);
  if (error instanceof ChatLookupFailure) {
    reportChatLookupFailure(error, attemptCorrelationId);
    return mutationFailedKey;
  }
  if (error instanceof ChatBindingCompensationFailure) {
    reportGroundingMutationFailure(
      "Chat binding compensation failed",
      error,
      attemptCorrelationId ?? error.correlationId,
    );
    return "chat.grounding.recoveryRequired";
  }
  if (error instanceof ChatMutationTimeoutFailure) {
    reportGroundingMutationFailure(
      "Chat grounding timeout",
      error,
      attemptCorrelationId ?? error.correlationId,
    );
    return "chat.grounding.timeoutBlocked";
  }
  reportGroundingMutationFailure("Chat grounding mutation failed", error, attemptCorrelationId);
  return mutationFailedKey;
}

async function persistScopeSnapshot<T>(
  persist: (
    id: string,
    scopes: readonly T[] | null,
    expectedIdentity?: string,
    correlationId?: string,
  ) => Promise<{ readonly chat: Chat }>,
  chatId: string,
  scopes: readonly T[],
  expectedIdentity: string | undefined,
  correlationId: string,
): Promise<{ readonly chat: Chat }> {
  const next = scopes.length > 0 ? scopes : null;
  return persist(chatId, next, expectedIdentity, correlationId);
}

function isGroundingScopeConflict(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 409 && error.code === "GROUNDING_SCOPE_CHANGED"
  );
}

async function retryGroundingScopeIntent(
  mutation: () => Promise<boolean>,
  attempt: ChatMutationAttempt,
): Promise<boolean> {
  try {
    return await mutation();
  } catch (error: unknown) {
    if (!isGroundingScopeConflict(error) || !attempt.isCurrent()) throw error;
    attempt.renewBudget();
    reportFilesScopeDecision(attempt.correlationId, {
      decision: "conflict-retried",
      mutationSurface: attempt.surface,
    });
    return mutation();
  }
}

async function persistCurrentChatScopes<T>(
  target: ChatLookupTarget | undefined,
  attempt: ChatMutationAttempt,
  chatId: string,
  previous: readonly T[],
  next: readonly T[],
  persist: (
    id: string,
    scopes: readonly T[] | null,
    expectedIdentity?: string,
    correlationId?: string,
  ) => Promise<{ readonly chat: Chat }>,
  confirmation: {
    readonly remember: (chat: Chat) => void;
    readonly expectedIdentity?: string | undefined;
    readonly chat?: Chat;
    readonly refreshed?: (chat: Chat) => void;
    readonly observed?: (chat: Chat) => void;
  },
): Promise<Chat | undefined> {
  const { remember, expectedIdentity } = confirmation;
  if (!attempt.isCurrent() || !chatLookupTargetIsCurrent(target)) return undefined;
  const mutation = (): Promise<{ readonly chat: Chat }> =>
    persistScopeSnapshot(persist, chatId, next, expectedIdentity, attempt.correlationId);
  const refresh = (chat: Chat): void => {
    remember(chat);
    if (attempt.isCurrent() && chatLookupTargetIsCurrent(target)) confirmation.refreshed?.(chat);
  };
  const response =
    confirmation.chat === undefined
      ? await mutation()
      : await withGroundingScopeRefresh(confirmation.chat, mutation, refresh);
  confirmation.observed?.(response.chat);
  remember(response.chat);
  if (attempt.isCurrent() && chatLookupTargetIsCurrent(target)) return response.chat;
  try {
    const compensation = await persistScopeSnapshot(
      persist,
      chatId,
      previous,
      expectedIdentity === undefined ? undefined : response.chat.groundingScopeIdentity,
      attempt.correlationId,
    );
    remember(compensation.chat);
  } catch {
    throw new ChatBindingCompensationFailure();
  }
  return undefined;
}

export async function mutationWithTimeout<T>(
  mutation: (attempt: ChatMutationAttempt) => Promise<T>,
  onTimeout: () => void,
  onLateSuccess: () => void,
  correlationId: string,
  surface: GroundingMutationSurface = "files",
): Promise<T> {
  let timeoutId: number | undefined;
  let current = true;
  let renewBudget = (): void => undefined;
  const timeout = new Promise<never>((_resolve, reject): void => {
    renewBudget = (): void => {
      if (!current) return;
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      timeoutId = window.setTimeout((): void => {
        current = false;
        onTimeout();
        reject(new ChatMutationTimeoutFailure(correlationId));
      }, CHAT_MUTATION_TIMEOUT_MS);
    };
    renewBudget();
  });
  const attempt: ChatMutationAttempt = {
    correlationId,
    surface,
    isCurrent: (): boolean => current,
    renewBudget,
  };
  const pending = Promise.resolve().then(() => mutation(attempt));
  void pending.then(
    (): void => {
      if (!current) onLateSuccess();
    },
    (error: unknown): void => {
      if (!current && !(error instanceof ChatBindingCompensationFailure)) onLateSuccess();
      if (!current)
        reportGroundingMutationFailure("Late chat grounding mutation failed", error, correlationId);
    },
  );
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  }
}

async function serializeChatMutation<T>(
  queue: ChatMutationQueue,
  chatKey: string,
  mutation: (attempt: ChatMutationAttempt) => Promise<T>,
  surface: GroundingMutationSurface = "files",
  correlationId = newClientCorrelationId(),
): Promise<T> {
  assertMutationQueueAvailable(queue, chatKey, correlationId, surface);
  const preceding = queue.tails.get(chatKey) ?? Promise.resolve();
  const execute = async (): Promise<T> => {
    assertMutationQueueAvailable(queue, chatKey, correlationId, surface);
    return mutationWithTimeout(
      mutation,
      (): void => {
        queue.blocked.set(chatKey, { correlationId, surface, rejectionCount: 0 });
        reportMutationQueueDecision(correlationId, surface, "timeout-blocked");
      },
      (): void => recoverMutationQueue(queue, chatKey, correlationId),
      correlationId,
      surface,
    );
  };
  const result = preceding.then(execute, execute);
  const settled = result.then(
    (): void => undefined,
    (): void => undefined,
  );
  queue.tails.set(chatKey, settled);
  void settled.then((): void => {
    if (queue.tails.get(chatKey) === settled) queue.tails.delete(chatKey);
  });
  return result.catch((cause: unknown): never => {
    throw new ChatMutationFailure(cause, correlationId);
  });
}

function reportMutationQueueDecision(
  correlationId: string,
  surface: GroundingMutationSurface,
  decision: "timeout-blocked" | "timeout-recovered" | "timeout-rejected",
  parentCorrelationId?: string,
  rejectionCount?: number,
): void {
  reportFilesScopeDecision(
    correlationId,
    {
      decision,
      mutationSurface: surface,
      ...(rejectionCount === undefined ? {} : { rejectionCount }),
    },
    parentCorrelationId,
  );
}

function recoverMutationQueue(
  queue: ChatMutationQueue,
  chatKey: string,
  correlationId: string,
): void {
  const block = queue.blocked.get(chatKey);
  if (block?.correlationId !== correlationId) return;
  queue.blocked.delete(chatKey);
  releaseObsoleteFailedChatScopeTransitions();
  reportMutationQueueDecision(
    correlationId,
    block.surface,
    "timeout-recovered",
    undefined,
    block.rejectionCount,
  );
}

function assertMutationQueueAvailable(
  queue: ChatMutationQueue,
  chatKey: string,
  correlationId: string,
  surface: GroundingMutationSurface,
): void {
  const block = queue.blocked.get(chatKey);
  if (block === undefined) return;
  block.rejectionCount += 1;
  reportMutationQueueDecision(correlationId, surface, "timeout-rejected", block.correlationId);
  throw new ChatMutationTimeoutFailure(correlationId);
}

function isConversationGroundingConnection(
  connection: Connection,
  chatWindowId: string,
  winsById: ReadonlyMap<string, AppWindow>,
): boolean {
  const otherWindowId = connection.a === chatWindowId ? connection.b : connection.a;
  const otherType = winsById.get(otherWindowId)?.type;
  return otherType === "files" || otherType === "connector" || otherType === "governedGit";
}

function relationshipPathForScope(scope: ChatConnectedScope): string | null {
  if (scope.root === undefined) return null;
  const firstRelativePath = scope.relativePaths[0];
  const relativePath =
    firstRelativePath === undefined
      ? undefined
      : stripLeadingSlashRun(firstRelativePath.replaceAll("\\", "/"));
  if (relativePath === undefined || relativePath.length === 0) return scope.root;
  const root = stripTrailingSlashRun(scope.root.replaceAll("\\", "/"));
  return `${root}/${relativePath}`;
}

async function compensateCommittedGitConnection(
  chat: Chat,
  relationshipId: string,
  attempt: ChatMutationAttempt,
  remember: (chat: Chat) => void,
): Promise<void> {
  try {
    await retryGroundingScopeIntent(async () => {
      const response = await fetchChats(chat.projectPath, attempt.correlationId, chat.id);
      const canonical = response.chats.find((candidate) => candidate.id === chat.id);
      if (canonical === undefined || canonical.status === "closed") return true;
      if (canonical.projectPath !== chat.projectPath) {
        throw new ApiError("CONTRACT_VALIDATION_FAILED", "Git compensation target changed.", 502);
      }
      const remaining = removeGitChangeScope(canonical.gitChangeScopes ?? [], relationshipId);
      if (remaining.length === (canonical.gitChangeScopes ?? []).length) return true;
      const restored = await updateChatGitChangeScopes(
        chat.id,
        remaining.length === 0 ? null : remaining,
        canonical.groundingScopeIdentity,
        attempt.correlationId,
      );
      remember(restored.chat);
      return true;
    }, attempt);
  } catch (error) {
    throw new ChatBindingCompensationFailure(error, attempt.correlationId);
  }
}

interface CommittedGitBinding {
  readonly original: Chat;
  readonly result: { readonly scope: ChatGitChangeScope; readonly chat?: Chat };
  readonly attempt: ChatMutationAttempt;
  readonly target: ChatLookupTarget | undefined;
  readonly latest: () => Chat | undefined;
  readonly remember: (chat: Chat) => void;
  readonly publish: (chat: Chat) => void;
  readonly warn: (confirmed: boolean) => void;
}

function gitBindingIsCurrent(input: CommittedGitBinding): boolean {
  return input.attempt.isCurrent() && chatLookupTargetIsCurrent(input.target);
}

async function settleCommittedGitBinding(
  input: CommittedGitBinding,
): Promise<ChatGitChangeScope | false> {
  const { original, result, attempt, remember } = input;
  attempt.renewBudget();
  const compensate = (): Promise<void> =>
    compensateCommittedGitConnection(original, result.scope.relationshipId, attempt, remember);
  if (!gitBindingIsCurrent(input)) {
    await compensate();
    return false;
  }
  const committed = await committedGitChat(original, result, attempt.correlationId);
  if (!gitBindingIsCurrent(input)) {
    await compensate();
    return false;
  }
  const latest = input.latest();
  const adopted =
    latest === undefined ? undefined : adoptableGitChat(original, latest, committed, result.scope);
  input.warn(committed.confirmed);
  if (adopted === undefined) {
    await compensate();
    return false;
  }
  if (committed.confirmed) remember(adopted);
  input.publish(adopted);
  return result.scope;
}

function removeGitChangeScope(
  current: readonly ChatGitChangeScope[],
  relationshipId: string,
): readonly ChatGitChangeScope[] {
  return current.filter((scope) => scope.relationshipId !== relationshipId);
}

// Root-relative file-identifier contract (Issue #1374). The editor-window cfg-persistence layer is
// single-sourced through @oscharko-dev/keiko-contracts, exactly like the editor open flow
// (EditorWidget / workspaceActions). A persisted cfg file id is resolved to a root-relative
// identifier under the window's `root`; an absolute-inside-root path is stripped, the root itself or
// an empty file maps to "" (no active file), and a path that cannot be relativized under the root
// (absolute-outside or a traversal escape) returns null and is DROPPED — never persisted. This
// closes the divergence where an absolute path could be written into the editor window cfg, which is
// the failure #1374 set out to prevent. Cfg persistence intentionally keeps the window's root rather
// than re-anchoring it, so `resolveWorkspaceFileIdentifier` is used here, not `selectWorkspaceFileTarget`.
function editorCfgRelativePath(root: string, file: string): string | null {
  // Filesystem-root ("/") workspace edge: every absolute path is "under" it, so strip the leading
  // slash. The contract folds a "/" root to empty/outside-root, so this one intentional, tested case
  // (a whole-disk editor root) is handled locally.
  if (isOnlySlashes(root.trim().replaceAll("\\", "/"))) {
    const comparableFile = file.trim().replaceAll("\\", "/");
    return comparableFile.length === 0 ? "" : stripLeadingSlashRun(comparableFile);
  }
  const resolution = resolveWorkspaceFileIdentifier(root, file);
  if (resolution.kind === "relative") return resolution.path;
  if (resolution.kind === "root" || resolution.kind === "empty") return "";
  return null;
}

function normalizeEditorOpenFiles(
  root: string,
  openFiles: unknown,
  activeFile: string,
): readonly string[] {
  const out: string[] = [];
  const add = (path: string): void => {
    const relative = editorCfgRelativePath(root, path);
    if (relative === null || relative.length === 0 || out.includes(relative)) return;
    out.push(relative);
  };
  if (Array.isArray(openFiles)) {
    for (const item of openFiles) {
      if (typeof item === "string") add(item);
    }
  }
  if (activeFile.length > 0) add(activeFile);
  return out;
}

export function normalizeEditorWindowCfg(cfg: Cfg): Cfg {
  const root = typeof cfg.root === "string" ? cfg.root.trim() : "";
  const file = typeof cfg.file === "string" ? cfg.file.trim() : "";
  if (root.length === 0) return cfg;
  const relativeFile = editorCfgRelativePath(root, file);
  const next: Cfg = { ...cfg, root };
  const normalizedOpenFiles = normalizeEditorOpenFiles(root, cfg.openFiles, relativeFile ?? "");
  // A non-relativizable file id (absolute-outside or escaping) is dropped, never persisted (#1374).
  if (relativeFile !== null && relativeFile.length > 0) {
    next.file = relativeFile;
  } else {
    delete next.file;
  }
  if (normalizedOpenFiles.length > 0) {
    next.openFiles = normalizedOpenFiles;
  } else {
    delete next.openFiles;
  }
  return next;
}

export function opensDirectlyFromPalette(type: WindowType): boolean {
  // The documentation browser opens straight into its working surface (empty location input); it has
  // no required pre-creation config, so it skips the New Window dialog like the connector.
  return type === "connector";
}

/** The server's parallel-session limit once `/api/health` answered with a valid one, else 5. */
function parallelSessionLimitOf(health: BackendHealth): number {
  const limit = health.state === "loaded" ? health.health.parallelSessionLimit : undefined;
  return isParallelSessionLimit(limit) ? limit : DEFAULT_PARALLEL_SESSION_LIMIT;
}

function focusCreatedWindow(id: string): void {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(`[data-window-id="${id}"]`);
    if (el === null) return;
    const target =
      el.querySelector<HTMLElement>("textarea, input, select, button, [tabindex]") ?? el;
    target.focus();
  });
}

function focusKnowledgeChatComposer(id: string): () => void {
  const intent = new AbortController();
  const initialFocus = document.activeElement;
  const selector = `[data-window-id="${CSS.escape(id)}"]`;
  let observedFrame = false;
  let focusedComposer: HTMLElement | null = null;
  const cancel = (): void => {
    intent.abort();
    observer.disconnect();
  };
  const focusWhenReady = (): void => {
    if (intent.signal.aborted) return;
    const frame = document.querySelector<HTMLElement>(selector);
    if (frame === null) return;
    if (!observedFrame) {
      observer.disconnect();
      observer.observe(frame, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-top", "hidden"],
      });
      observedFrame = true;
    }
    const focused = document.activeElement;
    const expectedFocus = focusedComposer ?? initialFocus;
    const movedFocus = focused !== expectedFocus && focused !== document.body;
    if (movedFocus) {
      cancel();
      return;
    }
    // Connecting the Pod briefly raises its canvas node. Wait for the workspace to raise the Chat.
    if (frame.dataset.top === "false") return;
    const composer = frame.querySelector<HTMLElement>("[data-markdown-composer]");
    if (composer === null || composer === focusedComposer) return;
    // Connecting the Pod can replace the editor after it received focus. Keep the intent while
    // the browser falls back to the body, and transfer it to the replacement editor.
    focusedComposer = composer;
    composer.focus();
  };
  // The Chat window can mount before its lazy composer. Keep the focus transfer scoped to the
  // opening gesture and yield it at the next interaction.
  const observer = new MutationObserver(focusWhenReady);
  const capture = { capture: true, signal: intent.signal };
  document.addEventListener("pointerdown", cancel, capture);
  document.addEventListener("keydown", cancel, capture);
  // Capturing blur here would also see the trigger's blur when focus moves into the Chat.
  window.addEventListener("blur", cancel, { signal: intent.signal });
  observer.observe(document.body, { childList: true, subtree: true });
  requestAnimationFrame(focusWhenReady);
  return cancel;
}

export function openModelSettingsPanel(api: WorkspaceApi): void {
  // add is the existing singleton-aware open/focus operation and records window lifecycle evidence.
  api.add("settings", { initialTab: "models" });
}

// S3358 — the two deep-linked tool routes each map to a fixed singleton window type.
export function deepLinkToolFor(path: string): "relationships" | "localKnowledge" | null {
  if (path === "/relationships") return "relationships";
  if (path === "/local-knowledge") return "localKnowledge";
  return null;
}

export function focusedModalOpener(): HTMLElement | null {
  const activeElement = document.activeElement;
  // `document.body` is the browser's no-focus sentinel, not a restore target. Capturing it would
  // make the modal cleanup skip its deterministic window/FAB fallback.
  return activeElement instanceof HTMLElement && activeElement !== document.body
    ? activeElement
    : null;
}

// The memory switch is read after the first page; MemoriaViva stays hidden until it reports, and
// for good while the interface does not offer it (#4846).
const MemoryAllowedProbe = dynamic(
  () => import("./MemoryAllowedProbe").then((mod) => mod.MemoryAllowedProbe),
  { ssr: false },
);

function AppShellInner(): ReactNode {
  const t = useTranslate();
  const { theme, toggle: toggleTheme } = useTheme();
  const [memoryAllowed, setMemoryAllowed] = useState(false);
  const session = useChatSession({ autoCreate: false });
  const currentChatSessionRef = useRef(session);
  currentChatSessionRef.current = session;
  // Issue #446 (ADR-0090) — the active task-workspace binding state machine. It is provided to the
  // whole shell so the Header switcher and every window's render context read one source of truth.
  const activeWorkspace = useActiveWorkspaceState();
  // A project the read surface refuses is never the root a shell shortcut starts in (#4371).
  const startingRoot = startingProjectRoot(session.activeProject ?? null) ?? undefined;
  const shortcutRoot = activeWorkspace.activeRoot ?? startingRoot;
  // Git is repository control, not task-worktree content. Opening it from shell chrome must therefore
  // use the selected repository root and must not borrow `activeWorkspace.activeRoot`.
  const [shellShortcutState, setShellShortcutState] = useState<ShellShortcutState>(
    EMPTY_SHELL_SHORTCUT_STATE,
  );
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    let active = true;
    void import("./shellShortcutState").then(({ subscribeShellShortcutState }) => {
      if (!active) return;
      cleanup = subscribeShellShortcutState(shortcutRoot, setShellShortcutState);
    });
    return (): void => {
      active = false;
      cleanup?.();
    };
  }, [shortcutRoot]);
  const wsRef = useRef<HTMLDivElement>(null);
  const wsWinsForBindingRef = useRef<readonly AppWindow[] | null>(null);
  const wsConnectionsForBindingRef = useRef<readonly Connection[]>([]);
  const acknowledgedFilesScopesRef = useRef(new Map<string, ChatConnectedScope>());
  const acknowledgedFilesCorrelationsRef = useRef(new Map<string, string>());
  const acknowledgedFilesFingerprintsRef = useRef(new Map<string, string | undefined>());
  const automaticFilesAmbiguitiesRef = useRef(new Map<string, string>());
  const releasedFilesConnectionsRef = useRef(new Set<string>());
  const filesScopeOwnedElsewhere = useCallback(
    (scope: ChatConnectedScope, conversationId: string, excludedConnectionId?: string): boolean =>
      excludedConnectionId !== undefined &&
      hasOtherFilesScopeOwner({
        scope,
        conversationId,
        excludedConnectionId,
        windows: wsWinsForBindingRef.current ?? [],
        connections: wsConnectionsForBindingRef.current,
        acknowledgedScopes: acknowledgedFilesScopesRef.current,
        releasedConnections: releasedFilesConnectionsRef.current,
        conversationForWindow: (windowId): string | undefined =>
          chatIdFromWindow(wsWinsForBindingRef.current?.find((window) => window.id === windowId)) ??
          chatWindowRuntimeTarget(windowId)?.conversationId,
      }),
    [],
  );
  // Operator-configurable grounding caps — fetched once on mount, fall back to compile-time
  // defaults until /api/config resolves (or if an older server omits effectiveGroundingLimits).
  const [groundingLimits, setGroundingLimits] = useState<GroundingLimits>(DEFAULT_GROUNDING_LIMITS);
  useEffect(() => {
    fetchConfig()
      .then((res) => setGroundingLimits(res.effectiveGroundingLimits))
      .catch(() => undefined);
  }, []);
  // Issue #446 — load the task-workspace inventory + active binding on launch, and re-read them
  // whenever the active project changes. The inventory itself spans every repository (the active
  // pointer is global, so a switch may target any of them); the project path only triggers the
  // re-read. Best-effort: a server without the binding routes degrades to an empty inventory and
  // an unbound state (the switcher then shows "no active workspace").
  const refreshActiveWorkspace = useEffectEvent((): void => {
    void activeWorkspace.refresh();
  });
  const activeProjectPath = session.activeProject?.path;
  useEffect(() => {
    refreshActiveWorkspace();
  }, [activeProjectPath]);
  // Release 0.2.0 — user-visible feedback when a connect gesture is rejected. Cleared by the next
  // accepted bind, never by a timer; the level follows the state (messages.html#mapping).
  const [sourceConnectionNotice, setSourceConnectionNotice] = useState<ConnectionNotice | null>(
    null,
  );
  const [unownedFilesConnectionId, setUnownedFilesConnectionId] = useState<string | null>(null);
  const rejectForLimit = useCallback(
    (connectedCount: number, cap: number): false => {
      setUnownedFilesConnectionId(null);
      setSourceConnectionNotice({
        tone: "warn",
        title: t("chat.grounding.sourceLimitTitle"),
        body: t("chat.grounding.sourceLimit", { connectedCount, cap }),
      });
      return false;
    },
    [t],
  );
  const rejectForConnectionFailure = useCallback(
    (message: string, tone: ConnectionNotice["tone"] = "danger"): false => {
      setUnownedFilesConnectionId(null);
      setSourceConnectionNotice({ tone, title: message });
      return false;
    },
    [],
  );
  // A chat blocked after a timeout waits on the person's reload; every other refusal here failed.
  const rejectForMutation = useCallback(
    (key: ReturnType<typeof groundingMutationFailureKey>): false =>
      rejectForConnectionFailure(
        t(key),
        key === "chat.grounding.timeoutBlocked" ? "warn" : "danger",
      ),
    [rejectForConnectionFailure, t],
  );
  // Only a snapshot that failed is a failure; the rest cannot work as things stand.
  const rejectForBlockedGit = useCallback(
    (reason: string): false =>
      rejectForConnectionFailure(
        t("chat.grounding.connectGitChangeFailed"),
        reason === "snapshot-failed" ? "danger" : "hint",
      ),
    [rejectForConnectionFailure, t],
  );
  const reportWindowLimit = useCallback(
    (limit: number): void => {
      setUnownedFilesConnectionId(null);
      setSourceConnectionNotice({
        tone: "warn",
        title: t("workspace.windowLimitReachedTitle"),
        body: t("workspace.windowLimitReached", { limit }),
        goesBelowWindows: limit,
      });
    },
    [t],
  );
  const confirmedGroundingChatsRef = useRef(new Map<string, ConfirmedGroundingChat>());
  const rememberGroundingChat = useCallback((chat: Chat, correlationId?: string): void => {
    const previous = confirmedGroundingChatsRef.current.get(chat.id);
    if (previous === undefined || chat.updatedAt >= previous.chat.updatedAt) {
      confirmedGroundingChatsRef.current.set(chat.id, {
        chat,
        correlationId:
          correlationId ?? (previous?.chat === chat ? previous.correlationId : undefined),
      });
    }
  }, []);
  const publishRefreshedGroundingChat = useCallback((chat: Chat): void => {
    const currentSession = currentChatSessionRef.current;
    const current =
      currentSession.chats.find((candidate) => candidate.id === chat.id) ??
      (currentSession.activeChat?.id === chat.id ? currentSession.activeChat : undefined);
    if (current === undefined || chat.updatedAt > current.updatedAt) {
      currentSession.replaceChat(chat);
    }
  }, []);
  const lookupChatForWindow = useCallback(
    async (
      chatWindowId: string,
      target?: ChatLookupTarget,
      refresh = false,
      correlationId?: string,
    ): Promise<ChatForWindow> => {
      const windowSnapshot = wsWinsForBindingRef.current?.find((win) => win.id === chatWindowId);
      const runtimeTarget = chatWindowRuntimeTarget(chatWindowId);
      const chatId =
        target?.conversationId ?? chatIdFromWindow(windowSnapshot) ?? runtimeTarget?.conversationId;
      if (chatId === undefined) return "unknown";
      if (!chatLookupTargetIsCurrent(target)) return "unknown";
      const sessionChat =
        session.chats.find((chat) => chat.id === chatId) ??
        (session.activeChat?.id === chatId ? session.activeChat : undefined);
      const confirmed = confirmedGroundingChatsRef.current.get(chatId)?.chat;
      const chat = latestGroundingChat(sessionChat, confirmed);
      if (chat !== undefined && !refresh) return chat;
      const projectPath =
        chat?.projectPath ??
        target?.projectPath ??
        persistedChatProjectPath(windowSnapshot) ??
        runtimeProjectPathForChat(chatWindowId, chatId);
      if (projectPath === undefined) return "unknown";
      try {
        const response = await fetchChats(projectPath, correlationId, chatId);
        if (!chatLookupTargetIsCurrent(target)) return "unknown";
        if (chatLookupRequiresMountedWindow(target)) {
          if (mountedChatConversationId(wsWinsForBindingRef.current, chatWindowId) !== chatId)
            return "unknown";
        }
        const resolved = response.chats.find((candidate) => candidate.id === chatId);
        if (resolved === undefined) return "gone";
        rememberGroundingChat(resolved);
        return resolved;
      } catch (error: unknown) {
        throw new ChatLookupFailure(error);
      }
    },
    [rememberGroundingChat, session.activeChat, session.chats],
  );
  const resolveChatForWindow = useCallback(
    async (...args: Parameters<typeof lookupChatForWindow>): Promise<Chat | undefined> => {
      const found = await lookupChatForWindow(...args);
      return typeof found === "string" || found.status === "closed" ? undefined : found;
    },
    [lookupChatForWindow],
  );
  // Disconnecting from a chat that no longer exists has nothing left to release: the edge goes, so
  // its windows can close. Anything less than proof keeps the edge and says so.
  const releaseWithoutChat = useCallback(
    (found: "gone" | "unknown", correlationId: string): boolean => {
      if (found === "unknown") return rejectForConnectionFailure(t("scope.disconnect.error"));
      reportReleaseWithoutChat(correlationId);
      return true;
    },
    [rejectForConnectionFailure, t],
  );
  // A window can still hold a chat that was deleted since it read it: the write is refused as not
  // found. Only a fresh read that no longer has the chat releases the edge.
  const releaseAfterRefusal = useCallback(
    async (error: unknown, chatWindowId: string, target?: ChatLookupTarget): Promise<boolean> => {
      const cause = error instanceof ChatMutationFailure ? error.cause : error;
      if (!(cause instanceof ApiError) || cause.status !== 404) return false;
      const found = await lookupChatForWindow(chatWindowId, target, true).catch(() => "unknown");
      if (found !== "gone") return false;
      return releaseWithoutChat(found, correlationIdOf(cause) ?? newClientCorrelationId());
    },
    [lookupChatForWindow, releaseWithoutChat],
  );
  const groundingMutationQueueRef = useRef<ChatMutationQueue>({
    blocked: new Map(),
    tails: new Map(),
  });
  const groundingOwnerMountedRef = useRef(true);
  useLayoutEffect((): (() => void) => {
    groundingOwnerMountedRef.current = true;
    return (): void => {
      groundingOwnerMountedRef.current = false;
      queueMicrotask(releaseObsoleteFailedChatScopeTransitions);
    };
  }, []);
  const groundingMutationKey = useCallback(
    (chatWindowId: string, target?: ChatLookupTarget): string =>
      target?.conversationId ??
      mountedChatConversationId(wsWinsForBindingRef.current, chatWindowId) ??
      `window:${chatWindowId}`,
    [],
  );
  const retainConnectedFilesScope = useCallback(
    async (
      chat: Chat,
      ownedScope: ChatConnectedScope | null,
      current: readonly ChatConnectedScope[],
      attempt: ChatMutationAttempt,
      target: ChatBindingTarget | undefined,
      acknowledgement: FilesPatchAcknowledgement,
    ): Promise<boolean> => {
      rememberGroundingChat(chat);
      if (ownedScope === null) return true;
      acknowledgement.persistenceEntered = true;
      const persisted = await persistCurrentChatScopes(
        target,
        attempt,
        chat.id,
        effectiveScopes(chat),
        current,
        updateChatConnectedScopes,
        { remember: rememberGroundingChat, expectedIdentity: chat.groundingScopeIdentity },
      );
      if (persisted === undefined) return false;
      session.replaceChat(persisted);
      return true;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the stable session member is used
    [rememberGroundingChat, session.replaceChat],
  );
  const rejectMissingFilesScopeOwnership = useCallback(
    (
      connection: Connection | undefined,
      chat: Chat,
      nextScope: ChatConnectedScope,
      automatic: boolean,
      evidence: {
        readonly attempt: ChatMutationAttempt;
        readonly scopes: readonly ChatConnectedScope[];
      },
    ): false => {
      if (
        !rememberAutomaticFilesAmbiguity(
          automaticFilesAmbiguitiesRef.current,
          connection,
          chat,
          nextScope,
          automatic,
        )
      ) {
        reportFilesScopeDecision(evidence.attempt.correlationId, {
          decision: "automatic-suppressed",
        });
        return false;
      }
      reportFilesScopeDecision(evidence.attempt.correlationId, {
        decision: "blocked-ambiguous",
        ...filesScopeOwnershipEvidence(connection, evidence.scopes),
      });
      reportGroundingMutationFailure(
        "Files scope ownership unavailable",
        new Error("Scope ownership is not proven"),
        evidence.attempt.correlationId,
      );
      rejectForConnectionFailure(t("chat.grounding.scopeOwnershipMissing"), "warn");
      setUnownedFilesConnectionId(connection?.id ?? null);
      return false;
    },
    [rejectForConnectionFailure, t],
  );
  // Files↔Chat edges bind the Files window's visible scope: repository root, opened folder, or
  // previewed file. The green edge is now the only UI affordance for this binding.
  // Release 0.2.0 — returns whether the bind was accepted: at the source limit the bind is
  // REJECTED (with a visible notice) instead of silently evicting the oldest source, and the
  // caller skips drawing the edge so no dangling ungrounded edge appears.
  const replaceFilesScopeNow = useCallback(
    async (
      input: FilesScopeRequest,
      previousScope: ChatConnectedScope | null,
      acknowledgement: FilesPatchAcknowledgement,
    ): Promise<boolean> => {
      const { chatWindowId, nextScope, attempt, target, connectionId, automatic } = input;
      const observedFingerprint = wsConnectionsForBindingRef.current.find(
        (edge) => edge.id === connectionId,
      )?.boundScopeFingerprint;
      const chat = await resolveChatForWindow(chatWindowId, target, true, attempt.correlationId);
      if (chat === undefined) {
        return rejectForConnectionFailure(t("chat.grounding.readyChatRequired"), "hint");
      }
      if ((target?.conversationId ?? chat.id) !== chat.id) return false;
      const canonicalScopes = effectiveScopes(chat);
      const connection = wsConnectionsForBindingRef.current.find(
        (edge) => edge.id === connectionId,
      );
      const ownedScope = currentFilesOwnedScope(
        connection,
        observedFingerprint,
        previousScope,
        canonicalScopes,
      );
      if (missingFilesScopeOwnership(connection, ownedScope, nextScope, canonicalScopes)) {
        return rejectMissingFilesScopeOwnership(connection, chat, nextScope, automatic, {
          attempt,
          scopes: canonicalScopes,
        });
      }
      reportFilesOwnershipDecision(attempt, connection, canonicalScopes);
      if (connectionId !== undefined) automaticFilesAmbiguitiesRef.current.delete(connectionId);
      if (filesScopeAlreadyCanonical(canonicalScopes, nextScope, ownedScope)) {
        const confirmed = captureCanonicalFilesAcknowledgement(
          acknowledgement,
          chat,
          canonicalScopes,
          nextScope,
          attempt.correlationId,
        );
        rememberGroundingChat(confirmed.chat, confirmed.correlationId);
        publishRefreshedGroundingChat(chat);
        return true;
      }
      const ownedElsewhere =
        ownedScope !== null && filesScopeOwnedElsewhere(ownedScope, chat.id, connectionId);
      if (ownedElsewhere)
        reportFilesScopeDecision(attempt.correlationId, { decision: "owned-elsewhere" });
      const current =
        ownedScope === null || ownedElsewhere
          ? canonicalScopes
          : removeConnectedScope(canonicalScopes, ownedScope);
      const lkScopes = effectiveLocalKnowledgeScopes(chat);
      if (isScopeConnected(current, nextScope)) {
        return retainConnectedFilesScope(
          chat,
          ownedScope,
          current,
          attempt,
          target,
          acknowledgement,
        );
      }
      const cap = totalSourceCap(groundingLimits);
      if (current.length + lkScopes.length >= cap) {
        return rejectForLimit(current.length + lkScopes.length, cap);
      }
      const scope = { ...nextScope, connectedAtMs: Date.now() };
      const next = appendConnectedScope(current, scope, groundingLimits.maxConnectedSources);
      if (next === null) {
        return rejectForConnectionFailure(t("chat.grounding.localFolderRequired"), "hint");
      }
      if (next === current) {
        return rejectForLimit(current.length + lkScopes.length, cap);
      }
      acknowledgement.persistenceEntered = true;
      const persisted = await persistCurrentChatScopes(
        target,
        attempt,
        chat.id,
        effectiveScopes(chat),
        next,
        updateChatConnectedScopes,
        {
          remember: rememberGroundingChat,
          expectedIdentity: chat.groundingScopeIdentity,
          observed: (observedChat): void => {
            if (captureFilesPatchAcknowledgement(acknowledgement, next, scope, observedChat)) {
              rememberGroundingChat(observedChat, attempt.correlationId);
            }
          },
        },
      );
      if (persisted === undefined) return false;
      session.replaceChat(persisted);
      setSourceConnectionNotice(null);
      // Epic #532 unification — also record the green edge as a governed reads-context
      // relationship so the connection is validated, audited, and visible in the relationship
      // graph. Best-effort: never blocks or breaks the grounding scope bind above.
      const relationshipPath = relationshipPathForScope(scope);
      if (relationshipPath !== null)
        recordReadsContextRelationship(chat.id, relationshipPath, attempt.correlationId);
      return true;
    },
    // GEN-PERF-RENDER-001 — depend on the stable `session.replaceChat` useCallback (the only member
    // these scope callbacks touch) instead of the whole `session` object, whose identity changes on
    // every session state change (draft/streaming/etc). useWorkspace rebinds `api` when these opts
    // callbacks change, so narrowing here stops per-keystroke api churn from reaching the workspace.
    // GEN-PERF-RENDER-001: intentionally depend on the stable session.replaceChat member rather than
    // the whole session object (see comment above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      resolveChatForWindow,
      rejectMissingFilesScopeOwnership,
      retainConnectedFilesScope,
      session.replaceChat,
      groundingLimits,
      rejectForLimit,
      rejectForConnectionFailure,
      rememberGroundingChat,
      publishRefreshedGroundingChat,
      filesScopeOwnedElsewhere,
      t,
    ],
  );
  // A restored edge has no persisted path snapshot. Remember its acknowledged scope before
  // draining the next queued root change; enqueue-time snapshots may still be elided.
  const automaticFilesRequestsRef = useRef(new Map<string, symbol>());
  const applyFilesScopeRequest = useCallback(
    async (input: FilesScopeRequest): Promise<boolean> => {
      const { nextScope, previousScope, attempt, connectionId, edgeKey, chatKey } = input;
      const confirmed =
        edgeKey === undefined ? undefined : acknowledgedFilesScopesRef.current.get(edgeKey);
      const acknowledgement = input.acknowledgement ?? {};
      const accepted = await retryGroundingScopeIntent(async (): Promise<boolean> => {
        if (filesRequestWasSuperseded(input, automaticFilesRequestsRef.current)) return false;
        return replaceFilesScopeNow(input, confirmed ?? previousScope, acknowledgement);
      }, attempt);
      if (accepted && attempt.isCurrent() && edgeKey !== undefined) {
        return acknowledgeFilesScope({
          correlationId: attempt.correlationId,
          edgeKey,
          connectionId,
          nextScope: acknowledgement.scope ?? nextScope,
          chat: acknowledgement.chat ?? confirmedGroundingChatsRef.current.get(chatKey)?.chat,
          connections: wsConnectionsForBindingRef.current,
          scopes: acknowledgedFilesScopesRef.current,
          fingerprints: acknowledgedFilesFingerprintsRef.current,
          correlations: acknowledgedFilesCorrelationsRef.current,
        });
      }
      return accepted;
    },
    [replaceFilesScopeNow],
  );
  const beginFilesIntent = useCallback(
    (
      binding: FilesScopeIntentInput,
    ): ReturnType<typeof beginChatScopeTransition> & { readonly requireRecovery: () => void } => {
      const { chatWindowId, chatKey, target, connectionId, nextScope, acknowledgement } = binding;
      const sourceId =
        connectionId ?? `bind:${chatWindowId}:${target?.sourceWindowId ?? chatWindowId}`;
      const initial =
        connectionId === undefined && chatScopeSourceTransition(chatKey, sourceId) === undefined;
      let recoveryRequired = false;
      let refusedBeforeWrite = false;
      const transition = beginChatScopeTransition(
        chatKey,
        sourceId,
        (): boolean =>
          !refusedBeforeWrite &&
          (recoveryRequired ||
            groundingMutationQueueRef.current.blocked.has(chatKey) ||
            (groundingOwnerMountedRef.current &&
              (target?.isCurrent() ?? true) &&
              mountedChatConversationId(wsWinsForBindingRef.current, chatWindowId) === chatKey)),
        (): string | undefined =>
          filesScopeOwnerKey(
            chatWindowId,
            target,
            acknowledgement.scope ?? (recoveryRequired ? undefined : nextScope),
          ),
      );
      return {
        ...transition,
        settle(accepted): void {
          // A clean initial refusal leaves no changed source or edge requiring recovery.
          refusedBeforeWrite =
            !accepted &&
            initial &&
            !acknowledgement.persistenceEntered &&
            !recoveryRequired &&
            !groundingMutationQueueRef.current.blocked.has(chatKey);
          transition.settle(accepted);
        },
        requireRecovery(): void {
          recoveryRequired = true;
        },
      };
    },
    [],
  );
  const replaceFilesScope = useCallback(
    async (
      chatWindowId: string,
      nextScope: ChatConnectedScope,
      previousScope: ChatConnectedScope | null = null,
      target?: ChatBindingTarget,
      connectionId?: string,
      automatic = false,
      acknowledgement?: FilesPatchAcknowledgement,
    ): Promise<boolean> => {
      const chatKey = groundingMutationKey(chatWindowId, target);
      const observed = acknowledgement ?? {};
      const binding = {
        chatWindowId,
        nextScope,
        previousScope,
        target,
        connectionId,
        automatic,
        chatKey,
        acknowledgement: observed,
      };
      const transition = beginFilesIntent(binding);
      let accepted = false;
      try {
        const edgeKey = connectionId === undefined ? undefined : `${connectionId}\u0000${chatKey}`;
        const request = Symbol();
        if (automatic && edgeKey !== undefined)
          automaticFilesRequestsRef.current.set(edgeKey, request);
        accepted = await serializeChatMutation(
          groundingMutationQueueRef.current,
          chatKey,
          (attempt): Promise<boolean> =>
            applyFilesScopeRequest({
              ...binding,
              attempt,
              edgeKey,
              request,
            }),
          "files",
          transition.correlationId,
        );
        return accepted;
      } catch (error: unknown) {
        const key = groundingMutationFailureKey(error, "chat.grounding.connectSourceFailed");
        if (key === "chat.grounding.recoveryRequired") transition.requireRecovery();
        return rejectForMutation(key);
      } finally {
        transition.settle(accepted);
      }
    },
    [rejectForMutation, beginFilesIntent, groundingMutationKey, applyFilesScopeRequest],
  );
  const handleScopeBind = useCallback(
    async (
      chatWindowId: string,
      scope: ChatConnectedScope,
      target?: ChatBindingTarget,
    ): Promise<ChatConnectedScope | false> => {
      const acknowledgement: FilesPatchAcknowledgement = {};
      const accepted = await replaceFilesScope(
        chatWindowId,
        scope,
        null,
        target,
        undefined,
        false,
        acknowledgement,
      );
      const ownerKey = filesScopeOwnerKey(chatWindowId, target, acknowledgement.scope);
      if (accepted && ownerKey !== undefined && target?.isCurrent()) {
        releaseDetachedFailedChatScopeTransitions(
          groundingMutationKey(chatWindowId, target),
          ownerKey,
          new Set(wsConnectionsForBindingRef.current.map((edge) => edge.id)),
        );
      }
      return accepted ? (acknowledgement.scope ?? scope) : false;
    },
    [groundingMutationKey, replaceFilesScope],
  );
  const unbindFilesScopeNow = useCallback(
    async (input: FilesScopeUnbindInput, attempt: ChatMutationAttempt): Promise<boolean> => {
      const { chatWindowId, scope, target, connectionId } = input;
      const chat = await lookupChatForWindow(chatWindowId, target, true, attempt.correlationId);
      if (typeof chat === "string") return releaseWithoutChat(chat, attempt.correlationId);
      const current = effectiveScopes(chat);
      const connection = wsConnectionsForBindingRef.current.find(
        (edge) => edge.id === connectionId,
      );
      const ownedScope = ownedTeardownScope(
        connection,
        chat.id,
        current,
        scope,
        acknowledgedFilesScopesRef.current,
      );
      if (ownedScope === null) {
        const released = reportMissingTeardownOwnership(attempt, connection, current);
        if (released) return true;
        rejectForConnectionFailure(t("chat.grounding.scopeOwnershipMissing"), "warn");
        setUnownedFilesConnectionId(connection?.id ?? null);
        return false;
      }
      reportFilesOwnershipDecision(attempt, connection, current);
      if (connectionId !== undefined) releasedFilesConnectionsRef.current.add(connectionId);
      const next = filesScopeOwnedElsewhere(ownedScope, chat.id, connectionId)
        ? current
        : removeConnectedScope(current, ownedScope);
      const persisted = await persistCurrentChatScopes(
        target,
        attempt,
        chat.id,
        current,
        next,
        updateChatConnectedScopes,
        { remember: rememberGroundingChat, expectedIdentity: chat.groundingScopeIdentity },
      );
      if (persisted === undefined) {
        if (connectionId !== undefined) releasedFilesConnectionsRef.current.delete(connectionId);
        return false;
      }
      reportFilesScopeDecision(attempt.correlationId, {
        decision: "released",
        sourceCount: next.length,
      });
      session.replaceChat(persisted);
      setSourceConnectionNotice(null);
      return true;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- GEN-PERF-RENDER-001 stable-member narrowing
    [
      lookupChatForWindow,
      releaseWithoutChat,
      rejectForConnectionFailure,
      t,
      filesScopeOwnedElsewhere,
      rememberGroundingChat,
      session.replaceChat,
    ],
  );
  const handleScopeUnbind = useCallback(
    async (
      chatWindowId: string,
      scope: ChatConnectedScope,
      target?: ChatUnbindTarget,
      connectionId?: string,
    ): Promise<boolean> => {
      const chatKey = groundingMutationKey(chatWindowId, target);
      const transition =
        connectionId === undefined
          ? undefined
          : beginChatScopeTransition(
              chatKey,
              connectionId,
              (): boolean =>
                groundingMutationQueueRef.current.blocked.has(chatKey) ||
                (groundingOwnerMountedRef.current &&
                  wsConnectionsForBindingRef.current.some((edge) => edge.id === connectionId) &&
                  mountedChatConversationId(wsWinsForBindingRef.current, chatWindowId) === chatKey),
            );
      let accepted = false;
      try {
        accepted = await serializeChatMutation(
          groundingMutationQueueRef.current,
          chatKey,
          (attempt) =>
            retryGroundingScopeIntent(
              () => unbindFilesScopeNow({ chatWindowId, scope, target, connectionId }, attempt),
              attempt,
            ),
          "files",
          transition?.correlationId,
        );
        return accepted;
      } catch (error: unknown) {
        if (connectionId !== undefined) releasedFilesConnectionsRef.current.delete(connectionId);
        return rejectForMutation(groundingMutationFailureKey(error, "scope.disconnect.error"));
      } finally {
        transition?.settle(accepted);
      }
    },
    [rejectForMutation, groundingMutationKey, unbindFilesScopeNow],
  );
  // Epic #189 Slice 3 M3 — a Connector↔Chat relationship edge binds/unbinds the connector scope
  // on the active chat's localKnowledgeScopes, so the gesture grounds the chat via vector search.
  // Release 0.2.0 — same accepted/veto contract as handleScopeBind: at the source limit the
  // bind is rejected with a visible notice instead of silently evicting the oldest source.
  const handleConnectorBindNow = useCallback(
    async (
      chatWindowId: string,
      scope: ChatLocalKnowledgeScope,
      attempt: ChatMutationAttempt,
      target?: ChatBindingTarget,
    ): Promise<boolean> => {
      const chat = await resolveChatForWindow(chatWindowId, target);
      if (chat === undefined) {
        return rejectForConnectionFailure(t("chat.grounding.readyChatRequired"), "hint");
      }
      if ((target?.conversationId ?? chat.id) !== chat.id) return false;
      const current = effectiveLocalKnowledgeScopes(chat);
      const folderScopes = effectiveScopes(chat);
      if (isConnectorScopeConnected(current, scope)) return true;
      const cap = totalSourceCap(groundingLimits);
      if (folderScopes.length + current.length >= cap) {
        return rejectForLimit(folderScopes.length + current.length, cap);
      }
      const next = appendConnectorScope(current, scope, groundingLimits.maxLocalKnowledgeSources);
      if (next === current) {
        // Not a duplicate (checked above) → the per-list connector cap rejected the append.
        return rejectForLimit(folderScopes.length + current.length, cap);
      }
      const persisted = await persistCurrentChatScopes(
        target,
        attempt,
        chat.id,
        current,
        next,
        updateChatLocalKnowledgeScopes,
        {
          remember: rememberGroundingChat,
          expectedIdentity: chat.groundingScopeIdentity,
          chat,
          refreshed: session.replaceChat,
        },
      );
      if (persisted === undefined) return false;
      session.replaceChat(persisted);
      setSourceConnectionNotice(null);
      return true;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- GEN-PERF-RENDER-001 stable-member narrowing
    [
      resolveChatForWindow,
      session.replaceChat,
      groundingLimits,
      rejectForLimit,
      rejectForConnectionFailure,
      rememberGroundingChat,
      t,
    ],
  );
  const replaceJiraChat = session.replaceChat;
  // A lasso from a Jira Pod binds it to the Chat at once (owner decision 2026-11-02): the person's
  // gesture is the selection, the server re-checks pod ownership and readiness on the PATCH.
  const bindLivePodChat = useCallback(
    async (
      chat: Chat,
      kind: LiveConnectorKind,
      podId: string,
      target: ChatBindingTarget | undefined,
    ): Promise<boolean> => {
      if (boundLivePodId(chat, kind) === podId) return true;
      const updated = await updateGroundingScopes(chat, livePodPatch(kind, podId), replaceJiraChat);
      rememberGroundingChat(updated);
      if (target !== undefined && !target.isCurrent()) return false;
      replaceJiraChat(updated);
      setSourceConnectionNotice(null);
      return boundLivePodId(updated, kind) === podId;
    },
    [rememberGroundingChat, replaceJiraChat],
  );
  const handleConnectorBind = useCallback(
    async (
      chatWindowId: string,
      scope: ChatConnectorSelection,
      target?: ChatBindingTarget,
    ): Promise<boolean> => {
      if ("podId" in scope) {
        const chat = await resolveChatForWindow(chatWindowId, target);
        if (chat === undefined || (target !== undefined && !target.isCurrent())) return false;
        return bindLivePodChat(chat, scope.kind, scope.podId, target).catch((error: unknown) =>
          rejectForMutation(
            groundingMutationFailureKey(error, "chat.grounding.connectKnowledgeFailed"),
          ),
        );
      }
      try {
        return await serializeChatMutation(
          groundingMutationQueueRef.current,
          groundingMutationKey(chatWindowId, target),
          async (attempt): Promise<boolean> =>
            retryGroundingScopeIntent(
              () => handleConnectorBindNow(chatWindowId, scope, attempt, target),
              attempt,
            ),
          "local-knowledge",
        );
      } catch (error: unknown) {
        return rejectForMutation(
          groundingMutationFailureKey(error, "chat.grounding.connectKnowledgeFailed"),
        );
      }
    },
    [
      rejectForMutation,
      bindLivePodChat,
      groundingMutationKey,
      handleConnectorBindNow,
      resolveChatForWindow,
    ],
  );
  const unbindLivePodChat = useCallback(
    async (
      chat: Chat,
      kind: LiveConnectorKind,
      podId: string,
      attempt: ChatMutationAttempt,
      target: ChatUnbindTarget | undefined,
    ): Promise<boolean> => {
      if (boundLivePodId(chat, kind) !== podId) return true;
      if (!attempt.isCurrent() || !chatLookupTargetIsCurrent(target)) return false;
      const updated = await updateGroundingScopes(chat, livePodPatch(kind, null), replaceJiraChat);
      rememberGroundingChat(updated);
      if (!attempt.isCurrent() || !chatLookupTargetIsCurrent(target)) return false;
      replaceJiraChat(updated);
      setSourceConnectionNotice(null);
      return boundLivePodId(updated, kind) === undefined;
    },
    [rememberGroundingChat, replaceJiraChat],
  );
  const removeChatScopes = useCallback(
    async <T,>(
      chat: Chat,
      current: readonly T[],
      next: readonly T[],
      persist: (
        id: string,
        scopes: readonly T[] | null,
        expectedIdentity?: string,
        correlationId?: string,
      ) => Promise<{ readonly chat: Chat }>,
      attempt: ChatMutationAttempt,
      target: ChatUnbindTarget | undefined,
    ): Promise<boolean> => {
      const updated = await persistCurrentChatScopes(
        target,
        attempt,
        chat.id,
        current,
        next,
        persist,
        {
          remember: rememberGroundingChat,
          expectedIdentity: chat.groundingScopeIdentity,
          chat,
          refreshed: replaceJiraChat,
        },
      );
      if (updated === undefined) return false;
      replaceJiraChat(updated);
      setSourceConnectionNotice(null);
      return true;
    },
    [rememberGroundingChat, replaceJiraChat],
  );
  const handleConnectorUnbind = useCallback(
    async (
      chatWindowId: string,
      scope: ChatConnectorSelection,
      target?: ChatUnbindTarget,
    ): Promise<boolean> => {
      try {
        return await serializeChatMutation(
          groundingMutationQueueRef.current,
          groundingMutationKey(chatWindowId, target),
          async (attempt): Promise<boolean> =>
            retryGroundingScopeIntent(async (): Promise<boolean> => {
              const chat = await lookupChatForWindow(chatWindowId, target);
              if (typeof chat === "string") return releaseWithoutChat(chat, attempt.correlationId);
              if ("podId" in scope)
                return unbindLivePodChat(chat, scope.kind, scope.podId, attempt, target);
              const key =
                scope.kind === "capsule"
                  ? `capsule:${scope.capsuleId}`
                  : `set:${scope.capsuleSetId}`;
              const current = effectiveLocalKnowledgeScopes(chat);
              const next = removeConnectorScope(current, key);
              return removeChatScopes(
                chat,
                current,
                next,
                updateChatLocalKnowledgeScopes,
                attempt,
                target,
              );
            }, attempt),
          "local-knowledge",
        );
      } catch (error: unknown) {
        if (await releaseAfterRefusal(error, chatWindowId, target)) return true;
        return rejectForMutation(groundingMutationFailureKey(error, "scope.disconnect.error"));
      }
    },
    [
      rejectForMutation,
      groundingMutationKey,
      unbindLivePodChat,
      removeChatScopes,
      lookupChatForWindow,
      releaseWithoutChat,
      releaseAfterRefusal,
    ],
  );
  const latestGitChat = useCallback(
    (chatId: string): Chat | undefined =>
      latestGroundingChat(
        currentChatSessionRef.current.chats.find((candidate) => candidate.id === chatId) ??
          (currentChatSessionRef.current.activeChat?.id === chatId
            ? currentChatSessionRef.current.activeChat
            : undefined),
        confirmedGroundingChatsRef.current.get(chatId)?.chat,
      ),
    [],
  );
  const handleGitChangeBind = useCallback(
    async (
      chatWindowId: string,
      selection: GitChangeBindSelection,
      target?: ChatBindingTarget,
    ): Promise<ChatGitChangeScope | false> => {
      try {
        return await serializeChatMutation(
          groundingMutationQueueRef.current,
          groundingMutationKey(chatWindowId, target),
          async (attempt): Promise<ChatGitChangeScope | false> => {
            const chat = await resolveChatForWindow(chatWindowId, target);
            if (chat === undefined) {
              return rejectForConnectionFailure(t("chat.grounding.readyChatRequired"), "hint");
            }
            if ((target?.conversationId ?? chat.id) !== chat.id) return false;
            const result = await connectGitChangeToChat(
              {
                chatId: chat.id,
                mode: "comparison",
                ...selection,
              },
              undefined,
              attempt.correlationId,
            );
            if (result.status === "blocked") return rejectForBlockedGit(result.reason);
            return settleCommittedGitBinding({
              original: chat,
              result,
              attempt,
              target,
              latest: () => latestGitChat(chat.id),
              remember: rememberGroundingChat,
              publish: (updated) => currentChatSessionRef.current.replaceChat(updated),
              warn: (confirmed) =>
                setSourceConnectionNotice(
                  confirmed ? null : waiting(t("chat.grounding.gitChangeSavedRefreshUnavailable")),
                ),
            });
          },
          "git-change",
        );
      } catch (error: unknown) {
        return rejectForMutation(
          groundingMutationFailureKey(error, "chat.grounding.connectGitChangeFailed"),
        );
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- GEN-PERF-RENDER-001 stable-member narrowing
    [
      rejectForBlockedGit,
      rejectForMutation,
      groundingMutationKey,
      latestGitChat,
      rememberGroundingChat,
      rejectForConnectionFailure,
      resolveChatForWindow,
      t,
    ],
  );
  const handleGitChangeUnbind = useCallback(
    async (
      chatWindowId: string,
      relationshipId: string,
      target?: ChatUnbindTarget,
    ): Promise<boolean> => {
      try {
        return await serializeChatMutation(
          groundingMutationQueueRef.current,
          groundingMutationKey(chatWindowId, target),
          async (attempt): Promise<boolean> =>
            retryGroundingScopeIntent(async (): Promise<boolean> => {
              const chat = await lookupChatForWindow(chatWindowId, target);
              if (typeof chat === "string") return true;
              const current = chat.gitChangeScopes ?? [];
              const next = removeGitChangeScope(current, relationshipId);
              return removeChatScopes(
                chat,
                current,
                next,
                updateChatGitChangeScopes,
                attempt,
                target,
              );
            }, attempt),
          "git-change",
        );
      } catch (error: unknown) {
        if (await releaseAfterRefusal(error, chatWindowId, target)) return true;
        return rejectForMutation(groundingMutationFailureKey(error, "scope.disconnect.error"));
      }
    },
    [
      rejectForMutation,
      groundingMutationKey,
      removeChatScopes,
      lookupChatForWindow,
      releaseAfterRefusal,
    ],
  );
  const [cameraSmoothness, setCameraSmoothness] = useState<number>(readWorkspaceCameraSmoothness);

  useEffect(() => {
    const onCameraSmoothness = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail;
      setCameraSmoothness(typeof detail === "number" ? detail : 0);
    };
    window.addEventListener(WORKSPACE_CAMERA_SMOOTHNESS_EVENT, onCameraSmoothness);
    return (): void => {
      window.removeEventListener(WORKSPACE_CAMERA_SMOOTHNESS_EVENT, onCameraSmoothness);
    };
  }, []);

  const backendHealth = useBackendHealth();
  // Memoized on the two numbers, so a health poll that changes nothing re-renders no indicator.
  const configuredSpeed = modelSpeedThresholdsOf(
    backendHealth.state === "loaded" ? backendHealth.health.modelSpeed : undefined,
  );
  const { fastTokensPerSecond, slowTokensPerSecond } = configuredSpeed;
  const modelSpeedThresholds = useMemo(
    () => ({ fastTokensPerSecond, slowTokensPerSecond }),
    [fastTokensPerSecond, slowTokensPerSecond],
  );
  const parallelSessionLimit = parallelSessionLimitOf(backendHealth);
  // The notice is built from the workspace it reports on, so the refusal reaches it through a ref.
  const reportWindowTypeLimitRef = useRef<WindowTypeLimitNoticeState["report"] | null>(null);
  const reportWindowTypeLimit = useCallback(
    (type: WindowType, limit: number, cfg?: AppWindow["cfg"]): void => {
      reportWindowTypeLimitRef.current?.(type, limit, cfg);
    },
    [],
  );
  // Only successful explicit panel closes enter history. The rail and undo dispatcher
  // have their own state transitions and never call this frame-close callback.
  const recordPanelClose = useRef<(panel: AppWindow) => void>(() => undefined);
  const ws = useWorkspace(wsRef, {
    cameraSmoothness,
    parallelSessionLimit,
    onPanelClosed: (panel) => recordPanelClose.current(panel),
    onWindowTypeLimitReached: reportWindowTypeLimit,
    onScopeBind: answering(sourceConnectionNotice, setSourceConnectionNotice, handleScopeBind),
    onScopeUnbind: handleScopeUnbind,
    onConnectorBind: answering(
      sourceConnectionNotice,
      setSourceConnectionNotice,
      handleConnectorBind,
    ),
    onConnectorUnbind: handleConnectorUnbind,
    onGitChangeBind: handleGitChangeBind,
    onGitChangeUnbind: handleGitChangeUnbind,
    onWindowLimitReached: reportWindowLimit,
  });
  const windowTypeLimit = useWindowTypeLimitNotice(ws.api, ws.wins);
  const openWindows = ws.wins?.length;
  useEffect(() => {
    setSourceConnectionNotice((notice) =>
      (openWindows ?? Infinity) < (notice?.goesBelowWindows ?? 0) ? null : notice,
    );
  }, [openWindows]);
  reportWindowTypeLimitRef.current = windowTypeLimit.report;
  wsWinsForBindingRef.current = ws.wins;
  wsConnectionsForBindingRef.current = ws.conns;
  const forgetUnownedFilesConnection = useCallback((): void => {
    if (unownedFilesConnectionId === null) return;
    const connection = ws.conns.find((edge) => edge.id === unownedFilesConnectionId);
    if (connection === undefined) return;
    const chatWindowId =
      connection.boundChatWindowId ??
      [connection.a, connection.b].find((id) => ws.winsById.get(id)?.type === "chat");
    const chatId =
      chatWindowId === undefined ? undefined : mountedChatConversationId(ws.wins, chatWindowId);
    if (
      chatWindowId === undefined ||
      !releaseFailedChatScopeTransition(chatId ?? groundingMutationKey(chatWindowId), connection.id)
    )
      return;
    ws.api.removeConn(unownedFilesConnectionId, { unbind: false });
    reportFilesScopeDecision(newClientCorrelationId(), { decision: "released" });
    setUnownedFilesConnectionId(null);
    setSourceConnectionNotice(null);
  }, [unownedFilesConnectionId, ws.api, ws.conns, ws.wins, ws.winsById, groundingMutationKey]);

  // GEN-PERF-WORKSPACE-007 — this rebind scan only depends on the connection set
  // and each endpoint window's type/cfg (filesChatBindScope derives from cfg paths,
  // never geometry), yet keying it on ws.wins/winsById re-ran the O(conns) scan on
  // every drag/resize rAF frame (wins identity churns per geometry commit). Key it
  // on the same linkRevision the WindowFrame memo contract uses: it bumps exactly
  // when conns, the window set, or any window's cfg identity change.
  const workspaceLinkRevision = useLinkRevision(ws.wins, ws.conns);
  useEffect(() => {
    const chats = new Map(session.chats.map((chat) => [chat.id, chat]));
    if (session.activeChat !== undefined) chats.set(session.activeChat.id, session.activeChat);
    for (const edge of wsConnectionsForBindingRef.current) {
      if (!isLiveConnectorKind(edge.boundConnectorKind) || edge.boundChatWindowId === undefined)
        continue;
      const chatId = mountedChatConversationId(wsWinsForBindingRef.current, edge.boundChatWindowId);
      const chat = chatId === undefined ? undefined : chats.get(chatId);
      if (
        chat !== undefined &&
        boundLivePodId(chat, edge.boundConnectorKind) !== edge.boundConnectorId
      )
        ws.api.removeConn(edge.id, { unbind: false });
    }
  }, [workspaceLinkRevision, session.chats, session.activeChat, ws.api]);
  const chatConversationIdsRef = useRef<ReadonlyMap<string, string | undefined>>(new Map());
  const changedChatWindowIdsRef = useRef<ReadonlySet<string>>(new Set());
  useLayoutEffect((): void => {
    if (ws.wins === null) {
      changedChatWindowIdsRef.current = new Set();
      return;
    }
    const current = chatWindowConversationIds(ws.wins);
    const previous = chatConversationIdsRef.current;
    const changedWindowIds = new Set<string>();
    chatConversationIdsRef.current = current;
    for (const [windowId, chatId] of current) {
      if (!previous.has(windowId) || previous.get(windowId) === chatId) continue;
      changedWindowIds.add(windowId);
      for (const connection of ws.conns) {
        if (
          (connection.a === windowId || connection.b === windowId) &&
          isConversationGroundingConnection(connection, windowId, ws.winsById)
        ) {
          ws.api.removeConn(connection.id, { unbind: false });
        }
      }
    }
    changedChatWindowIdsRef.current = changedWindowIds;
    // workspaceLinkRevision is the cfg/connection signal; geometry-only window identity churn
    // must not retrigger this ownership transition scan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceLinkRevision, ws.api]);
  const retainCurrentFilesConnection = (
    conn: Connection,
    conversationId: string,
    scope: ChatConnectedScope,
  ): boolean =>
    retainUnchangedFilesConnection(
      conn,
      conversationId,
      scope,
      acknowledgedFilesScopesRef.current,
      acknowledgedFilesCorrelationsRef.current,
      ws.api,
      {
        confirmed: confirmedGroundingChatsRef.current.get(conversationId),
        fingerprints: acknowledgedFilesFingerprintsRef.current,
      },
    );
  const rebindFilesConnection = (conn: Connection): void => {
    const a = ws.winsById.get(conn.a);
    const b = ws.winsById.get(conn.b);
    if (a === undefined || b === undefined) return;
    const chatWindowId = chatWindowIdOf(conn, a, b);
    if (chatWindowId === null || changedChatWindowIdsRef.current.has(chatWindowId)) return;
    const nextScope = filesChatBindScope(a, b, Date.now());
    if (nextScope === null) return;
    const chatWindow = a.type === "chat" ? a : b;
    const conversationId =
      chatIdFromWindow(chatWindow) ?? chatWindowRuntimeTarget(chatWindowId)?.conversationId;
    if (conversationId === undefined) return;
    if (retainCurrentFilesConnection(conn, conversationId, nextScope)) return;
    const removal = heldChatScopeRemoval(conversationId, conn.id);
    if (removal !== undefined) {
      reportFilesScopeDecision(removal.correlationId, { decision: "automatic-suppressed" });
      return;
    }
    const target: ChatBindingTarget = {
      conversationId,
      sourceWindowId: a.type === "files" ? a.id : b.id,
      projectPath:
        persistedChatProjectPath(chatWindow) ??
        runtimeProjectPathForChat(chatWindowId, conversationId),
      isCurrent: (): boolean =>
        filesBindingTargetIsCurrent(
          wsConnectionsForBindingRef.current,
          wsWinsForBindingRef.current,
          conn,
          chatWindowId,
          conversationId,
        ),
    };
    void replaceFilesScope(chatWindowId, nextScope, boundScopeOf(conn), target, conn.id, true).then(
      (accepted) =>
        applyAcknowledgedFilesConnection(
          accepted,
          target,
          conn,
          nextScope,
          acknowledgedFilesScopesRef.current,
          ws.api,
        ),
    );
  };
  useLayoutEffect(() => {
    if (ws.wins === null) return;
    releaseObsoleteFailedChatScopeTransitions();
    reconcileFilesAcknowledgementFingerprints(
      ws.conns,
      acknowledgedFilesScopesRef.current,
      acknowledgedFilesFingerprintsRef.current,
      acknowledgedFilesCorrelationsRef.current,
    );
    const liveEdges = new Set(ws.conns.map((conn) => conn.id));
    pruneReleasedFilesConnections(releasedFilesConnectionsRef.current, liveEdges);
    pruneFilesAcknowledgements(acknowledgedFilesScopesRef.current, liveEdges);
    pruneFilesAcknowledgements(acknowledgedFilesCorrelationsRef.current, liveEdges);
    pruneFilesAcknowledgements(automaticFilesAmbiguitiesRef.current, liveEdges);
    pruneFilesAcknowledgements(automaticFilesRequestsRef.current, liveEdges);
    ws.conns.forEach(rebindFilesConnection);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- workspaceLinkRevision is the cfg/conn-change signal; ws.wins/winsById/conns are read fresh when it bumps (geometry-only frames must not re-run the scan)
  }, [replaceFilesScope, ws.api, workspaceLinkRevision]);

  const [pending, setPending] = useState<WindowType | null>(null);
  const [newWindowOpener, setNewWindowOpener] = useState<HTMLElement | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandPaletteOpener, setCommandPaletteOpener] = useState<HTMLElement | null>(null);
  const [windowPaletteOpen, setWindowPaletteOpen] = useState(false);
  const [editorHosts, setEditorHosts] = useState<ReadonlyMap<string, EditorPaletteHost>>(
    () => new Map(),
  );

  const winCount = ws.wins?.length ?? 0;
  const active = topWindow(ws.wins);
  const searchOwner = frontmostSearchRootOwner(ws.wins);
  // GEN-PERF-WORKSPACE-008 — keep the chrome props referentially stable across
  // geometry-only frames (see chromeWindowsSignatureOf): a fresh Set/array per
  // drag frame defeated the LeftRail/RightRail/Footer memos for whole gestures.
  const chromeWindowsSignature = useMemo(() => chromeWindowsSignatureOf(ws.wins), [ws.wins]);
  const openTools = useMemo(
    () => deriveOpenTools(ws.wins),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- chromeWindowsSignature covers the type membership deriveOpenTools reads; geometry-only frames must keep the Set identity
    [chromeWindowsSignature],
  );
  const footerWindows = useMemo(
    () => ws.wins ?? [],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the signature covers id/type/minimized/max/z and workspaceLinkRevision covers cfg — every field Footer renders; geometry-only frames must keep the array identity
    [chromeWindowsSignature, workspaceLinkRevision],
  );
  const { workbenchAttention, registerWorkbenchAttention, waitingWorkbenchId, waitingWorkbenches } =
    useWorkbenchAttentionRegistry(active?.id);
  const wsContextValue: WsContextValue = useMemo(
    () => ({ active, winCount, registerWorkbenchAttention }),
    [active, winCount, registerWorkbenchAttention],
  );
  const openCommands = useCallback((): void => {
    setCommandPaletteOpener(focusedModalOpener());
    setCommandPaletteOpen(true);
  }, []);
  const closeCommands = useCallback((): void => {
    setCommandPaletteOpen(false);
    setCommandPaletteOpener(null);
  }, []);
  const registerEditorHost = useCallback(
    (windowId: string, host: EditorPaletteHost): (() => void) => {
      setEditorHosts((current) => {
        const next = new Map(current);
        next.set(windowId, host);
        return next;
      });
      return () => {
        setEditorHosts((current) => {
          const next = new Map(current);
          next.delete(windowId);
          return next;
        });
      };
    },
    [],
  );
  const toggleWindowPalette = useCallback((): void => setWindowPaletteOpen((open) => !open), []);
  const closeWindowPalette = useCallback((): void => setWindowPaletteOpen(false), []);
  const selectFooterWindow = useCallback(
    (id: string): void => {
      ws.api.restore(id);
      setWindowPaletteOpen(false);
    },
    [ws.api],
  );
  const pick = useCallback(
    (type: WindowType): void => {
      if (opensDirectlyFromPalette(type)) {
        const createdId = ws.api.add(type);
        if (createdId !== null) focusCreatedWindow(createdId);
        return;
      }
      setNewWindowOpener(focusedModalOpener());
      setPending(type);
    },
    [ws.api],
  );
  const confirmNew = useCallback(
    (cfg: Cfg): void => {
      // Side effects live outside the setPending updater: StrictMode double-invokes updater
      // functions in dev, which would duplicate every window (and chat) created in here. The
      // dialog only renders while `pending` is non-null, so reading it from the closure is safe.
      const current = pending;
      setPending(null);
      setNewWindowOpener(null);
      if (current === null) return;
      const normalizedCfg = current === "editor" ? normalizeEditorWindowCfg(cfg) : cfg;
      const targetWindowCfg = prepareNewWindowCfg(
        current,
        normalizedCfg,
        undefined,
        session.activeProject?.path,
        session.creationModelChoice,
      );
      const createdId = ws.api.add(current, targetWindowCfg);
      // Chat windows create and persist their own conversation id inside the window renderer.
      // Clearing the prior binding above makes the existing singleton enter that canonical path.
      // uiux-fix F008 C053 — focus handoff: once the dialog unmounts, move focus into the freshly
      // created window (chat composer / first focusable control) instead of stranding it on
      // <body>. The dialog's unmount cleanup restores the trigger synchronously before this rAF
      // runs, so the handoff wins.
      if (createdId !== null) {
        focusCreatedWindow(createdId);
      }
    },
    [pending, session.activeProject?.path, session.creationModelChoice, ws.api],
  );
  // "Use in chat" from the Knowledge Pods overview opens a new chat directly, as the New chat
  // dialog does with its default title; the workspace then connects the pod to it. At the
  // parallel-session limit `add` refuses the window and the limit notice explains.
  const pendingKnowledgeFocus = useRef<{ readonly id: string; readonly cancel: () => void } | null>(
    null,
  );
  useEffect(() => {
    return (): void => pendingKnowledgeFocus.current?.cancel();
  }, []);
  useEffect(() => {
    const pending = pendingKnowledgeFocus.current;
    if (
      pending !== null &&
      ws.wins?.some((win) => win.id === pending.id && win.minimized !== true) !== true
    ) {
      pending.cancel();
      pendingKnowledgeFocus.current = null;
    }
  }, [ws.wins]);
  const openChatForKnowledge = useCallback((): string | null => {
    const cfg = prepareNewWindowCfg(
      "chat",
      { [CHAT_TITLE_IS_DEFAULT_CFG_KEY]: true },
      undefined,
      session.activeProject?.path,
      session.creationModelChoice,
    );
    const createdId = ws.api.add("chat", cfg);
    pendingKnowledgeFocus.current?.cancel();
    pendingKnowledgeFocus.current =
      createdId === null ? null : { id: createdId, cancel: focusKnowledgeChatComposer(createdId) };
    return createdId;
  }, [session.activeProject?.path, session.creationModelChoice, ws.api]);
  const closeDialog = useCallback((): void => {
    setPending(null);
    setNewWindowOpener(null);
  }, []);
  const statusRef = useRef<HTMLElement | null>(null);
  const setStatusRef = useCallback((node: HTMLElement | null): void => {
    statusRef.current = node;
  }, []);

  // Epic #518 / ADR-0028 — undo stack wired at the shell. The apply
  // dispatcher lives in shell-undo-bindings.ts so the integration is
  // unit-testable without mounting the whole AppShell tree.
  //
  // The openness read goes through the wins ref, not the render-time `ws.wins`: undo applies the
  // RECORDED state, so it must compare against the panel state at APPLY time (the user may have
  // moved the panel by hand since the action was pushed), and the ref is refreshed every render.
  const isPanelOpen = useCallback(
    (panel: WindowType): boolean => shellPanelIsOpen(wsWinsForBindingRef.current, panel),
    [],
  );
  const applyUndoAction = useCallback(
    (action: WorkspaceUiAction): void => applyShellUndoAction({ api: ws.api, isPanelOpen }, action),
    [isPanelOpen, ws.api],
  );
  const undoStack = useUndoStack({ apply: applyUndoAction });
  useLayoutEffect(() => {
    recordPanelClose.current = (panelWindow): void => {
      const panel = panelWindow.type;
      undoStack.push({
        kind: "ui.panel.toggle",
        panel,
        before: true,
        after: false,
        ...(panel === "search" ? { searchRoot: panelBindingRoot([panelWindow], panel) } : {}),
        ...(panel === "governedGit" ? { projectRoot: panelBindingRoot([panelWindow], panel) } : {}),
      });
    };
  }, [undoStack]);

  // W-4: reopening Git returns to the repository the person last chose in a Git window; the starting
  // project is only the fallback (gitReopenRoot owns the rule, ADR-0027).
  const rememberedGitRoot = useRememberedGitRoot(ws.wins);
  const sessionProjects = session.projects;
  const onTool = useCallback(
    (id: string): void => {
      if (!(id in WIN_TYPES)) return;
      const panel = id as WindowType;
      // Same predicate the apply dispatcher compares against, so the recorded state and the applied
      // state are one rule (shellPanelIsOpen) rather than two copies that can drift.
      const before = shellPanelIsOpen(ws.wins, panel);
      const opensSearch = panel === "search" && !before;
      const opensProjectGit = panel === "governedGit" && !before;
      let searchRoot: string | undefined;
      if (panel === "search") {
        searchRoot = before
          ? panelBindingRoot(ws.wins, "search")
          : resolveSearchRoot(activeWorkspace.activeRoot, searchOwner);
      }
      let projectRoot: string | undefined;
      if (panel === "governedGit") {
        projectRoot = before
          ? panelBindingRoot(ws.wins, "governedGit")
          : reopenGitRoot(rememberedGitRoot.current, sessionProjects, startingRoot);
      }
      const outcome = openShellTool(
        ws.api,
        panel,
        opensSearch,
        opensProjectGit,
        searchRoot,
        projectRoot,
      );
      // A raise or a blocked click opened and closed nothing, so there is nothing for undo to reverse.
      pushPanelToggleUnlessNoop(undoStack, outcome, {
        kind: "ui.panel.toggle",
        panel,
        before,
        after: !before,
        ...(panel === "search" ? { searchRoot } : {}),
        ...(panel === "governedGit" ? { projectRoot } : {}),
      });
    },
    [
      activeWorkspace.activeRoot,
      rememberedGitRoot,
      searchOwner,
      sessionProjects,
      startingRoot,
      undoStack,
      ws.api,
      ws.wins,
    ],
  );

  const managePods = useWorkspaceConnectorWindows(ws.api.add)?.managePods;
  useEffect(() => {
    const openModelSettings = (): void => openModelSettingsPanel(ws.api);
    const openModelMigration = (): void => managePods?.(true);
    window.addEventListener(OPEN_MODEL_SETTINGS_EVENT, openModelSettings);
    window.addEventListener(OPEN_MODEL_MIGRATION_EVENT, openModelMigration);
    return (): void => {
      window.removeEventListener(OPEN_MODEL_SETTINGS_EVENT, openModelSettings);
      window.removeEventListener(OPEN_MODEL_MIGRATION_EVENT, openModelMigration);
    };
  }, [managePods, ws.api]);

  const openEditorSettings = useCallback((): void => openEditorSettingsPanel(ws.api), [ws.api]);
  // Lets the editor's own capturing keydown listener (EditorWidget.tsx) invoke the shell action
  // directly, so command and settings shortcuts work while the cursor is inside Monaco. The shell keeps
  // ownership of opening the window and selecting its tab; the editor only owns chord recognition.
  const editorShellActions = useMemo(
    () => ({
      openCommands,
      openEditorSettings,
    }),
    [openEditorSettings, openCommands],
  );

  const onNewChat = useCallback((): void => pick("chat"), [pick]);
  const viewZoom = ws.view.zoom;
  const canFitView = footerWindows.some((win) => win.minimized !== true);
  const workspaceZoom: HeaderWorkspaceZoom = useMemo(
    () => ({
      zoom: viewZoom,
      canFit: canFitView,
      onZoomTo: ws.api.zoomTo,
      onFit: ws.api.fitView,
      onReset: ws.api.resetView,
    }),
    [viewZoom, canFitView, ws.api],
  );
  const onOpenFiles = useCallback((): void => pick("files"), [pick]);
  const onWaitingWorkbench = useCallback((): void => {
    if (waitingWorkbenchId !== undefined) selectFooterWindow(waitingWorkbenchId);
  }, [selectFooterWindow, waitingWorkbenchId]);
  // The rail's Workbench launcher opens one more Workbench per click, like New chat: the first in
  // slot 0, each further one in the lowest free slot, and past the limit the type-limit notice.
  const onNewWorkbench = useCallback((): void => {
    const createdId = ws.api.add("coding", { [NEW_WORKBENCH_CFG_KEY]: true });
    if (createdId !== null) focusCreatedWindow(createdId);
  }, [ws.api]);
  const railCounts = useMemo(
    () => railOpenCounts(ws.wins, parallelSessionLimit),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- chromeWindowsSignature covers the window types the counts read; geometry-only frames must keep the counts' identity
    [chromeWindowsSignature, parallelSessionLimit],
  );

  // uiux-fix F008 C220 — some tool surfaces used to be full pages. Once the workspace is hydrated,
  // open their singleton window via the existing tool seam (idempotent: only when not already open)
  // and normalize the URL back to "/". A /local-knowledge link asks for the pod list, so it leaves a
  // pod page the saved layout still holds.
  const deepLinkHandled = useRef(false);
  useEffect(() => {
    if (deepLinkHandled.current || ws.wins === null) return;
    deepLinkHandled.current = true;
    const path = stripTrailingSlashRun(window.location.pathname);
    const deepLinkTool = deepLinkToolFor(path);
    if (deepLinkTool === null) return;
    const open = ws.wins.find((w) => w.type === deepLinkTool);
    if (open === undefined) onTool(deepLinkTool);
    else if (deepLinkTool === "localKnowledge") {
      ws.api.update(open.id, { cfg: { ...open.cfg, ...POD_LIST_VIEW } });
    }
    window.history.replaceState(null, "", "/");
  }, [ws.api, ws.wins, onTool]);

  // Epic #518 / ADR-0028 — shell chords route through useKeyboardShortcuts so conflict detection
  // and editable-target guards apply to the command palette.
  const dispatchShortcut = useCallback(
    (commandId: string): void => {
      if (workspaceInteractionLocked()) return;
      if (commandId === "undo") undoStack.undo();
      else if (commandId === "redo") undoStack.redo();
      else if (commandId === "focus-status") statusRef.current?.focus();
      else if (commandId === "focus-workspace-search") {
        openOrFocusSearchWindow(ws.api, resolveSearchRoot(activeWorkspace.activeRoot, searchOwner));
      } else if (commandId === "workspace.commands") openCommands();
      else if (commandId === "open-editor-settings") openEditorSettings();
    },
    [activeWorkspace.activeRoot, openEditorSettings, openCommands, searchOwner, undoStack, ws.api],
  );
  useKeyboardShortcuts({ bindings: shellShortcutState.bindings, dispatch: dispatchShortcut });

  useEffect(() => {
    const root = document.documentElement;
    const setPointerModality = (): void => {
      root.dataset.inputModality = "pointer";
    };
    const setKeyboardModality = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "Tab") return;
      root.dataset.inputModality = "keyboard";
    };

    root.dataset.inputModality = "pointer";
    window.addEventListener("pointerdown", setPointerModality, true);
    window.addEventListener("mousedown", setPointerModality, true);
    window.addEventListener("keydown", setKeyboardModality, true);
    return (): void => {
      window.removeEventListener("pointerdown", setPointerModality, true);
      window.removeEventListener("mousedown", setPointerModality, true);
      window.removeEventListener("keydown", setKeyboardModality, true);
      delete root.dataset.inputModality;
    };
  }, []);

  const activeEditorHost =
    active?.type === "editor" && active.id.length > 0 ? (editorHosts.get(active.id) ?? null) : null;
  const configuredModelsAvailable = session.configuredModelsAvailable ?? session.models.length > 0;
  const needsGatewaySetup =
    !session.loading && session.error === undefined && !configuredModelsAvailable;
  const updateStartupReady = ws.wins !== null && !session.loading && !needsGatewaySetup;
  const openUpdatesFromStartup = useCallback((): void => {
    const createdId = ws.api.add("updates", { entrypoint: "startup" });
    if (createdId !== null) focusCreatedWindow(createdId);
  }, [ws.api]);

  // GEN-UI-A11Y-003 — while a genuinely modal dialog is open, take the complete background shell out
  // of the accessibility tree and tab order. The modal dialogs render as later siblings OUTSIDE
  // `.app`, so inerting `.app` leaves them fully operable while the header, rails, workspace, and
  // footer are all unavailable.
  const nestedModalOpen = useModalInteractionLockState();
  const modalOpen = pending !== null || commandPaletteOpen || needsGatewaySetup || nestedModalOpen;
  // GEN-UI-A11Y-003 — toggle `inert` AND `aria-hidden` imperatively so the modal lifecycle owns
  // the exact presence of both attributes across supported renderers. aria-hidden must not live in
  // JSX: React would commit it while the dialog's trigger (e.g. a rail button) still holds
  // focus inside `.app`, and Chrome blocks aria-hidden on an ancestor of the focused element.
  const backgroundRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const background = backgroundRef.current;
    if (background === null) return;
    applyBackgroundModalLock(background, modalOpen);
  }, [modalOpen]);

  return (
    <ModelSpeedThresholdsContext.Provider value={modelSpeedThresholds}>
      <ActiveWorkspaceProvider value={activeWorkspace}>
        <ChatSessionProvider value={session}>
          <EditorPaletteHostRegistryProvider register={registerEditorHost}>
            <EditorShellActionsProvider value={editorShellActions}>
              <WorkspaceReplaceBufferProvider>
                <WsContext.Provider value={wsContextValue}>
                  {/* GEN-UI-A11Y-004 — one always-mounted app-level live-region pair. The AnnouncerProvider
            renders its role="status"/role="alert" regions as siblings of `.app`, OUTSIDE the window
            layer, so they never unmount and any surface can post an outcome via useAnnouncer(). */}
                  <AnnouncerProvider>
                    <div ref={backgroundRef} className="app">
                      {/* WCAG 2.4.1 — bypass blocks: the first focusable element jumps keyboard
              users past the header/rail straight to the workspace (design/accessibility.html §04). */}
                      <a className="skip-link" href="#main">
                        {t("app.skipToContent")}
                      </a>
                      {/* WCAG 2.4.6 — visually-hidden page heading for screen readers */}
                      <h1 className="visually-hidden">{t("app.workspaceHeading")}</h1>
                      <Header
                        notice={BROWSER_APPROVAL_NOTICE}
                        workspaceZoom={workspaceZoom}
                        layoutLocked={ws.layoutLocked}
                        onToggleLayoutLock={ws.api.toggleLayoutLock}
                        onTileAll={ws.api.tileAll}
                        onSplitFront={ws.api.splitFront}
                        onCascade={ws.api.cascade}
                      />
                      <div className="mid">
                        <MemoryAllowedProbe onChange={setMemoryAllowed} />
                        {needsGatewaySetup ? null : (
                          <LeftRail
                            memoryAllowed={memoryAllowed}
                            openTools={openTools}
                            onTool={onTool}
                            onNewChat={onNewChat}
                            onNewWorkbench={onNewWorkbench}
                            onOpenFiles={onOpenFiles}
                            chatCount={railCounts.chat}
                            workbenchCount={railCounts.coding}
                            workbenchAttention={workbenchAttention}
                            onWaitingWorkbench={
                              waitingWorkbenchId === undefined ? undefined : onWaitingWorkbench
                            }
                            theme={theme}
                            onToggleTheme={toggleTheme}
                          />
                        )}
                        <div className={`stage ${styles.cmpStage}`} id="main" tabIndex={-1}>
                          <div className={styles.cmpNoticeRow}>
                            <UpdateStartupNotice
                              ready={updateStartupReady}
                              openUpdates={openUpdatesFromStartup}
                            />
                            {windowTypeLimit.refused === null ? null : (
                              <WindowTypeLimitNotice state={windowTypeLimit} wins={ws.wins} />
                            )}
                            <ShellFailureNotices health={backendHealth} />
                            {sourceConnectionNotice !== null && (
                              <SourceConnectionNotice
                                notice={sourceConnectionNotice}
                                onForget={
                                  unownedFilesConnectionId === null
                                    ? undefined
                                    : forgetUnownedFilesConnection
                                }
                                onDismiss={() => setSourceConnectionNotice(null)}
                              />
                            )}
                          </div>
                          <Workspace
                            ws={ws}
                            wsRef={wsRef}
                            onNewChat={onNewChat}
                            onOpenChatForKnowledge={openChatForKnowledge}
                          />
                        </div>
                        {needsGatewaySetup ? null : (
                          <RightRail openTools={openTools} onTool={onTool} />
                        )}
                      </div>
                      <Footer
                        winCount={winCount}
                        windows={footerWindows}
                        waitingWorkbenches={waitingWorkbenches}
                        windowPaletteOpen={windowPaletteOpen}
                        onToggleWindowPalette={toggleWindowPalette}
                        onSelectWindow={selectFooterWindow}
                        onCloseWindowPalette={closeWindowPalette}
                        statusRef={setStatusRef}
                        backendHealth={backendHealth}
                      />
                    </div>
                    {pending !== null && (
                      <NewWindowDialog
                        type={pending}
                        types={WIN_TYPES}
                        opener={newWindowOpener}
                        onConfirm={confirmNew}
                        onClose={closeDialog}
                      />
                    )}
                    {commandPaletteOpen ? (
                      <CommandPalette
                        api={ws.api}
                        toggleTool={onTool}
                        openPalettePick={pick}
                        theme={theme}
                        toggleTheme={toggleTheme}
                        undoStack={undoStack}
                        memoryAllowed={memoryAllowed}
                        editorHost={activeEditorHost}
                        shortcutLabels={shellShortcutState.labels}
                        opener={commandPaletteOpener}
                        onClose={closeCommands}
                      />
                    ) : null}
                    <FirstRunGatewaySetup needed={needsGatewaySetup} Dialog={GatewaySetupDialog} />
                  </AnnouncerProvider>
                </WsContext.Provider>
              </WorkspaceReplaceBufferProvider>
            </EditorShellActionsProvider>
          </EditorPaletteHostRegistryProvider>
        </ChatSessionProvider>
      </ActiveWorkspaceProvider>
    </ModelSpeedThresholdsContext.Provider>
  );
}

export function AppShell(): ReactNode {
  // Mount gate: the entire shell depends on client-only state (localStorage-backed
  // theme/twin/editor, the WebGL canvas, window dimensions). Under static export the
  // build-time prerender has none of that, so rendering the shell during hydration
  // mismatches the client and trips React #418. Gating on a post-mount flag makes the
  // server prerender and the client's first render byte-identical (an empty .app), then
  // swaps in the live shell after mount — eliminating every hydration mismatch at once.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    clearAppBootRecoveryReloadMarker();
    setMounted(true);
  }, []);
  // Register the static-shell service worker exactly once per client mount. The portable-first
  // app shell no longer advertises a browser install manifest, so this is cache/update plumbing,
  // not a browser-managed product installation path.
  useEffect(() => {
    void import("./install/registerSw")
      .then(({ registerSw }) => {
        registerSw();
      })
      .catch((error: unknown) => {
        reportClientDiagnostic("Service worker module could not load.", {
          kind: "other",
          errorKind: "unavailable",
          correlationId: newClientCorrelationId(),
          errorEvidence: clientErrorEvidence(error),
        });
      });
  }, []);
  // GEN-STAB-WINDOW-002 — unhandled promise rejections are surfaced once for every route by the
  // root layout's `ClientDiagnosticsRoot` (#3532); a second listener here reported each twice.
  // uiux-fix F039 C402 — the gate used to be a completely empty .app: from first paint until
  // hydration finished the user saw a bare surface colour with zero loading feedback. A pure-CSS
  // placeholder (pulsing logo, reduced-motion-safe) gives that feedback. The hydration guarantee
  // is untouched: the placeholder is static markup, so the build-time prerender and the client's
  // first render stay byte-identical.
  if (!mounted) {
    return <AppBootPlaceholder />;
  }
  return (
    <AppShellFrame>
      <AppShellInner />
    </AppShellFrame>
  );
}

/**
 * The mounted shell's provider frame. The error boundary sits INSIDE `I18nProvider` (so the recovery
 * surface is still translated) and ABOVE everything else: before it existed, any render-time throw
 * in the shell — including the fail-closed throw the keyboard-shortcut substrate raises for a
 * refused persisted binding — unmounted the desktop to a blank page with no way back. Exported so
 * the boundary's position in this exact tree is asserted rather than assumed.
 */
export function AppShellFrame({ children }: { readonly children: ReactNode }): ReactNode {
  useMissingPartAtHand();
  return (
    <I18nProvider>
      <AppShellBoundary>{children}</AppShellBoundary>
    </I18nProvider>
  );
}
