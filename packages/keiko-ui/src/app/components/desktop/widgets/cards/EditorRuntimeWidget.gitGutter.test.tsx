import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { sha256Hex } from "../../hooks/canonical-voice-hasher-runtime";
import { axe } from "jest-axe";
import { type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { FilesContentResponse, LanguageServiceCapabilities } from "../../../../../lib/types";
import {
  ApiError,
  fetchEditorLanguageCapabilities,
  fetchFilesContent,
  fetchGitStatus,
  fetchGitDeliveryStage,
  fetchGitStructuredDiff,
  fetchGitBlame,
  saveFilesContent,
} from "../../../../../lib/api";
import type { EditorSurfaceProps } from "./EditorSurface";
import type { EditorDiffSurfaceProps } from "./EditorDiffSurface";
import EditorRuntimeWidget from "./EditorRuntimeWidget";
import { notifyGitRepositoryStateInvalidated } from "./git-repository-state-events";
import { WORKSPACE_FILE_MUTATED_EVENT, workspaceFileMutationDetail } from "./workspace-file-events";

vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));

vi.mock("../../../../../lib/api", async () => {
  const actual =
    await vi.importActual<typeof import("../../../../../lib/api")>("../../../../../lib/api");
  return {
    ...actual,
    fetchEditorLanguageCapabilities: vi.fn(),
    fetchFilesContent: vi.fn(),
    fetchGitStatus: vi.fn(),
    fetchGitStructuredDiff: vi.fn(),
    fetchGitDeliveryStage: vi.fn(),
    fetchGitBlame: vi.fn(),
    saveFilesContent: vi.fn(),
  };
});

vi.mock("./editorHotExitStore", () => ({
  readEditorHotExitSnapshot: vi.fn(() => Promise.resolve(null)),
  writeEditorHotExitSnapshot: vi.fn(() => Promise.resolve()),
  deleteEditorHotExitSnapshot: vi.fn(() => Promise.resolve()),
}));

const surface: { props: EditorSurfaceProps | null } = { props: null };

function retryCorrelation(operation: string): string | undefined {
  const attempt = vi
    .mocked(reportClientDiagnostic)
    .mock.calls.map(([, options]) => options?.gitRetryAttemptReport)
    .find((report) => report?.operation === operation);
  expect(attempt?.correlationId).toEqual(expect.any(String));
  return attempt?.correlationId;
}

function expectRetryOutcome(
  operation: string,
  outcome: string,
  correlationId: string | undefined,
): void {
  expect(reportClientDiagnostic).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      correlationId,
      gitClientOperation: expect.objectContaining({ operation, outcome }),
    }),
  );
}

// Lazily loaded editor chunks reach the `next/dynamic` stand-ins below in declaration order.
vi.mock(
  "@/lib/client-only-component",
  () => import("@/test-utils/client-only-component-via-dynamic"),
);
vi.mock("next/dynamic", () => {
  let index = 0;
  return {
    default: () => {
      if (index++ > 0) {
        return function EditorDiffSurfaceProbe(_props: EditorDiffSurfaceProps): ReactElement {
          return <div data-testid="editor-diff-surface" />;
        };
      }
      return function EditorSurfaceProbe(props: EditorSurfaceProps): ReactElement {
        surface.props = props;
        return <div data-testid="editor-surface" />;
      };
    },
  };
});

const VERSION = { sizeBytes: 17, modifiedAt: 1, contentHash: "a".repeat(64) };
const CAPABILITIES: LanguageServiceCapabilities = { schemaVersion: "1", providers: [] };

function fileResponse(
  content = "const value = 1;\n",
  root = "/repo",
  path = "src/app.ts",
): FilesContentResponse {
  return {
    root,
    path,
    name: path.split("/").at(-1) ?? path,
    sizeBytes: content.length,
    modifiedAt: 1,
    extension: "ts",
    mime: "text/plain",
    symlink: false,
    content,
    maxBytes: 1_000_000,
    session: { schemaVersion: "1", version: VERSION },
  };
}

const HUNK = {
  stageId: "a".repeat(64) + ":1",
  header: "@@ -1,1 +1,1 @@",
  oldStart: 1,
  oldCount: 1,
  newStart: 1,
  newCount: 1,
  lines: [{ kind: "add" as const, text: "const value = 1;", oldLine: null, newLine: 1 }],
  truncated: false,
};

