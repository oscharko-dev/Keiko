import * as i18n from "@/lib/i18n";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type {
  WorkspaceReplaceApplyResponse,
  WorkspaceReplacePreviewResponse,
  WorkspaceSearchResponse,
} from "@oscharko-dev/keiko-contracts";
import { WORKSPACE_SEARCH_MAX_RESULTS } from "@oscharko-dev/keiko-contracts/runtime/workspace-search";
import {
  applyWorkspaceReplace,
  fetchFilesContent,
  fetchWorkspaceReplacePreview,
  fetchWorkspaceSearch,
  fetchWorkspaceSymbols,
} from "@/lib/api";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { sha256Hex } from "../../hooks/canonical-voice-hasher-runtime";
import { SearchPanel } from "./SearchPanel";
import { requestWorkspaceSearchFocus } from "./searchPanelEvents";
import {
  useRegisterWorkspaceReplaceBuffer,
  WorkspaceReplaceBufferProvider,
  type WorkspaceReplaceOpenBufferApply,
  type WorkspaceReplaceOpenBufferResult,
} from "../../WorkspaceReplaceBufferContext";

interface StaleChatCatalog {
  readonly activeProject: {
    readonly path: string;
    readonly name: string;
    readonly available: boolean;
  };
}

const staleChatCatalog = vi.hoisted((): StaleChatCatalog => ({
  activeProject: {
    path: "/repo/stale-chat",
    name: "Stale Chat Project",
    available: true,
  },
}));

vi.mock("@/lib/api", (): object => ({
  applyWorkspaceReplace: vi.fn(),
  fetchFilesContent: vi.fn(),
  fetchWorkspaceReplacePreview: vi.fn(),
  fetchWorkspaceSearch: vi.fn(),
  fetchWorkspaceSymbols: vi.fn(),
}));

vi.mock("../../context/ChatSessionContext", (): object => ({
  useOptionalChatSessionCatalog: (): StaleChatCatalog => ({
    activeProject: staleChatCatalog.activeProject,
  }),
}));

vi.mock("../cards/EditorDiffSurface", (): object => ({
  buildWorkspaceReplacePatchModel: (response: {
    readonly files: readonly { readonly path: string }[];
    readonly fileCount: number;
    readonly omittedFileCount: number;
    readonly truncated: boolean;
  }): object => ({
    patchId: "workspace-replace-preview",
    status: "previewed",
    provenance: { origin: "applied-patch" },
    files: response.files.map((file) => ({
      uri: file.path,
      displayPath: file.path,
      status: "modified",
      diffable: true,
      original: "before",
      modified: "after",
      language: "typescript",
      hasChanges: true,
      truncated: false,
    })),
    fileCount: response.files.length,
    totalFileCount: response.fileCount + response.omittedFileCount,
    omittedFileCount: response.omittedFileCount,
    createdCount: 0,
    modifiedCount: response.files.length,
    deletedCount: 0,
    binaryCount: 0,
    unsupportedCount: 0,
    truncated: response.truncated,
  }),
  default: ({
    actions,
    onApply,
  }: {
    readonly actions: { readonly canApply: boolean };
    readonly onApply?: (() => void) | undefined;
  }): ReactNode => (
    <div data-testid="replace-diff">
      <button type="button" disabled={!actions.canApply} onClick={onApply}>
        Diff apply
      </button>
    </div>
  ),
}));

const applyWorkspaceReplaceMock = vi.mocked(applyWorkspaceReplace);
const fetchFilesContentMock = vi.mocked(fetchFilesContent);
const fetchWorkspaceReplacePreviewMock = vi.mocked(fetchWorkspaceReplacePreview);
const fetchWorkspaceSearchMock = vi.mocked(fetchWorkspaceSearch);
const fetchWorkspaceSymbolsMock = vi.mocked(fetchWorkspaceSymbols);

const populatedResponse: WorkspaceSearchResponse = {
  results: [
    {
      path: "src/app.ts",
      lineRange: { startLine: 4, endLine: 4 },
      snippet: "const needle = true;",
      score: 0.98,
    },
    {
      path: "src/app.ts",
      lineRange: { startLine: 8, endLine: 8 },
      snippet: "return needle;",
      score: 0.92,
    },
    {
      path: "test/app.test.ts",
      lineRange: { startLine: 12, endLine: 13 },
      snippet: "expect(needle).toBe(true);",
      score: 0.86,
    },
  ],
  truncated: true,
  filesScanned: 6,
  elapsedMs: 14,
};

function renderPanel(openEditorFile = vi.fn()): ReturnType<typeof render> {
  return render(<SearchPanel root="/repo" openEditorFile={openEditorFile} />);
}

function FakeOpenBuffer({
  apply,
  path,
}: {
  readonly apply: WorkspaceReplaceOpenBufferApply;
  readonly path: string;
}): ReactNode {
  useRegisterWorkspaceReplaceBuffer("/repo", path, apply);
  return null;
}

async function searchFor(
  query: string,
  requestCount: () => number = (): number => fetchWorkspaceSearchMock.mock.calls.length,
): Promise<void> {
  const callsBeforeSearch = requestCount();
  fireEvent.change(screen.getByRole("searchbox", { name: "Search files and symbols" }), {
    target: { value: query },
  });
  await waitFor((): void => expect(requestCount()).toBeGreaterThan(callsBeforeSearch));
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject): void => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, reject, resolve };
}

