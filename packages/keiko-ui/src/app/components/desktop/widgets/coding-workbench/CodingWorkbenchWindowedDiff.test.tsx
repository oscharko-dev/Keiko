import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES } from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import {
  isClientDiagnosticIngestRequest,
  isClientStageIngestRequest,
  CLIENT_CODING_WORKBENCH_DIFF_SURFACES,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  reportClientDiagnostic,
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import {
  fanOutClientDiagnostic,
  resetClientDiagnosticPostStateForTests,
} from "@/lib/install-client-diagnostics";
import type { CodingWorkbenchChangesetReview } from "@/lib/useCodingWorkbenchEditorBridge";

import { parseUnifiedDiff, type DiffParseResult } from "../cards/shared/diffParser";
import {
  DIFF_WINDOW_PAGE_ROWS,
  DIFF_WINDOW_THRESHOLD_ROWS,
  diffFileMetrics,
  totalDiffRows,
} from "../cards/shared/diffWindow";
import { diffLabels } from "./CodingWorkbenchChanges";
import { CodingWorkbenchDiffFiles } from "./CodingWorkbenchWindowedDiff";
import { DiffBlockView } from "./CodingWorkbenchRichContent";
import { ChangesetReviewPanel } from "./CodingWorkbenchWindow";
import { CodingWorkbenchOpenFileProvider } from "./codingWorkbenchOpenFile";
import { CodingWorkbenchLineCommentProvider } from "./codingWorkbenchLineComment";
import type { OpenEditorFileRequest, OpenEditorFileResult } from "../../hooks/useWorkspace.types";
import { translateCodingWorkbench } from "./coding-workbench-i18n";

const labels = diffLabels((key, values) => translateCodingWorkbench("en", key, values));

// A unified diff of `fileCount` files, each `hunksPerFile` hunks of `linesPerHunk` lines (one
// deletion, one context line and the rest additions). Deterministic and self-contained.
function syntheticPatch(
  fileCount: number,
  hunksPerFile: number,
  linesPerHunk: number,
  padding = 24,
): string {
  const out: string[] = [];
  for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
    const path = `src/generated/module-${String(fileIndex).padStart(3, "0")}.ts`;
    out.push(`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`);
    for (let hunkIndex = 0; hunkIndex < hunksPerFile; hunkIndex += 1) {
      const start = hunkIndex * 1_000 + 1;
      out.push(`@@ -${String(start)},2 +${String(start)},${String(linesPerHunk)} @@`);
      out.push(` const context_${String(hunkIndex)} = ${"c".repeat(padding)};`);
      out.push(`-const removed_${String(hunkIndex)} = ${"r".repeat(padding)};`);
      for (let line = 2; line < linesPerHunk; line += 1) {
        out.push(`+const added_${String(hunkIndex)}_${String(line)} = ${"a".repeat(padding)};`);
      }
    }
  }
  return `${out.join("\n")}\n`;
}

function parse(raw: string, maxBytes = EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES): DiffParseResult {
  return parseUnifiedDiff(raw, { maxBytes });
}

function visibleRows(container: HTMLElement): number {
  return container.querySelectorAll(".rv-line").length;
}