function diff(scope: "staged" | "unstaged") {
  return {
    schemaVersion: "1" as const,
    scope,
    files: [
      {
        path: "src/app.ts",
        layer: scope === "staged" ? ("staged" as const) : ("worktree" as const),
        status: "modified" as const,
        binary: false,
        hunks: [HUNK],
        addedLines: 1,
        removedLines: 0,
        truncated: false,
      },
    ],
    truncated: false,
    totalFiles: 1,
    totalBytes: 10,
    maxBytes: 524288 as const,
    maxFiles: 400 as const,
  };
}

function cleanGitStatus(
  root: string,
  repositoryRoot = root,
): Awaited<ReturnType<typeof fetchGitStatus>> {
  return {
    schemaVersion: "1",
    root,
    ...(repositoryRoot === root ? {} : { repositoryRoot }),
    state: "available",
    available: true,
    detached: false,
    clean: true,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    changes: [],
    truncated: false,
    maxChanges: 500,
  };
}

async function renderEditor(content?: string): Promise<ReturnType<typeof render>> {
  vi.mocked(fetchFilesContent).mockResolvedValue(fileResponse(content));
  const rendered = render(
    <EditorRuntimeWidget windowId="git-gutter" root="/repo" file="src/app.ts" />,
  );
  await screen.findByTestId("editor-surface");
  return rendered;
}

async function renderEditorWithBlame(onOpenGitCommit = vi.fn()): Promise<ReturnType<typeof vi.fn>> {
  vi.mocked(fetchFilesContent).mockResolvedValue(fileResponse());
  render(
    <EditorRuntimeWidget
      windowId="blame"
      root="/repo"
      file="src/app.ts"
      onOpenGitCommit={onOpenGitCommit}
    />,
  );
  await screen.findByTestId("editor-surface");
  return onOpenGitCommit;
}

beforeEach(() => {
  vi.mocked(fetchEditorLanguageCapabilities).mockResolvedValue(CAPABILITIES);
  vi.mocked(fetchGitStatus).mockResolvedValue(cleanGitStatus("/repo"));
  vi.mocked(fetchGitStructuredDiff).mockImplementation(async ({ scope }) => diff(scope));
  vi.mocked(fetchGitBlame).mockResolvedValue({
    schemaVersion: "1",
    path: "src/app.ts",
    startLine: 1,
    lines: [
      {
        line: 1,
        commitHash: "a".repeat(40),
        author: "Ada",
        authorTime: "2026-06-10T10:00:00Z",
        summary: "Explain line",
      },
    ],
    truncated: false,
    totalLines: 1,
    totalBytes: 80,
    maxBytes: 262_144,
    maxLines: 2_000,
  });
});

