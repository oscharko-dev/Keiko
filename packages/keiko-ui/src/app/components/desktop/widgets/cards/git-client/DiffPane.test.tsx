// Behavioural unit tests for the DiffPane (Issue #1575, Epic #1571).
// Covers the staged/worktree scope toggle and the empty / loading / error / truncated / binary /
// no-diff states the issue requires the diff surface to represent clearly.

import { ApiError, fetchGitStructuredDiff } from "@/lib/api";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitEditorDiffFile, GitEditorDiffResponse } from "@oscharko-dev/keiko-contracts";
import type { GitDiffScope } from "@/lib/types";
import {
  redeemCodingAppSessionPairingNavigation,
  type CodingAppSessionPairingSeams,
} from "@/lib/coding-app-session-client";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import type { GitClientSeam } from "./git-client-seam";
import { DiffPane } from "./DiffPane";
import selectableTextStyles from "../shared/selectableText.module.css";

function selectableTextClass(name: keyof typeof selectableTextStyles): string {
  const value = selectableTextStyles[name];
  if (value === undefined) throw new Error(`missing selectableText CSS module class ${name}`);
  return value;
}

function makeDiffFile(overrides: Partial<GitEditorDiffFile> = {}): GitEditorDiffFile {
  return {
    path: "src/index.ts",
    layer: "worktree",
    status: "modified",
    binary: false,
    hunks: [
      {
        header: "@@ -7,1 +7,1 @@",
        oldStart: 7,
        oldCount: 1,
        newStart: 7,
        newCount: 1,
        lines: [
          { kind: "del", oldLine: 7, newLine: null, text: "const a = 1;" },
          { kind: "add", oldLine: null, newLine: 7, text: "const a = 2;" },
        ],
        truncated: false,
      },
    ],
    addedLines: 1,
    removedLines: 1,
    truncated: false,
    ...overrides,
  };
}

function makeDiffResponse(
  files: readonly GitEditorDiffFile[] = [],
  overrides: Partial<GitEditorDiffResponse> = {},
): GitEditorDiffResponse {
  return {
    schemaVersion: "1",
    scope: "unstaged",
    files,
    truncated: false,
    totalFiles: files.length,
    totalBytes: 256,
    maxBytes: 524288,
    maxFiles: 400,
    ...overrides,
  };
}