function replacePreviewFor(
  replacement: string,
  baseHash = "a".repeat(64),
): WorkspaceReplacePreviewResponse {
  return {
    files: [
      {
        path: "src/app.ts",
        baseContentHash: baseHash,
        edits: [
          {
            range: { startLine: 1, startColumn: 7, endLine: 1, endColumn: 13 },
            originalText: "needle",
            newText: replacement,
          },
        ],
      },
    ],
    fileCount: 1,
    editCount: 1,
    truncated: false,
    omittedFileCount: 0,
    searchTruncationReasons: [],
  };
}

describe("SearchPanel", () => {
  it("takes the keyboard it was asked for before it had loaded", () => {
    requestWorkspaceSearchFocus();
    render(<SearchPanel root="/repo" />);
    expect(screen.getByRole("searchbox", { name: "Search files and symbols" })).toHaveFocus();
  });

  it("takes the keyboard once there is a workspace to search", () => {
    requestWorkspaceSearchFocus();
    const view = render(<SearchPanel />);
    const field = (): HTMLElement =>
      screen.getByRole("searchbox", { name: "Search files and symbols" });
    expect(field()).not.toHaveFocus();
    view.rerender(<SearchPanel root="/repo" />);
    expect(field()).toHaveFocus();
  });

  beforeEach(() => {
    fetchWorkspaceSearchMock.mockResolvedValue({
      results: [],
      truncated: false,
      filesScanned: 0,
      elapsedMs: 1,
    });
    fetchWorkspaceSymbolsMock.mockResolvedValue({
      results: [
        {
          symbol: "parseConfig",
          kind: "function",
          path: "src/app.ts",
          line: 7,
          score: 1,
        },
      ],
      truncated: false,
      filesScanned: 2,
      elapsedMs: 5,
    });
    fetchWorkspaceReplacePreviewMock.mockReset().mockResolvedValue(replacePreviewFor("thread"));
    fetchFilesContentMock.mockResolvedValue({
      root: "/repo",
      path: "src/app.ts",
      name: "app.ts",
      mime: "text/typescript",
      symlink: false,
      content: "const needle = true;\n",
      sizeBytes: 21,
      modifiedAt: 1,
      maxBytes: 262_144,
      extension: ".ts",
      session: {
        schemaVersion: "1",
        version: { sizeBytes: 21, modifiedAt: 1, contentHash: "b".repeat(64) },
      },
    });
    applyWorkspaceReplaceMock.mockResolvedValue({
      appliedCount: 1,
      conflictCount: 0,
      conflicts: [],
    });
  });

  afterEach((): void => {
    resetClientDiagnosticWriter();
    vi.clearAllMocks();
  });

  it("renders an interactive searchbox instead of the previous placeholder", (): void => {
    renderPanel();
    expect(screen.getByRole("searchbox", { name: "Search files and symbols" })).toBeEnabled();
    expect(screen.queryByText(/coming soon/i)).toBeNull();
  });

  it("fails visibly without a root instead of borrowing the active Chat project", async (): Promise<void> => {
    vi.useFakeTimers();
    try {
      render(<SearchPanel />);

      expect(screen.getByRole("searchbox", { name: "Search files and symbols" })).toBeDisabled();
      expect(screen.getByText("No workspace selected")).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("Select a workspace before searching.");

      await act(async (): Promise<void> => {
        await vi.runAllTimersAsync();
      });
      expect(fetchWorkspaceSearchMock).not.toHaveBeenCalled();
      expect(fetchWorkspaceReplacePreviewMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("debounces non-empty queries and posts to the workspace-search route wrapper", async () => {
    renderPanel();
    await searchFor("needle");

    await waitFor(() => expect(fetchWorkspaceSearchMock).toHaveBeenCalledTimes(1));
    expect(fetchWorkspaceSearchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        root: "/repo",
        query: "needle",
        mode: "literal",
        caseSensitive: false,
        includeGlobs: [],
        excludeGlobs: [],
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("sends regex, case, include, and exclude options with the request", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Regex" }));
    fireEvent.click(screen.getByLabelText("Case sensitive"));
    fireEvent.change(screen.getByLabelText("Include glob"), { target: { value: "src/**/*.ts" } });
    fireEvent.change(screen.getByLabelText("Exclude glob"), { target: { value: "dist/**" } });

    await searchFor("needle.*");

    await waitFor(() => expect(fetchWorkspaceSearchMock).toHaveBeenCalledTimes(1));
    expect(fetchWorkspaceSearchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "regex",
        caseSensitive: true,
        includeGlobs: ["src/**/*.ts"],
        excludeGlobs: ["dist/**"],
      }),
      expect.anything(),
    );
  });

  it("sends the whole-word toggle with text-search requests", async () => {
    renderPanel();
    fireEvent.click(screen.getByLabelText("Match whole word"));

    await searchFor("needle");

    await waitFor(() => expect(fetchWorkspaceSearchMock).toHaveBeenCalledTimes(1));
    expect(fetchWorkspaceSearchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ wholeWord: true }),
      expect.anything(),
    );
  });

  it("clearing glob fields returns to unfiltered requests for the same query", async () => {
    renderPanel();
    const include = screen.getByLabelText("Include glob");
    const exclude = screen.getByLabelText("Exclude glob");
    fireEvent.change(include, { target: { value: "src/**" } });
    fireEvent.change(exclude, { target: { value: "dist/**" } });
    await searchFor("needle");
    fireEvent.change(include, { target: { value: "" } });
    fireEvent.change(exclude, { target: { value: "" } });
    const searchbox = screen.getByRole("searchbox", { name: "Search files and symbols" });
    fireEvent.submit(searchbox.closest("form") as HTMLFormElement);

    await waitFor(() => expect(fetchWorkspaceSearchMock).toHaveBeenCalledTimes(2));
    expect(fetchWorkspaceSearchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeGlobs: [], excludeGlobs: [] }),
      undefined,
    );
  });

  it("shows a clear inline error for invalid regex without calling the route", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Regex" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search files and symbols" }), {
      target: { value: "[" },
    });

    await waitFor((): void => {
      expect(screen.getByRole("status")).toHaveTextContent("regular expression is not valid");
    });
    expect(fetchWorkspaceSearchMock).not.toHaveBeenCalled();
  });

  it("renders loading, zero-result, populated, and route-error states", async () => {
    let resolveSearch: ((value: WorkspaceSearchResponse) => void) | undefined;
    fetchWorkspaceSearchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSearch = resolve;
      }),
    );
    renderPanel();
    await searchFor("needle");
    expect(screen.getByRole("status")).toHaveTextContent("Searching workspace");

    await act(async () => resolveSearch?.(populatedResponse));
    expect(screen.getByText("src/app.ts")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Results were capped");

    fetchWorkspaceSearchMock.mockResolvedValueOnce({
      results: [],
      truncated: false,
      filesScanned: 2,
      elapsedMs: 3,
    });
    await searchFor("missing");
    await screen.findByText("No matching files found.");

    fetchWorkspaceSearchMock.mockRejectedValueOnce(new Error("Search route unavailable."));
    await searchFor("broken");
    await screen.findByText("Search route unavailable.");
  });

  it("groups results by file and opens matches at the exact line", async () => {
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    fetchWorkspaceSearchMock.mockResolvedValue(populatedResponse);
    renderPanel(openEditorFile);
    await searchFor("needle");

    expect(screen.getAllByText("src/app.ts")).toHaveLength(1);
    fireEvent.click(screen.getByText("return needle;"));

    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/repo",
      path: "src/app.ts",
      lineStart: 8,
      lineEnd: 8,
    });
  });

  it("supports roving keyboard navigation and Enter-to-open", async () => {
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    fetchWorkspaceSearchMock.mockResolvedValue(populatedResponse);
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    renderPanel(openEditorFile);
    await searchFor("needle");

    const listbox = screen.getByRole("listbox", { name: "Workspace search results" });
    const options = within(listbox).getAllByRole("option");
    options[0]?.focus();
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "Enter" });

    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/repo",
      path: "src/app.ts",
      lineStart: 8,
      lineEnd: 8,
    });
    rafSpy.mockRestore();
  });

  it.each([
    [
      "de",
      "replacement too large",
      "Der Ersatztext ist zu lang. Kürze ihn und versuche es erneut.",
    ],
    ["de", "query too long; replacement invalid", "Kürze den Suchbegriff. Prüfe den Ersatztext."],
    ["de", "query too long; src/main.ts", "query too long; src/main.ts"],
    ["en", "replacement too large", "The replacement is too long. Shorten it and try again."],
  ] as const)(
    "shows %s validation feedback for %s without moving focus",
    async (language, reason, expected) => {
      const locale = vi.spyOn(i18n, "useLocale").mockReturnValue(language);
      try {
        fetchWorkspaceReplacePreviewMock.mockRejectedValueOnce(new Error(reason));
        renderPanel();
        fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
        const preview = await screen.findByRole("button", {
          name: /Ersetzungsvorschau anzeigen|Preview replace/u,
        });
        preview.focus();
        fireEvent.click(preview);
        expect(await screen.findByText(expected)).toBeVisible();
        await waitFor(() => {
          expect(preview).toHaveFocus();
        });
      } finally {
        locale.mockRestore();
      }
    },
  );

  it("previews replace as a diff before explicit apply", async () => {
    renderPanel();
    fireEvent.click(screen.getByLabelText("Match whole word"));
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });

    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await screen.findByTestId("replace-diff");

    expect(fetchWorkspaceReplacePreviewMock).toHaveBeenCalledWith(
      expect.objectContaining({
        root: "/repo",
        query: "needle",
        replacement: "thread",
        wholeWord: true,
      }),
    );
    expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "unreviewed" } });
    expect(screen.queryByRole("button", { name: "Apply reviewed replace" })).toBeNull();
    expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    expect(screen.queryByTestId("replace-diff")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    fireEvent.click(await screen.findByRole("button", { name: "Apply reviewed replace" }));
    await waitFor(() => expect(applyWorkspaceReplaceMock).toHaveBeenCalledTimes(1));
    // The request sends one replacement and the reviewed file hashes, regardless of match count.
    expect(applyWorkspaceReplaceMock).toHaveBeenCalledWith({
      root: "/repo",
      query: "needle",
      mode: "literal",
      caseSensitive: false,
      wholeWord: true,
      replacement: "thread",
      files: [{ path: "src/app.ts", baseContentHash: "a".repeat(64) }],
    });
  });

  // #2906 round-3 review: response.truncated can be true while omittedFileCount stays 0 -- the
  // upstream search hit its own bound (e.g. "match-cap" mid-file) without a distinct matching file
  // being dropped. Before this fix the visible replace summary only ever mentioned omittedFileCount,
  // so this exact response shape read as a complete preview with no warning at all.
  it("warns that search did not scan every match when the response is truncated with zero omitted files", async (): Promise<void> => {
    fetchWorkspaceReplacePreviewMock.mockResolvedValueOnce({
      files: [
        {
          path: "src/app.ts",
          baseContentHash: "a".repeat(64),
          edits: [
            {
              range: { startLine: 1, startColumn: 7, endLine: 1, endColumn: 13 },
              originalText: "needle",
              newText: "thread",
            },
          ],
        },
      ],
      fileCount: 1,
      editCount: 1,
      truncated: true,
      omittedFileCount: 0,
      searchTruncationReasons: ["match-cap"],
    });
    renderPanel();
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });

    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));

    await screen.findByText(/Search did not scan every match/u);
  });

  it("keeps Preview replace actionable in Symbols", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Symbols" }));
    await searchFor("needle", () => fetchWorkspaceSymbolsMock.mock.calls.length);
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));

    expect(fetchWorkspaceReplacePreviewMock).toHaveBeenCalledWith(
      expect.objectContaining({ query: "needle", replacement: "thread" }),
    );
    await screen.findByRole("button", { name: "Apply reviewed replace" });
  });

  it("does not display a reviewed insertion against source that changed after preview", async () => {
    const pendingSource = deferred<Awaited<ReturnType<typeof fetchFilesContent>>>();
    const source = await fetchFilesContent("/repo", "src/app.ts");
    fetchFilesContentMock.mockClear();
    fetchFilesContentMock.mockReturnValueOnce(pendingSource.promise);
    fetchWorkspaceReplacePreviewMock.mockResolvedValueOnce({
      ...replacePreviewFor("thread"),
      files: [
        {
          path: "src/app.ts",
          baseContentHash: sha256Hex("const needle = true;\n"),
          edits: [
            {
              range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
              originalText: "",
              newText: "thread",
            },
          ],
        },
      ],
    });
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Regex" }));
    await searchFor("z*");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await waitFor(() => expect(fetchFilesContentMock).toHaveBeenCalledOnce());

    await act(async () =>
      pendingSource.resolve({ ...source, content: "// changed\n" + source.content }),
    );

    expect(screen.queryByTestId("replace-diff")).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply reviewed replace" })).toBeNull();
    expect(
      screen.getByText("A file changed after the replace preview. Preview the changes again."),
    ).toBeVisible();
  });

  it("keeps a changed root calm and another root actionable after an insertion preview", async () => {
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    fetchWorkspaceReplacePreviewMock.mockResolvedValueOnce({
      ...replacePreviewFor("thread"),
      files: [
        {
          path: "src/app.ts",
          baseContentHash: sha256Hex("The earlier version."),
          edits: [
            {
              range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
              originalText: "",
              newText: "thread",
            },
          ],
        },
      ],
    });
    render(
      <SearchPanel
        roots={[
          { id: "a", root: "/repo/a", label: "Root A" },
          { id: "b", root: "/repo/b", label: "Root B" },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Regex" }));
    await searchFor("z*");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));

    expect(
      await screen.findByRole("button", { name: "Apply reviewed replace in Root B" }),
    ).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Apply reviewed replace in Root A" })).toBeNull();
    const notice = screen.getByText(/Root A: A file changed after the replace preview/u);
    expect(notice.closest('[role="alert"]')).toBeNull();
    expect(notice).toBeInstanceOf(HTMLOutputElement);
    expect(diagnostic).toHaveBeenCalledWith(
      "Workspace navigation settled",
      expect.objectContaining({
        stageReport: expect.objectContaining({
          stage: "editor replace preview",
          navigationOutcome: "stale",
        }),
      }),
    );
  });

  it("tells the person to review unsaved editor changes after a live insertion conflict", async () => {
    const source = await fetchFilesContent("/repo", "src/app.ts");
    fetchWorkspaceReplacePreviewMock.mockResolvedValueOnce({
      ...replacePreviewFor("thread"),
      files: [
        {
          path: "src/app.ts",
          baseContentHash: sha256Hex(source.content),
          edits: [
            {
              range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
              originalText: "",
              newText: "thread",
            },
          ],
        },
      ],
    });
    const apply: WorkspaceReplaceOpenBufferApply = async () => ({
      status: "conflict",
      conflict: { path: "src/app.ts", reason: "write-conflict", detail: "buffer changed" },
    });
    render(
      <WorkspaceReplaceBufferProvider>
        <FakeOpenBuffer path="src/app.ts" apply={apply} />
        <SearchPanel root="/repo" />
      </WorkspaceReplaceBufferProvider>,
    );
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    fireEvent.click(await screen.findByRole("button", { name: "Apply reviewed replace" }));

    expect(
      await screen.findByText(/review and save any unsaved changes, then preview again/iu),
    ).toBeVisible();
    expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();
  });

  it("drops a pending replacement review when the replacement text changes", async () => {
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    const earlier = deferred<WorkspaceReplacePreviewResponse>();
    fetchWorkspaceReplacePreviewMock
      .mockReturnValueOnce(earlier.promise)
      .mockResolvedValueOnce(replacePreviewFor("fiber"));
    renderPanel();
    await searchFor("needle");
    const replacement = screen.getByLabelText("Replacement");
    const preview = screen.getByRole("button", { name: "Preview replace" });
    fireEvent.change(replacement, { target: { value: "thread" } });
    fireEvent.click(preview);
    expect(fetchWorkspaceReplacePreviewMock).toHaveBeenCalledWith(
      expect.objectContaining({ replacement: "thread" }),
    );

    fireEvent.change(replacement, { target: { value: "fiber" } });
    await act(async () => earlier.resolve(replacePreviewFor("thread")));

    expect(screen.queryByTestId("replace-diff")).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply reviewed replace" })).toBeNull();
    expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();
    expect(diagnostic).toHaveBeenCalledWith(
      "Workspace navigation settled",
      expect.objectContaining({
        stageReport: expect.objectContaining({
          stage: "editor replace preview",
          navigationOutcome: "stale",
        }),
      }),
    );

    fireEvent.click(preview);
    fireEvent.click(await screen.findByRole("button", { name: "Apply reviewed replace" }));
    await waitFor(() => {
      expect(applyWorkspaceReplaceMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          replacement: "fiber",
          files: [{ path: "src/app.ts", baseContentHash: "a".repeat(64) }],
        }),
      );
    });
  });

  it("drops a visible replacement review when the replacement text changes", async () => {
    renderPanel();
    await searchFor("needle");
    const replacement = screen.getByLabelText("Replacement");
    fireEvent.change(replacement, { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await screen.findByRole("button", { name: "Apply reviewed replace" });

    fireEvent.change(replacement, { target: { value: "fiber" } });

    expect(screen.queryByTestId("replace-diff")).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply reviewed replace" })).toBeNull();
  });

  it("keeps the newest replacement review when two requests use the same inputs", async () => {
    const earlier = deferred<WorkspaceReplacePreviewResponse>();
    const newer = replacePreviewFor("thread", "b".repeat(64));
    fetchWorkspaceReplacePreviewMock
      .mockReturnValueOnce(earlier.promise)
      .mockResolvedValueOnce(newer);
    renderPanel();
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    const preview = screen.getByRole("button", { name: "Preview replace" });
    fireEvent.click(preview);
    fireEvent.click(preview);
    await screen.findByRole("button", { name: "Apply reviewed replace" });

    await act(async () => earlier.resolve(replacePreviewFor("thread")));

    fireEvent.click(screen.getByRole("button", { name: "Apply reviewed replace" }));
    await waitFor(() => {
      expect(applyWorkspaceReplaceMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          files: [{ path: "src/app.ts", baseContentHash: "b".repeat(64) }],
        }),
      );
    });
  });

  it("keeps a new replacement review actionable after an older apply completes", async () => {
    const earlier = deferred<WorkspaceReplaceApplyResponse>();
    const newer = replacePreviewFor("fiber", "b".repeat(64));
    applyWorkspaceReplaceMock.mockReturnValueOnce(earlier.promise);
    fetchWorkspaceReplacePreviewMock
      .mockResolvedValueOnce(replacePreviewFor("thread"))
      .mockResolvedValueOnce(newer);
    renderPanel();
    await searchFor("needle");
    const replacement = screen.getByLabelText("Replacement");
    const preview = screen.getByRole("button", { name: "Preview replace" });
    fireEvent.change(replacement, { target: { value: "thread" } });
    fireEvent.click(preview);
    fireEvent.click(await screen.findByRole("button", { name: "Apply reviewed replace" }));
    await waitFor(() => expect(applyWorkspaceReplaceMock).toHaveBeenCalledOnce());

    fireEvent.change(replacement, { target: { value: "fiber" } });
    fireEvent.click(preview);
    await waitFor(() => expect(fetchWorkspaceReplacePreviewMock).toHaveBeenCalledTimes(2));
    await act(async () => earlier.resolve({ appliedCount: 1, conflictCount: 0, conflicts: [] }));

    const applyNew = await screen.findByRole("button", { name: "Apply reviewed replace" });
    expect(applyNew).toBeEnabled();
    fireEvent.click(applyNew);
    await waitFor(() => {
      expect(applyWorkspaceReplaceMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          replacement: "fiber",
          files: [{ path: "src/app.ts", baseContentHash: "b".repeat(64) }],
        }),
      );
    });
  });

  it("discards an existing replacement preview when the workspace root changes", async (): Promise<void> => {
    const view = render(<SearchPanel root="/repo/a" />);
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await screen.findByTestId("replace-diff");

    view.rerender(<SearchPanel root="/repo/b" />);

    expect(screen.queryByTestId("replace-diff")).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply reviewed replace" })).toBeNull();
    expect(screen.getByText("/repo/b")).toBeInTheDocument();
  });

  it("preserves controls but clears scoped results when manifest targets arrive", async (): Promise<void> => {
    const view = render(<SearchPanel root="/repo/a" />);
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.change(screen.getByLabelText("Include glob"), {
      target: { value: "src/**" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await screen.findByTestId("replace-diff");

    view.rerender(
      <SearchPanel
        root="/repo/a"
        roots={[
          { id: "a", root: "/repo/a", label: "Root A" },
          { id: "b", root: "/repo/b", label: "Root B" },
        ]}
      />,
    );

    expect(screen.getByRole("searchbox", { name: "Search files and symbols" })).toHaveValue(
      "needle",
    );
    expect(screen.getByLabelText("Replacement")).toHaveValue("thread");
    expect(screen.getByLabelText("Include glob")).toHaveValue("src/**");
    expect(screen.queryByTestId("replace-diff")).toBeNull();
    expect(screen.queryByRole("button", { name: /Apply reviewed replace/u })).toBeNull();
  });

  it("requires a fresh review after leaving and returning to the same folder set", async () => {
    const pending = deferred<WorkspaceReplacePreviewResponse>();
    fetchWorkspaceReplacePreviewMock.mockReturnValueOnce(pending.promise);
    const primary = { id: "a", root: "/repo/a", label: "Root A" };
    const secondary = { id: "b", root: "/repo/b", label: "Root B" };
    const panel = <SearchPanel root={primary.root} roots={[primary, secondary]} />;
    const view = render(panel);
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    const preview = screen.getByRole("button", { name: "Preview replace" });
    fireEvent.click(preview);
    await waitFor(() => expect(fetchWorkspaceReplacePreviewMock).toHaveBeenCalledOnce());
    view.rerender(<SearchPanel root={primary.root} roots={[primary]} />);
    view.rerender(panel);
    await act(async () => {
      pending.resolve(replacePreviewFor("thread"));
      await pending.promise;
    });

    const apply = { name: "Apply reviewed replace in Root A" };
    const stale = screen.queryByRole("button", apply);
    if (stale !== null) {
      fireEvent.click(stale);
      await act(async () => Promise.resolve());
    }
    expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId("replace-diff")).toHaveLength(0);
    expect(stale).toBeNull();

    fireEvent.click(preview);
    fireEvent.click(await screen.findByRole("button", apply));
    await waitFor(() => expect(applyWorkspaceReplaceMock).toHaveBeenCalledOnce());
  });

  it("ignores a replacement preview completed for pre-manifest targets", async (): Promise<void> => {
    const pending = deferred<WorkspaceReplacePreviewResponse>();
    fetchWorkspaceReplacePreviewMock.mockReturnValueOnce(pending.promise);
    const view = render(<SearchPanel root="/repo/a" />);
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await waitFor((): void => expect(fetchWorkspaceReplacePreviewMock).toHaveBeenCalledOnce());

    view.rerender(
      <SearchPanel
        root="/repo/a"
        roots={[
          { id: "a", root: "/repo/a", label: "Root A" },
          { id: "b", root: "/repo/b", label: "Root B" },
        ]}
      />,
    );
    await act(async (): Promise<void> => {
      pending.resolve({
        files: [],
        fileCount: 0,
        editCount: 0,
        truncated: false,
        omittedFileCount: 0,
        searchTruncationReasons: [],
      });
      await pending.promise;
    });

    expect(screen.getByRole("searchbox", { name: "Search files and symbols" })).toHaveValue(
      "needle",
    );
    expect(screen.queryByTestId("replace-diff")).toBeNull();
    expect(screen.queryByRole("button", { name: /Apply reviewed replace/u })).toBeNull();
    expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();
  });

  it("ignores a replacement preview that completes after the workspace root changes", async (): Promise<void> => {
    const pending = deferred<WorkspaceReplacePreviewResponse>();
    fetchWorkspaceReplacePreviewMock.mockReturnValueOnce(pending.promise);
    const view = render(<SearchPanel root="/repo/a" />);
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await waitFor((): void => expect(fetchWorkspaceReplacePreviewMock).toHaveBeenCalledOnce());

    view.rerender(<SearchPanel root="/repo/b" />);
    await act(async (): Promise<void> => {
      pending.resolve({
        files: [],
        fileCount: 0,
        editCount: 0,
        truncated: false,
        omittedFileCount: 0,
        searchTruncationReasons: [],
      });
      await pending.promise;
    });

    expect(screen.queryByTestId("replace-diff")).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply reviewed replace" })).toBeNull();
    expect(screen.getByText("/repo/b")).toBeInTheDocument();
    expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();
  });

  it("ignores source content resolved for obsolete replacement targets", async (): Promise<void> => {
    const pendingSource = deferred<Awaited<ReturnType<typeof fetchFilesContent>>>();
    fetchFilesContentMock.mockReturnValueOnce(pendingSource.promise);
    const view = render(<SearchPanel root="/repo/a" />);
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await waitFor((): void => expect(fetchFilesContentMock).toHaveBeenCalledOnce());

    view.rerender(
      <SearchPanel
        root="/repo/a"
        roots={[
          { id: "a", root: "/repo/a", label: "Root A" },
          { id: "b", root: "/repo/b", label: "Root B" },
        ]}
      />,
    );
    await act(async (): Promise<void> => {
      pendingSource.resolve({
        root: "/repo/a",
        path: "src/app.ts",
        name: "app.ts",
        mime: "text/typescript",
        symlink: false,
        content: "const needle = true;\n",
        sizeBytes: 21,
        modifiedAt: 1,
        maxBytes: 262_144,
        extension: ".ts",
        session: {
          schemaVersion: "1",
          version: { sizeBytes: 21, modifiedAt: 1, contentHash: "b".repeat(64) },
        },
      });
      await pendingSource.promise;
    });

    expect(screen.queryByTestId("replace-diff")).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply reviewed replace" })).toBeNull();
    expect(screen.queryByText(/preview failed/iu)).toBeNull();
  });

  it("ignores source content rejected for obsolete replacement targets", async (): Promise<void> => {
    const pendingSource = deferred<Awaited<ReturnType<typeof fetchFilesContent>>>();
    fetchFilesContentMock.mockReturnValueOnce(pendingSource.promise);
    const view = render(<SearchPanel root="/repo/a" />);
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await waitFor((): void => expect(fetchFilesContentMock).toHaveBeenCalledOnce());

    view.rerender(
      <SearchPanel
        root="/repo/a"
        roots={[
          { id: "a", root: "/repo/a", label: "Root A" },
          { id: "b", root: "/repo/b", label: "Root B" },
        ]}
      />,
    );
    const expectedRejection = expect(pendingSource.promise).rejects.toThrow(
      "Obsolete source failed.",
    );
    await act(async (): Promise<void> => {
      pendingSource.reject(new Error("Obsolete source failed."));
      await expectedRejection;
    });

    expect(screen.queryByText("Obsolete source failed.")).toBeNull();
    expect(screen.queryByTestId("replace-diff")).toBeNull();
  });

  it("does not publish an old apply completion into a replacement target scope", async (): Promise<void> => {
    const oldApply = deferred<WorkspaceReplaceApplyResponse>();
    applyWorkspaceReplaceMock
      .mockReturnValueOnce(oldApply.promise)
      .mockResolvedValueOnce({ appliedCount: 1, conflictCount: 0, conflicts: [] });
    const view = render(<SearchPanel root="/repo/a" />);
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await screen.findByTestId("replace-diff");
    fireEvent.click(screen.getByRole("button", { name: "Apply reviewed replace" }));
    await waitFor((): void => expect(applyWorkspaceReplaceMock).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "Apply reviewed replace" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Diff apply" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Diff apply" }));
    expect(applyWorkspaceReplaceMock).toHaveBeenCalledOnce();

    view.rerender(
      <SearchPanel
        root="/repo/a"
        roots={[
          { id: "a", root: "/repo/a", label: "Root A" },
          { id: "b", root: "/repo/b", label: "Root B" },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await screen.findByRole("button", { name: "Apply reviewed replace in Root B" });
    fireEvent.click(screen.getByRole("button", { name: "Apply reviewed replace in Root B" }));
    await screen.findByText("Root B: 1 files applied.");

    await act(async (): Promise<void> => {
      oldApply.resolve({
        appliedCount: 0,
        conflictCount: 1,
        conflicts: [
          {
            path: "src/app.ts",
            reason: "write-conflict",
            detail: "obsolete target changed",
          },
        ],
      });
      await oldApply.promise;
    });

    expect(screen.getByText("Root B: 1 files applied.")).toBeInTheDocument();
    expect(screen.queryByText(/obsolete target/iu)).toBeNull();
    expect(applyWorkspaceReplaceMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces replace preview failures without keeping a stale diff", async () => {
    fetchWorkspaceReplacePreviewMock.mockRejectedValueOnce(new Error("Replace preview denied."));
    renderPanel();
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });

    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));

    await screen.findByText("Replace preview denied.");
    expect(screen.queryByTestId("replace-diff")).toBeNull();
  });

  it("surfaces structured replace apply conflicts by file", async () => {
    applyWorkspaceReplaceMock.mockResolvedValueOnce({
      appliedCount: 0,
      conflictCount: 1,
      conflicts: [
        {
          path: "src/app.ts",
          reason: "write-conflict",
          detail: "content changed after preview",
        },
      ],
    });
    renderPanel();
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await screen.findByTestId("replace-diff");

    fireEvent.click(screen.getByRole("button", { name: "Apply reviewed replace" }));

    expect(
      await screen.findByText(
        "0 files applied. 1 files reported conflicts. Conflicts: src/app.ts (write-conflict).",
      ),
    ).toBeInTheDocument();
  });

  it("localizes a multi-root apply failure in the folder and the main status", async () => {
    const locale = vi.spyOn(i18n, "useLocale").mockReturnValue("de");
    try {
      applyWorkspaceReplaceMock.mockRejectedValueOnce(new Error("files too many"));
      render(
        <SearchPanel
          root="/repo/a"
          roots={[
            { id: "a", root: "/repo/a", label: "Root A" },
            { id: "b", root: "/repo/b", label: "Root B" },
          ]}
        />,
      );
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
      fireEvent.click(
        await screen.findByRole("button", { name: /Ersetzungsvorschau anzeigen|Preview replace/u }),
      );
      fireEvent.click(
        await screen.findByRole("button", {
          name: /Geprüfte Ersetzung in Root B anwenden|Apply reviewed replace in Root B/u,
        }),
      );
      expect(await screen.findByText("Wähle weniger Dateien aus.")).toBeVisible();
      expect(screen.getByText("Root B: Wähle weniger Dateien aus.")).toBeVisible();
    } finally {
      locale.mockRestore();
    }
  });

  it("surfaces replace apply route failures", async () => {
    applyWorkspaceReplaceMock.mockRejectedValueOnce(new Error("Replace apply unavailable."));
    renderPanel();
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await screen.findByTestId("replace-diff");

    fireEvent.click(screen.getByRole("button", { name: "Apply reviewed replace" }));

    expect(await screen.findByText("Replace apply unavailable.")).toBeInTheDocument();
  });

  it.each([
    ["applies reviewed replacements to open buffers before writing closed files", false],
    ["keeps files untouched when an open buffer returns no result", true],
  ] as const)("%s", async (_name, missing) => {
    const first = deferred<WorkspaceReplaceOpenBufferResult>();
    const openApply = vi.fn<WorkspaceReplaceOpenBufferApply>(() => first.promise);
    const laterOpenApply = vi.fn<WorkspaceReplaceOpenBufferApply>(() => ({
      status: "applied",
      path: "src/later.ts",
    }));
    fetchWorkspaceReplacePreviewMock.mockResolvedValue({
      files: [
        {
          path: "src/app.ts",
          baseContentHash: "a".repeat(64),
          edits: [
            {
              range: { startLine: 1, startColumn: 7, endLine: 1, endColumn: 13 },
              originalText: "needle",
              newText: "thread",
            },
          ],
        },
        {
          path: "src/later.ts",
          baseContentHash: "b".repeat(64),
          edits: [
            {
              range: { startLine: 1, startColumn: 7, endLine: 1, endColumn: 13 },
              originalText: "needle",
              newText: "thread",
            },
          ],
        },
        {
          path: "src/closed.ts",
          baseContentHash: "c".repeat(64),
          edits: [
            {
              range: { startLine: 1, startColumn: 8, endLine: 1, endColumn: 14 },
              originalText: "needle",
              newText: "thread",
            },
          ],
        },
      ],
      fileCount: 3,
      editCount: 3,
      truncated: false,
      omittedFileCount: 0,
      searchTruncationReasons: [],
    });
    fetchFilesContentMock.mockImplementation((_root, path) =>
      Promise.resolve({
        root: "/repo",
        path,
        name: path.split("/").at(-1) ?? path,
        mime: "text/typescript",
        symlink: false,
        content: "const needle = true;\n",
        sizeBytes: 21,
        modifiedAt: 1,
        maxBytes: 262_144,
        extension: ".ts",
        session: {
          schemaVersion: "1",
          version: { sizeBytes: 21, modifiedAt: 1, contentHash: "b".repeat(64) },
        },
      }),
    );
    applyWorkspaceReplaceMock.mockResolvedValue({
      appliedCount: 1,
      conflictCount: 0,
      conflicts: [],
    });
    render(
      <WorkspaceReplaceBufferProvider>
        <FakeOpenBuffer path="src/app.ts" apply={openApply} />
        <FakeOpenBuffer path="src/later.ts" apply={laterOpenApply} />
        <SearchPanel root="/repo" openEditorFile={vi.fn()} />
      </WorkspaceReplaceBufferProvider>,
    );
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));
    await screen.findByTestId("replace-diff");

    fireEvent.click(screen.getByRole("button", { name: "Apply reviewed replace" }));

    await waitFor(() => expect(openApply).toHaveBeenCalledTimes(1));
    expect(laterOpenApply).not.toHaveBeenCalled();
    expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();
    await act(async () =>
      first.resolve(missing ? (undefined as never) : { status: "applied", path: "src/app.ts" }),
    );
    if (missing) {
      expect(laterOpenApply).not.toHaveBeenCalled();
      expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();
      return;
    }
    expect(laterOpenApply).toHaveBeenCalledOnce();
    expect(applyWorkspaceReplaceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        root: "/repo",
        files: [expect.objectContaining({ path: "src/closed.ts" })],
      }),
    );
    await screen.findByText("3 files applied.");
  });

  it("searches workspace symbols and opens declarations through the existing result list", async () => {
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    renderPanel(openEditorFile);
    fireEvent.click(screen.getByRole("button", { name: "Symbols" }));
    await searchFor("parseConfig", (): number => fetchWorkspaceSymbolsMock.mock.calls.length);
    await screen.findByText("function parseConfig");

    expect(fetchWorkspaceSymbolsMock).toHaveBeenCalledWith(
      { root: "/repo", query: "parseConfig", maxResults: expect.any(Number) },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    fireEvent.click(screen.getByText("function parseConfig"));
    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/repo",
      path: "src/app.ts",
      lineStart: 7,
      lineEnd: 7,
    });
  });

  it("keeps a sparse root represented when a dominant root reaches the result cap", async () => {
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-1" }));
    const matches = (
      prefix: string,
      count: number,
      truncated: boolean,
    ): WorkspaceSearchResponse => ({
      results: Array.from({ length: count }, (_, index) => ({
        path: index === 0 ? "src/shared.ts" : `src/${prefix}-${String(index)}.ts`,
        lineRange: { startLine: index + 1, endLine: index + 1 },
        snippet: `${prefix} needle ${String(index)}`,
        score: index,
      })),
      truncated,
      filesScanned: count,
      elapsedMs: prefix === "a" ? 4 : 7,
    });
    fetchWorkspaceSearchMock.mockImplementation((request) => {
      if (request.root === "/repo/a") {
        return Promise.resolve(matches("a", WORKSPACE_SEARCH_MAX_RESULTS, true));
      }
      if (request.root === "/repo/b") return Promise.resolve(matches("b", 1, false));
      return Promise.reject(new Error("Root C is unreadable."));
    });
    render(
      <SearchPanel
        root="/repo/a"
        roots={[
          { id: "a", root: "/repo/a", label: "Root A" },
          { id: "b", root: "/repo/b", label: "Root B" },
          { id: "c", root: "/repo/c", label: "Root C" },
        ]}
        openEditorFile={openEditorFile}
      />,
    );

    await searchFor("needle");
    const options = await screen.findAllByRole("option");

    expect(options).toHaveLength(WORKSPACE_SEARCH_MAX_RESULTS);
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("capped per root");
    expect(screen.getByRole("alert")).toHaveTextContent("Root C: Root C is unreadable.");
    expect(screen.getByRole("group", { name: "Root A: src/shared.ts" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Root B: src/shared.ts" })).toBeInTheDocument();
    expect(screen.queryByText("a needle 199")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("b needle 0"));
    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/repo/b",
      path: "src/shared.ts",
      lineStart: 1,
      lineEnd: 1,
    });
    expect(fetchWorkspaceSearchMock).toHaveBeenCalledTimes(3);
    expect(fetchWorkspaceSearchMock).toHaveBeenCalledWith(
      expect.objectContaining({ root: "/repo/b", maxResults: WORKSPACE_SEARCH_MAX_RESULTS }),
      expect.anything(),
    );
  });

  it("previews and confirms cross-root replacement one root at a time", async () => {
    render(
      <SearchPanel
        root="/repo/a"
        roots={[
          { id: "a", root: "/repo/a", label: "Root A" },
          { id: "b", root: "/repo/b", label: "Root B" },
        ]}
      />,
    );
    await searchFor("needle");
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replace" }));

    await screen.findByRole("button", { name: "Apply reviewed replace in Root A" });
    expect(fetchWorkspaceReplacePreviewMock.mock.calls.map(([request]) => request.root)).toEqual([
      "/repo/a",
      "/repo/b",
    ]);
    expect(applyWorkspaceReplaceMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Apply reviewed replace in Root A" }));
    await waitFor(() => expect(applyWorkspaceReplaceMock).toHaveBeenCalledTimes(1));
    expect(applyWorkspaceReplaceMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ root: "/repo/a" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply reviewed replace in Root B" }));
    await waitFor(() => expect(applyWorkspaceReplaceMock).toHaveBeenCalledTimes(2));
    expect(applyWorkspaceReplaceMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ root: "/repo/b" }),
    );
  });
});