afterEach(() => {
  surface.props = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function statusSettlements(): unknown[] {
  return vi
    .mocked(reportClientDiagnostic)
    .mock.calls.map(([, options]) => options)
    .filter((options) => options?.gitClientOperation?.operation === "status-read");
}

function emptyGitEditorResponse(url: URL): object {
  if (url.pathname.endsWith("/blame")) {
    return {
      schemaVersion: "1",
      path: "src/app.ts",
      startLine: 1,
      lines: [],
      truncated: false,
      totalLines: 0,
      totalBytes: 0,
      maxBytes: 262_144,
      maxLines: 2_000,
    };
  }
  const scope = url.searchParams.get("scope") === "staged" ? "staged" : "unstaged";
  return { ...diff(scope), files: [], totalFiles: 0, totalBytes: 0 };
}

describe("EditorRuntimeWidget Git gutter", () => {
  it.each([true, false])(
    "marks only the citation whose digest matches this editor buffer (%s)",
    async (matches) => {
      const text = "line\n".repeat(149) + "here";
      const hash = sha256Hex(text);
      const response = fileResponse(text);
      vi.mocked(fetchFilesContent).mockResolvedValue({
        ...response,
        session: { ...response.session, version: { ...VERSION, contentHash: hash } },
      });
      const expected = matches ? hash : "0".repeat(64);
      render(
        <EditorRuntimeWidget
          windowId="git-gutter"
          root="/repo"
          file="src/app.ts"
          revealLineStart={150}
          revealLineEnd={150}
          revealRequestId="citation-150"
          revealContentHash={expected}
        />,
      );
      await screen.findByTestId("editor-surface");
      if (matches) {
        await waitFor(() =>
          expect(surface.props?.revealRequest).toMatchObject({
            id: "citation-150",
            range: { start: { line: 149, column: 0 }, end: { line: 149, column: 0 } },
          }),
        );
      } else {
        expect(await screen.findByText(/changed since|seit dieser Antwort/u)).toBeInTheDocument();
        expect(surface.props?.revealRequest).toBeUndefined();
      }
    },
  );

  it("delivers a new same-file debug line after outline navigation and accepts the next outline jump", async () => {
    const view = await renderEditor();
    const props = { windowId: "git-gutter", root: "/repo", file: "src/app.ts" };
    const outline = {
      id: "outline:1",
      file: props.file,
      range: { start: { line: 2, column: 0 }, end: { line: 2, column: 1 } },
    };
    view.rerender(<EditorRuntimeWidget {...props} outlineRevealRequest={outline} />);
    expect(surface.props?.revealRequest?.id).toBe("outline:1");
    const frame = { revealLineStart: 5, revealLineEnd: 5, revealRequestId: "debug:2" };
    view.rerender(<EditorRuntimeWidget {...props} outlineRevealRequest={outline} {...frame} />);
    expect(surface.props?.revealRequest).toMatchObject({
      id: "debug:2",
      range: { start: { line: 4, column: 0 } },
    });
    view.rerender(
      <EditorRuntimeWidget
        {...props}
        outlineRevealRequest={{ ...outline, id: "outline:3" }}
        {...frame}
      />,
    );
    expect(surface.props?.revealRequest?.id).toBe("outline:3");
  });

  it("keeps the latest jump of a file after another file was shown", async () => {
    const view = await renderEditor();
    const props = { windowId: "git-gutter", root: "/repo", file: "src/app.ts" };
    const line = { revealLineStart: 5, revealLineEnd: 5, revealRequestId: "search:1" };
    const outline = {
      id: "outline:2",
      file: props.file,
      range: { start: { line: 2, column: 0 }, end: { line: 2, column: 1 } },
    };
    view.rerender(<EditorRuntimeWidget {...props} {...line} />);
    expect(surface.props?.revealRequest?.id).toBe("search:1");
    const jumped = <EditorRuntimeWidget {...props} {...line} outlineRevealRequest={outline} />;
    view.rerender(jumped);
    expect(surface.props?.revealRequest?.id).toBe("outline:2");

    view.rerender(<EditorRuntimeWidget {...props} file="src/other.ts" />);
    await waitFor(() => expect(surface.props?.revealRequest).toBeUndefined());
    view.rerender(jumped);
    await waitFor(() => expect(surface.props?.revealRequest?.id).toBe("outline:2"));
  });

  it("rechecks a timed-out repository status without requesting blame", async () => {
    vi.mocked(fetchGitStatus).mockResolvedValueOnce({
      ...cleanGitStatus("/repo"),
      state: "error",
      available: false,
      reason: "timeout",
    });
    await renderEditorWithBlame();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(/Git took too long/)).toBeNull());
    expect(fetchGitStatus).toHaveBeenCalledTimes(2);
    const correlationId = retryCorrelation("status-read");
    expect(fetchGitStatus).toHaveBeenLastCalledWith("/repo", {
      signal: expect.any(AbortSignal),
      correlationId,
    });
    expectRetryOutcome("status-read", "retry-recovered", correlationId);
    expect(fetchGitBlame).not.toHaveBeenCalled();
  });

  it("keeps the editor Retry focused and busy until its newest read ends", async () => {
    const timedOut = {
      ...cleanGitStatus("/repo"),
      state: "error" as const,
      available: false,
      reason: "timeout" as const,
    };
    type Status = Awaited<ReturnType<typeof fetchGitStatus>>;
    const settle: ((status: Status) => void)[] = [];
    const pendingStatus = (): Promise<Status> =>
      new Promise((resolve) => {
        settle.push(resolve);
      });
    vi.mocked(fetchGitStatus)
      .mockResolvedValueOnce(timedOut)
      .mockImplementationOnce(pendingStatus)
      .mockImplementationOnce(pendingStatus)
      .mockResolvedValueOnce(cleanGitStatus("/repo"));
    await renderEditor();
    const retry = await screen.findByRole("button", { name: "Retry" });
    retry.focus();
    fireEvent.click(retry);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(retry);
    expect(fetchGitStatus).toHaveBeenCalledTimes(2);

    // A refresh replaces the running read. The replaced answer arrives late and ends nothing.
    act(() => {
      notifyGitRepositoryStateInvalidated("/repo");
    });
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(3));
    await act(async () => {
      settle[0]?.(cleanGitStatus("/repo"));
    });
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    const correlationId = retryCorrelation("status-read");
    expect(statusSettlements()).toEqual([
      expect.objectContaining({
        correlationId,
        gitClientOperation: { operation: "status-read", outcome: "retry-superseded" },
      }),
    ]);

    await act(async () => {
      settle[1]?.(timedOut);
    });
    expect(retry).toHaveFocus();
    expect(retry).not.toHaveAttribute("aria-disabled");
    fireEvent.click(retry);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
  });

  it("offers a quiet retry for an editor gutter read deadline", async () => {
    await renderEditor();
    vi.mocked(fetchGitStructuredDiff).mockRejectedValueOnce(
      new ApiError("GIT_READ_TIMEOUT", "internal", 504),
    );
    const nonce = surface.props?.gitGutterRefreshNonce ?? 0;
    await act(async () => {
      await expect(
        surface.props?.editorGitGutter?.resolve(new AbortController().signal),
      ).rejects.toMatchObject({ code: "GIT_READ_TIMEOUT" });
    });
    expect(screen.getByText(/Git took too long/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(surface.props?.gitGutterRefreshNonce).toBe(nonce + 1);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveAttribute("aria-disabled", "true");

    const correlationId = retryCorrelation("diff-read");
    vi.mocked(fetchGitStructuredDiff).mockRejectedValueOnce(
      new ApiError("GIT_READ_TIMEOUT", "internal", 504),
    );
    const { signal } = new AbortController();
    await act(async () => {
      await expect(surface.props?.editorGitGutter?.resolve(signal)).rejects.toMatchObject({
        code: "GIT_READ_TIMEOUT",
      });
    });
    expect(fetchGitStructuredDiff).toHaveBeenNthCalledWith(
      3,
      { root: "/repo", path: "src/app.ts", scope: "staged" },
      signal,
      correlationId,
    );
    expect(fetchGitStructuredDiff).toHaveBeenLastCalledWith(
      { root: "/repo", path: "src/app.ts", scope: "unstaged" },
      signal,
      correlationId,
    );
    expectRetryOutcome("diff-read", "retry-failed", correlationId);

    vi.mocked(fetchGitStructuredDiff).mockRejectedValueOnce(new Error("Read failed"));
    await act(async () => {
      await expect(surface.props?.editorGitGutter?.resolve(signal)).rejects.toThrow("Read failed");
    });
    expect(screen.getByRole("button", { name: "Retry" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await act(async () => {
      await surface.props?.editorGitGutter?.resolve(signal);
    });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("retries blame only while the same annotation request remains active", async () => {
    await renderEditorWithBlame();
    const retry = vi.fn();
    const blame = surface.props?.editorBlame;
    const timeout = async (controller: AbortController): Promise<void> => {
      vi.mocked(fetchGitBlame).mockRejectedValueOnce(
        new ApiError("GIT_READ_TIMEOUT", "internal", 504),
      );
      await act(async () => {
        await expect(blame?.resolve(controller.signal, retry)).rejects.toMatchObject({
          code: "GIT_READ_TIMEOUT",
        });
      });
      expect(screen.getByText(/Git took too long/)).toBeInTheDocument();
    };
    const first = new AbortController();
    await timeout(first);
    await act(async () => first.abort());
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(retry).not.toHaveBeenCalled();
    await timeout(new AbortController());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledOnce();
    const correlationId = retryCorrelation("blame-read");
    const { signal } = new AbortController();
    await act(async () => {
      await blame?.resolve(signal, retry);
    });
    expect(fetchGitBlame).toHaveBeenLastCalledWith(
      expect.objectContaining({ root: "/repo", path: "src/app.ts" }),
      signal,
      correlationId,
    );
    expectRetryOutcome("blame-read", "retry-recovered", correlationId);
  });

  it.each([
    ["diff-read", "unavailable", "retry-failed"],
    ["diff-read", "empty", "retry-recovered"],
    ["blame-read", "unavailable", "retry-failed"],
    ["blame-read", "empty", "retry-recovered"],
  ] as const)("logs %s with %s result as %s", async (operation, state, outcome) => {
    await renderEditorWithBlame();
    const retry = vi.fn();
    const resolve = (signal: AbortSignal): Promise<unknown> | undefined =>
      operation === "diff-read"
        ? surface.props?.editorGitGutter?.resolve(signal)
        : surface.props?.editorBlame?.resolve(signal, retry);
    const browserApi =
      await vi.importActual<typeof import("../../../../../lib/api")>("../../../../../lib/api");
    const unavailable = state === "unavailable";
    const fetchMock = vi.fn((path: string) => {
      const url = new URL(path, "http://localhost");
      const marked = unavailable && url.searchParams.get("scope") !== "staged";
      return Promise.resolve(
        Response.json(emptyGitEditorResponse(url), {
          headers: marked ? { "X-Keiko-Git-Read-Unavailable": "1" } : {},
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const deadline = new ApiError("GIT_READ_TIMEOUT", "internal", 504);
    vi.mocked(fetchGitStructuredDiff).mockImplementation(browserApi.fetchGitStructuredDiff);
    vi.mocked(fetchGitBlame).mockImplementation(browserApi.fetchGitBlame);
    if (operation === "diff-read")
      vi.mocked(fetchGitStructuredDiff).mockRejectedValueOnce(deadline);
    else vi.mocked(fetchGitBlame).mockRejectedValueOnce(deadline);
    await act(async () => {
      await expect(resolve(new AbortController().signal)).rejects.toBe(deadline);
    });
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    const correlationId = retryCorrelation(operation);
    await act(async () => {
      await resolve(new AbortController().signal);
    });

    if (operation === "diff-read") {
      expect(screen.queryByRole("button", { name: "Retry" }) !== null).toBe(unavailable);
    }
    const settlements = vi
      .mocked(reportClientDiagnostic)
      .mock.calls.map(([, options]) => options)
      .filter((options) => options?.gitClientOperation?.operation === operation);
    expect(settlements).toEqual([
      expect.objectContaining({
        correlationId,
        gitClientOperation: { operation, outcome },
        ...(unavailable ? { errorKind: "unavailable" } : {}),
      }),
    ]);
  });

  it("records a manual status retry as superseded when its editor closes", async () => {
    vi.mocked(fetchGitStatus)
      .mockResolvedValueOnce({
        ...cleanGitStatus("/repo"),
        state: "error",
        available: false,
        reason: "timeout",
      })
      .mockReturnValueOnce(new Promise(() => undefined));
    const view = await renderEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
    const correlationId = retryCorrelation("status-read");

    view.unmount();

    expectRetryOutcome("status-read", "retry-superseded", correlationId);
  });

  it("opens the active file diff in the root-bound internal Git Client", async () => {
    const onOpenGitDiff = vi.fn();
    vi.mocked(fetchFilesContent).mockResolvedValue(fileResponse());
    render(
      <EditorRuntimeWidget
        windowId="git-diff-navigation"
        root="/repo"
        file="src/app.ts"
        onOpenGitDiff={onOpenGitDiff}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Show this file's diff in Git" }));

    expect(onOpenGitDiff).toHaveBeenCalledWith("/repo", "src/app.ts");
  });

  it("wires live merge-conflict status and an accessible tab badge without saving", async () => {
    const { container } = await renderEditor(
      "<<<<<<< ours\nleft\n=======\nright\n>>>>>>> theirs\n",
    );
    expect(surface.props?.editorConflicts).toBeDefined();

    act(() => surface.props?.editorConflicts?.onChange(2, false));

    expect(screen.getByRole("tab", { name: "src/app.ts, 2 merge conflicts" })).toHaveAttribute(
      "data-merge-conflicts",
      "2",
    );
    expect(screen.getByTestId("editor-status-bar-live")).toHaveTextContent("2 merge conflicts");
    expect(saveFilesContent).not.toHaveBeenCalled();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("reads staged and unstaged once per gutter refresh and never from content changes", async () => {
    await renderEditor();
    const gutter = surface.props?.editorGitGutter;
    expect(gutter).toBeDefined();
    // KEIKO-0897: the resolver signature now carries an AbortSignal; hand the test a fresh
    // controller signal so the type matches the production port.
    const controller = new AbortController();
    await gutter?.resolve(controller.signal);
    expect(fetchGitStructuredDiff).toHaveBeenCalledTimes(2);
    // #2906 review (comment 3865167732): the resolver used to be `async () => ...`, so TypeScript
    // silently permitted it to ignore the signal it was given -- refresh/dispose only suppressed
    // the stale result on arrival and left both requests running underneath it. Both hops must
    // now receive the EXACT signal the resolver itself was called with.
    expect(fetchGitStructuredDiff).toHaveBeenCalledWith(
      { root: "/repo", path: "src/app.ts", scope: "staged" },
      controller.signal,
    );
    expect(fetchGitStructuredDiff).toHaveBeenCalledWith(
      { root: "/repo", path: "src/app.ts", scope: "unstaged" },
      controller.signal,
    );

    act(() => {
      surface.props?.onContentChange({ text: "typed", sizeBytes: 5 }, "human");
    });
    expect(fetchGitStructuredDiff).toHaveBeenCalledTimes(2);
  });

  it("increments the refresh trigger after a successful save", async () => {
    const mutation = vi.fn<(event: Event) => void>();
    window.addEventListener(WORKSPACE_FILE_MUTATED_EVENT, mutation, { once: true });
    vi.mocked(saveFilesContent).mockResolvedValue({
      ...fileResponse("typed"),
      content: "typed",
      sizeBytes: 5,
      session: { schemaVersion: "1", version: { ...VERSION, sizeBytes: 5 } },
    });
    await renderEditor();
    const initial = surface.props?.gitGutterRefreshNonce ?? 0;
    act(() => {
      surface.props?.onContentChange({ text: "typed", sizeBytes: 5 }, "human");
    });
    const request = {
      identity: surface.props?.fileModel.identity ?? {
        uri: "/repo/src/app.ts",
        language: "typescript" as const,
        version: 0,
      },
      content: {
        relativePath: "src/app.ts",
        text: "typed",
        sizeBytes: 5,
        truncated: false,
      },
      expectedSavedVersion: 0,
    };
    act(() => surface.props?.onSaveRequested(request));
    await waitFor(() => expect(surface.props?.gitGutterRefreshNonce).toBe(initial + 1));
    expect(mutation).toHaveBeenCalledOnce();
    expect(
      workspaceFileMutationDetail(mutation.mock.calls[0]?.[0] ?? new Event("missing")),
    ).toMatchObject({
      root: "/repo",
      repositoryRoot: "/repo",
      relativePath: "src/app.ts",
      provenance: "local",
    });
  });

  it("refreshes Git projections for requested and canonical repository roots", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValue(
      fileResponse(undefined, "/repo/project", "src/app.ts"),
    );
    vi.mocked(fetchGitStatus).mockResolvedValue(cleanGitStatus("/repo/project", "/repo"));
    render(
      <EditorRuntimeWidget windowId="git-invalidation" root="/repo/project" file="src/app.ts" />,
    );
    await screen.findByTestId("editor-surface");
    const initial = surface.props?.gitGutterRefreshNonce ?? 0;

    act(() => notifyGitRepositoryStateInvalidated("/other"));
    expect(surface.props?.gitGutterRefreshNonce).toBe(initial);

    act(() => notifyGitRepositoryStateInvalidated("/repo/project"));
    await waitFor(() => expect(surface.props?.gitGutterRefreshNonce).toBe(initial + 1));

    act(() => notifyGitRepositoryStateInvalidated("/repo"));
    await waitFor(() => expect(surface.props?.gitGutterRefreshNonce).toBe(initial + 2));
  });

  it("does not match the previous canonical root after switching repositories", async (): Promise<void> => {
    let resolveRepositoryAStatus!: (status: Awaited<ReturnType<typeof fetchGitStatus>>) => void;
    const repositoryAStatus = new Promise<Awaited<ReturnType<typeof fetchGitStatus>>>(
      (resolve): void => {
        resolveRepositoryAStatus = resolve;
      },
    );
    let resolveRepositoryBStatus!: (status: Awaited<ReturnType<typeof fetchGitStatus>>) => void;
    const repositoryBStatus = new Promise<Awaited<ReturnType<typeof fetchGitStatus>>>(
      (resolve): void => {
        resolveRepositoryBStatus = resolve;
      },
    );
    vi.mocked(fetchFilesContent).mockImplementation(
      async (requestedRoot, path): Promise<FilesContentResponse> =>
        fileResponse(undefined, requestedRoot, path),
    );
    vi.mocked(fetchGitStatus).mockImplementation(
      (requestedRoot): ReturnType<typeof fetchGitStatus> =>
        requestedRoot === "/repo-a" ? repositoryAStatus : repositoryBStatus,
    );
    const rendered = render(
      <EditorRuntimeWidget windowId="git-switch" root="/repo-a" file="src/app.ts" />,
    );
    await screen.findByTestId("editor-surface");
    await act(async (): Promise<void> => {
      resolveRepositoryAStatus(cleanGitStatus("/repo-a", "/canonical/repo-a"));
      await repositoryAStatus;
    });
    const initial = surface.props?.gitGutterRefreshNonce ?? 0;

    act((): void => notifyGitRepositoryStateInvalidated("/canonical/repo-a"));
    await waitFor((): void => expect(surface.props?.gitGutterRefreshNonce).toBe(initial + 1));

    rendered.rerender(
      <EditorRuntimeWidget windowId="git-switch" root="/repo-b" file="src/app.ts" />,
    );
    await waitFor((): void =>
      expect(fetchGitStatus).toHaveBeenCalledWith("/repo-b", { signal: expect.any(AbortSignal) }),
    );
    const switched = surface.props?.gitGutterRefreshNonce ?? 0;
    act((): void => notifyGitRepositoryStateInvalidated("/canonical/repo-a"));
    expect(surface.props?.gitGutterRefreshNonce).toBe(switched);

    await act(async (): Promise<void> => {
      resolveRepositoryBStatus(cleanGitStatus("/repo-b", "/canonical/repo-b"));
      await repositoryBStatus;
    });
  });

  it("opens and dismisses the localized shared hunk peek", async () => {
    await renderEditor();
    act(() => surface.props?.editorGitGutter?.onPeek({ hunk: HUNK, layer: "unstaged" }));
    expect(await screen.findByRole("dialog")).toHaveAccessibleName(
      "Change preview: src/app.ts, Unstaged change",
    );
    expect(screen.getByRole("button", { name: "Stage hunk" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Close change preview" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("sends the one preview selector and refreshes the index on success", async () => {
    await renderEditor();
    vi.mocked(fetchGitDeliveryStage).mockResolvedValueOnce({
      schemaVersion: "1",
      actionKind: "stage",
      status: "succeeded",
    });
    act(() => surface.props?.editorGitGutter?.onPeek({ hunk: HUNK, layer: "unstaged" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stage hunk" }));
    await waitFor(() => expect(screen.queryByTestId("editor-git-hunk-peek")).toBeNull());
    expect(fetchGitDeliveryStage).toHaveBeenCalledExactlyOnceWith({
      projectId: "/repo",
      pathspecs: ["src/app.ts"],
      includeUntracked: false,
      hunkId: HUNK.stageId,
    });
  });

  it("keeps a refused selection visible and never stages another layer", async () => {
    await renderEditor();
    vi.mocked(fetchGitDeliveryStage).mockResolvedValueOnce({
      schemaVersion: "1",
      actionKind: "stage",
      status: "blocked",
    });
    act(() => surface.props?.editorGitGutter?.onPeek({ hunk: HUNK, layer: "staged" }));
    expect(screen.queryByRole("button", { name: "Stage hunk" })).toBeNull();
    act(() => surface.props?.editorGitGutter?.onPeek({ hunk: HUNK, layer: "unstaged" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stage hunk" }));
    expect(await screen.findByText(/Could not stage this hunk/u)).toBeInTheDocument();
    expect(screen.getByTestId("editor-git-hunk-peek")).toBeInTheDocument();
    expect(fetchGitDeliveryStage).toHaveBeenCalledTimes(1);
  });

  it("does not expose gutter work for a degraded large file", async () => {
    await renderEditor("line\n".repeat(10_001));
    expect(surface.props?.editorGitGutter).toBeUndefined();
    expect(surface.props?.editorConflicts).toBeUndefined();
    expect(fetchGitStructuredDiff).not.toHaveBeenCalled();
  });

  it("clears stale conflict state when the editor enters degraded large-file mode", async () => {
    const rendered = await renderEditor("<<<<<<< ours\nleft\n=======\nright\n>>>>>>> theirs\n");
    act(() => surface.props?.editorConflicts?.onChange(2, true));
    expect(screen.getByRole("tab", { name: "src/app.ts, 2 merge conflicts" })).toBeInTheDocument();

    vi.mocked(fetchFilesContent).mockResolvedValue(fileResponse("line\n".repeat(10_001)));
    rendered.rerender(
      <EditorRuntimeWidget windowId="git-gutter" root="/repo" file="src/large.ts" />,
    );

    await waitFor(() => expect(surface.props?.editorConflicts).toBeUndefined());
    expect(screen.getByRole("tab", { name: "src/large.ts" })).toHaveAttribute(
      "data-merge-conflicts",
      "0",
    );
    expect(screen.getByTestId("editor-status-bar-live")).not.toHaveTextContent("merge conflict");
  });

  it("keeps blame strictly on demand and links only the selected root and commit", async () => {
    const onOpenGitCommit = await renderEditorWithBlame();
    expect(fetchGitBlame).not.toHaveBeenCalled();
    const blame = surface.props?.editorBlame;
    expect(blame).toBeDefined();
    const { signal } = new AbortController();
    await blame?.resolve(signal);
    expect(fetchGitBlame).toHaveBeenCalledWith(
      { root: "/repo", path: "src/app.ts", startLine: 1, maxLines: 2_000 },
      signal,
    );
    blame?.onCommit("a".repeat(40));
    expect(onOpenGitCommit).toHaveBeenCalledWith("/repo", "a".repeat(40));
  });

  it("ends the repository status request when the editor closes", async () => {
    vi.mocked(fetchGitStatus).mockReturnValue(new Promise(() => undefined));
    const view = await renderEditor();
    const signal = vi.mocked(fetchGitStatus).mock.calls.at(-1)?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    view.unmount();
    expect(signal?.aborted).toBe(true);
  });

  it("does not expose blame in degraded mode", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValue(fileResponse("line\n".repeat(10_001)));
    render(
      <EditorRuntimeWidget
        windowId="blame-degraded"
        root="/repo"
        file="src/app.ts"
        onOpenGitCommit={vi.fn()}
      />,
    );
    await screen.findByTestId("editor-surface");
    expect(surface.props?.editorBlame).toBeUndefined();
    expect(fetchGitBlame).not.toHaveBeenCalled();
  });

  it("keeps the blame-capable editor surface axe-clean", async () => {
    const { container } = render(
      <EditorRuntimeWidget
        windowId="blame-a11y"
        root="/repo"
        file="src/app.ts"
        onOpenGitCommit={vi.fn()}
      />,
    );
    await screen.findByTestId("editor-surface");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("drops a blame response after the active root and file change", async () => {
    let finish = (_response: Awaited<ReturnType<typeof fetchGitBlame>>): void => undefined;
    vi.mocked(fetchGitBlame).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.mocked(fetchFilesContent).mockImplementation(async (root, path) =>
      fileResponse("const value = 1;\n", root, path),
    );
    const view = render(
      <EditorRuntimeWidget
        windowId="blame-stale"
        root="/repo"
        file="src/app.ts"
        onOpenGitCommit={vi.fn()}
      />,
    );
    await screen.findByTestId("editor-surface");
    const pending = surface.props?.editorBlame?.resolve();
    view.rerender(
      <EditorRuntimeWidget
        windowId="blame-stale"
        root="/other"
        file="src/other.ts"
        onOpenGitCommit={vi.fn()}
      />,
    );
    finish({
      schemaVersion: "1",
      path: "src/app.ts",
      startLine: 1,
      lines: [],
      truncated: false,
      totalLines: 0,
      totalBytes: 0,
      maxBytes: 262_144,
      maxLines: 2_000,
    });
    await expect(pending).resolves.toBeNull();
  });
});