function makeSeam(overrides: Partial<GitClientSeam> = {}): GitClientSeam {
  const ok = { schemaVersion: "1" as const, status: "succeeded" as const, actionKind: "x" };
  return {
    listRepositories: vi.fn(async () => ({ projects: [] })),
    registerRepository: vi.fn<GitClientSeam["registerRepository"]>(),
    reconnectRepository: vi.fn<GitClientSeam["reconnectRepository"]>(),
    cloneRepository: vi.fn<GitClientSeam["cloneRepository"]>(),
    initializeRepository: vi.fn<GitClientSeam["initializeRepository"]>(),
    listBranches: vi.fn<GitClientSeam["listBranches"]>(),
    getSummary: vi.fn<GitClientSeam["getSummary"]>(),
    getHistory: vi.fn<GitClientSeam["getHistory"]>(),
    getRemotes: vi.fn<GitClientSeam["getRemotes"]>(),
    getStatus: vi.fn<GitClientSeam["getStatus"]>(),
    getDiff: vi.fn<GitClientSeam["getDiff"]>(),
    getStructuredDiff: vi.fn(async () => makeDiffResponse()),
    branchCreate: vi.fn<GitClientSeam["branchCreate"]>(async () => ok),
    branchSwitch: vi.fn<GitClientSeam["branchSwitch"]>(async () => ok),
    stage: vi.fn<GitClientSeam["stage"]>(async () => ok),
    unstage: vi.fn<GitClientSeam["unstage"]>(async () => ok),
    commitPreview: vi.fn<GitClientSeam["commitPreview"]>(),
    commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => ({
      schemaVersion: "1",
      status: "succeeded",
      source: "model",
      suggestedMessage: "chore: update staged changes\n\nBody.",
      summary: { stagedFileCount: 1, areaCount: 1, areas: ["src"], touchesTests: false },
    })),
    commitExecute: vi.fn<GitClientSeam["commitExecute"]>(async () => ok),
    commitPropose: vi.fn<GitClientSeam["commitPropose"]>(async () => ok),
    syncPreview: vi.fn<GitClientSeam["syncPreview"]>(),
    syncExecute: vi.fn<GitClientSeam["syncExecute"]>(),
    pushPreview: vi.fn<GitClientSeam["pushPreview"]>(),
    pushExecute: vi.fn<GitClientSeam["pushExecute"]>(async () => ok),
    pushPropose: vi.fn<GitClientSeam["pushPropose"]>(async () => ok),
    prPreview: vi.fn<GitClientSeam["prPreview"]>(),
    prApprove: vi.fn<GitClientSeam["prApprove"]>(),
    prExecute: vi.fn<GitClientSeam["prExecute"]>(),
    prDescriptionPreview: vi.fn<GitClientSeam["prDescriptionPreview"]>(),
    prDescriptionApprove: vi.fn<GitClientSeam["prDescriptionApprove"]>(),
    prDescriptionApply: vi.fn<GitClientSeam["prDescriptionApply"]>(),
    prDescriptionStatus: vi.fn<GitClientSeam["prDescriptionStatus"]>(),
    mergePreview: vi.fn<GitClientSeam["mergePreview"]>(),
    mergeApprove: vi.fn<GitClientSeam["mergeApprove"]>(),
    mergeExecute: vi.fn<GitClientSeam["mergeExecute"]>(),
    ...overrides,
  };
}

function renderPane(props: Partial<Parameters<typeof DiffPane>[0]> = {}): {
  readonly client: GitClientSeam;
  readonly onScopeChange: ReturnType<typeof vi.fn<(scope: GitDiffScope) => void>>;
} {
  const onScopeChange = vi.fn<(scope: GitDiffScope) => void>();
  const client = props.client ?? makeSeam();
  render(
    <DiffPane
      client={client}
      repositoryRoot="/repos/alpha"
      selectedChangePath="src/index.ts"
      selectedCommit={null}
      scope="worktree"
      onScopeChange={onScopeChange}
      revision={0}
      {...props}
    />,
  );
  return { client, onScopeChange };
}