describe("CodingWorkbenchDiffFiles (#4108)", () => {
  it("renders a small diff in full with no windowing chrome", () => {
    const { files } = parse(syntheticPatch(2, 2, 20));
    const { container } = render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={files}
        idPrefix="t-small"
        labels={labels}
      />,
    );
    expect(container.querySelectorAll("section")).toHaveLength(2);
    expect(visibleRows(container)).toBe(2 * 2 * 20);
    expect(screen.queryByRole("group", { name: "Pages of this file" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Files in this diff" })).toBeNull();
  });

  it("shows a large diff one file and one page at a time with a visible notice", () => {
    // 3 files x 3 hunks x 700 lines = 6,300 rows, above the threshold.
    const { files } = parse(syntheticPatch(3, 3, 700));
    const rows = files.reduce((sum, file) => sum + diffFileMetrics(file).rows, 0);
    expect(rows).toBeGreaterThan(DIFF_WINDOW_THRESHOLD_ROWS);
    const { container } = render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={files}
        idPrefix="t-large"
        labels={labels}
      />,
    );

    expect(container.querySelectorAll("section")).toHaveLength(1);
    expect(visibleRows(container)).toBeLessThanOrEqual(DIFF_WINDOW_PAGE_ROWS + 3);
    // Nothing is hidden silently: the totals, the position and every file are on screen.
    expect(screen.getByText(/This diff is large: 6,300 lines in 3 files/u)).toBeTruthy();
    const list = screen.getByRole("list", { name: "Files in this diff" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toMatch(/module-000\.ts/u);
    expect(items[0]?.textContent).toMatch(/\+2,094 −3 · [\d.]+ KB · 2,100 lines/u);
    expect(screen.getByRole("status").textContent).toBe("File 1 of 3, lines 1 to 1,000 of 2,100");
  });

  it("reaches every line of a file through its pages and never shows more than a page", async () => {
    const user = userEvent.setup();
    const { files } = parse(syntheticPatch(1, 3, 1_000));
    const { container } = render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={files}
        idPrefix="t-pages"
        labels={labels}
      />,
    );
    let total = 0;
    for (let page = 1; page <= 3; page += 1) {
      expect(screen.getAllByText(`Page ${String(page)} of 3`).length).toBeGreaterThan(0);
      expect(visibleRows(container)).toBeLessThanOrEqual(DIFF_WINDOW_PAGE_ROWS + 3);
      total += container.querySelectorAll(".rv-line.rv-add, .rv-line.rv-del, .rv-line").length;
      const next = screen.getAllByRole("button", { name: "Next lines" })[0];
      if (next === undefined) throw new Error("expected a next control");
      if (page < 3) await user.click(next);
    }
    expect(total).toBeGreaterThanOrEqual(3_000);
  });

  it("keeps keyboard focus on the page control and ignores the exhausted direction", async () => {
    const user = userEvent.setup();
    const { files } = parse(syntheticPatch(1, 3, 1_000));
    render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={files}
        idPrefix="t-key"
        labels={labels}
      />,
    );
    const next = screen.getAllByRole("button", { name: "Next lines" })[0];
    const previous = screen.getAllByRole("button", { name: "Previous lines" })[0];
    if (next === undefined || previous === undefined) throw new Error("expected page controls");
    expect(previous.getAttribute("aria-disabled")).toBe("true");

    next.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");

    expect(document.activeElement).toBe(next);
    expect(screen.getByRole("status").textContent).toBe(
      "File 1 of 1, lines 2,001 to 3,000 of 3,000",
    );
    expect(next.getAttribute("aria-disabled")).toBe("true");
    expect(previous.getAttribute("aria-disabled")).toBe("false");
  });

  it("switches files from the list, resets the page and marks the chosen file", async () => {
    const user = userEvent.setup();
    const { files } = parse(syntheticPatch(3, 1, 2_100));
    const { container } = render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={files}
        idPrefix="t-files"
        labels={labels}
      />,
    );
    await user.click(screen.getAllByRole("button", { name: "Next lines" })[0] as HTMLElement);
    expect(screen.getByRole("status").textContent).toContain("lines 1,001 to 2,000");

    const second = within(screen.getByRole("list", { name: "Files in this diff" })).getAllByRole(
      "button",
    )[1] as HTMLElement;
    await user.click(second);

    expect(second.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("File 2 of 3, lines 1 to 1,000 of 2,100");
    expect(container.querySelector("h3")?.textContent).toContain("module-001.ts");
    expect(container.querySelectorAll("section")).toHaveLength(1);
  });

  it("marks a truncated file only on its last page", async () => {
    const user = userEvent.setup();
    const parsed = parse(syntheticPatch(1, 1, 2_500));
    const file = parsed.files[0];
    if (file === undefined) throw new Error("expected a file");
    const truncated = { ...file, truncated: true };
    render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={[truncated]}
        idPrefix="t-trunc"
        labels={labels}
      />,
    );
    expect(screen.queryByText(/incomplete/u)).toBeNull();
    await user.click(screen.getAllByRole("button", { name: "Next lines" })[0] as HTMLElement);
    await user.click(screen.getAllByRole("button", { name: "Next lines" })[0] as HTMLElement);
    expect(screen.getByText(/incomplete/u)).toBeTruthy();
  });

  it("has no axe violations in windowed mode", async () => {
    const { files } = parse(syntheticPatch(3, 3, 700));
    const { container } = render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={files}
        idPrefix="t-axe"
        labels={labels}
      />,
    );
    expect(await axe(container)).toHaveNoViolations();
    // axe walks the full 1,000-row page, which is slow under coverage instrumentation.
  }, 120_000);
});

function review(
  patch: string,
  overrides: Partial<CodingWorkbenchChangesetReview> = {},
): CodingWorkbenchChangesetReview {
  return {
    actionId: "action-1",
    diff: parse(patch),
    deciding: false,
    deliveryFailed: false,
    deliveryFailure: null,
    ...overrides,
  } satisfies CodingWorkbenchChangesetReview;
}

