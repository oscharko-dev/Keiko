import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { useCallback, useState, type ComponentProps, type ReactNode } from "react";
import type {
  WorkspaceManifest,
  WorkspaceRootDescriptor,
  WorkspaceRootRef,
} from "@oscharko-dev/keiko-contracts";
import { WORKSPACE_TRUST_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/workspace-trust";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import type { Chat, ProjectWithAvailability } from "@/lib/types";
import type { ChatSessionApi } from "../hooks/useChatSession";
import type { WorkspaceManifestView } from "../hooks/useWorkspaceManifest";
import type { WindowRenderContext } from "../windows/WindowsRegistry";
import type { FilesWidget } from "./cards/FilesWidget";
import { useFilesNavigation } from "./cards/useFilesNavigation";
import type { EditorWidgetProps } from "./cards/EditorWidget";
import {
  ChatWindowSessionHost,
  executeChatCreationRequest,
  EditorWindowSessionHost,
  FilesWindowSessionHost,
  HOST_CHUNK_FALLBACKS,
  normalizedChatTitle,
  useChatCreationCoordinator,
} from "./SelectionAwareWorkspaceHosts";
import { subText } from "../windows/connectionUtils";
import { filesChatBindScope } from "../hooks/workspaceActions";
import { parsePersistedWindows, sanitizePersistedWindows } from "../hooks/workspace-persistence";
import type { AppWindow } from "../windows/types";
import { chatReferenceFingerprint } from "./chatReferenceFingerprint";
import { createInitialLayout } from "./cards/editorPaneGeometry";
import { chatWindowRuntimeTarget } from "../windows/chatWindowActivity";

const reportFilesScopeDecisionMock = vi.hoisted(() => vi.fn());
const reportClientDiagnosticMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: reportClientDiagnosticMock,
  reportFilesScopeDecision: reportFilesScopeDecisionMock,
}));

const addRoot = vi.hoisted(() => vi.fn());
const disposeRoot = vi.hoisted(() => vi.fn());
const manifestRef = vi.hoisted(() => ({ current: null as WorkspaceManifest | null }));
const manifestLoadingRef = vi.hoisted(() => ({ current: false }));
const manifestAccessRef = vi.hoisted(
  () =>
    ({
      current: "available",
    }) as {
      current: WorkspaceManifestView["pathReadAuthority"];
    },
);
const refreshManifest = vi.hoisted(() => vi.fn(async () => undefined));
type UpdateChat = (
  id: string,
  patch: { readonly title: string },
) => Promise<{ readonly chat: Chat }>;
const updateChatMock = vi.hoisted((): Mock<UpdateChat> => vi.fn<UpdateChat>());
type FetchChats = (
  projectPath: string,
  correlationId?: string,
) => Promise<{ readonly chats: readonly Chat[] }>;
const fetchChatsMock = vi.hoisted((): Mock<FetchChats> => vi.fn<FetchChats>());

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  fetchChats: fetchChatsMock,
  updateChat: updateChatMock,
}));

// The mock answers the real `WorkspaceManifestView` shape — `issue` is `"load" | "mutation" | null`,
// and a host that reads `issue === null` must not be told `undefined` by its own test double.
vi.mock("../hooks/useWorkspaceManifest", () => ({
  useWorkspaceManifest: (): WorkspaceManifestView => ({
    manifest: manifestRef.current,
    pathReadAuthority: manifestAccessRef.current,
    loading: manifestLoadingRef.current,
    issue: null,
    mutating: false,
    refresh: refreshManifest,
    addRoot,
    removeRoot: vi.fn(async () => true),
    reorderRoots: vi.fn(async () => true),
    focusRoot: vi.fn(async () => true),
  }),
}));

vi.mock("@oscharko-dev/keiko-editor", () => ({
  disposeEditorModelRegistryRoot: (...args: unknown[]) => disposeRoot(...args),
}));

// Minimal chat-session double for ChatWindowSessionHost's own branches (target-missing / found).
// Kept separate from the manifest/editor mocks above because those hosts never call this hook.
const chatSessionState = vi.hoisted(() => ({
  activeChat: undefined as Chat | undefined,
  activeProject: undefined as ProjectWithAvailability | undefined,
  chats: [] as Chat[],
  projects: [] as ProjectWithAvailability[],
  loading: false,
  error: undefined as string | undefined,
  clearError: vi.fn(),
  memoryEnabled: true,
  openChat: vi.fn(async (_chat: Chat): Promise<void> => undefined),
  openNewChat: vi.fn<ChatSessionApi["openNewChat"]>(
    async (): Promise<Chat | undefined> => undefined,
  ),
  openProject: vi.fn(async (_project: ProjectWithAvailability): Promise<void> => undefined),
  replaceChat: vi.fn((_chat: Chat): void => undefined),
  setMemoryEnabled: vi.fn((_enabled: boolean): void => undefined),
}));
const defaultOpenNewChat = chatSessionState.openNewChat;
const useChatSessionMock = vi.hoisted(() => vi.fn());
const providedChatSessions = vi.hoisted(() => [] as unknown[]);
// The correlation id of the chat list load a restored window's binding evidence names (#3557).
const chatListCorrelationIdMock = vi.hoisted(() =>
  vi.fn((_projectPath: string): string | undefined => undefined),
);

vi.mock("../hooks/useChatSession", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useChatSession")>();
  return {
    ...actual,
    chatListCorrelationId: chatListCorrelationIdMock,
    useChatSession: (): unknown => useChatSessionMock(),
  };
});

vi.mock("../context/ChatSessionContext", (): object => ({
  ChatSessionProvider: ({
    children,
    value,
  }: {
    readonly children: ReactNode;
    readonly value: unknown;
  }): ReactNode => {
    providedChatSessions.push(value);
    return children;
  },
  useChatSessionContext: (): typeof chatSessionState => chatSessionState,
}));

vi.mock("../ChatWindow", (): { readonly ChatWindow: () => ReactNode } => ({
  ChatWindow: (): ReactNode => <div data-testid="chat-window" />,
}));

// Records the root identity and the reveal triple each mounted editor was handed, so a test can see
// who a targeted request actually reached. The multi-root host mounts inactive roots inside a hidden
// `<Activity>`, so the record — not the DOM — is what proves a root was handed nothing.
const editorProps = vi.hoisted(
  () =>
    [] as {
      root: string | undefined;
      reveal: string;
      workspaceTrustUiAvailable: boolean | undefined;
    }[],
);
// The workspace-change callback each mounted editor was given, so a test can drive the same
// re-homing the real widget performs when it changes its own root.
const editorHandlers = vi.hoisted(() => [] as EditorWidgetProps["onWorkspaceChange"][]);

vi.mock("./cards/EditorWidget", () => ({
  EditorWidget: ({
    root,
    revealLineStart,
    revealLineEnd,
    revealRequestId,
    onWorkspaceChange,
    workspaceTrustUiAvailable,
  }: EditorWidgetProps): ReactNode => {
    const reveal = `${String(revealLineStart ?? "")}:${String(revealLineEnd ?? "")}:${revealRequestId ?? ""}`;
    editorProps.push({ root, reveal, workspaceTrustUiAvailable });
    editorHandlers.push(onWorkspaceChange);
    return <div data-testid={`editor-${root ?? "none"}`}>{reveal}</div>;
  },
}));

vi.mock("../workspace-trust/useWorkspaceTrust", () => ({
  useWorkspaceTrust: (projectId: string) => ({
    status: {
      kind: "workspace-trust-status",
      schemaVersion: WORKSPACE_TRUST_SCHEMA_VERSION,
      projectId,
      trust: "trusted",
      decidedBy: "server",
      reason: "human-grant",
      revision: 1,
    },
  }),
}));

// Keep the real navigation initializer so a remount exercises the same restore as FilesWidget.
const filesActiveFileChange = vi.hoisted(() => ({
  current: undefined as ComponentProps<typeof FilesWidget>["onActiveFileChange"],
}));
const filesRootSelectionTarget = vi.hoisted(() => ({ current: "/work" }));
vi.mock("./cards/FilesWidget", () => ({
  FilesWidget: ({
    root,
    resolvedRoot,
    activeFilePath,
    initialDirectoryPath,
    onRootChange,
    onActiveFileChange,
  }: ComponentProps<typeof FilesWidget>): ReactNode => {
    filesActiveFileChange.current = onActiveFileChange;
    const navigation = useFilesNavigation(
      root ?? "",
      onRootChange,
      initialDirectoryPath,
      resolvedRoot,
    );
    return onRootChange === undefined ? (
      <div
        data-testid="files-without-root-bar"
        data-directory={navigation.path}
        data-file={activeFilePath}
        data-resolved-root={resolvedRoot}
      />
    ) : (
      <button
        type="button"
        data-file={activeFilePath}
        data-directory={navigation.path}
        onClick={() => onRootChange(filesRootSelectionTarget.current)}
      >
        go up
      </button>
    );
  },
}));

function root(rootRef: string, canonicalRoot: string): WorkspaceRootDescriptor {
  return {
    rootRef: rootRef as WorkspaceRootRef,
    canonicalRoot,
    displayName: canonicalRoot.slice(1),
    identityDigest: "a".repeat(64) as WorkspaceRootDescriptor["identityDigest"],
    sourceDigest: { outcome: "absent" },
  };
}

function manifestOf(
  workspaceId: string,
  roots: readonly WorkspaceRootDescriptor[],
): WorkspaceManifest {
  return {
    kind: "workspace-manifest",
    schemaVersion: 1,
    manifestRef: "manifest-a" as WorkspaceManifest["manifestRef"],
    manifestDigest: "b".repeat(64) as WorkspaceManifest["manifestDigest"],
    workspaceId,
    revision: 1,
    roots,
    focusedRootRef: roots[0]!.rootRef,
  };
}

function singleRootManifest(canonicalRoot: string): WorkspaceManifest {
  return manifestOf("workspace-a", [root("root-a", canonicalRoot)]);
}

const REPO_A = root("root-a", "/repo-a");
const REPO_B = root("root-b", "/repo-b");
const REPO_C = root("root-c", "/repo-c");
const ONE_ROOT = manifestOf("workspace-a", [REPO_A]);
const TWO_ROOTS = manifestOf("workspace-a", [REPO_A, REPO_B]);
const THREE_ROOTS = manifestOf("workspace-a", [REPO_A, REPO_B, REPO_C]);
const OTHER_WORKSPACE = manifestOf("workspace-b", [root("root-x", "/repo-x")]);

function context(overrides: Partial<WindowRenderContext> = {}): WindowRenderContext {
  return {
    windowId: "window-1",
    activeRoot: null,
    activeBinding: null,
    updateCfg: vi.fn(),
    openEditorFile: vi.fn(),
    openWindow: vi.fn(),
    ...overrides,
  } as unknown as WindowRenderContext;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let rejectPromise: ((reason?: unknown) => void) | undefined;
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve, reject): void => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    reject: (reason?: unknown): void => {
      rejectPromise?.(reason);
    },
    resolve: (value: T): void => {
      resolvePromise?.(value);
    },
  };
}