afterEach(() => {
  resetClientDiagnosticWriter();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("DiffPane — states", () => {
  it("shows the empty prompt when no change is selected", () => {
    renderPane({ selectedChangePath: null });
    expect(screen.getByText("Select a change to view its diff.")).toBeInTheDocument();
  });

  it("shows a loading state while the diff is in flight", async () => {
    let resolve!: (v: GitEditorDiffResponse) => void;
    const pending = new Promise<GitEditorDiffResponse>((res) => {
      resolve = res;
    });
    const seen: string[] = [];
    const observe = (node: HTMLElement | null): void => {
      if (node !== null) seen.push(node.textContent ?? "");
    };
    render(
      <div ref={observe}>
        <DiffPane
          client={makeSeam({ getStructuredDiff: vi.fn(() => pending) })}
          repositoryRoot="/repos/alpha"
          selectedChangePath="a.txt"
          selectedCommit={null}
          scope="worktree"
          conflicted
          onScopeChange={vi.fn()}
          revision={0}
        />
      </div>,
    );
    expect(seen.join("")).toContain("Loading diff…");
    expect(seen.join("")).not.toContain("no lines to compare");

    expect(await screen.findByText("Loading diff…")).toBeInTheDocument();
    act(() => resolve(makeDiffResponse()));
  });

  // Git compares a deleted or binary side with nothing; "no diff content" hid the conflict.
  it("says why a file in conflict has no lines to show, and what to do", async () => {
    renderPane({ conflicted: true });
    expect(await screen.findByText(/^This file is still in conflict/u)).toHaveTextContent(
      "Keep the version you want, then stage the file.",
    );
    expect(screen.queryByText("No diff content for this change.")).not.toBeInTheDocument();
  });

  it("retries a timed-out structured diff for the selected file and scope", async () => {
    const getStructuredDiff = vi
      .fn<GitClientSeam["getStructuredDiff"]>()
      .mockRejectedValueOnce(new ApiError("GIT_READ_TIMEOUT", "server detail", 504))
      .mockResolvedValueOnce(makeDiffResponse());
    renderPane({ client: makeSeam({ getStructuredDiff }) });
    expect(
      (await screen.findByText("Git took too long, so Keiko stopped.")).closest("output"),
    ).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Retry/ }));
    expect(await screen.findByText("No diff content for this change.")).toBeInTheDocument();
    // The retry asks for the same diff and sends its own id with the request.
    expect(getStructuredDiff.mock.calls[1]).toEqual([
      ...(getStructuredDiff.mock.calls[0] ?? []),
      undefined,
      expect.any(String),
    ]);
  });

  it("reports a failed Git command as an alert and clears it after a successful retry", async () => {
    const getStructuredDiff = vi
      .fn<GitClientSeam["getStructuredDiff"]>()
      .mockRejectedValueOnce(new ApiError("GIT_DIFF_FAILED", "Git diff failed.", 500))
      .mockResolvedValueOnce(makeDiffResponse());
    renderPane({ client: makeSeam({ getStructuredDiff }) });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("GIT_DIFF_FAILED");
    expect(screen.queryByText("This diff is unavailable")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Retry/ }));
    expect(await screen.findByText("No diff content for this change.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows an error state when the diff request rejects", async () => {
    renderPane({
      client: makeSeam({
        getStructuredDiff: vi.fn(async () => {
          throw new Error("diff failed");
        }),
      }),
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("diff failed");
  });

  // FU-1222-06.3 and FU-1222-02.3: a rejected diff read can be repeated without losing the focus.
  it("offers Retry after a rejected diff read and keeps it focused while reading", async () => {
    const getStructuredDiff = vi
      .fn<GitClientSeam["getStructuredDiff"]>()
      .mockRejectedValueOnce(new Error("diff failed"))
      .mockImplementation(() => new Promise(() => undefined));
    renderPane({ client: makeSeam({ getStructuredDiff }) });
    const retry = await screen.findByRole("button", { name: "Retry: Compare changes" });
    retry.focus();

    fireEvent.click(retry);

    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(retry).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("diff failed");
    fireEvent.click(retry);
    expect(getStructuredDiff).toHaveBeenCalledTimes(2);
  });

  it.each([
    { marked: true, outcome: "retry-failed", shown: "This diff is unavailable" },
    {
      marked: false,
      outcome: "retry-recovered",
      shown: "No diff content for this change.",
    },
  ])("records a repeated diff marked unavailable: $marked as $outcome", async (example) => {
    const recorded = vi.fn();
    setClientDiagnosticWriter(recorded);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(makeDiffResponse(), {
          headers: example.marked ? { "X-Keiko-Git-Read-Unavailable": "1" } : {},
        }),
      ),
    );
    const getStructuredDiff = vi
      .fn<GitClientSeam["getStructuredDiff"]>()
      .mockRejectedValueOnce(new Error("diff failed"))
      .mockImplementation(fetchGitStructuredDiff);
    renderPane({ client: makeSeam({ getStructuredDiff }) });
    fireEvent.click(await screen.findByRole("button", { name: "Retry: Compare changes" }));

    expect(await screen.findByText(example.shown)).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: "Retry: Compare changes" })).toHaveLength(
      example.marked ? 1 : 0,
    );
    expect(recorded).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        gitClientOperation: { operation: "diff-read", outcome: example.outcome },
      }),
    );
    if (example.marked) {
      const again = screen.getByRole("button", { name: "Retry: Compare changes" });
      getStructuredDiff.mockReturnValueOnce(new Promise(() => undefined));
      again.focus();
      fireEvent.click(again);
      expect(again).toHaveFocus();
      expect(again).toHaveAttribute("aria-busy", "true");
      const notice = screen.getByText(example.shown).closest("section");
      expect(notice).toHaveTextContent("This repository cannot be read at the moment.");
      // Nothing failed, so it is not red (design-system/git-window.html#reads).
      expect(notice).toHaveAttribute("data-tone", "info");
      expect(screen.getByText(example.shown).closest("output")).not.toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    }
  });

  it("shows the no-diff state for an empty diff", async () => {
    renderPane({ client: makeSeam({ getStructuredDiff: vi.fn(async () => makeDiffResponse()) }) });
    expect(await screen.findByText("No diff content for this change.")).toBeInTheDocument();
  });

  it("shows a binary-file notice instead of attempting to render a hunk", async () => {
    renderPane({
      client: makeSeam({
        getStructuredDiff: vi.fn(async () =>
          makeDiffResponse([makeDiffFile({ path: "img.png", binary: true, hunks: [] })]),
        ),
      }),
    });
    expect(await screen.findByText("Binary file — no text diff to display.")).toBeInTheDocument();
  });

  it("renders a metadata line (e.g. a no-newline marker) with no gutter sign and the default label", async () => {
    // gutterSign only special-cases "add"/"del"/"ctx"; a "meta" line (the diff-metadata kind used
    // for "\ No newline at end of file") falls through to its default "" gutter sign.
    renderPane({
      client: makeSeam({
        getStructuredDiff: vi.fn(async () =>
          makeDiffResponse([
            makeDiffFile({
              hunks: [
                {
                  header: "@@ -7,1 +7,1 @@",
                  oldStart: 7,
                  oldCount: 1,
                  newStart: 7,
                  newCount: 1,
                  lines: [
                    { kind: "add", oldLine: null, newLine: 7, text: "const a = 2;" },
                    {
                      kind: "meta",
                      oldLine: null,
                      newLine: null,
                      text: "\\ No newline at end of file",
                    },
                  ],
                  truncated: false,
                },
              ],
            }),
          ]),
        ),
      }),
    });

    const metaText = await screen.findByText("\\ No newline at end of file");
    expect(screen.getByText("Diff metadata")).toBeInTheDocument();
    expect(metaText.closest(".rv-line")?.querySelector(".rv-gutter")).toHaveTextContent("");
  });

  it("#3386: makes the shared diff viewport keyboard reachable and reports only the routine stage", async () => {
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    try {
      renderPane({
        client: makeSeam({
          getStructuredDiff: vi.fn(async () => makeDiffResponse([makeDiffFile()])),
        }),
      });
      const header = await screen.findByLabelText("Hunk header @@ -7,1 +7,1 @@");
      const body = header.closest(".rv-code");
      expect(body).toHaveAttribute("tabindex", "0");
      if (body === null) throw new Error("Expected the diff viewport");
      fireEvent.focus(body);
      expect(writer).toHaveBeenCalledWith(
        "[keiko] shared diff viewport focused",
        expect.objectContaining({
          stageReport: {
            stage: "diff viewport focus",
            phase: "settled",
            ordinal: 1,
            durationMs: 0,
          },
        }),
      );
      expect(JSON.stringify(writer.mock.calls)).not.toContain("src/index.ts");
      expect(JSON.stringify(writer.mock.calls)).not.toContain("const a =");
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("issue #2710 — makes the diff body selectable while gutters and sr-only labels opt back out", async () => {
    renderPane({
      client: makeSeam({
        getStructuredDiff: vi.fn(async () => makeDiffResponse([makeDiffFile()])),
      }),
    });

    const hunkHeader = await screen.findByLabelText("Hunk header @@ -7,1 +7,1 @@");
    const diffBody = hunkHeader.closest(".rv-code");
    expect(diffBody).not.toBeNull();
    // The interaction guards' embedded-text-surface contract, same as the file
    // preview and diff-view panes elsewhere (issue #2710).
    expect(diffBody).toHaveAttribute("data-text-selectable", "true");
    expect(diffBody).toHaveClass(selectableTextClass("cmp-selectable-text"));

    // Review finding on #3305 — the hunk-header sr-only label sits directly in the
    // selectable .rv-code body (same as the per-line sr-only label below), so a
    // copied range must not be able to pull in its visually hidden "Hunk header"
    // text either.
    expect(hunkHeader.querySelector(".rv-sr-only")).toHaveClass(
      selectableTextClass("cmp-selectable-text-chrome"),
    );

    // A copied range must carry only the source text: line-number gutters, the
    // +/- sign gutter, and the visually hidden per-line kind label all opt back
    // out of selection so they cannot land inside a pasted diff line.
    const line = (diffBody as HTMLElement).querySelector(".rv-add");
    expect(line).not.toBeNull();
    expect(line?.querySelector(".rv-num-new")).toHaveClass(
      selectableTextClass("cmp-selectable-text-chrome"),
    );
    expect(line?.querySelector(".rv-gutter")).toHaveClass(
      selectableTextClass("cmp-selectable-text-chrome"),
    );
    expect(line?.querySelector(".rv-sr-only")).toHaveClass(
      selectableTextClass("cmp-selectable-text-chrome"),
    );
  });

  it("surfaces a truncated diff with a clear notice", async () => {
    renderPane({
      client: makeSeam({
        getStructuredDiff: vi.fn(async () =>
          makeDiffResponse([makeDiffFile({ truncated: true })], { truncated: true }),
        ),
      }),
    });
    expect(
      await screen.findByText(/This diff is large and has been truncated at 524,288 bytes/u),
    ).toBeInTheDocument();
  });

  it("speaks German around a truncated diff, numbers included", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      render(
        <I18nProvider>
          <DiffPane
            client={makeSeam({
              getStructuredDiff: vi.fn(async () =>
                makeDiffResponse([makeDiffFile({ truncated: true })], { truncated: true }),
              ),
            })}
            repositoryRoot="/repos/alpha"
            selectedChangePath="src/index.ts"
            selectedCommit={null}
            scope="worktree"
            onScopeChange={vi.fn()}
            revision={0}
          />
        </I18nProvider>,
      );
      expect(
        await screen.findByText(
          "Dieser Diff ist groß und wurde bei 524.288 Bytes oder 400 Dateien gekürzt.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByText("Geänderte Datei")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Arbeitsverzeichnis" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Vorgemerkt" })).toBeInTheDocument();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
});

describe("DiffPane — scope controls", () => {
  it("fetches the diff with the active scope", async () => {
    const { client } = renderPane({ scope: "staged" });
    await waitFor(() =>
      expect(client.getStructuredDiff).toHaveBeenCalledWith({
        root: "/repos/alpha",
        path: "src/index.ts",
        scope: "staged",
      }),
    );
  });

  it("renders a Worktree/Staged toggle reflecting the active scope", () => {
    renderPane({ scope: "worktree" });
    const group = screen.getByRole("group", { name: "Diff scope" });
    expect(within(group).getByRole("button", { name: "Worktree" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(group).getByRole("button", { name: "Staged" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("reports a scope change when the Staged tab is pressed", () => {
    const { onScopeChange } = renderPane({ scope: "worktree" });
    fireEvent.click(screen.getByRole("button", { name: "Staged" }));
    expect(onScopeChange).toHaveBeenCalledWith("staged");
  });
});

describe("DiffPane — structured navigation", () => {
  it("reveals the selected file at the first added line from the matching structured hunk", async () => {
    const onRevealFile = vi.fn();
    renderPane({
      client: makeSeam({
        getStructuredDiff: vi.fn(async () => makeDiffResponse([makeDiffFile()])),
      }),
      revealRequestId: 1,
      onRevealFile,
    });

    await waitFor(() => expect(onRevealFile).toHaveBeenCalledWith("src/index.ts", 7));
  });

  it("drops a late response after the selected path changes", async () => {
    let resolveOld!: (value: GitEditorDiffResponse) => void;
    const oldResponse = new Promise<GitEditorDiffResponse>((resolve) => {
      resolveOld = resolve;
    });
    const getStructuredDiff = vi
      .fn<GitClientSeam["getStructuredDiff"]>()
      .mockReturnValueOnce(oldResponse)
      .mockResolvedValueOnce(makeDiffResponse([makeDiffFile({ path: "src/new.ts" })]));
    const onRevealFile = vi.fn();
    const { rerender } = render(
      <DiffPane
        client={makeSeam({ getStructuredDiff })}
        repositoryRoot="/repos/alpha"
        selectedChangePath="src/old.ts"
        selectedCommit={null}
        scope="worktree"
        onScopeChange={vi.fn()}
        revealRequestId={1}
        onRevealFile={onRevealFile}
        revision={0}
      />,
    );

    rerender(
      <DiffPane
        client={makeSeam({ getStructuredDiff })}
        repositoryRoot="/repos/alpha"
        selectedChangePath="src/new.ts"
        selectedCommit={null}
        scope="worktree"
        onScopeChange={vi.fn()}
        revealRequestId={2}
        onRevealFile={onRevealFile}
        revision={0}
      />,
    );
    await waitFor(() => expect(onRevealFile).toHaveBeenCalledWith("src/new.ts", 7));
    act(() => resolveOld(makeDiffResponse([makeDiffFile({ path: "src/old.ts" })])));

    expect(onRevealFile).toHaveBeenCalledTimes(1);
  });

  it("keeps the structured binary and truncation surface axe-clean", async () => {
    const { container } = render(
      <DiffPane
        client={makeSeam({
          getStructuredDiff: vi.fn(async () =>
            makeDiffResponse(
              [makeDiffFile({ path: "asset.bin", binary: true, hunks: [], truncated: true })],
              { truncated: true },
            ),
          ),
        })}
        repositoryRoot="/repos/alpha"
        selectedChangePath="asset.bin"
        selectedCommit={null}
        scope="worktree"
        onScopeChange={vi.fn()}
        revision={0}
      />,
    );
    await screen.findByText("Binary file — no text diff to display.");

    expect(await axe(container)).toHaveNoViolations();
  });
});

// A launcher re-pair that arrives without a page load (F65): a fragment, and a pair endpoint that
// acknowledges it.
const REPAIR_SEAMS: CodingAppSessionPairingSeams = {
  readFragment: (): string =>
    encodeCodingAppSessionPairingFragment({
      requestId: "req_diff-re-pair",
      issuedAtMs: 1,
      claim: "d".repeat(64),
    }),
  stripFragment: (): void => undefined,
  postPairing: (): Promise<unknown> => Promise.resolve({ schemaVersion: "1" }),
};

// PR #3452 review: a diff of a managed task workspace is answered only for a paired browser, so the
// selected change's diff is read again once a re-pair arrives without a page load.
describe("DiffPane after a re-pair without a page load (F65)", () => {
  it("reads the selected change's diff again", async () => {
    const { client } = renderPane();
    await waitFor(() => expect(client.getStructuredDiff).toHaveBeenCalledTimes(1));

    await act(async () => {
      await redeemCodingAppSessionPairingNavigation(REPAIR_SEAMS);
    });

    await waitFor(() => expect(client.getStructuredDiff).toHaveBeenCalledTimes(2));
  });
});