describe("changeset review at the 8 MiB limit (#4108)", () => {
  // About 8 MiB: 8 files of 1 MiB. The patch is generated once for the whole describe block.
  const patch = syntheticPatch(8, 120, 100, 58);

  it("is a synthetic changeset of roughly the 8 MiB limit", () => {
    const bytes = Buffer.byteLength(patch, "utf8");
    expect(bytes).toBeGreaterThan(0.9 * EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES);
    expect(bytes).toBeLessThanOrEqual(EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES);
  });

  it("mounts one bounded page of an 8 MiB review and keeps Apply and Reject exact", () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const onRetry = vi.fn();
    const { container } = render(
      <ChangesetReviewPanel
        review={review(patch)}
        onApprove={onApprove}
        onDeny={onDeny}
        onRetry={onRetry}
      />,
    );

    expect(container.querySelectorAll("section section")).toHaveLength(1);
    expect(visibleRows(container)).toBeLessThanOrEqual(DIFF_WINDOW_PAGE_ROWS + 20);
    expect(screen.getByText(/This diff is large: 96,000 lines in 8 files/u)).toBeTruthy();
    expect(
      within(screen.getByRole("list", { name: "Files in this diff" })).getAllByRole("listitem"),
    ).toHaveLength(8);

    fireEvent.click(screen.getByRole("button", { name: "Apply change" }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onDeny).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reject change" }));
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("keeps Apply and Reject disabled while a decision is confirmed, however large the diff", () => {
    render(
      <ChangesetReviewPanel
        review={review(patch, { deciding: true })}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(
      (screen.getByRole("button", { name: "Apply change" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Reject change" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("pages through the review without touching the decision callbacks", async () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    render(
      <ChangesetReviewPanel
        review={review(patch)}
        onApprove={onApprove}
        onDeny={onDeny}
        onRetry={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Next lines" })[0] as HTMLElement);
      await Promise.resolve();
    });
    expect(screen.getByRole("status").textContent).toContain("lines 1,001 to 2,000");
    expect(onApprove).not.toHaveBeenCalled();
    expect(onDeny).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  cleanup();
  resetClientDiagnosticWriter();
  resetClientDiagnosticPostStateForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function windowedReports(writer: ReturnType<typeof vi.fn>): readonly unknown[][] {
  return writer.mock.calls.filter((call) =>
    JSON.stringify(call[1]).includes('"interaction":"diff-windowed"'),
  );
}

describe("windowing evidence (#4108, AGENTS.md section 8)", () => {
  it("reports one body-free diff-windowed interaction when a diff switches to the window", () => {
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    const { files } = parse(syntheticPatch(3, 3, 700));

    render(
      <CodingWorkbenchDiffFiles
        surface="changeset-review"
        files={files}
        idPrefix="t-log"
        labels={labels}
      />,
    );

    const expected = {
      interaction: "diff-windowed",
      surface: "changeset-review",
      fileCount: 3,
      totalLineCount: totalDiffRows(files),
      totalByteCount: files.reduce((sum, file) => sum + diffFileMetrics(file).bytes, 0),
    };
    expect(expected.totalLineCount).toBe(6_300);
    expect(windowedReports(writer)).toEqual([
      [
        "[keiko] coding workbench interaction: diff-windowed",
        { codingWorkbenchInteraction: expected, correlationId: undefined },
      ],
    ]);
    // Counts and the closed surface only: no path and no diff text.
    const serialized = JSON.stringify(writer.mock.calls);
    expect(serialized).not.toContain("module-000");
    expect(serialized).not.toContain("const added_");
  });

  it("does not report again on page turns, file switches or an equal re-render", async () => {
    const user = userEvent.setup();
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    const { files } = parse(syntheticPatch(3, 1, 2_100));
    const view = render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={files}
        idPrefix="t-once"
        labels={labels}
      />,
    );

    await user.click(screen.getAllByRole("button", { name: "Next lines" })[0] as HTMLElement);
    await user.click(
      within(screen.getByRole("list", { name: "Files in this diff" })).getAllByRole(
        "button",
      )[1] as HTMLElement,
    );
    view.rerender(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={[...files]}
        idPrefix="t-once"
        labels={labels}
      />,
    );

    expect(windowedReports(writer)).toHaveLength(1);
  });

  it("reports again for a different diff on the same surface", () => {
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    const first = parse(syntheticPatch(3, 3, 700)).files;
    const second = parse(syntheticPatch(2, 3, 900)).files;
    const view = render(
      <CodingWorkbenchDiffFiles
        surface="answer-diff"
        files={first}
        idPrefix="t-next"
        labels={labels}
      />,
    );
    view.rerender(
      <CodingWorkbenchDiffFiles
        surface="answer-diff"
        files={second}
        idPrefix="t-next"
        labels={labels}
      />,
    );
    expect(windowedReports(writer)).toHaveLength(2);
  });

  it("reports nothing for a diff of 2,000 rows or fewer", () => {
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    const { files } = parse(syntheticPatch(2, 2, 500));
    expect(totalDiffRows(files)).toBe(DIFF_WINDOW_THRESHOLD_ROWS);

    render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={files}
        idPrefix="t-none"
        labels={labels}
      />,
    );

    expect(writer).not.toHaveBeenCalled();
  });

  it.each(CLIENT_CODING_WORKBENCH_DIFF_SURFACES)(
    "reaches the wire through the real transport as a valid report for %s",
    (surface) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);
      setClientDiagnosticWriter(fanOutClientDiagnostic);
      const { files } = parse(syntheticPatch(3, 3, 700));

      render(
        <CodingWorkbenchDiffFiles
          surface={surface}
          files={files}
          idPrefix="t-wire"
          labels={labels}
        />,
      );

      const bodies = fetchMock.mock.calls.map(
        (call) => JSON.parse((call[1] as RequestInit).body as string) as Record<string, unknown>,
      );
      const posted = bodies.filter(
        (body) =>
          (body.codingWorkbenchInteraction as { interaction?: string } | undefined)?.interaction ===
          "diff-windowed",
      );
      expect(posted).toHaveLength(1);
      const [report] = posted;
      expect(report?.codingWorkbenchInteraction).toEqual({
        interaction: "diff-windowed",
        surface,
        fileCount: 3,
        totalLineCount: 6_300,
        totalByteCount: files.reduce((sum, file) => sum + diffFileMetrics(file).bytes, 0),
      });
      expect(isClientDiagnosticIngestRequest(report)).toBe(true);
      expect(JSON.stringify(report)).not.toContain("module-000");
    },
  );
});

describe("opening a diff's file in the Editor", () => {
  function opener(ok = true): Mock<(request: OpenEditorFileRequest) => OpenEditorFileResult> {
    return vi.fn((_request: OpenEditorFileRequest): OpenEditorFileResult =>
      ok ? { ok: true, windowId: "editor-1" } : { ok: false, message: "no" },
    );
  }

  const DELETED = [
    "diff --git a/src/gone.ts b/src/gone.ts",
    "deleted file mode 100644",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1,1 +0,0 @@",
    "-export const gone = 1;",
    "",
  ].join("\n");

  it("shows the path as text when the window provides no Editor target", () => {
    const { files } = parse(syntheticPatch(1, 1, 3));
    render(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={files}
        idPrefix="t-no"
        labels={labels}
      />,
    );
    expect(screen.queryByRole("button", { name: /in the Editor$/u })).toBeNull();
    expect(screen.getByText("src/generated/module-000.ts")).toBeDefined();
  });

  it("opens the file at its first changed line, relative to the run's root", async () => {
    const user = userEvent.setup();
    const open = opener();
    const { files } = parse(syntheticPatch(1, 2, 3));
    render(
      <CodingWorkbenchOpenFileProvider root="/work/task" openEditorFile={open}>
        <CodingWorkbenchDiffFiles
          surface="run-changes"
          files={files}
          idPrefix="t-open"
          labels={labels}
        />
      </CodingWorkbenchOpenFileProvider>,
    );
    await user.click(
      screen.getByRole("button", { name: "Open src/generated/module-000.ts in the Editor" }),
    );
    expect(open).toHaveBeenCalledWith({
      root: "/work/task",
      path: "src/generated/module-000.ts",
      // The hunk starts with one line of context; its first change is new line 2.
      lineStart: 2,
    });
  });

  const hunkPatch = (...hunk: readonly string[]): string =>
    ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", ...hunk, ""].join(
      "\n",
    );

  it.each([
    {
      name: "an insertion after leading context, at the inserted line",
      patch: hunkPatch("@@ -100,4 +100,5 @@", " c100", " c101", " c102", "+added", " c103"),
      line: 103,
    },
    {
      name: "a replacement after leading context, at the new line",
      patch: hunkPatch("@@ -20,3 +20,3 @@", " c20", "-old", "+new", " c22"),
      line: 21,
    },
    {
      name: "a removal, at the surviving line that now follows it",
      patch: hunkPatch("@@ -10,4 +10,3 @@", " c10", "-gone", " c12", " c13"),
      line: 11,
    },
    {
      name: "a replaced last line without a final newline, at the new line",
      patch: hunkPatch(
        "@@ -5,2 +5,2 @@",
        " c5",
        "-old",
        "\\ No newline at end of file",
        "+new",
        "\\ No newline at end of file",
      ),
      line: 6,
    },
    {
      name: "a removal at the end of the file, at the surviving line before it",
      patch: hunkPatch("@@ -10,2 +10,1 @@", " c10", "-gone"),
      line: 10,
    },
  ])("opens $name", async ({ patch, line }) => {
    const user = userEvent.setup();
    const open = opener();
    render(
      <CodingWorkbenchOpenFileProvider root="/work/task" openEditorFile={open}>
        <CodingWorkbenchDiffFiles
          surface="run-changes"
          files={parse(patch).files}
          idPrefix="t-line"
          labels={labels}
        />
      </CodingWorkbenchOpenFileProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Open src/a.ts in the Editor" }));
    expect(open).toHaveBeenCalledWith({ root: "/work/task", path: "src/a.ts", lineStart: line });
  });

  it("offers no button for a diff inside an answer, whose paths are model text", () => {
    const open = opener();
    const { files } = parse(syntheticPatch(1, 1, 3));
    render(
      <CodingWorkbenchOpenFileProvider root="/work/task" openEditorFile={open}>
        <CodingWorkbenchDiffFiles
          surface="answer-diff"
          files={files}
          idPrefix="t-answer"
          labels={labels}
        />
      </CodingWorkbenchOpenFileProvider>,
    );
    expect(screen.queryByRole("button", { name: /in the Editor$/u })).toBeNull();
    expect(screen.getByText("src/generated/module-000.ts")).toBeDefined();
  });

  it("offers no button for a deleted file and none without a root", () => {
    const open = opener();
    const { files } = parse(DELETED);
    const view = render(
      <CodingWorkbenchOpenFileProvider root="/work/task" openEditorFile={open}>
        <CodingWorkbenchDiffFiles
          surface="run-changes"
          files={files}
          idPrefix="t-del"
          labels={labels}
        />
      </CodingWorkbenchOpenFileProvider>,
    );
    expect(screen.queryByRole("button", { name: /in the Editor$/u })).toBeNull();
    view.rerender(
      <CodingWorkbenchOpenFileProvider root={null} openEditorFile={open}>
        <CodingWorkbenchDiffFiles
          surface="run-changes"
          files={parse(syntheticPatch(1, 1, 3)).files}
          idPrefix="t-del"
          labels={labels}
        />
      </CodingWorkbenchOpenFileProvider>,
    );
    expect(screen.queryByRole("button", { name: /in the Editor$/u })).toBeNull();
  });

  it("offers the button in the windowed view too", async () => {
    const user = userEvent.setup();
    const open = opener();
    const { files } = parse(syntheticPatch(3, 3, 700));
    render(
      <CodingWorkbenchOpenFileProvider root="/work/task" openEditorFile={open}>
        <CodingWorkbenchDiffFiles
          surface="changeset-review"
          files={files}
          idPrefix="t-win"
          labels={labels}
        />
      </CodingWorkbenchOpenFileProvider>,
    );
    await user.click(
      screen.getByRole("button", { name: "Open src/generated/module-000.ts in the Editor" }),
    );
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "reports a body-free interaction with whether the Editor took it (%s)",
    async (ok) => {
      const user = userEvent.setup();
      const writer = vi.fn();
      setClientDiagnosticWriter(writer);
      const { files } = parse(syntheticPatch(1, 1, 3));
      render(
        <CodingWorkbenchOpenFileProvider root="/work/task" openEditorFile={opener(ok)}>
          <CodingWorkbenchDiffFiles
            surface="tool-diff"
            files={files}
            idPrefix="t-ev"
            labels={labels}
          />
        </CodingWorkbenchOpenFileProvider>,
      );
      await user.click(screen.getByRole("button", { name: /in the Editor$/u }));
      const reports = writer.mock.calls.filter((call) =>
        JSON.stringify(call[1]).includes('"interaction":"file-opened-in-editor"'),
      );
      const interaction = {
        interaction: "file-opened-in-editor",
        surface: "tool-diff",
        opened: ok,
      };
      expect(reports).toEqual([
        [
          "[keiko] coding workbench interaction: file-opened-in-editor",
          { codingWorkbenchInteraction: interaction, correlationId: undefined },
        ],
      ]);
      expect(
        isClientDiagnosticIngestRequest({
          message: "[keiko] coding workbench interaction: file-opened-in-editor",
          clientTs: "2026-12-12T00:00:00.000Z",
          codingWorkbenchInteraction: interaction,
        }),
      ).toBe(true);
      const serialized = JSON.stringify(writer.mock.calls);
      expect(serialized).not.toContain("module-000");
      expect(serialized).not.toContain("/work/task");
    },
  );

  it("has no axe violations with the open buttons", async () => {
    const { files } = parse(syntheticPatch(2, 1, 3));
    const { container } = render(
      <CodingWorkbenchOpenFileProvider root="/work/task" openEditorFile={opener()}>
        <CodingWorkbenchDiffFiles
          surface="run-changes"
          files={files}
          idPrefix="t-axe"
          labels={labels}
        />
      </CodingWorkbenchOpenFileProvider>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("a diff that names no file (#4698)", () => {
  // A tool diff without file headers is shown under the "Diff" label; that label is not a path.
  function renderBlock(text: string, add: (reference: string) => void, open: Mock): void {
    render(
      <CodingWorkbenchOpenFileProvider root="/work/task" openEditorFile={open}>
        <CodingWorkbenchLineCommentProvider value={add}>
          <DiffBlockView text={text} standard={null} surface="tool-diff" />
        </CodingWorkbenchLineCommentProvider>
      </CodingWorkbenchOpenFileProvider>,
    );
  }

  it.each([
    ["plain added and removed lines", "-const old = 2;\n+const fresh = 2;\n"],
    ["a hunk without file headers", "@@ -10,1 +10,1 @@\n-const old = 2;\n+const fresh = 2;\n"],
  ])("offers no file-bound action for %s", (_case, text) => {
    const add = vi.fn<(reference: string) => void>();
    const open = vi.fn();
    renderBlock(text, add, open);
    expect(screen.getByText("const fresh = 2;")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Comment on/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /in the Editor$/u })).toBeNull();
    expect(add).not.toHaveBeenCalled();
  });

  it("keeps the actions for a diff that names its file", () => {
    const named = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,1 +10,1 @@",
      "-const old = 2;",
      "+const fresh = 2;",
      "",
    ].join("\n");
    renderBlock(named, vi.fn<(reference: string) => void>(), vi.fn());
    expect(screen.getByRole("button", { name: "Comment on line 10 of src/a.ts" })).toBeTruthy();
  });
});

// #4698 review: a tool result's diff is one earlier call's change, so its lines need not be where
// the file holds them now. It opens its file without a line jump and names that change in a reference.
describe("a tool call's diff", () => {
  const PATCH = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,1 +10,1 @@",
    "-const old = 2;",
    "+const fresh = 2;",
    "",
  ].join("\n");

  it("opens its file without a line jump", async () => {
    const user = userEvent.setup();
    const open = vi.fn((_request: OpenEditorFileRequest): OpenEditorFileResult => ({
      ok: true,
      windowId: "e-1",
    }));
    render(
      <CodingWorkbenchOpenFileProvider root="/work/task" openEditorFile={open}>
        <DiffBlockView text={PATCH} standard={null} surface="tool-diff" />
      </CodingWorkbenchOpenFileProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Open src/a.ts in the Editor" }));
    expect(open).toHaveBeenCalledExactlyOnceWith({ root: "/work/task", path: "src/a.ts" });
  });

  it("names the tool call's change in a line reference", async () => {
    const user = userEvent.setup();
    const add = vi.fn<(reference: string) => void>();
    render(
      <CodingWorkbenchLineCommentProvider value={add}>
        <DiffBlockView text={PATCH} standard={null} surface="tool-diff" />
      </CodingWorkbenchLineCommentProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Comment on line 10 of src/a.ts" }));
    await user.click(
      screen.getByRole("button", { name: "Comment on removed line 10 of src/a.ts" }),
    );
    expect(add.mock.calls).toEqual([
      ["`src/a.ts:10` (from a tool call's change)"],
      ["`src/a.ts` (removed line 10, from a tool call's change)"],
    ]);
  });
});

function renderKeyboardDiff(
  fileCount: number,
  rows: number,
): {
  readonly add: Mock<(reference: string) => void>;
  readonly container: HTMLElement;
  readonly replacePatch: (patch: string) => void;
} {
  const add = vi.fn<(reference: string) => void>();
  const build = (patch: string): React.JSX.Element => (
    <CodingWorkbenchLineCommentProvider value={add}>
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={parse(patch).files}
        idPrefix="t-keyboard"
        labels={labels}
      />
      <button type="button">After the diff</button>
    </CodingWorkbenchLineCommentProvider>
  );
  const view = render(build(syntheticPatch(fileCount, 1, rows)));
  return {
    add,
    container: view.container,
    replacePatch: (patch): void => view.rerender(build(patch)),
  };
}

function diffLineButtons(): HTMLElement[] {
  return screen.getAllByRole("button", { name: /^Comment on/u });
}

describe("keyboard line references (#4707)", () => {
  it.each([
    { rows: 20, windowed: false },
    { rows: DIFF_WINDOW_THRESHOLD_ROWS + 5, windowed: true },
  ])(
    "observes line references only while they are available (windowed=$windowed)",
    ({ rows, windowed }) => {
      const { files } = parse(syntheticPatch(1, 1, rows));
      const observe = vi.spyOn(MutationObserver.prototype, "observe");
      const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
      const add = vi.fn<(reference: string) => void>();
      const tree = (enabled: boolean): React.JSX.Element => (
        <CodingWorkbenchLineCommentProvider value={enabled ? add : null}>
          <CodingWorkbenchDiffFiles
            surface="run-changes"
            files={files}
            idPrefix="toggle-refs"
            labels={labels}
          />
        </CodingWorkbenchLineCommentProvider>
      );
      try {
        const { container, rerender } = render(tree(false));
        const root = container.firstElementChild;
        expect(observe.mock.calls.filter(([target]) => target === root)).toHaveLength(0);
        if (windowed) {
          const next = screen.getAllByRole("button", { name: "Next lines" })[0];
          if (next === undefined) throw new Error("Missing page control");
          fireEvent.click(next);
        }
        const page = screen.queryByRole("status")?.textContent;
        rerender(tree(true));
        const observation = observe.mock.calls.findIndex(([target]) => target === root);
        expect(observation).toBeGreaterThanOrEqual(0);
        expect(diffLineButtons().filter((button) => button.tabIndex === 0)).toHaveLength(1);
        expect(screen.queryByRole("status")?.textContent).toBe(page);
        rerender(tree(false));
        expect(disconnect.mock.contexts).toContain(observe.mock.contexts[observation]);
        expect(screen.queryByRole("button", { name: /^Comment on/u })).toBeNull();
        expect(screen.queryByRole("status")?.textContent).toBe(page);
      } finally {
        observe.mockRestore();
        disconnect.mockRestore();
      }
    },
  );

  it.each([
    { fileCount: 2, rows: 620, windowed: false },
    { fileCount: 1, rows: 2_250, windowed: true },
  ])(
    "exposes one sequential line control per page (windowed=$windowed)",
    async ({ fileCount, rows, windowed }) => {
      const user = userEvent.setup();
      const { add } = renderKeyboardDiff(fileCount, rows);
      const buttons = diffLineButtons();
      const first = buttons[0];
      const second = buttons[1];
      if (first === undefined || second === undefined) throw new Error("expected changed lines");
      expect(buttons.length).toBeGreaterThan(500);
      expect(buttons.filter((button) => button.tabIndex === 0)).toHaveLength(1);
      expect(first).toHaveAttribute("tabindex", "0");
      const presentationAncestor = first.closest('[role="presentation"], [role="none"]');
      expect(presentationAncestor).toBeNull();
      first.focus();
      await user.keyboard("{ArrowDown}");
      expect(second).toHaveFocus();
      expect(second).toHaveAttribute("tabindex", "0");
      await user.keyboard("{Enter}");
      expect(add).toHaveBeenCalledOnce();
      await user.keyboard("{End}");
      expect(buttons.at(-1)).toHaveFocus();
      await user.tab();
      if (windowed) {
        expect(screen.getAllByRole("button", { name: "Previous lines" }).at(-1)).toHaveFocus();
      } else {
        expect(screen.getByRole("button", { name: "After the diff" })).toHaveFocus();
      }
    },
  );

  it("moves a focused replaced line to the new page while leaving external focus alone", async () => {
    renderKeyboardDiff(1, 2_250);
    const old = diffLineButtons()[0];
    const next = screen.getAllByRole("button", { name: "Next lines" })[0];
    if (old === undefined || next === undefined)
      throw new Error("expected a page and changed lines");
    old.focus();
    fireEvent.click(next);
    const current = diffLineButtons()[0];
    expect(old.isConnected).toBe(false);
    await waitFor(() => expect(current).toHaveFocus());
    expect(diffLineButtons().filter((button) => button.tabIndex === 0)).toHaveLength(1);
    expect(current).toHaveAttribute("tabindex", "0");

    const outside = screen.getByRole("button", { name: "After the diff" });
    outside.focus();
    fireEvent.click(next);
    await waitFor(() => expect(diffLineButtons()[0]).toHaveAttribute("tabindex", "0"));
    expect(outside).toHaveFocus();
  });

  it("restores a removed focused line in a rendered diff and leaves external focus alone", async () => {
    const { replacePatch } = renderKeyboardDiff(1, 25);
    const old = diffLineButtons()[0];
    if (old === undefined) throw new Error("expected a changed line");
    old.focus();
    const patch = syntheticPatch(1, 1, 25);
    replacePatch(patch.replaceAll("module-000.ts", "replacement.ts"));

    expect(old.isConnected).toBe(false);
    const replacement = diffLineButtons()[0];
    await waitFor(() => expect(replacement).toHaveFocus());
    expect(replacement).toHaveAttribute("tabindex", "0");

    const outside = screen.getByRole("button", { name: "After the diff" });
    outside.focus();
    replacePatch(patch);
    await waitFor(() => expect(diffLineButtons()[0]).toHaveAttribute("tabindex", "0"));
    expect(outside).toHaveFocus();
  });

  it("keeps line moves off the wire and posts explicit viewport focus on the routine lane", () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setClientDiagnosticWriter(fanOutClientDiagnostic);
    const { container } = renderKeyboardDiff(1, 30);
    const body = container.querySelector<HTMLElement>(".rv-code");
    const buttons = diffLineButtons();
    const first = buttons[0];
    if (body === null || first === undefined)
      throw new Error("expected a viewport and changed lines");
    for (const button of buttons) button.focus();
    expect(send.mock.calls).toHaveLength(0);

    for (let count = 0; count < 21; count += 1) {
      body.focus();
      first.focus();
    }
    const posted = send.mock.calls.map((call) => JSON.parse(String(call[1]?.body)) as unknown);
    expect(posted).toHaveLength(21);
    for (const item of posted) {
      expect(isClientStageIngestRequest(item)).toBe(true);
      expect(item).toMatchObject({ stage: "diff viewport focus", phase: "settled" });
    }
    expect(JSON.stringify(posted)).not.toContain("src/generated");
    reportClientDiagnostic("[keiko] a real test failure");
    expect(send).toHaveBeenCalledTimes(22);
  });
});

describe("referring to a changed line in the next message", () => {
  const PATCH = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,2 +10,2 @@",
    " const kept = 1;",
    "-const old = 2;",
    "+const fresh = 2;",
    "",
  ].join("\n");

  function renderWith(add: ((reference: string) => void) | null): ReturnType<typeof render> {
    return render(
      <CodingWorkbenchLineCommentProvider value={add}>
        <CodingWorkbenchDiffFiles
          surface="run-changes"
          files={parse(PATCH).files}
          idPrefix="t-line"
          labels={labels}
        />
      </CodingWorkbenchLineCommentProvider>,
    );
  }

  it("adds a reference to an added line by its new number and to a removed one by its old", async () => {
    const user = userEvent.setup();
    const add = vi.fn<(reference: string) => void>();
    renderWith(add);
    const added = screen.getByRole("button", { name: "Comment on line 11 of src/a.ts" });
    const removed = screen.getByRole("button", { name: "Comment on removed line 11 of src/a.ts" });
    expect(added).toHaveClass("rv-num", "rv-num-new");
    expect(removed).toHaveClass("rv-num", "rv-num-old");
    expect(added.parentElement).toHaveClass("rv-line", "rv-add");
    expect(removed.parentElement).toHaveClass("rv-line", "rv-del");
    await user.click(added);
    await user.click(removed);
    expect(add.mock.calls).toEqual([["`src/a.ts:11`"], ["`src/a.ts` (removed line 11)"]]);
  });

  it("keeps a path with backticks exact, in a code span its backticks cannot end", async () => {
    const user = userEvent.setup();
    const add = vi.fn<(reference: string) => void>();
    render(
      <CodingWorkbenchLineCommentProvider value={add}>
        <CodingWorkbenchDiffFiles
          surface="run-changes"
          files={parse(PATCH.replaceAll("src/a.ts", "src/a`b.ts")).files}
          idPrefix="t-tick"
          labels={labels}
        />
      </CodingWorkbenchLineCommentProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Comment on line 11 of src/a`b.ts" }));
    expect(add.mock.calls).toEqual([["``src/a`b.ts:11``"]]);
  });

  it("names a removed line of a renamed file by the path it had before the rename", async () => {
    const user = userEvent.setup();
    const add = vi.fn<(reference: string) => void>();
    const renamed = [
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 80%",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "--- a/src/old.ts",
      "+++ b/src/new.ts",
      "@@ -20,2 +20,2 @@",
      " const kept = 1;",
      "-const old = 2;",
      "+const fresh = 2;",
      "",
    ].join("\n");
    render(
      <CodingWorkbenchLineCommentProvider value={add}>
        <CodingWorkbenchDiffFiles
          surface="run-changes"
          files={parse(renamed).files}
          idPrefix="t-rename"
          labels={labels}
        />
      </CodingWorkbenchLineCommentProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Comment on line 21 of src/new.ts" }));
    await user.click(
      screen.getByRole("button", { name: "Comment on removed line 21 of src/old.ts" }),
    );
    expect(add.mock.calls).toEqual([["`src/new.ts:21`"], ["`src/old.ts` (removed line 21)"]]);
  });

  it("offers no button for a context line or without a composer", () => {
    const view = renderWith(vi.fn());
    expect(screen.getAllByRole("button", { name: /^Comment on/u })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /line 10 of/u })).toBeNull();
    view.rerender(
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={parse(PATCH).files}
        idPrefix="t-line"
        labels={labels}
      />,
    );
    expect(screen.queryByRole("button", { name: /^Comment on/u })).toBeNull();
  });

  it("reports the surface and side only, never the path or the line", async () => {
    const user = userEvent.setup();
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    renderWith(vi.fn());
    await user.click(screen.getByRole("button", { name: "Comment on line 11 of src/a.ts" }));
    const interaction = {
      interaction: "diff-line-referenced",
      surface: "run-changes",
      side: "new",
    };
    expect(
      writer.mock.calls.filter((call) =>
        JSON.stringify(call).includes('"interaction":"diff-line-referenced"'),
      ),
    ).toEqual([
      [
        "[keiko] coding workbench interaction: diff-line-referenced",
        { codingWorkbenchInteraction: interaction, correlationId: undefined },
      ],
    ]);
    expect(
      isClientDiagnosticIngestRequest({
        message: "[keiko] coding workbench interaction: diff-line-referenced",
        clientTs: "2026-12-12T00:00:00.000Z",
        codingWorkbenchInteraction: interaction,
      }),
    ).toBe(true);
    expect(JSON.stringify(writer.mock.calls)).not.toContain("src/a.ts");
  });

  it("has no axe violations with the line buttons", async () => {
    const { container } = renderWith(vi.fn());
    expect(await axe(container)).toHaveNoViolations();
  });
});
