import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { Profiler, useState, type ReactElement } from "react";
import { I18nProvider } from "@/lib/i18n";
import * as supportReportApi from "@/lib/support-report-api";
import { resetFilesNavigationEvidenceForTests } from "@/lib/files-navigation-evidence";
import { setClientDiagnosticWriter, resetClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  copyFilesEntry,
  createFilesEntry,
  deleteFilesEntry,
  fetchFilesPreview,
  fetchFilesTree,
  fetchGitDiff,
  fetchGitStatus,
  fetchProjects,
  renameFilesEntry,
  updateChatConnectedScopes,
} from "../../../../../lib/api";
import type {
  Chat,
  FilesTreeEntry,
  FilesMutationResponse,
  GitChangedFile,
  GitRepositoryStatusResponse,
} from "../../../../../lib/types";
import { ChatSessionProvider } from "../../context/ChatSessionContext";
import type { ChatSessionApi } from "../../hooks/useChatSession";
import { FilePreview } from "./FilePreview";
import { FilesWidget, filesWidgetTestInternals } from "./FilesWidget";
import { notifyGitRepositoryStateInvalidated } from "./git-repository-state-events";
import { resetSharedEventSourcesForTests } from "./sharedEventSource";
import { notifyWorkspaceFileMutated } from "./workspace-file-events";
import selectableTextStyles from "./shared/selectableText.module.css";
import { markAppSessionChanged } from "@/lib/app-session-state";
import { notifyCodingAppSessionActive } from "@/lib/coding-app-session-client";

function selectableTextClass(name: keyof typeof selectableTextStyles): string {
  const value = selectableTextStyles[name];
  if (value === undefined) throw new Error(`missing selectableText CSS module class ${name}`);
  return value;
}

vi.mock("@/lib/browser-stream-capacity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/browser-stream-capacity")>()),
  acquirePersistentBrowserStreamCapacity: vi.fn((onGranted: () => void): (() => void) => {
    onGranted();
    return (): void => undefined;
  }),
}));

vi.mock("../../../../../lib/api", async () => {
  const actual =
    await vi.importActual<typeof import("../../../../../lib/api")>("../../../../../lib/api");
  return {
    ...actual,
    fetchFilesPreview: vi.fn(),
    fetchProjects: vi.fn(),
    fetchFilesTree: vi.fn(),
    fetchGitStatus: vi.fn(),
    fetchGitDiff: vi.fn(),
    createFilesEntry: vi.fn(),
    renameFilesEntry: vi.fn(),
    deleteFilesEntry: vi.fn(),
    copyFilesEntry: vi.fn(),
    updateChatConnectedScopes: vi.fn(),
  };
});

const treeEntryBase = {
  sizeBytes: 0,
  modifiedAt: 1,
  extension: null,
  readable: true,
};

function availableGitStatus(
  changes: readonly GitChangedFile[],
  overrides: Partial<GitRepositoryStatusResponse> = {},
): GitRepositoryStatusResponse {
  return {
    schemaVersion: "1",
    root: "/repo",
    repositoryRoot: "/repo",
    state: "available",
    available: true,
    branch: "main",
    detached: false,
    clean: changes.length === 0,
    stagedCount: changes.filter((change) => change.staged).length,
    unstagedCount: changes.filter((change) => change.unstaged).length,
    untrackedCount: changes.filter((change) => change.untracked).length,
    conflictedCount: changes.filter((change) => change.conflicted).length,
    changes,
    truncated: false,
    maxChanges: 500,
    ...overrides,
  };
}

function gitChange(
  path: string,
  worktreeStatus: GitChangedFile["worktreeStatus"],
  overrides: Partial<GitChangedFile> = {},
): GitChangedFile {
  return {
    path,
    indexStatus: " ",
    worktreeStatus,
    staged: false,
    unstaged: worktreeStatus !== "?" && worktreeStatus !== "!",
    untracked: worktreeStatus === "?",
    conflicted: false,
    ...overrides,
  };
}

function mockDiffFiles(): void {
  vi.mocked(fetchGitStatus).mockImplementation(async (root) =>
    availableGitStatus([gitChange("first.ts", "M"), gitChange("second.ts", "M")], {
      root,
      repositoryRoot: root,
    }),
  );
  vi.mocked(fetchFilesTree).mockImplementation(async (root, path = "") => ({
    root,
    path,
    truncated: false,
    entries: ["first.ts", "second.ts"].map((name) => ({
      ...treeEntryBase,
      name,
      path: name,
      kind: "file",
    })),
  }));
}

type DiffResponse = Awaited<ReturnType<typeof fetchGitDiff>>;

function diffResponse(path: string, diff: string): DiffResponse {
  return {
    schemaVersion: "1",
    root: "/diff-repo",
    repositoryRoot: "/diff-repo",
    state: "available",
    available: true,
    path,
    scope: "all",
    diff,
    truncated: false,
    maxBytes: 131072,
  };
}

function findDiffButton(path: string): Promise<HTMLElement> {
  return screen.findByRole("button", { name: `View Git diff for ${path}` });
}

function mockFirstFilePreview(): void {
  mockDiffFiles();
  vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
    root: "/diff-repo",
    path: "first.ts",
    name: "first.ts",
    sizeBytes: 12,
    modifiedAt: 1,
    extension: "ts",
    mime: "text/plain",
    symlink: false,
    kind: "text",
    content: "const x = 1;",
    truncated: false,
    maxBytes: 1_000_000,
  });
}

async function openPreviewAndRemoveItsRow(): Promise<{
  readonly viewer: HTMLElement;
  readonly other: HTMLElement;
}> {
  installFakeEventSource();
  mockFirstFilePreview();
  render(
    <>
      <button type="button">Other window control</button>
      <FilesWidget root="/diff-repo" />
    </>,
  );
  await userEvent.click(await screen.findByRole("treeitem", { name: /first\.ts/u }));
  const viewer = await screen.findByRole("dialog", { name: "first.ts" });
  await waitFor(() => expect(viewer.contains(document.activeElement)).toBe(true));
  await waitFor(() => expect(workspaceWatchEventSources()).toHaveLength(1));

  vi.mocked(fetchFilesTree).mockResolvedValue({
    root: "/diff-repo",
    path: "",
    truncated: false,
    entries: [{ ...treeEntryBase, name: "second.ts", path: "second.ts", kind: "file" }],
  });
  act(() => {
    workspaceWatchEventSources()[0]?.emit("editor-watch:changed", {
      schemaVersion: "1",
      sequence: 10,
      kind: "changed",
      relativePath: "first.ts",
      metadataHash: "0123456789abcdef",
    });
  });
  await waitFor(() =>
    expect(screen.queryByRole("treeitem", { name: /first\.ts/u })).not.toBeInTheDocument(),
  );

  const other = screen.getByRole("button", { name: "Other window control" });
  return { viewer, other };
}