function chatFixture(id: string, title: string, timestamp: number): Chat {
  return {
    id,
    projectPath: "/repo",
    title,
    selectedModel: "example-chat-model",
    branchLabel: undefined,
    status: undefined,
    connectedScope: undefined,
    localKnowledgeScope: undefined,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function ChatCreationRetryHarness({ ctx }: { readonly ctx: WindowRenderContext }): ReactNode {
  const [cfg, setCfg] = useState<Record<string, unknown>>({ newChatRequestId: "failed-creation" });
  const updateCfg = useCallback<WindowRenderContext["updateCfg"]>(
    (patch): void => {
      ctx.updateCfg(patch);
      setCfg((previous) => ({ ...previous, ...patch }));
    },
    [ctx],
  );
  return (
    <I18nProvider>
      <ChatWindowSessionHost cfg={cfg} ctx={{ ...ctx, updateCfg }} />
    </I18nProvider>
  );
}

// `boundRoot` is what `resolveBoundRoot` hands the host: the ACTIVE task workspace overrides the
// window's own cfg root (ADR-0090 D4), so the two differ exactly while a binding is in effect.
function editorHost(
  cfg: Record<string, unknown>,
  ctx: WindowRenderContext,
  boundRoot?: string,
): ReactNode {
  const configuredRoot = typeof cfg["root"] === "string" ? cfg["root"] : undefined;
  return (
    <I18nProvider>
      <EditorWindowSessionHost cfg={cfg} ctx={ctx} root={boundRoot ?? configuredRoot} />
    </I18nProvider>
  );
}

// Every distinct reveal triple a root's editor was handed across the whole test, so an assertion can
// say "this root never once saw the request" rather than only "it does not see it right now".
function revealsFor(targetRoot: string): readonly string[] {
  return [
    ...new Set(
      editorProps.filter((entry) => entry.root === targetRoot).map((entry) => entry.reveal),
    ),
  ];
}

// A cfg patch read back from the spy, narrowed rather than asserted: a test that silently reads
// `undefined` off a call that never happened would pass every "is undefined" expectation below.
function lastCfgPatch(ctx: WindowRenderContext): Record<string, unknown> {
  const patch: unknown = vi.mocked(ctx.updateCfg).mock.calls.at(-1)?.[0];
  if (typeof patch !== "object" || patch === null) {
    throw new Error("expected updateCfg to have been called with a patch object");
  }
  return patch as Record<string, unknown>;
}

function cfgPatches(ctx: WindowRenderContext): readonly Record<string, unknown>[] {
  return vi.mocked(ctx.updateCfg).mock.calls.map(([patch]) => patch);
}

afterEach(() => {
  filesRootSelectionTarget.current = "/work";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  window.localStorage.clear();
  editorProps.length = 0;
  editorHandlers.length = 0;
  manifestRef.current = null;
  manifestLoadingRef.current = false;
  manifestAccessRef.current = "available";
  chatSessionState.openNewChat = defaultOpenNewChat;
  chatSessionState.activeChat = undefined;
  chatSessionState.activeProject = undefined;
  chatSessionState.chats = [];
  chatSessionState.projects = [];
  chatSessionState.loading = false;
  chatSessionState.error = undefined;
  chatSessionState.clearError.mockReset();
  chatSessionState.openProject.mockImplementation(async (): Promise<void> => undefined);
  chatSessionState.memoryEnabled = true;
  useChatSessionMock.mockReset();
  useChatSessionMock.mockImplementation(() => chatSessionState);
  providedChatSessions.length = 0;
  fetchChatsMock.mockReset();
  fetchChatsMock.mockResolvedValue({ chats: [] });
  chatListCorrelationIdMock.mockReset();
});

useChatSessionMock.mockImplementation(() => chatSessionState);
fetchChatsMock.mockResolvedValue({ chats: [] });

describe("EditorWindowSessionHost managed task workspace access", () => {
  it("suppresses workspace-trust presentation for the active managed task root", async () => {
    const activeRoot = "/managed/task";
    const ctx = context({
      activeRoot,
      activeBinding: {
        schemaVersion: "1",
        workspaceId: "ws-managed",
        taskId: "task-managed",
        activeRoot,
        boundSurfaces: ["editor"],
        gitDeliveryRoot: activeRoot,
        editorProjectRoot: activeRoot,
      },
    });

    render(editorHost({ root: "/repo" }, ctx, activeRoot));

    expect(await screen.findByTestId(`editor-${activeRoot}`)).toBeInTheDocument();
    expect(editorProps.at(-1)).toMatchObject({
      root: activeRoot,
      workspaceTrustUiAvailable: false,
    });
  });

  it("renders one calm note and does not mount the editor while the browser is unpaired", () => {
    const activeRoot = "/managed/task";
    manifestAccessRef.current = "unpaired";
    const ctx = context({
      activeRoot,
      activeBinding: {
        schemaVersion: "1",
        workspaceId: "ws-managed",
        taskId: "task-managed",
        activeRoot,
        boundSurfaces: ["editor"],
        gitDeliveryRoot: activeRoot,
        editorProjectRoot: activeRoot,
      },
    });

    render(editorHost({ root: "/repo" }, ctx, activeRoot));

    expect(screen.getByRole("note", { name: "This browser is not connected" })).toBeInTheDocument();
    expect(screen.queryByTestId(`editor-${activeRoot}`)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a normal folder usable when only managed workspace authority is unpaired", async () => {
    manifestAccessRef.current = "unpaired";
    render(editorHost({ root: "/repo" }, context()));

    expect(await screen.findByTestId("editor-/repo")).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("offers an explicit retry without clearing the active task workspace", async () => {
    const activeRoot = "/managed/task";
    manifestAccessRef.current = "unavailable";
    const ctx = context({
      activeRoot,
      activeBinding: {
        schemaVersion: "1",
        workspaceId: "ws-managed",
        taskId: "task-managed",
        activeRoot,
        boundSurfaces: ["editor"],
        gitDeliveryRoot: activeRoot,
        editorProjectRoot: activeRoot,
      },
    });
    render(editorHost({}, ctx, activeRoot));

    await userEvent.click(screen.getByRole("button", { name: "Check again" }));

    expect(refreshManifest).toHaveBeenCalledOnce();
    expect(ctx.updateCfg).not.toHaveBeenCalled();
  });

  it("renders natural German copy when German is selected", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const activeRoot = "/managed/task";
    manifestAccessRef.current = "unpaired";
    const ctx = context({
      activeRoot,
      activeBinding: {
        schemaVersion: "1",
        workspaceId: "ws-managed",
        taskId: "task-managed",
        activeRoot,
        boundSurfaces: ["editor"],
        gitDeliveryRoot: activeRoot,
        editorProjectRoot: activeRoot,
      },
    });

    render(editorHost({}, ctx, activeRoot));

    expect(
      screen.getByRole("note", {
        name: "Dieser Browser ist nicht verbunden",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Das ausgewählte Projekt ist verfügbar, aber seine privaten Task-Workspace-Inhalte brauchen einen verbundenen Browser. Wähle „Browser verbinden“, um weiterzuarbeiten.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Erneut prüfen" })).toBeNull();
  });
});

// Release-audit F-08: the Files window shares the editor's managed-access gate. Without it, an
// unpaired window targeting the bound managed task-workspace root rendered the raw denials
// ("Git unavailable", "The requested path is excluded from the read surface.") instead of naming
// the real condition — the browser window is not paired (ADR-0141).
describe("FilesWindowSessionHost managed task workspace access (F-08)", () => {
  function filesHost(
    cfg: Record<string, unknown>,
    ctx: WindowRenderContext,
    boundRoot?: string,
  ): ReactNode {
    const configuredRoot = typeof cfg["root"] === "string" ? cfg["root"] : undefined;
    return (
      <I18nProvider>
        <FilesWindowSessionHost cfg={cfg} ctx={ctx} root={boundRoot ?? configuredRoot} />
      </I18nProvider>
    );
  }

  function managedContext(activeRoot: string): WindowRenderContext {
    return context({
      activeRoot,
      activeBinding: {
        schemaVersion: "1",
        workspaceId: "ws-managed",
        taskId: "task-managed",
        activeRoot,
        boundSurfaces: ["editor"],
        gitDeliveryRoot: activeRoot,
        editorProjectRoot: activeRoot,
      },
    });
  }

  it("restores selection only in its owning worktree after a paired-session remount (FU-1221-04.1)", async () => {
    const first = "/managed/first";
    const second = "/managed/second";
    const cfg = {
      root: "/repo",
      resolvedRoot: first,
      activeDirectoryPath: "docs",
      activeFilePath: "docs/readme.md",
    };
    const view = render(filesHost(cfg, managedContext(first), first));
    const original = await screen.findByTestId("files-without-root-bar");
    expect(original).toHaveAttribute("data-directory", "docs");
    expect(original).toHaveAttribute("data-file", "docs/readme.md");

    manifestAccessRef.current = "unpaired";
    view.rerender(filesHost(cfg, managedContext(second), second));
    expect(screen.queryByTestId("files-without-root-bar")).toBeNull();
    expect(reportFilesScopeDecisionMock).not.toHaveBeenCalled();

    manifestAccessRef.current = "available";
    view.rerender(filesHost(cfg, managedContext(second), second));
    const switched = await screen.findByTestId("files-without-root-bar");
    expect(switched).not.toHaveAttribute("data-directory");
    expect(switched).not.toHaveAttribute("data-file");
    expect(switched).not.toHaveAttribute("data-resolved-root");
    expect(reportFilesScopeDecisionMock).toHaveBeenCalledWith(expect.any(String), {
      decision: "root-replaced",
    });
  });

  it("keeps a pinned folder's canonical alias but rejects a departed worktree selection", async () => {
    const cfg = {
      root: "/checkout",
      rootBinding: "coding-repository",
      resolvedRoot: "/canonical/checkout",
      activeDirectoryPath: "docs",
    };
    const view = render(filesHost(cfg, managedContext("/managed")));
    expect(await screen.findByRole("button", { name: "go up" })).toHaveAttribute(
      "data-directory",
      "docs",
    );
    view.unmount();

    const stale = { ...cfg, resolvedRoot: "/repo/.keiko/task-workspaces/first" };
    render(filesHost(stale, context()));
    expect(await screen.findByRole("button", { name: "go up" })).not.toHaveAttribute(
      "data-directory",
    );
  });

  it("keeps an unpinned folder's selection under its canonical alias but not in another worktree", async () => {
    // The saved selection is the one the window itself writes for a server-side canonical root.
    const ctx = context();
    const first = render(filesHost({ root: "/var/project" }, ctx, "/var/project"));
    await screen.findByTestId("files-without-root-bar");
    filesActiveFileChange.current?.("docs/readme.md", "/private/var/project", "docs");
    const cfg = { root: "/var/project", ...vi.mocked(ctx.updateCfg).mock.calls[0]?.[0] };
    expect(cfg).toMatchObject({ resolvedRoot: "/private/var/project" });
    first.unmount();

    const view = render(filesHost(cfg, context(), "/var/project"));
    expect(await screen.findByTestId("files-without-root-bar")).toHaveAttribute(
      "data-directory",
      "docs",
    );
    expect(reportFilesScopeDecisionMock).not.toHaveBeenCalled();
    view.unmount();

    render(filesHost(cfg, managedContext("/managed/other"), "/managed/other"));
    expect(await screen.findByTestId("files-without-root-bar")).not.toHaveAttribute(
      "data-directory",
    );
    expect(reportFilesScopeDecisionMock).toHaveBeenCalledWith(expect.any(String), {
      decision: "root-replaced",
    });
  });

  it("reports no replaced selection while there is nothing to compare it with", async () => {
    const cfg = { resolvedRoot: "/repo", activeDirectoryPath: "docs", activeFilePath: "docs/a.ts" };
    const rootless = render(filesHost(cfg, context()));
    await screen.findByRole("button", { name: "go up" });
    expect(screen.getByRole("button", { name: "go up" })).toHaveAttribute("data-file", "docs/a.ts");
    rootless.unmount();

    manifestLoadingRef.current = true;
    render(
      filesHost(
        { root: "/repo-a", resolvedRoot: "/repo-b", activeDirectoryPath: "docs" },
        context(),
      ),
    );
    await screen.findByTestId("files-without-root-bar");
    expect(reportFilesScopeDecisionMock).not.toHaveBeenCalled();
  });

  it("reports no replaced selection for a window that stored no folder at all", async () => {
    render(filesHost({ activeDirectoryPath: "docs" }, context(), "/repo"));
    expect(await screen.findByTestId("files-without-root-bar")).toHaveAttribute(
      "data-directory",
      "docs",
    );
    expect(reportFilesScopeDecisionMock).not.toHaveBeenCalled();
  });

  it.each([
    ["one root", 1],
    ["several roots", 0],
  ])("settles a selection cleared before the manifest loaded (%s)", async (_name, reports) => {
    const stale = { root: "/repo-a", resolvedRoot: "/repo-b", activeDirectoryPath: "docs" };
    manifestLoadingRef.current = true;
    const view = render(filesHost(stale, context()));
    await screen.findByTestId("files-without-root-bar");
    // The mounted widget reports its own folder at once, which clears the saved selection.
    const cleared = { root: "/repo-a", resolvedRoot: "/repo-a", selectionRoot: "/repo-a" };
    view.rerender(filesHost(cleared, context()));
    expect(reportFilesScopeDecisionMock).not.toHaveBeenCalled();

    manifestLoadingRef.current = false;
    manifestRef.current =
      reports === 1
        ? singleRootManifest("/repo-a")
        : manifestOf("workspace-a", [REPO_A, root("root-b", "/repo-b")]);
    view.rerender(filesHost(cleared, context()));
    expect(reportFilesScopeDecisionMock).toHaveBeenCalledTimes(reports);
  });

  it("waits for a manifest it can read before it reports a replaced selection", async () => {
    const stale = { root: "/repo-a", resolvedRoot: "/repo-b", activeDirectoryPath: "docs" };
    manifestAccessRef.current = "unavailable";
    const view = render(filesHost(stale, context()));
    await screen.findByTestId("files-without-root-bar");
    expect(reportFilesScopeDecisionMock).not.toHaveBeenCalled();
    manifestAccessRef.current = "available";
    view.rerender(filesHost(stale, context()));
    expect(reportFilesScopeDecisionMock).toHaveBeenCalledTimes(1);
  });

  it("reports one replaced selection once while the manifest is read again", async () => {
    const stale = { root: "/repo-a", resolvedRoot: "/repo-b", activeDirectoryPath: "docs" };
    const view = render(filesHost(stale, context()));
    await waitFor(() => expect(reportFilesScopeDecisionMock).toHaveBeenCalledTimes(1));
    for (const loading of [true, false]) {
      manifestLoadingRef.current = loading;
      view.rerender(filesHost(stale, context()));
    }
    expect(reportFilesScopeDecisionMock).toHaveBeenCalledTimes(1);

    // Another replacement of the same root is reported again.
    const cleared = { root: "/repo-a", resolvedRoot: "/repo-a", selectionRoot: "/repo-a" };
    view.rerender(filesHost(cleared, context()));
    view.rerender(filesHost(stale, context()));
    expect(reportFilesScopeDecisionMock).toHaveBeenCalledTimes(2);
  });

  it("does not claim another root's selection for the window's own root in a multi-root project", async () => {
    const other = root("root-b", "/repo-b");
    manifestRef.current = {
      ...manifestOf("workspace-a", [REPO_A, other]),
      focusedRootRef: other.rootRef,
    };
    const ctx = context();
    const cfg = { root: "/repo-a", resolvedRoot: "/repo-b", activeDirectoryPath: "docs" };
    render(filesHost(cfg, ctx, "/repo-a"));
    await waitFor(() =>
      expect(ctx.updateCfg).toHaveBeenLastCalledWith(
        expect.objectContaining({ resolvedRoot: "/repo-b", selectionRoot: undefined }),
      ),
    );
    expect(reportFilesScopeDecisionMock).not.toHaveBeenCalled();
  });

  it("renders the paired-session note instead of the raw denials while unpaired", () => {
    const activeRoot = "/managed/task";
    manifestAccessRef.current = "unpaired";

    render(filesHost({ root: "/repo" }, managedContext(activeRoot), activeRoot));

    expect(screen.getByRole("note", { name: "This browser is not connected" })).toBeInTheDocument();
    expect(screen.queryByTestId("files-without-root-bar")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a normal folder's Files window usable while only managed authority is unpaired", async () => {
    manifestAccessRef.current = "unpaired";

    render(filesHost({ root: "/repo" }, context()));

    expect(await screen.findByTestId("files-without-root-bar")).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("offers an explicit recheck of managed access without clearing the window", async () => {
    const activeRoot = "/managed/task";
    manifestAccessRef.current = "unavailable";
    const ctx = managedContext(activeRoot);

    render(filesHost({}, ctx, activeRoot));
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));

    expect(refreshManifest).toHaveBeenCalledOnce();
    expect(ctx.updateCfg).not.toHaveBeenCalled();
  });
});

// Issue #2621 — the removed-root disposal and the reveal both belong to this host, because it is the
// one layer that is mounted for a single-root AND a multi-root workspace and therefore sees every
// transition between them.
describe("EditorWindowSessionHost removed-root model disposal (#2621)", () => {
  it("disposes the removed root's models when a two-root workspace drops to one", async () => {
    // Regression: the diff lived inside MultiRootEditorHost, whose own branch condition is
    // `roots.length > 1`. Removing one root of two therefore unmounted the component that owned the
    // disposal on the very transition that had to fire it, so the effect never ran against a
    // manifest the removed root was missing from and /repo-b's Monaco models stayed retained.
    const ctx = context();
    manifestRef.current = TWO_ROOTS;
    const view = render(editorHost({ root: "/repo-a" }, ctx));
    await screen.findByTestId("editor-/repo-a");
    expect(disposeRoot).not.toHaveBeenCalled();

    manifestRef.current = ONE_ROOT;
    view.rerender(editorHost({ root: "/repo-a" }, ctx));

    expect(disposeRoot).toHaveBeenCalledTimes(1);
    expect(disposeRoot).toHaveBeenCalledWith("/repo-b", true);
  });

  it("disposes exactly the removed root when a three-root workspace loses one", async () => {
    const ctx = context();
    manifestRef.current = THREE_ROOTS;
    const view = render(editorHost({ root: "/repo-a" }, ctx));
    await screen.findByTestId("editor-/repo-a");

    manifestRef.current = TWO_ROOTS;
    view.rerender(editorHost({ root: "/repo-a" }, ctx));

    // Exactly the departed root — the two survivors keep every model they had open.
    expect(disposeRoot).toHaveBeenCalledTimes(1);
    expect(disposeRoot).toHaveBeenCalledWith("/repo-c", true);
  });

  it("treats the first workspace it ever sees as a baseline, not as a removal", async () => {
    // The production first render has no manifest yet (useWorkspaceManifest starts at null and
    // fetches), so this is the state every real session begins in — and the one every other test
    // here skips by seeding a manifest up front.
    const ctx = context();
    manifestRef.current = null;
    const view = render(editorHost({ root: "/repo-a" }, ctx));
    await screen.findByTestId("editor-/repo-a");

    manifestRef.current = TWO_ROOTS;
    view.rerender(editorHost({ root: "/repo-a" }, ctx));
    expect(disposeRoot).not.toHaveBeenCalled();

    manifestRef.current = ONE_ROOT;
    view.rerender(editorHost({ root: "/repo-a" }, ctx));
    expect(disposeRoot).toHaveBeenCalledTimes(1);
    expect(disposeRoot).toHaveBeenCalledWith("/repo-b", true);
  });

  it("never disposes without proof that a root left the same workspace", async () => {
    // Forced disposal destroys dirty buffers in every window that shares the root, so it needs two
    // manifests of one workspace to compare. Each phase below is a state that looks like a removal
    // from the inside of the diff but is not one.
    const ctx = context();
    manifestRef.current = TWO_ROOTS;
    const view = render(editorHost({ root: "/repo-a" }, ctx));
    await screen.findByTestId("editor-/repo-a");

    // Same manifest again: a re-render is not a removal.
    view.rerender(editorHost({ root: "/repo-a" }, ctx));
    expect(disposeRoot).not.toHaveBeenCalled();

    // A different workspace is navigation, not removal — /repo-a and /repo-b are still open
    // elsewhere and must keep their models. Crossing back is not a removal either.
    manifestRef.current = OTHER_WORKSPACE;
    view.rerender(editorHost({ root: "/repo-x" }, ctx));
    manifestRef.current = TWO_ROOTS;
    view.rerender(editorHost({ root: "/repo-a" }, ctx));
    expect(disposeRoot).not.toHaveBeenCalled();

    // No manifest: loading, a failed load, or a V1 root is absence of evidence, not evidence a root
    // was removed.
    manifestRef.current = null;
    view.rerender(editorHost({ root: "/repo-a" }, ctx));
    expect(disposeRoot).not.toHaveBeenCalled();

    // The last workspace actually observed survives that gap as the baseline, so the removal that
    // becomes visible afterwards is still recognised as one.
    manifestRef.current = ONE_ROOT;
    view.rerender(editorHost({ root: "/repo-a" }, ctx));
    expect(disposeRoot).toHaveBeenCalledTimes(1);
    expect(disposeRoot).toHaveBeenCalledWith("/repo-b", true);
  });
});

describe("EditorWindowSessionHost departed-root retarget (#2747)", (): void => {
  it("retargets a window whose configured root left the workspace", async (): Promise<void> => {
    // The window keeps its root from cfg, not from the manifest, so removing that root left it
    // rendering a root the workspace no longer has — while #2621's disposal force-disposed exactly
    // that root's models underneath it, leaving Monaco bound to a disposed model.
    const ctx = context();
    manifestRef.current = TWO_ROOTS;
    const view = render(
      editorHost(
        {
          root: "/repo-b",
          file: "src/gone.ts",
          revealLineStart: 10,
          revealLineEnd: 12,
          revealRequestId: "reveal-1",
        },
        ctx,
      ),
    );
    await screen.findByTestId("editor-/repo-b");
    expect(ctx.updateCfg).not.toHaveBeenCalled();

    manifestRef.current = ONE_ROOT;
    view.rerender(editorHost({ root: "/repo-b", file: "src/gone.ts" }, ctx));

    const patch = lastCfgPatch(ctx);
    // The focused survivor, and nothing that described the root that left.
    expect(patch["root"]).toBe("/repo-a");
    expect(patch["file"]).toBeUndefined();
    expect(patch["layoutJson"]).toBeUndefined();
    // Both boundaries, not just the id: dropping either one would leave a stale half-range behind.
    expect(patch["revealLineStart"]).toBeUndefined();
    expect(patch["revealLineEnd"]).toBeUndefined();
    expect(patch["revealRequestId"]).toBeUndefined();
    expect(Object.keys(patch)).toEqual(
      expect.arrayContaining([
        "file",
        "openFiles",
        "layoutJson",
        "revealLineStart",
        "revealLineEnd",
        "revealRequestId",
      ]),
    );
  });

  it("leaves cfg alone while an active task-workspace binding overrides it", async (): Promise<void> => {
    // ADR-0090 D4: the bound root wins over cfg, so cfg is dormant and is not what the user sees.
    // The manifest here has already lost `/repo-b`, which is exactly the state the retarget reacts
    // to — rewriting cfg would fight the binding over a root this window is not displaying.
    const ctx = context();
    manifestRef.current = ONE_ROOT;
    render(editorHost({ root: "/repo-b" }, ctx, "/wt/active"));
    await screen.findByTestId("editor-/wt/active");

    expect(ctx.updateCfg).not.toHaveBeenCalled();
  });

  it("falls back to the first root when focus still names the departed one", async (): Promise<void> => {
    // The removed root is often the focused one, and the manifest can still carry that stale focus
    // reference. Retargeting to a root that is not there either would leave the window exactly as
    // broken as before, so the ordered first member is the fallback.
    const ctx = context();
    manifestRef.current = TWO_ROOTS;
    const view = render(editorHost({ root: "/repo-b" }, ctx));
    await screen.findByTestId("editor-/repo-b");

    manifestRef.current = { ...ONE_ROOT, focusedRootRef: REPO_B.rootRef };
    view.rerender(editorHost({ root: "/repo-b" }, ctx));

    const patch = lastCfgPatch(ctx);
    expect(patch["root"]).toBe("/repo-a");
  });

  it("writes nothing when the workspace has no root left to retarget to", async (): Promise<void> => {
    const ctx = context();
    manifestRef.current = TWO_ROOTS;
    const view = render(editorHost({ root: "/repo-b" }, ctx));
    await screen.findByTestId("editor-/repo-b");

    manifestRef.current = { ...ONE_ROOT, roots: [] };
    view.rerender(editorHost({ root: "/repo-b" }, ctx));

    expect(ctx.updateCfg).not.toHaveBeenCalled();
  });

  it("leaves a configured root that is still a member alone", async (): Promise<void> => {
    const ctx = context();
    manifestRef.current = TWO_ROOTS;
    const view = render(editorHost({ root: "/repo-a" }, ctx));
    await screen.findByTestId("editor-/repo-a");

    manifestRef.current = ONE_ROOT;
    view.rerender(editorHost({ root: "/repo-a" }, ctx));

    expect(ctx.updateCfg).not.toHaveBeenCalled();
  });
});

describe("EditorWindowSessionHost reveal targeting (#2621)", () => {
  it("hands a reveal request to the addressed root only", async () => {
    // Regression: the reveal triple was copied into the props EVERY root's editor receives, so a
    // jump-to-line meant for /repo-a was handed to /repo-b as well. Whether that moved a cursor
    // depended on an unrelated render gate; the request must not reach the root in the first place.
    manifestRef.current = TWO_ROOTS;
    const cfg = {
      root: "/repo-a",
      revealLineStart: 7,
      revealLineEnd: 10,
      revealRequestId: "reveal-1",
    };
    const ctx = context();
    const view = render(editorHost(cfg, ctx));
    await screen.findByTestId("editor-/repo-a");
    // The INACTIVE root is mounted inside a hidden `<Activity>`, whose children React prerenders in
    // a deferred pass that is not part of the commit the await above settles on. Nothing here makes
    // React run that pass on its own — a full second of `waitFor` polling does not, and the sibling
    // stayed absent — but it does land on the tree's next render pass. So drive one with the SAME
    // cfg, ctx and manifest (a scenario-preserving repeat render, not a new situation) and await the
    // sibling, making its mount a fact this test establishes instead of one it inherits from however
    // far the scheduler happened to get. Before this, the assertion below failed with `[]` on every
    // shuffle order that ran this test first (#2871).
    view.rerender(editorHost(cfg, ctx));
    await screen.findByTestId("editor-/repo-b");

    expect(revealsFor("/repo-a")).toEqual(["7:10:reveal-1"]);
    // The sibling root is mounted, and it never once saw the request. This stays a proof that the
    // reveal was WITHHELD rather than merely not-yet-rendered, because `revealsFor` returns the
    // root's whole recorded prop history and the two outcomes are different values: a root that
    // never mounted yields `[]` and still fails here; only a root that mounted and was handed an
    // empty triple yields exactly `["::"]`. A root handed the request would yield the triple.
    expect(revealsFor("/repo-b")).toEqual(["::"]);
  });

  it("keeps the reveal on the single editor of a single-root workspace", async () => {
    manifestRef.current = singleRootManifest("/repo-a");
    render(
      editorHost(
        { root: "/repo-a", revealLineStart: 7, revealLineEnd: 10, revealRequestId: "reveal-1" },
        context(),
      ),
    );
    await screen.findByTestId("editor-/repo-a");

    expect(revealsFor("/repo-a")).toEqual(["7:10:reveal-1"]);
  });

  it("withholds a reveal from a bound root that is not its addressee", async () => {
    // The last carrier of the stale-reveal class, and the one an active task workspace opens without
    // any cfg write at all: `ctx.activeRoot` overrides `cfg.root` (ADR-0090 D4), the single-root
    // editor is keyed by that effective root, so switching workspaces remounts it — and the reveal
    // is applied from the Monaco mount wiring, not only when the request id changes. An unaddressed
    // editor therefore replayed a jump-to-line in a different worktree's file.
    const ctx = context();
    manifestRef.current = null;
    const reveal = { revealLineStart: 7, revealLineEnd: 10, revealRequestId: "reveal-1" };
    const view = render(editorHost({ root: "/repo-a", ...reveal }, ctx));
    await screen.findByTestId("editor-/repo-a");
    expect(revealsFor("/repo-a")).toEqual(["7:10:reveal-1"]);

    view.rerender(editorHost({ root: "/repo-a", ...reveal }, ctx, "/wt/b"));
    await screen.findByTestId("editor-/wt/b");

    // The bound root is not what the request was written for, so it never sees it.
    expect(revealsFor("/wt/b")).toEqual(["::"]);
    // And the addressee's own delivery is untouched by the rule.
    expect(revealsFor("/repo-a")).toEqual(["7:10:reveal-1"]);
  });

  it("drops a stale reveal when the single-root editor is re-homed to another root", async () => {
    // The editor applies a reveal from its Monaco mount wiring, and a root change remounts this
    // branch's editor (ADR-0090 D4). Leaving the triple in cfg therefore replayed the line jump in
    // the new root's file, and re-addressed the request to that root — which is exactly the
    // targeting the multi-root branch trusts, so the class had to close where cfg.root is rewritten.
    const ctx = context();
    manifestRef.current = singleRootManifest("/repo-a");
    render(
      editorHost(
        { root: "/repo-a", revealLineStart: 7, revealLineEnd: 10, revealRequestId: "reveal-1" },
        ctx,
      ),
    );
    await screen.findByTestId("editor-/repo-a");

    const onWorkspaceChange = editorHandlers.at(-1);
    expect(onWorkspaceChange).toBeDefined();
    onWorkspaceChange?.({ root: "/repo-b", file: "src/other.ts" });

    const patch = lastCfgPatch(ctx);
    expect(patch["root"]).toBe("/repo-b");
    expect(Object.keys(patch)).toEqual(
      expect.arrayContaining(["revealLineStart", "revealLineEnd", "revealRequestId"]),
    );
    expect(patch["revealRequestId"]).toBeUndefined();
  });

  it("clears a retained reveal when another file is selected within the same root", async () => {
    const ctx = context();
    manifestRef.current = singleRootManifest("/repo-a");
    render(
      editorHost(
        {
          root: "/repo-a",
          file: "src/first.ts",
          revealLineStart: 7,
          revealLineEnd: 10,
          revealRequestId: "old-reveal",
        },
        ctx,
      ),
    );
    await screen.findByTestId("editor-/repo-a");
    editorHandlers.at(-1)?.({ root: "/repo-a", file: "src/other.ts" });
    const patch = lastCfgPatch(ctx);
    expect(patch).toHaveProperty("revealRequestId", undefined);
    expect(patch).toHaveProperty("revealLineStart", undefined);
    expect(patch).toHaveProperty("revealLineEnd", undefined);
  });

  it.each([undefined, "src/a.ts", "./src/a.ts"])(
    "keeps an in-flight reveal through the production same-file layout patch (%s)",
    async (file) => {
      const { buildEditorWorkspacePatch } =
        await vi.importActual<typeof import("./cards/EditorWidget")>("./cards/EditorWidget");
      const actualPatch = buildEditorWorkspacePatch(
        "/repo-a",
        createInitialLayout({
          root: "/repo-a",
          file: "src/a.ts",
          openFiles: ["src/a.ts"],
          layoutJson: undefined,
        }),
      );
      expect(actualPatch).toHaveProperty("file", "src/a.ts");
      expect(actualPatch.openFiles).toEqual(["src/a.ts"]);
      const ctx = context();
      manifestRef.current = singleRootManifest("/repo-a");
      render(
        editorHost(
          {
            root: "/repo-a",
            file,
            revealLineStart: 7,
            revealLineEnd: 10,
            revealRequestId: "reveal-1",
          },
          ctx,
        ),
      );
      await screen.findByTestId("editor-/repo-a");
      editorHandlers.at(-1)?.(actualPatch);
      expect(lastCfgPatch(ctx)).not.toHaveProperty("revealRequestId");
      expect(lastCfgPatch(ctx)).not.toHaveProperty("revealLineStart");
      expect(lastCfgPatch(ctx)).not.toHaveProperty("revealLineEnd");
    },
  );

  it("withholds a reveal whose target root is not a member of the workspace", async () => {
    // `selectedRoot()` falls back to the focused root when cfg names an unknown root. The fallback
    // decides which tab is visible; it must not make that tab the addressee of someone else's jump.
    manifestRef.current = TWO_ROOTS;
    const cfg = {
      root: "/repo-gone",
      revealLineStart: 7,
      revealLineEnd: 10,
      revealRequestId: "reveal-1",
    };
    const ctx = context();
    const view = render(editorHost(cfg, ctx));
    await screen.findByTestId("editor-/repo-a");
    // Same deferred hidden-`<Activity>` prerender as the addressed-root case above: the inactive
    // sibling only mounts on the tree's next render pass, so drive one with unchanged cfg and await
    // it rather than reading whatever the scheduler has done. The assertion below keeps its full
    // strength — `[]` (never mounted) and `["::"]` (mounted, handed nothing) are distinct values, so
    // it still proves the reveal was withheld and not merely undelivered so far.
    view.rerender(editorHost(cfg, ctx));
    await screen.findByTestId("editor-/repo-b");

    expect(revealsFor("/repo-a")).toEqual(["::"]);
    expect(revealsFor("/repo-b")).toEqual(["::"]);
  });
});

describe("ChatWindowSessionHost target missing", () => {
  it("allocates an isolated session for every mounted chat window", async (): Promise<void> => {
    const chatA = chatFixture("chat-a", "Private", 1);
    const chatB = chatFixture("chat-b", "Business", 2);
    const sessionA = {
      ...chatSessionState,
      activeChat: chatA,
      chats: [chatA, chatB],
      openChat: vi.fn(async (): Promise<void> => undefined),
    };
    const sessionB = {
      ...chatSessionState,
      activeChat: chatB,
      chats: [chatA, chatB],
      openChat: vi.fn(async (): Promise<void> => undefined),
    };
    useChatSessionMock.mockReturnValueOnce(sessionA).mockReturnValueOnce(sessionB);

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: chatA.id, title: chatA.title }} ctx={context()} />
        <ChatWindowSessionHost cfg={{ chatId: chatB.id, title: chatB.title }} ctx={context()} />
      </I18nProvider>,
    );

    expect(await screen.findAllByTestId("chat-window")).toHaveLength(2);
    expect(useChatSessionMock).toHaveBeenCalledTimes(2);
    expect(providedChatSessions.slice(-2)).toEqual([
      expect.objectContaining({ activeChat: chatA }),
      expect.objectContaining({ activeChat: chatB }),
    ]);
    expect(sessionA.openChat).not.toHaveBeenCalled();
    expect(sessionB.openChat).not.toHaveBeenCalled();
  });

  // The bind is asynchronous, and until this state was named it rendered an unlabeled "Loading…"
  // that a screen reader, an operator and a journey could not tell from a bound chat with an empty
  // transcript. A grounded-ask e2e journey reported a missing composer because of exactly that.
  it("names the binding state instead of rendering an anonymous placeholder", async (): Promise<void> => {
    useChatSessionMock.mockReturnValueOnce({ ...chatSessionState, loading: true });

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "chat-a", title: "Pending" }} ctx={context()} />
      </I18nProvider>,
    );

    const pending = await screen.findByRole("status");
    expect(pending).toHaveAttribute("data-chat-bind", "opening");
    expect(screen.queryByTestId("chat-window")).toBeNull();
  });

  // The DOM marker is live-locator state only. What a customer's support export can reconstruct is
  // the client diagnostic sink, so the binding stage leaves a body-free start line when it appears
  // and a settled line, with the elapsed time and nothing else, when it goes away (#3376 review).
  it("leaves body-free start and settled evidence for the binding stage on the diagnostic sink", async (): Promise<void> => {
    // Pending for the whole test (not only the first render) with the target chat known, so the
    // settlement observed below is the unmount and nothing else — neither a bound window nor a
    // not-found body; the suite-level beforeEach reinstalls the default session.
    const pending = chatFixture("chat-a", "Pending", 1);
    useChatSessionMock.mockImplementation(() => ({
      ...chatSessionState,
      loading: true,
      activeChat: pending,
      chats: [pending],
    }));
    // The previous test's tree is unmounted by the library's own cleanup AFTER the suite's
    // afterEach cleared the mocks, so its settlement line would otherwise be counted here.
    reportClientDiagnosticMock.mockClear();

    const { unmount } = render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "chat-a", title: "Pending" }} ctx={context()} />
      </I18nProvider>,
    );

    await screen.findByRole("status");
    expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
      expect.stringMatching(/^desktop chat bind #\d+: started$/),
      expect.objectContaining({
        stageReport: expect.objectContaining({ stage: "chat bind", phase: "started" }),
      }),
    );
    const settledBefore = reportClientDiagnosticMock.mock.calls.filter(([message]) =>
      /^desktop chat bind #\d+: settled/.test(String(message)),
    );
    expect(settledBefore).toHaveLength(0);

    unmount();

    const messages = reportClientDiagnosticMock.mock.calls.map(([message]) => String(message));
    expect(messages).toContainEqual(
      expect.stringMatching(/^desktop chat bind #\d+: settled after \d+ms$/),
    );
    for (const message of messages) {
      expect(message).not.toContain("chat-a");
      expect(message).not.toContain("Pending");
    }
  });

  // The other side of the boundary: a bound chat with an EMPTY transcript is exactly the state the
  // unlabeled placeholder used to be indistinguishable from, so it must render the window and no
  // binding marker at all.
  it("renders the bound window and no binding placeholder for an empty transcript", async (): Promise<void> => {
    const bound = chatFixture("chat-a", "Bound", 1);
    useChatSessionMock.mockImplementation(() => ({
      ...chatSessionState,
      activeChat: bound,
      chats: [bound],
    }));

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "chat-a", title: "Bound" }} ctx={context()} />
      </I18nProvider>,
    );

    expect(await screen.findByTestId("chat-window")).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector("[data-chat-bind]")).toBeNull();
  });

  // The three lazy chunks behind the hosts must each report THEIR stage from the wiring itself: the
  // test renders exactly the fallback component each `dynamic()` call is given and reads the source
  // to prove those are the ones wired — a swap between the editor and files labels, or a fallback
  // reverted to a shared one, is invisible to the factory's own test (#3376 review).
  it("wires each lazy chunk to a fallback that reports the chunk's own stage", () => {
    const expected = {
      chatWindow: "desktop chat window chunk",
      editorWidget: "desktop editor widget chunk",
      filesWidget: "desktop files widget chunk",
    } as const;
    for (const [key, Fallback] of Object.entries(HOST_CHUNK_FALLBACKS) as [
      keyof typeof HOST_CHUNK_FALLBACKS,
      () => ReactNode,
    ][]) {
      reportClientDiagnosticMock.mockClear();
      const view = render(
        <I18nProvider>
          <Fallback />
        </I18nProvider>,
      );
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`^${expected[key]} #\\d+: started$`)),
        expect.objectContaining({
          stageReport: expect.objectContaining({
            stage: expected[key].replace(/^desktop /, ""),
            phase: "started",
          }),
        }),
      );
      view.unmount();
    }
    // The workspace lane runs from packages/keiko-ui, the root lane from the repository root.
    const relative = "src/app/components/desktop/widgets/SelectionAwareWorkspaceHosts.tsx";
    const candidate = resolve(process.cwd(), relative);
    const source = readFileSync(
      existsSync(candidate) ? candidate : resolve(process.cwd(), "packages/keiko-ui", relative),
      "utf8",
    );
    expect(source).toMatch(
      /import\("\.\.\/ChatWindow"\)[^;]*loading: HOST_CHUNK_FALLBACKS\.chatWindow/s,
    );
    expect(source).toMatch(
      /import\("\.\/cards\/EditorWidget"\)[^;]*loading: HOST_CHUNK_FALLBACKS\.editorWidget/s,
    );
    expect(source).toMatch(
      /import\("\.\/cards\/FilesWidget"\)[^;]*loading: HOST_CHUNK_FALLBACKS\.filesWidget/s,
    );
  });

  it("rejects empty and whitespace-only titles at the owning normalization boundary", (): void => {
    expect(normalizedChatTitle("")).toBeUndefined();
    expect(normalizedChatTitle(" \t\n ")).toBeUndefined();
  });

  it("forwards the same intent from independently mounted hosts of one shared window", async (): Promise<void> => {
    const cfg = { newChatRequestId: "shared-creation" };
    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={cfg} ctx={context()} />
        <ChatWindowSessionHost cfg={cfg} ctx={context()} />
      </I18nProvider>,
    );
    await waitFor((): void => expect(defaultOpenNewChat).toHaveBeenCalledTimes(2));
    // Each browser owns its coordinator; durable coalescing belongs to the server/store.
    expect(defaultOpenNewChat.mock.calls.map((call) => call[2])).toEqual([
      "shared-creation",
      "shared-creation",
    ]);
  });

  it("forwards the same creation intent after another browser restores the shared window", async (): Promise<void> => {
    const pending: AppWindow = {
      id: "shared-chat-window",
      type: "chat",
      x: 10,
      y: 20,
      w: 320,
      h: 240,
      z: 1,
      max: false,
      zoom: 1,
      cfg: { title: "Shared conversation", newChatRequestId: "shared-creation" },
    };
    const restored = parsePersistedWindows(JSON.stringify(sanitizePersistedWindows([pending])));
    expect(restored).toHaveLength(1);
    const restoredWindow = restored?.[0];
    if (restoredWindow === undefined) throw new TypeError("The pending window was not restored.");
    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={pending.cfg} ctx={context({ windowId: pending.id })} />
        <ChatWindowSessionHost cfg={restoredWindow.cfg} ctx={context({ windowId: pending.id })} />
      </I18nProvider>,
    );
    await waitFor((): void => expect(defaultOpenNewChat).toHaveBeenCalledTimes(2));
    expect(defaultOpenNewChat.mock.calls.map((call) => call[2])).toEqual([
      "shared-creation",
      "shared-creation",
    ]);
  });

  it.each([
    [{ newChatModelSelection: "automatic" }, { kind: "automatic" }],
    [
      { newChatModelSelection: "explicit", newChatModelId: "model-original" },
      { kind: "explicit", modelId: "model-original" },
    ],
  ])(
    "forwards the captured creation model choice (%j)",
    async (snapshot, choice): Promise<void> => {
      const cfg = { newChatRequestId: "shared-creation", ...snapshot };
      const saved: AppWindow = {
        id: "window-1",
        type: "chat",
        cfg,
        x: 0,
        y: 0,
        w: 320,
        h: 240,
        z: 1,
        max: false,
      };
      const restored = parsePersistedWindows(
        JSON.stringify(sanitizePersistedWindows([saved])),
      )?.[0];
      if (restored === undefined) throw new TypeError("The pending window was not restored.");
      render(
        <I18nProvider>
          <ChatWindowSessionHost cfg={cfg} ctx={context()} />
          <ChatWindowSessionHost cfg={restored.cfg} ctx={context()} />
        </I18nProvider>,
      );
      await waitFor((): void => expect(defaultOpenNewChat).toHaveBeenCalledTimes(2));
      for (const call of defaultOpenNewChat.mock.calls) {
        expect(call).toEqual([undefined, undefined, "shared-creation", choice]);
      }
    },
  );

  it("refuses an incomplete explicit snapshot without falling back to a local model", async (): Promise<void> => {
    vi.stubGlobal("reportError", vi.fn());
    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ newChatRequestId: "shared-creation", newChatModelSelection: "explicit" }}
          ctx={context()}
        />
      </I18nProvider>,
    );
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(defaultOpenNewChat).not.toHaveBeenCalled();
    expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
      "Chat creation model selection failed.",
      expect.objectContaining({ errorKind: "unavailable", errorEvidence: expect.any(Object) }),
    );
  });

  it.each([
    { newChatModelSelection: "automatic" },
    { newChatModelSelection: "explicit", newChatModelId: "model-original" },
  ])(
    "clears accepted pending identity and model metadata together (%j)",
    async (snapshot): Promise<void> => {
      const created = chatFixture("chat-accepted", "Shared conversation", 1);
      defaultOpenNewChat.mockResolvedValueOnce(created);
      const ctx = context();
      render(
        <I18nProvider>
          <ChatWindowSessionHost
            cfg={{ newChatRequestId: "shared-creation", ...snapshot }}
            ctx={ctx}
          />
        </I18nProvider>,
      );
      await waitFor((): void =>
        expect(ctx.updateCfg).toHaveBeenCalledWith({
          chatId: created.id,
          projectPath: created.projectPath,
          title: created.title,
          newChatRequestId: undefined,
          newChatModelSelection: undefined,
          newChatModelId: undefined,
        }),
      );
    },
  );

  it("keeps legacy unbound windows independent while retaining their stable window intent", async (): Promise<void> => {
    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{}} ctx={context({ windowId: "legacy-a" })} />
        <ChatWindowSessionHost cfg={{}} ctx={context({ windowId: "legacy-b" })} />
      </I18nProvider>,
    );
    await waitFor((): void => expect(defaultOpenNewChat).toHaveBeenCalledTimes(2));
    expect(defaultOpenNewChat.mock.calls.map((call) => call[2])).toEqual([
      "window:legacy-a",
      "window:legacy-b",
    ]);
  });

  it("keeps a replacement creation after a detached same-key request settles (#3210)", async (): Promise<void> => {
    const original = deferred<Chat | undefined>();
    const replacement = deferred<Chat | undefined>();
    const originalChat = chatFixture("chat-original", "Original", 1);
    const replacementChat = chatFixture("chat-replacement", "Replacement", 2);
    const openNewChat = vi
      .fn()
      .mockReturnValueOnce(original.promise)
      .mockReturnValueOnce(replacement.promise);
    const replaceChat = vi.fn((_chat: Chat): void => undefined);
    const { result } = renderHook(() => useChatCreationCoordinator(openNewChat, replaceChat));
    const owner = { kind: "window", id: "initial-unbound-chat-0\u0000" } as const;

    const originalResult = executeChatCreationRequest({
      activeProject: undefined,
      coordinator: result.current,
      isCurrent: (): boolean => false,
      owner,
      requestKey: owner.id,
      setError: vi.fn(),
      title: undefined,
      updateCfg: vi.fn(),
    });
    result.current.release(owner);
    const replacementResult = result.current.request(owner);
    expect(openNewChat).toHaveBeenCalledTimes(2);

    await act(async (): Promise<void> => {
      original.resolve(originalChat);
      await originalResult;
    });

    const coalescedReplacement = result.current.request(owner);
    expect(openNewChat).toHaveBeenCalledTimes(2);
    expect(coalescedReplacement).toBe(replacementResult);

    await act(async (): Promise<void> => {
      replacement.resolve(replacementChat);
      await replacementResult;
    });
  });

  it("releases a detached host request before re-requesting after its rejection (#3210)", async (): Promise<void> => {
    vi.stubGlobal("reportError", vi.fn());
    const rejected = deferred<Chat | undefined>();
    const replacement = deferred<Chat | undefined>();
    const replacementChat = chatFixture("chat-replacement", "Replacement", 2);
    chatSessionState.openNewChat = vi
      .fn()
      .mockReturnValueOnce(rejected.promise)
      .mockReturnValueOnce(replacement.promise);
    const ctx = context();
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ newChatRequestId: "request-a" }} ctx={ctx} />
      </I18nProvider>,
    );
    await waitFor((): void => {
      expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(1);
    });

    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "already-open" }} ctx={ctx} />
      </I18nProvider>,
    );
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ newChatRequestId: "request-a" }} ctx={ctx} />
      </I18nProvider>,
    );
    await waitFor((): void => {
      expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(2);
    });

    await act(async (): Promise<void> => {
      rejected.reject(new Error("transport rejected the detached request"));
      await Promise.resolve();
    });
    expect(ctx.updateCfg).not.toHaveBeenCalled();

    await act(async (): Promise<void> => {
      replacement.resolve(replacementChat);
      await Promise.resolve();
    });
    await waitFor((): void => {
      expect(ctx.updateCfg).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: replacementChat.id, newChatRequestId: undefined }),
      );
    });
  });

  it("reports a content-free diagnostic when chat creation rejects", async (): Promise<void> => {
    const reportError = vi.fn();
    vi.stubGlobal("reportError", reportError);
    chatSessionState.openNewChat.mockRejectedValueOnce(new Error("customer-chat-creation-detail"));
    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: "Sensitive title", newChatRequestId: "request-failure" }}
          ctx={context()}
        />
      </I18nProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not open chat.");
    expect(reportError).toHaveBeenCalledOnce();
    const reported = reportError.mock.calls[0]?.[0];
    expect(reported).toBeInstanceOf(Error);
    expect((reported as Error).message).toMatch(
      /^Chat creation request failed\. Correlation ID: [A-Za-z0-9._-]{8,128}$/,
    );
    expect((reported as Error).message).not.toContain("customer-chat-creation-detail");
    expect((reported as Error).message).not.toContain("Sensitive title");
  });

  it("creates an unbound chat in its configured project before routing settles", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const created = {
      ...chatFixture("chat-created-in-b", "Project B chat", 2),
      projectPath: projectB.path,
    };
    chatSessionState.activeProject = projectA;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.openNewChat.mockResolvedValueOnce(created);
    const ctx = context();

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{
            projectPath: projectB.path,
            title: created.title,
            newChatRequestId: "configured-project-request",
          }}
          ctx={ctx}
        />
      </I18nProvider>,
    );

    await waitFor((): void =>
      expect(chatSessionState.openNewChat).toHaveBeenCalledWith(
        projectB,
        created.title,
        "configured-project-request",
      ),
    );
    expect(chatSessionState.openNewChat).not.toHaveBeenCalledWith(
      projectA,
      created.title,
      "configured-project-request",
    );
    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: created.id,
      projectPath: projectB.path,
      title: created.title,
      newChatRequestId: undefined,
    });
  });

  it("correlates a redacted title-update diagnostic", async (): Promise<void> => {
    const reportError = vi.fn();
    vi.stubGlobal("reportError", reportError);
    const created = chatFixture("chat-created", "New chat", 2);
    chatSessionState.openNewChat.mockResolvedValueOnce(created);
    updateChatMock.mockRejectedValueOnce(new Error("customer-title-detail"));
    const ctx = context();

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: "Sensitive title", newChatRequestId: "request-title-failure" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );

    await waitFor((): void => expect(reportError).toHaveBeenCalledOnce());
    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: created.id,
      projectPath: created.projectPath,
      title: created.title,
      newChatRequestId: undefined,
    });
    const reported = reportError.mock.calls[0]?.[0];
    expect((reported as Error).message).toMatch(
      /^Chat title update failed\. Correlation ID: [A-Za-z0-9._-]{8,128}$/,
    );
    expect((reported as Error).message).not.toContain("customer-title-detail");
    expect((reported as Error).message).not.toContain("Sensitive title");
  });

  it("retries an initial unbound chat when creation capability recovers", async (): Promise<void> => {
    const created = chatFixture("chat-recovered", "Recovered chat", 2);
    defaultOpenNewChat.mockResolvedValueOnce(undefined);
    const ctx = context();
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{}} ctx={ctx} />
      </I18nProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not open chat.");
    expect(defaultOpenNewChat).toHaveBeenCalledOnce();

    const recoveredOpenNewChat = vi.fn(async (): Promise<Chat | undefined> => created);
    chatSessionState.openNewChat = recoveredOpenNewChat;
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{}} ctx={ctx} />
      </I18nProvider>,
    );

    await waitFor((): void => expect(recoveredOpenNewChat).toHaveBeenCalledOnce());
    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: created.id,
      projectPath: created.projectPath,
      title: created.title,
      newChatRequestId: undefined,
    });
  });

  it.each([undefined, "The selected model is temporarily unavailable."])(
    "retries a failed new chat once without reloading the window (%s)",
    async (sessionError): Promise<void> => {
      const pending = deferred<Chat | undefined>();
      const created = chatFixture("chat-retried", "Recovered chat", 2);
      defaultOpenNewChat.mockResolvedValueOnce(undefined).mockReturnValueOnce(pending.promise);
      chatSessionState.error = sessionError;
      chatSessionState.clearError.mockImplementation((): void => {
        chatSessionState.error = undefined;
      });
      const ctx = context();
      render(<ChatCreationRetryHarness ctx={ctx} />);
      const retry = await screen.findByRole("button", { name: "Retry" });
      const originalIntent = defaultOpenNewChat.mock.calls[0]?.[2];
      expect(originalIntent).toEqual(expect.any(String));
      reportClientDiagnosticMock.mockClear();
      await userEvent.setup().click(retry);
      await waitFor((): void => expect(defaultOpenNewChat).toHaveBeenCalledTimes(2));
      expect(defaultOpenNewChat.mock.calls[1]?.[2]).toBe(originalIntent);
      expect(chatSessionState.clearError).toHaveBeenCalledOnce();
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("Opening chat...");
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          stageReport: expect.objectContaining({ stage: "chat bind", phase: "started" }),
        }),
      );
      await act(async (): Promise<void> => {
        chatSessionState.activeChat = created;
        chatSessionState.chats = [created];
        pending.resolve(created);
        await pending.promise;
      });
      await waitFor((): void =>
        expect(ctx.updateCfg).toHaveBeenCalledWith(expect.objectContaining({ chatId: created.id })),
      );
      expect(defaultOpenNewChat).toHaveBeenCalledTimes(2);
    },
  );

  it.each([undefined, "explicit-request"])(
    "keeps one pending creation when the model catalog replaces its callback (%s)",
    async (newChatRequestId): Promise<void> => {
      const pending = deferred<Chat | undefined>();
      const created = chatFixture("chat-slow", "Slow chat", 2);
      chatSessionState.openNewChat.mockReturnValueOnce(pending.promise);
      const ctx = context();
      const cfg = { title: created.title, newChatRequestId };
      const view = render(
        <I18nProvider>
          <ChatWindowSessionHost cfg={cfg} ctx={ctx} />
        </I18nProvider>,
      );
      await waitFor((): void => expect(defaultOpenNewChat).toHaveBeenCalledOnce());
      const refreshedOpenNewChat = vi.fn(async (): Promise<Chat | undefined> => created);
      chatSessionState.openNewChat = refreshedOpenNewChat;
      view.rerender(
        <I18nProvider>
          <ChatWindowSessionHost cfg={cfg} ctx={ctx} />
        </I18nProvider>,
      );
      expect(refreshedOpenNewChat).not.toHaveBeenCalled();
      expect(ctx.updateCfg).not.toHaveBeenCalled();
      await act(async (): Promise<void> => {
        pending.resolve(created);
        await pending.promise;
      });
      await waitFor((): void => expect(ctx.updateCfg).toHaveBeenCalledOnce());
      expect(ctx.updateCfg).toHaveBeenCalledWith(expect.objectContaining({ chatId: created.id }));
      expect(refreshedOpenNewChat).not.toHaveBeenCalled();
    },
  );

  it("creates and binds one canonical chat while the old composer stays unavailable", async (): Promise<void> => {
    const existing = chatFixture("chat-existing", "Existing chat", 1);
    const created = chatFixture("chat-created", "Release grounding review", 2);
    const creation = deferred<Chat>();
    chatSessionState.activeChat = existing;
    chatSessionState.chats = [existing];
    chatSessionState.openNewChat.mockReturnValueOnce(creation.promise);
    const ctx = context();
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: created.title, newChatRequestId: "request-1" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );

    await waitFor((): void => {
      expect(chatSessionState.openNewChat).toHaveBeenCalledWith(
        undefined,
        created.title,
        "request-1",
      );
    });
    expect(await screen.findByText("Opening chat...")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-window")).not.toBeInTheDocument();
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: created.title, newChatRequestId: "request-1" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    expect(chatSessionState.openNewChat).toHaveBeenCalledOnce();

    await act(async (): Promise<void> => {
      creation.resolve(created);
      await creation.promise;
    });
    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: created.id,
      projectPath: created.projectPath,
      title: created.title,
      newChatRequestId: undefined,
    });
  });

  it("fails visibly when a new-chat snapshot targets a project that no longer exists", async () => {
    const ctx = context();
    chatSessionState.projects = [];
    chatSessionState.activeProject = undefined;
    chatSessionState.loading = false;

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{
            title: "Removed project chat",
            newChatRequestId: "request-removed-project",
            projectPath: "/removed-project",
          }}
          ctx={ctx}
        />
      </I18nProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not open chat.");
    expect(screen.queryByTestId("chat-window")).not.toBeInTheDocument();
    expect(screen.queryByText("Opening chat...")).not.toBeInTheDocument();
    expect(chatSessionState.openNewChat).not.toHaveBeenCalled();
  });

  it("retries a failed same-title request under a new confirmation identity", async (): Promise<void> => {
    const first = deferred<Chat | undefined>();
    const second = deferred<Chat | undefined>();
    const created = chatFixture("chat-retry", "Same title", 3);
    const existing = chatFixture("chat-existing", "Existing chat", 1);
    chatSessionState.activeChat = existing;
    chatSessionState.chats = [existing];
    chatSessionState.openNewChat
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const ctx = context();
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: created.title, newChatRequestId: "request-1" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => {
      expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(1);
    });

    await act(async (): Promise<void> => {
      first.resolve(undefined);
      await first.promise;
    });
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: created.title, newChatRequestId: "request-2" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => {
      expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(2);
    });

    await act(async (): Promise<void> => {
      second.resolve(created);
      await second.promise;
    });
    expect(ctx.updateCfg).toHaveBeenCalledOnce();
    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: created.id,
      projectPath: created.projectPath,
      title: created.title,
      newChatRequestId: undefined,
    });
  });

  it("does not adopt a settled creation into a later fresh request", async (): Promise<void> => {
    const creation = deferred<Chat | undefined>();
    const replacement = deferred<Chat | undefined>();
    const created = chatFixture("chat-created", "First title", 2);
    const latest = chatFixture("chat-created-latest", "Second title", 3);
    chatSessionState.activeChat = undefined;
    chatSessionState.activeProject = undefined;
    chatSessionState.chats = [];
    chatSessionState.openNewChat
      .mockReturnValueOnce(creation.promise)
      .mockReturnValueOnce(replacement.promise);
    const ctx = context();
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: created.title, newChatRequestId: "request-1" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => {
      expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(1);
    });

    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: latest.title, newChatRequestId: "request-2" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(2));
    await act(async (): Promise<void> => {
      creation.resolve(created);
      await creation.promise;
    });
    expect(ctx.updateCfg).not.toHaveBeenCalled();

    await act(async (): Promise<void> => {
      replacement.resolve(latest);
      await replacement.promise;
    });
    await waitFor((): void => expect(ctx.updateCfg).toHaveBeenCalledOnce());
    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: latest.id,
      projectPath: latest.projectPath,
      title: latest.title,
      newChatRequestId: undefined,
    });
  });

  it("does not persist an empty normalized title", async (): Promise<void> => {
    const creation = deferred<Chat | undefined>();
    const created = chatFixture("chat-created", "New chat", 2);
    chatSessionState.activeChat = undefined;
    chatSessionState.activeProject = undefined;
    chatSessionState.chats = [];
    chatSessionState.openNewChat.mockReturnValueOnce(creation.promise);
    const ctx = context();
    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: "   ", newChatRequestId: "request-empty-title" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => expect(chatSessionState.openNewChat).toHaveBeenCalledOnce());

    await act(async (): Promise<void> => {
      creation.resolve(created);
      await creation.promise;
    });

    await waitFor((): void =>
      expect(ctx.updateCfg).toHaveBeenCalledWith({
        chatId: created.id,
        projectPath: created.projectPath,
        title: created.title,
        newChatRequestId: undefined,
      }),
    );
    expect(updateChatMock).not.toHaveBeenCalled();
  });

  it("does not redeliver a settled project creation when navigation returns", async (): Promise<void> => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = {
      path: "/repo-b",
      name: "Repo B",
      favorite: false,
      createdAt: 2,
      lastOpenedAt: 2,
      available: true,
    };
    const creationA = deferred<Chat | undefined>();
    const creationB = deferred<Chat | undefined>();
    const creationAAgain = deferred<Chat | undefined>();
    const chatA = { ...chatFixture("chat-a", "Project A", 1), projectPath: projectA.path };
    const chatB = { ...chatFixture("chat-b", "Project B", 2), projectPath: projectB.path };
    chatSessionState.activeChat = undefined;
    chatSessionState.activeProject = projectA;
    chatSessionState.chats = [];
    chatSessionState.openNewChat
      .mockReturnValueOnce(creationA.promise)
      .mockReturnValueOnce(creationB.promise)
      .mockReturnValueOnce(creationAAgain.promise);
    const ctx = context();
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: chatA.title, newChatRequestId: "project-request" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => expect(chatSessionState.openNewChat).toHaveBeenCalledOnce());

    chatSessionState.activeProject = projectB;
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: chatB.title, newChatRequestId: "project-request" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(2));
    expect(chatSessionState.openNewChat).toHaveBeenNthCalledWith(
      1,
      projectA,
      chatA.title,
      "project-request",
    );
    expect(chatSessionState.openNewChat).toHaveBeenNthCalledWith(
      2,
      projectB,
      chatB.title,
      "project-request",
    );

    await act(async (): Promise<void> => {
      creationA.resolve(chatA);
      await creationA.promise;
    });
    expect(ctx.updateCfg).not.toHaveBeenCalled();

    await act(async (): Promise<void> => {
      creationB.resolve(chatB);
      await creationB.promise;
    });
    await waitFor((): void => expect(ctx.updateCfg).toHaveBeenCalledOnce());
    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: chatB.id,
      projectPath: chatB.projectPath,
      title: chatB.title,
      newChatRequestId: undefined,
    });

    chatSessionState.activeProject = projectA;
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: chatA.title, newChatRequestId: "project-request" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(3));
    await act(async (): Promise<void> => {
      creationAAgain.resolve(chatA);
      await creationAAgain.promise;
    });
    await waitFor((): void => expect(ctx.updateCfg).toHaveBeenCalledTimes(2));
    expect(ctx.updateCfg).toHaveBeenLastCalledWith({
      chatId: chatA.id,
      projectPath: chatA.projectPath,
      title: chatA.title,
      newChatRequestId: undefined,
    });
  });

  it("reuses the compatible project creation when navigation returns before it settles", async (): Promise<void> => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = {
      path: "/repo-b",
      name: "Repo B",
      favorite: false,
      createdAt: 2,
      lastOpenedAt: 2,
      available: true,
    };
    const creationA = deferred<Chat | undefined>();
    const creationB = deferred<Chat | undefined>();
    const chatA = { ...chatFixture("chat-a", "Project A", 1), projectPath: projectA.path };
    const chatB = { ...chatFixture("chat-b", "Project B", 2), projectPath: projectB.path };
    chatSessionState.activeChat = undefined;
    chatSessionState.activeProject = projectA;
    chatSessionState.chats = [];
    chatSessionState.openNewChat
      .mockReturnValueOnce(creationA.promise)
      .mockReturnValueOnce(creationB.promise);
    const ctx = context();
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: chatA.title, newChatRequestId: "project-request" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => expect(chatSessionState.openNewChat).toHaveBeenCalledOnce());

    chatSessionState.activeProject = projectB;
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: chatB.title, newChatRequestId: "project-request" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await waitFor((): void => expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(2));
    chatSessionState.activeProject = projectA;
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ title: chatA.title, newChatRequestId: "project-request" }}
          ctx={ctx}
        />
      </I18nProvider>,
    );
    await act(async (): Promise<void> => {
      creationB.resolve(chatB);
      await creationB.promise;
    });
    expect(ctx.updateCfg).not.toHaveBeenCalled();
    expect(chatSessionState.openNewChat).toHaveBeenCalledTimes(2);

    await act(async (): Promise<void> => {
      creationA.resolve(chatA);
      await creationA.promise;
    });
    await waitFor((): void => expect(ctx.updateCfg).toHaveBeenCalledOnce());
    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: chatA.id,
      projectPath: chatA.projectPath,
      title: chatA.title,
      newChatRequestId: undefined,
    });
  });

  it("renders a not-found message when the configured chat has no live match", async (): Promise<void> => {
    // targetMissing requires: a configured chatId, session not loading,
    // the active chat not already that id, and no open (non-closed) chat with that id either.
    chatSessionState.activeChat = undefined;
    chatSessionState.chats = [];
    chatSessionState.loading = false;

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "chat-missing" }} ctx={context()} />
      </I18nProvider>,
    );

    expect(await screen.findByText("Chat not found")).toBeInTheDocument();
    expect(
      screen.getByText("This conversation was deleted or is no longer available."),
    ).toBeInTheDocument();
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "[keiko] chat window restore target not found (reference=opaque)",
        {
          correlationId: undefined,
          bindingReport: {
            surface: "chat-window",
            outcome: "target-missing",
            referenceShape: "opaque",
            heuristicFlagged: false,
            windowRef: "window-1",
          },
        },
      ),
    );
    expect(JSON.stringify(reportClientDiagnosticMock.mock.calls)).not.toContain("chat-missing");
  });

  // #3557 review: the binding evidence names the chat list load whose answer decided it, so the
  // load's request line and the outcome read as one timeline in the Activity Log.
  it("names the deciding chat list load's correlation id on a missing target", async (): Promise<void> => {
    chatSessionState.activeChat = undefined;
    chatSessionState.activeProject = {
      path: "/repo",
      name: "Repo",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    chatSessionState.chats = [];
    chatSessionState.loading = false;
    chatListCorrelationIdMock.mockImplementation((projectPath: string) =>
      projectPath === "/repo" ? "ui_chat-list-load-0001" : undefined,
    );

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ chatId: "chat-missing", projectPath: "/repo" }}
          ctx={context()}
        />
      </I18nProvider>,
    );

    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.stringContaining("restore target not found"),
        {
          correlationId: "ui_chat-list-load-0001",
          bindingReport: expect.objectContaining({ decidingLoadCount: 1 }) as unknown,
        },
      ),
    );
  });

  // #3557 review: a verdict whose deciding load has no known id still states that one load
  // decided it, so the server records the unnamed load as loss instead of a complete line.
  it("counts the deciding load even when its correlation id is unknown", async (): Promise<void> => {
    chatSessionState.activeChat = undefined;
    chatSessionState.activeProject = {
      path: "/repo",
      name: "Repo",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    chatSessionState.chats = [];
    chatSessionState.loading = false;

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ chatId: "chat-missing", projectPath: "/repo" }}
          ctx={context()}
        />
      </I18nProvider>,
    );

    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.stringContaining("restore target not found"),
        {
          correlationId: undefined,
          bindingReport: expect.objectContaining({ decidingLoadCount: 1 }) as unknown,
        },
      ),
    );
  });

  // #3557 review: a legacy binding without a persisted project is judged missing by a scan over
  // every project's list, so its evidence names each of those loads, not just one.
  it("names every scanned project's list load on a missing legacy binding", async (): Promise<void> => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    chatSessionState.activeChat = undefined;
    chatSessionState.chats = [];
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.loading = false;
    fetchChatsMock.mockResolvedValue({ chats: [] });

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "legacy-missing" }} ctx={context()} />
      </I18nProvider>,
    );

    // The ids are the ones the scan's own list loads carried, not a cache lookup.
    await waitFor((): void => expect(fetchChatsMock).toHaveBeenCalledTimes(2));
    const loadIds = new Map(fetchChatsMock.mock.calls.map(([path, id]) => [path, id]));
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.stringContaining("restore target not found"),
        {
          correlationId: loadIds.get("/repo-a"),
          bindingReport: expect.objectContaining({
            outcome: "target-missing",
            relatedCorrelationIds: [loadIds.get("/repo-b")],
            decidingLoadCount: 2,
          }) as unknown,
        },
      ),
    );
    expect(chatListCorrelationIdMock).not.toHaveBeenCalled();
  });

  // #3557 review: 40 projects, none holding the chat — every one of the 40 answers decided the
  // verdict, and each is named with the id its own load carried, however many lists the page
  // loaded before.
  it("names all of a large legacy scan's list loads with the ids they carried", async (): Promise<void> => {
    const projects = Array.from({ length: 40 }, (_value, index): ProjectWithAvailability => ({
      path: `/repo-${String(index)}`,
      name: `Repo ${String(index)}`,
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    }));
    chatSessionState.activeChat = undefined;
    chatSessionState.chats = [];
    chatSessionState.projects = projects;
    chatSessionState.loading = false;
    fetchChatsMock.mockResolvedValue({ chats: [] });

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "legacy-missing" }} ctx={context()} />
      </I18nProvider>,
    );

    await waitFor((): void => expect(fetchChatsMock).toHaveBeenCalledTimes(40));
    const loadIds = new Map(fetchChatsMock.mock.calls.map(([path, id]) => [path, id]));
    const expected = projects.map((project) => loadIds.get(project.path));
    expect(new Set(expected).size).toBe(40);
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.stringContaining("restore target not found"),
        {
          correlationId: expected[0],
          bindingReport: expect.objectContaining({
            relatedCorrelationIds: expected.slice(1),
            decidingLoadCount: 40,
          }) as unknown,
        },
      ),
    );
  });

  // #3557 review: a legacy binding that resolves was decided by the list it resolved in, not by
  // every list the lookup may have scanned.
  it("names only the resolving project's list load on a resolved legacy binding", async (): Promise<void> => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const live = { ...chatFixture("legacy-live", "Live chat", 2), projectPath: projectB.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.activeChat = live;
    chatSessionState.chats = [live];
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.loading = false;
    chatListCorrelationIdMock.mockImplementation((projectPath: string) =>
      projectPath === "/repo-a" ? "ui_chat-list-load-a" : "ui_chat-list-load-b",
    );

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "legacy-live" }} ctx={context()} />
      </I18nProvider>,
    );

    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.stringContaining("binding resolved"),
        {
          correlationId: "ui_chat-list-load-b",
          bindingReport: expect.not.objectContaining({
            relatedCorrelationIds: expect.anything() as unknown,
          }) as unknown,
        },
      ),
    );
  });

  // #3557 review: two windows restored from one list answer must stay apart in the evidence.
  it("names each window in its own binding report", async (): Promise<void> => {
    chatSessionState.activeChat = undefined;
    chatSessionState.chats = [];
    chatSessionState.loading = false;

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "chat-missing-1" }} ctx={context()} />
        <ChatWindowSessionHost
          cfg={{ chatId: "chat-missing-2" }}
          ctx={context({ windowId: "window-2" })}
        />
      </I18nProvider>,
    );

    await waitFor((): void => {
      const windows = reportClientDiagnosticMock.mock.calls.flatMap(([message, meta]) =>
        String(message).includes("restore target not found")
          ? [(meta as { bindingReport: { windowRef: string } }).bindingReport.windowRef]
          : [],
      );
      expect([...windows].sort()).toEqual(["window-1", "window-2"]);
    });
  });

  // #3557 review: a Luhn-looking server-issued UUID that survived persistence only through its
  // compact stored form and resolved to its live chat must be told apart from no restore attempt.
  it("reports a binding whose reference the heuristic flags, resolved, once", async (): Promise<void> => {
    const flaggedId = "1404206d-9ab6-4bca-8853-813867352087";
    const live = chatFixture(flaggedId, "Deploy status", 3);
    chatSessionState.activeChat = live;
    chatSessionState.chats = [live];
    chatSessionState.loading = false;
    const host = (
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: flaggedId }} ctx={context()} />
      </I18nProvider>
    );

    const { rerender } = render(host);
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "[keiko] chat window binding resolved (reference=uuid, heuristic-flagged)",
        {
          correlationId: undefined,
          bindingReport: {
            surface: "chat-window",
            outcome: "resolved",
            referenceShape: "uuid",
            heuristicFlagged: true,
            windowRef: "window-1",
          },
        },
      ),
    );
    rerender(host);

    const resolved = reportClientDiagnosticMock.mock.calls.filter(([message]) =>
      String(message).startsWith("[keiko] chat window binding resolved"),
    );
    expect(resolved).toHaveLength(1);
    expect(JSON.stringify(reportClientDiagnosticMock.mock.calls)).not.toContain(flaggedId);
  });

  // Plays the workspace for a restored window: persists `window` the way the product does, then
  // renders it so that a window's cfg update reaches the next render, as it does in the product.
  function restoreChatWindow(window: AppWindow): {
    readonly restoredCfg: Record<string, unknown>;
    readonly ctx: WindowRenderContext;
    readonly rerender: () => void;
  } {
    const restored = parsePersistedWindows(JSON.stringify(sanitizePersistedWindows([window])));
    const restoredCfg = restored?.[0]?.cfg ?? {};
    const ctx = context();
    function RestoredWindow(): ReactNode {
      const [cfg, setCfg] = useState<Record<string, unknown>>(restoredCfg);
      const updateCfg = useCallback((patch: AppWindow["cfg"]): void => {
        (ctx.updateCfg as (patch: AppWindow["cfg"]) => void)(patch);
        setCfg((previous) => ({ ...previous, ...patch }));
      }, []);
      return <ChatWindowSessionHost cfg={cfg} ctx={{ ...ctx, updateCfg }} />;
    }
    const view = render(
      <I18nProvider>
        <RestoredWindow />
      </I18nProvider>,
    );
    const rerender = (): void => {
      view.rerender(
        <I18nProvider>
          <RestoredWindow />
        </I18nProvider>,
      );
    };
    return { restoredCfg, ctx, rerender };
  }

  function flaggedChatWindow(cfg: AppWindow["cfg"]): AppWindow {
    return { id: "chat-1", type: "chat", x: 0, y: 0, w: 320, h: 240, z: 1, max: false, cfg };
  }

  function listFlaggedChat(flaggedId: string): string {
    const repo: ProjectWithAvailability = {
      path: "/repo",
      name: "Repo",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const live = chatFixture(flaggedId, "Deploy status", 3);
    chatSessionState.activeProject = repo;
    chatSessionState.projects = [repo];
    chatSessionState.activeChat = live;
    chatSessionState.chats = [live];
    chatSessionState.loading = false;
    fetchChatsMock.mockResolvedValue({ chats: [live] });
    // The active project's own list load since the lookup: the evidence must never borrow its id.
    chatListCorrelationIdMock.mockReturnValue("ui_list-active-0002");
    return flaggedId;
  }

  function lookupLoadId(): string | undefined {
    return fetchChatsMock.mock.calls.find(([path]) => path === "/repo")?.[1];
  }

  function expectNoMissingReport(): void {
    expect(screen.queryByText("Chat not found")).toBeNull();
    const missing = reportClientDiagnosticMock.mock.calls.filter(([message]) =>
      String(message).includes("restore target not found"),
    );
    expect(missing).toEqual([]);
  }

  // #3557 review (P0), the real-CI pin relocated to the layer that now owns it: a chat whose server
  // id the shared heuristic reads as a card number must reopen after a reload. Persistence redacts
  // the id, and the window finds its conversation again through the id's fingerprint. The binding
  // names the chat list load that decided it, never the active project's later one.
  it("reopens a chat whose id persistence redacts, through the id's fingerprint", async (): Promise<void> => {
    const flaggedId = listFlaggedChat("1404206d-9ab6-4bca-8853-813867352087");
    const window = flaggedChatWindow({
      chatId: flaggedId,
      chatIdFingerprint: chatReferenceFingerprint(flaggedId),
      projectPath: "/repo",
    });

    const { restoredCfg, ctx } = restoreChatWindow(window);

    // The id itself never reaches storage; its one-way fingerprint does.
    expect(restoredCfg).toMatchObject({
      chatId: "[REDACTED]",
      chatIdFingerprint: window.cfg["chatIdFingerprint"],
    });
    expect(JSON.stringify(restoredCfg)).not.toContain(flaggedId);
    await waitFor((): void => expect(ctx.updateCfg).toHaveBeenCalledWith({ chatId: flaggedId }));
    expect(lookupLoadId()).toEqual(expect.any(String));
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "[keiko] chat window binding resolved (reference=fingerprint, heuristic-flagged)",
        {
          correlationId: lookupLoadId(),
          bindingReport: {
            surface: "chat-window",
            outcome: "resolved",
            referenceShape: "fingerprint",
            heuristicFlagged: true,
            windowRef: "window-1",
            decidingLoadCount: 1,
            targetFingerprint: chatReferenceFingerprint(flaggedId),
          },
        },
      ),
    );
    expectNoMissingReport();
    // The chat it bound to is named only by its fingerprint, never by its id.
    expect(JSON.stringify(reportClientDiagnosticMock.mock.calls)).not.toContain(flaggedId);
  });

  // #3557 review (P0): the snapshot an older build actually wrote holds only the redaction marker,
  // with no fingerprint. Its chat A still exists and must reopen, but nothing in the snapshot proves
  // which chat it named: another flagged chat B is listed beside it. So the window never guesses. It
  // reports its chat as missing, offers the chats it may have shown, and reopens A once the person
  // chooses it, recording that choice as the binding's reference shape.
  it("reopens chat A from a snapshot an older build wrote once the person chooses it", async (): Promise<void> => {
    const chatA = listFlaggedChat("1404206d-9ab6-4bca-8853-813867352087");
    const chatB = "2404206d-9ab6-4bca-8853-813867352087";
    const liveA = chatFixture(chatA, "Deploy status", 3);
    const liveB = chatFixture(chatB, "Release notes", 2);
    chatSessionState.chats = [liveA, liveB];
    fetchChatsMock.mockResolvedValue({ chats: [liveA, liveB] });
    const window = flaggedChatWindow({ chatId: chatA, projectPath: "/repo" });

    const { restoredCfg, ctx } = restoreChatWindow(window);

    expect(restoredCfg).toEqual({ chatId: "[REDACTED]", projectPath: "/repo" });
    expect(await screen.findByText("Chat not found")).toBeInTheDocument();
    const reopenA = await screen.findByRole("button", {
      name: /^Open Deploy status, last active /u,
    });
    expect(
      screen.getByRole("button", { name: /^Open Release notes, last active /u }),
    ).toBeInTheDocument();
    // Never on its own.
    expect(ctx.updateCfg).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: chatA }));
    expect(ctx.updateCfg).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: chatB }));
    // The offer itself is evidence: the load that decided it, and how many chats it holds.
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "[keiko] chat window offered conversations to choose from (candidates=2, disambiguated=0)",
        {
          correlationId: lookupLoadId(),
          bindingReport: {
            surface: "chat-window",
            outcome: "candidates-offered",
            referenceShape: "redacted",
            heuristicFlagged: false,
            windowRef: "window-1",
            candidateCount: 2,
            disambiguatedCount: 0,
            decidingLoadCount: 1,
          },
        },
      ),
    );

    await userEvent.click(reopenA);

    await waitFor((): void =>
      expect(ctx.updateCfg).toHaveBeenCalledWith({ chatId: chatA, chatIdChosen: true }),
    );
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "[keiko] chat window binding resolved (reference=user-selected, heuristic-flagged)",
        {
          correlationId: lookupLoadId(),
          bindingReport: {
            surface: "chat-window",
            outcome: "resolved",
            referenceShape: "user-selected",
            heuristicFlagged: true,
            windowRef: "window-1",
            decidingLoadCount: 1,
            targetFingerprint: chatReferenceFingerprint(chatA),
          },
        },
      ),
    );
    expect(screen.queryByText("Chat not found")).toBeNull();
    const reported = JSON.stringify(reportClientDiagnosticMock.mock.calls);
    expect(reported).not.toContain(chatA);
    expect(reported).not.toContain(chatB);
  });

  // #3557 review: every chat starts as "New chat", so two offered chats can share a title. Each offer
  // names when its chat was last active, so the person can tell them apart, and the chat they choose
  // is the one the window binds to and the evidence names.
  // #3557 review: a chat chosen without proof stays a choice until the person keeps it. The window
  // shows the conversation, so the person can check it, and offers to keep it or choose another.
  function offerChatsAandB(): { readonly chatA: string; readonly chatB: string } {
    const chatA = listFlaggedChat("1404206d-9ab6-4bca-8853-813867352087");
    const chatB = "2404206d-9ab6-4bca-8853-813867352087";
    const liveA = chatFixture(chatA, "Deploy status", 3_000);
    const liveB = chatFixture(chatB, "Release notes", 2_000);
    chatSessionState.chats = [liveA, liveB];
    fetchChatsMock.mockResolvedValue({ chats: [liveA, liveB] });
    return { chatA, chatB };
  }

  function decisionReports(outcome: string): readonly unknown[] {
    return reportClientDiagnosticMock.mock.calls.flatMap(([, meta]) => {
      const report = (meta as { bindingReport?: { outcome: string } } | undefined)?.bindingReport;
      return report?.outcome === outcome ? [report] : [];
    });
  }

  const CHOICE_NOTICE = /^You chose this conversation for this window\./u;

  it("keeps a chosen chat open to change until the person keeps it", async (): Promise<void> => {
    const { chatA } = offerChatsAandB();
    const { ctx } = restoreChatWindow(flaggedChatWindow({ chatId: chatA, projectPath: "/repo" }));

    await userEvent.click(
      await screen.findByRole("button", { name: /^Open Deploy status, last active /u }),
    );

    expect(await screen.findByText(CHOICE_NOTICE)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Keep" }));

    await waitFor((): void => expect(screen.queryByText(CHOICE_NOTICE)).toBeNull());
    expect(ctx.updateCfg).toHaveBeenCalledWith({ chatIdChosen: false });
    expect(decisionReports("choice-kept")).toEqual([
      {
        surface: "chat-window",
        outcome: "choice-kept",
        referenceShape: "user-selected",
        heuristicFlagged: true,
        windowRef: "window-1",
        targetFingerprint: chatReferenceFingerprint(chatA),
        decidingLoadCount: 1,
      },
    ]);
  });

  it("returns the window to the offered chats when the person chooses another", async (): Promise<void> => {
    const { chatA, chatB } = offerChatsAandB();
    const { ctx } = restoreChatWindow(flaggedChatWindow({ chatId: chatA, projectPath: "/repo" }));
    await userEvent.click(
      await screen.findByRole("button", { name: /^Open Deploy status, last active /u }),
    );
    await screen.findByText(CHOICE_NOTICE);

    await userEvent.click(screen.getByRole("button", { name: "Choose another" }));

    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: "[REDACTED]",
      chatIdFingerprint: undefined,
      chatIdChosen: false,
    });
    expect(decisionReports("choice-withdrawn")).toEqual([
      expect.objectContaining({ targetFingerprint: chatReferenceFingerprint(chatA) }),
    ]);
    await userEvent.click(
      await screen.findByRole("button", { name: /^Open Release notes, last active /u }),
    );
    // The next choice binds the window again, and is again a choice.
    await waitFor((): void =>
      expect(ctx.updateCfg).toHaveBeenCalledWith({ chatId: chatB, chatIdChosen: true }),
    );
    expect(JSON.stringify(reportClientDiagnosticMock.mock.calls)).not.toContain(chatA);
  });

  // A chat chosen again after the person withdrew it is a new binding on the log.
  it("reports a chat the person chooses again after withdrawing it as a new binding", async (): Promise<void> => {
    const { chatA } = offerChatsAandB();
    restoreChatWindow(flaggedChatWindow({ chatId: chatA, projectPath: "/repo" }));
    const openA = { name: /^Open Deploy status, last active /u };
    await userEvent.click(await screen.findByRole("button", openA));
    await screen.findByText(CHOICE_NOTICE);
    await waitFor((): void => expect(decisionReports("resolved")).toHaveLength(1));

    await userEvent.click(screen.getByRole("button", { name: "Choose another" }));
    await userEvent.click(await screen.findByRole("button", openA));

    await waitFor((): void => expect(decisionReports("resolved")).toHaveLength(2));
  });

  // #3557 review: once the chosen chat goes missing while the window shows it, the person can no
  // longer keep it, only choose another.
  it("offers only withdrawal once the chosen chat goes missing", async (): Promise<void> => {
    const { chatA } = offerChatsAandB();
    const { rerender } = restoreChatWindow(
      flaggedChatWindow({ chatId: chatA, projectPath: "/repo" }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: /^Open Deploy status, last active /u }),
    );
    await screen.findByText(CHOICE_NOTICE);
    expect(screen.getByRole("button", { name: "Keep" })).toBeInTheDocument();

    const liveB = chatSessionState.chats.find((chat) => chat.id !== chatA);
    chatSessionState.chats = liveB === undefined ? [] : [liveB];
    chatSessionState.activeChat = undefined;
    rerender();

    expect(
      await screen.findByText("The conversation you chose for this window is no longer available."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
    expect(screen.getByRole("button", { name: "Choose another" })).toBeInTheDocument();
  });

  // #3557 review: while the chosen chat is still opening, or its lookup failed, the person cannot
  // inspect it yet, so Keep waits until the chat is on screen.
  it("offers Keep only once the chosen chat is on screen", async (): Promise<void> => {
    const { chatA } = offerChatsAandB();
    const liveA = chatSessionState.chats.find((chat) => chat.id === chatA);
    chatSessionState.activeChat = undefined;
    const { rerender } = restoreChatWindow(
      flaggedChatWindow({ chatId: chatA, projectPath: "/repo" }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: /^Open Deploy status, last active /u }),
    );

    expect(
      await screen.findByText(
        "You chose this conversation for this window. Check it once it opens, or choose another.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();

    chatSessionState.activeChat = liveA;
    rerender();
    expect(await screen.findByRole("button", { name: "Keep" })).toBeInTheDocument();

    chatSessionState.projects = [];
    rerender();
    await waitFor((): void => expect(screen.queryByRole("button", { name: "Keep" })).toBeNull());
    expect(screen.getByRole("button", { name: "Choose another" })).toBeInTheDocument();
  });

  // #3557 review: the chosen chat was closed or deleted before a reload. Its fingerprint names no
  // listed chat, so the window shows it missing and offers only withdrawal, which returns the window
  // to the chats it may have shown.
  it("returns a reloaded window whose chosen chat is gone to the offered chats", async (): Promise<void> => {
    const { chatA, chatB } = offerChatsAandB();
    const liveB = chatSessionState.chats.find((chat) => chat.id === chatB);
    chatSessionState.chats = liveB === undefined ? [] : [liveB];
    chatSessionState.activeChat = undefined;
    fetchChatsMock.mockResolvedValue({ chats: liveB === undefined ? [] : [liveB] });

    const { ctx } = restoreChatWindow(
      flaggedChatWindow({
        chatId: chatA,
        chatIdFingerprint: chatReferenceFingerprint(chatA),
        chatIdChosen: true,
        projectPath: "/repo",
      }),
    );

    expect(await screen.findByText("Chat not found")).toBeInTheDocument();
    expect(
      await screen.findByText("The conversation you chose for this window is no longer available."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
    // The missing line names the lookup that found A gone, never the active project's own load.
    await waitFor((): void =>
      expect(decisionReports("target-missing")).toEqual([
        expect.objectContaining({
          referenceShape: "fingerprint",
          heuristicFlagged: true,
          targetFingerprint: chatReferenceFingerprint(chatA),
          decidingLoadCount: 1,
        }),
      ]),
    );
    const missingCall = reportClientDiagnosticMock.mock.calls.find(([message]) =>
      String(message).includes("restore target not found"),
    );
    expect((missingCall?.[1] as { correlationId?: string } | undefined)?.correlationId).toBe(
      lookupLoadId(),
    );
    expect(lookupLoadId()).not.toBe("ui_list-active-0002");
    await userEvent.click(screen.getByRole("button", { name: "Choose another" }));

    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatId: "[REDACTED]",
      chatIdFingerprint: undefined,
      chatIdChosen: false,
    });
    expect(decisionReports("choice-withdrawn")).toEqual([
      expect.objectContaining({
        referenceShape: "fingerprint",
        targetFingerprint: chatReferenceFingerprint(chatA),
      }),
    ]);
    expect(
      await screen.findByRole("button", { name: /^Open Release notes, last active /u }),
    ).toBeInTheDocument();
  });

  // After a reload the chosen chat is found again through its fingerprint, and the choice is still
  // open until the person keeps it.
  it("keeps offering to change a chosen chat after a reload", async (): Promise<void> => {
    const flaggedId = listFlaggedChat("1404206d-9ab6-4bca-8853-813867352087");
    const { restoredCfg, ctx } = restoreChatWindow(
      flaggedChatWindow({
        chatId: flaggedId,
        chatIdFingerprint: chatReferenceFingerprint(flaggedId),
        chatIdChosen: true,
        projectPath: "/repo",
      }),
    );

    expect(restoredCfg).toMatchObject({ chatId: "[REDACTED]", chatIdChosen: true });
    await waitFor((): void => expect(ctx.updateCfg).toHaveBeenCalledWith({ chatId: flaggedId }));
    expect(await screen.findByText(CHOICE_NOTICE)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(decisionReports("choice-kept")).toEqual([
      expect.objectContaining({ referenceShape: "fingerprint" }),
    ]);
  });

  // #3557 review: two "New chat" offers last active within one minute read apart by their seconds.
  it("tells two offered chats with one title apart within one minute by their seconds", async (): Promise<void> => {
    const first = listFlaggedChat("1404206d-9ab6-4bca-8853-813867352087");
    const second = "2404206d-9ab6-4bca-8853-813867352087";
    const firstChat = chatFixture(first, "New chat", Date.parse("2026-06-15T12:00:01.001Z"));
    const secondChat = chatFixture(second, "New chat", Date.parse("2026-06-15T12:00:59.999Z"));
    chatSessionState.chats = [firstChat, secondChat];
    fetchChatsMock.mockResolvedValue({ chats: [firstChat, secondChat] });

    restoreChatWindow(flaggedChatWindow({ chatId: first, projectPath: "/repo" }));

    const offers = await screen.findAllByRole("button", { name: /^Open New chat, last active /u });
    const names = offers.map((offer) => offer.textContent ?? "");
    expect(new Set(names).size).toBe(2);
    expect(names.join()).not.toContain("reference");
  });

  // #3557 review: two "New chat" offers last active in one second would read alike. Each then shows
  // the start of its chat's fingerprint, never the id, and the one chosen is the one bound.
  it("tells two offered chats with one title apart within one second by a fingerprint reference", async (): Promise<void> => {
    const first = listFlaggedChat("1404206d-9ab6-4bca-8853-813867352087");
    const second = "2404206d-9ab6-4bca-8853-813867352087";
    const sameSecond = Date.parse("2026-06-15T12:00:30.000Z");
    const firstChat = chatFixture(first, "New chat", sameSecond);
    const secondChat = chatFixture(second, "New chat", sameSecond);
    chatSessionState.chats = [firstChat, secondChat];
    fetchChatsMock.mockResolvedValue({ chats: [firstChat, secondChat] });

    const { ctx } = restoreChatWindow(flaggedChatWindow({ chatId: first, projectPath: "/repo" }));

    const offers = await screen.findAllByRole("button", { name: /^Open New chat, last active /u });
    const names = offers.map((offer) => offer.textContent ?? "");
    expect(new Set(names).size).toBe(2);
    expect(names.join()).not.toContain(first);
    expect(names.join()).not.toContain(second);
    const firstReference = `reference ${chatReferenceFingerprint(first).slice(0, 6)}`;
    const pick = offers.find((offer) => offer.textContent?.endsWith(firstReference) === true);
    if (pick === undefined) throw new Error("the first chat's offer names no reference");
    await userEvent.click(pick);

    await waitFor((): void =>
      expect(ctx.updateCfg).toHaveBeenCalledWith({ chatId: first, chatIdChosen: true }),
    );
    expect(ctx.updateCfg).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: second }));
  });

  it("tells two offered chats with one title apart by when each was last active", async (): Promise<void> => {
    const older = listFlaggedChat("1404206d-9ab6-4bca-8853-813867352087");
    const newer = "2404206d-9ab6-4bca-8853-813867352087";
    const olderChat = chatFixture(older, "New chat", Date.UTC(2025, 0, 15, 12));
    const newerChat = chatFixture(newer, "New chat", Date.UTC(2026, 5, 15, 12));
    chatSessionState.chats = [olderChat, newerChat];
    fetchChatsMock.mockResolvedValue({ chats: [olderChat, newerChat] });

    const { ctx } = restoreChatWindow(flaggedChatWindow({ chatId: older, projectPath: "/repo" }));

    const offers = await screen.findAllByRole("button", { name: /^Open New chat, last active /u });
    expect(offers).toHaveLength(2);
    expect(new Set(offers.map((offer) => offer.textContent)).size).toBe(2);
    // The most recently active first.
    expect(offers[0]).toHaveTextContent("2026");
    await userEvent.click(
      screen.getByRole("button", { name: /^Open New chat, last active .*2025/u }),
    );

    await waitFor((): void =>
      expect(ctx.updateCfg).toHaveBeenCalledWith({ chatId: older, chatIdChosen: true }),
    );
    expect(ctx.updateCfg).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: newer }));
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "[keiko] chat window binding resolved (reference=user-selected, heuristic-flagged)",
        expect.objectContaining({
          bindingReport: expect.objectContaining({
            targetFingerprint: chatReferenceFingerprint(older),
          }) as unknown,
        }),
      ),
    );
  });

  // #3557 review: a failed project catalog is no answer about the chat; a fingerprinted window shows
  // the failure instead of waiting forever, and records no missing verdict.
  it("shows a failed project catalog instead of waiting forever", async (): Promise<void> => {
    const flaggedId = "1404206d-9ab6-4bca-8853-813867352087";
    chatSessionState.error = "Projects could not be loaded";
    chatSessionState.projects = [];
    chatSessionState.loading = false;
    const window = flaggedChatWindow({
      chatId: flaggedId,
      chatIdFingerprint: chatReferenceFingerprint(flaggedId),
      projectPath: "/repo",
    });

    restoreChatWindow(window);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("Opening chat...")).toBeNull();
    expect(screen.queryByText("Chat not found")).toBeNull();
    const missing = reportClientDiagnosticMock.mock.calls.filter(([message]) =>
      String(message).includes("restore target not found"),
    );
    expect(missing).toEqual([]);
  });

  // #3557 review: the snapshot an older build actually wrote holds only the redaction marker, with no
  // fingerprint, and that marker identifies nothing. The chat it named may be gone while another
  // flagged chat is the only one left, so the window must never guess: it stays unbound and reports
  // its chat as missing, with the redacted reference's typed evidence.
  it("keeps a snapshot an older build wrote unbound, never guessing the only flagged chat", async (): Promise<void> => {
    const onlyFlagged = listFlaggedChat("2404206d-9ab6-4bca-8853-813867352087");
    const window = flaggedChatWindow({
      chatId: "1404206d-9ab6-4bca-8853-813867352087",
      projectPath: "/repo",
    });

    const { restoredCfg, ctx } = restoreChatWindow(window);

    expect(restoredCfg).toEqual({ chatId: "[REDACTED]", projectPath: "/repo" });
    expect(await screen.findByText("Chat not found")).toBeInTheDocument();
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "[keiko] chat window restore target not found (reference=redacted)",
        expect.objectContaining({
          bindingReport: expect.objectContaining({
            outcome: "target-missing",
            referenceShape: "redacted",
          }) as unknown,
        }),
      ),
    );
    // It is offered to the person, never bound on its own.
    expect(
      await screen.findByRole("button", { name: /^Open Deploy status, last active /u }),
    ).toBeInTheDocument();
    expect(ctx.updateCfg).not.toHaveBeenCalledWith(
      expect.objectContaining({ chatId: onlyFlagged }),
    );
    const resolved = reportClientDiagnosticMock.mock.calls.filter(([message]) =>
      String(message).startsWith("[keiko] chat window binding resolved"),
    );
    expect(resolved).toEqual([]);
  });

  // #3557 review: a chat list that cannot be read decides nothing, and its failure is reported
  // under the id that load was sent with, with a closed class, although no response ever arrived.
  it("reports a lookup whose list cannot be read under that load's id, and keeps the window pending", async (): Promise<void> => {
    const flaggedId = listFlaggedChat("1404206d-9ab6-4bca-8853-813867352087");
    fetchChatsMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const window = flaggedChatWindow({
      chatId: flaggedId,
      chatIdFingerprint: chatReferenceFingerprint(flaggedId),
      projectPath: "/repo",
    });

    const { ctx } = restoreChatWindow(window);

    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "[keiko] chat reference lookup failed: TypeError",
        { correlationId: lookupLoadId(), errorKind: "unavailable" },
      ),
    );
    expect(lookupLoadId()).toEqual(expect.any(String));
    expect(await screen.findByText("Opening chat...")).toBeInTheDocument();
    expect(screen.queryByText("Chat not found")).toBeNull();
    expect(ctx.updateCfg).not.toHaveBeenCalledWith({ chatId: flaggedId });
  });

  // #3557 review: a fingerprint that no listed chat has any more is reported as that fingerprint,
  // never like a marker that named nothing.
  it("reports a fingerprint that matches no chat as a missing fingerprint reference", async (): Promise<void> => {
    chatSessionState.activeChat = undefined;
    chatSessionState.chats = [];
    chatSessionState.projects = [];
    chatSessionState.loading = false;

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ chatId: "[REDACTED]", chatIdFingerprint: "a".repeat(64) }}
          ctx={context()}
        />
      </I18nProvider>,
    );

    expect(await screen.findByText("Chat not found")).toBeInTheDocument();
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "[keiko] chat window restore target not found (reference=fingerprint, heuristic-flagged)",
        expect.objectContaining({
          bindingReport: expect.objectContaining({
            referenceShape: "fingerprint",
            heuristicFlagged: true,
            targetFingerprint: "a".repeat(64),
          }) as unknown,
        }),
      ),
    );
  });

  it("records the fingerprint of a chat whose id the heuristic flags", (): void => {
    const flaggedId = "1404206d-9ab6-4bca-8853-813867352087";
    const live = chatFixture(flaggedId, "Deploy status", 3);
    chatSessionState.activeChat = live;
    chatSessionState.chats = [live];
    chatSessionState.loading = false;
    const ctx = context();

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: flaggedId }} ctx={ctx} />
      </I18nProvider>,
    );

    // #3557 review: in the commit that shows the id, before any flush could store it alone.
    expect(ctx.updateCfg).toHaveBeenCalledWith({
      chatIdFingerprint: chatReferenceFingerprint(flaggedId),
    });
  });

  it("reports a binding lost to redaction once, as a redacted reference", async (): Promise<void> => {
    chatSessionState.activeChat = undefined;
    chatSessionState.chats = [];
    chatSessionState.loading = false;
    const host = (
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "[REDACTED]" }} ctx={context()} />
      </I18nProvider>
    );

    const { rerender } = render(host);
    expect(await screen.findByText("Chat not found")).toBeInTheDocument();
    rerender(host);

    const reports = reportClientDiagnosticMock.mock.calls.filter(([message]) =>
      String(message).startsWith("[keiko] chat window restore target not found"),
    );
    expect(reports).toEqual([
      [
        "[keiko] chat window restore target not found (reference=redacted)",
        {
          correlationId: undefined,
          bindingReport: {
            surface: "chat-window",
            outcome: "target-missing",
            referenceShape: "redacted",
            heuristicFlagged: false,
            windowRef: "window-1",
          },
        },
      ],
    ]);
  });

  it("never retargets a missing binding onto a sibling conversation", async (): Promise<void> => {
    const switched = chatFixture("chat-other-project", "Other project chat", 7);
    chatSessionState.activeChat = switched;
    chatSessionState.chats = [switched];
    chatSessionState.loading = false;
    const ctx = context();

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "chat-previous-project" }} ctx={ctx} />
      </I18nProvider>,
    );

    expect(await screen.findByText("Chat not found")).toBeInTheDocument();
    expect(ctx.updateCfg).not.toHaveBeenCalled();
  });

  it("recovers the owning project for a legacy chat window without project metadata", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const chatA = { ...chatFixture("chat-a", "Legacy chat", 1), projectPath: projectA.path };
    const chatB = { ...chatFixture("chat-b", "Current chat", 2), projectPath: projectB.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.activeChat = chatB;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [chatB];
    fetchChatsMock.mockImplementation(async (path): Promise<{ readonly chats: readonly Chat[] }> =>
      path === projectA.path ? { chats: [chatA] } : { chats: [chatB] },
    );
    const ctx = context();

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: chatA.id, title: chatA.title }} ctx={ctx} />
      </I18nProvider>,
    );

    // #4103: the opening state is asserted in the initial commit, while the lookup is still pending.
    // A `findByText` resolved first and asserted later, so under load the recovery could finish in
    // between and detach the element; and the project open runs in an effect after the persisted
    // binding, so both are awaited together instead of reading the open one step too early.
    expect(screen.getByText("Opening chat...")).toBeInTheDocument();
    await waitFor((): void => {
      expect(ctx.updateCfg).toHaveBeenCalledWith({ projectPath: "/repo-a" });
      expect(chatSessionState.openProject).toHaveBeenCalledWith(projectA);
    });
    expect(screen.queryByText("Chat not found")).not.toBeInTheDocument();
  });

  // #4123 (Firefox smoke): a late session update put another project back while the window's
  // `openProject` was still loading, so the call settled without activating the chat's project and
  // the window waited for it forever, never rendering its scope pill.
  it("opens the chat's project again when a competing update overtook the first attempt", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const chatA = { ...chatFixture("chat-a", "Legacy chat", 1), projectPath: projectA.path };
    const chatB = { ...chatFixture("chat-b", "Current chat", 2), projectPath: projectB.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.activeChat = chatB;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [chatB];
    fetchChatsMock.mockImplementation(async (path): Promise<{ readonly chats: readonly Chat[] }> =>
      path === projectA.path ? { chats: [chatA] } : { chats: [chatB] },
    );
    let attempts = 0;
    chatSessionState.openProject.mockImplementation(async (project) => {
      attempts += 1;
      // The first attempt is overtaken: project B stays active. The retry activates project A.
      if (attempts === 1) return;
      chatSessionState.activeProject = project;
      chatSessionState.chats = [chatA];
    });
    const ctx = context();

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ chatId: chatA.id, title: chatA.title, projectPath: projectA.path }}
          ctx={ctx}
        />
      </I18nProvider>,
    );

    await waitFor((): void => expect(chatSessionState.openChat).toHaveBeenCalledWith(chatA));
    expect(chatSessionState.openProject).toHaveBeenCalledTimes(2);
  });

  it("names the repeated project open on the resolved binding report", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const chatA = { ...chatFixture("chat-a", "Legacy chat", 1), projectPath: projectA.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [];
    let attempts = 0;
    chatSessionState.openProject.mockImplementation(async (project) => {
      attempts += 1;
      if (attempts === 1) return;
      chatSessionState.activeProject = project;
      chatSessionState.chats = [chatA];
      chatSessionState.activeChat = chatA;
    });

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ chatId: chatA.id, title: chatA.title, projectPath: projectA.path }}
          ctx={context()}
        />
      </I18nProvider>,
    );

    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          bindingReport: expect.objectContaining({
            outcome: "resolved",
            projectOpenAttemptCount: 2,
          }) as unknown,
        }),
      ),
    );
  });

  it("bounds the attempts when every open is overtaken", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const chatB = { ...chatFixture("chat-b", "Current chat", 2), projectPath: projectB.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.activeChat = chatB;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [chatB];

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ chatId: "chat-a", title: "Legacy chat", projectPath: projectA.path }}
          ctx={context()}
        />
      </I18nProvider>,
    );

    await waitFor((): void => expect(chatSessionState.openProject).toHaveBeenCalledTimes(3));
    // #4126 review: the exhausted window stops waiting, shows that the chat could not be opened and
    // records the closed failure outcome with the attempts it made.
    expect(await screen.findByText("Could not open chat.")).toBeInTheDocument();
    expect(chatSessionState.openProject).toHaveBeenCalledTimes(3);
    expect(screen.queryByText("Opening chat...")).not.toBeInTheDocument();
    expect(screen.queryByText("Chat not found")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          bindingReport: expect.objectContaining({
            outcome: "project-open-exhausted",
            projectOpenAttemptCount: 3,
          }) as unknown,
        }),
      );
    });
    expect(chatSessionState.openProject).toHaveBeenCalledTimes(3);
  });

  // #4126 review: a routing episode that ended (the project held) must not leave its attempts
  // counted against the next one, or a later overtaken open would never be repeated.
  it("starts a new routing episode with a fresh attempt budget", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const chatA = { ...chatFixture("chat-a", "Legacy chat", 1), projectPath: projectA.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [];
    let attempts = 0;
    chatSessionState.openProject.mockImplementation(async (project) => {
      attempts += 1;
      // The first attempt of each episode is overtaken; the second one holds.
      if (attempts === 1 || attempts === 3) return;
      chatSessionState.activeProject = project;
      chatSessionState.chats = [chatA];
      chatSessionState.activeChat = chatA;
    });
    const cfg = { chatId: chatA.id, title: chatA.title, projectPath: projectA.path };
    const ctx = context();
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={cfg} ctx={ctx} />
      </I18nProvider>,
    );
    await waitFor((): void => expect(chatSessionState.openProject).toHaveBeenCalledTimes(2));
    await waitFor((): void =>
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          bindingReport: expect.objectContaining({ outcome: "resolved" }) as unknown,
        }),
      ),
    );

    // Another update makes project B active again: the window needs its project once more.
    chatSessionState.activeProject = projectB;
    chatSessionState.chats = [];
    chatSessionState.activeChat = undefined;
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ ...cfg }} ctx={ctx} />
      </I18nProvider>,
    );

    await waitFor((): void => expect(chatSessionState.openProject).toHaveBeenCalledTimes(4));
    expect(screen.queryByText("Could not open chat.")).not.toBeInTheDocument();
  });

  it("shares concurrent legacy project scans across restored chat windows", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    chatSessionState.activeProject = projectB;
    chatSessionState.activeChat = undefined;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [];
    const projectAChats = deferred<{ readonly chats: readonly Chat[] }>();
    const projectBChats = deferred<{ readonly chats: readonly Chat[] }>();
    fetchChatsMock.mockImplementation((path) =>
      path === projectA.path ? projectAChats.promise : projectBChats.promise,
    );

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ chatId: "legacy-chat-a" }}
          ctx={context({ windowId: "chat-window-a" })}
        />
        <ChatWindowSessionHost
          cfg={{ chatId: "legacy-chat-b" }}
          ctx={context({ windowId: "chat-window-b" })}
        />
      </I18nProvider>,
    );

    await waitFor((): void => expect(fetchChatsMock).toHaveBeenCalledTimes(2));
    // Each shared load carries its own correlation id (#3557), so binding evidence can name it.
    expect(fetchChatsMock).toHaveBeenCalledWith(projectA.path, expect.any(String));
    expect(fetchChatsMock).toHaveBeenCalledWith(projectB.path, expect.any(String));
    await act(async (): Promise<void> => {
      projectAChats.resolve({ chats: [] });
      projectBChats.resolve({ chats: [] });
      await Promise.all([projectAChats.promise, projectBChats.promise]);
    });
    await waitFor((): void => expect(screen.getAllByText("Chat not found")).toHaveLength(2));
    expect(fetchChatsMock).toHaveBeenCalledTimes(2);
  });

  // #3557 review: a legacy scan that could not read every project decides nothing, so it runs again
  // after a bounded backoff instead of leaving the window failed until it is remounted.
  it("recovers a legacy window once a list that failed can be read again", async () => {
    vi.stubGlobal("reportError", vi.fn());
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const legacy = { ...chatFixture("legacy-chat", "Legacy chat", 1), projectPath: projectA.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [];
    let failures = 1;
    fetchChatsMock.mockImplementation(async (path) => {
      if (path === projectA.path && failures > 0) {
        failures -= 1;
        throw new TypeError("temporary lookup failure");
      }
      return { chats: path === projectA.path ? [legacy] : [] };
    });

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "legacy-chat" }} ctx={context()} />
      </I18nProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not open chat.");
    await waitFor((): void => expect(chatSessionState.openProject).toHaveBeenCalledWith(projectA), {
      timeout: 4_000,
    });
  });

  it("surfaces a legacy project lookup failure without caching it as deletion", async () => {
    const reportError = vi.fn();
    vi.stubGlobal("reportError", reportError);
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const current = { ...chatFixture("chat-b", "Current chat", 2), projectPath: projectB.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.activeChat = current;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [current];
    fetchChatsMock.mockImplementation(async (path) => {
      if (path === projectA.path) throw new TypeError("temporary lookup failure");
      return { chats: [current] };
    });

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "legacy-chat" }} ctx={context()} />
      </I18nProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not open chat.");
    expect(screen.queryByText("Chat not found")).not.toBeInTheDocument();
    expect(chatSessionState.openProject).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledOnce();
    const reported = reportError.mock.calls[0]?.[0];
    expect(reported).toBeInstanceOf(Error);
    expect((reported as Error).message).toMatch(
      /^Chat project lookup failed\. Correlation ID: [A-Za-z0-9._-]{8,128}$/u,
    );
    // #3557 review: the id the failed load was sent with, never a fresh one.
    const failedLoadId = fetchChatsMock.mock.calls.find(([path]) => path === projectA.path)?.[1];
    expect(failedLoadId).toEqual(expect.any(String));
    expect((reported as Error).message).toBe(
      `Chat project lookup failed. Correlation ID: ${String(failedLoadId)}`,
    );
    expect((reported as Error).message).not.toContain("temporary lookup failure");
  });

  it("surfaces a failed empty project catalog without claiming deletion", async () => {
    chatSessionState.activeProject = undefined;
    chatSessionState.activeChat = undefined;
    chatSessionState.projects = [];
    chatSessionState.chats = [];
    chatSessionState.loading = false;
    chatSessionState.error = "temporary bootstrap failure";

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: "legacy-chat" }} ctx={context()} />
      </I18nProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("temporary bootstrap failure");
    expect(screen.queryByRole("button", { name: /dismiss error/i })).toBeNull();
    expect(screen.queryByText("Chat not found")).not.toBeInTheDocument();
  });

  it("restores a persisted chat from its owning project without replacing its binding", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const chatA = { ...chatFixture("chat-a", "Chat A", 1), projectPath: projectA.path };
    const chatB = { ...chatFixture("chat-b", "Chat B", 2), projectPath: projectB.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.activeChat = chatB;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [chatB];
    const cfg = { chatId: chatA.id, projectPath: projectA.path, title: chatA.title };
    const ctx = context();
    let completeProjectOpen = (): void => undefined;
    const projectOpen = new Promise<void>((resolve) => {
      completeProjectOpen = resolve;
    });
    chatSessionState.openProject.mockImplementation(() => projectOpen);
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={cfg} ctx={ctx} />
      </I18nProvider>,
    );

    expect(await screen.findByText("Opening chat...")).toBeInTheDocument();
    expect(chatSessionState.openProject).toHaveBeenCalledWith(projectA);

    chatSessionState.activeProject = projectA;
    chatSessionState.loading = true;
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost cfg={cfg} ctx={ctx} />
      </I18nProvider>,
    );

    expect(screen.getByText("Opening chat...")).toBeInTheDocument();
    expect(screen.queryByText("Chat not found")).not.toBeInTheDocument();

    chatSessionState.loading = false;
    chatSessionState.activeChat = chatA;
    chatSessionState.chats = [chatA];
    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost cfg={cfg} ctx={ctx} />
      </I18nProvider>,
    );

    await act(async () => {
      completeProjectOpen();
      await projectOpen;
    });
    expect(await screen.findByTestId("chat-window")).toBeInTheDocument();
    expect(ctx.updateCfg).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: chatB.id }));
  });

  it("reserves a persisted chat runtime while its owning project is restoring", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const chatB = { ...chatFixture("chat-b", "Chat B", 2), projectPath: projectB.path };
    chatSessionState.activeProject = projectB;
    chatSessionState.activeChat = chatB;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [chatB];

    render(
      <I18nProvider>
        <ChatWindowSessionHost
          cfg={{ chatId: "chat-a", projectPath: projectA.path, title: "Chat A" }}
          ctx={context({ windowId: "restoring-chat-window" })}
        />
      </I18nProvider>,
    );

    await waitFor((): void =>
      expect(chatWindowRuntimeTarget("restoring-chat-window")).toEqual({
        conversationId: "chat-a",
        projectPath: projectA.path,
      }),
    );
  });

  it("tells a bound chat of a removed repository that its conversation is gone", async () => {
    const remaining: ProjectWithAvailability = {
      path: "/repo-remaining",
      name: "Remaining",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const other = { ...chatFixture("chat-other", "Other", 2), projectPath: remaining.path };
    // The window still names the chat and the repository that was removed with it (#4667).
    const cfg = { chatId: "chat-removed", projectPath: "/repo-removed", title: "Removed" };
    chatSessionState.activeProject = undefined;
    chatSessionState.activeChat = undefined;
    chatSessionState.projects = [remaining];
    chatSessionState.chats = [other];
    chatSessionState.error = undefined;
    chatSessionState.loading = false;

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={cfg} ctx={context()} />
      </I18nProvider>,
    );

    expect(await screen.findByText("Chat not found")).toBeInTheDocument();
    expect(screen.queryByText("Could not open chat.")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("surfaces a configured project restoration failure without reporting deletion", async () => {
    const projectA: ProjectWithAvailability = {
      path: "/repo-a",
      name: "Repo A",
      favorite: false,
      createdAt: 1,
      lastOpenedAt: 1,
      available: true,
    };
    const projectB: ProjectWithAvailability = { ...projectA, path: "/repo-b", name: "Repo B" };
    const chatB = { ...chatFixture("chat-b", "Chat B", 2), projectPath: projectB.path };
    const cfg = { chatId: "chat-a", projectPath: projectA.path, title: "Chat A" };
    chatSessionState.activeProject = projectA;
    chatSessionState.activeChat = chatB;
    chatSessionState.projects = [projectA, projectB];
    chatSessionState.chats = [chatB];
    chatSessionState.error = "temporary project restoration failure";

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={cfg} ctx={context()} />
      </I18nProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "temporary project restoration failure",
    );
    expect(screen.queryByText("Chat not found")).not.toBeInTheDocument();
  });

  it("attempts a bound chat restoration once while the logical session remains unchanged", async () => {
    const current = chatFixture("chat-current", "Current", 1);
    const target = chatFixture("chat-target", "Target", 2);
    chatSessionState.activeChat = current;
    chatSessionState.chats = [current, target];
    chatSessionState.loading = false;
    useChatSessionMock.mockImplementation(() => ({ ...chatSessionState }));
    const ctx = context();
    const view = render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: target.id }} ctx={ctx} />
      </I18nProvider>,
    );

    await waitFor((): void =>
      expect(chatSessionState.openChat).toHaveBeenCalledExactlyOnceWith(target),
    );

    view.rerender(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: target.id }} ctx={ctx} />
      </I18nProvider>,
    );

    await waitFor((): void => expect(chatSessionState.openChat).toHaveBeenCalledTimes(1));
  });

  // The honest case stays honest: a conversation trashed from Chat History remains in the list
  // with status "closed", which is the only proof the window has that it really is gone.
  it("still reports a trashed conversation as deleted rather than retargeting", async (): Promise<void> => {
    const trashed: Chat = { ...chatFixture("chat-trashed", "Trashed", 3), status: "closed" };
    const other = chatFixture("chat-live", "Live", 9);
    chatSessionState.activeChat = other;
    chatSessionState.chats = [trashed, other];
    chatSessionState.loading = false;
    const ctx = context();

    render(
      <I18nProvider>
        <ChatWindowSessionHost cfg={{ chatId: trashed.id }} ctx={ctx} />
      </I18nProvider>,
    );

    expect(await screen.findByText("Chat not found")).toBeInTheDocument();
    expect(ctx.updateCfg).not.toHaveBeenCalled();
  });

  // ─── 0.3.0 release audit — the structural "still untitled" marker ─────────────────────────────
  // The workspace decides whether to repeat a chat's title as a subtitle from a cfg marker rather
  // than from a comparison against display copy (which missed under `de`). This host owns the only
  // post-creation write of `cfg.title`, so it also owns keeping that marker honest.
  describe("untitled marker upkeep", () => {
    function renderBoundChat(cfg: Record<string, unknown>, ctx: WindowRenderContext): void {
      render(
        <I18nProvider>
          <ChatWindowSessionHost cfg={cfg} ctx={ctx} />
        </I18nProvider>,
      );
    }

    it("keeps the marker while materialising the record's title for the first time", async () => {
      const chat = chatFixture("chat-untitled", "New chat", 1);
      chatSessionState.activeChat = chat;
      chatSessionState.chats = [chat];
      chatSessionState.loading = false;
      const ctx = context();

      renderBoundChat({ chatId: chat.id, titleIsDefault: true }, ctx);

      await waitFor((): void => expect(cfgPatches(ctx)).toContainEqual({ title: chat.title }));
      expect(
        subText("chat", { chatId: chat.id, titleIsDefault: true, ...lastCfgPatch(ctx) }),
      ).toBeNull();
    });

    it("clears the marker when the record is renamed or auto-titled from the first turn", async () => {
      const chat = chatFixture("chat-titled", "Wie richte ich das Gateway ein?", 2);
      chatSessionState.activeChat = chat;
      chatSessionState.chats = [chat];
      chatSessionState.loading = false;
      const ctx = context();

      renderBoundChat({ chatId: chat.id, title: "Neuer Chat", titleIsDefault: true }, ctx);

      await waitFor((): void =>
        expect(cfgPatches(ctx)).toContainEqual({ title: chat.title, titleIsDefault: false }),
      );
      const patch = cfgPatches(ctx).find((candidate) => "title" in candidate);
      expect(patch).toEqual({ title: chat.title, titleIsDefault: false });
      expect(subText("chat", { chatId: chat.id, ...patch })).toBe(chat.title);
    });

    it("leaves a window whose title already matches the record untouched", async () => {
      const chat = chatFixture("chat-stable", "Release QA", 3);
      chatSessionState.activeChat = chat;
      chatSessionState.chats = [chat];
      chatSessionState.loading = false;
      const ctx = context();

      renderBoundChat({ chatId: chat.id, title: chat.title }, ctx);

      await waitFor((): void => expect(chatSessionState.openChat).not.toHaveBeenCalled());
      expect(cfgPatches(ctx).some((patch) => "title" in patch)).toBe(false);
      expect(cfgPatches(ctx)).toContainEqual({ projectPath: chat.projectPath });
    });

    it("applies a persisted memory preference change without requiring a chat switch", async () => {
      const chat = chatFixture("chat-memory", "Private", 4);
      chatSessionState.activeChat = chat;
      chatSessionState.chats = [chat];
      chatSessionState.loading = false;
      chatSessionState.memoryEnabled = false;
      const ctx = context();
      const view = render(
        <I18nProvider>
          <ChatWindowSessionHost
            cfg={{ chatId: chat.id, projectPath: chat.projectPath, memoryEnabled: false }}
            ctx={ctx}
          />
        </I18nProvider>,
      );

      view.rerender(
        <I18nProvider>
          <ChatWindowSessionHost
            cfg={{ chatId: chat.id, projectPath: chat.projectPath, memoryEnabled: true }}
            ctx={ctx}
          />
        </I18nProvider>,
      );

      await waitFor((): void =>
        expect(chatSessionState.setMemoryEnabled).toHaveBeenCalledWith(true),
      );
    });
  });
});