function mockProjectVersioningTree(): void {
  vi.mocked(fetchGitStatus).mockResolvedValue(
    availableGitStatus(
      [
        gitChange("ignored/", "!"),
        gitChange("new/inside.md", "?", { indexStatus: "?" }),
        gitChange("loose.md", "?", { indexStatus: "?" }),
        gitChange("mixed/new.md", "?", { indexStatus: "?" }),
      ],
      { untrackedDirectories: ["new"] },
    ),
  );
  vi.mocked(fetchFilesTree).mockImplementation(async (_root, path = "") => ({
    root: "/repo",
    path,
    truncated: false,
    entries:
      path === ""
        ? [".github", ".gitignore", ".coderabbit.yaml", "ignored", "new", "loose.md", "mixed"].map(
            (name): FilesTreeEntry =>
              name.endsWith(".yaml") || name.endsWith(".md") || name === ".gitignore"
                ? { ...treeEntryBase, name, path: name, kind: "file" }
                : { name, path: name, extension: null, readable: true, kind: "directory" },
          )
        : [{ ...treeEntryBase, name: "inside.md", path: "new/inside.md", kind: "file" }],
  }));
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeChat(overrides: Partial<Chat> = {}): Chat {
  return {
    id: "chat-1",
    projectPath: "/repo",
    title: "t",
    selectedModel: "example-chat-model",
    branchLabel: undefined,
    status: undefined,
    connectedScope: undefined,
    localKnowledgeScope: undefined,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function makeSession(overrides: Partial<ChatSessionApi> = {}): ChatSessionApi {
  return {
    projects: [],
    chats: [],
    messages: [],
    models: [],
    activeProject: undefined,
    activeChat: makeChat(),
    selectedModel: "example-chat-model",
    noEligibleModels: false,
    draft: "",
    loading: false,
    sending: false,
    sendStatus: "idle",
    regeneratingMessageId: undefined,
    error: undefined,
    setDraft: vi.fn(),
    noteDraft: vi.fn(() => 0),
    setSelectedModel: vi.fn(),
    openNewChat: vi.fn(),
    openProject: vi.fn(),
    openChat: vi.fn(),
    addProject: vi.fn(),
    sendMessage: vi.fn(),
    regenerateMessage: vi.fn(),
    cancelSend: vi.fn(),
    replaceChat: vi.fn(),
    latestGrounded: undefined,
    cancelGrounded: vi.fn(),
    // Issue #147 — attachment fields
    pendingAttachments: [],
    addPendingAttachment: vi.fn().mockResolvedValue({ ok: true }),
    removePendingAttachment: vi.fn(),
    clearPendingAttachments: vi.fn(),
    memoryEnabled: true,
    setMemoryEnabled: vi.fn(),
    memoryBudgetTokens: 1200,
    setMemoryBudgetTokens: vi.fn(),
    latestMemory: undefined,
    clearLatestMemory: vi.fn(),
    forgetMemoryAction: vi.fn(),
    lastSentDocuments: [],
    ...overrides,
  };
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly listeners = new Map<string, Set<EventListener>>();
  readonly close = vi.fn();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    const listeners = this.listeners.get(type) ?? new Set<EventListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, data: unknown): void {
    const event = new MessageEvent<string>(type, { data: JSON.stringify(data) });
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const ORIGINAL_EVENT_SOURCE = globalThis.EventSource;

function installFakeEventSource(): void {
  FakeEventSource.instances = [];
  Object.defineProperty(globalThis, "EventSource", {
    configurable: true,
    value: FakeEventSource,
  });
}

function restoreEventSource(): void {
  if (ORIGINAL_EVENT_SOURCE === undefined) {
    Reflect.deleteProperty(globalThis, "EventSource");
    return;
  }
  Object.defineProperty(globalThis, "EventSource", {
    configurable: true,
    value: ORIGINAL_EVENT_SOURCE,
  });
}

function workspaceWatchEventSources(): readonly FakeEventSource[] {
  return FakeEventSource.instances.filter((source) =>
    source.url.startsWith("/api/editor/workspace-watch/events"),
  );
}

afterEach(() => {
  resetSharedEventSourcesForTests();
  FakeEventSource.instances = [];
  restoreEventSource();
});

function renderWithSession(ui: ReactElement, session = makeSession()): ChatSessionApi {
  render(<ChatSessionProvider value={session}>{ui}</ChatSessionProvider>);
  return session;
}

// The caret is a pointer-only affordance and is aria-hidden since #2605, so it is deliberately
// absent from the accessibility tree and getByRole cannot reach it. Pointer-level tests address it
// through the DOM instead — which is exactly the distinction the fix draws.
function caretButton(folderName: string): HTMLButtonElement {
  const selector = `button.tr-caret-btn[aria-label="Expand folder: ${folderName}"]`;
  const caret = document.querySelector<HTMLButtonElement>(selector);
  if (caret === null) throw new Error(`No caret button rendered for folder "${folderName}".`);
  return caret;
}

describe("FilesWidget", () => {
  beforeEach(() => {
    resetFilesNavigationEvidenceForTests();
    vi.mocked(fetchGitStatus).mockResolvedValue({
      schemaVersion: "1",
      root: "/repo",
      state: "unavailable",
      available: false,
      reason: "not-a-repository",
      detached: false,
      clean: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictedCount: 0,
      changes: [],
      truncated: false,
      maxChanges: 500,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("loads the root tree and opens a text preview on file click", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo space",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "src",
          path: "src",
          kind: "directory",
          sizeBytes: undefined,
          modifiedAt: undefined,
        },
        {
          ...treeEntryBase,
          name: "package.json",
          path: "package.json",
          kind: "file",
          sizeBytes: 18,
          extension: "json",
        },
      ],
    });
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/repo space",
      path: "package.json",
      name: "package.json",
      sizeBytes: 18,
      modifiedAt: 1,
      extension: "json",
      mime: "application/json",
      symlink: false,
      kind: "text",
      content: '{"name":"keiko"}\n',
      truncated: false,
      maxBytes: 1_000_000,
    });

    const onActiveFileChange = vi.fn();
    render(<FilesWidget root="/repo space" onActiveFileChange={onActiveFileChange} />);

    expect(await screen.findByText("package.json")).toBeInTheDocument();
    expect(fetchFilesTree).toHaveBeenCalledWith("/repo space", "", expect.any(String));
    expect(onActiveFileChange).toHaveBeenCalledWith(null, "/repo space", null);

    // tree rows expose ARIA tree semantics (role=treeitem) since audit C143
    await userEvent.click(screen.getByRole("treeitem", { name: /package\.json/i }));

    await waitFor(() =>
      expect(fetchFilesPreview).toHaveBeenCalledWith(
        "/repo space",
        "package.json",
        expect.any(String),
        expect.any(AbortSignal),
      ),
    );
    expect(onActiveFileChange).toHaveBeenCalledWith("package.json", "/repo space");
    expect(await screen.findByText('"keiko"')).toBeInTheDocument();
  });

  it("ignores a stale tree response after the root changes", async () => {
    const rootA = deferred<Awaited<ReturnType<typeof fetchFilesTree>>>();
    const rootB = deferred<Awaited<ReturnType<typeof fetchFilesTree>>>();
    vi.mocked(fetchFilesTree).mockImplementation((root: string) => {
      if (root === "/repo-a") return rootA.promise;
      if (root === "/repo-b") return rootB.promise;
      return Promise.resolve({ root, path: "", truncated: false, entries: [] });
    });
    const onActiveFileChange = vi.fn();
    const view = render(<FilesWidget root="/repo-a" onActiveFileChange={onActiveFileChange} />);

    view.rerender(<FilesWidget root="/repo-b" onActiveFileChange={onActiveFileChange} />);

    await act(async () => {
      rootB.resolve({
        root: "/repo-b-real",
        path: "",
        truncated: false,
        entries: [{ ...treeEntryBase, name: "new.txt", path: "new.txt", kind: "file" }],
      });
      await rootB.promise;
    });
    expect(await screen.findByText("new.txt")).toBeInTheDocument();
    expect(onActiveFileChange).toHaveBeenCalledWith(null, "/repo-b-real", null);

    await act(async () => {
      rootA.resolve({
        root: "/repo-a-real",
        path: "",
        truncated: false,
        entries: [{ ...treeEntryBase, name: "old.txt", path: "old.txt", kind: "file" }],
      });
      await rootA.promise;
    });
    expect(screen.queryByText("old.txt")).not.toBeInTheDocument();
    expect(onActiveFileChange).not.toHaveBeenCalledWith(null, "/repo-a-real", null);
  });

  // FU-1220-34.1: a read asked for after a change must not be answered by a request sent before it.
  it("never shows an older root read to a later caller, so retired entries stay gone", async () => {
    const file = (name: string): Awaited<ReturnType<typeof fetchFilesTree>>["entries"][number] => ({
      ...treeEntryBase,
      name,
      path: name,
      kind: "file",
    });
    const listing = (name: string): Awaited<ReturnType<typeof fetchFilesTree>> => ({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [file(name)],
    });
    const held = deferred<Awaited<ReturnType<typeof fetchFilesTree>>>();
    vi.mocked(fetchFilesTree).mockResolvedValue(listing("current.txt"));
    vi.mocked(fetchFilesTree).mockResolvedValueOnce(listing("retired.txt"));
    vi.mocked(fetchFilesTree).mockImplementationOnce(() => held.promise);
    render(<FilesWidget root="/repo" />);
    await screen.findByText("retired.txt");
    const changed = (): void => {
      notifyWorkspaceFileMutated("/repo", { relativePath: "retired.txt" });
    };

    // Each change arrives in a turn of its own, as watch and window events do.
    await act(async () => changed());
    await act(async () => changed());
    await act(async () => {
      held.resolve(listing("retired.txt"));
      await held.promise;
    });

    expect(await screen.findByText("current.txt")).toBeInTheDocument();
    expect(screen.queryByText("retired.txt")).not.toBeInTheDocument();
  });

  it("reads Git status again after a running read when something changed meanwhile", async () => {
    const held = deferred<Awaited<ReturnType<typeof fetchGitStatus>>>();
    vi.mocked(fetchGitStatus).mockResolvedValue(availableGitStatus([], { branch: "feature/new" }));
    vi.mocked(fetchGitStatus).mockImplementationOnce(() => held.promise);
    vi.mocked(fetchFilesTree).mockResolvedValue({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [],
    });
    render(<FilesWidget root="/repo" />);
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(1));

    for (let turn = 0; turn < 2; turn += 1) {
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
    }
    expect(fetchGitStatus).toHaveBeenCalledTimes(1);
    await act(async () => {
      held.resolve(availableGitStatus([], { branch: "old-branch" }));
      await held.promise;
    });

    expect(await screen.findByText(/feature\/new/)).toBeInTheDocument();
    expect(fetchGitStatus).toHaveBeenCalledTimes(2);
  });

  it("shows each newer folder answer while further changes keep arriving", async () => {
    const listing = (name: string): Awaited<ReturnType<typeof fetchFilesTree>> => ({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [{ ...treeEntryBase, name, path: name, kind: "file" }],
    });
    const held = deferred<Awaited<ReturnType<typeof fetchFilesTree>>>();
    const last = deferred<Awaited<ReturnType<typeof fetchFilesTree>>>();
    vi.mocked(fetchFilesTree).mockReturnValue(last.promise);
    vi.mocked(fetchFilesTree).mockResolvedValueOnce(listing("first.txt"));
    vi.mocked(fetchFilesTree).mockImplementationOnce(() => held.promise);
    const view = render(<FilesWidget root="/repo" />);
    await screen.findByText("first.txt");
    const changed = (): void => {
      notifyWorkspaceFileMutated("/repo", { relativePath: "first.txt" });
    };

    await act(async () => changed());
    await act(async () => changed());
    await act(async () => {
      held.resolve(listing("second.txt"));
      await held.promise;
    });

    // The third read is still running: the second answer is newer than what was shown.
    expect(await screen.findByText("second.txt")).toBeInTheDocument();
    expect(fetchFilesTree).toHaveBeenCalledTimes(3);
    // No read stays shared with later tests.
    await act(async () => {
      last.resolve(listing("third.txt"));
      await last.promise;
    });
    view.unmount();
  });

  it("reads Git status for a waiting caller when the running read fails", async () => {
    const held = deferred<Awaited<ReturnType<typeof fetchGitStatus>>>();
    vi.mocked(fetchGitStatus).mockResolvedValue(availableGitStatus([], { branch: "feature/new" }));
    vi.mocked(fetchGitStatus).mockImplementationOnce(() => held.promise);
    vi.mocked(fetchFilesTree).mockResolvedValue({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [],
    });
    render(<FilesWidget root="/repo" />);
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(1));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    await act(async () => {
      held.reject(new Error("status failed"));
    });

    expect(await screen.findByText(/feature\/new/)).toBeInTheDocument();
    expect(fetchGitStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps the focus on the named Retry while a failed Git status is read again", async () => {
    mockDiffFiles();
    vi.mocked(fetchGitStatus)
      .mockResolvedValueOnce({
        ...availableGitStatus([]),
        available: false,
        state: "unavailable",
        reason: "git-error",
      })
      .mockImplementationOnce(() => new Promise(() => undefined));
    const view = render(<FilesWidget root="/retry-repo" />);
    const retry = await screen.findByRole("button", { name: "Retry: Check Git status" });

    await userEvent.click(retry);

    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-busy", "true");
    const failure = screen.getByText("Git could not read the status.").closest("output");
    expect(failure).toHaveAttribute("data-state", "error");
    expect(failure).toHaveRole("alert");
    expect(fetchGitStatus).toHaveBeenLastCalledWith(
      "/retry-repo",
      expect.objectContaining({ correlationId: expect.any(String) }),
    );
    view.unmount();
  });

  it("ends the Git status Retry with its own answer while a later read still runs", async () => {
    mockDiffFiles();
    const failed = {
      ...availableGitStatus([]),
      available: false,
      state: "unavailable" as const,
      reason: "git-error" as const,
    };
    const again = deferred<Awaited<ReturnType<typeof fetchGitStatus>>>();
    vi.mocked(fetchGitStatus)
      .mockResolvedValueOnce(failed)
      .mockImplementationOnce(() => again.promise)
      .mockImplementationOnce(() => new Promise(() => undefined));
    const view = render(<FilesWidget root="/retry-own-answer" />);
    const retry = await screen.findByRole("button", { name: "Retry: Check Git status" });
    await userEvent.click(retry);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    await act(async () => {
      again.resolve(failed);
    });

    expect(retry).not.toHaveAttribute("aria-busy", "true");
    expect(retry).not.toHaveAttribute("aria-disabled", "true");
    view.unmount();
  });

  it("records why a retried Git status is still unavailable", async () => {
    mockDiffFiles();
    const failed = {
      ...availableGitStatus([]),
      available: false,
      state: "unavailable" as const,
      reason: "timeout" as const,
    };
    vi.mocked(fetchGitStatus).mockResolvedValue(failed);
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    try {
      render(<FilesWidget root="/retry-reason" />);
      await userEvent.click(await screen.findByRole("button", { name: "Retry: Check Git status" }));
      await waitFor(() =>
        expect(writer).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            gitClientOperation: {
              operation: "status-read",
              outcome: "retry-failed",
              reason: "timeout",
            },
          }),
        ),
      );
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("shares identical startup tree and Git status reads across sibling Files windows", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue({
      schemaVersion: "1",
      root: "/repo",
      state: "unavailable",
      available: false,
      reason: "not-a-repository",
      detached: false,
      clean: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictedCount: 0,
      changes: [],
      truncated: false,
      maxChanges: 500,
    });
    vi.mocked(fetchFilesTree).mockResolvedValue({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "package.json",
          path: "package.json",
          kind: "file",
          sizeBytes: 18,
          extension: "json",
        },
      ],
    });

    render(
      <>
        <FilesWidget root="/repo" />
        <FilesWidget root="/repo" />
        <FilesWidget root="/repo" />
      </>,
    );

    expect(await screen.findAllByRole("treeitem", { name: /package\.json/i })).toHaveLength(3);
    expect(fetchFilesTree).toHaveBeenCalledTimes(1);
    expect(fetchFilesTree).toHaveBeenCalledWith("/repo", "", expect.any(String));
    expect(fetchGitStatus).toHaveBeenCalledTimes(1);
    expect(fetchGitStatus).toHaveBeenCalledWith("/repo", {
      includeIgnored: true,
      signal: expect.any(AbortSignal),
    });

    window.dispatchEvent(new Event("focus"));

    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
    expect(fetchGitStatus).toHaveBeenLastCalledWith("/repo", {
      includeIgnored: true,
      signal: expect.any(AbortSignal),
    });

    notifyWorkspaceFileMutated("/other-repo");
    expect(fetchGitStatus).toHaveBeenCalledTimes(2);
    notifyWorkspaceFileMutated("/repo");

    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(3));
    expect(fetchGitStatus).toHaveBeenLastCalledWith("/repo", {
      includeIgnored: true,
      signal: expect.any(AbortSignal),
    });
  });

  it("retries a timed-out Files status without treating the folder as unavailable", async () => {
    mockDiffFiles();
    vi.mocked(fetchGitStatus).mockResolvedValueOnce({
      ...availableGitStatus([]),
      available: false,
      state: "unavailable",
      reason: "timeout",
    });
    render(<FilesWidget root="/diff-repo" />);
    const notice = await screen.findByText("Git took too long, so Keiko stopped.");
    expect(notice).toHaveStyle({ whiteSpace: "normal", overflowWrap: "anywhere" });
    await userEvent.click(screen.getByRole("button", { name: /^Retry: / }));
    expect(await findDiffButton("first.ts")).toBeInTheDocument();
  });

  it.each(["timeout", "git-error"] as const)(
    "keeps the failed (%s) Git status in place during a focus refresh",
    async (reason) => {
      mockDiffFiles();
      let answer: (status: GitRepositoryStatusResponse) => void = () => undefined;
      vi.mocked(fetchGitStatus)
        .mockResolvedValueOnce({
          ...availableGitStatus([]),
          available: false,
          state: "unavailable",
          reason,
        })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answer = resolve;
            }),
        );
      render(<FilesWidget root="/diff-repo" />);
      const failed =
        reason === "timeout"
          ? "Git took too long, so Keiko stopped."
          : "Git could not read the status.";
      expect(await screen.findByText(failed)).toBeInTheDocument();

      window.dispatchEvent(new Event("focus"));

      await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
      expect(await screen.findByText(failed)).toBeInTheDocument();
      expect(screen.queryByText("Git status loading")).toBeNull();
      await act(async () => {
        answer(availableGitStatus([]));
        await Promise.resolve();
      });
      expect(await screen.findByText(/^Git main/u)).toBeInTheDocument();
    },
  );

  it("keeps the last good Git status visible while it is read again", async () => {
    mockDiffFiles();
    let answer: (status: GitRepositoryStatusResponse) => void = () => undefined;
    vi.mocked(fetchGitStatus)
      .mockResolvedValueOnce(availableGitStatus([]))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
    render(<FilesWidget root="/diff-repo" />);
    const summary = await screen.findByText(/^Git main/u);

    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));

    expect(summary).toBeInTheDocument();
    expect(screen.queryByText("Git status loading")).toBeNull();
    await act(async () => {
      answer(availableGitStatus([]));
      await Promise.resolve();
    });
  });

  it("gives up a Git status read the server never answers so the next refresh starts a fresh one (#4795)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const signals: AbortSignal[] = [];
      vi.mocked(fetchGitStatus).mockImplementation(
        (_root, options) =>
          new Promise((_resolve, reject) => {
            const signal = options?.signal;
            if (signal === undefined) return;
            signals.push(signal);
            signal.addEventListener("abort", () => {
              reject(signal.reason as Error);
            });
          }),
      );
      vi.mocked(fetchFilesTree).mockResolvedValue({
        root: "/repo",
        path: "",
        truncated: false,
        entries: [],
      });

      render(<FilesWidget root="/repo" />);
      await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(1));

      window.dispatchEvent(new Event("focus"));
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchGitStatus).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(75_000);
      });
      expect(signals[0]?.aborted).toBe(true);
      expect(screen.getByText("Git took too long, so Keiko stopped.")).toBeInTheDocument();

      // The refresh asked for while the read hung starts its own read as soon as that one is given up.
      await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
      expect(signals[1]?.aborted).toBe(false);
      // Settle the second read too, so no stalled request stays shared with later tests.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(75_000);
      });
      expect(signals[1]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a fresh Git status read after the deadline even when the stalled one ignores the abort (#4795)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      vi.mocked(fetchGitStatus).mockImplementationOnce(() => new Promise(() => undefined));
      vi.mocked(fetchGitStatus).mockResolvedValue({
        schemaVersion: "1",
        root: "/repo",
        state: "unavailable",
        available: false,
        reason: "not-a-repository",
        detached: false,
        clean: true,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
        changes: [],
        truncated: false,
        maxChanges: 500,
      });
      vi.mocked(fetchFilesTree).mockResolvedValue({
        root: "/repo",
        path: "",
        truncated: false,
        entries: [],
      });

      render(<FilesWidget root="/repo" />);
      await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(75_000);
      });

      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes every matching Git indicator while leaving unrelated repositories alone", async () => {
    let repositoryReads = 0;
    vi.mocked(fetchGitStatus).mockImplementation((root: string) => {
      if (root === "/repo") {
        repositoryReads += 1;
        return Promise.resolve(
          availableGitStatus([], {
            branch: repositoryReads === 1 ? "main" : "feature/fresh",
          }),
        );
      }
      return Promise.resolve(
        availableGitStatus([], {
          root,
          repositoryRoot: root,
          branch: "unrelated",
        }),
      );
    });
    vi.mocked(fetchFilesTree).mockImplementation((root: string, path = "") =>
      Promise.resolve({ root, path, truncated: false, entries: [] }),
    );

    render(
      <>
        <FilesWidget root="/repo" />
        <FilesWidget root="/repo" />
        <FilesWidget root="/other" />
      </>,
    );

    expect(await screen.findAllByText("Git main clean")).toHaveLength(2);
    expect(screen.getByText("Git unrelated clean")).toBeInTheDocument();
    expect(fetchGitStatus).toHaveBeenCalledTimes(2);

    act(() => notifyGitRepositoryStateInvalidated("/repo/project", "/repo"));

    expect(await screen.findAllByText("Git feature/fresh clean")).toHaveLength(2);
    expect(screen.getByText("Git unrelated clean")).toBeInTheDocument();
    expect(fetchGitStatus).toHaveBeenCalledTimes(3);
    expect(fetchGitStatus).toHaveBeenLastCalledWith("/repo", {
      includeIgnored: true,
      signal: expect.any(AbortSignal),
    });
  });

  it("refreshes only the watch event's parent directory while preserving explorer state", async () => {
    installFakeEventSource();
    vi.mocked(fetchFilesTree)
      .mockResolvedValueOnce({
        root: "/repo",
        path: "",
        truncated: false,
        entries: [
          {
            ...treeEntryBase,
            name: "src",
            path: "src",
            kind: "directory",
            sizeBytes: undefined,
            modifiedAt: undefined,
          },
        ],
      })
      .mockResolvedValueOnce({
        root: "/repo",
        path: "src",
        truncated: false,
        entries: [{ ...treeEntryBase, name: "app.ts", path: "src/app.ts", kind: "file" }],
      })
      .mockResolvedValueOnce({
        root: "/repo",
        path: "src",
        truncated: false,
        entries: [
          { ...treeEntryBase, name: "app.ts", path: "src/app.ts", kind: "file" },
          { ...treeEntryBase, name: "new.ts", path: "src/new.ts", kind: "file" },
        ],
      });

    render(<FilesWidget root="/repo" />);

    await screen.findByRole("treeitem", { name: /^src$/u });
    await userEvent.click(caretButton("src"));
    expect(await screen.findByRole("treeitem", { name: /app\.ts/i })).toBeInTheDocument();
    await waitFor(() => expect(workspaceWatchEventSources()).toHaveLength(1));

    act(() => {
      workspaceWatchEventSources()[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 10,
        kind: "changed",
        relativePath: "src/app.ts",
        metadataHash: "0123456789abcdef",
      });
    });

    expect(await screen.findByRole("treeitem", { name: /new\.ts/i })).toBeInTheDocument();
    expect(screen.getByRole("treeitem", { name: /src/i })).toHaveAttribute("aria-expanded", "true");
    expect(fetchFilesTree).not.toHaveBeenLastCalledWith("/repo", "", expect.any(String));
  });

  it("settles Git status after the root tree resolves to the same root", async () => {
    const gitStatus = deferred<Awaited<ReturnType<typeof fetchGitStatus>>>();
    vi.mocked(fetchGitStatus).mockReturnValue(gitStatus.promise);
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [],
    });

    render(<FilesWidget root="/repo" />);

    expect(await screen.findByText("Empty folder.")).toBeInTheDocument();
    expect(screen.getByText("Git status loading")).toBeInTheDocument();

    await act(async () => {
      gitStatus.resolve({
        schemaVersion: "1",
        root: "/repo",
        state: "unavailable",
        available: false,
        reason: "not-a-repository",
        detached: false,
        clean: true,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
        changes: [],
        truncated: false,
        maxChanges: 500,
      });
      await gitStatus.promise;
    });

    await waitFor(() => expect(screen.queryByText("Git status loading")).toBeNull());
    expect(screen.queryByText("Git unavailable")).toBeNull();
    expect(screen.queryByText("Git status loading")).toBeNull();
  });

  it("reads Git status from the visible nested folder after entering it", async () => {
    const parentRoot = "D:\\Softwareentwicklung\\Projekte";
    const nestedRoot = `${parentRoot}\\SpringAI Showcase`;
    vi.mocked(fetchGitStatus).mockImplementation((root: string) =>
      Promise.resolve(
        root === nestedRoot
          ? {
              schemaVersion: "1",
              root,
              repositoryRoot: root,
              state: "available",
              available: true,
              branch: "main",
              detached: false,
              clean: false,
              stagedCount: 0,
              unstagedCount: 1,
              untrackedCount: 0,
              conflictedCount: 0,
              changes: [
                {
                  path: "pom.xml",
                  indexStatus: " ",
                  worktreeStatus: "M",
                  staged: false,
                  unstaged: true,
                  untracked: false,
                  conflicted: false,
                },
              ],
              truncated: false,
              maxChanges: 500,
            }
          : {
              schemaVersion: "1",
              root,
              state: "unavailable",
              available: false,
              reason: "not-a-repository",
              detached: false,
              clean: true,
              stagedCount: 0,
              unstagedCount: 0,
              untrackedCount: 0,
              conflictedCount: 0,
              changes: [],
              truncated: false,
              maxChanges: 500,
            },
      ),
    );
    vi.mocked(fetchFilesTree).mockImplementation((root: string, path = "") =>
      Promise.resolve({
        root,
        path,
        truncated: false,
        entries:
          path === ""
            ? [
                {
                  ...treeEntryBase,
                  name: "SpringAI Showcase",
                  path: "SpringAI Showcase",
                  kind: "directory",
                  sizeBytes: undefined,
                  modifiedAt: undefined,
                },
              ]
            : [
                {
                  ...treeEntryBase,
                  name: "pom.xml",
                  path: "SpringAI Showcase/pom.xml",
                  kind: "file",
                  sizeBytes: 42,
                  extension: "xml",
                },
              ],
      }),
    );
    vi.mocked(fetchGitDiff).mockResolvedValueOnce({
      schemaVersion: "1",
      root: nestedRoot,
      repositoryRoot: nestedRoot,
      state: "available",
      available: true,
      path: "pom.xml",
      scope: "all",
      diff: "diff --git a/pom.xml b/pom.xml\n-old\n+new\n",
      truncated: false,
      maxBytes: 131072,
    });

    render(<FilesWidget root={parentRoot} />);

    await userEvent.click(await screen.findByRole("treeitem", { name: "SpringAI Showcase" }));

    expect(await screen.findByText(/Git main 1 changed file/i)).toBeInTheDocument();
    expect(fetchGitStatus).toHaveBeenCalledWith(nestedRoot, {
      includeIgnored: true,
      signal: expect.any(AbortSignal),
    });
    expect(screen.getByText("M")).toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: "View Git diff for SpringAI Showcase/pom.xml" }),
    );

    expect(fetchGitDiff).toHaveBeenCalledWith(
      { root: nestedRoot, path: "pom.xml" },
      { correlationId: expect.any(String), signal: expect.any(AbortSignal) },
    );
  });

  it("progressively reveals large folders instead of rendering every row at once", async () => {
    const entries = Array.from(
      { length: filesWidgetTestInternals.DIRECTORY_RENDER_BATCH_SIZE + 1 },
      (_, index) => ({
        ...treeEntryBase,
        name: `file-${String(index).padStart(3, "0")}.ts`,
        path: `file-${String(index).padStart(3, "0")}.ts`,
        kind: "file" as const,
        extension: "ts",
      }),
    );
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries,
    });

    const { container } = render(<FilesWidget root="/repo" />);

    expect(await screen.findByRole("treeitem", { name: /file-000\.ts/i })).toBeInTheDocument();
    expect(container.querySelectorAll('[role="treeitem"].tr-row')).toHaveLength(
      filesWidgetTestInternals.DIRECTORY_RENDER_BATCH_SIZE,
    );
    expect(container.querySelector('[data-path="file-200.ts"]')).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Show 1 more entries" }));

    expect(container.querySelectorAll('[role="treeitem"].tr-row')).toHaveLength(entries.length);
    expect(screen.getByRole("treeitem", { name: /file-200\.ts/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /show more entries/i })).toBeNull();
  });

  it("shows Git status badges and opens a bounded diff view", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue({
      schemaVersion: "1",
      root: "/repo space",
      repositoryRoot: "/repo space",
      state: "available",
      available: true,
      branch: "main",
      detached: false,
      clean: false,
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      conflictedCount: 0,
      changes: [
        {
          path: "package.json",
          indexStatus: " ",
          worktreeStatus: "M",
          staged: false,
          unstaged: true,
          untracked: false,
          conflicted: false,
        },
      ],
      truncated: false,
      maxChanges: 500,
    });
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo space",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "package.json",
          path: "package.json",
          kind: "file",
          sizeBytes: 18,
          extension: "json",
        },
      ],
    });
    vi.mocked(fetchGitDiff).mockResolvedValueOnce({
      schemaVersion: "1",
      root: "/repo space",
      repositoryRoot: "/repo space",
      state: "available",
      available: true,
      path: "package.json",
      scope: "all",
      diff: "diff --git a/package.json b/package.json\n-old\n+new\n",
      truncated: false,
      maxBytes: 131072,
    });

    const onOpenGitDelivery = vi.fn();
    const onOpenFile = vi.fn();
    render(
      <FilesWidget
        root="/repo space"
        openFilesDirectly
        onOpenFile={onOpenFile}
        onOpenGitDelivery={onOpenGitDelivery}
      />,
    );

    expect(await screen.findByText(/Git main 1 changed file/i)).toBeInTheDocument();
    expect(screen.getByText("M")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open Git" }));
    expect(onOpenGitDelivery).toHaveBeenCalledWith("/repo space");

    const diffButton = screen.getByRole("button", {
      name: "View Git diff for package.json",
    });
    const fileItem = screen.getByRole("treeitem", {
      name: "package.json M 18 B Git modified: package.json",
    });
    expect(diffButton.closest('[role="treeitem"]')).toBe(fileItem);
    expect(fileItem).toHaveAttribute("tabindex", "0");
    fileItem.focus();
    await userEvent.keyboard("{Enter}");
    expect(onOpenFile).toHaveBeenCalledWith("/repo space", "package.json");

    fileItem.focus();
    await userEvent.keyboard(" ");
    expect(onOpenFile).toHaveBeenCalledTimes(2);

    diffButton.focus();
    expect(diffButton).toHaveFocus();
    fireEvent.keyDown(diffButton, { key: "ArrowDown" });
    fireEvent.keyDown(diffButton, { key: "F2" });
    fireEvent.keyDown(diffButton, { key: "Delete" });
    expect(diffButton).toHaveFocus();
    expect(screen.queryByLabelText("Rename package.json")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Delete file?" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");

    expect(fetchGitDiff).toHaveBeenCalledWith(
      { root: "/repo space", path: "package.json" },
      { correlationId: expect.any(String), signal: expect.any(AbortSignal) },
    );
    expect(onOpenFile).toHaveBeenCalledTimes(2);
    const diffRegion = await screen.findByRole("region", { name: "Git diff: package.json" });
    expect(diffRegion).toHaveTextContent("+new");
    // Issue #2710 — same selectable-text contract as the file preview region:
    // the interaction guards must see this as an embedded text surface.
    expect(diffRegion).toHaveAttribute("data-text-selectable", "true");
    expect(diffRegion).toHaveClass(selectableTextClass("cmp-selectable-text"));
  });

  it("prefers the surviving diff trigger when its original row still has a diff", async () => {
    mockDiffFiles();
    vi.mocked(fetchGitDiff).mockResolvedValueOnce(diffResponse("first.ts", "+new"));
    render(<FilesWidget root="/diff-repo" watchActive={false} />);
    const trigger = await findDiffButton("first.ts");
    await userEvent.click(trigger);
    const viewer = screen.getByTestId("files-diff-viewer");
    await waitFor(() => expect(viewer.contains(document.activeElement)).toBe(true));

    await userEvent.keyboard("{Escape}");

    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("keeps the Files Git diff header focused before the initial viewer frame", async () => {
    mockDiffFiles();
    vi.mocked(fetchGitDiff).mockResolvedValueOnce(diffResponse("first.ts", "+new"));
    const view = render(<FilesWidget root="/diff-repo" watchActive={false} />);
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      const opener = await findDiffButton("first.ts");
      await userEvent.click(opener);
      const viewer = within(screen.getByRole("dialog", { name: "first.ts" }));
      expect(await viewer.findByRole("region", { name: "Git diff: first.ts" })).toHaveTextContent(
        "+new",
      );

      const close = viewer.getByRole("button", { name: "Close diff" });
      await userEvent.tab();
      expect(close).toHaveFocus();
      act(() => vi.advanceTimersToNextFrame());
      expect(close).toHaveFocus();

      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("dialog", { name: "first.ts" })).toBeNull();
      act(() => vi.advanceTimersToNextFrame());
      expect(opener).toHaveFocus();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("returns focus to the current file row when its diff button disappears", async () => {
    mockDiffFiles();
    vi.mocked(fetchGitDiff).mockResolvedValueOnce(diffResponse("first.ts", "+new"));
    render(<FilesWidget root="/diff-repo" watchActive={false} />);
    const trigger = await findDiffButton("first.ts");
    await userEvent.click(trigger);
    const viewer = screen.getByTestId("files-diff-viewer");
    await waitFor(() => expect(viewer.contains(document.activeElement)).toBe(true));

    vi.mocked(fetchGitStatus).mockResolvedValue(
      availableGitStatus([], { root: "/diff-repo", repositoryRoot: "/diff-repo" }),
    );
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(trigger).not.toBeInTheDocument());

    const backdrop = viewer.parentElement;
    if (backdrop === null) throw new TypeError("The Files diff viewer has no backdrop");
    fireEvent.click(backdrop);
    await waitFor(() => expect(screen.getByRole("treeitem", { name: /first\.ts/u })).toHaveFocus());
  });

  it.each(["tree", "existing focus"] as const)(
    "restores a removed preview row to the %s",
    async (destination) => {
      const { viewer, other } = await openPreviewAndRemoveItsRow();
      if (destination === "existing focus") {
        other.focus();
        fireEvent.keyDown(document, { key: "Escape" });
      } else {
        await userEvent.click(within(viewer).getByRole("button", { name: "Close preview" }));
      }
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      expect(
        destination === "tree" ? screen.getByRole("tree", { name: "Files" }) : other,
      ).toHaveFocus();
      expect(viewer).not.toBeInTheDocument();
    },
  );

  it("returns focus to the Files tree when a new canonical root still has the same path", async () => {
    installFakeEventSource();
    mockFirstFilePreview();
    const onActiveFileChange = vi.fn();
    render(<FilesWidget root="/diff-repo" onActiveFileChange={onActiveFileChange} />);
    const tree = screen.getByRole("tree", { name: "Files" });
    await userEvent.click(await screen.findByRole("treeitem", { name: /first\.ts/u }));
    const viewer = await screen.findByRole("dialog", { name: "first.ts" });
    await waitFor(() => expect(viewer.contains(document.activeElement)).toBe(true));
    await waitFor(() => expect(workspaceWatchEventSources()).toHaveLength(1));

    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/new-diff-repo",
      path: "",
      truncated: false,
      entries: [{ ...treeEntryBase, name: "first.ts", path: "first.ts", kind: "file" }],
    });
    act(() => {
      workspaceWatchEventSources()[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 10,
        kind: "changed",
        relativePath: "first.ts",
        metadataHash: "0123456789abcdef",
      });
    });

    await waitFor(() =>
      expect(onActiveFileChange).toHaveBeenLastCalledWith(null, "/new-diff-repo", null),
    );
    expect(viewer).not.toBeInTheDocument();
    expect(screen.getByRole("treeitem", { name: /first\.ts/u })).toBeInTheDocument();
    await waitFor(() => expect(tree).toHaveFocus());
  });

  it("keeps a dismissed Files diff closed after a successful response", async () => {
    mockDiffFiles();
    const pending = deferred<DiffResponse>();
    vi.mocked(fetchGitDiff).mockReturnValueOnce(pending.promise);
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    try {
      render(<FilesWidget root="/diff-repo" />);
      await userEvent.click(await findDiffButton("first.ts"));
      expect(screen.getByTestId("files-diff-viewer")).toBeInTheDocument();

      const request = vi.mocked(fetchGitDiff).mock.calls.at(-1)?.[1];
      expect(request?.correlationId).toEqual(expect.any(String));

      await userEvent.keyboard("{Escape}");
      expect(request?.signal?.aborted).toBe(true);
      expect(screen.queryByTestId("files-diff-viewer")).not.toBeInTheDocument();
      await act(async () => pending.resolve(diffResponse("first.ts", "+late body")));

      expect(screen.queryByTestId("files-diff-viewer")).not.toBeInTheDocument();
      expect(writer).toHaveBeenCalledWith(
        "Keiko Files scope ownership decision.",
        expect.objectContaining({
          correlationId: request?.correlationId,
          filesScopeDecision: { decision: "request-superseded" },
        }),
      );
      expect(JSON.stringify(writer.mock.calls)).not.toContain("late body");
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("keeps a dismissed Files diff closed after a failed response", async () => {
    mockDiffFiles();
    const pending = deferred<DiffResponse>();
    vi.mocked(fetchGitDiff).mockReturnValueOnce(pending.promise);
    render(<FilesWidget root="/diff-repo" />);
    await userEvent.click(await findDiffButton("first.ts"));

    const viewer = screen.getByTestId("files-diff-viewer");
    await userEvent.click(within(viewer).getByRole("button", { name: "Close diff" }));
    await act(async () => pending.reject(new Error("late failure")));

    expect(screen.queryByTestId("files-diff-viewer")).not.toBeInTheDocument();
    expect(screen.queryByText("late failure")).not.toBeInTheDocument();
  });

  it("keeps a Files diff closed after backdrop dismissal", async () => {
    mockDiffFiles();
    const pending = deferred<DiffResponse>();
    vi.mocked(fetchGitDiff).mockReturnValueOnce(pending.promise);
    render(<FilesWidget root="/diff-repo" />);
    await userEvent.click(await findDiffButton("first.ts"));

    const backdrop = screen.getByTestId("files-diff-viewer").parentElement;
    if (backdrop === null) throw new TypeError("The Files diff viewer has no backdrop");
    fireEvent.click(backdrop);
    await act(async () => pending.resolve(diffResponse("first.ts", "+late body")));

    expect(screen.queryByTestId("files-diff-viewer")).not.toBeInTheDocument();
  });

  it("keeps a diff from the previous Files root out of the new root", async () => {
    mockDiffFiles();
    const pending = deferred<DiffResponse>();
    vi.mocked(fetchGitDiff).mockReturnValueOnce(pending.promise);
    const { rerender } = render(<FilesWidget root="/diff-repo" />);
    await userEvent.click(await findDiffButton("first.ts"));

    rerender(<FilesWidget root="/next-diff-repo" />);
    await waitFor(() =>
      expect(fetchFilesTree).toHaveBeenCalledWith("/next-diff-repo", "", expect.any(String)),
    );
    await act(async () => pending.resolve(diffResponse("first.ts", "+previous root")));

    expect(screen.queryByTestId("files-diff-viewer")).not.toBeInTheDocument();
  });

  it("releases a pending Files diff when its widget unmounts", async () => {
    mockDiffFiles();
    const pending = deferred<DiffResponse>();
    vi.mocked(fetchGitDiff).mockReturnValueOnce(pending.promise);
    const { unmount } = render(<FilesWidget root="/diff-repo" />);
    await userEvent.click(await findDiffButton("first.ts"));

    const signal = vi.mocked(fetchGitDiff).mock.calls.at(-1)?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve(diffResponse("first.ts", "+late body")));

    expect(screen.queryByTestId("files-diff-viewer")).not.toBeInTheDocument();
  });

  it("retries a timed-out Files diff against the same selection", async () => {
    mockDiffFiles();
    const again = deferred<Awaited<ReturnType<typeof fetchGitDiff>>>();
    vi.mocked(fetchGitDiff)
      .mockRejectedValueOnce(new ApiError("GIT_READ_TIMEOUT", "server detail", 504))
      .mockImplementationOnce(() => again.promise);
    render(<FilesWidget root="/diff-repo" />);
    await userEvent.click(await findDiffButton("first.ts"));
    expect(await screen.findByText("Git took too long, so Keiko stopped.")).toHaveRole("status");
    const retry = within(screen.getByTestId("files-diff-viewer")).getByRole("button", {
      name: /^Retry: /,
    });
    await userEvent.click(retry);
    // The failure and its button stay, with the focus, while the diff is read again.
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("Loading Git diff…")).toBeNull();
    await act(async () => {
      again.resolve(diffResponse("first.ts", "+recovered"));
    });
    expect(await screen.findByText("+recovered")).toBeInTheDocument();
    expect(vi.mocked(fetchGitDiff).mock.calls.at(-1)?.[0]).toEqual({
      root: "/diff-repo",
      path: "first.ts",
    });
  });

  it("calls a diff the server reports as timed out a timeout", async () => {
    mockDiffFiles();
    vi.mocked(fetchGitDiff).mockResolvedValueOnce({
      ...diffResponse("first.ts", ""),
      available: false,
      state: "unavailable",
      reason: "timeout",
    });
    render(<FilesWidget root="/diff-repo" />);
    await userEvent.click(await findDiffButton("first.ts"));
    expect(await screen.findByText("Git took too long, so Keiko stopped.")).toHaveRole("status");
  });

  it("reports a Git process failure in the file diff as an error with Retry", async () => {
    mockDiffFiles();
    vi.mocked(fetchGitDiff)
      .mockResolvedValueOnce({
        ...diffResponse("first.ts", ""),
        available: false,
        state: "unavailable",
        reason: "git-error",
      })
      .mockResolvedValueOnce(diffResponse("first.ts", "+recovered"));
    render(<FilesWidget root="/diff-repo" />);
    await userEvent.click(await findDiffButton("first.ts"));
    const viewer = within(screen.getByTestId("files-diff-viewer"));
    expect(await viewer.findByRole("alert")).toHaveTextContent("Git could not read the changes.");
    await userEvent.click(viewer.getByRole("button", { name: /^Retry: / }));
    expect(await viewer.findByText("+recovered")).toBeInTheDocument();
    expect(viewer.queryByRole("alert")).toBeNull();
  });

  it("names an unavailable or failed Files diff instead of showing an empty one", async () => {
    mockDiffFiles();
    vi.mocked(fetchGitDiff)
      .mockResolvedValueOnce({
        ...diffResponse("first.ts", ""),
        available: false,
        state: "unsafe",
        reason: "unsafe-repository",
      })
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce(diffResponse("first.ts", "+recovered"));
    render(<FilesWidget root="/diff-repo" />);
    await userEvent.click(await findDiffButton("first.ts"));
    const viewer = within(screen.getByTestId("files-diff-viewer"));
    expect(await viewer.findByText("The Git diff could not be loaded.")).toHaveRole("status");
    expect(viewer.queryByText("No diff available.")).not.toBeInTheDocument();

    await userEvent.click(viewer.getByRole("button", { name: /^Retry: / }));
    expect(await viewer.findByRole("alert")).toHaveTextContent("Connection lost");
    expect(viewer.queryByText("The Git diff could not be loaded.")).not.toBeInTheDocument();

    await userEvent.click(viewer.getByRole("button", { name: /^Retry: / }));
    expect(await viewer.findByText("+recovered")).toBeInTheDocument();
  });

  it("keeps a late Files diff response from replacing the newer diff", async () => {
    mockDiffFiles();
    const pending = deferred<DiffResponse>();
    vi.mocked(fetchGitDiff)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(diffResponse("second.ts", "+newest diff"));
    render(<FilesWidget root="/diff-repo" />);
    const first = await findDiffButton("first.ts");
    const second = await findDiffButton("second.ts");
    fireEvent.click(first);
    fireEvent.click(second);
    expect(await screen.findByText("+newest diff")).toBeInTheDocument();

    await act(async () => pending.resolve(diffResponse("first.ts", "+previous diff")));

    expect(screen.getByText("+newest diff")).toBeInTheDocument();
    expect(screen.queryByText("+previous diff")).not.toBeInTheDocument();
  });

  it("lets a selected preview replace an in-flight Files diff", async () => {
    mockDiffFiles();
    const pending = deferred<DiffResponse>();
    vi.mocked(fetchGitDiff).mockReturnValueOnce(pending.promise);
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/diff-repo",
      path: "second.ts",
      name: "second.ts",
      sizeBytes: 12,
      modifiedAt: 1,
      extension: "ts",
      mime: "text/plain",
      symlink: false,
      kind: "text",
      content: "preview body",
      truncated: false,
      maxBytes: 1000,
    });
    render(<FilesWidget root="/diff-repo" />);
    const first = await findDiffButton("first.ts");
    const next = screen.getByRole("treeitem", { name: /^second[.]ts /u });
    fireEvent.click(first);
    fireEvent.click(next);
    await act(async () => pending.resolve(diffResponse("first.ts", "+obsolete diff")));

    const preview = await screen.findByRole("dialog", { name: "second.ts" });
    expect(preview).toHaveTextContent("preview body");
    expect(screen.queryByTestId("files-diff-viewer")).not.toBeInTheDocument();
  });

  it("lets a direct Editor file open replace an in-flight Files diff", async () => {
    mockDiffFiles();
    const pending = deferred<DiffResponse>();
    vi.mocked(fetchGitDiff).mockReturnValueOnce(pending.promise);
    const onOpenFile = vi.fn();
    render(<FilesWidget root="/diff-repo" openFilesDirectly onOpenFile={onOpenFile} />);
    const first = await findDiffButton("first.ts");
    const next = screen.getByRole("treeitem", { name: /^second[.]ts /u });
    fireEvent.click(first);
    fireEvent.click(next);
    await act(async () => pending.resolve(diffResponse("first.ts", "+obsolete diff")));

    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("/diff-repo", "second.ts");
    expect(screen.queryByTestId("files-diff-viewer")).not.toBeInTheDocument();
  });

  it("renders complete file badges and collapsed descendant folder aggregates", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue(
      availableGitStatus([
        gitChange("modified.ts", "M"),
        gitChange("added.ts", " ", { indexStatus: "A", staged: true, unstaged: false }),
        gitChange("untracked.ts", "?"),
        gitChange("renamed.ts", " ", {
          oldPath: "old-name.ts",
          indexStatus: "R",
          staged: true,
          unstaged: false,
        }),
        gitChange("conflicted.ts", "U", { conflicted: true }),
        gitChange("src/deep.ts", "M"),
        gitChange("removed/gone.ts", "D"),
      ]),
    );
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "src",
          path: "src",
          kind: "directory",
          sizeBytes: undefined,
          modifiedAt: undefined,
        },
        {
          ...treeEntryBase,
          name: "removed",
          path: "removed",
          kind: "directory",
          sizeBytes: undefined,
          modifiedAt: undefined,
        },
        { ...treeEntryBase, name: "modified.ts", path: "modified.ts", kind: "file" },
        { ...treeEntryBase, name: "added.ts", path: "added.ts", kind: "file" },
        { ...treeEntryBase, name: "untracked.ts", path: "untracked.ts", kind: "file" },
        { ...treeEntryBase, name: "renamed.ts", path: "renamed.ts", kind: "file" },
        { ...treeEntryBase, name: "conflicted.ts", path: "conflicted.ts", kind: "file" },
      ],
    });

    render(<FilesWidget root="/repo" />);

    expect(await screen.findByTitle("Git modified: modified.ts")).toHaveTextContent("M");
    expect(screen.getByTitle("Git added: added.ts")).toHaveTextContent("A");
    expect(screen.getByTitle("Git untracked: untracked.ts")).toHaveTextContent("?");
    expect(screen.getByTitle("Git renamed: renamed.ts")).toHaveTextContent("R");
    const conflict = screen.getByTitle("Git conflict: conflicted.ts");
    expect(conflict).toHaveTextContent("U");
    expect(conflict).toHaveAttribute("data-git-state", "conflicted");
    expect(screen.getByTitle("Folder contains 1 Git changes")).toHaveTextContent("Δ");
    expect(
      screen.getByTitle("Folder contains 1 Git changes, including deleted files"),
    ).toHaveTextContent("Δ");
    expect(screen.getByText("src").closest("button")).toHaveAttribute("aria-expanded", "false");
    expect(fetchGitStatus).toHaveBeenCalledTimes(1);
  });

  it("dims ignored files semantically without removing their interaction", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue(
      availableGitStatus([gitChange("ignored.pdf", "!")]),
    );
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "ignored.pdf",
          path: "ignored.pdf",
          kind: "file",
          extension: "pdf",
        },
      ],
    });
    const onOpenFile = vi.fn();

    render(<FilesWidget root="/repo" openFilesDirectly onOpenFile={onOpenFile} />);

    const row = await screen.findByRole("treeitem", { name: /^ignored\.pdf .*Ignored by Git/u });
    expect(row).toHaveAttribute("data-git-ignored", "true");
    expect(row.querySelector("[data-file-type] use")?.getAttribute("class")).toMatch(/slate/u);
    expect(screen.queryByTitle(/Git changed: ignored\.pdf/iu)).toBeNull();
    await userEvent.click(row);
    expect(onOpenFile).toHaveBeenCalledWith("/repo", "ignored.pdf");
  });

  // Audit F-12 — the widget requests includeIgnored so it can dim ignored rows, but the header
  // count must agree with `git status` (and the Git window): ignored entries are not changes.
  it("excludes ignored entries from the header changed-file count", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue(
      availableGitStatus([
        gitChange("modified.ts", "M"),
        gitChange("untracked.ts", "?"),
        gitChange("dist/bundle.js", "!", { indexStatus: "!" }),
        gitChange("node_modules/dep/index.js", "!", { indexStatus: "!" }),
        gitChange("build.log", "!", { indexStatus: "!" }),
      ]),
    );
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [{ ...treeEntryBase, name: "modified.ts", path: "modified.ts", kind: "file" }],
    });

    render(<FilesWidget root="/repo" />);

    expect(await screen.findByText("Git main 2 changed files")).toBeInTheDocument();
  });

  it("uses the singular changed-file wording when ignored entries hide a lone change", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue(
      availableGitStatus([
        gitChange("modified.ts", "M"),
        gitChange("dist/bundle.js", "!", { indexStatus: "!" }),
        gitChange("build.log", "!", { indexStatus: "!" }),
      ]),
    );
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [{ ...treeEntryBase, name: "modified.ts", path: "modified.ts", kind: "file" }],
    });

    render(<FilesWidget root="/repo" />);

    expect(await screen.findByText("Git main 1 changed file")).toBeInTheDocument();
  });

  it("reports a clean worktree when filtering removes every reported change", async () => {
    // Boundary: a not-clean response whose only entries are ignored. The server excludes ignored
    // entries from `clean`, so this shape is defensive — the header must not read "0 changed
    // files", and it must agree with a tree that shows no changed file.
    vi.mocked(fetchGitStatus).mockResolvedValue(
      availableGitStatus(
        [
          gitChange("dist/bundle.js", "!", { indexStatus: "!" }),
          gitChange("build.log", "!", { indexStatus: "!" }),
        ],
        { clean: false },
      ),
    );
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [{ ...treeEntryBase, name: "ordinary.ts", path: "ordinary.ts", kind: "file" }],
    });

    render(<FilesWidget root="/repo" />);

    expect(await screen.findByText("Git main clean")).toBeInTheDocument();
    expect(screen.queryByText(/0 changed files/iu)).not.toBeInTheDocument();
  });

  it("leaves ordinary rows undecorated when ignored entries are not requested by the response", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue(availableGitStatus([]));
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [{ ...treeEntryBase, name: "ordinary.ts", path: "ordinary.ts", kind: "file" }],
    });

    render(<FilesWidget root="/repo" />);

    const row = await screen.findByRole("treeitem", { name: /ordinary\.ts/iu });
    expect(row).not.toHaveAttribute("aria-label");
    expect(row).not.toHaveAttribute("data-git-ignored");
    expect(row).not.toHaveStyle({ opacity: "0.55" });
  });

  it("renders an honest incomplete affordance for truncated Git status", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue(
      availableGitStatus([gitChange("visible.ts", "M")], {
        truncated: true,
        maxChanges: 500,
      }),
    );
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [{ ...treeEntryBase, name: "visible.ts", path: "visible.ts", kind: "file" }],
    });

    render(<FilesWidget root="/repo" />);

    expect(
      await screen.findByText("Git decorations incomplete: showing only the first 500 changes."),
    ).toBeInTheDocument();
  });

  it("opens the previewed file in the editor on demand", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo space",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "package.json",
          path: "package.json",
          kind: "file",
          sizeBytes: 18,
          extension: "json",
        },
      ],
    });
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/repo space",
      path: "package.json",
      name: "package.json",
      sizeBytes: 18,
      modifiedAt: 1,
      extension: "json",
      mime: "application/json",
      symlink: false,
      kind: "text",
      content: '{"name":"keiko"}\n',
      truncated: false,
      maxBytes: 1_000_000,
    });

    const onOpenFile = vi
      .fn()
      .mockReturnValueOnce({ ok: false, message: "private refusal details" })
      .mockReturnValueOnce({ ok: true, windowId: "editor-1" });
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    const view = render(<FilesWidget root="/repo space" onOpenFile={onOpenFile} />);
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      await userEvent.click(await screen.findByRole("treeitem", { name: /package\.json/i }));
      await screen.findByText('"keiko"');
      const viewer = screen.getByRole("dialog", { name: "package.json" });
      const openAction = within(viewer).getByRole("button", { name: "Open in editor" });
      const region = within(viewer).getByRole("region", { name: "File preview: package.json" });
      region.scrollTop = 90;

      await userEvent.click(openAction);

      expect(onOpenFile).toHaveBeenCalledWith("/repo space", "package.json");
      expect(viewer).toBeInTheDocument();
      expect(openAction).toHaveFocus();
      act(() => vi.advanceTimersToNextFrame());
      expect(openAction).toHaveFocus();
      expect(region.scrollTop).toBe(90);
      expect(within(viewer).getByRole("alert")).toHaveTextContent(
        "The Editor could not open this file.",
      );
      expect(writer).toHaveBeenCalledWith(
        "Files preview Editor handoff refused.",
        expect.objectContaining({ correlationId: expect.any(String), errorKind: "unavailable" }),
      );
      expect(JSON.stringify(writer.mock.calls)).not.toContain("private refusal details");

      await userEvent.click(openAction);

      expect(onOpenFile).toHaveBeenCalledTimes(2);
      expect(viewer).not.toBeInTheDocument();
    } finally {
      view.unmount();
      vi.useRealTimers();
      resetClientDiagnosticWriter();
    }
  });

  it("opens a file directly when embedded in the editor workspace", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo space",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "package.json",
          path: "package.json",
          kind: "file",
          sizeBytes: 18,
          extension: "json",
        },
      ],
    });
    const onOpenFile = vi.fn();

    render(
      <FilesWidget
        root="/repo space"
        openFilesDirectly
        activeFilePath=""
        onOpenFile={onOpenFile}
      />,
    );

    await userEvent.click(await screen.findByRole("treeitem", { name: /package\.json/i }));

    expect(fetchFilesPreview).not.toHaveBeenCalled();
    expect(onOpenFile).toHaveBeenCalledWith("/repo space", "package.json");
    expect(screen.queryByText('"keiko"')).toBeNull();
  });

  it("does not offer editor launch for unsupported previews", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo space",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "archive.bin",
          path: "archive.bin",
          kind: "file",
          sizeBytes: 6,
          extension: "bin",
        },
      ],
    });
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/repo space",
      path: "archive.bin",
      name: "archive.bin",
      sizeBytes: 6,
      modifiedAt: 1,
      extension: "bin",
      mime: "application/octet-stream",
      symlink: false,
      kind: "binary",
      reason: "unsupported",
    });

    const onOpenFile = vi.fn();
    render(<FilesWidget root="/repo space" onOpenFile={onOpenFile} />);

    await userEvent.click(await screen.findByRole("treeitem", { name: /archive\.bin/i }));
    await screen.findByText(/as UTF-8 text/u);

    expect(screen.queryByRole("button", { name: "Open in editor" })).toBeNull();
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("does not render direct repository scope buttons from the Files window", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/resolved-repo",
      path: "",
      truncated: false,
      entries: [],
    });
    const session = renderWithSession(<FilesWidget root="/configured-repo" />);

    await screen.findByText("Empty folder.");

    expect(screen.queryByRole("button", { name: "Connect repository" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update connected scope" })).toBeNull();
    expect(updateChatConnectedScopes).not.toHaveBeenCalled();
    expect(session.replaceChat).not.toHaveBeenCalled();
  });

  it("enters a readable folder from the folder name and reports it as the visible scope", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/resolved-repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "src",
          path: "src",
          kind: "directory",
          sizeBytes: undefined,
          modifiedAt: undefined,
        },
        { ...treeEntryBase, name: "package.json", path: "package.json", kind: "file" },
      ],
    });
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/resolved-repo",
      path: "src",
      truncated: false,
      entries: [{ ...treeEntryBase, name: "inside.ts", path: "src/inside.ts", kind: "file" }],
    });
    const onActiveFileChange = vi.fn();
    const session = renderWithSession(
      <FilesWidget
        root="/configured-repo"
        onRootChange={() => undefined}
        onActiveFileChange={onActiveFileChange}
      />,
    );

    const srcRow = await screen.findByRole("treeitem", { name: /^src$/i });
    expect(screen.queryByRole("button", { name: "Connect folder: src" })).toBeNull();
    await userEvent.click(srcRow);

    await waitFor(() => {
      expect(fetchFilesTree).toHaveBeenCalledWith("/configured-repo", "src", expect.any(String));
    });
    expect(await screen.findByRole("treeitem", { name: /inside\.ts/i })).toBeInTheDocument();
    expect(screen.queryByRole("treeitem", { name: /package\.json/i })).toBeNull();
    expect(screen.getByLabelText("Folder path — open any folder on this machine")).toHaveValue(
      "/resolved-repo/src",
    );
    expect(onActiveFileChange).toHaveBeenCalledWith(null, "/resolved-repo", "src");
    expect(updateChatConnectedScopes).not.toHaveBeenCalled();
    expect(session.replaceChat).not.toHaveBeenCalled();
  });

  it("loads its persisted folder without announcing a root scope during hydration", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValue({
      root: "/configured-repo",
      path: "docs",
      truncated: false,
      entries: [{ ...treeEntryBase, name: "guide.ts", path: "docs/guide.ts", kind: "file" }],
    });
    const changed = vi.fn();
    render(
      <FilesWidget
        root="/configured-repo"
        initialDirectoryPath="docs"
        onActiveFileChange={changed}
      />,
    );
    expect(await screen.findByRole("treeitem", { name: /guide.ts/i })).toBeInTheDocument();
    expect(fetchFilesTree).toHaveBeenCalledWith("/configured-repo", "docs", expect.any(String));
    expect(changed).toHaveBeenCalledWith(null, "/configured-repo", "docs");
    expect(changed).not.toHaveBeenCalledWith(null, "/configured-repo", null);
    expect(changed).not.toHaveBeenCalledWith(null, null, null);
  });

  it("joins product tree-read evidence and contextual transport reports to the request", async () => {
    const writer = vi.fn();
    const report = vi
      .spyOn(supportReportApi, "createSupportReport")
      .mockRejectedValue(new Error("fixture report refusal"));
    vi.mocked(fetchFilesTree).mockRejectedValueOnce(new TypeError("private customer body"));
    setClientDiagnosticWriter(writer);
    try {
      render(<FilesWidget root="/repo" />);
      await screen.findByText("Unable to read this folder.");
      const correlationId = vi.mocked(fetchFilesTree).mock.calls[0]?.[2];
      expect(correlationId).toEqual(expect.any(String));
      expect(writer.mock.calls[0]?.[1]).toMatchObject({
        correlationId,
        stageReport: { stage: "files directory load", phase: "started" },
      });
      expect(writer.mock.calls[1]?.[1]).toMatchObject({
        correlationId,
        errorEvidence: { errorClass: "TypeError" },
      });
      expect(writer.mock.calls[2]?.[1]).toMatchObject({
        correlationId,
        stageReport: { stage: "files directory load", phase: "settled" },
      });
      await userEvent.click(screen.getByRole("button", { name: "Create error report" }));
      await waitFor(() =>
        expect(report).toHaveBeenCalledWith(correlationId, expect.any(AbortSignal)),
      );
      expect(JSON.stringify(writer.mock.calls)).not.toContain("private customer body");
    } finally {
      resetClientDiagnosticWriter();
      report.mockRestore();
    }
  });

  it.each(["directory", "project"] as const)(
    "refreshes expanded folders after a snapshot gap in the %s view without repeating on navigation",
    async (presentation) => {
      installFakeEventSource();
      let fresh = false;
      vi.mocked(fetchFilesTree).mockImplementation(async (_root, path = "") => ({
        root: "/repo",
        path,
        truncated: false,
        entries:
          path === ""
            ? [{ name: "src", path: "src", kind: "directory", extension: null, readable: true }]
            : [
                {
                  ...treeEntryBase,
                  name: fresh ? "new.ts" : "old.ts",
                  path: `src/${fresh ? "new.ts" : "old.ts"}`,
                  kind: "file",
                },
              ],
      }));
      render(<FilesWidget root="/repo" presentation={presentation} />);
      await screen.findByRole("treeitem", { name: /^src$/u });
      await userEvent.click(caretButton("src"));
      await screen.findByText("old.ts");
      fresh = true;
      act(() =>
        workspaceWatchEventSources()[0]?.emit("editor-watch:snapshot-required", {
          schemaVersion: "1",
          sequence: 0,
          rootToken: ["01234567", "89abcdef"].join(""),
          nativeWatcherCount: 1,
          subscriberCount: 1,
          queueDepth: 0,
          replayCapacity: 100,
          replayOldestSequence: 0,
          eventCount: 0,
          requiresSnapshot: true,
          health: "rescanRequired",
          degradedReasons: ["sequence-gap"],
        }),
      );
      expect(await screen.findByText("new.ts")).toBeInTheDocument();
      expect(screen.queryByText("old.ts")).toBeNull();
      expect(screen.getByRole("treeitem", { name: /^src$/u })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(vi.mocked(fetchFilesTree).mock.calls.filter((call) => call[1] === "src")).toHaveLength(
        2,
      );
      if (presentation !== "directory") return;
      await userEvent.dblClick(screen.getByRole("treeitem", { name: /^src$/u }));
      await waitFor(() => expect(screen.queryByRole("treeitem", { name: /^src$/u })).toBeNull());
      expect(vi.mocked(fetchFilesTree).mock.calls.filter((call) => call[1] === "src")).toHaveLength(
        3,
      );
    },
  );

  it("refreshes the visible directory when a restarted watch requests a snapshot", async () => {
    installFakeEventSource();
    vi.mocked(fetchFilesTree)
      .mockResolvedValueOnce({
        root: "/repo",
        path: "",
        truncated: false,
        entries: [{ ...treeEntryBase, name: "old.md", path: "old.md", kind: "file" }],
      })
      .mockResolvedValueOnce({
        root: "/repo",
        path: "",
        truncated: false,
        entries: [{ ...treeEntryBase, name: "new.md", path: "new.md", kind: "file" }],
      });
    render(<FilesWidget root="/repo" />);
    await screen.findByText("old.md");
    act(() =>
      workspaceWatchEventSources()[0]?.emit("editor-watch:snapshot-required", {
        schemaVersion: "1",
        sequence: 0,
        rootToken: ["01234567", "89abcdef"].join(""),
        nativeWatcherCount: 1,
        subscriberCount: 1,
        queueDepth: 0,
        replayCapacity: 100,
        replayOldestSequence: 0,
        eventCount: 0,
        requiresSnapshot: true,
        health: "rescanRequired",
        degradedReasons: ["sequence-gap"],
      }),
    );
    expect(await screen.findByText("new.md")).toBeInTheDocument();
    expect(screen.queryByText("old.md")).toBeNull();
  });

  it("loads the restored folder from its own root when Back crosses roots in one commit", async () => {
    vi.mocked(fetchFilesTree).mockImplementation(async (root, path = "") => ({
      root,
      path,
      truncated: false,
      entries:
        path === ""
          ? [
              {
                ...treeEntryBase,
                name: "src",
                path: "src",
                kind: "directory",
                sizeBytes: undefined,
                modifiedAt: undefined,
              },
            ]
          : [
              {
                ...treeEntryBase,
                name: root === "/a" ? "a.ts" : "b.ts",
                path: `src/${root === "/a" ? "a.ts" : "b.ts"}`,
                kind: "file",
              },
            ],
    }));
    const active = vi.fn();
    function Host(): ReactElement {
      const [root, setRoot] = useState("/a");
      return <FilesWidget root={root} onRootChange={setRoot} onActiveFileChange={active} />;
    }
    render(<Host />);
    expect(screen.getByRole("group", { name: "Folder root" })).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Folder root" })).toBeNull();
    await userEvent.click(await screen.findByRole("treeitem", { name: /^src$/i }));
    await screen.findByText("a.ts");
    await userEvent.clear(screen.getByLabelText("Folder path — open any folder on this machine"));
    await userEvent.type(
      screen.getByLabelText("Folder path — open any folder on this machine"),
      "/b{Enter}",
    );
    await userEvent.click(await screen.findByRole("treeitem", { name: /^src$/i }));
    await screen.findByText("b.ts");
    await userEvent.click(screen.getByRole("button", { name: "Back to previous folder" }));
    await screen.findByRole("treeitem", { name: /^src$/i });
    active.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Back to previous folder" }));
    expect(await screen.findByText("a.ts")).toBeInTheDocument();
    expect(active.mock.calls.some((call) => call[1] === "/b")).toBe(false);
  });

  it("preserves hidden rows' Git state and metadata in their accessible names", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue(
      availableGitStatus([
        gitChange(".gitignore", "M"),
        gitChange(".github/workflows/ci.yml", "M"),
      ]),
    );
    vi.mocked(fetchFilesTree).mockResolvedValue({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        { ...treeEntryBase, name: ".gitignore", path: ".gitignore", kind: "file", sizeBytes: 1024 },
        {
          ...treeEntryBase,
          name: ".github",
          path: ".github",
          kind: "directory",
          sizeBytes: undefined,
          modifiedAt: undefined,
        },
      ],
    });
    render(<FilesWidget root="/repo" presentation="project" />);
    const file = await screen.findByRole("treeitem", { name: /\.gitignore.*Hidden/u });
    await waitFor(() => expect(file).toHaveAccessibleName(/1\.00 KB.*Git modified/u));
    expect(screen.getByRole("treeitem", { name: /\.github.*Hidden/u })).toHaveAccessibleName(
      /Git changes/u,
    );
  });

  it("reveals a root-level new entry and hides trailers while the project root is collapsed", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValue({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [],
    });
    render(<FilesWidget root="/repo" presentation="project" />);
    const project = await screen.findByRole("treeitem", { name: "Project: repo /repo" });
    await screen.findByText("Empty folder.");
    await userEvent.click(project);
    expect(screen.queryByText("Empty folder.")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "New folder" }));
    expect(project).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("textbox", { name: "New folder name" })).toBeVisible();
  });

  it("keeps the project root and siblings visible when an editor folder opens", async () => {
    vi.mocked(fetchFilesTree).mockImplementation(async (_root, path = "") => ({
      root: "/repo",
      path,
      truncated: false,
      entries:
        path === ""
          ? [
              { name: "src", path: "src", kind: "directory", extension: null, readable: true },
              { ...treeEntryBase, name: "README.md", path: "README.md", kind: "file" },
            ]
          : [{ ...treeEntryBase, name: "inside.ts", path: "src/inside.ts", kind: "file" }],
    }));
    render(<FilesWidget root="/repo" presentation="project" />);
    await userEvent.click(await screen.findByRole("treeitem", { name: /^src$/i }));
    expect(await screen.findByText("inside.ts")).toBeInTheDocument();
    expect(screen.getByText("README.md")).toBeInTheDocument();
    expect(screen.getByRole("treeitem", { name: "Project: repo /repo" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await userEvent.click(screen.getByRole("treeitem", { name: /^src$/i }));
    expect(screen.queryByText("inside.ts")).toBeNull();
    expect(screen.getByText("README.md")).toBeInTheDocument();
  });

  it("distinguishes hidden directories and ignored folders and their descendants", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue(availableGitStatus([gitChange("generated/", "!")]));
    vi.mocked(fetchFilesTree).mockImplementation(async (_root, path = "") => ({
      root: "/repo",
      path,
      truncated: false,
      entries:
        path === ""
          ? [
              {
                name: ".github",
                path: ".github",
                kind: "directory",
                extension: null,
                readable: true,
              },
              {
                name: "generated",
                path: "generated",
                kind: "directory",
                extension: null,
                readable: true,
              },
              {
                name: "blocked",
                path: "blocked",
                kind: "directory",
                extension: null,
                readable: false,
              },
            ]
          : [{ ...treeEntryBase, name: "inside.ts", path: "generated/inside.ts", kind: "file" }],
    }));
    const onOpenFile = vi.fn();
    render(
      <FilesWidget root="/repo" presentation="project" openFilesDirectly onOpenFile={onOpenFile} />,
    );
    const hidden = await screen.findByRole("treeitem", { name: /^\.github .*Hidden/u });
    expect(hidden).toHaveAttribute("data-hidden", "true");
    expect(hidden).not.toHaveAttribute("data-git-ignored");
    const ignored = await screen.findByRole("treeitem", { name: /^generated .*Ignored by Git/u });
    expect(ignored).toHaveAttribute("data-git-ignored", "true");
    expect(ignored).not.toHaveAttribute("data-hidden");
    const blocked = screen.getByRole("treeitem", { name: "blocked Unavailable" });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(blocked).toHaveTextContent(/^blocked$/u);
    await userEvent.click(ignored);
    const child = await screen.findByRole("treeitem", { name: /^inside\.ts .*Ignored by Git/u });
    expect(child).toHaveAttribute("data-git-ignored", "true");
    await userEvent.click(child);
    expect(onOpenFile).toHaveBeenCalledWith("/repo", "generated/inside.ts");
  });

  it("does not warn about Git for an ordinary folder", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValue({
      root: "/notes",
      path: "",
      truncated: false,
      entries: [{ ...treeEntryBase, name: ".notes.md", path: ".notes.md", kind: "file" }],
    });
    const files = render(<FilesWidget root="/notes" />);
    const row = await screen.findByRole("treeitem", { name: /^\.notes\.md .*Hidden/u });
    expect(row).not.toHaveAttribute("data-git-ignored");
    expect(row).toHaveAttribute("data-muted", "true");
    expect(screen.queryByText("Git unavailable")).toBeNull();
    expect(screen.queryByText("This link can't be opened from this folder.")).toBeNull();
    files.unmount();
    render(<FilesWidget root="/notes" presentation="project" />);
    expect(await screen.findByRole("treeitem", { name: /^\.notes\.md .*Hidden/u })).toHaveAttribute(
      "data-muted",
      "false",
    );
  });

  it("uses Git versioning for project dimming while directory views dim hidden names", async () => {
    mockProjectVersioningTree();
    const project = render(<FilesWidget root="/repo" presentation="project" />);
    const trackedHidden = await screen.findByRole("treeitem", {
      name: /^\.coderabbit\.yaml .*Hidden/u,
    });
    expect(trackedHidden).toHaveAttribute("data-hidden", "true");
    expect(trackedHidden).toHaveAttribute("data-muted", "false");
    expect(trackedHidden.querySelector(".fi-img")).toHaveAttribute("data-file-type", "yaml");
    expect(screen.getByRole("treeitem", { name: /^\.github .*Hidden/u })).toHaveAttribute(
      "data-muted",
      "false",
    );
    expect(screen.getByRole("treeitem", { name: /^mixed/u })).toHaveAttribute(
      "data-muted",
      "false",
    );
    for (const path of ["ignored", "new", "loose.md"])
      expect(project.container.querySelector(`[data-path="${path}"]`)).toHaveAttribute(
        "data-muted",
        "true",
      );
    await userEvent.click(screen.getByRole("treeitem", { name: /^new/u }));
    expect((await screen.findByText("inside.md")).closest("[data-muted='true']")).not.toBeNull();
    project.unmount();
    render(<FilesWidget root="/repo" />);
    expect(await screen.findByRole("treeitem", { name: /^\.gitignore .*Hidden/u })).toHaveAttribute(
      "data-muted",
      "true",
    );
  });

  it("navigates back, forward and up inside a bound project without changing its root", async () => {
    vi.mocked(fetchFilesTree).mockImplementation(async (_root, path = "") => ({
      root: "/repo",
      path,
      truncated: false,
      entries:
        path === ""
          ? [
              {
                ...treeEntryBase,
                name: "src",
                path: "src",
                kind: "directory",
                sizeBytes: undefined,
                modifiedAt: undefined,
              },
            ]
          : [{ ...treeEntryBase, name: "inside.ts", path: "src/inside.ts", kind: "file" }],
    }));
    render(<FilesWidget root="/repo" />);
    await userEvent.click(await screen.findByRole("treeitem", { name: /^src$/i }));
    expect(await screen.findByText("inside.ts")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back to previous folder" }));
    expect(await screen.findByRole("treeitem", { name: /^src$/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Forward to next folder" }));
    expect(await screen.findByText("inside.ts")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open parent folder" }));
    expect(await screen.findByRole("treeitem", { name: /^src$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open parent folder" })).toBeDisabled();
    expect(screen.getByLabelText("Current folder path")).toHaveValue("/repo");
  });

  it("refreshes the current folder without jumping back to the root", async () => {
    vi.mocked(fetchFilesTree)
      .mockResolvedValueOnce({
        root: "/resolved-repo",
        path: "",
        truncated: false,
        entries: [
          {
            ...treeEntryBase,
            name: "src",
            path: "src",
            kind: "directory",
            sizeBytes: undefined,
            modifiedAt: undefined,
          },
          { ...treeEntryBase, name: "package.json", path: "package.json", kind: "file" },
        ],
      })
      .mockResolvedValueOnce({
        root: "/resolved-repo",
        path: "src",
        truncated: false,
        entries: [{ ...treeEntryBase, name: "inside.ts", path: "src/inside.ts", kind: "file" }],
      })
      .mockResolvedValueOnce({
        root: "/resolved-repo",
        path: "src",
        truncated: false,
        entries: [
          { ...treeEntryBase, name: "inside.ts", path: "src/inside.ts", kind: "file" },
          { ...treeEntryBase, name: "new.ts", path: "src/new.ts", kind: "file" },
        ],
      });
    const onActiveFileChange = vi.fn();
    render(
      <FilesWidget
        root="/configured-repo"
        onRootChange={() => undefined}
        onActiveFileChange={onActiveFileChange}
      />,
    );

    await userEvent.click(await screen.findByRole("treeitem", { name: /^src$/i }));
    expect(await screen.findByRole("treeitem", { name: /inside\.ts/i })).toBeInTheDocument();
    expect(screen.queryByRole("treeitem", { name: /package\.json/i })).toBeNull();
    onActiveFileChange.mockClear();
    const gitStatusCallsBeforeRefresh = vi.mocked(fetchGitStatus).mock.calls.length;

    await userEvent.click(screen.getByRole("button", { name: "Refresh folder" }));

    await waitFor(() => {
      expect(fetchFilesTree).toHaveBeenLastCalledWith(
        "/configured-repo",
        "src",
        expect.any(String),
      );
    });
    expect(await screen.findByRole("treeitem", { name: /new\.ts/i })).toBeInTheDocument();
    expect(screen.queryByRole("treeitem", { name: /package\.json/i })).toBeNull();
    expect(screen.getByLabelText("Folder path — open any folder on this machine")).toHaveValue(
      "/resolved-repo/src",
    );
    expect(onActiveFileChange).not.toHaveBeenCalledWith(null, "/resolved-repo", null);
    await waitFor(() =>
      expect(fetchGitStatus).toHaveBeenCalledTimes(gitStatusCallsBeforeRefresh + 1),
    );
  });

  it("expands a folder from the caret without changing the chat-visible folder scope", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/resolved-repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "src",
          path: "src",
          kind: "directory",
          sizeBytes: undefined,
          modifiedAt: undefined,
        },
        { ...treeEntryBase, name: "package.json", path: "package.json", kind: "file" },
      ],
    });
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/resolved-repo",
      path: "src",
      truncated: false,
      entries: [{ ...treeEntryBase, name: "inside.ts", path: "src/inside.ts", kind: "file" }],
    });
    const onActiveFileChange = vi.fn();
    render(<FilesWidget root="/configured-repo" onActiveFileChange={onActiveFileChange} />);

    await screen.findByRole("treeitem", { name: /^src$/i });
    await waitFor(() => {
      expect(onActiveFileChange).toHaveBeenCalledWith(null, "/resolved-repo", null);
    });
    onActiveFileChange.mockClear();
    await userEvent.click(caretButton("src"));

    expect(await screen.findByRole("treeitem", { name: /inside\.ts/i })).toBeInTheDocument();
    expect(screen.getByRole("treeitem", { name: /package\.json/i })).toBeInTheDocument();
    expect(onActiveFileChange).not.toHaveBeenCalled();
  });

  it("shows the empty-workspace state without a repository connector", async () => {
    vi.mocked(fetchProjects).mockResolvedValueOnce({ projects: [] });

    renderWithSession(<FilesWidget />);

    expect(await screen.findByText("No registered project is available.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect repository" })).toBeNull();
    // audit C021: the no-root state is a NOTE, not an error — retrying could never
    // change anything, so no Retry button may render here.
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("shows actionable empty-state copy when the root bar is available", async () => {
    vi.mocked(fetchProjects).mockResolvedValueOnce({ projects: [] });

    render(<FilesWidget onRootChange={() => undefined} />);

    expect(
      await screen.findByText("No folder is open yet. Enter a folder path above and press Open."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("never starts in a project the server refuses to read", async () => {
    const base = { favorite: false, createdAt: 1, lastOpenedAt: 1, available: true };
    vi.mocked(fetchProjects).mockResolvedValueOnce({
      projects: [
        { ...base, path: "/keiko-state", name: "State", readable: false },
        { ...base, path: "/my-project", name: "Mine" },
      ],
    });
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/my-project",
      path: "",
      truncated: false,
      entries: [],
    });

    render(<FilesWidget onRootChange={() => undefined} />);

    await waitFor(() => {
      expect(fetchFilesTree).toHaveBeenCalledWith("/my-project", "", expect.any(String));
    });
    expect(fetchFilesTree).not.toHaveBeenCalledWith("/keiko-state", "", expect.any(String));
  });

  it("keeps an explicitly restored external root instead of retargeting to the project", async () => {
    vi.mocked(fetchProjects).mockResolvedValueOnce({
      projects: [
        {
          path: "/sandbox",
          name: "sandbox",
          favorite: false,
          createdAt: 1,
          lastOpenedAt: 2,
          available: true,
        },
        {
          path: "/old-keiko",
          name: "Keiko",
          favorite: false,
          createdAt: 1,
          lastOpenedAt: 1,
          available: true,
        },
      ],
    });
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/old-keiko",
      path: "",
      truncated: false,
      entries: [],
    });
    const onRootChange = vi.fn();

    render(<FilesWidget root="/old-keiko" onRootChange={onRootChange} />);

    await waitFor(() => {
      expect(fetchFilesTree).toHaveBeenCalledWith("/old-keiko", "", expect.any(String));
    });
    expect(onRootChange).not.toHaveBeenCalled();
  });

  it.each([
    ["BAD_ROOT", "Use an absolute folder path."],
    ["INVALID_DIRECTORY", "The folder does not exist."],
    ["DENIED", "This folder cannot be opened."],
    ["NOT_FOUND", "The folder does not exist."],
  ])(
    "explains expected directory refusal %s without retry or support report",
    async (code, message) => {
      vi.mocked(fetchFilesTree).mockRejectedValueOnce(
        new ApiError(code, "body-free server reason", 400),
      );
      render(<FilesWidget root="/repo" />);
      expect(await screen.findByRole("alert")).toHaveTextContent(message);
      expect(screen.queryByRole("button", { name: "Create error report" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    },
  );

  it("returns to the configured root without retargeting the window", async () => {
    vi.mocked(fetchFilesTree).mockImplementation(async (_root, path = "") => ({
      root: "/repo",
      path,
      truncated: false,
      entries:
        path === ""
          ? [{ name: "src", path: "src", kind: "directory", extension: null, readable: true }]
          : [{ ...treeEntryBase, name: "inner.md", path: "src/inner.md", kind: "file" }],
    }));
    const onRootChange = vi.fn();
    render(<FilesWidget root="/repo" onRootChange={onRootChange} />);
    await userEvent.click(await screen.findByRole("treeitem", { name: "src" }));
    await screen.findByText("inner.md");
    const input = screen.getByRole("textbox", {
      name: "Folder path — open any folder on this machine",
    });
    await userEvent.clear(input);
    await userEvent.type(input, "/repo");
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.queryByText("inner.md")).toBeNull());
    expect(await screen.findByRole("treeitem", { name: "src" })).toBeInTheDocument();
    expect(onRootChange).not.toHaveBeenCalled();
  });

  it("joins a navigation to its read and settles only after the actual read outcome", async () => {
    const child = deferred<never>();
    vi.mocked(fetchFilesTree).mockImplementation(async (_root, path = "") => {
      if (path === "src") return child.promise;
      return {
        root: "/repo",
        path: "",
        truncated: false,
        entries: [{ name: "src", path: "src", kind: "directory", readable: true, extension: null }],
      };
    });
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    render(<FilesWidget root="/repo" />);
    const row = await screen.findByRole("treeitem", { name: "src" });
    writer.mockClear();
    await userEvent.click(row);
    const navigation = writer.mock.calls.find(
      (call) => call[1]?.stageReport?.stage === "files directory navigation",
    );
    const read = writer.mock.calls.find(
      (call) => call[1]?.stageReport?.stage === "files directory load",
    );
    expect(navigation?.[1]?.stageReport.phase).toBe("started");
    expect(read?.[1]?.correlationId).toBe(navigation?.[1]?.correlationId);
    expect(writer.mock.calls.some((call) => call[1]?.stageReport?.phase === "settled")).toBe(false);
    child.reject(new ApiError("DENIED", "private body", 403));
    await screen.findByText("This folder cannot be opened.");
    expect(writer.mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.any(String),
          expect.objectContaining({
            correlationId: navigation?.[1]?.correlationId,
            stageReport: expect.objectContaining({ phase: "settled", navigationOutcome: "failed" }),
          }),
        ],
      ]),
    );
    expect(JSON.stringify(writer.mock.calls)).not.toContain("private body");
  });

  it("joins a new root selection to its successful directory read", async () => {
    const selected = deferred<{
      root: string;
      path: string;
      truncated: boolean;
      entries: FilesTreeEntry[];
    }>();
    vi.mocked(fetchFilesTree).mockImplementation(async (root) =>
      root === "/new" ? selected.promise : { root, path: "", truncated: false, entries: [] },
    );
    function RootHarness(): ReactElement {
      const [root, setRoot] = useState("/repo");
      return <FilesWidget root={root} onRootChange={setRoot} />;
    }
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    render(<RootHarness />);
    const input = screen.getByRole("textbox", {
      name: "Folder path — open any folder on this machine",
    });
    await waitFor(() => expect(input).toHaveValue("/repo"));
    writer.mockClear();
    await userEvent.clear(input);
    await userEvent.type(input, "/new");
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    const navigation = writer.mock.calls.find(
      (call) => call[1]?.stageReport?.stage === "files project selection",
    );
    const read = writer.mock.calls.find(
      (call) => call[1]?.stageReport?.stage === "files directory load",
    );
    expect(navigation?.[1]?.stageReport.phase).toBe("started");
    expect(read?.[1]?.correlationId).toBe(navigation?.[1]?.correlationId);
    expect(writer.mock.calls.some((call) => call[1]?.stageReport?.phase === "settled")).toBe(false);
    await act(async () =>
      selected.resolve({ root: "/new", path: "", truncated: false, entries: [] }),
    );
    expect(writer.mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.any(String),
          expect.objectContaining({
            correlationId: navigation?.[1]?.correlationId,
            stageReport: expect.objectContaining({
              phase: "settled",
              navigationOutcome: "applied",
            }),
          }),
        ],
      ]),
    );
  });

  it("inherits ignored status after entering a selected ignored directory", async () => {
    vi.mocked(fetchFilesTree).mockImplementation(async (_root, path = "") => ({
      root: "/repo",
      path,
      truncated: false,
      entries:
        path === ""
          ? [{ name: "dist", path: "dist", kind: "directory", extension: null, readable: true }]
          : [{ ...treeEntryBase, name: "inside.md", path: "dist/inside.md", kind: "file" }],
    }));
    vi.mocked(fetchGitStatus).mockImplementation(async (root) =>
      availableGitStatus(root === "/repo/dist" ? [] : [gitChange("dist/", "!")], {
        root,
        selectedRootIgnored: root === "/repo/dist",
      }),
    );
    render(<FilesWidget root="/repo" />);
    await userEvent.click(await screen.findByRole("treeitem", { name: /^dist .*Ignored by Git/u }));
    expect(
      await screen.findByRole("treeitem", { name: /^inside.md .*Ignored by Git/u }),
    ).toHaveAttribute("data-git-ignored", "true");
  });

  it("renders tree loading errors", async () => {
    vi.mocked(fetchFilesTree).mockRejectedValueOnce(new Error("access denied"));

    render(<FilesWidget root="/repo" />);

    expect(await screen.findByText("Unable to read this folder.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create error report" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  // WCAG 2.4.3 (audit C031) — opening the preview unmounts the focused tree row and closing
  // re-mounts the whole tree: without explicit focus management both transitions dropped
  // keyboard focus onto <body>.
  it("moves focus into the preview on open and restores the file row on close (incl. Escape)", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "package.json",
          path: "package.json",
          kind: "file",
          extension: "json",
        },
      ],
    });
    vi.mocked(fetchFilesPreview).mockResolvedValue({
      root: "/repo",
      path: "package.json",
      name: "package.json",
      sizeBytes: 18,
      modifiedAt: 1,
      extension: "json",
      mime: "application/json",
      symlink: false,
      kind: "text",
      content: '{"name":"keiko"}\n',
      truncated: false,
      maxBytes: 1_000_000,
    });

    render(<FilesWidget root="/repo" />);

    await userEvent.click(await screen.findByRole("treeitem", { name: /package\.json/i }));

    // Opening: the preview opens in the standard viewer and the focus moves into it, onto the
    // file's scroll region once it is shown, so the keys scroll the file at once.
    const viewer = await screen.findByRole("dialog", { name: "package.json" });
    await waitFor(() => {
      expect(viewer.contains(document.activeElement)).toBe(true);
    });
    // The tree stays in place behind the viewer.
    expect(screen.getByRole("treeitem", { name: /package\.json/i })).toBeInTheDocument();

    // Closing via the close button: focus returns to the previewed file's tree row.
    await userEvent.click(within(viewer).getByRole("button", { name: "Close preview" }));
    await waitFor(() => {
      expect(screen.getByRole("treeitem", { name: /package\.json/i })).toHaveFocus();
    });

    // Escape closes the viewer as well.
    await userEvent.click(screen.getByRole("treeitem", { name: /package\.json/i }));
    await screen.findByRole("dialog", { name: "package.json" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.getByRole("treeitem", { name: /package\.json/i })).toHaveFocus();
    });
    expect(screen.queryByRole("dialog", { name: "package.json" })).not.toBeInTheDocument();
  });

  it("exposes tree semantics, arrow-key navigation and focusable unreadable symlinks", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "src",
          path: "src",
          kind: "directory",
          sizeBytes: undefined,
          modifiedAt: undefined,
        },
        {
          ...treeEntryBase,
          name: "broken",
          path: "broken",
          kind: "symlink",
          symlinkTargetKind: "unknown",
          readable: false,
        },
        { ...treeEntryBase, name: "a.txt", path: "a.txt", kind: "file" },
      ],
    });

    render(<FilesWidget root="/repo" />);

    // ARIA tree semantics (audit C143): container is a tree, rows are level-1 treeitems
    const dirRow = await screen.findByRole("treeitem", { name: /^src$/i });
    expect(screen.getByRole("tree", { name: "Files" })).toBeInTheDocument();
    expect(dirRow).toHaveAttribute("aria-level", "1");

    // Unreadable symlink (audit C196/C349): aria-disabled instead of native disabled —
    // stays focusable, carries a neutral reason, and the click is guarded.
    const brokenRow = screen.getByRole("treeitem", { name: /broken/i });
    expect(brokenRow).not.toBeDisabled();
    expect(brokenRow).toHaveAttribute("aria-disabled", "true");
    expect(brokenRow).toHaveAccessibleDescription("This link can't be opened from this folder.");
    await userEvent.click(brokenRow);
    expect(fetchFilesPreview).not.toHaveBeenCalled();

    // PR #3289 review (comment 3865167775): the symlink badge is driven by `entry.kind ===
    // "symlink"` now, not the removed `entry.symlink` boolean field -- pin that it still renders
    // for a symlink row and does NOT render for a plain file row.
    expect(brokenRow.querySelector(".tr-badge")).not.toBeNull();
    expect(screen.getByRole("treeitem", { name: /a\.txt/i }).querySelector(".tr-badge")).toBeNull();

    // Arrow keys traverse the visible rows (audit C215)
    const fileRow = screen.getByRole("treeitem", { name: /a\.txt/i });
    dirRow.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(brokenRow).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(fileRow).toHaveFocus();
    await userEvent.keyboard("{Home}");
    expect(dirRow).toHaveFocus();
    await userEvent.keyboard("{End}");
    expect(fileRow).toHaveFocus();
  });

  // #2906 review (comment 3865167721): the KEIKO-0718 wire-shape change reports a symlink whose
  // target is a directory as `kind: "symlink"` + `symlinkTargetKind: "directory"` (never `kind:
  // "directory"`), but FilesWidget used to gate expansion on `kind === "directory"` alone. A
  // readable directory-symlink therefore regressed from navigable to a broken file-open even
  // though the server can still list through it. This pins that it renders with the SAME
  // expand/navigate affordances as a real directory: a caret button, `aria-expanded`, and a
  // successful expansion that fetches and shows its children.
  it("removes the unreadable-link description when its cached project branch closes", async () => {
    vi.mocked(fetchFilesTree).mockImplementation(async (_root, path = "") => ({
      root: "/repo",
      path,
      truncated: false,
      entries:
        path === ""
          ? [
              {
                ...treeEntryBase,
                name: "src",
                path: "src",
                kind: "directory",
                sizeBytes: undefined,
                modifiedAt: undefined,
              },
            ]
          : [
              {
                ...treeEntryBase,
                name: "broken",
                path: "src/broken",
                kind: "symlink",
                symlinkTargetKind: "unknown",
                readable: false,
              },
            ],
    }));
    render(<FilesWidget root="/repo" presentation="project" />);
    const folder = await screen.findByRole("treeitem", { name: /^src$/i });
    const description = "This link can't be opened from this folder.";
    expect(screen.queryByText(description)).toBeNull();
    await userEvent.click(folder);
    expect(await screen.findByRole("treeitem", { name: /broken/i })).toHaveAccessibleDescription(
      description,
    );
    await userEvent.click(folder);
    expect(screen.queryByText(description)).toBeNull();
    await userEvent.click(folder);
    expect(await screen.findByRole("treeitem", { name: /broken/i })).toHaveAccessibleDescription(
      description,
    );
    await userEvent.click(screen.getByRole("treeitem", { name: "Project: repo /repo" }));
    expect(screen.queryByText(description)).toBeNull();
  });

  it("treats a readable symlink-to-directory as expandable, matching a real directory", async () => {
    vi.mocked(fetchFilesTree)
      .mockResolvedValueOnce({
        root: "/repo",
        path: "",
        truncated: false,
        entries: [
          {
            ...treeEntryBase,
            name: "linked-src",
            path: "linked-src",
            kind: "symlink",
            symlinkTargetKind: "directory",
          },
        ],
      })
      .mockResolvedValueOnce({
        root: "/repo",
        path: "linked-src",
        truncated: false,
        entries: [{ ...treeEntryBase, name: "app.ts", path: "linked-src/app.ts", kind: "file" }],
      });

    render(<FilesWidget root="/repo" />);

    const row = await screen.findByRole("treeitem", { name: /linked-src/i });
    expect(row).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(caretButton("linked-src"));

    expect(await screen.findByRole("treeitem", { name: /app\.ts/i })).toBeInTheDocument();
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(fetchFilesTree).toHaveBeenLastCalledWith("/repo", "linked-src", expect.any(String));
  });

  it("removes native browser titles from project-tree rows", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "src",
          path: "src",
          kind: "directory",
          sizeBytes: undefined,
          modifiedAt: undefined,
        },
        {
          ...treeEntryBase,
          name: "package-lock.json",
          path: "package-lock.json",
          kind: "file",
          extension: "json",
        },
        {
          ...treeEntryBase,
          name: "linked-secret",
          path: "linked-secret",
          kind: "symlink",
          symlinkTargetKind: "unknown",
          readable: false,
        },
      ],
    });

    render(<FilesWidget root="/repo" />);

    const folderRow = await screen.findByRole("treeitem", { name: /^src$/i });
    const caret = caretButton("src");
    const fileRow = screen.getByRole("treeitem", { name: /package-lock\.json/i });
    const unreadableRow = screen.getByRole("treeitem", { name: /linked-secret/i });

    expect(caret).not.toHaveAttribute("title");
    expect(caret).not.toHaveAttribute("data-tip");
    expect(folderRow).not.toHaveAttribute("title");
    expect(folderRow).not.toHaveAttribute("data-tip");
    expect(fileRow).not.toHaveAttribute("title");
    expect(fileRow).not.toHaveAttribute("data-tip");
    expect(unreadableRow).not.toHaveAttribute("title");
    expect(unreadableRow).not.toHaveAttribute("data-tip");
    expect(unreadableRow).toHaveAccessibleDescription(
      "This link can't be opened from this folder.",
    );
  });

  it("shows the Keiko tree tooltip only after delay when a filename is truncated", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "package-lock.json",
          path: "package-lock.json",
          kind: "file",
          extension: "json",
        },
      ],
    });

    render(<FilesWidget root="/repo" />);

    const fileRow = await screen.findByRole("treeitem", { name: /package-lock\.json/i });
    const name = fileRow.querySelector<HTMLElement>(".tr-name");
    expect(name).not.toBeNull();
    Object.defineProperty(name, "scrollWidth", { configurable: true, value: 160 });
    Object.defineProperty(name, "clientWidth", { configurable: true, value: 80 });

    vi.useFakeTimers();
    try {
      fireEvent.pointerEnter(fileRow, { clientX: 100, clientY: 100 });
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(649);
      });
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toHaveTextContent("package-lock.json");
      expect(tooltip.parentElement).toBe(document.body);

      fireEvent.pointerLeave(fileRow);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      Object.defineProperty(name, "scrollWidth", { configurable: true, value: 80 });
      Object.defineProperty(name, "clientWidth", { configurable: true, value: 160 });
      fireEvent.pointerEnter(fileRow, { clientX: 100, clientY: 100 });
      act(() => {
        vi.advanceTimersByTime(650);
      });
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("FilePreview", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("renders binary preview metadata instead of code", async () => {
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/repo",
      path: "archive.bin",
      name: "archive.bin",
      sizeBytes: 6,
      modifiedAt: 1,
      extension: "bin",
      mime: "text/plain",
      symlink: false,
      kind: "binary",
      reason: "unsupported",
    });

    render(<FilePreview root="/repo" path="archive.bin" onClose={() => undefined} />);

    expect(
      await screen.findByText(
        "Keiko can’t open this file as UTF-8 text or display it as an image. If it contains text, save a copy as UTF-8 and open the copy.",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("archive.bin").length).toBeGreaterThan(0);
  });

  it("copies the opened file name and full path from the preview header", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "C:\\repo space",
      path: "src/package.json",
      name: "package.json",
      sizeBytes: 18,
      modifiedAt: 1,
      extension: "json",
      mime: "application/json",
      symlink: false,
      kind: "text",
      content: '{"name":"keiko"}\n',
      truncated: false,
      maxBytes: 1_000_000,
    });

    render(
      <FilePreview root={"C:\\repo space"} path="src/package.json" onClose={() => undefined} />,
    );

    await screen.findByRole("region", { name: "File preview: package.json" });
    await userEvent.click(screen.getByRole("button", { name: "Copy file name" }));
    expect(await screen.findByText("File name copied")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("package.json");

    await userEvent.click(screen.getByRole("button", { name: "Copy file path" }));
    expect(await screen.findByText("File path copied")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("C:\\repo space\\src\\package.json");

    if (clipboardDescriptor === undefined) {
      Reflect.deleteProperty(navigator, "clipboard");
    } else {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    }
  });

  it("explains that DOCX is searchable via bounded extraction with stated limits (Issue #1285)", async () => {
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/repo",
      path: "docs/handbook.docx",
      name: "handbook.docx",
      sizeBytes: 16_384,
      modifiedAt: 1,
      extension: "docx",
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      symlink: false,
      kind: "binary",
      reason: "unsupported",
    });

    render(<FilePreview root="/repo" path="docs/handbook.docx" onClose={() => undefined} />);

    expect(
      await screen.findByText(
        /folder of this DOCX file is connected to a chat, Keiko can read and search its text/,
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("handbook.docx").length).toBeGreaterThan(0);
  });

  it("explains that XLSX is searchable via bounded extraction (Issue #1285)", async () => {
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/repo",
      path: "docs/budget.xlsx",
      name: "budget.xlsx",
      sizeBytes: 20_000,
      modifiedAt: 1,
      extension: "xlsx",
      mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      symlink: false,
      kind: "binary",
      reason: "unsupported",
    });

    render(<FilePreview root="/repo" path="docs/budget.xlsx" onClose={() => undefined} />);

    expect(
      await screen.findByText(
        /folder of this XLSX file is connected to a chat, Keiko can read and search its text/,
      ),
    ).toBeInTheDocument();
  });

  it("explains that text-layer PDF is searchable via bounded extraction (Issue #1285)", async () => {
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/repo",
      path: "docs/manual.pdf",
      name: "manual.pdf",
      sizeBytes: 24_000,
      modifiedAt: 1,
      extension: "pdf",
      mime: "application/pdf",
      symlink: false,
      kind: "binary",
      reason: "unsupported",
    });

    render(<FilePreview root="/repo" path="docs/manual.pdf" onClose={() => undefined} />);

    expect(
      await screen.findByText(
        /folder of this PDF file is connected to a chat, Keiko can read and search its text/,
      ),
    ).toBeInTheDocument();
  });

  it("renders a generic safety alert when the BFF returns 403 DENIED", async () => {
    // The BFF message must NOT be rendered verbatim — it is replaced by a
    // generic, non-probing safety message. The matched server-side pattern is
    // never disclosed; the message lists common deny categories as examples
    // only.
    const bffMessage = "secret bff diagnostic that should never reach the user";
    vi.mocked(fetchFilesPreview).mockRejectedValueOnce(new ApiError("DENIED", bffMessage, 403));

    const { container } = render(
      <FilePreview root="/repo" path="some/secret.pem" onClose={() => undefined} />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/excluded from the read surface for safety/i);
    expect(alert.textContent ?? "").not.toContain(bffMessage);
    expect(alert.textContent ?? "").not.toContain("some/secret.pem");
    // The requested path must not be visible anywhere in the rendered tree
    // (the header still renders, but with a generic "Hidden file" label so the
    // path is not leaked via the document or any title attribute).
    expect(container.textContent ?? "").not.toContain("some/secret.pem");
    expect(container.innerHTML).not.toContain("some/secret.pem");
  });

  it("does not render the requested path while a denied preview is still loading", async () => {
    let rejectPreview: ((error: unknown) => void) | undefined;
    vi.mocked(fetchFilesPreview).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectPreview = reject;
      }),
    );

    const { container } = render(
      <FilePreview root="/repo" path="some/secret.pem" onClose={() => undefined} />,
    );

    expect(container.textContent ?? "").not.toContain("some/secret.pem");
    expect(container.innerHTML).not.toContain("some/secret.pem");

    rejectPreview?.(new ApiError("DENIED", "hidden", 403));
    await screen.findByRole("alert");
  });

  it.each(["transport", "server"] as const)(
    "reports the originating %s preview failure with localized body-free text",
    async (kind) => {
      const error =
        kind === "server"
          ? new ApiError("INTERNAL", "private customer body", 500)
          : new TypeError("private customer body");
      if (error instanceof ApiError) error.correlationId = "preview-response-0001";
      const writer = vi.fn();
      const report = vi
        .spyOn(supportReportApi, "createSupportReport")
        .mockRejectedValue(new Error("fixture refusal"));
      window.localStorage.setItem("keiko.locale", "de");
      setClientDiagnosticWriter(writer);
      vi.mocked(fetchFilesPreview).mockRejectedValue(error);
      try {
        render(
          <I18nProvider>
            <FilePreview root="/repo" path="hello.txt" onClose={() => undefined} />
          </I18nProvider>,
        );
        const alert = await screen.findByRole("alert");
        await waitFor(() =>
          expect(alert).toHaveTextContent("Diese Datei kann nicht gelesen werden."),
        );
        expect(alert).not.toHaveTextContent("private customer body");
        const requestCorrelation = vi.mocked(fetchFilesPreview).mock.calls.at(-1)?.[2];
        expect(requestCorrelation).toEqual(expect.any(String));
        const correlationId = kind === "server" ? "preview-response-0001" : requestCorrelation;
        expect(writer).toHaveBeenCalledWith(
          "File preview read failed",
          expect.objectContaining({ correlationId, errorEvidence: expect.any(Object) }),
        );
        await userEvent.click(screen.getByRole("button", { name: "Fehlerbericht erstellen" }));
        await waitFor(() =>
          expect(report).toHaveBeenCalledWith(correlationId, expect.any(AbortSignal)),
        );
        expect(JSON.stringify(writer.mock.calls)).not.toContain("private customer body");
      } finally {
        resetClientDiagnosticWriter();
        window.localStorage.removeItem("keiko.locale");
        report.mockRestore();
      }
    },
  );

  it("renders localized generic text for non-denied errors", async () => {
    vi.mocked(fetchFilesPreview).mockRejectedValueOnce(new Error("boom"));

    render(<FilePreview root="/repo" path="hello.txt" onClose={() => undefined} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Unable to read this file.");
    expect(alert).not.toHaveTextContent("boom");
    expect(alert.textContent ?? "").not.toMatch(/excluded from the read surface for safety/i);
  });

  it("renders the unreadable fallback for opaque preview failures", async () => {
    vi.mocked(fetchFilesPreview).mockRejectedValueOnce("opaque preview failure");

    render(<FilePreview root="/repo" path="hello.txt" onClose={() => undefined} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Unable to read this file.");
    expect(alert.textContent ?? "").not.toMatch(/excluded from the read surface for safety/i);
  });

  it("refreshes the open preview and confirms the updated file content", async () => {
    vi.mocked(fetchFilesPreview)
      .mockResolvedValueOnce({
        root: "/repo",
        path: "hello.txt",
        name: "hello.txt",
        sizeBytes: 10,
        modifiedAt: 1,
        extension: "txt",
        mime: "text/plain",
        symlink: false,
        kind: "text",
        content: "old value\n",
        truncated: false,
        maxBytes: 1_000_000,
      })
      .mockResolvedValueOnce({
        root: "/repo",
        path: "hello.txt",
        name: "hello.txt",
        sizeBytes: 10,
        modifiedAt: 2,
        extension: "txt",
        mime: "text/plain",
        symlink: false,
        kind: "text",
        content: "new value\n",
        truncated: false,
        maxBytes: 1_000_000,
      });

    render(<FilePreview root="/repo" path="hello.txt" onClose={() => undefined} />);

    const previewRegion = await screen.findByRole("region", { name: "File preview: hello.txt" });
    expect(previewRegion).toHaveTextContent("old value");
    await userEvent.click(screen.getByRole("button", { name: "Refresh preview" }));

    await waitFor(() => expect(fetchFilesPreview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(previewRegion).toHaveTextContent("new value"));
    const refreshStatus = screen.getByText("Reloaded", {
      selector: "output[data-state='refreshed']",
    });
    expect(screen.getAllByRole("status")).toContain(refreshStatus);
    expect(refreshStatus).toHaveAttribute("aria-live", "polite");
    expect(previewRegion).not.toHaveTextContent("old value");
  });

  it("keeps the last loaded preview visible when a manual refresh fails", async () => {
    vi.mocked(fetchFilesPreview)
      .mockResolvedValueOnce({
        root: "/repo",
        path: "hello.txt",
        name: "hello.txt",
        sizeBytes: 10,
        modifiedAt: 1,
        extension: "txt",
        mime: "text/plain",
        symlink: false,
        kind: "text",
        content: "old value\n",
        truncated: false,
        maxBytes: 1_000_000,
      })
      .mockRejectedValueOnce(new Error("disk read failed"));

    render(<FilePreview root="/repo" path="hello.txt" onClose={() => undefined} />);

    const previewRegion = await screen.findByRole("region", { name: "File preview: hello.txt" });
    expect(previewRegion).toHaveTextContent("old value");
    await userEvent.click(screen.getByRole("button", { name: "Refresh preview" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Unable to read this file.");
    expect(alert).not.toHaveTextContent("disk read failed");
    expect(screen.getByText("Refresh failed")).toBeInTheDocument();
    expect(previewRegion).toHaveTextContent("old value");
    expect(fetchFilesPreview).toHaveBeenCalledTimes(2);
  });

  it("issue #2710 — makes the previewed text selectable, with line numbers excluded from the copy", async () => {
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/repo",
      path: "hello.txt",
      name: "hello.txt",
      sizeBytes: 10,
      modifiedAt: 1,
      extension: "txt",
      mime: "text/plain",
      symlink: false,
      kind: "text",
      content: "hello\n",
      truncated: false,
      maxBytes: 1_000_000,
    });

    render(<FilePreview root="/repo" path="hello.txt" onClose={() => undefined} />);

    const previewRegion = await screen.findByRole("region", { name: "File preview: hello.txt" });
    // data-text-selectable is the contract isEmbeddedClipboardSurfaceTarget and
    // isTextEntryTarget both key off — without it, the interaction guards treat
    // this region as ordinary workspace canvas (marquee-select target, clipboard
    // shortcuts intercepted) instead of an embedded text surface.
    expect(previewRegion).toHaveAttribute("data-text-selectable", "true");
    expect(previewRegion).toHaveClass(selectableTextClass("cmp-selectable-text"));
    const lineNumber = previewRegion.querySelector(".fpv-num");
    expect(lineNumber).not.toBeNull();
    expect(lineNumber).toHaveClass(selectableTextClass("cmp-selectable-text-chrome"));
  });

  it("does not render a direct chat connector for the previewed file", async () => {
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/resolved-repo",
      path: "hello.txt",
      name: "hello.txt",
      sizeBytes: 12,
      modifiedAt: 1,
      extension: "txt",
      mime: "text/plain",
      symlink: false,
      kind: "text",
      content: "hello\n",
      truncated: false,
      maxBytes: 1_000_000,
    });
    const session = renderWithSession(
      <FilePreview root="/resolved-repo" path="hello.txt" onClose={() => undefined} />,
    );

    await screen.findByText("hello.txt");

    expect(screen.queryByRole("button", { name: "Connect to chat" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update connected scope" })).toBeNull();
    expect(updateChatConnectedScopes).not.toHaveBeenCalled();
    expect(session.replaceChat).not.toHaveBeenCalled();
  });

  // GEN-PERF-WIDGET-005 — a large text preview must not render one DOM row per line eagerly
  // (~25k rows for a 1 MB file). The initial render is windowed; "Show more lines" reveals more.
  it("windows a very large text preview and reveals more lines on demand", async () => {
    const lineCount = 25_000;
    const content = `${Array.from({ length: lineCount }, (_, i) => `line ${String(i)}`).join(
      "\n",
    )}\n`;
    vi.mocked(fetchFilesPreview).mockResolvedValueOnce({
      root: "/repo",
      path: "big.txt",
      name: "big.txt",
      sizeBytes: content.length,
      modifiedAt: 1,
      extension: "txt",
      mime: "text/plain",
      symlink: false,
      kind: "text",
      content,
      truncated: false,
      maxBytes: 1_000_000,
    });

    render(<FilePreview root="/repo" path="big.txt" onClose={() => undefined} />);

    await screen.findByRole("region", { name: "File preview: big.txt" });
    // Only the first batch of lines is mounted, not all 25k.
    const initialRows = document.querySelectorAll(".fpv-line");
    expect(initialRows.length).toBeLessThanOrEqual(500);
    expect(initialRows.length).toBeGreaterThan(0);

    const showMore = screen.getByRole("button", { name: /Show \d+ more lines/ });
    await userEvent.click(showMore);

    const afterRows = document.querySelectorAll(".fpv-line");
    expect(afterRows.length).toBeGreaterThan(initialRows.length);
    expect(afterRows.length).toBeLessThanOrEqual(1000);
  });
});

describe("FilesWidget file operations", () => {
  beforeEach(() => {
    vi.mocked(fetchGitStatus).mockResolvedValue({
      schemaVersion: "1",
      root: "/repo",
      state: "unavailable",
      available: false,
      reason: "not-a-repository",
      detached: false,
      clean: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictedCount: 0,
      changes: [],
      truncated: false,
      maxChanges: 500,
    });
    // mockResolvedValue (not Once) so the post-mutation directory refresh re-resolves the tree.
    vi.mocked(fetchFilesTree).mockResolvedValue({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "src",
          path: "src",
          kind: "directory",
          sizeBytes: undefined,
          modifiedAt: undefined,
        },
        {
          ...treeEntryBase,
          name: "app.ts",
          path: "app.ts",
          kind: "file",
          sizeBytes: 12,
          extension: "ts",
        },
      ],
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("creates a new file from the toolbar and opens it", async () => {
    vi.mocked(createFilesEntry).mockResolvedValue({ root: "/repo", path: "new.ts", kind: "file" });
    const onOpenFile = vi.fn();
    const onFilesMutated = vi.fn();
    render(<FilesWidget root="/repo" onOpenFile={onOpenFile} onFilesMutated={onFilesMutated} />);
    await screen.findByText("app.ts");

    await userEvent.click(screen.getByRole("button", { name: "New file" }));
    await userEvent.type(await screen.findByLabelText("New file name"), "new.ts{Enter}");

    await waitFor(() =>
      expect(createFilesEntry).toHaveBeenCalledWith({
        root: "/repo",
        path: "new.ts",
        kind: "file",
      }),
    );
    expect(onOpenFile).toHaveBeenCalledWith("/repo", "new.ts");
    expect(onFilesMutated).toHaveBeenCalledWith({
      op: "create",
      mutation: { root: "/repo", path: "new.ts", kind: "file" },
    });
  });

  it("creates a new folder from the toolbar", async () => {
    vi.mocked(createFilesEntry).mockResolvedValue({
      root: "/repo",
      path: "lib",
      kind: "directory",
    });
    render(<FilesWidget root="/repo" onOpenFile={vi.fn()} />);
    await screen.findByText("app.ts");

    await userEvent.click(screen.getByRole("button", { name: "New folder" }));
    await userEvent.type(await screen.findByLabelText("New folder name"), "lib{Enter}");

    await waitFor(() =>
      expect(createFilesEntry).toHaveBeenCalledWith({
        root: "/repo",
        path: "lib",
        kind: "directory",
      }),
    );
  });

  it("renames a file from the right-click context menu", async () => {
    vi.mocked(renameFilesEntry).mockResolvedValue({
      root: "/repo",
      path: "renamed.ts",
      previousPath: "app.ts",
      kind: "file",
    });
    const onFilesMutated = vi.fn();
    render(<FilesWidget root="/repo" onFilesMutated={onFilesMutated} />);
    fireEvent.contextMenu(await screen.findByText("app.ts"));
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(1));

    await userEvent.click(await screen.findByRole("menuitem", { name: "Rename…" }));
    const input = await screen.findByLabelText("Rename app.ts");
    await userEvent.clear(input);
    await userEvent.type(input, "renamed.ts{Enter}");

    await waitFor(() =>
      expect(renameFilesEntry).toHaveBeenCalledWith({
        root: "/repo",
        path: "app.ts",
        newPath: "renamed.ts",
      }),
    );
    expect(onFilesMutated).toHaveBeenCalledWith({
      op: "rename",
      mutation: expect.objectContaining({ path: "renamed.ts", previousPath: "app.ts" }),
    });
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
  });

  it("deletes a file from the context menu after confirmation", async () => {
    vi.mocked(deleteFilesEntry).mockResolvedValue({ root: "/repo", path: "app.ts", kind: "file" });
    const onFilesMutated = vi.fn();
    render(<FilesWidget root="/repo" onFilesMutated={onFilesMutated} />);
    fireEvent.contextMenu(await screen.findByText("app.ts"));
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(1));

    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));
    // The confirm dialog gates the destructive action.
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(deleteFilesEntry).toHaveBeenCalledWith({ root: "/repo", path: "app.ts" }),
    );
    expect(onFilesMutated).toHaveBeenCalledWith({
      op: "delete",
      mutation: { root: "/repo", path: "app.ts", kind: "file" },
    });
    // AC2 (Epic #2093 audit) — deletion must invalidate the shared git status the same way
    // rename already does, so decorations re-fetch instead of going stale.
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
  });

  // GEN-UI-FOCUS-002 — the delete-confirmation dialog must trap focus, focus a button on open,
  // cancel on Escape, and return focus to the originating tree row on close (WCAG 2.1.2/2.4.3).
  it("focuses, traps and Escape-cancels the delete dialog, restoring focus to the row", async () => {
    render(<FilesWidget root="/repo" />);

    const row = await screen.findByRole("treeitem", { name: /app\.ts/i });
    row.focus();
    expect(row).toHaveFocus();

    // Delete on the focused readable row opens the confirmation dialog (VS Code parity).
    fireEvent.keyDown(row, { key: "Delete" });

    const dialog = await screen.findByRole("dialog", { name: /delete file\?/i });
    // The dialog describes its warning body so screen readers announce the consequence.
    expect(dialog).toHaveAttribute("aria-describedby", "files-delete-body");
    expect(document.getElementById("files-delete-body")).toHaveTextContent(/cannot be undone/i);

    // Focus is moved into the dialog (onto the primary Delete button).
    const deleteBtn = screen.getByRole("button", { name: "Delete" });
    await waitFor(() => expect(deleteBtn).toHaveFocus());

    // Tab from the last control wraps back to the first (focus stays inside the dialog).
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    cancelBtn.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(deleteBtn).toHaveFocus();
    // Shift+Tab from the first control wraps to the last.
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(cancelBtn).toHaveFocus();

    // Escape cancels the dialog and returns focus to the originating tree row.
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /delete file\?/i })).not.toBeInTheDocument(),
    );
    expect(deleteFilesEntry).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByRole("treeitem", { name: /app\.ts/i })).toHaveFocus();
    });
  });

  // GEN-UI-FOCUS-002 — the aria-modal promise has to hold for the WHOLE time the dialog is open,
  // including while the delete is in flight. Confirming disables both buttons, and a real browser
  // then drops focus out of the dialog (a disabled control cannot hold focus, so it lands on
  // <body>). jsdom does not blur on disable, so the escaped state is set up explicitly here — the
  // invariant under test is "focus is outside an open aria-modal dialog", however it got there.
  // A Tab handler bound to the dialog subtree can never see the next keystroke from outside it, so
  // Tab used to walk into the still-live tree behind the modal. Containment now lives on the
  // document (shared useDialogTabTrap seam) and pulls focus back in.
  it("re-enters the delete dialog when the in-flight delete has dropped focus outside it", async () => {
    const pending = deferred<FilesMutationResponse>();
    vi.mocked(deleteFilesEntry).mockReturnValue(pending.promise);
    render(<FilesWidget root="/repo" />);

    const row = await screen.findByRole("treeitem", { name: /app\.ts/i });
    row.focus();
    fireEvent.keyDown(row, { key: "Delete" });
    const dialog = await screen.findByRole("dialog", { name: /delete file\?/i });
    const deleteBtn = screen.getByRole("button", { name: "Delete" });
    await waitFor(() => expect(deleteBtn).toHaveFocus());

    // Confirm without resolving the delete: every control in the dialog is now disabled.
    fireEvent.click(deleteBtn);
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled());
    row.focus();
    expect(dialog.contains(document.activeElement)).toBe(false);

    // Tab must NOT move on through the tree behind the modal; it re-enters the dialog.
    fireEvent.keyDown(document, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);

    pending.resolve({ root: "/repo", path: "app.ts", kind: "file" });
    await waitFor(() => expect(deleteFilesEntry).toHaveBeenCalledTimes(1));
  });

  // GEN-UI-KEYBOARD-003 — the context menu moves focus to its first item on open and supports
  // arrow roving among the menu items.
  it("focuses the first context-menu item and roves with arrow keys", async () => {
    render(<FilesWidget root="/repo" />);

    fireEvent.contextMenu(await screen.findByText("app.ts"));

    const rename = await screen.findByRole("menuitem", { name: "Rename…" });
    await waitFor(() => expect(rename).toHaveFocus());

    const menu = screen.getByRole("menu", { name: "File actions" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Duplicate" })).toHaveFocus());
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    await waitFor(() => expect(rename).toHaveFocus());
    fireEvent.keyDown(menu, { key: "End" });
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "New Folder…" })).toHaveFocus(),
    );
    fireEvent.keyDown(menu, { key: "Home" });
    await waitFor(() => expect(rename).toHaveFocus());
  });

  // GEN-UI-TEST-GAP-006 (#16) — the file tree plus an open delete dialog must be axe-clean.
  // aria-required-children was disabled here until #2605, because the caret toggle button was an
  // assistive-technology-visible child of role="tree" and that rule forbids any owned child that is
  // not a treeitem or group. The caret is aria-hidden now (it is a pointer-only duplicate of the
  // row's own aria-expanded), so every rule stays enabled: this scan is what would catch the defect
  // coming back, and disabling the rule again would re-blind it.
  it("has no axe violations for the tree and the open delete dialog", async () => {
    const { container } = render(<FilesWidget root="/repo" />);

    const row = await screen.findByRole("treeitem", { name: /app\.ts/i });
    expect(await axe(container)).toHaveNoViolations();

    row.focus();
    fireEvent.keyDown(row, { key: "Delete" });
    const dialog = await screen.findByRole("dialog", { name: /delete file\?/i });
    // The delete dialog itself (the surface these findings hardened) is axe-clean under all rules.
    expect(await axe(dialog)).toHaveNoViolations();
    // The full container (tree + dialog) is clean under the full rule set.
    expect(await axe(container)).toHaveNoViolations();
  });

  it("keeps the inline editor open and shows the error when a create fails", async () => {
    vi.mocked(createFilesEntry).mockRejectedValue(
      new Error("An entry with that name already exists."),
    );
    render(<FilesWidget root="/repo" onOpenFile={vi.fn()} />);
    await screen.findByText("app.ts");

    await userEvent.click(screen.getByRole("button", { name: "New file" }));
    await userEvent.type(await screen.findByLabelText("New file name"), "app.ts{Enter}");

    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
    expect(screen.getByLabelText("New file name")).toBeInTheDocument();
  });

  it("duplicates a file from the context menu with a collision-free copy name", async () => {
    vi.mocked(copyFilesEntry).mockResolvedValue({
      root: "/repo",
      path: "app copy.ts",
      kind: "file",
    });
    const onFilesMutated = vi.fn();
    render(<FilesWidget root="/repo" onFilesMutated={onFilesMutated} />);
    fireEvent.contextMenu(await screen.findByText("app.ts"));
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(1));

    await userEvent.click(await screen.findByRole("menuitem", { name: "Duplicate" }));

    await waitFor(() =>
      expect(copyFilesEntry).toHaveBeenCalledWith({
        root: "/repo",
        sourcePath: "app.ts",
        destPath: "app copy.ts",
      }),
    );
    // A copy adds a new entry, so the host treats it like a create (no open tab to re-home).
    expect(onFilesMutated).toHaveBeenCalledWith({
      op: "create",
      mutation: { root: "/repo", path: "app copy.ts", kind: "file" },
    });
    // AC2 (Epic #2093 audit) — duplication must invalidate the shared git status the same way
    // rename already does, so decorations re-fetch instead of going stale.
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
  });

  it("moves a file into a folder when dropped on its row (drag-move = rename)", async () => {
    vi.mocked(renameFilesEntry).mockResolvedValue({
      root: "/repo",
      path: "src/app.ts",
      previousPath: "app.ts",
      kind: "file",
    });
    const onFilesMutated = vi.fn();
    render(<FilesWidget root="/repo" onFilesMutated={onFilesMutated} />);
    await screen.findByText("app.ts");
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(1));

    const source = screen.getByRole("treeitem", { name: /app\.ts/ });
    const target = screen.getByRole("treeitem", { name: /src/ });
    const dataTransfer = { setData: vi.fn(), getData: vi.fn(), effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(source, { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });

    await waitFor(() =>
      expect(renameFilesEntry).toHaveBeenCalledWith({
        root: "/repo",
        path: "app.ts",
        newPath: "src/app.ts",
      }),
    );
    expect(onFilesMutated).toHaveBeenCalledWith({
      op: "rename",
      mutation: expect.objectContaining({ path: "src/app.ts", previousPath: "app.ts" }),
    });
    // AC2 (Epic #2093 audit) — a drag-move must invalidate the shared git status the same way
    // the context-menu rename already does, so decorations re-fetch instead of going stale.
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
  });

  // Renaming, moving or deleting a path whose buffer has unsaved changes used to reach the server
  // with no consultation at all, so the unsaved buffer was discarded silently. Every path-destroying
  // mutation now asks the host that owns the open buffers FIRST, and a veto sends no request.
  describe("unsaved-buffer pre-flight (onBeforeEntryMutation)", () => {
    it("sends no rename request when the host vetoes the inline rename", async () => {
      const onBeforeEntryMutation = vi.fn(() => Promise.resolve(false));
      render(<FilesWidget root="/repo" onBeforeEntryMutation={onBeforeEntryMutation} />);
      fireEvent.contextMenu(await screen.findByText("app.ts"));

      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename…" }));
      const input = await screen.findByLabelText("Rename app.ts");
      await userEvent.clear(input);
      await userEvent.type(input, "renamed.ts{Enter}");

      await waitFor(() => expect(onBeforeEntryMutation).toHaveBeenCalledWith("app.ts"));
      expect(renameFilesEntry).not.toHaveBeenCalled();
      // The typed name survives the veto so nothing the user entered is lost.
      expect(screen.getByLabelText("Rename app.ts")).toHaveValue("renamed.ts");
    });

    it("renames once the host allows it, leaving the happy path unchanged", async () => {
      vi.mocked(renameFilesEntry).mockResolvedValue({
        root: "/repo",
        path: "renamed.ts",
        previousPath: "app.ts",
        kind: "file",
      });
      const onBeforeEntryMutation = vi.fn(() => Promise.resolve(true));
      const onFilesMutated = vi.fn();
      render(
        <FilesWidget
          root="/repo"
          onBeforeEntryMutation={onBeforeEntryMutation}
          onFilesMutated={onFilesMutated}
        />,
      );
      fireEvent.contextMenu(await screen.findByText("app.ts"));

      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename…" }));
      const input = await screen.findByLabelText("Rename app.ts");
      await userEvent.clear(input);
      await userEvent.type(input, "renamed.ts{Enter}");

      await waitFor(() =>
        expect(renameFilesEntry).toHaveBeenCalledWith({
          root: "/repo",
          path: "app.ts",
          newPath: "renamed.ts",
        }),
      );
      expect(onBeforeEntryMutation).toHaveBeenCalledWith("app.ts");
      expect(onFilesMutated).toHaveBeenCalledWith({
        op: "rename",
        mutation: expect.objectContaining({ path: "renamed.ts", previousPath: "app.ts" }),
      });
    });

    it("asks with the folder path when a directory is renamed", async () => {
      const onBeforeEntryMutation = vi.fn(() => Promise.resolve(false));
      render(<FilesWidget root="/repo" onBeforeEntryMutation={onBeforeEntryMutation} />);
      fireEvent.contextMenu(await screen.findByText("src"));

      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename…" }));
      const input = await screen.findByLabelText("Rename src");
      await userEvent.clear(input);
      await userEvent.type(input, "lib{Enter}");

      // The host is asked about the directory, which is what lets it find the dirty files inside it.
      await waitFor(() => expect(onBeforeEntryMutation).toHaveBeenCalledWith("src"));
      expect(renameFilesEntry).not.toHaveBeenCalled();
    });

    it("deletes nothing and closes the confirmation when the host vetoes the delete", async () => {
      const onBeforeEntryMutation = vi.fn(() => Promise.resolve(false));
      render(<FilesWidget root="/repo" onBeforeEntryMutation={onBeforeEntryMutation} />);
      fireEvent.contextMenu(await screen.findByText("app.ts"));

      await userEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));
      await userEvent.click(await screen.findByRole("button", { name: "Delete" }));

      await waitFor(() => expect(onBeforeEntryMutation).toHaveBeenCalledWith("app.ts"));
      expect(deleteFilesEntry).not.toHaveBeenCalled();
      // No destructive modal is left behind after the veto.
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("sends no rename request when the host vetoes a drag-move", async () => {
      const onBeforeEntryMutation = vi.fn(() => Promise.resolve(false));
      render(<FilesWidget root="/repo" onBeforeEntryMutation={onBeforeEntryMutation} />);
      await screen.findByText("app.ts");

      const source = screen.getByRole("treeitem", { name: /app\.ts/ });
      const target = screen.getByRole("treeitem", { name: /src/ });
      const dataTransfer = {
        setData: vi.fn(),
        getData: vi.fn(),
        effectAllowed: "",
        dropEffect: "",
      };
      fireEvent.dragStart(source, { dataTransfer });
      fireEvent.dragOver(target, { dataTransfer });
      fireEvent.drop(target, { dataTransfer });

      await waitFor(() => expect(onBeforeEntryMutation).toHaveBeenCalledWith("app.ts"));
      expect(renameFilesEntry).not.toHaveBeenCalled();
    });

    it("does not consult the host for a create or a duplicate, which target a new path", async () => {
      vi.mocked(createFilesEntry).mockResolvedValue({
        root: "/repo",
        path: "new.ts",
        kind: "file",
      });
      const onBeforeEntryMutation = vi.fn(() => Promise.resolve(true));
      render(
        <FilesWidget
          root="/repo"
          onOpenFile={vi.fn()}
          onBeforeEntryMutation={onBeforeEntryMutation}
        />,
      );
      await screen.findByText("app.ts");

      await userEvent.click(screen.getByRole("button", { name: "New file" }));
      await userEvent.type(await screen.findByLabelText("New file name"), "new.ts{Enter}");

      await waitFor(() => expect(createFilesEntry).toHaveBeenCalled());
      expect(onBeforeEntryMutation).not.toHaveBeenCalled();
    });
  });

  // GEN-PERF-WIDGET-004 — while a tooltip is visible, pointer motion must not commit a React
  // render (the tooltip moves imperatively). Count Profiler commits across a pointermove burst.
  it("does not re-render the tree on pointermove while a tooltip is visible", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValueOnce({
      root: "/repo",
      path: "",
      truncated: false,
      entries: [
        {
          ...treeEntryBase,
          name: "package-lock.json",
          path: "package-lock.json",
          kind: "file",
          extension: "json",
        },
      ],
    });

    let commits = 0;
    render(
      <Profiler id="files" onRender={() => (commits += 1)}>
        <FilesWidget root="/repo" />
      </Profiler>,
    );

    const fileRow = await screen.findByRole("treeitem", { name: /package-lock\.json/i });
    const name = fileRow.querySelector<HTMLElement>(".tr-name");
    Object.defineProperty(name, "scrollWidth", { configurable: true, value: 160 });
    Object.defineProperty(name, "clientWidth", { configurable: true, value: 80 });

    vi.useFakeTimers();
    try {
      fireEvent.pointerEnter(fileRow, { clientX: 100, clientY: 100 });
      act(() => {
        vi.advanceTimersByTime(650);
      });
      const tooltip = screen.getByRole("tooltip");
      const leftBefore = (tooltip as HTMLElement).style.left;

      commits = 0;
      for (let i = 0; i < 50; i += 1) {
        fireEvent.pointerMove(fileRow, { clientX: 100 + i, clientY: 100 + i });
      }

      // Pointer motion committed no React render …
      expect(commits).toBe(0);
      // … but the tooltip element moved imperatively.
      expect((tooltip as HTMLElement).style.left).not.toBe(leftBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  // GEN-PERF-MEMORY-005 — the directories cache is bounded. Exercise the owner helper directly
  // so the coverage runner does not spend minutes on dozens of expand/collapse DOM cycles.
  it("evicts least-recently-loaded directories beyond the cache cap", async () => {
    const dirName = (i: number): string => `dir-${String(i).padStart(3, "0")}`;
    const directoryState = {
      entries: [],
      truncated: false,
      loading: false,
      error: null,
      notice: null,
    };
    const directoryPaths = Array.from(
      { length: filesWidgetTestInternals.DIRECTORY_CACHE_MAX + 2 },
      (_, index) => dirName(index),
    );
    const directories = Object.fromEntries([
      ["", directoryState],
      ...directoryPaths.map((path): [string, typeof directoryState] => [path, directoryState]),
    ]);
    const accessOrder = ["", ...directoryPaths];

    const pruned = filesWidgetTestInternals.pruneDirectoryCache(
      directories,
      accessOrder,
      new Set([""]),
    );
    expect(Object.keys(pruned)).toHaveLength(filesWidgetTestInternals.DIRECTORY_CACHE_MAX);
    expect(pruned[""]).toBeDefined();
    expect(pruned["dir-000"]).toBeUndefined();
    expect(pruned["dir-001"]).toBeUndefined();
    expect(pruned[dirName(directoryPaths.length - 1)]).toBeDefined();

    const pinned = filesWidgetTestInternals.pruneDirectoryCache(
      directories,
      accessOrder,
      new Set(["", "dir-000"]),
    );
    expect(pinned["dir-000"]).toBeDefined();
    expect(pinned["dir-001"]).toBeUndefined();
  });
});

// S8786 — parentDir/parentRelativePath/displayPath used to strip trailing separators with an
// unanchored `[/\\]+$` / `\/+$` regex. Because the pattern has no `^`, the engine retries the
// match at every start position when the string does not end in a separator, which is O(n^2) on
// an adversarial "run of separators + one other character" input. They now share
// trimTrailingSeparators, a plain backward scan with no backtracking.
describe("FilesWidget path helpers (S8786 regex-safety)", () => {
  it("stops each suffix scan at the last character without matching the separator run", () => {
    const { trimTrailingSeparators, parentDir, parentRelativePath, displayPath } =
      filesWidgetTestInternals;
    const run = "/".repeat(20_000);
    const path = `${run}x`;
    const reads = vi.spyOn(String.prototype, "charAt");
    const matches = vi.spyOn(RegExp.prototype, "exec");
    try {
      const trimmed = trimTrailingSeparators(path, "/\\");
      const parent = parentDir(path);
      const relative = parentRelativePath(path);
      const display = displayPath(path, "src/index.ts");
      // Each helper inspects the final x once. The Windows drive check may match the parent.
      const offsets = reads.mock.calls.map(([index]) => index);
      const matchedPath = matches.mock.calls.some(([input]) => input === path);
      expect(matchedPath).toBe(false);
      expect(offsets).toEqual([run.length, run.length, run.length, run.length]);
      expect(trimmed).toBe(path);
      expect(parent).toBe(run.slice(1));
      expect(relative).toBe(parent);
      expect(display).toBe(`${path}/src/index.ts`);
    } finally {
      matches.mockRestore();
      reads.mockRestore();
    }
  });

  it("trims trailing separators the same way the original regexes did", () => {
    const { trimTrailingSeparators } = filesWidgetTestInternals;
    expect(trimTrailingSeparators("/repo/src/", "/\\")).toBe("/repo/src");
    expect(trimTrailingSeparators("C:\\repo\\src\\\\", "/\\")).toBe("C:\\repo\\src");
    expect(trimTrailingSeparators("no-trailing-separator", "/\\")).toBe("no-trailing-separator");
    expect(trimTrailingSeparators("///", "/\\")).toBe("");
    expect(trimTrailingSeparators("", "/\\")).toBe("");
    expect(trimTrailingSeparators("src/nested//", "/")).toBe("src/nested");
    expect(trimTrailingSeparators("top-level", "/")).toBe("top-level");
  });

  it("parentDir resolves POSIX and Windows parents, including the drive-root case", () => {
    const { parentDir } = filesWidgetTestInternals;
    expect(parentDir("/repo/src/")).toBe("/repo");
    expect(parentDir("/repo")).toBe("/");
    expect(parentDir("/")).toBeNull();
    expect(parentDir("C:\\Users\\test\\")).toBe("C:\\Users");
    expect(parentDir("C:\\Users\\")).toBe("C:\\");
  });

  it("parentRelativePath resolves the root-relative parent or null at the top", () => {
    const { parentRelativePath } = filesWidgetTestInternals;
    expect(parentRelativePath("src/nested/")).toBe("src");
    expect(parentRelativePath("top-level/")).toBeNull();
    expect(parentRelativePath("a/b/c")).toBe("a/b");
  });

  it("displayPath joins the resolved root with the relative path using the root's separator", () => {
    const { displayPath } = filesWidgetTestInternals;
    expect(displayPath("/repo/", "src/index.ts")).toBe("/repo/src/index.ts");
    expect(displayPath("C:\\repo\\", "src/index.ts")).toBe("C:\\repo\\src\\index.ts");
    expect(displayPath("/repo", null)).toBe("/repo");
    expect(displayPath("/repo", "")).toBe("/repo");
  });
});

describe("FilesWidget context-menu and git-decoration helpers", () => {
  it("contextMenuParentPath targets the current directory when the menu opened on the empty background", () => {
    const { contextMenuParentPath } = filesWidgetTestInternals;
    expect(contextMenuParentPath(null, "src/nested")).toBe("src/nested");
    expect(contextMenuParentPath(null, null)).toBeNull();
  });

  it("contextMenuParentPath targets a directory row's own path", () => {
    const { contextMenuParentPath } = filesWidgetTestInternals;
    const dir = {
      ...treeEntryBase,
      name: "src",
      path: "src",
      kind: "directory" as const,
      sizeBytes: undefined,
      modifiedAt: undefined,
    };
    expect(contextMenuParentPath(dir, "some/other/dir")).toBe("src");
  });

  it("contextMenuParentPath targets a file row's parent directory", () => {
    const { contextMenuParentPath } = filesWidgetTestInternals;
    const file = { ...treeEntryBase, name: "app.ts", path: "src/app.ts", kind: "file" as const };
    expect(contextMenuParentPath(file, null)).toBe("src");
  });

  it("gitDirectoryLabelKey prioritizes conflicted over deleted/changed for a folder aggregate", () => {
    const { gitDirectoryLabelKey } = filesWidgetTestInternals;
    expect(gitDirectoryLabelKey({ count: 1, conflicted: true, deleted: true })).toBe(
      "git.folder.conflicted",
    );
  });
});

describe("Files reads refused while the session was gone", () => {
  const refused = new ApiError("BROWSER_SESSION_REQUIRED", "x", 401);
  const returnSession = async (): Promise<void> => {
    // The refusal is in hand before the session comes back.
    await act(async () => undefined);
    await act(async () => {
      notifyCodingAppSessionActive();
    });
  };

  it("never shows the wait for a browser as a failed Git read", async () => {
    vi.mocked(fetchFilesTree).mockResolvedValue({
      root: "/repo",
      path: "",
      entries: [],
      truncated: false,
    });
    vi.mocked(fetchGitStatus).mockRejectedValue(refused);
    const { container } = render(<FilesWidget root="/repo" />);

    await waitFor(() =>
      expect(container.querySelector(".files-git-status")).toHaveAttribute(
        "data-state",
        "unavailable",
      ),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("lists the folder once the window has its session", async () => {
    vi.mocked(fetchFilesTree)
      .mockRejectedValueOnce(refused)
      .mockResolvedValue({ root: "/repo", path: "", entries: [], truncated: false });
    vi.mocked(fetchGitStatus).mockRejectedValue(refused);
    render(<FilesWidget root="/repo" />);
    await waitFor(() => expect(fetchFilesTree).toHaveBeenCalledTimes(1));
    // The wait is no failure of the folder: one calm notice, without Retry or a report.
    expect(await screen.findByText(/not connected/u)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchGitStatus).toHaveBeenCalledTimes(1);

    await returnSession();

    await waitFor(() => expect(fetchFilesTree).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/not connected/u)).not.toBeInTheDocument();
  });

  it("lists the folder again that was read while Keiko was not running", async () => {
    vi.mocked(fetchFilesTree)
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue({ root: "/repo", path: "", entries: [], truncated: false });
    vi.mocked(fetchGitStatus).mockRejectedValue(refused);
    render(<FilesWidget root="/repo" />);
    expect(await screen.findByText(/unable to read this folder/iu)).toBeInTheDocument();
    expect(fetchFilesTree).toHaveBeenCalledTimes(1);

    await returnSession();

    await waitFor(() => expect(fetchFilesTree).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText(/unable to read this folder/iu)).not.toBeInTheDocument(),
    );
  });

  it("goes on saying it while the folder is still refused although the session was confirmed", async () => {
    vi.mocked(fetchFilesTree).mockReset().mockRejectedValue(refused);
    const { rerender } = render(<FilesWidget root="/repo" />);
    expect(await screen.findByText(/not connected/u)).toBeInTheDocument();
    // Another read's repair confirms the session and tells nobody; the window draws itself again.
    act(() => {
      markAppSessionChanged();
    });
    rerender(<FilesWidget root="/repo" />);

    expect(screen.getByText(/not connected/u)).toBeInTheDocument();
  });

  it("says the wait once, however many open folders were refused", async () => {
    const folder = (path: string): FilesTreeEntry => ({
      name: path,
      path,
      kind: "directory",
      extension: null,
      readable: true,
    });
    vi.mocked(fetchFilesTree)
      .mockReset()
      .mockImplementation((_root, path = "") =>
        path === ""
          ? Promise.resolve({
              root: "/repo",
              path,
              entries: [folder("docs"), folder("src")],
              truncated: false,
            })
          : Promise.reject(refused),
      );
    render(<FilesWidget root="/repo" />);
    await screen.findByRole("treeitem", { name: /^src$/u });
    await userEvent.click(caretButton("docs"));
    await userEvent.click(caretButton("src"));
    await waitFor(() => expect(fetchFilesTree).toHaveBeenCalledTimes(3));

    expect(await screen.findAllByText(/not connected/u)).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Connect browser" })).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("forgets the refused folders of a root it left", async () => {
    vi.mocked(fetchFilesTree)
      .mockReset()
      .mockRejectedValueOnce(refused)
      .mockResolvedValue({ root: "/other", path: "", entries: [], truncated: false });
    const { rerender } = render(<FilesWidget root="/repo" />);
    expect(await screen.findByText(/not connected/u)).toBeInTheDocument();
    rerender(<FilesWidget root="/other" />);
    await waitFor(() => expect(fetchFilesTree).toHaveBeenCalledTimes(2));

    await returnSession();

    expect(fetchFilesTree).toHaveBeenCalledTimes(2);
  });

  it("asks for its starting folder again", async () => {
    vi.mocked(fetchProjects).mockReset().mockRejectedValueOnce(refused).mockResolvedValue({
      projects: [],
    });
    render(<FilesWidget />);
    await waitFor(() => expect(fetchProjects).toHaveBeenCalledTimes(1));

    await returnSession();

    await waitFor(() => expect(fetchProjects).toHaveBeenCalledTimes(2));
  });
});