describe("FilesWindowSessionHost", () => {
  it("replaces the configured source root for ordinary explicit folder navigation", async () => {
    manifestRef.current = null;
    filesRootSelectionTarget.current = "/manuals/Distinct";
    const cfg = {
      root: "/manuals/Scale",
      resolvedRoot: "/manuals/Scale",
      rootBinding: "coding-repository",
    };
    const ctx = context();
    render(
      <I18nProvider>
        <FilesWindowSessionHost cfg={cfg} ctx={ctx} root={cfg.root} />
      </I18nProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "go up" }));
    const patch = vi.mocked(ctx.updateCfg).mock.calls.at(-1)?.[0];
    if (patch === undefined) throw new Error("The Files root selection did not update its cfg");
    const files: AppWindow = {
      id: "files-root",
      type: "files",
      cfg: patch,
      x: 0,
      y: 0,
      w: 640,
      h: 480,
      z: 1,
      max: false,
      zoom: 1,
    };
    const chat: AppWindow = { ...files, id: "chat-source", type: "chat", cfg: {} };
    expect(patch["root"]).toBe("/manuals/Distinct");
    expect(patch["rootBinding"]).toBe("coding-repository");
    expect(patch["resolvedRoot"]).toBeUndefined();
    expect(filesChatBindScope(files, chat, 0)?.root).toBe("/manuals/Distinct");
  });

  it("does not expose a second root authority when the global workspace root is bound", async () => {
    manifestRef.current = singleRootManifest("/work/keiko");
    const ctx = context();

    render(
      <I18nProvider>
        <FilesWindowSessionHost cfg={{}} ctx={ctx} root="/work/keiko" />
      </I18nProvider>,
    );

    expect(await screen.findByTestId("files-without-root-bar")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "go up" })).toBeNull();
    expect(addRoot).not.toHaveBeenCalled();
    expect(ctx.updateCfg).not.toHaveBeenCalled();
  });

  it("retains local root navigation when no global workspace root is bound", async () => {
    manifestRef.current = null;
    const ctx = context();

    render(
      <I18nProvider>
        <FilesWindowSessionHost cfg={{}} ctx={ctx} root={undefined} />
      </I18nProvider>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "go up" }));

    expect(ctx.updateCfg).toHaveBeenCalledWith({
      root: "/work",
      rootBinding: "coding-repository",
      activeFilePath: undefined,
      activeDirectoryPath: undefined,
      resolvedRoot: undefined,
    });
  });
});
